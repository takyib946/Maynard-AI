import { randomBytes, randomUUID } from "node:crypto";
import { makeError, redis } from "./store.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const USAGE_TTL_SECONDS = 60 * 60 * 48;
const REQUEST_TTL_SECONDS = 60 * 60 * 24 * 90;
const MAX_PENDING_PER_VISITOR = 2;
const MAX_LISTED_REQUESTS = 200;

export const PAYMENT = {
  number: "0592459293",
  network: "MTN Mobile Money",
  currency: "GHS",
  symbol: "₵"
};

export const FEATURES = {
  images: "AI images",
  edits: "image edits",
  voice: "voice notes"
};

export const PLANS = {
  free: {
    id: "free",
    name: "Free",
    price: 0,
    period: "forever",
    tagline: "Try every generative tool",
    limits: { images: 3, edits: 1, voice: 5 },
    features: [
      "All chat modes",
      "3 AI images per day",
      "1 image edit per day",
      "5 voice notes per day",
      "Saved chat history"
    ]
  },
  pro: {
    id: "pro",
    name: "Pro",
    price: 25,
    period: "per month",
    tagline: "For everyday creators",
    limits: { images: 40, edits: 25, voice: 60 },
    features: [
      "Everything in Free",
      "40 AI images per day",
      "25 image edits per day",
      "60 voice notes per day"
    ]
  },
  premium: {
    id: "premium",
    name: "Premium",
    price: 60,
    period: "per month",
    tagline: "For heavy creative work",
    limits: { images: 200, edits: 120, voice: 200 },
    features: [
      "Everything in Pro",
      "200 AI images per day",
      "120 image edits per day",
      "200 voice notes per day"
    ]
  }
};

export const PAID_PLAN_IDS = ["pro", "premium"];

function publicPlan(plan) {
  return {
    id: plan.id,
    name: plan.name,
    price: plan.price,
    period: plan.period,
    tagline: plan.tagline,
    limits: { ...plan.limits },
    features: [...plan.features]
  };
}

export function publicPlans() {
  return Object.values(PLANS).map(publicPlan);
}

// KEYS

function subKey(visitor) {
  return `maynard:sub:${visitor}`;
}

function today() {
  // Ghana runs on UTC+0, so the UTC date is the local usage day.
  return new Date().toISOString().slice(0, 10);
}

function usageKey(visitor, feature) {
  return `maynard:usage:${visitor}:${feature}:${today()}`;
}

function requestKey(id) {
  return `maynard:payreq:${id}`;
}

function requestIndexKey() {
  return "maynard:payreq:index";
}

function visitorRequestsKey(visitor) {
  return `maynard:payreq:visitor:${visitor}`;
}

function requestLockKey(id) {
  return `maynard:payreq:lock:${id}`;
}

// SUBSCRIPTION STATE

