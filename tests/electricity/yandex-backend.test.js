import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { JSDOM } from "jsdom";

import {
  getBackendKind,
  getYandexConfig
} from "../../electricity/js/config.js";
import { bootstrap } from "../../electricity/js/main.js";
import {
  createYandexAuthService,
  createYandexClient,
  createYandexReadingsRepository,
  toUserMessage
} from "../../electricity/js/yandex-backend.js";
import {
  hashPassword,
  signJwt,
  verifyJwt,
  verifyPassword
} from "../../electricity/yandex/src/auth.js";
import { createMemoryStore } from "../../electricity/yandex/src/memory-store.js";
import { createRouter } from "../../electricity/yandex/src/router.js";
import {
  buildYdbConnectionString,
  createYdbStore
} from "../../electricity/yandex/src/ydb-store.js";
import { splitYqlStatements } from "../../electricity/yandex/scripts/apply-schema.mjs";
import {
  migrateDataToStore,
  readPocketBaseSqlite
} from "../../electricity/yandex/scripts/migrate-pocketbase.mjs";
import { uploadSpaDirectory } from "../../electricity/yandex/scripts/upload-spa.mjs";

const TEST_JWT_SECRET = "test-secret-for-unit-tests-at-least-32-chars";

function createHandlerFetch(handleRequest) {
  return async (url, options = {}) => {
    const parsed = new URL(url, "https://example.apigw.yandexcloud.net");
    const response = await handleRequest({
      httpMethod: options.method ?? "GET",
      headers: options.headers ?? {},
      url: `${parsed.pathname}${parsed.search}`,
      path: parsed.pathname,
      body: options.body ?? "",
      isBase64Encoded: false
    });

    return {
      ok: response.statusCode >= 200 && response.statusCode < 300,
      status: response.statusCode,
      async text() {
        return response.body ?? "";
      }
    };
  };
}

function createMemoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key)
  };
}

test("config selects yandex backend from VITE_BACKEND or VITE_YANDEX_API_URL", () => {
  assert.equal(getBackendKind({ VITE_BACKEND: "yandex" }), "yandex");
  assert.equal(
    getBackendKind({ VITE_YANDEX_API_URL: "https://d5d.apigw.yandexcloud.net/api" }),
    "yandex"
  );
  assert.equal(getBackendKind({ VITE_YANDEX_API_URL: "/api" }), "yandex");
  assert.equal(getBackendKind({ VITE_POCKETBASE_URL: "https://example.com/pb" }), "pocketbase");
  assert.equal(getBackendKind({}), "supabase");
});

test("config defaults VITE_YANDEX_API_URL to same-origin /api and validates overrides", () => {
  assert.deepEqual(getYandexConfig({}), { url: "/api" });
  assert.deepEqual(getYandexConfig({ VITE_YANDEX_API_URL: "/api/" }), { url: "/api" });
  assert.deepEqual(
    getYandexConfig({ VITE_YANDEX_API_URL: "https://d5d.apigw.yandexcloud.net/api/" }),
    { url: "https://d5d.apigw.yandexcloud.net/api" }
  );
  assert.throws(() => getYandexConfig({ VITE_YANDEX_API_URL: "//evil.example/api" }), /VITE_YANDEX_API_URL/);
  assert.throws(() => getYandexConfig({ VITE_YANDEX_API_URL: "ftp://invalid" }), /VITE_YANDEX_API_URL/);
});

test("maps yandex API and network errors to safe Russian user messages", () => {
  assert.equal(
    toUserMessage({ status: 401, code: "INVALID_CREDENTIALS", message: "Invalid email or password." }),
    "Неверный email или пароль."
  );
  assert.equal(
    toUserMessage({ status: 409, code: "USER_ALREADY_EXISTS" }),
    "Пользователь с таким email уже зарегистрирован."
  );
  assert.equal(
    toUserMessage({ status: 400, code: "WEAK_PASSWORD" }),
    "Пароль слишком слабый. Используйте не менее 6 символов."
  );
  assert.equal(
    toUserMessage({ status: 409, code: "DUPLICATE_DATE" }),
    "На эту дату уже есть запись."
  );
  assert.equal(
    toUserMessage(new TypeError("Failed to fetch")),
    "Не удалось подключиться к серверу. Проверьте интернет-соединение."
  );
});

