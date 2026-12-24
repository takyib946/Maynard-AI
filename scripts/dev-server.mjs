// Local preview server that mirrors Vercel's static + /api/<name>.mjs layout.
// It also runs a small Upstash-compatible in-memory store when Redis credentials
// are not available locally, so plan, quota and history flows can be exercised.

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const API_DIR = path.join(ROOT, "api");
const PORT = Number(process.env.PORT) || 3000;

/* ENV LOADING */

function parseEnvFile(contents) {
  const values = {};

  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const index = line.indexOf("=");
    if (index === -1) continue;

    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (!key) continue;
    values[key] = value;
  }

  return values;
}

for (const file of [".env.production.local", ".env.local", ".env.development.local", ".env"]) {
  const fullPath = path.join(ROOT, file);

  if (!fs.existsSync(fullPath)) continue;

  const values = parseEnvFile(fs.readFileSync(fullPath, "utf8"));

  for (const [key, value] of Object.entries(values)) {
    if (!value || value === "[SENSITIVE]") continue;
    process.env[key] = value;
  }
}

/* IN-MEMORY UPSTASH-COMPATIBLE STORE */

function createMemoryStore() {
  const entries = new Map();

  function live(key) {
    const entry = entries.get(key);
    if (!entry) return null;

    if (entry.expiresAt && entry.expiresAt <= Date.now()) {
      entries.delete(key);
      return null;
    }

    return entry;
  }

  function setEntry(key, type, value, ttlSeconds) {
    entries.set(key, {
      type,
      value,
      expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null
    });
  }

  function sliceRange(list, start, stop) {
    const length = list.length;
    let from = Number(start);
    let to = Number(stop);

    if (from < 0) from = Math.max(length + from, 0);
    if (to < 0) to = length + to;

    to = Math.min(to, length - 1);

    if (from > to || from >= length) return [];

    return list.slice(from, to + 1);
  }

  function sortedMembers(entry) {
    return Array.from(entry.value.entries())
      .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
      .map(item => item[0]);
  }

  function command(name, args) {
    const cmd = name.toUpperCase();

    switch (cmd) {
      case "PING":
        return "PONG";

      case "GET": {
        const entry = live(args[0]);
        return entry && entry.type === "string" ? entry.value : null;
      }

      case "SET": {
        const [key, value, ...options] = args;
        let ttl = null;
        let nx = false;

        for (let i = 0; i < options.length; i++) {
          const option = String(options[i]).toUpperCase();
          if (option === "EX") {
            ttl = Number(options[++i]);
            if (!Number.isFinite(ttl) || ttl <= 0) throw new Error("Invalid EX value");
          } else if (option === "NX") {
            nx = true;
          }
        }

        if (nx && live(key)) return null;

        setEntry(key, "string", String(value), ttl);
        return "OK";
      }

      case "DEL": {
        let removed = 0;
        for (const key of args) {
          if (live(key)) removed++;
          entries.delete(key);
        }
        return removed;
      }

      case "INCR":
      case "DECR": {
        const key = args[0];
        const existing = live(key);
        const delta = cmd === "INCR" ? 1 : -1;
        const current = existing && existing.type === "string" ? Number(existing.value) || 0 : 0;
        const next = current + delta;

        entries.set(key, {
          type: "string",
          value: String(next),
          expiresAt: existing?.expiresAt || null
        });

        return next;
      }

      case "EXPIRE": {
        const entry = live(args[0]);
        const seconds = Number(args[1]);

        if (!entry) return 0;

        entry.expiresAt = Date.now() + seconds * 1000;
        return 1;
      }

      case "TTL": {
        const entry = live(args[0]);
        if (!entry) return -2;
        if (!entry.expiresAt) return -1;
        return Math.max(0, Math.round((entry.expiresAt - Date.now()) / 1000));
      }

      case "ZADD": {
        const [key, score, ...members] = args;
        let entry = live(key);

        if (!entry || entry.type !== "zset") {
          entry = { type: "zset", value: new Map(), expiresAt: null };
          entries.set(key, entry);
        }

        let added = 0;

        for (const member of members) {
          if (!entry.value.has(member)) added++;
          entry.value.set(member, Number(score));
        }

        return added;
      }

      case "ZREM": {
        const [key, ...members] = args;
        const entry = live(key);
        if (!entry || entry.type !== "zset") return 0;

        let removed = 0;
        for (const member of members) {
          if (entry.value.delete(member)) removed++;
        }
        return removed;
      }

      case "ZCARD": {
        const entry = live(args[0]);
        return entry && entry.type === "zset" ? entry.value.size : 0;
      }

      case "ZRANGE":
      case "ZREVRANGE": {
        const [key, start, stop] = args;
        const entry = live(key);
        if (!entry || entry.type !== "zset") return [];

        const members = sortedMembers(entry);
        if (cmd === "ZREVRANGE") members.reverse();
        return sliceRange(members, start, stop);
      }

      case "ZREMRANGEBYRANK": {
        const [key, start, stop] = args;
        const entry = live(key);
        if (!entry || entry.type !== "zset") return 0;

        const members = sortedMembers(entry);
        const removed = sliceRange(members, start, stop);
        for (const member of removed) entry.value.delete(member);
        return removed.length;
      }

      case "MGET":
        return args.map(key => {
          const entry = live(key);
          return entry && entry.type === "string" ? entry.value : null;
        });

      default:
        throw new Error(`Unsupported store command: ${cmd}`);
    }
  }

  return http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

    if (!segments.length) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing command." }));
      return;
    }

    try {
      const [name, ...args] = segments;
      const result = command(name, args);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result }));
    } catch (error) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: error.message }));
    }
  });
}

