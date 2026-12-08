import crypto from "node:crypto";
import PDFDocument from "pdfkit";
import { supabaseAdmin } from "../db/supabase.js";
import { assertOrderOwnership } from "../middleware/auth.js";
import { recordAuditLog } from "./auditService.js";
import { getOrderById } from "./orderService.js";
import { PAYMENT_STATUS } from "./orderStateMachine.js";
import { enqueueOutboxJob } from "./outboxService.js";
import { buildXeroInvoicePayload } from "./pricingService.js";
import {
  BUCKETS,
  buildProductionOutputPath,
  computeSha256,
  createSignedDownloadUrl,
  uploadBufferToBucket,
} from "./storageService.js";

const inMemoryInvoicesByOrder = new Map(); // orderId -> invoice
const inMemoryInvoicesById = new Map(); // invoiceId -> invoice
let invoiceSequence = 1;

function createHttpError(message, statusCode = 400, code = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function nextInvoiceNumber() {
  const year = new Date().getFullYear();
  const seq = String(invoiceSequence++).padStart(4, "0");
  return `INV-${year}-${seq}`;
}

/**
 * Render a clean VAT-compliant PDF invoice Buffer (GBP £, 20% UK VAT).
 */
export function renderInvoicePdfBuffer(invoice) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 48 });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.font("Helvetica-Bold").fontSize(20).text("DIGITAL HEROES — TAX INVOICE");
    doc.moveDown(0.5);
    doc.font("Helvetica").fontSize(10);
    doc.text(`Invoice Number: ${invoice.invoice_number}`);
    doc.text(`Order Number: ${invoice.order_number || invoice.order_id}`);
    doc.text(`Issued At: ${String(invoice.issued_at).slice(0, 10)}`);
    doc.text(`Currency: ${invoice.currency}`);
    doc.moveDown(1);

    doc.font("Helvetica-Bold").fontSize(11).text("Line Items:");
    doc.font("Helvetica").fontSize(10);
    for (const item of invoice.line_items_snapshot || []) {
      doc.text(
        `- ${item.description} | Qty ${item.quantity} | Unit Ex-VAT £${Number(item.unit_ex_vat).toFixed(2)} | Line £${Number(item.subtotal_ex_vat).toFixed(2)}`
      );
    }

    doc.moveDown(1);
    doc.text(`Subtotal (Ex-VAT): £${Number(invoice.subtotal).toFixed(2)}`);
    doc.text(`Discount: -£${Number(invoice.discount || 0).toFixed(2)}`);
    doc.text(`Shipping: £${Number(invoice.shipping || 0).toFixed(2)}`);
    doc.text(`VAT (${Math.round((invoice.tax_rate || 0.2) * 100)}%): £${Number(invoice.tax).toFixed(2)}`);
    doc.font("Helvetica-Bold").fontSize(12).text(`Grand Total: £${Number(invoice.grand_total).toFixed(2)}`);

    doc.end();
  });
}

/**
 * Issue an immutable invoice snapshot for a PAID order.
 * Idempotent: returns existing invoice if already issued for `orderId`.
 */