test("scrypt password hashing and HS256 JWT sign/verify work securely", async () => {
  const hash1 = await hashPassword("secret123");
  const hash2 = await hashPassword("secret123");
  assert.notEqual(hash1, hash2);
  assert.equal(await verifyPassword("secret123", hash1), true);
  assert.equal(await verifyPassword("wrongpass", hash1), false);

  const token = signJwt(
    { sub: "user-42", email: "user@example.com" },
    TEST_JWT_SECRET,
    { ttlSeconds: 60, nowSeconds: 1000 }
  );
  const claims = verifyJwt(token, TEST_JWT_SECRET, { nowSeconds: 1030 });
  assert.equal(claims.sub, "user-42");
  assert.equal(claims.email, "user@example.com");

  assert.equal(verifyJwt(token, TEST_JWT_SECRET, { nowSeconds: 1061 }), null);
  assert.equal(verifyJwt(token, "another-secret-with-enough-length"), null);
  assert.equal(verifyJwt(`${token}tampered`, TEST_JWT_SECRET, { nowSeconds: 1030 }), null);
});

test("Cloud Function router handles full auth, baseline, CRUD, validation, and user scoping", async () => {
  const store = createMemoryStore();
  const handle = createRouter({ store, jwtSecret: TEST_JWT_SECRET });

  const preflight = await handle({ httpMethod: "OPTIONS", url: "/api/readings" });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers["Access-Control-Allow-Origin"], "*");

  const health = await handle({ httpMethod: "GET", url: "/api/health" });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(JSON.parse(health.body), { ok: true, backend: "yandex", store: "memory" });

  // Frontend adapter wired directly to the Cloud Function handler
  const storageA = createMemoryStorage();
  const clientA = createYandexClient(
    { url: "/api" },
    { fetch: createHandlerFetch(handle), storage: storageA }
  );
  const authA = createYandexAuthService(clientA);
  const readingsA = createYandexReadingsRepository(clientA);

  const authEvents = [];
  const sub = authA.onAuthStateChange((event, session) => authEvents.push([event, session?.user?.email ?? null]));

  const signedUp = await authA.signUp("Alice@Example.com", "strongpass");
  assert.equal(signedUp.user.email, "alice@example.com");
  assert.equal(signedUp.session.user.id, signedUp.user.id);

  // Duplicate email rejected
  await assert.rejects(() => authA.signUp("alice@example.com", "strongpass"), (err) => err.code === "USER_ALREADY_EXISTS");

  // Session restore on fresh client with same storage
  const clientA2 = createYandexClient(
    { url: "/api" },
    { fetch: createHandlerFetch(handle), storage: storageA }
  );
  const restored = await createYandexAuthService(clientA2).getSession();
  assert.equal(restored.user.id, signedUp.user.id);

  // Baseline + current atomic save
  const pair = await readingsA.saveWithBaseline({
    previous: { reading_date: "2026-01-01", t1_reading: 100, t2_reading: 50 },
    current: { reading_date: "2026-02-01", t1_reading: 160, t2_reading: 80, t1_rate: 6.5, t2_rate: 2.8 }
  });
  assert.equal(pair.length, 2);
  assert.equal(pair[0].reading_date, "2026-01-01");
  assert.equal(pair[1].reading_date, "2026-02-01");

  // Create third reading
  const march = await readingsA.create(signedUp.user.id, {
    reading_date: "2026-03-01",
    t1_reading: 210,
    t2_reading: 105,
    t1_rate: 6.5,
    t2_rate: 2.8
  });
  assert.equal(march.is_paid, false);

  // Monotonicity violation rejected
  await assert.rejects(
    () =>
      readingsA.create(signedUp.user.id, {
        reading_date: "2026-04-01",
        t1_reading: 200,
        t2_reading: 110,
        t1_rate: 6.5,
        t2_rate: 2.8
      }),
    (err) => err.code === "MONOTONICITY_VIOLATION"
  );

  // Update & toggle paid
  const updatedMarch = await readingsA.update(signedUp.user.id, march.id, {
    reading_date: "2026-03-01",
    t1_reading: 220,
    t2_reading: 110,
    t1_rate: 6.8,
    t2_rate: 2.9
  });
  assert.equal(updatedMarch.t1_reading, 220);

  const paidMarch = await readingsA.setPaid(signedUp.user.id, march.id, true);
  assert.equal(paidMarch.is_paid, true);

  // User B isolation check
  const clientB = createYandexClient(
    { url: "/api" },
    { fetch: createHandlerFetch(handle), storage: createMemoryStorage() }
  );
  const authB = createYandexAuthService(clientB);
  const readingsB = createYandexReadingsRepository(clientB);
  await authB.signUp("bob@example.com", "bobpass123");

  assert.deepEqual(await readingsB.list("ignored"), []);
  await assert.rejects(() => readingsB.setPaid("ignored", march.id, false), (err) => err.status === 404);
  await assert.rejects(() => readingsB.remove("ignored", march.id), (err) => err.status === 404);

  // User A deletes March reading
  const removed = await readingsA.remove(signedUp.user.id, march.id);
  assert.equal(removed.id, march.id);
  assert.equal((await readingsA.list(signedUp.user.id)).length, 2);

  // Sign out and re-sign in
  await authA.signOut();
  assert.equal(await authA.getSession(), null);
  const signedInAgain = await authA.signIn("alice@example.com", "strongpass");
  assert.equal(signedInAgain.user.id, signedUp.user.id);
  sub.unsubscribe();
  assert.ok(authEvents.some(([ev]) => ev === "SIGNED_IN"));
  assert.ok(authEvents.some(([ev]) => ev === "SIGNED_OUT"));
});

