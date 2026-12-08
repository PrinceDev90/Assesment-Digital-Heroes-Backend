import crypto from "node:crypto";
import { PassThrough } from "node:stream";
import zlib from "node:zlib";
import { ZipArchive } from "archiver";
import PDFDocument from "pdfkit";
import { supabaseAdmin } from "../db/supabase.js";
import { recordAuditLog } from "./auditService.js";
import { getDivisionById } from "./catalogService.js";
import { getOrderById } from "./orderService.js";
import { enqueueOutboxJob } from "./outboxService.js";
import { assertOrderApprovalGate } from "./proofService.js";
import {
  BUCKETS,
  buildCustomerUploadPath,
  buildProductionOutputPath,
  computeSha256,
  createSignedDownloadUrl,
  uploadBufferToBucket,
} from "./storageService.js";

const MM_TO_PT = 72 / 25.4;
const MAX_CSV_ROWS = 10000;

// In-memory stores for local/offline mode & smoke tests
const inMemoryCsvImports = new Map();
const inMemoryProductionJobs = new Map();
const inMemoryGeneratedFiles = new Map();

function createHttpError(message, statusCode = 400, code = null, details = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  if (details) err.details = details;
  return err;
}

/**
 * Format production output folder strictly as OrderID_ProductType_YYYYMMDD_Output.
 */
export function formatOutputFolder(orderId, productType, dateInput = null) {
  const cleanOrder = String(orderId || "ORDER").replace(/[^a-zA-Z0-9_-]/g, "");
  const cleanType = String(productType || "PrintJob").replace(/[^a-zA-Z0-9]/g, "") || "PrintJob";
  const d = dateInput ? new Date(dateInput) : new Date();
  const yyyymmdd = d.toISOString().slice(0, 10).replace(/-/g, "");
  return `${cleanOrder}_${cleanType}_${yyyymmdd}_Output`;
}

/**
 * Parse a single CSV line handling quoted values and escaped double-quotes ("").
 */
