import crypto from "node:crypto";
import { env, isCashfreeConfigured } from "../config/env.js";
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

const CASHFREE_API_VERSION = "2023-08-01";

function getCashfreeBaseUrl() {
  return env.cashfreeEnv === "production"
    ? "https://api.cashfree.com/pg"
    : "https://sandbox.cashfree.com/pg";
}

function getCashfreeHeaders() {
  return {
    "Content-Type": "application/json",
    "x-api-version": CASHFREE_API_VERSION,
    "x-client-id": env.cashfreeAppId,
    "x-client-secret": env.cashfreeSecretKey,
  };
}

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
        provider: record.provider || "cashfree",
        provider_session_id: record.provider_session_id || null,
        provider_payment_intent_id: record.provider_payment_intent_id || null,
        amount: record.amount,
        currency: record.currency || "INR",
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

async function getLatestPaymentForOrder(orderId) {
  if (supabaseAdmin && !String(orderId).startsWith("ord-")) {
    const { data } = await supabaseAdmin
      .from("payments")
      .select("*")
      .eq("order_id", orderId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (data) return data;
  }

  return (
    Array.from(inMemoryPayments.values())
      .filter((p) => p.order_id === orderId)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0] || null
  );
}

async function findOrderIdByCashfreeOrderId(cfOrderId) {
  if (!cfOrderId) return null;

  if (supabaseAdmin) {
    const { data } = await supabaseAdmin
      .from("payments")
      .select("order_id")
      .eq("provider_payment_intent_id", cfOrderId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (data?.order_id) return data.order_id;
  }

  for (const p of inMemoryPayments.values()) {
    if (p.provider_payment_intent_id === cfOrderId) return p.order_id;
  }
  return null;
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

async function markOrderPaidIdempotent(
  orderId,
  { provider, paymentIntentId = null, eventId = "verify", rawMetadata = {} }
) {
  const systemActor = { id: "system-webhook", role: "administrator" };
  const existingOrder = await getOrderById(orderId, systemActor);
  if (existingOrder.payment_status === PAYMENT_STATUS.PAID) {
    return existingOrder;
  }

  await updateLatestPaymentForOrder(orderId, {
    payment_status: PAYMENT_STATUS.PAID,
    ...(paymentIntentId ? { provider_payment_intent_id: paymentIntentId } : {}),
    raw_metadata: { paid_at: new Date().toISOString(), ...rawMetadata },
  });

  await updateOrderPaymentStatus(orderId, PAYMENT_STATUS.PAID, systemActor);
  const confirmedOrder = await transitionOrderStatus(orderId, ORDER_STATUS.CONFIRMED, systemActor);

  await queueDomainNotification({
    eventType: "PAYMENT_SUCCESSFUL",
    userId: confirmedOrder.customer_id,
    orderId: confirmedOrder.id,
    data: { orderNumber: confirmedOrder.order_number, grandTotal: confirmedOrder.grand_total },
    idempotencyKey: `pay-ok:${confirmedOrder.id}:${eventId}`,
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
    metadata: { provider, eventId, paymentIntentId },
  });

  return confirmedOrder;
}

async function markOrderFailedIdempotent(orderId, { provider, failureReason, eventId = "verify" }) {
  const systemActor = { id: "system-webhook", role: "administrator" };
  const existingOrder = await getOrderById(orderId, systemActor);
  if (existingOrder.payment_status === PAYMENT_STATUS.PAID) {
    return existingOrder;
  }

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
    metadata: { provider, eventId, failureReason },
  });

  return existingOrder;
}

async function markOrderRefundedIdempotent(orderId, { provider, eventId = "refund" }) {
  const systemActor = { id: "system-webhook", role: "administrator" };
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
    metadata: { provider, eventId },
  });
}

/**
 * Create a Cashfree Checkout Session from an existing PENDING_PAYMENT order.
 * Allows retry when `payment_status` is PENDING or FAILED.
 */
