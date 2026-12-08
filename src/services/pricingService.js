import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { supabaseAdmin } from "../db/supabase.js";
import { recordAuditLog } from "./auditService.js";
import { getProductById, getProductBySlug, listProducts } from "./catalogService.js";
import { validateProductConfiguration } from "./productConfigEngine.js";

const pricingRulesSeed = JSON.parse(
  readFileSync(new URL("../../../frontend/src/data/pricing-rules.json", import.meta.url), "utf8")
);

const QUOTE_EXPIRY_DAYS = 14;

// In-memory versioned pricing rules & quote snapshots for local/offline mode
const inMemoryPricingRules = new Map();
const inMemoryQuotes = new Map();
const activeRuleCache = new Map();
const RULE_CACHE_TTL_MS = 60_000;

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function createHttpError(message, statusCode = 400, details = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (details) err.details = details;
  return err;
}

function buildDefaultPricingRuleForProduct(product) {
  const divSlug = product.division_slug || product.divisionId || "labels-stickers";
  const divRate = pricingRulesSeed.divisionRates?.[divSlug] || {
    setupFee: 10.0,
    ratePerSqCm: 0.01,
    minUnitPrice: 0.5,
  };

  return {
    id: `rule-${product.id}-v1`,
    product_id: product.id,
    version: 1,
    currency: pricingRulesSeed.currency || "GBP",
    tax_rate: pricingRulesSeed.vatRate ?? 0.2,
    tax_label: pricingRulesSeed.vatLabel || "20% UK VAT",
    setup_fee: divRate.setupFee,
    base_rate_per_sq_cm: divRate.ratePerSqCm,
    min_unit_price: divRate.minUnitPrice,
    volume_discounts: pricingRulesSeed.volumeDiscounts || [
      { minQty: 500, discountRate: 0.25, label: "25% Volume Tier (500+)" },
      { minQty: 250, discountRate: 0.18, label: "18% Volume Tier (250+)" },
      { minQty: 100, discountRate: 0.1, label: "10% Volume Tier (100+)" },
    ],
    shipping_flat_rate: 0.0,
    free_shipping_threshold: null,
    is_active: true,
    effective_from: new Date().toISOString(),
  };
}

function ensureInMemoryRulesForProduct(product) {
  if (!inMemoryPricingRules.has(product.id)) {
    inMemoryPricingRules.set(product.id, [buildDefaultPricingRuleForProduct(product)]);
  }
  return inMemoryPricingRules.get(product.id);
}

/**
 * Resolve the active versioned pricing rule for a product.
 */
export async function getActivePricingRule(product) {
  const now = Date.now();
  const cached = activeRuleCache.get(product.id);
  if (cached && cached.expiresAt > now) {
    return cached.rule;
  }

  if (supabaseAdmin && !String(product.id).startsWith("prod-")) {
    const { data, error } = await supabaseAdmin
      .from("pricing_rules")
      .select("*")
      .eq("product_id", product.id)
      .eq("is_active", true)
      .order("version", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!error && data) {
      activeRuleCache.set(product.id, { rule: data, expiresAt: now + RULE_CACHE_TTL_MS });
      return data;
    }
  }

  const rules = ensureInMemoryRulesForProduct(product);
  const active = rules.filter((r) => r.is_active).sort((a, b) => b.version - a.version)[0];
  const resolved = active || rules[rules.length - 1];
  activeRuleCache.set(product.id, { rule: resolved, expiresAt: now + RULE_CACHE_TTL_MS });
  return resolved;
}

/**
 * List all pricing rule versions (active + historical) for Admin inspection.
 */
export async function listPricingRules({ productId = null } = {}) {
  if (supabaseAdmin) {
    let query = supabaseAdmin
      .from("pricing_rules")
      .select("*")
      .order("product_id", { ascending: true })
      .order("version", { ascending: false });
    if (productId) {
      query = query.eq("product_id", productId);
    }
    const { data, error } = await query;
    if (!error && Array.isArray(data) && data.length > 0) {
      return data;
    }
  }

  const products = await listProducts({ includeInactive: true });
  for (const p of products) {
    ensureInMemoryRulesForProduct(p);
  }

  const all = [];
  for (const rules of inMemoryPricingRules.values()) {
    all.push(...rules);
  }
  const filtered = productId ? all.filter((r) => r.product_id === productId) : all;
  return filtered.sort((a, b) => b.version - a.version);
}

