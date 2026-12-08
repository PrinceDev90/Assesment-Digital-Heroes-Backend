import crypto from "node:crypto";
import { supabaseAdmin } from "../db/supabase.js";
import { assertOrderOwnership } from "../middleware/auth.js";
import { recordAuditLog } from "./auditService.js";
import { clearCart, getAddressById, getCart, addCartItem } from "./cartService.js";
import {
  assertOrderTransition,
  assertPaymentTransition,
  assertProofTransition,
  ORDER_STATUS,
  PAYMENT_STATUS,
  PROOF_STATUS,
} from "./orderStateMachine.js";
import { calculateAuthoritativeQuote, getQuoteSnapshotById } from "./pricingService.js";

// In-memory order store for local/offline mode
const inMemoryOrders = new Map();

export function listInMemoryOrdersRaw() {
  return Array.from(inMemoryOrders.values()).map(({ order, items }) =>
    normalizeOrderRecord(order, items)
  );
}

export function getInMemoryOrderRaw(orderId) {
  const entry = inMemoryOrders.get(orderId);
  return entry ? normalizeOrderRecord(entry.order, entry.items) : null;
}

export function setInMemoryOrderStatusRaw(orderId, targetOrderStatus) {
  const entry = inMemoryOrders.get(orderId);
  if (!entry) return null;
  entry.order.order_status = targetOrderStatus;
  entry.order.updated_at = new Date().toISOString();
  return normalizeOrderRecord(entry.order, entry.items);
}

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function createHttpError(message, statusCode = 400, details = null, code = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (details) err.details = details;
  if (code) err.code = code;
  return err;
}

/**
 * Optimistic concurrency guard: rejects stale writes with 409 CONCURRENT_MODIFICATION.
 */
export function assertOptimisticConcurrency(record, expectedUpdatedAt) {
  if (!expectedUpdatedAt || !record?.updated_at) return true;
  if (String(record.updated_at) !== String(expectedUpdatedAt)) {
    throw createHttpError(
      "Record was modified by another request. Refresh and retry.",
      409,
      { currentUpdatedAt: record.updated_at, expectedUpdatedAt },
      "CONCURRENT_MODIFICATION"
    );
  }
  return true;
}

function generateOrderNumber() {
  const year = new Date().getFullYear();
  const suffix = crypto.randomInt(100000, 999999);
  return `DH-${year}-${suffix}`;
}

function freezeAddressSnapshot(address) {
  if (!address || typeof address !== "object") return {};
  return structuredClone({
    id: address.id || null,
    label: address.label || "Shipping",
    line1: address.line1 || "",
    line2: address.line2 || "",
    city: address.city || "",
    postcode: address.postcode || "",
    country_code: String(address.country_code || address.countryCode || "GB").toUpperCase(),
  });
}

async function resolveShippingAddressSnapshot(customerId, { addressId, shippingAddress }) {
  if (addressId) {
    const addr = await getAddressById(customerId, addressId);
    if (!addr) {
      throw createHttpError("Shipping address not found or not owned by customer.", 404);
    }
    return freezeAddressSnapshot(addr);
  }

  if (shippingAddress && typeof shippingAddress === "object") {
    if (!shippingAddress.line1 || !shippingAddress.city || !shippingAddress.postcode) {
      throw createHttpError(
        "shippingAddress requires line1, city, and postcode.",
        400
      );
    }
    return freezeAddressSnapshot(shippingAddress);
  }

  return {};
}

function normalizeOrderRecord(order, items = []) {
  const normalizedItems = items.map((item) => ({
    ...item,
    proof_status:
      item.proof_status ||
      item.pricing_snapshot?.proof_status ||
      PROOF_STATUS.NOT_CREATED,
  }));

  return {
    ...order,
    order_status: order.order_status || ORDER_STATUS.PENDING_PAYMENT,
    payment_status: order.payment_status || PAYMENT_STATUS.PENDING,
    items: normalizedItems,
    order_items: normalizedItems,
  };
}

/**
 * Convert an active cart, an unexpired quote_id, or a direct configuration into a
 * transactional order (`PENDING_PAYMENT`, `PENDING`) with frozen snapshots.
 */
