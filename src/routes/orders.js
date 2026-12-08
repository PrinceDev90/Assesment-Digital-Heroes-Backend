import { Router } from "express";
import Stripe from "stripe";
import { env, isStripeConfigured } from "../config/env.js";
import { requireSupabaseAdmin } from "../db/supabase.js";
import { assertOrderOwnership, requireAuth, requireRole } from "../middleware/auth.js";
import { calculateAuthoritativeQuote } from "../services/pricingService.js";

const router = Router();

function formatOutputFolder(orderId, divisionName) {
  const cleanType = (divisionName || "PrintJob").replace(/[^a-zA-Z0-9]/g, "");
  const dateStr = new Date().toISOString().slice(0, 10);
  return `${orderId}_${cleanType}_${dateStr}_Output`;
}

// GET /api/orders — Customer sees own orders only; Administrator sees all
router.get("/", requireAuth, async (req, res, next) => {
  try {
    const admin = requireSupabaseAdmin();
    let query = admin
      .from("orders")
      .select("*, order_items(*), proof_versions(id, version, status, note, created_at, approved_by, approved_at, change_request)")
      .order("created_at", { ascending: false });

    if (req.user.role !== "administrator") {
      query = query.eq("customer_id", req.user.id);
    }

    const { data, error } = await query;
    if (error) return res.status(500).json({ error: "Database Error", message: error.message });
    return res.json({ orders: data || [] });
  } catch (err) {
    return next(err);
  }
});

// GET /api/orders/:id — Enforces ownership or administrator role
router.get("/:id", requireAuth, async (req, res, next) => {
  try {
    const admin = requireSupabaseAdmin();
    const { data: order, error } = await admin
      .from("orders")
      .select("*, order_items(*), proof_versions(id, version, status, note, created_at, approved_by, approved_at, change_request)")
      .eq("id", req.params.id)
      .maybeSingle();

    if (error) return res.status(500).json({ error: "Database Error", message: error.message });
    assertOrderOwnership(order, req.user);
    return res.json({ order });
  } catch (err) {
    return next(err);
  }
});

// POST /api/orders — Transactional per-order creation (QUOTE) + Stripe Checkout Session
router.post("/", requireAuth, requireRole("customer", "administrator"), async (req, res, next) => {
  try {
    const admin = requireSupabaseAdmin();
    if (!isStripeConfigured) {
      return res.status(503).json({
        error: "Service Unavailable",
        message: "STRIPE_SECRET_KEY is not configured. Add it to backend/.env before creating checkout sessions.",
      });
    }

    const quote = await calculateAuthoritativeQuote(req.body || {});
    const orderId = `DH-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const productTitle = `${quote.divisionName} · ${quote.materialName}`;
    const outputFolder = formatOutputFolder(orderId, quote.divisionName);

    const { error: orderErr } = await admin.from("orders").insert({
      id: orderId,
      customer_id: req.user.id,
      division_id: quote.divisionId,
      product_title: productTitle,
      stage: "QUOTE",
      files_unlocked: false,
      output_folder: outputFolder,
    });

    if (orderErr) {
      return res.status(500).json({ error: "Database Error", message: orderErr.message });
    }

    const { error: itemErr } = await admin.from("order_items").insert({
      order_id: orderId,
      width_mm: quote.widthMm,
      height_mm: quote.heightMm,
      orientation: quote.orientation,
      material_id: quote.materialId,
      material_name: quote.materialName,
      finish_id: quote.finishId,
      finish_name: quote.finishName,
      quantity: quote.quantity,
      unit_ex_vat: quote.unitExVat,
      discount_label: quote.discountTier,
      discount_amount: quote.discountAmount,
      subtotal_ex_vat: quote.subtotalExVat,
      vat_amount: quote.vatAmount,
      total_inc_vat: quote.totalIncVat,
      artwork: req.body?.artwork || {},
    });

    if (itemErr) {
      return res.status(500).json({ error: "Database Error", message: itemErr.message });
    }

    const stripe = new Stripe(env.stripeSecretKey);
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      currency: "gbp",
      client_reference_id: orderId,
      metadata: {
        orderId,
        customerId: req.user.id,
        divisionId: quote.divisionId,
      },
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "gbp",
            unit_amount: Math.round(quote.totalIncVat * 100),
            product_data: {
              name: `${productTitle} (${quote.widthMm}×${quote.heightMm}mm · ${quote.quantity} units)`,
              description: `Includes ${quote.vatLabel} (${quote.discountTier})`,
            },
          },
        },
      ],
      success_url: `${env.frontendUrl}/customer/orders?checkout=success&orderId=${orderId}`,
      cancel_url: `${env.frontendUrl}/configure?checkout=cancelled&orderId=${orderId}`,
    });

    return res.status(201).json({
      orderId,
      stage: "QUOTE",
      quote,
      checkoutSessionId: session.id,
      checkoutUrl: session.url,
    });
  } catch (err) {
    return next(err);
  }
});

export default router;
