import { readFileSync } from "node:fs";
import { getDivisionById } from "./catalogService.js";

const pricingRules = JSON.parse(
  readFileSync(new URL("../../../frontend/src/data/pricing-rules.json", import.meta.url), "utf8")
);

function round2(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Authoritative server-side quote calculation per DECISIONS.md:
 * - GBP (£), 20% VAT
 * - Dynamic mm bounds validation
 * - Volume discounts at 100+ (10%), 250+ (18%), 500+ (25%)
 */
export async function calculateAuthoritativeQuote({
  divisionId,
  widthMm,
  heightMm,
  orientation,
  materialId,
  finishId,
  quantity,
}) {
  const division = await getDivisionById(divisionId);
  if (!division) {
    const err = new Error(`Unknown divisionId: ${divisionId}`);
    err.statusCode = 400;
    throw err;
  }

  const dims = division.dimensions || {
    minWidthMm: division.min_width_mm,
    maxWidthMm: division.max_width_mm,
    minHeightMm: division.min_height_mm,
    maxHeightMm: division.max_height_mm,
  };

  const w = Number(widthMm);
  const h = Number(heightMm);
  const qty = Number(quantity);

  if (!Number.isFinite(w) || w < dims.minWidthMm || w > dims.maxWidthMm) {
    const err = new Error(
      `widthMm (${widthMm}) must be between ${dims.minWidthMm} and ${dims.maxWidthMm} mm for ${division.name}.`
    );
    err.statusCode = 400;
    throw err;
  }

  if (!Number.isFinite(h) || h < dims.minHeightMm || h > dims.maxHeightMm) {
    const err = new Error(
      `heightMm (${heightMm}) must be between ${dims.minHeightMm} and ${dims.maxHeightMm} mm for ${division.name}.`
    );
    err.statusCode = 400;
    throw err;
  }

  if (!Number.isInteger(qty) || qty < 1 || qty > 100000) {
    const err = new Error("quantity must be an integer between 1 and 100,000.");
    err.statusCode = 400;
    throw err;
  }

  const material =
    division.materials.find((m) => m.id === materialId) || division.materials[0];
  const finish =
    division.finishes.find((f) => f.id === finishId) || division.finishes[0];
  const chosenOrientation =
    orientation && division.orientations.includes(orientation)
      ? orientation
      : division.orientations[0];

  const divRate = pricingRules.divisionRates[division.id] || {
    setupFee: 10,
    ratePerSqCm: 0.01,
    minUnitPrice: 0.5,
  };

  const areaSqCm = (w * h) / 100;
  const rawUnit = Math.max(
    divRate.minUnitPrice,
    areaSqCm * divRate.ratePerSqCm * material.multiplier + finish.addPerUnit
  );

  const tier = pricingRules.volumeDiscounts.find((t) => qty >= t.minQty) || null;
  const discountRate = tier ? tier.discountRate : 0;

  const baseExVat = rawUnit * qty + divRate.setupFee;
  const discountAmount = round2(baseExVat * discountRate);
  const subtotalExVat = round2(baseExVat - discountAmount);
  const unitExVat = round2(subtotalExVat / qty);
  const vatAmount = round2(subtotalExVat * pricingRules.vatRate);
  const totalIncVat = round2(subtotalExVat + vatAmount);
  const unitIncVat = round2(totalIncVat / qty);

  return {
    divisionId: division.id,
    divisionName: division.name,
    currency: pricingRules.currency,
    currencySymbol: pricingRules.currencySymbol,
    vatRate: pricingRules.vatRate,
    vatLabel: pricingRules.vatLabel,
    widthMm: w,
    heightMm: h,
    orientation: chosenOrientation,
    materialId: material.id,
    materialName: material.name,
    finishId: finish.id,
    finishName: finish.name,
    quantity: qty,
    areaSqCm: round2(areaSqCm),
    setupFee: divRate.setupFee,
    discountTier: tier ? tier.label : "Standard Rate",
    discountRate,
    discountAmount,
    unitExVat,
    unitIncVat,
    subtotalExVat,
    vatAmount,
    totalIncVat,
  };
}

/**
 * Build a Xero-ready ACCREC invoice payload from order & pricing records.
 */
export function buildXeroInvoicePayload({ orderId, customerName, company, divisionId, productTitle, createdAt, quote }) {
  const parts = (customerName || "Customer").split(" ");
  return {
    Type: pricingRules.xeroDefaults.type,
    InvoiceNumber: orderId,
    Reference: `${divisionId.toUpperCase()} · ${quote.quantity}x`,
    Date: createdAt,
    CurrencyCode: pricingRules.currency,
    Status: pricingRules.xeroDefaults.status,
    LineAmountTypes: pricingRules.xeroDefaults.lineAmountTypes,
    Contact: {
      Name: company || customerName,
      ContactPersons: [{ FirstName: parts[0], LastName: parts.slice(1).join(" ") }],
    },
    LineItems: [
      {
        Description: `${productTitle} (${quote.widthMm}x${quote.heightMm}mm, ${quote.materialName}, ${quote.finishName})`,
        Quantity: quote.quantity,
        UnitAmount: quote.unitExVat,
        AccountCode: pricingRules.xeroDefaults.accountCode,
        TaxType: pricingRules.xeroDefaults.taxType,
        TaxAmount: quote.vatAmount,
        LineAmount: quote.subtotalExVat,
      },
    ],
    SubTotal: quote.subtotalExVat,
    TotalTax: quote.vatAmount,
    Total: quote.totalIncVat,
  };
}