test("Cloud Function router decodes base64-encoded request bodies from API Gateway", async () => {
  const store = createMemoryStore();
  const handle = createRouter({ store, jwtSecret: TEST_JWT_SECRET });
  const encodedBody = Buffer.from(
    JSON.stringify({ email: "b64@example.com", password: "password123" }),
    "utf8"
  ).toString("base64");

  const response = await handle({
    httpMethod: "POST",
    url: "/api/auth/signup",
    body: encodedBody,
    isBase64Encoded: true
  });
  assert.equal(response.statusCode, 201);
  assert.equal(JSON.parse(response.body).user.email, "b64@example.com");
});

test("YDB store builds connection strings and executes transactional queries", async () => {
  assert.equal(
    buildYdbConnectionString("grpcs://ydb.serverless.yandexcloud.net:2135/", "ru-central1/b1g/etn"),
    "grpcs://ydb.serverless.yandexcloud.net:2135/?database=/ru-central1/b1g/etn"
  );

  const calls = [];
  const fakeSdk = {
    AUTO_TX: { auto: true },
    TypedData: { createNativeObjects: () => [] },
    TypedValues: {
      utf8: (v) => ({ utf8: v }),
      double: (v) => ({ double: v }),
      bool: (v) => ({ bool: v })
    }
  };
  const fakeSession = {
    async beginTransaction(opts) {
      calls.push(["begin", opts]);
      return { id: "tx-1" };
    },
    async executeQuery(query, params, txControl) {
      calls.push(["query", query.trim().split("\n")[0], params, txControl]);
      return { resultSets: [{ nativeRows: [] }] };
    },
    async commitTransaction(meta) {
      calls.push(["commit", meta.id]);
    },
    async rollbackTransaction(meta) {
      calls.push(["rollback", meta.id]);
    }
  };
  const fakeDriver = {
    tableClient: {
      withSessionRetry: (fn) => fn(fakeSession)
    }
  };

  const ydbStore = createYdbStore({
    endpoint: "grpcs://ydb.serverless.yandexcloud.net:2135",
    database: "/ru-central1/test/db",
    driver: fakeDriver,
    ydbSdk: fakeSdk
  });

  const created = await ydbStore.createReading("u1", {
    reading_date: "2026-01-15",
    t1_reading: 100,
    t2_reading: 50,
    t1_rate: 6.5,
    t2_rate: 2.5
  });

  assert.equal(created.user_id, "u1");
  assert.equal(created.reading_date, "2026-01-15");
  assert.equal(calls[0][0], "begin");
  assert.equal(calls.at(-1)[0], "commit");
});