/**
 * Create a new versioned pricing_rules entry for a product.
 * Deactivates prior active rules without mutating existing quotes or orders.
 */
export async function createPricingRuleVersion(payload, actor = null) {
  const {
    productId,
    productSlug,
    currency = "GBP",
    taxRate = 0.2,
    taxLabel = "20% UK VAT",
    setupFee,
    baseRatePerSqCm,
    minUnitPrice,
    volumeDiscounts,
    shippingFlatRate = 0.0,
    freeShippingThreshold = null,
  } = payload || {};

  let product = null;
  if (productId) product = await getProductById(productId, { includeInactive: true });
  else if (productSlug) product = await getProductBySlug(productSlug, { includeInactive: true });

  if (!product) {
    throw createHttpError("Target product not found.", 404);
  }
  activeRuleCache.delete(product.id);

  const numericTaxRate = Number(taxRate);
  const numericSetup = Number(setupFee);
  const numericRate = Number(baseRatePerSqCm);
  const numericMinUnit = Number(minUnitPrice);

  if (
    !Number.isFinite(numericTaxRate) ||
    numericTaxRate < 0 ||
    numericTaxRate > 1 ||
    !Number.isFinite(numericSetup) ||
    numericSetup < 0 ||
    !Number.isFinite(numericRate) ||
    numericRate <= 0 ||
    !Number.isFinite(numericMinUnit) ||
    numericMinUnit < 0
  ) {
    throw createHttpError(
      "taxRate (0..1), setupFee (>=0), baseRatePerSqCm (>0), and minUnitPrice (>=0) must be valid numbers.",
      400
    );
  }

  const tiers = Array.isArray(volumeDiscounts)
    ? volumeDiscounts
    : pricingRulesSeed.volumeDiscounts;

  if (supabaseAdmin && !String(product.id).startsWith("prod-")) {
    const { data: latest } = await supabaseAdmin
      .from("pricing_rules")
      .select("version")
      .eq("product_id", product.id)
      .order("version", { ascending: false })
      .limit(1)
      .maybeSingle();

    const nextVersion = (latest?.version || 0) + 1;

    await supabaseAdmin
      .from("pricing_rules")
      .update({ is_active: false })
      .eq("product_id", product.id)
      .eq("is_active", true);

    const { data: created, error } = await supabaseAdmin
      .from("pricing_rules")
      .insert({
        product_id: product.id,
        version: nextVersion,
        currency: String(currency || "GBP").toUpperCase(),
        tax_rate: numericTaxRate,
        tax_label: String(taxLabel || "20% UK VAT"),
        setup_fee: round2(numericSetup),
        base_rate_per_sq_cm: numericRate,
        min_unit_price: round2(numericMinUnit),
        volume_discounts: tiers,
        is_active: true,
      })
      .select("*")
      .single();

    if (error) {
      throw createHttpError(error.message, 400);
    }

    await recordAuditLog({
      actorId: actor?.id || null,
      actorRole: actor?.role || null,
      entityType: "pricing_rule",
      entityId: created.id,
      action: "PRICING_RULE_VERSION_CREATED",
      metadata: {
        productId: product.id,
        productSlug: product.slug,
        version: created.version,
      },
    });

    return created;
  }

  const rules = ensureInMemoryRulesForProduct(product);
  const nextVersion = rules.reduce((max, r) => Math.max(max, r.version), 0) + 1;
  for (const r of rules) {
    r.is_active = false;
  }

  const newRule = {
    id: `rule-${product.id}-v${nextVersion}`,
    product_id: product.id,
    version: nextVersion,
    currency: String(currency || "GBP").toUpperCase(),
    tax_rate: numericTaxRate,
    tax_label: String(taxLabel || "20% UK VAT"),
    setup_fee: round2(numericSetup),
    base_rate_per_sq_cm: numericRate,
    min_unit_price: round2(numericMinUnit),
    volume_discounts: tiers,
    shipping_flat_rate: Number(shippingFlatRate) || 0,
    free_shipping_threshold:
      freeShippingThreshold !== null && freeShippingThreshold !== undefined
        ? Number(freeShippingThreshold)
        : null,
    is_active: true,
    effective_from: new Date().toISOString(),
  };
  rules.push(newRule);

  await recordAuditLog({
    actorId: actor?.id || null,
    actorRole: actor?.role || null,
    entityType: "pricing_rule",
    entityId: newRule.id,
    action: "PRICING_RULE_VERSION_CREATED",
    metadata: {
      productId: product.id,
      productSlug: product.slug,
      version: newRule.version,
    },
  });

  return newRule;
}

