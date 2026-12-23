#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { hashPassword } from "../src/auth.js";
import { createMemoryStore } from "../src/memory-store.js";
import { createStoreFromEnv } from "../src/store.js";
import { normalizeDate, normalizeEmail, sortReadingsByDate } from "../src/validation.js";

function parseArgs(argv) {
  const args = {
    sqlite: null,
    json: null,
    dumpJson: null,
    storeFile: null,
    defaultPassword: process.env.MIGRATION_DEFAULT_PASSWORD ?? null,
    passwordMapFile: null,
    dryRun: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === "--sqlite" && next) {
      args.sqlite = resolve(next);
      i += 1;
    } else if (flag === "--json" && next) {
      args.json = resolve(next);
      i += 1;
    } else if (flag === "--dump-json" && next) {
      args.dumpJson = resolve(next);
      i += 1;
    } else if (flag === "--store-file" && next) {
      args.storeFile = resolve(next);
      i += 1;
    } else if (flag === "--default-password" && next) {
      args.defaultPassword = next;
      i += 1;
    } else if (flag === "--password-map" && next) {
      args.passwordMapFile = resolve(next);
      i += 1;
    } else if (flag === "--dry-run") {
      args.dryRun = true;
    }
  }

  return args;
}

export function readPocketBaseSqlite(sqlitePath) {
  const db = new DatabaseSync(sqlitePath, { open: true, readOnly: true });
  try {
    const users = db
      .prepare("SELECT id, email, created, updated FROM users ORDER BY created ASC")
      .all();

    const readings = db
      .prepare(
        `SELECT id, user, reading_date, t1_reading, t2_reading, t1_rate, t2_rate, is_paid, created, updated
         FROM electricity_readings
         ORDER BY reading_date ASC`
      )
      .all();

    return normalizeExportData({ users, readings });
  } finally {
    db.close();
  }
}

export function normalizeExportData(raw) {
  const users = (raw?.users ?? []).map((u) => ({
    id: String(u.id),
    email: normalizeEmail(u.email),
    password_hash: typeof u.password_hash === "string" && u.password_hash.startsWith("scrypt$")
      ? u.password_hash
      : null,
    created_at: u.created_at ?? u.created ?? new Date().toISOString(),
    updated_at: u.updated_at ?? u.updated ?? new Date().toISOString()
  }));

  const readings = (raw?.readings ?? []).map((r) => ({
    id: String(r.id),
    user_id: String(r.user_id ?? r.user),
    reading_date: normalizeDate(r.reading_date),
    t1_reading: Number(r.t1_reading),
    t2_reading: Number(r.t2_reading),
    t1_rate: Number(r.t1_rate),
    t2_rate: Number(r.t2_rate),
    is_paid: Boolean(r.is_paid)
  }));

  return { users, readings };
}

export async function migrateDataToStore(
  data,
  store,
  { defaultPassword = null, passwordMap = {}, dryRun = false } = {}
) {
  const normalizedPasswords = Object.fromEntries(
    Object.entries(passwordMap).map(([email, pw]) => [normalizeEmail(email), String(pw)])
  );

  const summary = {
    usersTotal: data.users.length,
    usersCreated: 0,
    usersSkipped: 0,
    readingsTotal: data.readings.length,
    readingsCreated: 0,
    readingsSkipped: 0
  };

  const userIdMap = new Map();

  for (const user of data.users) {
    const existing = await store.findUserByEmail(user.email);
    if (existing) {
      userIdMap.set(user.id, existing.id);
      summary.usersSkipped += 1;
      continue;
    }

    let passwordHash = user.password_hash;
    if (!passwordHash) {
      const plainPassword = normalizedPasswords[user.email] ?? defaultPassword;
      if (!plainPassword || plainPassword.length < 6) {
        throw new Error(
          `Missing password (>= 6 chars) for migrated user "${user.email}". ` +
            `Pass --default-password, MIGRATION_DEFAULT_PASSWORD, or --password-map.`
        );
      }
      passwordHash = await hashPassword(plainPassword);
    }

    if (dryRun) {
      userIdMap.set(user.id, user.id);
      summary.usersCreated += 1;
      continue;
    }

    const created = await store.createUser({
      id: user.id,
      email: user.email,
      passwordHash
    });
    userIdMap.set(user.id, created.id);
    summary.usersCreated += 1;
  }

  const readingsBySourceUser = new Map();
  for (const reading of data.readings) {
    const list = readingsBySourceUser.get(reading.user_id) ?? [];
    list.push(reading);
    readingsBySourceUser.set(reading.user_id, list);
  }

  for (const [sourceUserId, userReadings] of readingsBySourceUser.entries()) {
    const targetUserId = userIdMap.get(sourceUserId);
    if (!targetUserId) {
      throw new Error(`Reading references unknown source user "${sourceUserId}".`);
    }

    const existingReadings = await store.listReadings(targetUserId);
    const existingDates = new Set(existingReadings.map((row) => row.reading_date));

    for (const reading of sortReadingsByDate(userReadings)) {
      if (existingDates.has(reading.reading_date)) {
        summary.readingsSkipped += 1;
        continue;
      }

      if (!dryRun) {
        await store.createReading(
          targetUserId,
          {
            reading_date: reading.reading_date,
            t1_reading: reading.t1_reading,
            t2_reading: reading.t2_reading,
            t1_rate: reading.t1_rate,
            t2_rate: reading.t2_rate
          },
          { id: reading.id, is_paid: reading.is_paid }
        );
      }
      existingDates.add(reading.reading_date);
      summary.readingsCreated += 1;
    }
  }

  return summary;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.sqlite && !args.json) {
    console.error(
      "Usage: node electricity/yandex/scripts/migrate-pocketbase.mjs " +
        "(--sqlite <pb_data/data.db> | --json <export.json>) " +
        "[--default-password <pass>] [--password-map <map.json>] [--dump-json <out.json>] [--store-file <file.json>] [--dry-run]"
    );
    process.exit(1);
  }

  const data = args.sqlite
    ? readPocketBaseSqlite(args.sqlite)
    : normalizeExportData(JSON.parse(readFileSync(args.json, "utf8")));

  if (args.dumpJson) {
    writeFileSync(args.dumpJson, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    console.log(`Dumped normalized export to ${args.dumpJson}`);
  }

  const passwordMap = args.passwordMapFile
    ? JSON.parse(readFileSync(args.passwordMapFile, "utf8"))
    : {};

  const store = args.storeFile
    ? createMemoryStore({ filePath: args.storeFile })
    : await createStoreFromEnv(process.env);

  try {
    const summary = await migrateDataToStore(data, store, {
      defaultPassword: args.defaultPassword,
      passwordMap,
      dryRun: args.dryRun
    });
    console.log(JSON.stringify({ dryRun: args.dryRun, store: store.kind, ...summary }, null, 2));
  } finally {
    await store.destroy();
  }
}
