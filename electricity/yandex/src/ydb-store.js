import { randomUUID } from "node:crypto";

import {
  ApiError,
  assertBaselineConstraints,
  assertReadingConstraints,
  formatReadingRow,
  normalizeEmail,
  sortReadingsByDate
} from "./validation.js";

let cachedYdbSdk = null;

async function loadYdbSdk(injectedSdk = null) {
  if (injectedSdk) {
    return injectedSdk;
  }
  if (!cachedYdbSdk) {
    const mod = await import("ydb-sdk");
    cachedYdbSdk = mod.default ?? mod;
  }
  return cachedYdbSdk;
}

const METADATA_TOKEN_URL =
  "http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token";

function decodeResultSet(resultSet, TypedData) {
  if (!resultSet) {
    return [];
  }
  if (Array.isArray(resultSet.nativeRows)) {
    return resultSet.nativeRows;
  }
  return TypedData.createNativeObjects(resultSet).map((item) => ({ ...item }));
}

async function fetchMetadataToken(fetchImpl = globalThis.fetch) {
  const response = await fetchImpl(METADATA_TOKEN_URL, {
    headers: { "Metadata-Flavor": "Google" }
  });
  if (!response.ok) {
    throw new Error(`Metadata token request failed with status ${response.status}`);
  }
  const payload = await response.json();
  if (!payload?.access_token) {
    throw new Error("Metadata token response did not include access_token");
  }
  return {
    token: payload.access_token,
    expiresAt: Date.now() + Math.max(60, Number(payload.expires_in ?? 3600) - 60) * 1000
  };
}

export async function createDynamicAuthService({
  env = process.env,
  getContextToken = () => null,
  fetchImpl = globalThis.fetch,
  ydbSdk = null
} = {}) {
  const {
    AnonymousAuthService,
    IamAuthService,
    TokenAuthService,
    getSACredentialsFromJson
  } = await loadYdbSdk(ydbSdk);

  if (env.YDB_ANONYMOUS_CREDENTIALS === "1") {
    return new AnonymousAuthService();
  }

  if (env.YDB_SERVICE_ACCOUNT_KEY_FILE_CREDENTIALS) {
    const saCredentials = getSACredentialsFromJson(env.YDB_SERVICE_ACCOUNT_KEY_FILE_CREDENTIALS);
    return new IamAuthService(saCredentials);
  }

  let cachedMetadataToken = null;

  return {
    async getAuthMetadata() {
      const invocationToken = getContextToken();
      if (invocationToken) {
        return new TokenAuthService(invocationToken).getAuthMetadata();
      }

      const envToken = env.YDB_TOKEN || env.YC_IAM_TOKEN;
      if (envToken) {
        return new TokenAuthService(envToken).getAuthMetadata();
      }

      if (!cachedMetadataToken || cachedMetadataToken.expiresAt <= Date.now()) {
        cachedMetadataToken = await fetchMetadataToken(fetchImpl);
      }

      return new TokenAuthService(cachedMetadataToken.token).getAuthMetadata();
    }
  };
}

export function buildYdbConnectionString(endpoint, database) {
  const cleanEndpoint = String(endpoint ?? "").trim().replace(/\/+$/, "");
  const cleanDatabase = String(database ?? "").trim();

  if (!cleanEndpoint || !cleanDatabase) {
    throw new Error("YDB_ENDPOINT and YDB_DATABASE must be configured.");
  }

  const normalizedDb = cleanDatabase.startsWith("/") ? cleanDatabase : `/${cleanDatabase}`;
  return `${cleanEndpoint}/?database=${normalizedDb}`;
}