async function startMemoryStore() {
  const server = createMemoryStore();

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

  const { port } = server.address();

  process.env.UPSTASH_REDIS_REST_URL = `http://127.0.0.1:${port}`;
  process.env.UPSTASH_REDIS_REST_TOKEN = "local-memory-store";

  console.log(`[dev] in-memory Redis store listening on 127.0.0.1:${port}`);
}

if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
  await startMemoryStore();
}

/* HELPERS */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
  ".webmanifest": "application/manifest+json",
  ".glb": "model/gltf-binary"
};

const moduleCache = new Map();

async function loadHandler(name) {
  if (!/^[a-z0-9-]+$/i.test(name)) return null;

  const filePath = path.join(API_DIR, `${name}.mjs`);
  if (!fs.existsSync(filePath)) return null;

  if (!moduleCache.has(filePath)) {
    moduleCache.set(filePath, await import(pathToFileURL(filePath).href));
  }

  const loaded = moduleCache.get(filePath);
  return typeof loaded.default === "function" ? loaded.default : null;
}

function readRequestBody(req, limitBytes = 30 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on("data", chunk => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function handleApi(req, res, name) {
  let handler = null;

  try {
    handler = await loadHandler(name);
  } catch (error) {
    console.error("[dev] failed to load API module:", error);
  }

  if (!handler) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, error: "API route not found." }));
    return;
  }

  const url = new URL(req.url, "http://localhost");
  req.query = Object.fromEntries(url.searchParams.entries());

  if (req.method !== "GET" && req.method !== "HEAD") {
    const raw = await readRequestBody(req, 40 * 1024 * 1024);
    req.rawBody = raw;

    const contentType = req.headers["content-type"] || "";

    if (contentType.includes("application/json") && raw.length) {
      try {
        req.body = JSON.parse(raw.toString("utf8"));
      } catch {
        req.body = undefined;
      }
    }
  }

  res.status = code => {
    res.statusCode = code;
    return res;
  };

  res.json = data => {
    if (!res.headersSent) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
    }
    res.end(JSON.stringify(data));
    return res;
  };

  res.send = data => {
    if (Buffer.isBuffer(data)) {
      res.end(data);
    } else if (typeof data === "string") {
      res.end(data);
    } else {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(data));
    }
    return res;
  };

  try {
    await handler(req, res);
  } catch (error) {
    console.error(`[dev] /api/${name} failed:`, error);

    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
    }
    res.end(JSON.stringify({ success: false, error: "Local dev server error: " + error.message }));
  }
}

async function serveStatic(req, res, pathname) {
  let relative = decodeURIComponent(pathname);

  if (relative === "/") relative = "/index.html";
  if (relative.endsWith("/")) relative += "index.html";

  const segments = relative.split("/").filter(Boolean);

  const blocked = segments.some(segment =>
    segment.startsWith(".") && segment !== ".well-known"
  ) || ["api", "scripts", "lib", "node_modules"].includes(segments[0]);

  if (blocked) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }

  const filePath = path.join(ROOT, relative);

  if (!filePath.startsWith(ROOT + path.sep) && filePath !== ROOT) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  try {
    const data = await fsp.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();

    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": ext === ".html" ? "no-store" : "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin"
    });
    res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const pathname = url.pathname;

  try {
    const apiMatch = pathname.match(/^\/api\/([a-z0-9-]+)\/?$/i);

    if (apiMatch) {
      await handleApi(req, res, apiMatch[1]);
      return;
    }

    await serveStatic(req, res, pathname);
  } catch (error) {
    console.error("[dev] request failed:", error);

    if (!res.headersSent) res.writeHead(500);
    res.end("Internal dev server error");
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[dev] MAYNARD AI preview server running at http://localhost:${PORT}`);
});
