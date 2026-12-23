import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  ApiError,
  assertBaselineConstraints,
  assertReadingConstraints,
  formatReadingRow,
  normalizeEmail,
  sortReadingsByDate
} from "./validation.js";

function clone(value) {
  return structuredClone(value);
}

export function createMemoryStore({ filePath = null, now = () => new Date().toISOString() } = {}) {
  const usersById = new Map();
  const userIdsByEmail = new Map();
  const readingsByUser = new Map();

  function loadFromFile() {
    if (!filePath || !existsSync(filePath)) {
      return;
    }

    const raw = readFileSync(filePath, "utf8").trim();
    if (!raw) {
      return;
    }

    const data = JSON.parse(raw);
    for (const user of data.users ?? []) {
      const normalized = {
        ...user,
        email: normalizeEmail(user.email)
      };
      usersById.set(normalized.id, normalized);
      userIdsByEmail.set(normalized.email, normalized.id);
    }

    for (const reading of data.readings ?? []) {
      const formatted = formatReadingRow(reading);
      const userMap = readingsByUser.get(formatted.user_id) ?? new Map();
      userMap.set(formatted.id, {
        ...formatted,
        created_at: reading.created_at ?? now(),
        updated_at: reading.updated_at ?? now()
      });
      readingsByUser.set(formatted.user_id, userMap);
    }
  }

  function persistToFile() {
    if (!filePath) {
      return;
    }

    mkdirSync(dirname(filePath), { recursive: true });
    const readings = [];
    for (const userMap of readingsByUser.values()) {
      for (const row of userMap.values()) {
        readings.push(row);
      }
    }

    const payload = {
      users: [...usersById.values()],
      readings
    };
    writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  }

  function getUserReadingsArray(userId) {
    const userMap = readingsByUser.get(userId);
    if (!userMap) {
      return [];
    }
    return sortReadingsByDate([...userMap.values()].map(formatReadingRow));
  }

  loadFromFile();

  return {
    kind: "memory",

    setInvocationContext() {},

    async findUserByEmail(email) {
      const normalized = normalizeEmail(email);
      const id = userIdsByEmail.get(normalized);
      return id ? clone(usersById.get(id)) : null;
    },

    async findUserById(id) {
      const user = usersById.get(String(id));
      return user ? clone(user) : null;
    },

    async createUser({ id = randomUUID(), email, passwordHash }) {
      const normalized = normalizeEmail(email);
      if (userIdsByEmail.has(normalized)) {
        throw new ApiError(409, "USER_ALREADY_EXISTS", "A user with this email already exists.");
      }

      const timestamp = now();
      const user = {
        id: String(id),
        email: normalized,
        password_hash: String(passwordHash),
        created_at: timestamp,
        updated_at: timestamp
      };

      usersById.set(user.id, user);
      userIdsByEmail.set(normalized, user.id);
      persistToFile();
      return clone(user);
    },

    async listReadings(userId) {
      return getUserReadingsArray(String(userId));
    },

    async createReading(userId, input, { id = randomUUID(), is_paid = false } = {}) {
      const uid = String(userId);
      const existing = getUserReadingsArray(uid);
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

      const userMap = readingsByUser.get(uid) ?? new Map();
      userMap.set(row.id, row);
      readingsByUser.set(uid, userMap);
      persistToFile();
      return formatReadingRow(row);
    },

    async saveWithBaseline(userId, { currentId = null, previous, current }) {
      const uid = String(userId);
      const userMap = readingsByUser.get(uid) ?? new Map();
      const existing = getUserReadingsArray(uid);

      if (currentId && !userMap.has(String(currentId))) {
        throw new ApiError(404, "NOT_FOUND", "Reading not found.");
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

      let currentRow;
      if (currentId) {
        const prev = userMap.get(String(currentId));
        currentRow = {
          ...prev,
          reading_date: current.reading_date,
          t1_reading: current.t1_reading,
          t2_reading: current.t2_reading,
          t1_rate: current.t1_rate,
          t2_rate: current.t2_rate,
          updated_at: timestamp
        };
      } else {
        currentRow = {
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
      }

      userMap.set(baselineRow.id, baselineRow);
      userMap.set(currentRow.id, currentRow);
      readingsByUser.set(uid, userMap);
      persistToFile();

      return sortReadingsByDate([
        formatReadingRow(baselineRow),
        formatReadingRow(currentRow)
      ]);
    },

    async updateReading(userId, id, input) {
      const uid = String(userId);
      const rid = String(id);
      const userMap = readingsByUser.get(uid);
      const existingRow = userMap?.get(rid);
      if (!existingRow) {
        throw new ApiError(404, "NOT_FOUND", "Reading not found.");
      }

      const existing = getUserReadingsArray(uid);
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

      userMap.set(rid, updated);
      persistToFile();
      return formatReadingRow(updated);
    },

    async setReadingPaid(userId, id, isPaid) {
      const uid = String(userId);
      const rid = String(id);
      const userMap = readingsByUser.get(uid);
      const existingRow = userMap?.get(rid);
      if (!existingRow) {
        throw new ApiError(404, "NOT_FOUND", "Reading not found.");
      }

      const updated = {
        ...existingRow,
        is_paid: Boolean(isPaid),
        updated_at: now()
      };

      userMap.set(rid, updated);
      persistToFile();
      return formatReadingRow(updated);
    },

    async deleteReading(userId, id) {
      const uid = String(userId);
      const rid = String(id);
      const userMap = readingsByUser.get(uid);
      const existingRow = userMap?.get(rid);
      if (!existingRow) {
        throw new ApiError(404, "NOT_FOUND", "Reading not found.");
      }

      userMap.delete(rid);
      persistToFile();
      return formatReadingRow(existingRow);
    },

    async destroy() {}
  };
}
