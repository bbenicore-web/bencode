import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const DEFAULT_JWT_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
const DUMMY_SALT = "00000000000000000000000000000000";

function toBase64Url(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buffer
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function fromBase64Url(input) {
  const normalized = String(input)
    .replaceAll("-", "+")
    .replaceAll("_", "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, "base64");
}

export async function hashPassword(password) {
  if (typeof password !== "string" || password.length === 0) {
    throw new Error("Password must be a non-empty string");
  }

  const salt = randomBytes(16).toString("hex");
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P
  });

  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${Buffer.from(derived).toString("hex")}`;
}

export async function verifyPassword(password, storedHash) {
  if (typeof password !== "string" || typeof storedHash !== "string") {
    return false;
  }

  const parts = storedHash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") {
    // Run constant-work dummy derivation to avoid timing leaks on invalid hash format.
    await scryptAsync(password, DUMMY_SALT, SCRYPT_KEYLEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P
    });
    return false;
  }

  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = parts[4];
  const expectedHex = parts[5];

  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p) || !salt || !expectedHex) {
    return false;
  }

  const expected = Buffer.from(expectedHex, "hex");
  const derived = Buffer.from(
    await scryptAsync(password, salt, expected.length, { N: n, r, p })
  );

  if (derived.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(derived, expected);
}

export async function dummyPasswordWork(password = "dummy-password") {
  await scryptAsync(String(password), DUMMY_SALT, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P
  });
}

export function signJwt(
  { sub, email },
  secret,
  { ttlSeconds = DEFAULT_JWT_TTL_SECONDS, nowSeconds = Math.floor(Date.now() / 1000) } = {}
) {
  if (typeof secret !== "string" || secret.length < 16) {
    throw new Error("JWT_SECRET must be configured (at least 16 characters)");
  }

  const header = toBase64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = toBase64Url(
    JSON.stringify({
      sub: String(sub),
      email: String(email),
      iat: nowSeconds,
      exp: nowSeconds + ttlSeconds
    })
  );
  const signingInput = `${header}.${payload}`;
  const signature = toBase64Url(
    createHmac("sha256", secret).update(signingInput).digest()
  );

  return `${signingInput}.${signature}`;
}

export function verifyJwt(token, secret, { nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  if (typeof token !== "string" || typeof secret !== "string" || secret.length < 16) {
    return null;
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }

  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  let header;
  let payload;

  try {
    header = JSON.parse(fromBase64Url(encodedHeader).toString("utf8"));
    payload = JSON.parse(fromBase64Url(encodedPayload).toString("utf8"));
  } catch {
    return null;
  }

  if (header?.alg !== "HS256" || header?.typ !== "JWT") {
    return null;
  }

  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const expectedSig = createHmac("sha256", secret).update(signingInput).digest();
  let actualSig;
  try {
    actualSig = fromBase64Url(encodedSignature);
  } catch {
    return null;
  }

  if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) {
    return null;
  }

  if (
    typeof payload?.sub !== "string" ||
    payload.sub === "" ||
    typeof payload?.exp !== "number" ||
    payload.exp <= nowSeconds
  ) {
    return null;
  }

  return {
    sub: payload.sub,
    email: typeof payload.email === "string" ? payload.email : "",
    iat: payload.iat,
    exp: payload.exp
  };
}
