import { createMemoryStore } from "./memory-store.js";

export async function createStoreFromEnv(env = process.env) {
  const mode = String(env.STORE_MODE ?? "").trim().toLowerCase();

  if (mode === "memory" || (!env.YDB_ENDPOINT && !env.YDB_DATABASE)) {
    return createMemoryStore({
      filePath: env.LOCAL_STORE_FILE || null
    });
  }

  const { createYdbStore } = await import("./ydb-store.js");
  return createYdbStore({
    endpoint: env.YDB_ENDPOINT,
    database: env.YDB_DATABASE,
    env
  });
}