async function resolveProductAndConfig(input = {}) {
  const { productSlug, productId, divisionId, configuration, ...rest } = input || {};

  let product = null;
  if (productId) {
    product = await getProductById(productId);
  } else if (productSlug) {
    product = await getProductBySlug(productSlug);
  } else if (divisionId) {
    const matches = await listProducts({ divisionSlug: divisionId });
    product = matches[0] || null;
  }

  if (!product) {
    throw createHttpError(
      `Unknown product or division (${productSlug || productId || divisionId || "missing"}).`,
      400
    );
  }

  const rawConfig = configuration && typeof configuration === "object" ? { ...configuration } : { ...rest };

  // Map legacy field aliases if present
  if (rawConfig.materialId && !rawConfig.materialCode) {
    rawConfig.materialCode = rawConfig.materialId;
  }
  if (rawConfig.finishId && !rawConfig.finishCode) {
    rawConfig.finishCode = rawConfig.finishId;
  }

  // Strip any client-supplied price/total tampering fields
  for (const tamperedKey of [
    "unitPrice",
    "unitExVat",
    "unitIncVat",
    "subtotal",
    "subtotalExVat",
    "discount",
    "discountAmount",
    "tax",
    "vatAmount",
    "shipping",
    "shippingCost",
    "grandTotal",
    "totalIncVat",
    "setupFee",
  ]) {
    delete rawConfig[tamperedKey];
  }

  const validation = validateProductConfiguration(product, rawConfig);
  if (!validation.valid) {
    throw createHttpError("Submitted product configuration is invalid.", 400, validation.errors);
  }

  return { product, validatedConfig: validation.validatedConfig };
}

/**
 * Authoritative server-side quote calculation:
 * 1. Validates configuration via R-03 Zod productConfigEngine.
 * 2. Evaluates active versioned `pricing_rules` (currency, tax_rate, setup_fee, area rate, volume tiers, shipping).
 * 3. Returns transparent itemized breakdown.
 */