export async function getSubscriptionRecord(visitor) {
  const raw = await redis("GET", subKey(visitor));
  if (!raw) return null;

  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function getActivePlan(visitor) {
  const record = await getSubscriptionRecord(visitor);

  if (record && record.expiresAt > Date.now() && PLANS[record.planId]) {
    return { plan: PLANS[record.planId], record, active: true };
  }

  return { plan: PLANS.free, record, active: false };
}

export async function getUsage(visitor, feature) {
  const value = Number(await redis("GET", usageKey(visitor, feature)));
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export async function getPlanStatus(visitor) {
  const { plan, record, active } = await getActivePlan(visitor);

  const usage = {};
  await Promise.all(
    Object.keys(FEATURES).map(async feature => {
      usage[feature] = {
        used: await getUsage(visitor, feature),
        limit: plan.limits[feature]
      };
    })
  );

  return {
    plan: publicPlan(plan),
    active,
    subscription:
      active && record
        ? {
            planId: record.planId,
            startedAt: record.startedAt,
            expiresAt: record.expiresAt
          }
        : null,
    usage,
    plans: publicPlans(),
    payment: PAYMENT,
    pending: await listVisitorRequests(visitor, 3)
  };
}

// USAGE QUOTA

export async function consumeFeature(visitor, feature) {
  const label = FEATURES[feature];

  if (!label) {
    throw makeError("Unknown feature.", 400);
  }

  const { plan } = await getActivePlan(visitor);
  const limit = plan.limits[feature];

  if (!limit) {
    throw makeError(
      `${label[0].toUpperCase()}${label.slice(1)} are available on the Pro and Premium plans.`,
      403,
      "plan_required"
    );
  }

  const key = usageKey(visitor, feature);
  const used = Number(await redis("INCR", key));

  if (used === 1) {
    await redis("EXPIRE", key, USAGE_TTL_SECONDS);
  }

  if (used > limit) {
    await redis("DECR", key);

    throw makeError(
      `You have used all ${limit} ${label} included in the ${plan.name} plan today. Upgrade your plan for a higher daily limit.`,
      403,
      "limit_reached"
    );
  }

  return { used, limit, remaining: limit - used, plan: plan.id };
}

export async function releaseFeature(visitor, feature) {
  if (!FEATURES[feature]) return;

  try {
    const key = usageKey(visitor, feature);
    const used = Number(await redis("GET", key));

    if (used > 0) {
      await redis("DECR", key);
    }
  } catch {
    // Usage refunds are best effort.
  }
}

// PAYMENT REQUESTS

function cleanText(value, maxLength) {
  if (typeof value !== "string") return "";

  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function normalizePhone(value) {
  const digits = String(value ?? "").replace(/\D/g, "");

  if (/^0\d{9}$/.test(digits)) return digits;
  if (/^233\d{9}$/.test(digits)) return `0${digits.slice(3)}`;

  return "";
}

function generateReference() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(6);
  let code = "";

  for (const byte of bytes) {
    code += alphabet[byte % alphabet.length];
  }

  return `MAY-${code}`;
}

function publicRequest(request, includeVisitor = false) {
  const output = {
    id: request.id,
    reference: request.reference,
    planId: request.planId,
    planName: request.planName,
    amount: request.amount,
    currency: request.currency,
    payerName: request.payerName,
    momoNumber: request.momoNumber,
    transactionRef: request.transactionRef,
    status: request.status,
    createdAt: request.createdAt,
    reviewedAt: request.reviewedAt || null
  };

  if (includeVisitor) {
    output.visitor = request.visitor;
    output.months = request.months || null;
    output.reason = request.reason || null;
  }

  return output;
}

async function readRequest(id) {
  const raw = await redis("GET", requestKey(id));
  if (!raw) return null;

  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function listVisitorRequests(visitor, limit = 5) {
  const ids = await redis(
    "ZREVRANGE",
    visitorRequestsKey(visitor),
    0,
    Math.max(0, limit - 1)
  );

  if (!Array.isArray(ids) || !ids.length) return [];

  const requests = [];

  for (const id of ids) {
    const request = await readRequest(id);
    if (request && request.visitor === visitor) {
      requests.push(publicRequest(request));
    }
  }

  return requests;
}

export async function createPaymentRequest(visitor, body) {
  const planId =
    typeof body.planId === "string" ? body.planId.trim().toLowerCase() : "";

  if (!PAID_PLAN_IDS.includes(planId)) {
    throw makeError("Choose the Pro or Premium plan to continue.", 400);
  }

  const plan = PLANS[planId];

  const payerName = cleanText(body.payerName, 80);
  if (payerName.length < 2) {
    throw makeError("Enter the full name on the Mobile Money account.", 400);
  }

  const momoNumber = normalizePhone(body.momoNumber);
  if (!momoNumber) {
    throw makeError(
      "Enter the Mobile Money number you paid from, for example 0551234567.",
      400
    );
  }

  const transactionRef = cleanText(body.transactionRef, 64);
  if (transactionRef.length < 4 || !/^[A-Za-z0-9._\- ]+$/.test(transactionRef)) {
    throw makeError(
      "Enter the transaction ID from your Mobile Money receipt (at least 4 letters or numbers).",
      400
    );
  }

  const recent = await listVisitorRequests(visitor, 5);
  const pendingCount = recent.filter(item => item.status === "pending").length;

  if (pendingCount >= MAX_PENDING_PER_VISITOR) {
    throw makeError(
      "You already have payment requests waiting for approval. Check their status below before submitting another.",
      429
    );
  }

  const now = Date.now();

  const request = {
    id: randomUUID(),
    reference: generateReference(),
    visitor,
    planId,
    planName: plan.name,
    amount: plan.price,
    currency: PAYMENT.currency,
    payerName,
    momoNumber,
    transactionRef,
    status: "pending",
    createdAt: now
  };

  await redis(
    "SET",
    requestKey(request.id),
    JSON.stringify(request),
    "EX",
    REQUEST_TTL_SECONDS
  );
  await redis("ZADD", requestIndexKey(), now, request.id);
  await redis("ZREMRANGEBYRANK", requestIndexKey(), 0, -(MAX_LISTED_REQUESTS + 1));
  await redis("ZADD", visitorRequestsKey(visitor), now, request.id);
  await redis("EXPIRE", visitorRequestsKey(visitor), REQUEST_TTL_SECONDS);

  return publicRequest(request);
}

export async function listRequests(status = "pending") {
  const ids = await redis(
    "ZREVRANGE",
    requestIndexKey(),
    0,
    MAX_LISTED_REQUESTS - 1
  );

  if (!Array.isArray(ids) || !ids.length) return [];

  let values = null;

  try {
    values = await redis("MGET", ...ids.map(id => requestKey(id)));
  } catch {
    values = await Promise.all(ids.map(id => redis("GET", requestKey(id))));
  }

  if (!Array.isArray(values)) return [];

  const requests = [];

  for (const raw of values) {
    if (!raw || typeof raw !== "string") continue;

    try {
      const request = JSON.parse(raw);
      if (status === "all" || request.status === status) {
        requests.push(publicRequest(request, true));
      }
    } catch {
      // Ignore unreadable payment records.
    }
  }

  return requests;
}

async function withRequestLock(id, task) {
  const lock = await redis("SET", requestLockKey(id), "1", "NX", "EX", 30);

  if (lock !== "OK") {
    throw makeError("This payment request is already being processed.", 409);
  }

  try {
    return await task();
  } finally {
    await redis("DEL", requestLockKey(id)).catch(() => {});
  }
}

function cleanRequestId(value) {
  if (typeof value !== "string" || !/^[a-f0-9-]{36}$/i.test(value)) {
    throw makeError("Invalid payment request ID.", 400);
  }

  return value;
}

export async function approveRequest(id, monthsValue) {
  const requestId = cleanRequestId(id);
  const months = Number.isInteger(monthsValue)
    ? Math.min(12, Math.max(1, monthsValue))
    : 1;

  return withRequestLock(requestId, async () => {
    const request = await readRequest(requestId);

    if (!request) {
      throw makeError("Payment request not found.", 404);
    }

    if (request.status !== "pending") {
      throw makeError(`This request was already ${request.status}.`, 409);
    }

    const now = Date.now();
    const existing = await getSubscriptionRecord(request.visitor);
    const base =
      existing && existing.expiresAt > now ? existing.expiresAt : now;
    const expiresAt = base + months * 30 * DAY_MS;

    const subscription = {
      planId: request.planId,
      startedAt: existing?.startedAt && existing.expiresAt > now ? existing.startedAt : now,
      expiresAt,
      updatedAt: now,
      payments: [
        ...(existing?.payments || []).slice(-9),
        {
          reference: request.reference,
          planId: request.planId,
          amount: request.amount,
          months,
          approvedAt: now
        }
      ]
    };

    await redis(
      "SET",
      subKey(request.visitor),
      JSON.stringify(subscription),
      "EX",
      Math.ceil((expiresAt - now) / 1000) + 60 * 60 * 24 * 30
    );

    request.status = "approved";
    request.reviewedAt = now;
    request.months = months;

    await redis(
      "SET",
      requestKey(requestId),
      JSON.stringify(request),
      "EX",
      REQUEST_TTL_SECONDS
    );

    return {
      request: publicRequest(request, true),
      subscription: {
        planId: subscription.planId,
        expiresAt: subscription.expiresAt
      }
    };
  });
}

export async function rejectRequest(id, reasonValue) {
  const requestId = cleanRequestId(id);
  const reason = cleanText(reasonValue, 200) || "Payment could not be verified.";

  return withRequestLock(requestId, async () => {
    const request = await readRequest(requestId);

    if (!request) {
      throw makeError("Payment request not found.", 404);
    }

    if (request.status !== "pending") {
      throw makeError(`This request was already ${request.status}.`, 409);
    }

    request.status = "rejected";
    request.reviewedAt = Date.now();
    request.reason = reason;

    await redis(
      "SET",
      requestKey(requestId),
      JSON.stringify(request),
      "EX",
      REQUEST_TTL_SECONDS
    );

    return { request: publicRequest(request, true) };
  });
}
