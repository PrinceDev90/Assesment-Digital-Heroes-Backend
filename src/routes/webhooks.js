import { Router } from "express";
import Stripe from "stripe";
import { env, isStripeConfigured } from "../config/env.js";
import { processVerifiedStripeEvent } from "../services/paymentService.js";

const router = Router();

async function handleStripeWebhook(req, res, next) {
  try {
    if (
      !isStripeConfigured ||
      !env.stripeWebhookSecret ||
      env.stripeWebhookSecret.toLowerCase().includes("placeholder")
    ) {
      return res.status(503).json({
        error: "Service Unavailable",
        message: "Stripe webhook secret is not configured.",
      });
    }

    const sig = req.headers["stripe-signature"];
    if (!sig) {
      return res.status(400).json({
        error: "Bad Request",
        message: "Missing stripe-signature header.",
      });
    }

    const stripe = new Stripe(env.stripeSecretKey);
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, env.stripeWebhookSecret);
    } catch (err) {
      return res.status(400).json({
        error: "Webhook Signature Error",
        message: err.message,
      });
    }

    const result = await processVerifiedStripeEvent(event);
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

// POST /api/webhooks/stripe — Mounted with express.raw({ type: "application/json" }) before express.json()
router.post("/stripe", handleStripeWebhook);

// POST /api/v1/webhooks/payments — Versioned alias using same raw-body signature verification
router.post("/payments", handleStripeWebhook);

export default router;