export async function calculateAuthoritativeQuote(input = {}) {
  const { product, validatedConfig } = await resolveProductAndConfig(input);
  const rule = await getActivePricingRule(product);

  const w = Number(validatedConfig.widthMm);
  const h = Number(validatedConfig.heightMm);
  const qty = Number(validatedConfig.quantity);

  const materials = product.materials || [];
  const material =
    materials.find((m) => (m.code || m.id) === validatedConfig.materialCode) ||
    materials[0] || { code: "standard", name: "Standard", rate_multiplier: 1.0 };

  const options = product.options || [];
  const finish =
    options.find((o) => (o.code || o.id) === validatedConfig.finishCode) ||
    options[0] || { code: "standard", name: "Standard", add_per_unit: 0 };

  const materialMultiplier = Number(material.rate_multiplier ?? material.multiplier ?? 1.0);
  const finishAddPerUnit = Number(finish.add_per_unit ?? finish.addPerUnit ?? 0);

  const areaSqCm = (w * h) / 100;
  const baseRatePerSqCm = Number(rule.base_rate_per_sq_cm);
  const minUnitPrice = Number(rule.min_unit_price);
  const setupFee = round2(Number(rule.setup_fee));

  const unitAreaCost = areaSqCm * baseRatePerSqCm;
  const unitWithMaterial = unitAreaCost * materialMultiplier;
  const rawUnit = Math.max(minUnitPrice, unitWithMaterial + finishAddPerUnit);

  const baseCost = round2(minUnitPrice * qty);
  const dimensionAreaCost = round2(unitAreaCost * qty);
  const materialCost = round2(Math.max(0, unitWithMaterial - unitAreaCost) * qty);
  const finishingCost = round2(finishAddPerUnit * qty);
  const grossSubtotal = round2(rawUnit * qty + setupFee);

  const tiers = Array.isArray(rule.volume_discounts)
    ? [...rule.volume_discounts].sort((a, b) => b.minQty - a.minQty)
    : [];
  const matchedTier = tiers.find((t) => qty >= t.minQty) || null;
  const discountRate = matchedTier ? Number(matchedTier.discountRate) : 0;

  const volumeDiscount = round2(grossSubtotal * discountRate);
  const discountedSubtotal = round2(grossSubtotal - volumeDiscount);

  const flatShipping = Number(rule.shipping_flat_rate || 0);
  const freeThreshold =
    rule.free_shipping_threshold !== null && rule.free_shipping_threshold !== undefined
      ? Number(rule.free_shipping_threshold)
      : null;
  const shippingCost =
    freeThreshold !== null && discountedSubtotal >= freeThreshold ? 0 : round2(flatShipping);

  const taxRate = Number(rule.tax_rate);
  const taxAmount = round2((discountedSubtotal + shippingCost) * taxRate);
  const grandTotal = round2(discountedSubtotal + shippingCost + taxAmount);

  const unitPriceExVat = round2(discountedSubtotal / qty);
  const unitPriceIncVat = round2(grandTotal / qty);

  return {
    productId: product.id,
    productSlug: product.slug,
    divisionId: product.division_slug || input.divisionId,
    divisionName: product.division_name || product.name,
    pricingRuleId: rule.id,
    pricingRuleVersion: rule.version,
    currency: rule.currency || "GBP",
    currencySymbol: (rule.currency || "GBP") === "GBP" ? "£" : "",
    taxRate,
    taxLabel: rule.tax_label || `${Math.round(taxRate * 100)}% VAT`,
    vatRate: taxRate,
    vatLabel: rule.tax_label || `${Math.round(taxRate * 100)}% VAT`,
    widthMm: w,
    heightMm: h,
    orientation: validatedConfig.orientation || "Landscape",
    materialCode: material.code || material.id,
    materialId: material.code || material.id,
    materialName: material.name,
    finishCode: finish.code || finish.id,
    finishId: finish.code || finish.id,
    finishName: finish.name,
    quantity: qty,
    areaSqCm: round2(areaSqCm),
    baseCost,
    dimensionAreaCost,
    materialCost,
    finishingCost,
    setupFee,
    grossSubtotal,
    discountTier: matchedTier ? matchedTier.label : "Standard Rate",
    discountRate,
    volumeDiscount,
    discountAmount: volumeDiscount,
    discountedSubtotal,
    subtotalExVat: discountedSubtotal,
    shippingCost,
    taxAmount,
    vatAmount: taxAmount,
    grandTotal,
    totalIncVat: grandTotal,
    unitPriceExVat,
    unitExVat: unitPriceExVat,
    unitPriceIncVat,
    unitIncVat: unitPriceIncVat,
    validatedConfig,
  };
}

/**
 * Persist an immutable quote snapshot into `quotes`.
 * Historical quotes never recalculate if master `pricing_rules` change later.
 */
