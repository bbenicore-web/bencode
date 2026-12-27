#!/usr/bin/env bash
set -euo pipefail

# Reproducible deployment script for Yandex Cloud Serverless (0 RUB/month free tier).
# Components:
#   - Service Account (ydb.editor, storage.viewer, serverless.functions.invoker)
#   - YDB Serverless database + idempotent YQL schema
#   - Private Object Storage bucket for built Vite SPA
#   - Cloud Function (Node.js 22, 128 MB RAM, 0 provisioned instances)
#   - API Gateway on standard *.apigw.yandexcloud.net domain (SPA + /api/* on one origin)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
YANDEX_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${YANDEX_DIR}/../.." && pwd)"

FOLDER_ID="${YC_FOLDER_ID:-$(yc config get folder-id)}"
SA_NAME="${SA_NAME:-electricity-sa}"
YDB_NAME="${YDB_NAME:-electricity-db}"
BUCKET_NAME="${BUCKET_NAME:-electricity-spa-${FOLDER_ID}}"
FUNCTION_NAME="${FUNCTION_NAME:-electricity-api}"
GATEWAY_NAME="${GATEWAY_NAME:-electricity-gw}"
JWT_SECRET="${JWT_SECRET:-}"

if [[ -z "${FOLDER_ID}" ]]; then
  echo "Error: YC_FOLDER_ID is not set and 'yc config get folder-id' returned empty." >&2
  exit 1
fi

if [[ -z "${JWT_SECRET}" ]]; then
  echo "Error: set JWT_SECRET (>= 32 random chars, e.g. export JWT_SECRET=\"\$(openssl rand -hex 32)\")." >&2
  exit 1
fi

echo "==> Folder ID: ${FOLDER_ID}"

echo "==> 1/7 Ensuring Service Account: ${SA_NAME}"
if ! yc iam service-account get --name "${SA_NAME}" --folder-id "${FOLDER_ID}" >/dev/null 2>&1; then
  yc iam service-account create --name "${SA_NAME}" --folder-id "${FOLDER_ID}" >/dev/null
fi
SERVICE_ACCOUNT_ID="$(yc iam service-account get --name "${SA_NAME}" --folder-id "${FOLDER_ID}" --format json | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).id)")"

for role in ydb.editor storage.viewer serverless.functions.invoker; do
  yc resource-manager folder add-access-binding "${FOLDER_ID}" \
    --role "${role}" \
    --subject "serviceAccount:${SERVICE_ACCOUNT_ID}" >/dev/null
done
echo "    Service Account ID: ${SERVICE_ACCOUNT_ID}"

echo "==> 2/7 Ensuring YDB Serverless database: ${YDB_NAME}"
if ! yc ydb database get --name "${YDB_NAME}" --folder-id "${FOLDER_ID}" >/dev/null 2>&1; then
  yc ydb database create --name "${YDB_NAME}" --folder-id "${FOLDER_ID}" --serverless >/dev/null
fi
YDB_INFO="$(yc ydb database get --name "${YDB_NAME}" --folder-id "${FOLDER_ID}" --format json)"
YDB_ENDPOINT="$(printf '%s' "${YDB_INFO}" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const m=d.endpoint.match(/^([^?]+)\?database=(.+)$/); console.log(m ? m[1] : d.endpoint);")"
YDB_DATABASE="$(printf '%s' "${YDB_INFO}" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const m=d.endpoint.match(/\?database=(.+)$/); console.log(m ? m[1] : d.database_path || '');")"
echo "    YDB Endpoint: ${YDB_ENDPOINT}"
echo "    YDB Database: ${YDB_DATABASE}"

echo "==> 3/7 Applying YQL schema to YDB Serverless"
(
  cd "${YANDEX_DIR}"
  npm ci --omit=dev >/dev/null
  YC_IAM_TOKEN="$(yc iam create-token)" \
  YDB_ENDPOINT="${YDB_ENDPOINT}" \
  YDB_DATABASE="${YDB_DATABASE}" \
  node scripts/apply-schema.mjs
)