test("PocketBase SQLite migration imports users and readings idempotently", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "pb-migrate-test-"));
  const dbPath = join(workDir, "data.db");

  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        password TEXT NOT NULL,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      CREATE TABLE electricity_readings (
        id TEXT PRIMARY KEY,
        user TEXT NOT NULL,
        reading_date TEXT NOT NULL,
        t1_reading REAL NOT NULL,
        t2_reading REAL NOT NULL,
        t1_rate REAL NOT NULL,
        t2_rate REAL NOT NULL,
        is_paid INTEGER NOT NULL,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
    `);
    db.prepare(
      "INSERT INTO users (id, email, password, created, updated) VALUES (?, ?, ?, ?, ?)"
    ).run("pb-user-1", "uhha88@mail.ru", "$2a$10$legacybcrypt", "2026-01-01 00:00:00.000Z", "2026-01-01 00:00:00.000Z");

    db.prepare(
      `INSERT INTO electricity_readings (id, user, reading_date, t1_reading, t2_reading, t1_rate, t2_rate, is_paid, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run("pb-r-1", "pb-user-1", "2026-01-01 00:00:00.000Z", 1000, 500, 6.25, 2.5, 1, "2026-01-01", "2026-01-01");
    db.prepare(
      `INSERT INTO electricity_readings (id, user, reading_date, t1_reading, t2_reading, t1_rate, t2_rate, is_paid, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run("pb-r-2", "pb-user-1", "2026-02-01 00:00:00.000Z", 1120, 560, 6.25, 2.5, 0, "2026-02-01", "2026-02-01");
    db.close();

    const exported = readPocketBaseSqlite(dbPath);
    assert.equal(exported.users.length, 1);
    assert.equal(exported.readings.length, 2);

    const store = createMemoryStore();
    const firstRun = await migrateDataToStore(exported, store, {
      defaultPassword: "TempPassword123"
    });
    assert.deepEqual(firstRun, {
      usersTotal: 1,
      usersCreated: 1,
      usersSkipped: 0,
      readingsTotal: 2,
      readingsCreated: 2,
      readingsSkipped: 0
    });

    // Migrated user can sign in with new scrypt password and see both readings
    const migratedUser = await store.findUserByEmail("uhha88@mail.ru");
    assert.equal(await verifyPassword("TempPassword123", migratedUser.password_hash), true);
    const readings = await store.listReadings(migratedUser.id);
    assert.equal(readings.length, 2);
    assert.equal(readings[0].is_paid, true);
    assert.equal(readings[1].is_paid, false);

    // Second run is idempotent
    const secondRun = await migrateDataToStore(exported, store, {
      defaultPassword: "TempPassword123"
    });
    assert.deepEqual(secondRun, {
      usersTotal: 1,
      usersCreated: 0,
      usersSkipped: 1,
      readingsTotal: 2,
      readingsCreated: 0,
      readingsSkipped: 2
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("uploadSpaDirectory uploads static files with IAM header and proper caching", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "spa-upload-test-"));
  const assetsDir = join(workDir, "assets");
  try {
    writeFileSync(join(workDir, "index.html"), "<!doctype html><html></html>");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(assetsDir);
    writeFileSync(join(assetsDir, "app-abc.js"), "console.log('ok');");

    const requests = [];
    const uploaded = await uploadSpaDirectory({
      dir: workDir,
      bucket: "electricity-spa-test",
      iamToken: "iam-token-value",
      fetchImpl: async (url, init) => {
        requests.push({ url, method: init.method, headers: init.headers });
        return { ok: true, status: 200, text: async () => "" };
      }
    });

    assert.equal(uploaded.length, 2);
    const htmlReq = requests.find((r) => r.url.endsWith("/index.html"));
    const jsReq = requests.find((r) => r.url.endsWith("/assets/app-abc.js"));
    assert.equal(htmlReq.headers["X-YaCloud-SubjectToken"], "iam-token-value");
    assert.equal(htmlReq.headers["Cache-Control"], "no-cache");
    assert.match(htmlReq.headers["Content-Type"], /text\/html/);
    assert.equal(jsReq.headers["Cache-Control"], "public, max-age=31536000, immutable");
    assert.match(jsReq.headers["Content-Type"], /javascript/);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("YQL schema and API Gateway OpenAPI spec declare required tables and routes", () => {
  const yql = readFileSync(
    new URL("../../electricity/yandex/schema/schema.yql", import.meta.url),
    "utf8"
  );
  const statements = splitYqlStatements(yql);
  assert.equal(statements.length, 2);
  assert.match(statements[0], /CREATE TABLE IF NOT EXISTS users/);
  assert.match(statements[1], /CREATE TABLE IF NOT EXISTS electricity_readings/);

  const gatewayYaml = readFileSync(
    new URL("../../electricity/yandex/api-gateway.yaml", import.meta.url),
    "utf8"
  );
  assert.match(gatewayYaml, /\/api\/\{proxy\+\}:/);
  assert.match(gatewayYaml, /type: cloud_functions/);
  assert.match(gatewayYaml, /type: object_storage/);
  assert.match(gatewayYaml, /error_object: index\.html/);
});

test("bootstrap initializes the app with VITE_BACKEND=yandex and renders auth screen", async () => {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', {
    url: "https://example.apigw.yandexcloud.net/"
  });
  const root = dom.window.document.querySelector("#app");
  const app = await bootstrap({
    env: { VITE_BACKEND: "yandex" },
    root
  });

  try {
    assert.match(root.textContent, /Вход в приложение/);
    assert.ok(root.querySelector('form[data-form="auth"]'));
  } finally {
    app.destroy();
    dom.window.close();
  }
});
