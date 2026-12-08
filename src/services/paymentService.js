import crypto from "node:crypto";
import Stripe from "stripe";
import { env, isStripeConfigured } from "../config/env.js";
import { supabaseAdmin } from "../db/supabase.js";
import { recordAuditLog } from "./auditService.js";
import {
  getOrderById,
  transitionOrderStatus,
  updateOrderPaymentStatus,
} from "./orderService.js";
import { ORDER_STATUS, PAYMENT_STATUS } from "./orderStateMachine.js";
import { queueDomainNotification } from "./notificationService.js";

// In-memory stores for local/offline mode & unit smoke tests
const inMemoryPayments = new Map();
const inMemoryWebhookEvents = new Set();

function createHttpError(message, statusCode = 400, code = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function hashPayload(obj) {
  return crypto.createHash("sha256").update(JSON.stringify(obj || {})).digest("hex");
}

async function savePaymentRecord(record) {
  if (supabaseAdmin && !String(record.order_id).startsWith("ord-")) {
    const { data, error } = await supabaseAdmin
      .from("payments")
      .insert({
        order_id: record.order_id,
        provider: record.provider || "stripe",
        provider_session_id: record.provider_session_id || null,
        provider_payment_intent_id: record.provider_payment_intent_id || null,
        amount: record.amount,
        currency: record.currency || "GBP",
        payment_status: record.payment_status,
        raw_metadata: record.raw_metadata || {},
      })
      .select("*")
      .single();

    if (!error && data) return data;
  }

  const id = record.id || `pay-${crypto.randomUUID()}`;
  const full = {
    id,
    ...record,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  inMemoryPayments.set(id, full);
  return full;
}

async function updateLatestPaymentForOrder(orderId, updates) {
  if (supabaseAdmin && !String(orderId).startsWith("ord-")) {
    const { data: latest } = await supabaseAdmin
      .from("payments")
      .select("*")
      .eq("order_id", orderId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (latest) {
      await supabaseAdmin
        .from("payments")
        .update({
          ...updates,
          raw_metadata: { ...(latest.raw_metadata || {}), ...(updates.raw_metadata || {}) },
        })
        .eq("id", latest.id);
      return;
    }
  }

  const matching = Array.from(inMemoryPayments.values())
    .filter((p) => p.order_id === orderId)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

  if (matching[0]) {
    Object.assign(matching[0], updates, {
      raw_metadata: { ...(matching[0].raw_metadata || {}), ...(updates.raw_metadata || {}) },
      updated_at: new Date().toISOString(),
    });
  }
}

/**
 * Create a Stripe Checkout Session from an existing PENDING_PAYMENT order.
 * Allows retry when `payment_status` is PENDING or FAILED.
 */
export async function createCheckoutPaymentSession({
  orderId,
  customerId,
  successUrl = null,
  cancelUrl = null,
  actor = null,
}) {
  if (!customerId) throw createHttpError("Authentication required.", 401);
  if (!orderId) throw createHttpError("orderId is required.", 400);

  const order = await getOrderById(orderId, actor || { id: customerId, role: "customer" });

  if (order.order_status !== ORDER_STATUS.PENDING_PAYMENT) {
    throw createHttpError(
      `Order '${order.order_number}' is in '${order.order_status}' and cannot initiate payment.`,
      409
    );
  }

  if (
    order.payment_status !== PAYMENT_STATUS.PENDING &&
    order.payment_status !== PAYMENT_STATUS.FAILED
  ) {
    throw createHttpError(
      `Payment for order '${order.order_number}' is '${order.payment_status}' and cannot be re-initiated.`,
      409
    );
  }

  if (!isStripeConfigured) {
    throw createHttpError(
      "STRIPE_SECRET_KEY is not configured. Payment gateway is unavailable.",
      503,
      "STRIPE_NOT_CONFIGURED"
    );
  }

  const stripe = new Stripe(env.stripeSecretKey);
  const currencyLower = String(order.currency || "GBP").toLowerCase();
  const unitAmountPence = Math.round(Number(order.grand_total) * 100);

  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    currency: currencyLower,
    client_reference_id: order.id,
    metadata: {
      order_id: order.id,
      order_number: order.order_number,
      customer_id: order.customer_id,
    },
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: currencyLower,
          unit_amount: unitAmountPence,
          product_data: {
            name: `Digital Heroes Order ${order.order_number}`,
            description: `${order.items?.length || 1} custom print item(s)`,
          },
        },
      },
    ],
    success_url:
      successUrl || `${env.frontendUrl}/customer/orders?checkout=success&orderId=${order.id}`,
    cancel_url:
      cancelUrl || `${env.frontendUrl}/checkout?checkout=cancelled&orderId=${order.id}`,
  });

  const payment = await savePaymentRecord({
    order_id: order.id,
    provider: "stripe",
    provider_session_id: session.id,
    amount: order.grand_total,
    currency: order.currency || "GBP",
    payment_status: PAYMENT_STATUS.PROCESSING,
    raw_metadata: { checkout_url: session.url },
  });

  await updateOrderPaymentStatus(
    order.id,
    PAYMENT_STATUS.PROCESSING,
    actor || { id: customerId, role: "customer" }
  );

  await recordAuditLog({
    actorId: customerId,
    actorRole: actor?.role || "customer",
    entityType: "payment",
    entityId: payment.id,
    action: "PAYMENT_SESSION_CREATED",
    metadata: {
      orderId: order.id,
      orderNumber: order.order_number,
      providerSessionId: session.id,
      amount: order.grand_total,
    },
  });

  return {
    paymentId: payment.id,
    sessionId: session.id,
    checkoutUrl: session.url,
    orderId: order.id,
    orderNumber: order.order_number,
    paymentStatus: PAYMENT_STATUS.PROCESSING,
    amount: order.grand_total,
    currency: order.currency || "GBP",
  };
}

