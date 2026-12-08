import PDFDocument from "pdfkit";
import { ZipArchive } from "archiver";
import { PassThrough } from "node:stream";
import { requireSupabaseAdmin } from "../db/supabase.js";
import { getDivisionById } from "./catalogService.js";
import { canUnlockProductionFiles } from "./proofService.js";
import { BUCKETS, uploadBufferToBucket } from "./storageService.js";

const MM_TO_PT = 72 / 25.4;

export function formatOutputFolder(orderId, productType, dateStr) {
  const cleanType = (productType || "PrintJob").replace(/[^a-zA-Z0-9]/g, "");
  const cleanDate = (dateStr || new Date().toISOString().slice(0, 10)).replace(/[^0-9-]/g, "");
  return `${orderId}_${cleanType}_${cleanDate}_Output`;
}

export function simulatePlaceholderFit(
  text,
  boxWidthMm,
  rules,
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
      status: "Warning",
      note: "Missing required text value",
    };
  }

  const estWidthMm = clean.length * baseFont * 0.21;
  if (estWidthMm <= boxWidthMm) {
    return {
      fittedFontSizePt: baseFont,
      trackingEm: 0,
      status: "OK",
      note: "Fits within safe printable zone",
    };
  }

  if (!shrinkToFit) {
    return {
      fittedFontSizePt: baseFont,
      trackingEm: 0,
      status: "Warning",
      note: "Text overflows safe zone (shrink-to-fit disabled)",
    };
  }

  const scaled = Math.floor(baseFont * (boxWidthMm / estWidthMm) * 10) / 10;
  if (scaled >= minFont) {
    const tracking = Math.max(minTrack, -0.02);
    return {
      fittedFontSizePt: Math.max(minFont, scaled),
      trackingEm: tracking,
      status: "Shrunk to fit",
      note: `Shrunk to ${Math.max(minFont, scaled)}pt (${tracking}em tracking)`,
    };
  }

  return {
    fittedFontSizePt: minFont,
    trackingEm: minTrack,
    status: "Warning",
    note: `Hit min font (${minFont}pt) — check overflow`,
  };
}

