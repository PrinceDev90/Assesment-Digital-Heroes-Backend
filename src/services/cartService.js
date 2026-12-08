import crypto from "node:crypto";
import { supabaseAdmin } from "../db/supabase.js";
import { calculateAuthoritativeQuote } from "./pricingService.js";

// In-memory fallback stores for local/offline mode
const inMemoryCarts = new Map();
const inMemoryAddresses = new Map();

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function createHttpError(message, statusCode = 400, details = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (details) err.details = details;
  return err;
}

function summarizeCartItems(items) {
  const subtotal = round2(
    items.reduce((acc, item) => acc + Number(item.pricing_snapshot?.discountedSubtotal ?? item.pricing_snapshot?.subtotalExVat ?? 0), 0)
  );
  const discount = round2(
    items.reduce((acc, item) => acc + Number(item.pricing_snapshot?.volumeDiscount ?? item.pricing_snapshot?.discountAmount ?? 0), 0)
  );
  const tax = round2(
    items.reduce((acc, item) => acc + Number(item.pricing_snapshot?.taxAmount ?? item.pricing_snapshot?.vatAmount ?? 0), 0)
  );
  const shipping = round2(
    items.reduce((acc, item) => acc + Number(item.pricing_snapshot?.shippingCost ?? 0), 0)
  );
  const grandTotal = round2(
    items.reduce((acc, item) => acc + Number(item.pricing_snapshot?.grandTotal ?? item.pricing_snapshot?.totalIncVat ?? 0), 0)
  );

  return {
    itemCount: items.length,
    currency: items[0]?.pricing_snapshot?.currency || "GBP",
    subtotal,
    discount,
    tax,
    shipping,
    grandTotal,
  };
}