/**
 * Return payment & order status, failure reason (if FAILED), and retry eligibility.
 */
export async function getPaymentStatus({ paymentIdOrOrderId, customerId, isAdmin = false }) {
  if (!customerId) throw createHttpError("Authentication required.", 401);

  let payment = null;
  let orderId = paymentIdOrOrderId;

  if (supabaseAdmin && !String(paymentIdOrOrderId).startsWith("pay-") && !String(paymentIdOrOrderId).startsWith("ord-")) {
    const { data: byPay } = await supabaseAdmin
      .from("payments")
      .select("*")
      .eq("id", paymentIdOrOrderId)
      .maybeSingle();
    if (byPay) {
      payment = byPay;
      orderId = byPay.order_id;
    }
  } else if (inMemoryPayments.has(paymentIdOrOrderId)) {
    payment = inMemoryPayments.get(paymentIdOrOrderId);
    orderId = payment.order_id;
  }

  const actor = { id: customerId, role: isAdmin ? "administrator" : "customer" };
  const order = await getOrderById(orderId, actor);

  if (!payment) {
    if (supabaseAdmin && !String(order.id).startsWith("ord-")) {
      const { data: latest } = await supabaseAdmin
        .from("payments")
        .select("*")
        .eq("order_id", order.id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      payment = latest || null;
    } else {
      payment =
        Array.from(inMemoryPayments.values())
          .filter((p) => p.order_id === order.id)
          .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0] || null;
    }
  }

  return {
    orderId: order.id,
    orderNumber: order.order_number,
    orderStatus: order.order_status,
    paymentStatus: order.payment_status,
    paymentId: payment?.id || null,
    provider: payment?.provider || "stripe",
    providerSessionId: payment?.provider_session_id || null,
    providerPaymentIntentId: payment?.provider_payment_intent_id || null,
    failureReason: payment?.raw_metadata?.failure_reason || null,
    retryEligible:
      order.order_status === ORDER_STATUS.PENDING_PAYMENT &&
      (order.payment_status === PAYMENT_STATUS.PENDING ||
        order.payment_status === PAYMENT_STATUS.FAILED),
  };
}

async function isDuplicateWebhookEvent(provider, eventId) {
  if (supabaseAdmin) {
    const { data } = await supabaseAdmin
      .from("payment_webhook_events")
      .select("id")
      .eq("provider", provider)
      .eq("provider_event_id", eventId)
      .maybeSingle();
    if (data) return true;
  }
  return inMemoryWebhookEvents.has(`${provider}:${eventId}`);
}

async function recordWebhookEvent(provider, event) {
  inMemoryWebhookEvents.add(`${provider}:${event.id}`);

  if (supabaseAdmin) {
    const { error } = await supabaseAdmin.from("payment_webhook_events").insert({
      provider,
      provider_event_id: event.id,
      event_type: event.type,
      payload: {
        id: event.id,
        type: event.type,
        payloadHash: hashPayload(event.data?.object),
      },
    });
    if (error && error.code === "23505") {
      return { duplicate: true };
    }
  }
  return { duplicate: false };
}

/**
 * Process a cryptographically verified Stripe webhook event with strict idempotency.
 */