echo "==> 4/7 Ensuring Object Storage bucket: ${BUCKET_NAME}"
if ! yc storage bucket get "${BUCKET_NAME}" >/dev/null 2>&1; then
  yc storage bucket create --name "${BUCKET_NAME}" --folder-id "${FOLDER_ID}" --default-storage-class standard >/dev/null
fi

echo "==> 5/7 Deploying Cloud Function (Node.js 22): ${FUNCTION_NAME}"
if ! yc serverless function get --name "${FUNCTION_NAME}" --folder-id "${FOLDER_ID}" >/dev/null 2>&1; then
  yc serverless function create --name "${FUNCTION_NAME}" --folder-id "${FOLDER_ID}" >/dev/null
fi
FUNCTION_ID="$(yc serverless function get --name "${FUNCTION_NAME}" --folder-id "${FOLDER_ID}" --format json | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).id)")"

STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "${STAGE_DIR}"' EXIT
cp "${YANDEX_DIR}/package.json" "${YANDEX_DIR}/package-lock.json" "${STAGE_DIR}/"
cp -R "${YANDEX_DIR}/src" "${STAGE_DIR}/src"

yc serverless function version create \
  --function-name "${FUNCTION_NAME}" \
  --folder-id "${FOLDER_ID}" \
  --runtime nodejs22 \
  --entrypoint src/index.handler \
  --memory 128m \
  --execution-timeout 10s \
  --service-account-id "${SERVICE_ACCOUNT_ID}" \
  --source-path "${STAGE_DIR}" \
  --environment "YDB_ENDPOINT=${YDB_ENDPOINT},YDB_DATABASE=${YDB_DATABASE},JWT_SECRET=${JWT_SECRET}" >/dev/null
echo "    Function ID: ${FUNCTION_ID}"

echo "==> 6/7 Building SPA (VITE_BACKEND=yandex, same-origin /api) and uploading to Object Storage"
(
  cd "${REPO_ROOT}"
  VITE_BACKEND=yandex VITE_YANDEX_API_URL=/api npm run build:electricity
)
BUCKET_NAME="${BUCKET_NAME}" \
YC_IAM_TOKEN="$(yc iam create-token)" \
node "${YANDEX_DIR}/scripts/upload-spa.mjs" "${REPO_ROOT}/dist/electricity"

echo "==> 7/7 Deploying API Gateway: ${GATEWAY_NAME}"
SPEC_FILE="${STAGE_DIR}/api-gateway.rendered.yaml"
node -e "
  const fs = require('fs');
  let spec = fs.readFileSync(process.argv[1], 'utf8');
  spec = spec
    .replaceAll('\${BUCKET_NAME}', process.argv[2])
    .replaceAll('\${FUNCTION_ID}', process.argv[3])
    .replaceAll('\${SERVICE_ACCOUNT_ID}', process.argv[4]);
  fs.writeFileSync(process.argv[5], spec, 'utf8');
" "${YANDEX_DIR}/api-gateway.yaml" "${BUCKET_NAME}" "${FUNCTION_ID}" "${SERVICE_ACCOUNT_ID}" "${SPEC_FILE}"

if yc serverless api-gateway get --name "${GATEWAY_NAME}" --folder-id "${FOLDER_ID}" >/dev/null 2>&1; then
  yc serverless api-gateway update --name "${GATEWAY_NAME}" --folder-id "${FOLDER_ID}" --spec "${SPEC_FILE}" >/dev/null
else
  yc serverless api-gateway create --name "${GATEWAY_NAME}" --folder-id "${FOLDER_ID}" --spec "${SPEC_FILE}" >/dev/null
fi

GW_DOMAIN="$(yc serverless api-gateway get --name "${GATEWAY_NAME}" --folder-id "${FOLDER_ID}" --format json | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).domain)")"
echo ""
echo "Deployment complete."
echo "App URL:    https://${GW_DOMAIN}/"
echo "Health URL: https://${GW_DOMAIN}/api/health"
