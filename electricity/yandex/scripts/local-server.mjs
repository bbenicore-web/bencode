#!/usr/bin/env node
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";

import { handler } from "../src/index.js";

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2"
};

function parseArgs(argv) {
  const args = {
    port: Number(process.env.PORT ?? 8787),
    host: process.env.HOST ?? "127.0.0.1",
    staticDir: process.env.STATIC_DIR ?? null,
    storeFile: process.env.LOCAL_STORE_FILE ?? null
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === "--port" && next) {
      args.port = Number(next);
      i += 1;
    } else if (flag === "--host" && next) {
      args.host = next;
      i += 1;
    } else if (flag === "--static-dir" && next) {
      args.staticDir = resolve(next);
      i += 1;
    } else if (flag === "--store-file" && next) {
      args.storeFile = resolve(next);
      i += 1;
    }
  }

  return args;
}

function readRequestBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectBody);
  });
}

function serveStaticFile(staticDir, pathname, res) {
  const safePath = pathname.replace(/^\/+/, "");
  let target = resolve(staticDir, safePath || "index.html");

  if (!target.startsWith(staticDir)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  if (!existsSync(target) || statSync(target).isDirectory()) {
    target = join(staticDir, "index.html");
  }

  if (!existsSync(target)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  const ext = extname(target).toLowerCase();
  const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
  res.writeHead(200, { "Content-Type": contentType });
  res.end(readFileSync(target));
}

export async function startLocalServer(options = {}) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8787;
  const staticDir = options.staticDir ? resolve(options.staticDir) : null;
  const invokeHandler = options.handler ?? handler;

  if (!process.env.JWT_SECRET) {
    process.env.JWT_SECRET = "local-dev-only-jwt-secret-do-not-use-in-prod";
  }
  if (options.storeFile) {
    process.env.LOCAL_STORE_FILE = options.storeFile;
  }
  if (!process.env.YDB_ENDPOINT && !process.env.STORE_MODE) {
    process.env.STORE_MODE = "memory";
  }

  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${host}:${port}`);

    if (staticDir && !reqUrl.pathname.startsWith("/api")) {
      serveStaticFile(staticDir, reqUrl.pathname, res);
      return;
    }

    const body = await readRequestBody(req);
    const event = {
      httpMethod: req.method,
      headers: req.headers,
      url: req.url,
      path: reqUrl.pathname,
      queryStringParameters: Object.fromEntries(reqUrl.searchParams.entries()),
      body,
      isBase64Encoded: false
    };

    try {
      const result = await invokeHandler(event, { requestId: `local-${Date.now()}` });
      res.writeHead(result.statusCode ?? 200, result.headers ?? {});
      if (result.isBase64Encoded && result.body) {
        res.end(Buffer.from(result.body, "base64"));
      } else {
        res.end(result.body ?? "");
      }
    } catch (error) {
      console.error("Local server error:", error);
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ code: "INTERNAL_ERROR", error: "Internal server error." }));
    }
  });

  await new Promise((resolveListen) => server.listen(port, host, resolveListen));
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  return {
    server,
    url: `http://${host}:${actualPort}`,
    close: () => new Promise((resolveClose) => server.close(resolveClose))
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2));
  const instance = await startLocalServer(args);
  console.log(`Electricity Yandex local server listening on ${instance.url}`);
  if (args.staticDir) {
    console.log(`Serving SPA static files from ${args.staticDir}`);
  }
}