export async function processVerifiedStripeEvent(event) {
  if (!event || !event.id || !event.type) {
    throw createHttpError("Malformed Stripe webhook event.", 400);
  }

  if (await isDuplicateWebhookEvent("stripe", event.id)) {
    return { received: true, duplicate: true, eventId: event.id };
  }

  const inserted = await recordWebhookEvent("stripe", event);
  if (inserted.duplicate) {
    return { received: true, duplicate: true, eventId: event.id };
  }

  const obj = event.data?.object || {};
  const orderId = obj.metadata?.order_id || obj.metadata?.orderId || obj.client_reference_id;
  const systemActor = { id: "system-webhook", role: "administrator" };

  if (!orderId) {
    return { received: true, duplicate: false, ignored: true, reason: "No orderId in event" };
  }

  if (
    (event.type === "checkout.session.completed" &&
      (obj.payment_status === "paid" || obj.payment_status === undefined)) ||
    event.type === "payment_intent.succeeded"
  ) {
    const paymentIntentId = obj.payment_intent || obj.id || null;
    await updateLatestPaymentForOrder(orderId, {
      payment_status: PAYMENT_STATUS.PAID,
      provider_payment_intent_id: paymentIntentId,
      raw_metadata: { paid_at: new Date().toISOString() },
    });

    await updateOrderPaymentStatus(orderId, PAYMENT_STATUS.PAID, systemActor);
    const confirmedOrder = await transitionOrderStatus(orderId, ORDER_STATUS.CONFIRMED, systemActor);

    await queueDomainNotification({
      eventType: "PAYMENT_SUCCESSFUL",
      userId: confirmedOrder.customer_id,
      orderId: confirmedOrder.id,
      data: { orderNumber: confirmedOrder.order_number, grandTotal: confirmedOrder.grand_total },
      idempotencyKey: `pay-ok:${confirmedOrder.id}:${event.id}`,
    }).catch(() => null);

    await queueDomainNotification({
      eventType: "ORDER_CONFIRMED",
      userId: confirmedOrder.customer_id,
      orderId: confirmedOrder.id,
      data: { orderNumber: confirmedOrder.order_number, grandTotal: confirmedOrder.grand_total },
      idempotencyKey: `ord-conf:${confirmedOrder.id}`,
    }).catch(() => null);

    await queueDomainNotification({
      eventType: "ADMIN_NEW_ORDER",
      audience: "ADMIN",
      orderId: confirmedOrder.id,
      data: { orderNumber: confirmedOrder.order_number, grandTotal: confirmedOrder.grand_total },
      idempotencyKey: `admin-new:${confirmedOrder.id}`,
    }).catch(() => null);

    await recordAuditLog({
      actorId: null,
      actorRole: "administrator",
      entityType: "order",
      entityId: orderId,
      action: "PAYMENT_WEBHOOK_CONFIRMED",
      metadata: { eventId: event.id, eventType: event.type, paymentIntentId },
    });
  } else if (
    event.type === "checkout.session.expired" ||
    event.type === "payment_intent.payment_failed"
  ) {
    const failureReason =
      obj.last_payment_error?.message ||
      (event.type === "checkout.session.expired"
        ? "Checkout session expired."
        : "Payment failed.");

    await updateLatestPaymentForOrder(orderId, {
      payment_status: PAYMENT_STATUS.FAILED,
      raw_metadata: { failure_reason: failureReason, failed_at: new Date().toISOString() },
    });

    await updateOrderPaymentStatus(orderId, PAYMENT_STATUS.FAILED, systemActor);

    await recordAuditLog({
      actorId: null,
      actorRole: "administrator",
      entityType: "order",
      entityId: orderId,
      action: "PAYMENT_WEBHOOK_FAILED",
      metadata: { eventId: event.id, eventType: event.type, failureReason },
    });
  } else if (event.type === "charge.refunded") {
    await updateLatestPaymentForOrder(orderId, {
      payment_status: PAYMENT_STATUS.REFUNDED,
      raw_metadata: { refunded_at: new Date().toISOString() },
    });

    const order = await getOrderById(orderId, systemActor);
    if (order.payment_status === PAYMENT_STATUS.PAID) {
      await updateOrderPaymentStatus(orderId, PAYMENT_STATUS.REFUND_PENDING, systemActor);
    }
    await updateOrderPaymentStatus(orderId, PAYMENT_STATUS.REFUNDED, systemActor);

    await recordAuditLog({
      actorId: null,
      actorRole: "administrator",
      entityType: "order",
      entityId: orderId,
      action: "PAYMENT_WEBHOOK_REFUNDED",
      metadata: { eventId: event.id, eventType: event.type },
    });
  }

  return { received: true, duplicate: false, eventId: event.id, orderId };
}