export function createYdbStore({
  endpoint,
  database,
  env = process.env,
  driver: injectedDriver = null,
  ydbSdk = null,
  readyTimeoutMs = 10000,
  now = () => new Date().toISOString()
} = {}) {
  let latestContextToken = null;
  let driverPromise = null;

  async function getSdk() {
    return loadYdbSdk(ydbSdk);
  }

  async function getDriver() {
    if (injectedDriver) {
      return injectedDriver;
    }

    if (!driverPromise) {
      driverPromise = (async () => {
        const sdk = await getSdk();
        const connectionString = buildYdbConnectionString(endpoint, database);
        const authService = await createDynamicAuthService({
          env,
          getContextToken: () => latestContextToken,
          ydbSdk: sdk
        });
        const driver = new sdk.Driver({ connectionString, authService });
        const isReady = await driver.ready(readyTimeoutMs);
        if (!isReady) {
          await driver.destroy().catch(() => {});
          driverPromise = null;
          throw new Error(`YDB driver did not become ready within ${readyTimeoutMs}ms.`);
        }
        return driver;
      })();
    }

    return driverPromise;
  }

  async function withTx(callback) {
    const driver = await getDriver();
    const sdk = await getSdk();
    return driver.tableClient.withSessionRetry(async (session) => {
      const txMeta = await session.beginTransaction({ serializableReadWrite: {} });
      const txControl = { txId: txMeta.id };
      try {
        const result = await callback(session, txControl, sdk);
        await session.commitTransaction({ txId: txMeta.id });
        return result;
      } catch (error) {
        await session.rollbackTransaction({ txId: txMeta.id }).catch(() => {});
        throw error;
      }
    });
  }

  async function selectUserReadingsInTx(session, txControl, userId, sdk) {
    const { TypedData, TypedValues } = sdk;
    const query = `
      DECLARE $user_id AS Utf8;
      SELECT id, user_id, reading_date, t1_reading, t2_reading, t1_rate, t2_rate, is_paid, created_at, updated_at
      FROM electricity_readings
      WHERE user_id = $user_id
      ORDER BY reading_date ASC;
    `;
    const { resultSets } = await session.executeQuery(
      query,
      { $user_id: TypedValues.utf8(String(userId)) },
      txControl
    );
    return sortReadingsByDate(decodeResultSet(resultSets[0], TypedData).map(formatReadingRow));
  }

  async function upsertReadingInTx(session, txControl, row, sdk) {
    const { TypedValues } = sdk;
    const query = `
      DECLARE $user_id AS Utf8;
      DECLARE $id AS Utf8;
      DECLARE $reading_date AS Utf8;
      DECLARE $t1_reading AS Double;
      DECLARE $t2_reading AS Double;
      DECLARE $t1_rate AS Double;
      DECLARE $t2_rate AS Double;
      DECLARE $is_paid AS Bool;
      DECLARE $created_at AS Utf8;
      DECLARE $updated_at AS Utf8;
      UPSERT INTO electricity_readings (
        user_id, id, reading_date, t1_reading, t2_reading, t1_rate, t2_rate, is_paid, created_at, updated_at
      ) VALUES (
        $user_id, $id, $reading_date, $t1_reading, $t2_reading, $t1_rate, $t2_rate, $is_paid, $created_at, $updated_at
      );
    `;

    await session.executeQuery(
      query,
      {
        $user_id: TypedValues.utf8(String(row.user_id)),
        $id: TypedValues.utf8(String(row.id)),
        $reading_date: TypedValues.utf8(String(row.reading_date)),
        $t1_reading: TypedValues.double(Number(row.t1_reading)),
        $t2_reading: TypedValues.double(Number(row.t2_reading)),
        $t1_rate: TypedValues.double(Number(row.t1_rate)),
        $t2_rate: TypedValues.double(Number(row.t2_rate)),
        $is_paid: TypedValues.bool(Boolean(row.is_paid)),
        $created_at: TypedValues.utf8(String(row.created_at)),
        $updated_at: TypedValues.utf8(String(row.updated_at))
      },
      txControl
    );
  }

  return {
    kind: "ydb",

    setInvocationContext(context) {
      if (context?.token?.access_token) {
        latestContextToken = context.token.access_token;
      }
    },

    async findUserByEmail(email) {
      const normalized = normalizeEmail(email);
      const driver = await getDriver();
      const { AUTO_TX, TypedData, TypedValues } = await getSdk();
      return driver.tableClient.withSessionRetry(async (session) => {
        const query = `
          DECLARE $email AS Utf8;
          SELECT id, email, password_hash, created_at, updated_at
          FROM users VIEW idx_users_email
          WHERE email = $email
          LIMIT 1;
        `;
        const { resultSets } = await session.executeQuery(
          query,
          { $email: TypedValues.utf8(normalized) },
          AUTO_TX
        );
        const rows = decodeResultSet(resultSets[0], TypedData);
        return rows[0] ?? null;
      });
    },

    async findUserById(id) {
      const driver = await getDriver();
      const { AUTO_TX, TypedData, TypedValues } = await getSdk();
      return driver.tableClient.withSessionRetry(async (session) => {
        const query = `
          DECLARE $id AS Utf8;
          SELECT id, email, password_hash, created_at, updated_at
          FROM users
          WHERE id = $id
          LIMIT 1;
        `;
        const { resultSets } = await session.executeQuery(
          query,
          { $id: TypedValues.utf8(String(id)) },
          AUTO_TX
        );
        const rows = decodeResultSet(resultSets[0], TypedData);
        return rows[0] ?? null;
      });
    },

    async createUser({ id = randomUUID(), email, passwordHash }) {
      const normalized = normalizeEmail(email);
      const timestamp = now();
      const user = {
        id: String(id),
        email: normalized,
        password_hash: String(passwordHash),
        created_at: timestamp,
        updated_at: timestamp
      };

      return withTx(async (session, txControl, { TypedData, TypedValues }) => {
        const checkQuery = `
          DECLARE $email AS Utf8;
          SELECT id FROM users VIEW idx_users_email WHERE email = $email LIMIT 1;
        `;
        const { resultSets } = await session.executeQuery(
          checkQuery,
          { $email: TypedValues.utf8(normalized) },
          txControl
        );
        if (decodeResultSet(resultSets[0], TypedData).length > 0) {
          throw new ApiError(409, "USER_ALREADY_EXISTS", "A user with this email already exists.");
        }

        const insertQuery = `
          DECLARE $id AS Utf8;
          DECLARE $email AS Utf8;
          DECLARE $password_hash AS Utf8;
          DECLARE $created_at AS Utf8;
          DECLARE $updated_at AS Utf8;
          INSERT INTO users (id, email, password_hash, created_at, updated_at)
          VALUES ($id, $email, $password_hash, $created_at, $updated_at);
        `;
        await session.executeQuery(
          insertQuery,
          {
            $id: TypedValues.utf8(user.id),
            $email: TypedValues.utf8(user.email),
            $password_hash: TypedValues.utf8(user.password_hash),
            $created_at: TypedValues.utf8(user.created_at),
            $updated_at: TypedValues.utf8(user.updated_at)
          },
          txControl
        );

        return user;
      });
    },

    async listReadings(userId) {
      const driver = await getDriver();
      const sdk = await getSdk();
      return driver.tableClient.withSessionRetry(async (session) => {
        return selectUserReadingsInTx(session, sdk.AUTO_TX, userId, sdk);
      });
    },

    async createReading(userId, input, { id = randomUUID(), is_paid = false } = {}) {
      const uid = String(userId);
      return withTx(async (session, txControl, sdk) => {
        const existing = await selectUserReadingsInTx(session, txControl, uid, sdk);
        assertReadingConstraints(existing, input, null);

        const timestamp = now();
        const row = {
          id: String(id),
          user_id: uid,
          reading_date: input.reading_date,
          t1_reading: input.t1_reading,
          t2_reading: input.t2_reading,
          t1_rate: input.t1_rate,
          t2_rate: input.t2_rate,
          is_paid: Boolean(is_paid),
          created_at: timestamp,
          updated_at: timestamp
        };

        await upsertReadingInTx(session, txControl, row, sdk);
        return formatReadingRow(row);
      });
    },

    async saveWithBaseline(userId, { currentId = null, previous, current }) {
      const uid = String(userId);
      return withTx(async (session, txControl, sdk) => {
        const { TypedData, TypedValues } = sdk;
        const existing = await selectUserReadingsInTx(session, txControl, uid, sdk);

        let existingCurrent = null;
        if (currentId) {
          const selectOne = `
            DECLARE $user_id AS Utf8;
            DECLARE $id AS Utf8;
            SELECT id, user_id, reading_date, t1_reading, t2_reading, t1_rate, t2_rate, is_paid, created_at, updated_at
            FROM electricity_readings
            WHERE user_id = $user_id AND id = $id
            LIMIT 1;
          `;
          const { resultSets } = await session.executeQuery(
            selectOne,
            {
              $user_id: TypedValues.utf8(uid),
              $id: TypedValues.utf8(String(currentId))
            },
            txControl
          );
          existingCurrent = decodeResultSet(resultSets[0], TypedData)[0] ?? null;
          if (!existingCurrent) {
            throw new ApiError(404, "NOT_FOUND", "Reading not found.");
          }
        }

        assertBaselineConstraints(existing, { currentId, previous, current });

        const timestamp = now();
        const baselineRow = {
          id: randomUUID(),
          user_id: uid,
          reading_date: previous.reading_date,
          t1_reading: previous.t1_reading,
          t2_reading: previous.t2_reading,
          t1_rate: current.t1_rate,
          t2_rate: current.t2_rate,
          is_paid: false,
          created_at: timestamp,
          updated_at: timestamp
        };

        const currentRow = existingCurrent
          ? {
              ...existingCurrent,
              reading_date: current.reading_date,
              t1_reading: current.t1_reading,
              t2_reading: current.t2_reading,
              t1_rate: current.t1_rate,
              t2_rate: current.t2_rate,
              updated_at: timestamp
            }
          : {
              id: randomUUID(),
              user_id: uid,
              reading_date: current.reading_date,
              t1_reading: current.t1_reading,
              t2_reading: current.t2_reading,
              t1_rate: current.t1_rate,
              t2_rate: current.t2_rate,
              is_paid: false,
              created_at: timestamp,
              updated_at: timestamp
            };

        await upsertReadingInTx(session, txControl, baselineRow, sdk);
        await upsertReadingInTx(session, txControl, currentRow, sdk);

        return sortReadingsByDate([
          formatReadingRow(baselineRow),
          formatReadingRow(currentRow)
        ]);
      });
    },

    async updateReading(userId, id, input) {
      const uid = String(userId);
      const rid = String(id);
      return withTx(async (session, txControl, sdk) => {
        const { TypedData, TypedValues } = sdk;
        const selectOne = `
          DECLARE $user_id AS Utf8;
          DECLARE $id AS Utf8;
          SELECT id, user_id, reading_date, t1_reading, t2_reading, t1_rate, t2_rate, is_paid, created_at, updated_at
          FROM electricity_readings
          WHERE user_id = $user_id AND id = $id
          LIMIT 1;
        `;
        const { resultSets } = await session.executeQuery(
          selectOne,
          {
            $user_id: TypedValues.utf8(uid),
            $id: TypedValues.utf8(rid)
          },
          txControl
        );
        const existingRow = decodeResultSet(resultSets[0], TypedData)[0] ?? null;
        if (!existingRow) {
          throw new ApiError(404, "NOT_FOUND", "Reading not found.");
        }

        const existing = await selectUserReadingsInTx(session, txControl, uid, sdk);
        assertReadingConstraints(existing, input, rid);

        const updated = {
          ...existingRow,
          reading_date: input.reading_date,
          t1_reading: input.t1_reading,
          t2_reading: input.t2_reading,
          t1_rate: input.t1_rate,
          t2_rate: input.t2_rate,
          updated_at: now()
        };

        await upsertReadingInTx(session, txControl, updated, sdk);
        return formatReadingRow(updated);
      });
    },

    async setReadingPaid(userId, id, isPaid) {
      const uid = String(userId);
      const rid = String(id);
      return withTx(async (session, txControl, sdk) => {
        const { TypedData, TypedValues } = sdk;
        const selectOne = `
          DECLARE $user_id AS Utf8;
          DECLARE $id AS Utf8;
          SELECT id, user_id, reading_date, t1_reading, t2_reading, t1_rate, t2_rate, is_paid, created_at, updated_at
          FROM electricity_readings
          WHERE user_id = $user_id AND id = $id
          LIMIT 1;
        `;
        const { resultSets } = await session.executeQuery(
          selectOne,
          {
            $user_id: TypedValues.utf8(uid),
            $id: TypedValues.utf8(rid)
          },
          txControl
        );
        const existingRow = decodeResultSet(resultSets[0], TypedData)[0] ?? null;
        if (!existingRow) {
          throw new ApiError(404, "NOT_FOUND", "Reading not found.");
        }

        const updated = {
          ...existingRow,
          is_paid: Boolean(isPaid),
          updated_at: now()
        };

        await upsertReadingInTx(session, txControl, updated, sdk);
        return formatReadingRow(updated);
      });
    },

    async deleteReading(userId, id) {
      const uid = String(userId);
      const rid = String(id);
      return withTx(async (session, txControl, sdk) => {
        const { TypedData, TypedValues } = sdk;
        const selectOne = `
          DECLARE $user_id AS Utf8;
          DECLARE $id AS Utf8;
          SELECT id, user_id, reading_date, t1_reading, t2_reading, t1_rate, t2_rate, is_paid, created_at, updated_at
          FROM electricity_readings
          WHERE user_id = $user_id AND id = $id
          LIMIT 1;
        `;
        const { resultSets } = await session.executeQuery(
          selectOne,
          {
            $user_id: TypedValues.utf8(uid),
            $id: TypedValues.utf8(rid)
          },
          txControl
        );
        const existingRow = decodeResultSet(resultSets[0], TypedData)[0] ?? null;
        if (!existingRow) {
          throw new ApiError(404, "NOT_FOUND", "Reading not found.");
        }

        const deleteQuery = `
          DECLARE $user_id AS Utf8;
          DECLARE $id AS Utf8;
          DELETE FROM electricity_readings
          WHERE user_id = $user_id AND id = $id;
        `;
        await session.executeQuery(
          deleteQuery,
          {
            $user_id: TypedValues.utf8(uid),
            $id: TypedValues.utf8(rid)
          },
          txControl
        );

        return formatReadingRow(existingRow);
      });
    },

    async destroy() {
      if (driverPromise) {
        const driver = await driverPromise.catch(() => null);
        driverPromise = null;
        await driver?.destroy().catch(() => {});
      }
    }
  };
}
