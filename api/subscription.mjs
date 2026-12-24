import {
  errorMessage,
  getVisitor,
  makeError,
  readBody,
  safeEqual,
  send
} from "../lib/store.mjs";
import {
  approveRequest,
  createPaymentRequest,
  getPlanStatus,
  listRequests,
  PAYMENT,
  rejectRequest
} from "../lib/plans.mjs";

export const config = { maxDuration: 30 };

const ACTIONS = new Set([
  "status",
  "payment_submit",
  "admin_list",
  "admin_approve",
  "admin_reject"
]);

function requireAdmin(req) {
  const expected = (
    process.env.SUBSCRIPTION_ADMIN_KEY ||
    process.env.TELEGRAM_SETUP_KEY ||
    ""
  ).trim();

  if (!expected) {
    throw makeError(
      "Admin access is not configured. Add TELEGRAM_SETUP_KEY or SUBSCRIPTION_ADMIN_KEY to the project.",
      500
    );
  }

  const provided = String(req.headers["x-admin-key"] || "");

  if (!safeEqual(provided, expected)) {
    throw makeError("Incorrect admin key.", 401);
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    return send(res, 405, {
      success: false,
      error: "Method not allowed. Use POST."
    });
  }

  try {
    const body = await readBody(req);
    const action = body.action;

    if (!ACTIONS.has(action)) {
      return send(res, 400, {
        success: false,
        error: "Unknown or missing action."
      });
    }

    if (action.startsWith("admin_")) {
      requireAdmin(req);

      if (action === "admin_list") {
        const status = body.status === "all" ? "all" : "pending";
        const requests = await listRequests(status);

        return send(res, 200, {
          success: true,
          requests,
          payment: PAYMENT
        });
      }

      if (action === "admin_approve") {
        const result = await approveRequest(body.id, body.months);

        return send(res, 200, {
          success: true,
          ...result
        });
      }

      const result = await rejectRequest(body.id, body.reason);

      return send(res, 200, {
        success: true,
        ...result
      });
    }

    const visitor = getVisitor(req, res);

    if (action === "payment_submit") {
      const request = await createPaymentRequest(visitor, body);
      const status = await getPlanStatus(visitor);

      return send(res, 200, {
        success: true,
        request,
        ...status
      });
    }

    const status = await getPlanStatus(visitor);

    return send(res, 200, {
      success: true,
      ...status
    });
  } catch (error) {
    console.error("MAYNARD AI subscription error:", error);

    const status = Number.isInteger(error.status) ? error.status : 500;

    return send(res, status, {
      success: false,
      error: errorMessage(error),
      code: error.code || null
    });
  }
}
