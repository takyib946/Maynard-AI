import { randomUUID, timingSafeEqual } from "node:crypto";

const COOKIE_NAME = "maynard_browser_v2";
const VISITOR_TTL = 60 * 60 * 24 * 365;
const DEFAULT_MAX_BODY_BYTES = 15 * 1024 * 1024;

export function send(res, status, data) {
  return res.status(status).json(data);
}

export function makeError(message, status = 500, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

export function errorMessage(error) {
  return error instanceof Error
    ? error.message
    : "An unexpected server error occurred.";
}

export function requireEnv(name) {
  const value = process.env[name];

  if (!value || !value.trim()) {
    throw makeError(`Missing environment variable: ${name}`, 500);
  }

  return value.trim();
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));

  if (!left.length || left.length !== right.length) return false;

  return timingSafeEqual(left, right);
}

// REQUEST BODY

export async function readBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  if (
    req.body &&
    typeof req.body === "object" &&
    !Buffer.isBuffer(req.body)
  ) {
    const size = Buffer.byteLength(JSON.stringify(req.body));

    if (size > maxBytes) {
      throw makeError("Request body is too large.", 413);
    }

    return req.body;
  }

  let raw = "";

  for await (const chunk of req) {
    raw += chunk.toString();

    if (Buffer.byteLength(raw) > maxBytes) {
      throw makeError("Request body is too large.", 413);
    }
  }

  if (!raw) return {};

  try {
    return JSON.parse(raw);
  } catch {
    throw makeError("Invalid JSON request body.", 400);
  }
}

// UPSTASH REDIS

export async function redis(command, ...args) {
  const url = requireEnv("UPSTASH_REDIS_REST_URL").replace(/\/+$/, "");
  const token = requireEnv("UPSTASH_REDIS_REST_TOKEN");

  const encodedArgs = args
    .map(value => encodeURIComponent(String(value)))
    .join("/");

  const endpoint = `${url}/${command}${encodedArgs ? `/${encodedArgs}` : ""}`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`
    }
  });

  const result = await response.json().catch(() => ({}));

  if (!response.ok || result.error) {
    throw makeError(
      result.error || `Redis request failed (${response.status}).`,
      response.status || 500
    );
  }

  return result.result;
}

// VISITOR COOKIE

function getCookie(req, name) {
  const header = req.headers.cookie || "";

  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;

    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();

    if (key === name) {
      try {
        return decodeURIComponent(value);
      } catch {
        return null;
      }
    }
  }

  return null;
}

function setVisitorCookie(res, visitorId) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";

  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=${encodeURIComponent(visitorId)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${VISITOR_TTL}${secure}`
  );
}

export function getVisitor(req, res) {
  let visitorId = getCookie(req, COOKIE_NAME);

  if (!visitorId || !/^[a-f0-9-]{36}$/i.test(visitorId)) {
    visitorId = randomUUID();
    setVisitorCookie(res, visitorId);
  }

  return visitorId;
}
