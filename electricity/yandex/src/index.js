import { createRouter } from "./router.js";
import { createStoreFromEnv } from "./store.js";

let cachedRouterPromise = null;

async function getRouter() {
  if (!cachedRouterPromise) {
    cachedRouterPromise = (async () => {
      const store = await createStoreFromEnv(process.env);
      const ttlParsed = Number(process.env.JWT_TTL_SECONDS);
      return createRouter({
        store,
        jwtSecret: process.env.JWT_SECRET,
        jwtTtlSeconds: Number.isFinite(ttlParsed) && ttlParsed > 0 ? ttlParsed : undefined,
        corsOrigin: process.env.CORS_ORIGIN || "*"
      });
    })();
  }
  return cachedRouterPromise;
}

export function resetCachedHandler() {
  cachedRouterPromise = null;
}

export async function handler(event, context = {}) {
  const router = await getRouter();
  return router(event, context);
}