export function parseAndValidateCsv({
  csvText,
  division,
  widthMm,
  heightMm,
  requestedFontSizePt,
  orderId = "DH-PREVIEW",
}) {
  const lines = (csvText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    const err = new Error("CSV must include a header row and at least 1 data row.");
    err.statusCode = 400;
    throw err;
  }

  const headers = lines[0].split(",").map((h) => h.trim());
  const hasBibOrName = headers.some((h) =>
    ["bib_number", "number", "rider_name", "name"].includes(h.toLowerCase())
  );
  if (!hasBibOrName) {
    const err = new Error(
      "CSV header must include at least 'bib_number' (or 'number') or 'rider_name' (or 'name')."
    );
    err.statusCode = 400;
    throw err;
  }

  const bleedMm = division.printSpecs?.bleedMm ?? division.bleed_mm ?? 3;
  const safeMm = division.printSpecs?.safeMarginMm ?? division.safe_margin_mm ?? 5;
  const rules = division.placeholderRules ?? division.placeholder_rules ?? {};
  const boxWidthMm = Math.max(20, widthMm - safeMm * 2);
  const outputFolder = formatOutputFolder(orderId, division.name);

  const rows = lines.slice(1).map((line, idx) => {
    const vals = line.split(",").map((v) => v.trim());
    const record = { _rowNumber: idx + 1 };
    headers.forEach((h, i) => {
      record[h] = vals[i] ?? "";
    });
    const bib = record.bib_number ?? record.number ?? String(idx + 1).padStart(3, "0");
    const name = record.rider_name ?? record.name ?? "";
    const fit = simulatePlaceholderFit(name, boxWidthMm, rules, requestedFontSizePt, true);

    return {
      ...record,
      bib,
      name,
      fit,
      outputFile: `${orderId}_row-${String(idx + 1).padStart(3, "0")}_bib-${bib || "NA"}.pdf`,
    };
  });

  return {
    headers,
    rows,
    outputFolder,
    printSpecs: {
      widthMm,
      heightMm,
      bleedMm,
      safeMarginMm: safeMm,
      dpi: division.printSpecs?.dpi ?? division.dpi ?? 300,
    },
    summary: {
      total: rows.length,
      ok: rows.filter((r) => r.fit.status === "OK").length,
      shrunk: rows.filter((r) => r.fit.status === "Shrunk to fit").length,
      warning: rows.filter((r) => r.fit.status === "Warning").length,
    },
  };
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
 * Administrator-only: Generate & upload OrderID_ProductType_Date_Output PDF/ZIP artifacts
 * to Supabase Storage (production-outputs), strictly gated by canUnlockProductionFiles.
 */
export async function generateOrderProductionOutput({ orderId, csvText }) {
  const admin = requireSupabaseAdmin();

  const { data: order, error: orderErr } = await admin
    .from("orders")
    .select("*, order_items(*)")
    .eq("id", orderId)
    .maybeSingle();

  if (orderErr) throw new Error(orderErr.message);
  if (!order) {
    const err = new Error("Order not found.");
    err.statusCode = 404;
    throw err;
  }

  const { data: proofs } = await admin
    .from("proof_versions")
    .select("*")
    .eq("order_id", orderId);

  if (!canUnlockProductionFiles(order, proofs || [])) {
    const err = new Error(
      `Production output generation for ${orderId} is BLOCKED until a proof version is APPROVED.`
    );
    err.statusCode = 403;
    throw err;
  }

  const division = await getDivisionById(order.division_id);
  const item = order.order_items?.[0];
  const widthMm = Number(item?.width_mm || division?.dimensions?.defaultWidthMm || 210);
  const heightMm = Number(item?.height_mm || division?.dimensions?.defaultHeightMm || 148);
  const bleedMm = division?.printSpecs?.bleedMm ?? division?.bleed_mm ?? 3;
  const safeMarginMm = division?.printSpecs?.safeMarginMm ?? division?.safe_margin_mm ?? 5;
  const outputFolder = order.output_folder || formatOutputFolder(orderId, division?.name || order.division_id);

  // 1. Master Print PDF
  const masterPdf = await renderPrintPdfBuffer({
    widthMm,
    heightMm,
    bleedMm,
    safeMarginMm,
    headline: item?.artwork?.headline || order.product_title,
    subtext: item?.artwork?.subtext || `${widthMm}x${heightMm}mm · Qty ${item?.quantity || 1}`,
    fittedFontSizePt: 16,
  });

  const masterPdfPath = `${outputFolder}/${orderId}_MASTER_PRINT_${bleedMm}MM_BLEED.pdf`;
  await uploadBufferToBucket({
    bucket: BUCKETS.PRODUCTION,
    path: masterPdfPath,
    buffer: masterPdf,
    contentType: "application/pdf",
  });

  // 2. Optional CSV Variable-Data ZIP
  let csvZipPath = null;
  let rowCount = 0;
  if (csvText && csvText.trim()) {
    const parsed = parseAndValidateCsv({
      csvText,
      division,
      widthMm,
      heightMm,
      orderId,
    });
    const rowEntries = [];
    for (const row of parsed.rows) {
      const pdfBuf = await renderPrintPdfBuffer({
        widthMm,
        heightMm,
        bleedMm,
        safeMarginMm,
        bib: row.bib,
        headline: item?.artwork?.headline || order.product_title,
        subtext: row.name || "(MISSING)",
        fittedFontSizePt: row.fit.fittedFontSizePt,
      });
      rowEntries.push({ name: `${outputFolder}/${row.outputFile}`, buffer: pdfBuf });
    }
    const zipBuf = await buildCsvZipBuffer(rowEntries);
    csvZipPath = `${outputFolder}/${orderId}_CSV_BATCH.zip`;
    rowCount = parsed.rows.length;
    await uploadBufferToBucket({
      bucket: BUCKETS.PRODUCTION,
      path: csvZipPath,
      buffer: zipBuf,
      contentType: "application/zip",
    });
  }

  const { data: savedOutput, error: outErr } = await admin
    .from("production_outputs")
    .upsert(
      {
        order_id: orderId,
        output_folder: outputFolder,
        master_pdf_path: masterPdfPath,
        csv_batch_zip_path: csvZipPath,
        row_count: rowCount,
        generated_at: new Date().toISOString(),
      },
      { onConflict: "order_id" }
    )
    .select("*")
    .single();

  if (outErr) throw new Error(outErr.message);
  return savedOutput;
}