export async function createCheckoutPaymentSession({
  orderId,
  customerId,
  successUrl = null,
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

  if (!isCashfreeConfigured) {
    throw createHttpError(
      "CASHFREE_APP_ID and CASHFREE_SECRET_KEY are required for Cashfree.",
      503,
      "CASHFREE_NOT_CONFIGURED"
    );
  }

  const cfOrderId = `cf_${String(order.id).slice(0, 32)}_${Date.now().toString(36)}`;
  const cfCurrency = env.cashfreeCurrency || order.currency || "INR";
  const returnUrl =
    successUrl ||
    `${env.frontendUrl}/customer/orders?checkout=success&orderId=${encodeURIComponent(order.id)}&cfOrderId={order_id}`;

  const rawPhone = String(actor?.phone || "").replace(/\D/g, "");
  const customerPhone = rawPhone.length >= 10 ? rawPhone.slice(-10) : "9999999999";

  const response = await fetch(`${getCashfreeBaseUrl()}/orders`, {
    method: "POST",
    headers: getCashfreeHeaders(),
    body: JSON.stringify({
      order_id: cfOrderId,
      order_amount: Number(order.grand_total),
      order_currency: cfCurrency,
      customer_details: {
        customer_id: String(order.customer_id),
        customer_name: actor?.name || actor?.fullName || "PrintCraft Pro Customer",
        customer_email: actor?.email || "customer@printcraftpro.co.uk",
        customer_phone: customerPhone,
      },
      order_meta: {
        return_url: returnUrl,
      },
      order_tags: {
        internal_order_id: String(order.id),
        order_number: String(order.order_number || ""),
      },
      order_note: `PrintCraft Pro Order ${order.order_number}`,
    }),
  });

  const cfData = await response.json().catch(() => ({}));
  if (!response.ok || !cfData?.payment_session_id) {
    throw createHttpError(
      cfData?.message || "Cashfree failed to create payment session.",
      response.status >= 400 && response.status < 500 ? 400 : 502,
      "CASHFREE_ORDER_ERROR"
    );
  }

  const payment = await savePaymentRecord({
    order_id: order.id,
    provider: "cashfree",
    provider_session_id: cfData.payment_session_id,
    provider_payment_intent_id: cfData.order_id,
    amount: order.grand_total,
    currency: cfCurrency,
    payment_status: PAYMENT_STATUS.PROCESSING,
    raw_metadata: {
      cf_order_id: cfData.cf_order_id,
      cashfree_order_id: cfData.order_id,
      cashfree_env: env.cashfreeEnv,
    },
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
      provider: "cashfree",
      orderId: order.id,
      orderNumber: order.order_number,
      cashfreeOrderId: cfData.order_id,
      amount: order.grand_total,
      currency: cfCurrency,
    },
  });

  return {
    provider: "cashfree",
    mode: env.cashfreeEnv,
    paymentId: payment.id,
    sessionId: cfData.payment_session_id,
    paymentSessionId: cfData.payment_session_id,
    cashfreeOrderId: cfData.order_id,
    orderId: order.id,
    orderNumber: order.order_number,
    paymentStatus: PAYMENT_STATUS.PROCESSING,
    amount: order.grand_total,
    currency: cfCurrency,
  };
}

/**
 * Verify a Cashfree payment directly with Cashfree's PG Orders API.
 * Useful when returning from Cashfree checkout on localhost where webhooks cannot reach.
 */
export async function verifyCashfreeOrderPayment({
  orderId,
  customerId,
  isAdmin = false,
}) {
  if (!customerId) throw createHttpError("Authentication required.", 401);
  if (!isCashfreeConfigured) {
    throw createHttpError(
      "Cashfree is not configured on the backend.",
      503,
      "CASHFREE_NOT_CONFIGURED"
    );
  }

  const actor = { id: customerId, role: isAdmin ? "administrator" : "customer" };
  const order = await getOrderById(orderId, actor);
  const payment = await getLatestPaymentForOrder(order.id);
  const cfOrderId =
    payment?.provider_payment_intent_id || payment?.raw_metadata?.cashfree_order_id;

  if (!cfOrderId) {
    return getPaymentStatus({ paymentIdOrOrderId: order.id, customerId, isAdmin });
  }

  const response = await fetch(
    `${getCashfreeBaseUrl()}/orders/${encodeURIComponent(cfOrderId)}`,
    {
      method: "GET",
      headers: getCashfreeHeaders(),
    }
  );
  const cfOrder = await response.json().catch(() => ({}));

  if (response.ok && cfOrder?.order_status) {
    if (cfOrder.order_status === "PAID") {
      await markOrderPaidIdempotent(order.id, {
        provider: "cashfree",
        paymentIntentId: cfOrderId,
        eventId: `cf-verify-${cfOrderId}`,
        rawMetadata: { cf_order_status: cfOrder.order_status },
      });
    } else if (
      cfOrder.order_status === "EXPIRED" ||
      cfOrder.order_status === "TERMINATED"
    ) {
      await markOrderFailedIdempotent(order.id, {
        provider: "cashfree",
        failureReason: `Cashfree order ${cfOrder.order_status.toLowerCase()}.`,
        eventId: `cf-verify-${cfOrderId}`,
      });
    }
  }

  return getPaymentStatus({ paymentIdOrOrderId: order.id, customerId, isAdmin });
}

