# Учёт электроэнергии на Yandex Cloud Serverless (0 руб/мес)

Бессерверное развёртывание приложения «Электричество» в Yandex Cloud на базе бесплатного ежемесячного лимита (free tier): без аренды VPS, без платных NAT-шлюзов, без управляемого PostgreSQL и без постоянно запущенных инстансов.

## Архитектура и лимиты Free Tier

| Компонент | Роль | Free Tier Yandex Cloud |
| --- | --- | --- |
| API Gateway | Единый стандартный домен `*.apigw.yandexcloud.net`: статика SPA на `/` и прокси `/api/*` на функцию (один origin, без CORS и без своего домена) | 100 000 запросов/мес |
| Cloud Functions (Node.js 22, 128 MB) | Авторизация (`crypto.scrypt` + HMAC-SHA256 JWT) и CRUD `electricity_readings` | 1 000 000 вызовов и 10 ГБ*ч/мес |
| YDB Serverless | Таблицы `users` и `electricity_readings` с транзакционной проверкой монотонности и уникальности дат | 1 000 000 RU и 1 ГБ хранения/мес |
| Object Storage (приватный бакет) | Собранный Vite SPA (`dist/electricity`); доступ только через сервисный аккаунт API Gateway | 1 ГБ хранения, 10 000 PUT / 100 000 GET/мес |

## Предварительные требования

- Настроенный `yc` CLI с активным `folder-id` (`yc config list`)
- Node.js 22+ (включает встроенный `node:sqlite` для миграции из PocketBase)
- Установленные зависимости корня репозитория (`npm ci`)

## 1. Развёртывание одной командой

Сгенерируйте случайный `JWT_SECRET` (сохраните его в менеджере паролей — в репозиторий секреты не коммитятся) и запустите скрипт:

```bash
export JWT_SECRET="$(openssl rand -hex 32)"
bash electricity/yandex/scripts/deploy.sh
```

Скрипт идемпотентно создаст или обновит:
1. Сервисный аккаунт `electricity-sa` с минимальными ролями (`ydb.editor`, `storage.viewer`, `serverless.functions.invoker`).
2. Базу данных YDB Serverless `electricity-db` и применит схему `electricity/yandex/schema/schema.yql`.
3. Приватный бакет Object Storage `electricity-spa-<folder-id>`.
4. Cloud Function `electricity-api` (`nodejs22`, `src/index.handler`, `128m`, `10s`).
5. Соберёт фронтенд с `VITE_BACKEND=yandex VITE_YANDEX_API_URL=/api npm run build:electricity` и загрузит `dist/electricity/` в бакет.
6. Создаст/обновит API Gateway `electricity-gw` по спецификации `electricity/yandex/api-gateway.yaml` и выведет итоговый URL `https://<id>.apigw.yandexcloud.net/`.

### Переменные для настройки имён (опционально)

`YC_FOLDER_ID`, `SA_NAME`, `YDB_NAME`, `BUCKET_NAME`, `FUNCTION_NAME`, `GATEWAY_NAME`.

## 2. Локальная проверка без Yandex Cloud

Запустите локальный сервер, который оборачивает реальный обработчик Cloud Function (`src/index.js`) и раздаёт собранный SPA на том же origin:

```bash
VITE_BACKEND=yandex VITE_YANDEX_API_URL=/api npm run build:electricity
node electricity/yandex/scripts/local-server.mjs \
  --port 8787 \
  --static-dir dist/electricity \
  --store-file /tmp/electricity-local-store.json
```

Откройте `http://127.0.0.1:8787/`.

## 3. Миграция данных из PocketBase (когда восстановится SSH на US VPS)

1. Скопируйте базу PocketBase с VPS и сохраните резервную копию локально:

```bash
scp root@104.234.50.138:/opt/electricity/pocketbase/pb_data/data.db /tmp/pb-data.db
```

2. Проверьте состав записей в режиме `--dry-run` (без записи в YDB) и при желании выгрузите JSON-бэкап:

```bash
export MIGRATION_DEFAULT_PASSWORD="<временный_пароль_не_менее_6_символов>"
node electricity/yandex/scripts/migrate-pocketbase.mjs \
  --sqlite /tmp/pb-data.db \
  --dump-json /tmp/electricity-backup.json \
  --dry-run
```

> Примечание: PocketBase хранит пароли в bcrypt. Чтобы не тянуть нативные C++-аддоны в Cloud Function, миграция перехеширует пароль через встроенный `crypto.scrypt` с использованием `--default-password` (или `--password-map <file.json>` с маппингом `email -> password`).

3. Выполните импорт в YDB Serverless (скрипт идемпотентен: повторный запуск пропускает уже перенесённых пользователей и даты):

```bash
YDB_INFO="$(yc ydb database get --name electricity-db --format json)"
export YDB_ENDPOINT="$(printf '%s' "$YDB_INFO" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.endpoint.split('?')[0]);")"
export YDB_DATABASE="$(printf '%s' "$YDB_INFO" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(new URLSearchParams(d.endpoint.split('?')[1]).get('database'));")"
export YC_IAM_TOKEN="$(yc iam create-token)"

node electricity/yandex/scripts/migrate-pocketbase.mjs \
  --sqlite /tmp/pb-data.db \
  --default-password "$MIGRATION_DEFAULT_PASSWORD"
```

## 4. Чек-лист проверки после миграции (до удаления сервиса на VPS)

Перед удалением PocketBase с US VPS убедитесь, что все пункты пройдены на `https://<id>.apigw.yandexcloud.net/`:

1. `GET https://<id>.apigw.yandexcloud.net/api/health` возвращает `{"ok":true,"backend":"yandex","store":"ydb"}`.
2. Вход под перенесённым аккаунтом (`uhha88@mail.ru`) проходит успешно; перезагрузка страницы восстанавливает сессию без повторного ввода пароля.
3. Во вкладке «История» отображаются все перенесённые записи, даты, показания Т1/Т2, тарифы, суммы и статусы «Оплачено / Не оплачено» совпадают с отчётом миграции (`readingsTotal`).
4. Создание тестовой записи, её редактирование, переключение статуса «Оплачено» и удаление работают без ошибок и сохраняются после обновления страницы.
5. Локальная резервная копия (`/tmp/pb-data.db` и `/tmp/electricity-backup.json`) сохранена в безопасном месте вне репозитория.

## 5. Удаление сервиса «Электричество» с US VPS (без влияния на Marzban/Xray)

После успешного прохождения чек-листа выше удалите PocketBase и статику на US VPS штатным скриптом отката (маршрутизация Xray/Marzban не затрагивается):

```bash
ssh root@104.234.50.138 '/opt/electricity/rollback.sh'
```

Проверьте, что Marzban/Xray продолжает работать штатно, а эндпоинты `/electricity/` и `/pb/` больше не обслуживаются:

```bash
ssh root@104.234.50.138 'systemctl status electricity-pocketbase.service || true; nginx -t'
```

После проверки удалите временный локальный файл `/tmp/pb-data.db` и очистите переменную `MIGRATION_DEFAULT_PASSWORD` из окружения.
