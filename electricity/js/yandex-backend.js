const STORAGE_KEY = "electricity.yandex.session";

const USER_MESSAGES = {
  invalidCredentials: "Неверный email или пароль.",
  duplicateUser: "Пользователь с таким email уже зарегистрирован.",
  weakPassword: "Пароль слишком слабый. Используйте не менее 6 символов.",
  invalidEmail: "Укажите корректный email.",
  duplicateDate: "На эту дату уже есть запись.",
  monotonicity: "Показания нарушают последовательность по датам.",
  unauthorized: "Сессия истекла. Войдите снова.",
  network: "Не удалось подключиться к серверу. Проверьте интернет-соединение.",
  fallback: "Не удалось выполнить запрос. Попробуйте ещё раз."
};

const READING_FIELDS = [
  "reading_date",
  "t1_reading",
  "t2_reading",
  "t1_rate",
  "t2_rate"
];

function persistedReadingInput(input) {
  return Object.fromEntries(READING_FIELDS.map((field) => [field, input[field]]));
}

function normalizeDate(value) {
  const raw = String(value ?? "");
  return raw.length >= 10 ? raw.slice(0, 10) : raw;
}

function mapReading(record) {
  return {
    id: String(record.id),
    user_id: String(record.user_id),
    reading_date: normalizeDate(record.reading_date),
    t1_reading: Number(record.t1_reading),
    t2_reading: Number(record.t2_reading),
    t1_rate: Number(record.t1_rate),
    t2_rate: Number(record.t2_rate),
    is_paid: Boolean(record.is_paid)
  };
}

function sessionFromUser(user) {
  if (!user?.id) {
    return null;
  }

  return {
    user: {
      id: String(user.id),
      email: String(user.email ?? "")
    }
  };
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    }
  };
}

function resolveDefaultStorage() {
  try {
    if (typeof globalThis.localStorage !== "undefined") {
      return globalThis.localStorage;
    }
  } catch {
    // Fall back to in-memory storage when localStorage is restricted.
  }
  return createMemoryStorage();
}

function createApiError(status, payload) {
  const error = new Error(payload?.error || `Request failed with status ${status}`);
  error.status = status;
  error.code = payload?.code || "";
  error.data = payload;
  return error;
}

export function toUserMessage(error) {
  const status = Number(error?.status ?? 0);
  const code = String(error?.code ?? "").toUpperCase();
  const message = String(error?.message ?? error ?? "").toLowerCase();

  if (code === "INVALID_CREDENTIALS" || (status === 401 && message.includes("invalid email or password"))) {
    return USER_MESSAGES.invalidCredentials;
  }

  if (code === "USER_ALREADY_EXISTS") {
    return USER_MESSAGES.duplicateUser;
  }

  if (code === "WEAK_PASSWORD") {
    return USER_MESSAGES.weakPassword;
  }

  if (code === "INVALID_EMAIL") {
    return USER_MESSAGES.invalidEmail;
  }

  if (code === "DUPLICATE_DATE") {
    return USER_MESSAGES.duplicateDate;
  }

  if (code === "MONOTONICITY_VIOLATION") {
    return USER_MESSAGES.monotonicity;
  }

  if (code === "UNAUTHORIZED" || status === 401) {
    return USER_MESSAGES.unauthorized;
  }

  if (
    message.includes("failed to fetch") ||
    message.includes("fetch failed") ||
    message.includes("network request failed") ||
    message.includes("networkerror")
  ) {
    return USER_MESSAGES.network;
  }

  return USER_MESSAGES.fallback;
}

