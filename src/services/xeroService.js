import { requireSupabaseAdmin } from "../db/supabase.js";
import { assertOrderOwnership } from "../middleware/auth.js";
import { buildXeroInvoicePayload } from "./pricingService.js";

/**
 * Assemble or retrieve a Xero-ready ACCREC invoice payload for an authorized order.
 */
export async function getXeroInvoiceForOrder(orderId, user) {
  const admin = requireSupabaseAdmin();

  const { data: order, error: orderErr } = await admin
    .from("orders")
    .select("*, order_items(*), profiles(name, company, email), invoices(*)")
    .eq("id", orderId)
    .maybeSingle();

  if (orderErr) throw new Error(orderErr.message);
  assertOrderOwnership(order, user);

  const existingInvoice = order.invoices?.[0];
  if (existingInvoice?.xero_invoice_payload) {
    return existingInvoice.xero_invoice_payload;
  }

  const item = order.order_items?.[0];
  if (!item) {
    const err = new Error(`Order ${orderId} has no line items for invoice export.`);
    err.statusCode = 400;
    throw err;
  }

  return buildXeroInvoicePayload({
    orderId: order.id,
    customerName: order.profiles?.name || "Customer",
    company: order.profiles?.company || "",
    divisionId: order.division_id,
    productTitle: order.product_title,
    createdAt: String(order.created_at).slice(0, 10),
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
}

/**
 * Convert a Xero-ready invoice payload into a Xero-importable CSV string.
 */
export function formatXeroInvoiceCsv(payload) {
  const header = [
    "ContactName",
    "InvoiceNumber",
    "Reference",
    "InvoiceDate",
    "Currency",
    "Description",
    "Quantity",
    "UnitAmount",
    "AccountCode",
    "TaxType",
    "TaxAmount",
    "Total",
  ].join(",");

  const rows = (payload.LineItems || []).map((li) =>
    [
      `"${(payload.Contact?.Name || "").replace(/"/g, '""')}"`,
      payload.InvoiceNumber,
      `"${(payload.Reference || "").replace(/"/g, '""')}"`,
      payload.Date,
      payload.CurrencyCode,
      `"${(li.Description || "").replace(/"/g, '""')}"`,
      li.Quantity,
      li.UnitAmount,
      li.AccountCode,
      li.TaxType,
      li.TaxAmount,
      payload.Total,
    ].join(",")
  );

  return [header, ...rows].join("\n");
}
