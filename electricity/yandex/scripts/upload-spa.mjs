#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8"
};

function collectFiles(rootDir, currentDir = rootDir) {
  const results = [];
  for (const entry of readdirSync(currentDir)) {
    const fullPath = join(currentDir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      results.push(...collectFiles(rootDir, fullPath));
    } else if (stat.isFile()) {
      results.push({
        fullPath,
        key: relative(rootDir, fullPath).replaceAll("\\", "/")
      });
    }
  }
  return results;
}

export async function uploadSpaDirectory({
  dir,
  bucket,
  iamToken,
  endpoint = "https://storage.yandexcloud.net",
  fetchImpl = globalThis.fetch
}) {
  if (!bucket || !iamToken) {
    throw new Error("BUCKET_NAME and YC_IAM_TOKEN are required.");
  }

  const rootDir = resolve(dir);
  const files = collectFiles(rootDir);
  const uploaded = [];

  for (const file of files) {
    const ext = extname(file.fullPath).toLowerCase();
    const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
    const cacheControl = file.key.startsWith("assets/")
      ? "public, max-age=31536000, immutable"
      : "no-cache";
    const body = readFileSync(file.fullPath);
    const url = `${endpoint.replace(/\/+$/, "")}/${encodeURIComponent(bucket)}/${file.key
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`;

    const response = await fetchImpl(url, {
      method: "PUT",
      headers: {
        "X-YaCloud-SubjectToken": iamToken,
        "Content-Type": contentType,
        "Cache-Control": cacheControl
      },
      body
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      throw new Error(
        `Failed to upload "${file.key}" to bucket "${bucket}" (HTTP ${response.status}): ${errorBody}`
      );
    }

    uploaded.push({ key: file.key, contentType, bytes: body.length });
  }

  return uploaded;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2] || "dist/electricity";
  const bucket = process.env.BUCKET_NAME;
  const iamToken = process.env.YC_IAM_TOKEN;
  const files = await uploadSpaDirectory({ dir, bucket, iamToken });
  console.log(`Uploaded ${files.length} SPA files to s3://${bucket}/`);
  for (const item of files) {
    console.log(`  - ${item.key} (${item.contentType}, ${item.bytes} bytes)`);
  }
}
