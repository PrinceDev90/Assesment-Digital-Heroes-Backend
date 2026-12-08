import { Router } from "express";
import { isCashfreeConfigured } from "../config/env.js";
import {
  processVerifiedCashfreeEvent,
  verifyCashfreeWebhookSignature,
} from "../services/paymentService.js";

const router = Router();

async function handleCashfreeWebhook(req, res, next) {
  try {
    if (!isCashfreeConfigured) {
      return res.status(503).json({
        error: "Service Unavailable",
        message: "Cashfree credentials are not configured.",
      });
    }

    const signature = req.headers["x-webhook-signature"];
    const timestamp = req.headers["x-webhook-timestamp"];
    verifyCashfreeWebhookSignature(req.body, signature, timestamp);

    const rawStr = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : String(req.body || "{}");
    const event = JSON.parse(rawStr);
    const result = await processVerifiedCashfreeEvent(event);
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

// POST /api/webhooks/cashfree — Mounted with express.raw({ type: "application/json" }) before express.json()
router.post("/cashfree", handleCashfreeWebhook);

// POST /api/v1/webhooks/payments — Versioned alias using same Cashfree raw-body signature verification
router.post("/payments", handleCashfreeWebhook);

export default router;
