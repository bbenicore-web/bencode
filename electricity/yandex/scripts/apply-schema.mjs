#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildYdbConnectionString, createDynamicAuthService } from "../src/ydb-store.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = resolve(__dirname, "../schema/schema.yql");

export function splitYqlStatements(sqlText) {
  return sqlText
    .split(";")
    .map((chunk) =>
      chunk
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim()
    )
    .filter(Boolean);
}

export async function applySchema({
  endpoint = process.env.YDB_ENDPOINT,
  database = process.env.YDB_DATABASE,
  env = process.env,
  schemaPath = SCHEMA_PATH
} = {}) {
  const ydbMod = await import("ydb-sdk");
  const { Driver } = ydbMod.default ?? ydbMod;
  const sqlText = readFileSync(schemaPath, "utf8");
  const statements = splitYqlStatements(sqlText);
  const connectionString = buildYdbConnectionString(endpoint, database);
  const authService = await createDynamicAuthService({ env, ydbSdk: ydbMod.default ?? ydbMod });

  const driver = new Driver({ connectionString, authService });
  const ready = await driver.ready(15000);
  if (!ready) {
    await driver.destroy().catch(() => {});
    throw new Error("Timed out waiting for YDB driver to become ready.");
  }

  try {
    await driver.tableClient.withSessionRetry(async (session) => {
      for (const statement of statements) {
        await session.executeSchemeQuery(statement);
      }
    });
    return { appliedStatements: statements.length };
  } finally {
    await driver.destroy();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = await applySchema();
  console.log(`Applied ${result.appliedStatements} YQL schema statements to YDB.`);
}
