import { Router } from "express";
import Stripe from "stripe";
import { env, isStripeConfigured } from "../config/env.js";
import { requireSupabaseAdmin } from "../db/supabase.js";
import { buildXeroInvoicePayload } from "../services/pricingService.js";

const router = Router();

// POST /api/webhooks/stripe — Mounted with express.raw({ type: "application/json" }) before express.json()
router.post("/stripe", async (req, res, next) => {
  try {
    if (!isStripeConfigured || !env.stripeWebhookSecret || env.stripeWebhookSecret.includes("placeholder")) {
      return res.status(503).json({
        error: "Service Unavailable",
        message: "Stripe webhook secret is not configured.",
      });
    }

    const sig = req.headers["stripe-signature"];
    if (!sig) {
      return res.status(400).json({ error: "Bad Request", message: "Missing stripe-signature header." });
    }

    const stripe = new Stripe(env.stripeSecretKey);
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, env.stripeWebhookSecret);
    } catch (err) {
      return res.status(400).json({ error: "Webhook Signature Error", message: err.message });
    }

    const admin = requireSupabaseAdmin();

    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      const orderId = session.metadata?.orderId || session.client_reference_id;
      if (orderId) {
        const { data: order } = await admin
          .from("orders")
          .select("*, order_items(*), profiles(name, company)")
          .eq("id", orderId)
          .maybeSingle();

        // Idempotent transition: only convert QUOTE -> ORDER once
        if (order && order.stage === "QUOTE") {
          await admin.from("orders").update({ stage: "ORDER", updated_at: new Date().toISOString() }).eq("id", orderId);

          const item = order.order_items?.[0];
          if (item) {
            const xeroPayload = buildXeroInvoicePayload({
              orderId,
              customerName: order.profiles?.name || "Customer",
              company: order.profiles?.company || "",
              divisionId: order.division_id,
              productTitle: order.product_title,
              createdAt: new Date().toISOString().slice(0, 10),
              quote: {
                widthMm: Number(item.width_mm),
                heightMm: Number(item.height_mm),
                materialName: item.material_name,
                finishName: item.finish_name,
                quantity: item.quantity,
                unitExVat: Number(item.unit_ex_vat),
                subtotalExVat: Number(item.subtotal_ex_vat),
                vatAmount: Number(item.vat_amount),
                totalIncVat: Number(item.total_inc_vat),
              },
            });

            await admin.from("invoices").upsert(
              {
                order_id: orderId,
                stripe_payment_intent_id: session.payment_intent || session.id,
                xero_invoice_payload: xeroPayload,
              },
              { onConflict: "order_id" }
            );
          }
        }
      }
    } else if (event.type === "payment_intent.payment_failed") {
      const intent = event.data.object;
      console.warn(`[stripe] Payment failed for intent ${intent.id}`);
    }

    return res.json({ received: true });
  } catch (err) {
    return next(err);
  }
});

export default router;