export async function issueImmutableInvoiceForOrder(
  orderId,
  actor = { id: "system-invoice", role: "administrator" },
  { skipStorageUpload = false } = {}
) {
  const order = await getOrderById(orderId, actor);

  if (order.payment_status !== PAYMENT_STATUS.PAID) {
    throw createHttpError(
      `Cannot issue invoice while payment_status is '${order.payment_status}' (must be PAID).`,
      409,
      "PAYMENT_REQUIRED"
    );
  }

  if (inMemoryInvoicesByOrder.has(order.id)) {
    return structuredClone(inMemoryInvoicesByOrder.get(order.id));
  }

  if (supabaseAdmin && !String(order.id).startsWith("ord-")) {
    const { data: existing } = await supabaseAdmin
      .from("invoices")
      .select("*")
      .eq("order_id", order.id)
      .maybeSingle();
    if (existing) return existing;
  }

  const invoiceNumber = nextInvoiceNumber();
  const issuedAt = new Date().toISOString();
  const items = order.items || [];

  const lineItemsSnapshot = items.map((item) => {
    const p = item.pricing_snapshot || {};
    const cfg = item.configuration_snapshot || {};
    return {
      order_item_id: item.id,
      product_id: item.product_id,
      description: `${p.divisionName || p.productSlug || "Print Item"} (${cfg.widthMm || p.widthMm}x${cfg.heightMm || p.heightMm}mm, ${p.materialName || "Standard"})`,
      quantity: item.quantity,
      unit_ex_vat: Number(p.unitPriceExVat ?? p.unitExVat ?? 0),
      subtotal_ex_vat: Number(p.discountedSubtotal ?? p.subtotalExVat ?? 0),
      vat_amount: Number(p.taxAmount ?? p.vatAmount ?? 0),
      total_inc_vat: Number(p.grandTotal ?? p.totalIncVat ?? 0),
    };
  });

  const firstPricing = items[0]?.pricing_snapshot || {};
  const xeroPayload = buildXeroInvoicePayload({
    orderId: invoiceNumber,
    customerName: order.shipping_address_snapshot?.label || "Customer",
    company: "",
    divisionId: firstPricing.divisionId || "ORDER",
    productTitle: firstPricing.divisionName || "Custom Print Order",
    createdAt: issuedAt.slice(0, 10),
    quote: {
      currency: order.currency || "GBP",
      quantity: items[0]?.quantity || 1,
      widthMm: firstPricing.widthMm || 90,
      heightMm: firstPricing.heightMm || 55,
      materialName: firstPricing.materialName || "Standard",
      finishName: firstPricing.finishName || "Standard",
      unitExVat: lineItemsSnapshot[0]?.unit_ex_vat || 0,
      subtotalExVat: Number(order.subtotal),
      vatAmount: Number(order.tax),
      totalIncVat: Number(order.grand_total),
    },
  });

  const invoiceId = `inv-${crypto.randomUUID()}`;
  const pdfStoragePath = buildProductionOutputPath({
    orderId: "invoices",
    fileName: `${invoiceNumber}.pdf`,
  });

  const invoice = {
    id: invoiceId,
    invoice_number: invoiceNumber,
    order_id: order.id,
    order_number: order.order_number,
    customer_id: order.customer_id,
    currency: order.currency || "GBP",
    tax_rate: Number(firstPricing.taxRate ?? 0.2),
    subtotal: Number(order.subtotal),
    discount: Number(order.discount || 0),
    tax: Number(order.tax),
    shipping: Number(order.shipping || 0),
    grand_total: Number(order.grand_total),
    billing_snapshot: structuredClone(order.shipping_address_snapshot || {}),
    line_items_snapshot: lineItemsSnapshot,
    xero_invoice_payload: xeroPayload,
    pdf_storage_path: pdfStoragePath,
    content_hash: null,
    issued_at: issuedAt,
    created_at: issuedAt,
  };

  // Generate PDF + SHA-256 hash
  const pdfBuf = await renderInvoicePdfBuffer(invoice);
  invoice.content_hash = computeSha256(pdfBuf);

  if (supabaseAdmin && !skipStorageUpload) {
    await uploadBufferToBucket({
      bucket: BUCKETS.PRODUCTION,
      path: pdfStoragePath,
      buffer: pdfBuf,
      contentType: "application/pdf",
    });
  }

  inMemoryInvoicesByOrder.set(order.id, invoice);
  inMemoryInvoicesById.set(invoiceId, invoice);

  await enqueueOutboxJob({
    jobType: "GENERATE_INVOICE_PDF",
    idempotencyKey: `invoice-pdf:${invoiceId}`,
    aggregateType: "invoice",
    aggregateId: invoiceId,
    payload: { invoiceId, skipStorageUpload },
  });

  await recordAuditLog({
    actorId: actor?.id || null,
    actorRole: actor?.role || "administrator",
    entityType: "invoice",
    entityId: invoiceId,
    action: "INVOICE_ISSUED",
    metadata: { invoiceNumber, orderId: order.id, grandTotal: invoice.grand_total },
  });

  return structuredClone(invoice);
}

/**
 * Worker handler for `GENERATE_INVOICE_PDF`.
 */
export async function processInvoicePdfJob(invoiceId, { skipStorageUpload = false } = {}) {
  const invoice = inMemoryInvoicesById.get(invoiceId);
  if (!invoice) {
    throw createHttpError(`Invoice '${invoiceId}' not found.`, 404);
  }
  const pdfBuf = await renderInvoicePdfBuffer(invoice);
  if (supabaseAdmin && !skipStorageUpload) {
    await uploadBufferToBucket({
      bucket: BUCKETS.PRODUCTION,
      path: invoice.pdf_storage_path,
      buffer: pdfBuf,
      contentType: "application/pdf",
    });
  }
  return {
    invoiceId: invoice.id,
    invoiceNumber: invoice.invoice_number,
    pdfStoragePath: invoice.pdf_storage_path,
    contentHash: invoice.content_hash,
  };
}

/**
 * Block any mutation attempt on an issued immutable invoice.
 */
export function assertInvoiceImmutable(invoiceId) {
  if (inMemoryInvoicesById.has(invoiceId)) {
    throw createHttpError(
      `Invoice '${invoiceId}' is immutable once issued and cannot be modified.`,
      409,
      "INVOICE_IMMUTABLE"
    );
  }
}

export async function listInvoicesForUser(user) {
  if (!user || !user.id || user.role === "visitor") {
    throw createHttpError("Authentication required.", 401);
  }
  const all = Array.from(inMemoryInvoicesById.values());
  if (user.role === "administrator") {
    return all.map((i) => structuredClone(i));
  }
  return all
    .filter((i) => i.customer_id === user.id)
    .map((i) => structuredClone(i));
}

export async function getInvoiceForOrder(orderId, user) {
  const order = await getOrderById(orderId, user);
  assertOrderOwnership(order, user);

  const invoice = inMemoryInvoicesByOrder.get(order.id);
  if (!invoice) {
    throw createHttpError("Invoice has not been issued for this order yet.", 404);
  }

  let signedPdfUrl = null;
  if (supabaseAdmin && invoice.pdf_storage_path) {
    try {
      signedPdfUrl = await createSignedDownloadUrl({
        bucket: BUCKETS.PRODUCTION,
        path: invoice.pdf_storage_path,
        expiresInSeconds: 300,
        actor: user.role === "administrator" ? user : null,
        reason: "invoice_pdf_download",
      });
    } catch {
      signedPdfUrl = null;
    }
  }

  return { ...structuredClone(invoice), signedPdfUrl };
}

export async function getImmutableXeroExportForOrder(orderId, user) {
  const invoice = await getInvoiceForOrder(orderId, user);
  return invoice.xero_invoice_payload;
}
