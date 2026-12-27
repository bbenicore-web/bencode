import { dummyPasswordWork, hashPassword, signJwt, verifyJwt, verifyPassword } from "./auth.js";
import {
  ApiError,
  validateBaselinePayload,
  validateCredentials,
  validateReadingInput
} from "./validation.js";

const MAX_BODY_BYTES = 64 * 1024;

function getHeader(headers, targetName) {
  if (!headers || typeof headers !== "object") {
    return "";
  }
  const needle = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === needle) {
      return Array.isArray(value) ? String(value[0] ?? "") : String(value ?? "");
    }
  }
  return "";
}

function buildCorsHeaders(event, corsOrigin) {
  const requestOrigin = getHeader(event?.headers, "origin");
  let allowOrigin = corsOrigin || "*";

  if (corsOrigin && corsOrigin !== "*" && requestOrigin) {
    const allowed = corsOrigin
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    allowOrigin = allowed.includes(requestOrigin) ? requestOrigin : allowed[0] ?? "*";
  }

  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin"
  };
}

function jsonResponse(statusCode, payload, corsHeaders) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders
    },
    body: JSON.stringify(payload)
  };
}

function extractRoutePath(event) {
  // Yandex API Gateway passes `url` (e.g. "/api/readings?foo=bar") and optionally `params.proxy`.
  let rawPath = "";

  if (typeof event?.url === "string" && event.url.trim() !== "") {
    try {
      rawPath = new URL(event.url, "http://localhost").pathname;
    } catch {
      rawPath = event.url.split("?")[0];
    }
  } else if (typeof event?.path === "string" && event.path.trim() !== "") {
    rawPath = event.path.split("?")[0];
  } else if (typeof event?.params?.proxy === "string") {
    rawPath = `/${event.params.proxy}`;
  } else {
    rawPath = "/";
  }

  // Normalize leading "/api" prefix when routed through API Gateway.
  if (rawPath === "/api" || rawPath === "/api/") {
    rawPath = "/";
  } else if (rawPath.startsWith("/api/")) {
    rawPath = rawPath.slice(4);
  }

  if (rawPath.length > 1 && rawPath.endsWith("/")) {
    rawPath = rawPath.slice(0, -1);
  }

  return rawPath || "/";
}

function parseJsonBody(event) {
  if (event?.body == null || event.body === "") {
    return {};
  }

  const rawText = event.isBase64Encoded
    ? Buffer.from(String(event.body), "base64").toString("utf8")
    : String(event.body);

  if (Buffer.byteLength(rawText, "utf8") > MAX_BODY_BYTES) {
    throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds size limit.");
  }

  if (rawText.trim() === "") {
    return {};
  }

  try {
    return JSON.parse(rawText);
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON.");
  }
}

function extractBearerToken(event) {
  const header = getHeader(event?.headers, "authorization").trim();
  if (!header.toLowerCase().startsWith("bearer ")) {
    return null;
  }
  const token = header.slice(7).trim();
  return token || null;
}

function publicUser(user) {
  return {
    id: String(user.id),
    email: String(user.email)
  };
}