function getOrCreateInMemoryCart(customerId) {
  if (!inMemoryCarts.has(customerId)) {
    inMemoryCarts.set(customerId, {
      id: `cart-${crypto.randomUUID()}`,
      customer_id: customerId,
      items: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
  }
  return inMemoryCarts.get(customerId);
}

/**
 * Retrieve the authenticated customer's active cart and authoritative summary.
 */
export async function getCart(customerId) {
  if (!customerId) throw createHttpError("Authentication required.", 401);

  if (supabaseAdmin) {
    const { data: cart } = await supabaseAdmin
      .from("carts")
      .select("*, cart_items(*)")
      .eq("customer_id", customerId)
      .maybeSingle();

    if (cart) {
      const items = cart.cart_items || [];
      return {
        id: cart.id,
        customer_id: cart.customer_id,
        items,
        summary: summarizeCartItems(items),
      };
    }
  }

  const cart = getOrCreateInMemoryCart(customerId);
  return {
    id: cart.id,
    customer_id: cart.customer_id,
    items: cart.items,
    summary: summarizeCartItems(cart.items),
  };
}

/**
 * Add an item to the customer's cart after R-03 Zod validation and R-04 authoritative pricing.
 */
export async function addCartItem(customerId, payload = {}) {
  if (!customerId) throw createHttpError("Authentication required.", 401);

  const quote = await calculateAuthoritativeQuote(payload);
  const designVersionId = payload.designVersionId || payload.design_version_id || null;

  if (supabaseAdmin && !String(quote.productId).startsWith("prod-")) {
    let { data: cart } = await supabaseAdmin
      .from("carts")
      .select("id")
      .eq("customer_id", customerId)
      .maybeSingle();

    if (!cart) {
      const { data: createdCart, error: cartErr } = await supabaseAdmin
        .from("carts")
        .insert({ customer_id: customerId })
        .select("id")
        .single();
      if (cartErr) throw createHttpError(cartErr.message, 400);
      cart = createdCart;
    }

    const { data: item, error: itemErr } = await supabaseAdmin
      .from("cart_items")
      .insert({
        cart_id: cart.id,
        product_id: quote.productId,
        design_version_id: designVersionId,
        configuration_snapshot: quote.validatedConfig,
        pricing_snapshot: quote,
        quantity: quote.quantity,
      })
      .select("*")
      .single();

    if (itemErr) throw createHttpError(itemErr.message, 400);
    return { item, cart: await getCart(customerId) };
  }

  const cart = getOrCreateInMemoryCart(customerId);
  const item = {
    id: `citem-${crypto.randomUUID()}`,
    cart_id: cart.id,
    product_id: quote.productId,
    design_version_id: designVersionId,
    configuration_snapshot: quote.validatedConfig,
    pricing_snapshot: quote,
    quantity: quote.quantity,
    created_at: new Date().toISOString(),
  };
  cart.items.push(item);
  cart.updated_at = new Date().toISOString();

  return { item, cart: await getCart(customerId) };
}

/**
 * Update a cart item (enforcing customer ownership, re-validating & re-pricing via R-03/R-04).
 */
export async function updateCartItem(customerId, itemId, payload = {}) {
  if (!customerId) throw createHttpError("Authentication required.", 401);

  if (supabaseAdmin && !String(itemId).startsWith("citem-")) {
    const { data: existing } = await supabaseAdmin
      .from("cart_items")
      .select("*, carts!inner(customer_id)")
      .eq("id", itemId)
      .maybeSingle();

    if (!existing) throw createHttpError("Cart item not found.", 404);
    if (existing.carts?.customer_id !== customerId) {
      throw createHttpError("Forbidden: you do not own this cart item.", 403);
    }

    const merged = {
      productId: existing.product_id,
      ...(existing.configuration_snapshot || {}),
      ...payload,
    };
    const quote = await calculateAuthoritativeQuote(merged);

    const { data: updated, error } = await supabaseAdmin
      .from("cart_items")
      .update({
        configuration_snapshot: quote.validatedConfig,
        pricing_snapshot: quote,
        quantity: quote.quantity,
      })
      .eq("id", itemId)
      .select("*")
      .single();

    if (error) throw createHttpError(error.message, 400);
    return { item: updated, cart: await getCart(customerId) };
  }

  const cart = getOrCreateInMemoryCart(customerId);
  const item = cart.items.find((i) => i.id === itemId);
  if (!item) {
    // Check if item belongs to another customer's cart
    for (const [ownerId, otherCart] of inMemoryCarts.entries()) {
      if (ownerId !== customerId && otherCart.items.some((i) => i.id === itemId)) {
        throw createHttpError("Forbidden: you do not own this cart item.", 403);
      }
    }
    throw createHttpError("Cart item not found.", 404);
  }

  const merged = {
    productId: item.product_id,
    ...(item.configuration_snapshot || {}),
    ...payload,
  };
  const quote = await calculateAuthoritativeQuote(merged);

  item.configuration_snapshot = quote.validatedConfig;
  item.pricing_snapshot = quote;
  item.quantity = quote.quantity;
  cart.updated_at = new Date().toISOString();

  return { item, cart: await getCart(customerId) };
}

/**
 * Remove a cart item (enforcing customer ownership).
 */
export async function removeCartItem(customerId, itemId) {
  if (!customerId) throw createHttpError("Authentication required.", 401);

  if (supabaseAdmin && !String(itemId).startsWith("citem-")) {
    const { data: existing } = await supabaseAdmin
      .from("cart_items")
      .select("id, carts!inner(customer_id)")
      .eq("id", itemId)
      .maybeSingle();

    if (!existing) throw createHttpError("Cart item not found.", 404);
    if (existing.carts?.customer_id !== customerId) {
      throw createHttpError("Forbidden: you do not own this cart item.", 403);
    }

    await supabaseAdmin.from("cart_items").delete().eq("id", itemId);
    return getCart(customerId);
  }

  const cart = getOrCreateInMemoryCart(customerId);
  const idx = cart.items.findIndex((i) => i.id === itemId);
  if (idx === -1) {
    for (const [ownerId, otherCart] of inMemoryCarts.entries()) {
      if (ownerId !== customerId && otherCart.items.some((i) => i.id === itemId)) {
        throw createHttpError("Forbidden: you do not own this cart item.", 403);
      }
    }
    throw createHttpError("Cart item not found.", 404);
  }

  cart.items.splice(idx, 1);
  cart.updated_at = new Date().toISOString();
  return getCart(customerId);
}

/**
 * Clear all items in the customer's active cart.
 */
export async function clearCart(customerId) {
  if (!customerId) return;

  if (supabaseAdmin) {
    const { data: cart } = await supabaseAdmin
      .from("carts")
      .select("id")
      .eq("customer_id", customerId)
      .maybeSingle();
    if (cart) {
      await supabaseAdmin.from("cart_items").delete().eq("cart_id", cart.id);
    }
  }

  const memCart = inMemoryCarts.get(customerId);
  if (memCart) {
    memCart.items = [];
    memCart.updated_at = new Date().toISOString();
  }
}

/**
 * List customer's saved shipping addresses.
 */
export async function listAddresses(customerId) {
  if (!customerId) throw createHttpError("Authentication required.", 401);

  if (supabaseAdmin) {
    const { data, error } = await supabaseAdmin
      .from("addresses")
      .select("*")
      .eq("user_id", customerId)
      .order("is_default", { ascending: false })
      .order("created_at", { ascending: false });
    if (!error && Array.isArray(data) && data.length > 0) {
      return data;
    }
  }

  return inMemoryAddresses.get(customerId) || [];
}

/**
 * Create a shipping address for the authenticated customer.
 */
export async function createAddress(customerId, payload = {}) {
  if (!customerId) throw createHttpError("Authentication required.", 401);

  const {
    label = "Primary",
    line1,
    line2 = "",
    city,
    postcode,
    countryCode = "GB",
    country_code,
    isDefault = false,
  } = payload || {};

  if (!line1 || !city || !postcode) {
    throw createHttpError("line1, city, and postcode are required.", 400);
  }

  const resolvedCountry = String(country_code || countryCode || "GB").toUpperCase();

  if (supabaseAdmin) {
    const { data, error } = await supabaseAdmin
      .from("addresses")
      .insert({
        user_id: customerId,
        label: String(label),
        line1: String(line1),
        line2: String(line2 || ""),
        city: String(city),
        postcode: String(postcode),
        country_code: resolvedCountry,
        is_default: Boolean(isDefault),
      })
      .select("*")
      .single();

    if (!error && data) {
      return data;
    }
  }

  const list = inMemoryAddresses.get(customerId) || [];
  if (isDefault) {
    for (const addr of list) addr.is_default = false;
  }
  const addr = {
    id: `addr-${crypto.randomUUID()}`,
    user_id: customerId,
    label: String(label),
    line1: String(line1),
    line2: String(line2 || ""),
    city: String(city),
    postcode: String(postcode),
    country_code: resolvedCountry,
    is_default: Boolean(isDefault) || list.length === 0,
    created_at: new Date().toISOString(),
  };
  list.push(addr);
  inMemoryAddresses.set(customerId, list);
  return addr;
}

/**
 * Fetch a single address owned by `customerId`.
 */
export async function getAddressById(customerId, addressId) {
  if (!customerId || !addressId) return null;
  const addresses = await listAddresses(customerId);
  return addresses.find((a) => a.id === addressId) || null;
}