export async function checkoutToOrder({
  customerId,
  quoteId = null,
  addressId = null,
  shippingAddress = null,
  directConfig = null,
  actor = null,
}) {
  if (!customerId) throw createHttpError("Authentication required.", 401);

  const addressSnapshot = await resolveShippingAddressSnapshot(customerId, {
    addressId,
    shippingAddress,
  });

  let checkoutItems = [];
  let usedCart = false;
  let resolvedQuoteId = null;

  if (quoteId) {
    const quote = await getQuoteSnapshotById(quoteId, actor || { id: customerId, role: "customer" });
    if (quote.isExpired) {
      throw createHttpError("Quote has expired and cannot be checked out.", 400);
    }
    resolvedQuoteId = quote.quoteId;
    checkoutItems = [
      {
        product_id: quote.productId,
        design_id: null,
        approved_design_version_id: null,
        quantity: quote.pricingSnapshot.quantity,
        configuration_snapshot: structuredClone(quote.configurationSnapshot),
        pricing_snapshot: structuredClone(quote.pricingSnapshot),
        proof_status: PROOF_STATUS.NOT_CREATED,
      },
    ];
  } else if (directConfig && (directConfig.productSlug || directConfig.productId || directConfig.divisionId)) {
    const pricing = await calculateAuthoritativeQuote(directConfig);
    checkoutItems = [
      {
        product_id: pricing.productId,
        design_id: directConfig.designId || null,
        approved_design_version_id: directConfig.approvedDesignVersionId || null,
        quantity: pricing.quantity,
        configuration_snapshot: structuredClone(pricing.validatedConfig),
        pricing_snapshot: structuredClone(pricing),
        proof_status:
          directConfig.approvedDesignVersionId && directConfig.requestReproof === false
            ? PROOF_STATUS.APPROVED
            : PROOF_STATUS.NOT_CREATED,
      },
    ];
  } else {
    const cart = await getCart(customerId);
    if (!cart.items || cart.items.length === 0) {
      throw createHttpError("Cannot checkout with an empty cart.", 400);
    }
    usedCart = true;
    checkoutItems = cart.items.map((ci) => ({
      product_id: ci.product_id,
      design_id: ci.design_id || null,
      approved_design_version_id: ci.design_version_id || null,
      quantity: ci.quantity,
      configuration_snapshot: structuredClone(ci.configuration_snapshot),
      pricing_snapshot: structuredClone(ci.pricing_snapshot),
      proof_status: PROOF_STATUS.NOT_CREATED,
    }));
  }

  const subtotal = round2(
    checkoutItems.reduce(
      (sum, item) =>
        sum + Number(item.pricing_snapshot.discountedSubtotal ?? item.pricing_snapshot.subtotalExVat ?? 0),
      0
    )
  );
  const discount = round2(
    checkoutItems.reduce(
      (sum, item) =>
        sum + Number(item.pricing_snapshot.volumeDiscount ?? item.pricing_snapshot.discountAmount ?? 0),
      0
    )
  );
  const tax = round2(
    checkoutItems.reduce(
      (sum, item) =>
        sum + Number(item.pricing_snapshot.taxAmount ?? item.pricing_snapshot.vatAmount ?? 0),
      0
    )
  );
  const shipping = round2(
    checkoutItems.reduce(
      (sum, item) => sum + Number(item.pricing_snapshot.shippingCost ?? 0),
      0
    )
  );
  const grandTotal = round2(
    checkoutItems.reduce(
      (sum, item) =>
        sum + Number(item.pricing_snapshot.grandTotal ?? item.pricing_snapshot.totalIncVat ?? 0),
      0
    )
  );

  const currency = checkoutItems[0]?.pricing_snapshot?.currency || "GBP";
  const orderNumber = generateOrderNumber();

  const canUseDb =
    supabaseAdmin &&
    checkoutItems.every((i) => !String(i.product_id).startsWith("prod-")) &&
    (!resolvedQuoteId || !String(resolvedQuoteId).startsWith("quote-"));

  if (canUseDb) {
    const { data: order, error: orderErr } = await supabaseAdmin
      .from("orders")
      .insert({
        order_number: orderNumber,
        customer_id: customerId,
        quote_id: resolvedQuoteId,
        order_status: ORDER_STATUS.PENDING_PAYMENT,
        payment_status: PAYMENT_STATUS.PENDING,
        currency,
        subtotal,
        discount,
        tax,
        shipping,
        grand_total: grandTotal,
        shipping_address_snapshot: addressSnapshot,
      })
      .select("*")
      .single();

    if (orderErr) throw createHttpError(orderErr.message, 400);

    const { data: insertedItems, error: itemErr } = await supabaseAdmin
      .from("order_items")
      .insert(
        checkoutItems.map((item) => ({
          order_id: order.id,
          product_id: item.product_id,
          design_id: item.design_id,
          approved_design_version_id: item.approved_design_version_id,
          quantity: item.quantity,
          configuration_snapshot: item.configuration_snapshot,
          pricing_snapshot: {
            ...item.pricing_snapshot,
            proof_status: item.proof_status,
          },
        }))
      )
      .select("*");

    if (itemErr) throw createHttpError(itemErr.message, 400);

    if (usedCart) {
      await clearCart(customerId);
    }

    await recordAuditLog({
      actorId: actor?.id || customerId,
      actorRole: actor?.role || "customer",
      entityType: "order",
      entityId: order.id,
      action: "ORDER_CHECKOUT_CREATED",
      metadata: { orderNumber, grandTotal, itemCount: checkoutItems.length },
    });

    return normalizeOrderRecord(order, insertedItems || []);
  }

  const orderId = `ord-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const order = {
    id: orderId,
    order_number: orderNumber,
    customer_id: customerId,
    quote_id: resolvedQuoteId,
    order_status: ORDER_STATUS.PENDING_PAYMENT,
    payment_status: PAYMENT_STATUS.PENDING,
    currency,
    subtotal,
    discount,
    tax,
    shipping,
    grand_total: grandTotal,
    shipping_address_snapshot: addressSnapshot,
    created_at: now,
    updated_at: now,
  };

  const items = checkoutItems.map((item) => ({
    id: `oitem-${crypto.randomUUID()}`,
    order_id: orderId,
    product_id: item.product_id,
    design_id: item.design_id,
    approved_design_version_id: item.approved_design_version_id,
    quantity: item.quantity,
    configuration_snapshot: item.configuration_snapshot,
    pricing_snapshot: item.pricing_snapshot,
    proof_status: item.proof_status,
    created_at: now,
  }));

  inMemoryOrders.set(orderId, { order, items });

  if (usedCart) {
    await clearCart(customerId);
  }

  await recordAuditLog({
    actorId: actor?.id || customerId,
    actorRole: actor?.role || "customer",
    entityType: "order",
    entityId: orderId,
    action: "ORDER_CHECKOUT_CREATED",
    metadata: { orderNumber, grandTotal, itemCount: items.length },
  });

  return normalizeOrderRecord(order, items);
}

/**
 * List orders scoped to customer (or all orders for administrators).
 */
export async function listOrdersForUser(user) {
  if (!user || !user.id || user.role === "visitor") {
    throw createHttpError("Authentication required.", 401);
  }

  const results = [];

  if (supabaseAdmin) {
    let query = supabaseAdmin
      .from("orders")
      .select("*, order_items(*)")
      .order("created_at", { ascending: false });

    if (user.role !== "administrator") {
      query = query.eq("customer_id", user.id);
    }

    const { data, error } = await query;
    if (!error && Array.isArray(data)) {
      for (const row of data) {
        results.push(normalizeOrderRecord(row, row.order_items || []));
      }
    }
  }

  for (const { order, items } of inMemoryOrders.values()) {
    if (user.role === "administrator" || order.customer_id === user.id) {
      results.push(normalizeOrderRecord(order, items));
    }
  }

  return results.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}

/**
 * Retrieve a single order enforcing strict customer ownership.
 */
export async function getOrderById(orderId, user) {
  if (!user || !user.id || user.role === "visitor") {
    throw createHttpError("Authentication required.", 401);
  }

  let found = null;

  if (supabaseAdmin && !String(orderId).startsWith("ord-")) {
    const { data } = await supabaseAdmin
      .from("orders")
      .select("*, order_items(*)")
      .eq("id", orderId)
      .maybeSingle();

    if (data) {
      found = normalizeOrderRecord(data, data.order_items || []);
    }
  } else {
    const entry = inMemoryOrders.get(orderId);
    if (entry) {
      found = normalizeOrderRecord(entry.order, entry.items);
    }
  }

  assertOrderOwnership(found, user);
  return found;
}

/**
 * One-click reorder: clones a past order's item configurations while re-validating
 * current product rules and recalculating current pricing via R-03 & R-04.
 */
export async function reorderOrder(
  orderId,
  { target = "cart", addressId = null, shippingAddress = null, requestReproof = true } = {},
  user
) {
  const sourceOrder = await getOrderById(orderId, user);
  const sourceItems = sourceOrder.items || [];

  if (sourceItems.length === 0) {
    throw createHttpError("Source order has no items to reorder.", 400);
  }

  if (target === "order") {
    const first = sourceItems[0];
    const resolvedAddress =
      addressId || shippingAddress
        ? { addressId, shippingAddress }
        : { shippingAddress: sourceOrder.shipping_address_snapshot };

    const newOrder = await checkoutToOrder({
      customerId: user.id,
      ...resolvedAddress,
      directConfig: {
        productId: first.product_id,
        ...(first.configuration_snapshot || {}),
        designId: first.design_id,
        approvedDesignVersionId: first.approved_design_version_id,
        requestReproof,
      },
      actor: user,
    });

    return { target: "order", order: newOrder };
  }

  let latestCart = null;
  for (const item of sourceItems) {
    const result = await addCartItem(user.id, {
      productId: item.product_id,
      ...(item.configuration_snapshot || {}),
      designVersionId: item.approved_design_version_id || null,
    });
    latestCart = result.cart;
  }

  return { target: "cart", cart: latestCart };
}

/**
 * Transition an order's `order_status` using the Three-State Lifecycle Guard.
 */
export async function transitionOrderStatus(orderId, targetOrderStatus, actor, options = {}) {
  const order = await getOrderById(orderId, actor);
  assertOptimisticConcurrency(order, options?.expectedUpdatedAt);
  assertOrderTransition({
    order,
    targetOrderStatus,
    items: order.items,
  });

  if (supabaseAdmin && !String(orderId).startsWith("ord-")) {
    const { data, error } = await supabaseAdmin
      .from("orders")
      .update({ order_status: targetOrderStatus })
      .eq("id", orderId)
      .select("*, order_items(*)")
      .single();
    if (error) throw createHttpError(error.message, 400);
    return normalizeOrderRecord(data, data.order_items || []);
  }

  const entry = inMemoryOrders.get(orderId);
  entry.order.order_status = targetOrderStatus;
  entry.order.updated_at = new Date().toISOString();
  return normalizeOrderRecord(entry.order, entry.items);
}

/**
 * Transition an order's `payment_status` using the Three-State Lifecycle Guard.
 */
export async function updateOrderPaymentStatus(orderId, targetPaymentStatus, actor) {
  const order = await getOrderById(orderId, actor);
  assertPaymentTransition({
    currentStatus: order.payment_status,
    targetStatus: targetPaymentStatus,
  });

  if (supabaseAdmin && !String(orderId).startsWith("ord-")) {
    const { data, error } = await supabaseAdmin
      .from("orders")
      .update({ payment_status: targetPaymentStatus })
      .eq("id", orderId)
      .select("*, order_items(*)")
      .single();
    if (error) throw createHttpError(error.message, 400);
    return normalizeOrderRecord(data, data.order_items || []);
  }

  const entry = inMemoryOrders.get(orderId);
  entry.order.payment_status = targetPaymentStatus;
  entry.order.updated_at = new Date().toISOString();
  return normalizeOrderRecord(entry.order, entry.items);
}

/**
 * Transition an `order_item`'s `proof_status` using the Three-State Lifecycle Guard.
 */
export async function updateOrderItemProofStatus(orderId, itemId, targetProofStatus, actor) {
  const order = await getOrderById(orderId, actor);
  const item = order.items.find((i) => i.id === itemId);
  if (!item) throw createHttpError("Order item not found.", 404);

  assertProofTransition({
    currentStatus: item.proof_status,
    targetStatus: targetProofStatus,
  });

  if (supabaseAdmin && !String(orderId).startsWith("ord-")) {
    const nextPricingSnapshot = {
      ...(item.pricing_snapshot || {}),
      proof_status: targetProofStatus,
    };
    await supabaseAdmin
      .from("order_items")
      .update({ pricing_snapshot: nextPricingSnapshot })
      .eq("id", itemId);
    return getOrderById(orderId, actor);
  }

  const entry = inMemoryOrders.get(orderId);
  const memItem = entry.items.find((i) => i.id === itemId);
  memItem.proof_status = targetProofStatus;
  return normalizeOrderRecord(entry.order, entry.items);
}