export function createRouter({ store, jwtSecret, jwtTtlSeconds, corsOrigin = "*" }) {
  function requireJwtSecret() {
    if (typeof jwtSecret !== "string" || jwtSecret.length < 16) {
      throw new ApiError(500, "MISCONFIGURED", "Server JWT_SECRET is not configured.");
    }
    return jwtSecret;
  }

  async function requireAuthUser(event) {
    const token = extractBearerToken(event);
    if (!token) {
      throw new ApiError(401, "UNAUTHORIZED", "Authentication required.");
    }

    const claims = verifyJwt(token, requireJwtSecret());
    if (!claims) {
      throw new ApiError(401, "UNAUTHORIZED", "Session token is invalid or expired.");
    }

    const user = await store.findUserById(claims.sub);
    if (!user) {
      throw new ApiError(401, "UNAUTHORIZED", "User no longer exists.");
    }

    return user;
  }

  return async function handleRequest(event, context = {}) {
    const corsHeaders = buildCorsHeaders(event, corsOrigin);
    const method = String(event?.httpMethod ?? event?.requestContext?.http?.method ?? "GET").toUpperCase();

    if (method === "OPTIONS") {
      return {
        statusCode: 204,
        headers: corsHeaders,
        body: ""
      };
    }

    store.setInvocationContext?.(context);
    const path = extractRoutePath(event);

    try {
      if (method === "GET" && (path === "/health" || path === "/")) {
        return jsonResponse(
          200,
          { ok: true, backend: "yandex", store: store.kind ?? "unknown" },
          corsHeaders
        );
      }

      if (method === "POST" && path === "/auth/signup") {
        const body = parseJsonBody(event);
        const { email, password } = validateCredentials(body.email, body.password, {
          requireStrongPassword: true
        });
        const passwordHash = await hashPassword(password);
        const created = await store.createUser({ email, passwordHash });
        const token = signJwt(
          { sub: created.id, email: created.email },
          requireJwtSecret(),
          jwtTtlSeconds ? { ttlSeconds: jwtTtlSeconds } : undefined
        );
        return jsonResponse(201, { token, user: publicUser(created) }, corsHeaders);
      }

      if (method === "POST" && path === "/auth/signin") {
        const body = parseJsonBody(event);
        const { email, password } = validateCredentials(body.email, body.password, {
          requireStrongPassword: false
        });
        const user = await store.findUserByEmail(email);
        if (!user) {
          await dummyPasswordWork(password);
          throw new ApiError(401, "INVALID_CREDENTIALS", "Invalid email or password.");
        }

        const valid = await verifyPassword(password, user.password_hash);
        if (!valid) {
          throw new ApiError(401, "INVALID_CREDENTIALS", "Invalid email or password.");
        }

        const token = signJwt(
          { sub: user.id, email: user.email },
          requireJwtSecret(),
          jwtTtlSeconds ? { ttlSeconds: jwtTtlSeconds } : undefined
        );
        return jsonResponse(200, { token, user: publicUser(user) }, corsHeaders);
      }

      if (method === "GET" && path === "/auth/me") {
        const user = await requireAuthUser(event);
        return jsonResponse(200, { user: publicUser(user) }, corsHeaders);
      }

      if (method === "GET" && path === "/readings") {
        const user = await requireAuthUser(event);
        const readings = await store.listReadings(user.id);
        return jsonResponse(200, { readings }, corsHeaders);
      }

      if (method === "POST" && path === "/readings") {
        const user = await requireAuthUser(event);
        const body = parseJsonBody(event);
        const input = validateReadingInput(body);
        const reading = await store.createReading(user.id, input);
        return jsonResponse(201, { reading }, corsHeaders);
      }

      if (method === "POST" && path === "/readings/with-baseline") {
        const user = await requireAuthUser(event);
        const body = parseJsonBody(event);
        const payload = validateBaselinePayload(body);
        const readings = await store.saveWithBaseline(user.id, payload);
        return jsonResponse(200, { readings }, corsHeaders);
      }

      const paidMatch = path.match(/^\/readings\/([^/]+)\/paid$/);
      if (method === "PATCH" && paidMatch) {
        const user = await requireAuthUser(event);
        const readingId = decodeURIComponent(paidMatch[1]);
        const body = parseJsonBody(event);
        if (typeof body.is_paid !== "boolean") {
          throw new ApiError(400, "VALIDATION_ERROR", "is_paid must be a boolean.");
        }
        const reading = await store.setReadingPaid(user.id, readingId, body.is_paid);
        return jsonResponse(200, { reading }, corsHeaders);
      }

      const itemMatch = path.match(/^\/readings\/([^/]+)$/);
      if (itemMatch) {
        const readingId = decodeURIComponent(itemMatch[1]);

        if (method === "PUT") {
          const user = await requireAuthUser(event);
          const body = parseJsonBody(event);
          const input = validateReadingInput(body);
          const reading = await store.updateReading(user.id, readingId, input);
          return jsonResponse(200, { reading }, corsHeaders);
        }

        if (method === "DELETE") {
          const user = await requireAuthUser(event);
          const reading = await store.deleteReading(user.id, readingId);
          return jsonResponse(200, { reading }, corsHeaders);
        }
      }

      return jsonResponse(404, { code: "NOT_FOUND", error: "Route not found." }, corsHeaders);
    } catch (error) {
      if (error instanceof ApiError) {
        return jsonResponse(
          error.status,
          { code: error.code, error: error.message },
          corsHeaders
        );
      }

      const errMsg = String(error?.message ?? "").toLowerCase();
      if (errMsg.includes("unique") || errMsg.includes("already exists") || errMsg.includes("precondition failed")) {
        return jsonResponse(
          409,
          { code: "CONFLICT", error: "Resource conflict." },
          corsHeaders
        );
      }

      console.error("Unhandled error in Yandex Cloud Function:", error);
      return jsonResponse(
        500,
        { code: "INTERNAL_ERROR", error: "Internal server error." },
        corsHeaders
      );
    }
  };
}