export async function createQuoteSnapshot(input = {}, actor = null) {
  const breakdown = await calculateAuthoritativeQuote(input);
  const expiresAt = new Date(Date.now() + QUOTE_EXPIRY_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const customerId = actor?.id && actor.role !== "visitor" ? actor.id : null;

  if (supabaseAdmin && !String(breakdown.productId).startsWith("prod-")) {
    const { data: saved, error } = await supabaseAdmin
      .from("quotes")
      .insert({
        customer_id: customerId,
        product_id: breakdown.productId,
        pricing_rule_id: breakdown.pricingRuleId,
        configuration_snapshot: breakdown.validatedConfig,
        pricing_snapshot: breakdown,
        currency: breakdown.currency,
        subtotal: breakdown.discountedSubtotal,
        discount: breakdown.volumeDiscount,
        tax: breakdown.taxAmount,
        grand_total: breakdown.grandTotal,
        expires_at: expiresAt,
      })
      .select("*")
      .single();

    if (error) {
      throw createHttpError(error.message, 400);
    }

    return {
      quoteId: saved.id,
      customerId: saved.customer_id,
      productId: saved.product_id,
      pricingRuleId: saved.pricing_rule_id,
      pricingRuleVersion: breakdown.pricingRuleVersion,
      currency: saved.currency,
      subtotal: Number(saved.subtotal),
      discount: Number(saved.discount),
      tax: Number(saved.tax),
      grandTotal: Number(saved.grand_total),
      expiresAt: saved.expires_at,
      isExpired: false,
      configurationSnapshot: saved.configuration_snapshot,
      pricingSnapshot: saved.pricing_snapshot,
    };
  }

  const quoteId = `quote-${crypto.randomUUID()}`;
  const snapshotRecord = {
    quoteId,
    customerId,
    productId: breakdown.productId,
    pricingRuleId: breakdown.pricingRuleId,
    pricingRuleVersion: breakdown.pricingRuleVersion,
    currency: breakdown.currency,
    subtotal: breakdown.discountedSubtotal,
    discount: breakdown.volumeDiscount,
    tax: breakdown.taxAmount,
    grandTotal: breakdown.grandTotal,
    expiresAt,
    createdAt: new Date().toISOString(),
    configurationSnapshot: breakdown.validatedConfig,
    pricingSnapshot: breakdown,
  };
  inMemoryQuotes.set(quoteId, snapshotRecord);

  return {
    ...snapshotRecord,
    isExpired: false,
  };
}

/**
 * Retrieve a saved quote snapshot without recalculating historical prices.
 */
export async function getQuoteSnapshotById(quoteId, actor = null) {
  let record = null;

  if (supabaseAdmin && !String(quoteId).startsWith("quote-")) {
    const { data, error } = await supabaseAdmin
      .from("quotes")
      .select("*")
      .eq("id", quoteId)
      .maybeSingle();

    if (!error && data) {
      record = {
        quoteId: data.id,
        customerId: data.customer_id,
        productId: data.product_id,
        pricingRuleId: data.pricing_rule_id,
        pricingRuleVersion: data.pricing_snapshot?.pricingRuleVersion || null,
        currency: data.currency,
        subtotal: Number(data.subtotal),
        discount: Number(data.discount),
        tax: Number(data.tax),
        grandTotal: Number(data.grand_total),
        expiresAt: data.expires_at,
        createdAt: data.created_at,
        configurationSnapshot: data.configuration_snapshot,
        pricingSnapshot: data.pricing_snapshot,
      };
    }
  } else {
    record = inMemoryQuotes.get(quoteId) || null;
  }

  if (!record) {
    throw createHttpError("Quote not found.", 404);
  }

  if (record.customerId) {
    if (!actor || !actor.id || actor.role === "visitor") {
      throw createHttpError("Authentication required to view this saved quote.", 401);
    }
    if (actor.role !== "administrator" && record.customerId !== actor.id) {
      throw createHttpError("Forbidden: you do not have access to this quote.", 403);
    }
  }

  const isExpired = new Date(record.expiresAt).getTime() <= Date.now();
  return { ...record, isExpired };
}

/**
 * Build a Xero-ready ACCREC invoice payload from order & pricing records.
 */
export function buildXeroInvoicePayload({
  orderId,
  customerName,
  company,
  divisionId,
  productTitle,
  createdAt,
  quote,
}) {
  const parts = (customerName || "Customer").split(" ");
  const currency = quote.currency || pricingRulesSeed.currency || "GBP";
  const unitExVat = quote.unitExVat ?? quote.unitPriceExVat ?? 0;
  const vatAmount = quote.vatAmount ?? quote.taxAmount ?? 0;
  const subtotalExVat = quote.subtotalExVat ?? quote.discountedSubtotal ?? 0;
  const totalIncVat = quote.totalIncVat ?? quote.grandTotal ?? 0;

  return {
    Type: pricingRulesSeed.xeroDefaults.type,
    InvoiceNumber: orderId,
    Reference: `${String(divisionId || "ORDER").toUpperCase()} · ${quote.quantity}x`,
    Date: createdAt,
    CurrencyCode: currency,
    Status: pricingRulesSeed.xeroDefaults.status,
    LineAmountTypes: pricingRulesSeed.xeroDefaults.lineAmountTypes,
    Contact: {
      Name: company || customerName,
      ContactPersons: [{ FirstName: parts[0], LastName: parts.slice(1).join(" ") }],
    },
    LineItems: [
      {
        Description: `${productTitle} (${quote.widthMm}x${quote.heightMm}mm, ${quote.materialName}, ${quote.finishName})`,
        Quantity: quote.quantity,
        UnitAmount: unitExVat,
        AccountCode: pricingRulesSeed.xeroDefaults.accountCode,
        TaxType: pricingRulesSeed.xeroDefaults.taxType,
        TaxAmount: vatAmount,
        LineAmount: subtotalExVat,
      },
    ],
    SubTotal: subtotalExVat,
    TotalTax: vatAmount,
    Total: totalIncVat,
  };
}