function parseCsvLine(line) {
  const result = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

export function parseCsvRecords(csvText) {
  const lines = String(csvText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    throw createHttpError("CSV must include a header row and at least 1 data row.", 400);
  }
  if (lines.length - 1 > MAX_CSV_ROWS) {
    throw createHttpError(`CSV exceeds maximum limit of ${MAX_CSV_ROWS} rows.`, 400);
  }

  const headers = parseCsvLine(lines[0]).map((h) => h.replace(/^\uFEFF/, ""));
  const rows = lines.slice(1).map((line, idx) => {
    const vals = parseCsvLine(line);
    const rawData = {};
    headers.forEach((h, i) => {
      rawData[h] = vals[i] ?? "";
    });
    return { rowNumber: idx + 1, rawData };
  });

  return { headers, rows };
}

export function simulatePlaceholderFit(
  text,
  boxWidthMm,
  rules = {},
  requestedFontSizePt,
  shrinkToFit = true
) {
  const clean = (text ?? "").trim();
  const minFont = rules?.minFontSizePt ?? 8;
  const maxFont = rules?.maxFontSizePt ?? 72;
  const baseFont = Math.max(
    minFont,
    Math.min(maxFont, requestedFontSizePt || rules?.defaultFontSizePt || 20)
  );
  const minTrack = rules?.trackingRangeEm?.[0] ?? -0.05;

  if (!clean) {
    return {
      fittedFontSizePt: baseFont,
      trackingEm: 0,
      status: "INVALID",
      legacyStatus: "Warning",
      note: "Missing required text value",
    };
  }

  const estWidthMm = clean.length * baseFont * 0.21;
  if (estWidthMm <= boxWidthMm) {
    return {
      fittedFontSizePt: baseFont,
      trackingEm: 0,
      status: "OK",
      legacyStatus: "OK",
      note: "Fits within safe printable zone",
    };
  }

  if (!shrinkToFit) {
    return {
      fittedFontSizePt: baseFont,
      trackingEm: 0,
      status: "WARNING",
      legacyStatus: "Warning",
      note: "Text overflows safe zone (shrink-to-fit disabled)",
    };
  }

  const scaled = Math.floor(baseFont * (boxWidthMm / estWidthMm) * 10) / 10;
  if (scaled >= minFont) {
    const tracking = Math.max(minTrack, -0.02);
    return {
      fittedFontSizePt: Math.max(minFont, scaled),
      trackingEm: tracking,
      status: "SHRUNK_TO_FIT",
      legacyStatus: "Shrunk to fit",
      note: `Shrunk to ${Math.max(minFont, scaled)}pt (${tracking}em tracking)`,
    };
  }

  return {
    fittedFontSizePt: minFont,
    trackingEm: minTrack,
    status: "WARNING",
    legacyStatus: "Warning",
    note: `Hit min font (${minFont}pt) — check overflow`,
  };
}

/**
 * Synchronous lightweight CSV preview for instant designer preflight feedback.
 */
export function previewCsvRows({
  csvText,
  division = {},
  widthMm = 210,
  heightMm = 148,
  requestedFontSizePt,
  templatePlaceholders = null,
  orderId = "DH-PREVIEW",
  maxPreviewRows = 25,
}) {
  const { headers, rows: parsedRows } = parseCsvRecords(csvText);
  const hasBibOrName = headers.some((h) =>
    ["bib_number", "number", "rider_name", "name"].includes(h.toLowerCase())
  );
  if (!hasBibOrName) {
    throw createHttpError(
      "CSV header must include at least 'bib_number' (or 'number') or 'rider_name' (or 'name').",
      400
    );
  }

  const bleedMm = division.printSpecs?.bleedMm ?? division.bleed_mm ?? 3;
  const safeMm = division.printSpecs?.safeMarginMm ?? division.safe_margin_mm ?? 5;
  const rules = templatePlaceholders || division.placeholderRules || division.placeholder_rules || {};
  const shrinkToFit = rules.shrinkToFit !== false;
  const boxWidthMm = Math.max(20, Number(widthMm) - safeMm * 2);
  const outputFolder = formatOutputFolder(orderId, division.name || "PrintJob");

  const evaluated = parsedRows.slice(0, maxPreviewRows).map(({ rowNumber, rawData }) => {
    const bib = rawData.bib_number ?? rawData.number ?? String(rowNumber).padStart(3, "0");
    const name = rawData.rider_name ?? rawData.name ?? "";
    const fit = simulatePlaceholderFit(name, boxWidthMm, rules, requestedFontSizePt, shrinkToFit);

    return {
      _rowNumber: rowNumber,
      ...rawData,
      bib,
      name,
      fit: { ...fit, status: fit.legacyStatus, enumStatus: fit.status },
      outputFile: `${orderId}_row-${String(rowNumber).padStart(3, "0")}_bib-${bib || "NA"}.pdf`,
    };
  });

  return {
    headers,
    rows: evaluated,
    totalParsedRows: parsedRows.length,
    outputFolder,
    printSpecs: {
      widthMm,
      heightMm,
      bleedMm,
      safeMarginMm: safeMm,
      dpi: division.printSpecs?.dpi ?? division.dpi ?? 300,
    },
    summary: {
      total: evaluated.length,
      ok: evaluated.filter((r) => r.fit.enumStatus === "OK").length,
      shrunk: evaluated.filter((r) => r.fit.enumStatus === "SHRUNK_TO_FIT").length,
      warning: evaluated.filter((r) => ["WARNING", "INVALID"].includes(r.fit.enumStatus)).length,
    },
  };
}

export function parseAndValidateCsv(opts) {
  return previewCsvRows({ ...opts, maxPreviewRows: MAX_CSV_ROWS });
}

/**
 * Ingest a CSV upload, store raw CSV in private `customer-uploads`, create `csv_imports` + `csv_rows`,
 * and enqueue an async `CSV_MERGE_BATCH` job in `outbox_events`.
 */
export async function ingestAndEnqueueCsvImport({
  csvBufferOrText,
  fileName = "batch.csv",
  customerId,
  orderId = null,
  orderItemId = null,
  designId = null,
  templatePlaceholders = {},
  widthMm = 210,
  heightMm = 148,
  actor = null,
  skipStorageUpload = false,
}) {
  if (!customerId) throw createHttpError("Authentication required.", 401);

  const csvText = Buffer.isBuffer(csvBufferOrText)
    ? csvBufferOrText.toString("utf8")
    : String(csvBufferOrText || "");

  const { headers, rows } = parseCsvRecords(csvText);
  const storagePath = buildCustomerUploadPath({
    customerId,
    designOrOrderId: orderId || designId || "csv",
    fileName: `${Date.now()}_${fileName}`,
  });

  if (supabaseAdmin && !skipStorageUpload) {
    await uploadBufferToBucket({
      bucket: BUCKETS.UPLOADS,
      path: storagePath,
      buffer: Buffer.isBuffer(csvBufferOrText) ? csvBufferOrText : Buffer.from(csvText, "utf8"),
      contentType: "text/csv",
    });
  }

  const importId = `csvimp-${crypto.randomUUID()}`;
  const csvImport = {
    id: importId,
    customer_id: customerId,
    order_id: orderId,
    order_item_id: orderItemId,
    design_id: designId,
    storage_path: storagePath,
    headers,
    template_placeholders: templatePlaceholders || {},
    width_mm: Number(widthMm) || 210,
    height_mm: Number(heightMm) || 148,
    total_rows: rows.length,
    valid_rows: 0,
    warning_rows: 0,
    invalid_rows: 0,
    status: "UPLOADED",
    rows: rows.map((r) => ({
      id: `csvrow-${crypto.randomUUID()}`,
      csv_import_id: importId,
      row_number: r.rowNumber,
      raw_data: r.rawData,
      fitted_data: null,
      status: "OK",
      issues: [],
    })),
    created_at: new Date().toISOString(),
  };

  inMemoryCsvImports.set(importId, csvImport);

  const { job: outboxJob } = await enqueueOutboxJob({
    jobType: "CSV_MERGE_BATCH",
    idempotencyKey: `csv-import:${importId}`,
    aggregateType: "csv_import",
    aggregateId: importId,
    payload: { csvImportId: importId },
  });

  await recordAuditLog({
    actorId: actor?.id || customerId,
    actorRole: actor?.role || "customer",
    entityType: "csv_import",
    entityId: importId,
    action: "CSV_IMPORT_QUEUED",
    metadata: { totalRows: rows.length, outboxJobId: outboxJob.id },
  });

  const { rows: _rows, ...summary } = csvImport;
  return { csvImport: summary, outboxJob };
}

/**
 * Worker handler for `CSV_MERGE_BATCH`: evaluates every row against placeholder rules.
 */
export async function processCsvMergeBatch(csvImportId) {
  const imp = inMemoryCsvImports.get(csvImportId);
  if (!imp) {
    throw createHttpError(`CSV import '${csvImportId}' not found.`, 404);
  }

  const rules = imp.template_placeholders || {};
  const safeMm = rules.safeMarginMm ?? 5;
  const boxWidthMm = Math.max(20, Number(imp.width_mm || 210) - safeMm * 2);
  const shrinkToFit = rules.shrinkToFit !== false;

  let validRows = 0;
  let warningRows = 0;
  let invalidRows = 0;

  for (const row of imp.rows) {
    const raw = row.raw_data || {};
    const nameVal = raw.rider_name ?? raw.name ?? "";
    const bibVal = raw.bib_number ?? raw.number ?? "";
    const issues = [];

    if (!String(bibVal).trim()) {
      issues.push({ code: "MISSING_BIB_NUMBER", message: "Missing bib_number/number value." });
    }

    const fit = simulatePlaceholderFit(nameVal, boxWidthMm, rules, rules.defaultFontSizePt, shrinkToFit);
    if (fit.status === "INVALID") {
      issues.push({ code: "MISSING_TEXT", message: fit.note });
    } else if (fit.status === "WARNING") {
      issues.push({ code: "TEXT_OVERFLOW_WARNING", message: fit.note });
    }

    if (issues.some((i) => i.code === "MISSING_BIB_NUMBER" || i.code === "MISSING_TEXT")) {
      row.status = "INVALID";
      invalidRows += 1;
    } else if (fit.status === "WARNING") {
      row.status = "WARNING";
      warningRows += 1;
    } else if (fit.status === "SHRUNK_TO_FIT") {
      row.status = "SHRUNK_TO_FIT";
      validRows += 1;
    } else {
      row.status = "OK";
      validRows += 1;
    }

    row.fitted_data = {
      bib: String(bibVal || row.row_number),
      name: String(nameVal || ""),
      fittedFontSizePt: fit.fittedFontSizePt,
      trackingEm: fit.trackingEm,
    };
    row.issues = issues;
  }

  imp.valid_rows = validRows;
  imp.warning_rows = warningRows;
  imp.invalid_rows = invalidRows;
  imp.status = "COMPLETED";

  return {
    csvImportId,
    totalRows: imp.total_rows,
    validRows,
    warningRows,
    invalidRows,
    status: imp.status,
  };
}

export async function getCsvImportStatus(csvImportId, requester) {
  const imp = inMemoryCsvImports.get(csvImportId);
  if (!imp) throw createHttpError("CSV import not found.", 404);
  if (requester.role !== "administrator" && imp.customer_id !== requester.id) {
    throw createHttpError("Forbidden: you do not own this CSV import.", 403);
  }
  return structuredClone(imp);
}

/**
 * Render a real print-ready PDF Buffer with mm dimensions, 3mm bleed, and 5mm safe margin guides.
 */
export function renderPrintPdfBuffer({
  widthMm,
  heightMm,
  bleedMm = 3,
  safeMarginMm = 5,
  headline,
  subtext,
  bib,
  fittedFontSizePt = 18,
}) {
  return new Promise((resolve, reject) => {
    const totalW = (widthMm + bleedMm * 2) * MM_TO_PT;
    const totalH = (heightMm + bleedMm * 2) * MM_TO_PT;
    const bleedPt = bleedMm * MM_TO_PT;
    const safePt = safeMarginMm * MM_TO_PT;

    const doc = new PDFDocument({
      size: [totalW, totalH],
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
    });

    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    // Trim box
    doc
      .save()
      .lineWidth(0.5)
      .strokeColor("#17191C")
      .rect(bleedPt, bleedPt, widthMm * MM_TO_PT, heightMm * MM_TO_PT)
      .stroke()
      .restore();

    // Safe margin guide
    doc
      .save()
      .lineWidth(0.5)
      .dash(3, { space: 2 })
      .strokeColor("#1E3A34")
      .rect(
        bleedPt + safePt,
        bleedPt + safePt,
        Math.max(10, (widthMm - safeMarginMm * 2) * MM_TO_PT),
        Math.max(10, (heightMm - safeMarginMm * 2) * MM_TO_PT)
      )
      .stroke()
      .restore();

    const centerY = totalH / 2;
    if (bib) {
      doc
        .font("Helvetica-Bold")
        .fontSize(Math.min(48, Math.max(18, heightMm * 0.25)))
        .fillColor("#17191C")
        .text(String(bib), bleedPt + safePt, centerY - 28, {
          width: Math.max(20, (widthMm - safeMarginMm * 2) * MM_TO_PT),
          align: "center",
        });
    }

    if (headline) {
      doc
        .font("Helvetica-Bold")
        .fontSize(14)
        .fillColor("#17191C")
        .text(String(headline), bleedPt + safePt, centerY - 4, {
          width: Math.max(20, (widthMm - safeMarginMm * 2) * MM_TO_PT),
          align: "center",
        });
    }

    doc
      .font("Helvetica")
      .fontSize(fittedFontSizePt)
      .fillColor("#D14D24")
      .text(String(subtext || ""), bleedPt + safePt, centerY + 18, {
        width: Math.max(20, (widthMm - safeMarginMm * 2) * MM_TO_PT),
        align: "center",
      });

    doc.end();
  });
}

/**
 * Pure-JS valid RGBA PNG generator for deterministic production preview artifacts.
 */
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

export function renderPreviewPngBuffer({ widthPx = 120, heightPx = 80 } = {}) {
  const w = Math.max(16, Math.min(600, Math.round(widthPx)));
  const h = Math.max(16, Math.min(600, Math.round(heightPx)));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA

  const rowStride = 1 + w * 4;
  const raw = Buffer.alloc(rowStride * h);
  for (let y = 0; y < h; y += 1) {
    const rowStart = y * rowStride;
    raw[rowStart] = 0;
    for (let x = 0; x < w; x += 1) {
      const px = rowStart + 1 + x * 4;
      const isBorder = x < 3 || y < 3 || x >= w - 3 || y >= h - 3;
      raw[px] = isBorder ? 209 : 244;
      raw[px + 1] = isBorder ? 77 : 244;
      raw[px + 2] = isBorder ? 36 : 246;
      raw[px + 3] = 255;
    }
  }

  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Bundle multiple { name, buffer } entries into a ZIP Buffer using archiver.
 */
export function buildCsvZipBuffer(entries) {
  return new Promise((resolve, reject) => {
    const archive = new ZipArchive({ zlib: { level: 9 } });
    const stream = new PassThrough();
    const chunks = [];

    stream.on("data", (c) => chunks.push(c));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    archive.on("error", reject);

    archive.pipe(stream);
    for (const entry of entries) {
      archive.append(entry.buffer, { name: entry.name });
    }
    archive.finalize();
  });
}

/**
 * Approval-Gated: Queue async production output generation via `outbox_events`.
 * Throws 403 APPROVAL_GATE_LOCKED if unpaid or any mandatory item is unapproved.
 */
export async function queueProductionOutputGeneration({
  orderId,
  csvImportId = null,
  actor,
  skipStorageUpload = false,
}) {
  const { order } = await assertOrderApprovalGate(orderId, actor);

  const items = order.items || [];
  const firstPricing = items[0]?.pricing_snapshot || {};
  const outputFolder = formatOutputFolder(
    order.order_number || order.id,
    firstPricing.divisionId || firstPricing.productSlug || "PrintJob"
  );

  const jobId = `pjob-${crypto.randomUUID()}`;
  const productionJob = {
    id: jobId,
    order_id: order.id,
    order_item_id: items[0]?.id || null,
    approved_design_version_id: items[0]?.approved_design_version_id || null,
    status: "QUEUED",
    priority: 1,
    assigned_operator_id: actor?.id || null,
    output_folder_name: outputFolder,
    files_unlocked: true,
    created_at: new Date().toISOString(),
  };
  inMemoryProductionJobs.set(jobId, productionJob);

  const { job: outboxJob } = await enqueueOutboxJob({
    jobType: "GENERATE_PRINT_PDF_PNG",
    idempotencyKey: `print-gen:${order.id}:${jobId}`,
    aggregateType: "production_job",
    aggregateId: jobId,
    payload: {
      orderId: order.id,
      productionJobId: jobId,
      csvImportId,
      skipStorageUpload,
    },
  });

  return { productionJob, outboxJob };
}

/**
 * Worker Handler for `GENERATE_PRINT_PDF_PNG`:
 * Re-checks Approval Gate, renders Master PDF, Preview PNG, and Batch ZIP,
 * uploads to private `production-outputs`, and records SHA-256 metadata in `generated_files`.
 */
export async function processProductionPrintGeneration({
  orderId,
  productionJobId = null,
  csvImportId = null,
  skipStorageUpload = false,
}) {
  const { order } = await assertOrderApprovalGate(orderId);
  const pJob = productionJobId ? inMemoryProductionJobs.get(productionJobId) : null;
  if (pJob) pJob.status = "GENERATING";

  const item = order.items?.[0] || {};
  const cfg = item.configuration_snapshot || {};
  const pricing = item.pricing_snapshot || {};
  const widthMm = Number(cfg.widthMm || 210);
  const heightMm = Number(cfg.heightMm || 148);
  const bleedMm = 3;
  const safeMarginMm = 5;
  const outputFolder =
    pJob?.output_folder_name ||
    formatOutputFolder(order.order_number || order.id, pricing.divisionId || "PrintJob");

  const artifacts = [];
  const zipEntries = [];

  // 1. MASTER_PDF
  const masterPdf = await renderPrintPdfBuffer({
    widthMm,
    heightMm,
    bleedMm,
    safeMarginMm,
    headline: order.order_number || order.id,
    subtext: `${widthMm}x${heightMm}mm · Qty ${item.quantity || 1}`,
    fittedFontSizePt: 16,
  });
  const masterName = `${order.order_number || order.id}_MASTER_PRINT.pdf`;
  const masterPath = buildProductionOutputPath({
    orderId: outputFolder,
    fileName: masterName,
  });
  zipEntries.push({ name: `${outputFolder}/${masterName}`, buffer: masterPdf });

  if (supabaseAdmin && !skipStorageUpload) {
    await uploadBufferToBucket({
      bucket: BUCKETS.PRODUCTION,
      path: masterPath,
      buffer: masterPdf,
      contentType: "application/pdf",
    });
  }

  artifacts.push({
    id: `gfile-${crypto.randomUUID()}`,
    production_job_id: productionJobId,
    order_id: order.id,
    order_item_id: item.id || null,
    file_role: "MASTER_PDF",
    file_name: masterName,
    storage_bucket: BUCKETS.PRODUCTION,
    storage_path: masterPath,
    content_hash: computeSha256(masterPdf),
    file_size_bytes: masterPdf.length,
    created_at: new Date().toISOString(),
  });

  // 2. PROOF_PNG
  const previewPng = renderPreviewPngBuffer({ widthPx: widthMm, heightPx: heightMm });
  const pngName = `${order.order_number || order.id}_PREVIEW.png`;
  const pngPath = buildProductionOutputPath({
    orderId: outputFolder,
    fileName: pngName,
  });

  if (supabaseAdmin && !skipStorageUpload) {
    await uploadBufferToBucket({
      bucket: BUCKETS.PRODUCTION,
      path: pngPath,
      buffer: previewPng,
      contentType: "image/png",
    });
  }

  artifacts.push({
    id: `gfile-${crypto.randomUUID()}`,
    production_job_id: productionJobId,
    order_id: order.id,
    order_item_id: item.id || null,
    file_role: "PROOF_PNG",
    file_name: pngName,
    storage_bucket: BUCKETS.PRODUCTION,
    storage_path: pngPath,
    content_hash: computeSha256(previewPng),
    file_size_bytes: previewPng.length,
    created_at: new Date().toISOString(),
  });

  // 3. CSV rows (if linked) + CSV_BATCH_ZIP
  const linkedCsv = csvImportId ? inMemoryCsvImports.get(csvImportId) : null;
  if (linkedCsv && Array.isArray(linkedCsv.rows)) {
    for (const row of linkedCsv.rows) {
      const fitted = row.fitted_data || {
        bib: row.raw_data?.bib_number || row.row_number,
        name: row.raw_data?.rider_name || "",
        fittedFontSizePt: 16,
      };
      const rowPdf = await renderPrintPdfBuffer({
        widthMm,
        heightMm,
        bleedMm,
        safeMarginMm,
        bib: fitted.bib,
        headline: order.order_number || order.id,
        subtext: fitted.name,
        fittedFontSizePt: fitted.fittedFontSizePt,
      });
      zipEntries.push({
        name: `${outputFolder}/row_${String(row.row_number).padStart(3, "0")}.pdf`,
        buffer: rowPdf,
      });
    }
  }

  zipEntries.push({
    name: `${outputFolder}/manifest.json`,
    buffer: Buffer.from(
      JSON.stringify({ orderId: order.id, orderNumber: order.order_number, outputFolder }, null, 2)
    ),
  });

  const zipBuf = await buildCsvZipBuffer(zipEntries);
  const zipName = `${order.order_number || order.id}_BATCH.zip`;
  const zipPath = buildProductionOutputPath({
    orderId: outputFolder,
    fileName: zipName,
  });

  if (supabaseAdmin && !skipStorageUpload) {
    await uploadBufferToBucket({
      bucket: BUCKETS.PRODUCTION,
      path: zipPath,
      buffer: zipBuf,
      contentType: "application/zip",
    });
  }

  artifacts.push({
    id: `gfile-${crypto.randomUUID()}`,
    production_job_id: productionJobId,
    order_id: order.id,
    order_item_id: item.id || null,
    file_role: "CSV_BATCH_ZIP",
    file_name: zipName,
    storage_bucket: BUCKETS.PRODUCTION,
    storage_path: zipPath,
    content_hash: computeSha256(zipBuf),
    file_size_bytes: zipBuf.length,
    created_at: new Date().toISOString(),
  });

  inMemoryGeneratedFiles.set(order.id, artifacts);
  if (pJob) pJob.status = "READY_FOR_PRINT";

  await recordAuditLog({
    actorId: null,
    actorRole: "administrator",
    entityType: "production_job",
    entityId: productionJobId || order.id,
    action: "PRODUCTION_OUTPUT_GENERATED",
    metadata: {
      orderId: order.id,
      outputFolder,
      fileCount: artifacts.length,
    },
  });

  return {
    orderId: order.id,
    outputFolder,
    generatedFiles: artifacts,
  };
}

/**
 * Retrieve generated production files + short-lived signed URLs (Admin/Operator only + Approval Gate).
 */
export async function getOrderProductionOutputs(orderId, actor) {
  await assertOrderApprovalGate(orderId, actor);
  const files = inMemoryGeneratedFiles.get(orderId) || [];
  const jobs = Array.from(inMemoryProductionJobs.values()).filter((j) => j.order_id === orderId);

  const enriched = [];
  for (const f of files) {
    let signedUrl = null;
    if (supabaseAdmin) {
      try {
        signedUrl = await createSignedDownloadUrl({
          bucket: f.storage_bucket,
          path: f.storage_path,
          expiresInSeconds: 300,
          actor,
          proofApproved: true,
          reason: "production_download",
        });
      } catch {
        signedUrl = null;
      }
    }
    enriched.push({ ...f, signedUrl });
  }

  return { orderId, productionJobs: jobs, generatedFiles: enriched };
}