export function createYandexClient(
  config,
  {
    fetch: fetchImpl = (...args) => globalThis.fetch(...args),
    storage = resolveDefaultStorage(),
    storageKey = STORAGE_KEY
  } = {}
) {
  const baseUrl = String(config?.url ?? "/api").replace(/\/+$/, "");
  const listeners = new Set();

  function readStoredSession() {
    try {
      const raw = storage.getItem(storageKey);
      if (!raw) {
        return null;
      }
      const parsed = JSON.parse(raw);
      if (typeof parsed?.token === "string" && parsed.token !== "" && parsed?.user?.id) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  function writeStoredSession(value) {
    try {
      if (value) {
        storage.setItem(storageKey, JSON.stringify(value));
      } else {
        storage.removeItem(storageKey);
      }
    } catch {
      // Ignore storage quota or private-mode errors.
    }
  }

  function emit(event, session) {
    for (const listener of [...listeners]) {
      listener(event, session);
    }
  }

  let current = readStoredSession();

  function setSession(next, { notify = true } = {}) {
    current = next;
    writeStoredSession(next);
    if (notify) {
      const session = sessionFromUser(next?.user);
      emit(session ? "SIGNED_IN" : "SIGNED_OUT", session);
    }
  }

  function clearSession({ notify = true } = {}) {
    setSession(null, { notify });
  }

  async function request(path, { method = "GET", body, auth = true } = {}) {
    const headers = {};
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (auth && current?.token) {
      headers.Authorization = `Bearer ${current.token}`;
    }

    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });

    let payload = null;
    const text = await response.text();
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { error: text };
      }
    }

    if (!response.ok) {
      const error = createApiError(response.status, payload);
      if (response.status === 401 && auth && current) {
        clearSession({ notify: true });
      }
      throw error;
    }

    return payload;
  }

  return {
    baseUrl,
    getToken() {
      return current?.token ?? null;
    },
    getUser() {
      return current?.user ? { ...current.user } : null;
    },
    setSession,
    clearSession,
    request,
    onChange(callback) {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    }
  };
}

export function createYandexAuthService(client) {
  return {
    async getSession() {
      if (!client.getToken()) {
        return null;
      }

      try {
        const data = await client.request("/auth/me", { method: "GET", auth: true });
        const session = sessionFromUser(data?.user);
        if (!session) {
          client.clearSession({ notify: false });
          return null;
        }
        client.setSession(
          { token: client.getToken(), user: session.user },
          { notify: false }
        );
        return session;
      } catch (error) {
        if (Number(error?.status) === 401) {
          client.clearSession({ notify: false });
          return null;
        }
        throw error;
      }
    },

    async signUp(email, password) {
      const data = await client.request("/auth/signup", {
        method: "POST",
        auth: false,
        body: { email, password }
      });

      const session = sessionFromUser(data?.user);
      client.setSession({ token: data.token, user: session.user }, { notify: true });
      return {
        user: session.user,
        session
      };
    },

    async signIn(email, password) {
      const data = await client.request("/auth/signin", {
        method: "POST",
        auth: false,
        body: { email, password }
      });

      const session = sessionFromUser(data?.user);
      client.setSession({ token: data.token, user: session.user }, { notify: true });
      return {
        user: session.user,
        session
      };
    },

    async signOut() {
      client.clearSession({ notify: true });
    },

    onAuthStateChange(callback) {
      const unsubscribe = client.onChange(callback);
      return { unsubscribe };
    }
  };
}

export function createYandexReadingsRepository(client) {
  return {
    async list() {
      const data = await client.request("/readings", { method: "GET" });
      return (data?.readings ?? []).map(mapReading);
    },

    async create(_userId, input) {
      const data = await client.request("/readings", {
        method: "POST",
        body: {
          ...persistedReadingInput(input),
          reading_date: normalizeDate(input.reading_date)
        }
      });
      return mapReading(data.reading);
    },

    async saveWithBaseline({ currentId = null, previous, current }) {
      const data = await client.request("/readings/with-baseline", {
        method: "POST",
        body: {
          current_id: currentId,
          previous: {
            reading_date: normalizeDate(previous.reading_date),
            t1_reading: previous.t1_reading,
            t2_reading: previous.t2_reading
          },
          current: {
            ...persistedReadingInput(current),
            reading_date: normalizeDate(current.reading_date)
          }
        }
      });
      return (data?.readings ?? []).map(mapReading);
    },

    async update(_userId, id, input) {
      const data = await client.request(`/readings/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: {
          ...persistedReadingInput(input),
          reading_date: normalizeDate(input.reading_date)
        }
      });
      return mapReading(data.reading);
    },

    async remove(_userId, id) {
      const data = await client.request(`/readings/${encodeURIComponent(id)}`, {
        method: "DELETE"
      });
      return mapReading(data.reading);
    },

    async setPaid(_userId, id, isPaid) {
      const data = await client.request(`/readings/${encodeURIComponent(id)}/paid`, {
        method: "PATCH",
        body: { is_paid: Boolean(isPaid) }
      });
      return mapReading(data.reading);
    }
  };
}