/**
 * Return payment & order status, failure reason (if FAILED), and retry eligibility.
 */
export async function getPaymentStatus({ paymentIdOrOrderId, customerId, isAdmin = false }) {
  if (!customerId) throw createHttpError("Authentication required.", 401);

  let payment = null;
  let orderId = paymentIdOrOrderId;

  if (
    supabaseAdmin &&
    !String(paymentIdOrOrderId).startsWith("pay-") &&
    !String(paymentIdOrOrderId).startsWith("ord-")
  ) {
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
    payment = await getLatestPaymentForOrder(order.id);
  }

  return {
    orderId: order.id,
    orderNumber: order.order_number,
    orderStatus: order.order_status,
    paymentStatus: order.payment_status,
    paymentId: payment?.id || null,
    provider: payment?.provider || "cashfree",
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

async function recordWebhookEvent(provider, eventId, eventType, payloadObj) {
  inMemoryWebhookEvents.add(`${provider}:${eventId}`);

  if (supabaseAdmin) {
    const { error } = await supabaseAdmin.from("payment_webhook_events").insert({
      provider,
      provider_event_id: eventId,
      event_type: eventType,
      payload: {
        id: eventId,
        type: eventType,
        payloadHash: hashPayload(payloadObj),
      },
    });
    if (error && error.code === "23505") {
      return { duplicate: true };
    }
  }
  return { duplicate: false };
}

/**
 * Verify Cashfree HMAC-SHA256 webhook signature against raw request body.
 */
export function verifyCashfreeWebhookSignature(rawBody, signature, timestamp) {
  if (!isCashfreeConfigured) {
    throw createHttpError("Cashfree is not configured.", 503, "CASHFREE_NOT_CONFIGURED");
  }
  if (!signature || !timestamp) {
    throw createHttpError("Missing x-webhook-signature or x-webhook-timestamp header.", 400);
  }
  const rawStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody || "");
  const computed = crypto
    .createHmac("sha256", env.cashfreeSecretKey)
    .update(`${timestamp}${rawStr}`)
    .digest("base64");

  const sigBuf = Buffer.from(String(signature), "base64");
  const compBuf = Buffer.from(computed, "base64");
  if (sigBuf.length !== compBuf.length || !crypto.timingSafeEqual(sigBuf, compBuf)) {
    throw createHttpError("Invalid Cashfree webhook signature.", 400);
  }
  return true;
}

/**
 * Process a verified Cashfree webhook event with idempotency.
 */
export async function processVerifiedCashfreeEvent(event) {
  if (!event || !event.type) {
    throw createHttpError("Malformed Cashfree webhook event.", 400);
  }

  const cfOrderId = event.data?.order?.order_id;
  const cfPaymentId = event.data?.payment?.cf_payment_id;
  const eventId = String(
    cfPaymentId || `${event.type}:${cfOrderId || ""}:${event.event_time || Date.now()}`
  );

  if (await isDuplicateWebhookEvent("cashfree", eventId)) {
    return { received: true, duplicate: true, eventId };
  }

  const inserted = await recordWebhookEvent("cashfree", eventId, event.type, event.data);
  if (inserted.duplicate) {
    return { received: true, duplicate: true, eventId };
  }

  const orderId =
    event.data?.order?.order_tags?.internal_order_id ||
    (await findOrderIdByCashfreeOrderId(cfOrderId));

  if (!orderId) {
    return { received: true, duplicate: false, ignored: true, reason: "No matching orderId" };
  }

  if (
    event.type === "PAYMENT_SUCCESS_WEBHOOK" ||
    event.data?.payment?.payment_status === "SUCCESS"
  ) {
    await markOrderPaidIdempotent(orderId, {
      provider: "cashfree",
      paymentIntentId: cfOrderId || String(cfPaymentId || ""),
      eventId,
      rawMetadata: { cf_payment_id: cfPaymentId },
    });
  } else if (
    event.type === "PAYMENT_FAILED_WEBHOOK" ||
    event.type === "PAYMENT_USER_DROPPED_WEBHOOK"
  ) {
    const failureReason =
      event.data?.payment?.payment_message ||
      event.data?.error_details?.error_description ||
      "Cashfree payment failed or cancelled.";
    await markOrderFailedIdempotent(orderId, {
      provider: "cashfree",
      failureReason,
      eventId,
    });
  } else if (event.type === "REFUND_STATUS_WEBHOOK") {
    await markOrderRefundedIdempotent(orderId, { provider: "cashfree", eventId });
  }

  return { received: true, duplicate: false, eventId, orderId };
}
