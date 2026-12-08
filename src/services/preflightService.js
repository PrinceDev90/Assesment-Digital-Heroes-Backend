import crypto from "node:crypto";
import { supabaseAdmin } from "../db/supabase.js";
import { recordAuditLog } from "./auditService.js";
import { getProductById, getProductBySlug } from "./catalogService.js";
import {
  BUCKETS,
  buildCustomerUploadPath,
  computeSha256,
  createSignedDownloadUrl,
  uploadBufferToBucket,
  validateArtworkFile,
} from "./storageService.js";

const inMemoryAssets = new Map();

function createHttpError(message, statusCode = 400, details = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (details) err.details = details;
  return err;
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function inspectPngDimensions(buffer) {
  // PNG IHDR starts at byte 8 (4-byte len, 4-byte 'IHDR', 4-byte width, 4-byte height)
  if (!buffer || buffer.length < 24) return null;
  const chunkType = buffer.subarray(12, 16).toString("ascii");
  if (chunkType !== "IHDR") return null;
  const widthPx = buffer.readUInt32BE(16);
  const heightPx = buffer.readUInt32BE(20);
  return { kind: "raster", widthPx, heightPx };
}

function inspectPdfDimensions(buffer) {
  if (!buffer) return null;
  const text = buffer.toString("latin1", 0, Math.min(buffer.length, 65536));
  const boxMatch =
    text.match(/\/TrimBox\s*\[\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\]/) ||
    text.match(/\/MediaBox\s*\[\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\]/);

  if (!boxMatch) return { kind: "vector" };

  const x1 = Number(boxMatch[1]);
  const y1 = Number(boxMatch[2]);
  const x2 = Number(boxMatch[3]);
  const y2 = Number(boxMatch[4]);
  const ptToMm = 25.4 / 72;

  return {
    kind: "vector",
    widthMm: round2(Math.abs(x2 - x1) * ptToMm),
    heightMm: round2(Math.abs(y2 - y1) * ptToMm),
  };
}

function inspectSvgDimensions(buffer) {
  if (!buffer) return null;
  const text = buffer.toString("utf8");
  const viewBoxMatch = text.match(/viewBox\s*=\s*["']\s*([\d.-]+)\s+([\d.-]+)\s+([\d.]+)\s+([\d.]+)\s*["']/i);
  const widthMatch = text.match(/\bwidth\s*=\s*["']\s*([\d.]+)(mm|cm|px|pt)?\s*["']/i);
  const heightMatch = text.match(/\bheight\s*=\s*["']\s*([\d.]+)(mm|cm|px|pt)?\s*["']/i);

  let widthMm = null;
  let heightMm = null;
  if (widthMatch && widthMatch[2] === "mm") widthMm = Number(widthMatch[1]);
  if (heightMatch && heightMatch[2] === "mm") heightMm = Number(heightMatch[1]);

  return {
    kind: "vector",
    widthMm,
    heightMm,
    viewBox: viewBoxMatch
      ? {
          width: Number(viewBoxMatch[3]),
          height: Number(viewBoxMatch[4]),
        }
      : null,
  };
}

/**
 * Run authoritative server-side preflight checks on an artwork buffer.
 */
export function runArtworkPreflight({
  file,
  format,
  printSpecification = {},
  targetWidthMm = null,
  targetHeightMm = null,
}) {
  const buffer = file.buffer;
  const spec = {
    dpi: printSpecification.dpi || 300,
    bleedMm: printSpecification.bleedMm ?? 3,
    safeMarginMm: printSpecification.safeMarginMm ?? 5,
    vectorPreferred: Boolean(printSpecification.vectorPreferred),
  };

  const issues = [];
  const warnings = [];
  let intrinsic = { kind: "unknown" };

  if (format === "SVG" && buffer) {
    const text = buffer.toString("utf8");
    if (/<foreignObject[\s>]/i.test(text) && /<script|javascript:/i.test(text)) {
      issues.push({
        code: "UNSAFE_SVG_CONTENT",
        severity: "error",
        message: "SVG contains unsafe foreignObject script content.",
      });
    }
    intrinsic = inspectSvgDimensions(buffer) || { kind: "vector" };
  } else if (format === "PNG" && buffer) {
    intrinsic = inspectPngDimensions(buffer) || { kind: "raster" };
    if (spec.vectorPreferred) {
      warnings.push({
        code: "VECTOR_REQUIRED",
        severity: "warning",
        message: "Vector artwork (SVG, AI, or PDF) is recommended for this 600 DPI / cut product.",
      });
    }
    if (intrinsic.widthPx && intrinsic.heightPx && targetWidthMm && targetHeightMm) {
      const dpiX = intrinsic.widthPx / (Number(targetWidthMm) / 25.4);
      const dpiY = intrinsic.heightPx / (Number(targetHeightMm) / 25.4);
      const effectiveDpi = Math.round(Math.min(dpiX, dpiY));
      intrinsic.effectiveDpi = effectiveDpi;

      if (effectiveDpi < Math.min(150, spec.dpi)) {
        issues.push({
          code: "LOW_RESOLUTION_DPI",
          severity: "error",
          message: `Effective resolution is ${effectiveDpi} DPI (minimum 150 DPI required; ${spec.dpi} DPI recommended).`,
        });
      } else if (effectiveDpi < spec.dpi) {
        warnings.push({
          code: "LOW_RESOLUTION_DPI",
          severity: "warning",
          message: `Effective resolution is ${effectiveDpi} DPI (target print spec is ${spec.dpi} DPI).`,
        });
      }

      const fileRatio = intrinsic.widthPx / intrinsic.heightPx;
      const targetRatio = Number(targetWidthMm) / Number(targetHeightMm);
      if (Math.abs(fileRatio - targetRatio) / targetRatio > 0.1) {
        warnings.push({
          code: "ASPECT_RATIO_MISMATCH",
          severity: "warning",
          message: "Uploaded image aspect ratio differs from target print dimensions by more than 10%.",
        });
      }
    }
  } else if ((format === "PDF" || format === "AI") && buffer) {
    intrinsic = inspectPdfDimensions(buffer) || { kind: "vector" };
    if (intrinsic.widthMm && intrinsic.heightMm && targetWidthMm && targetHeightMm) {
      const expectedBleedW = Number(targetWidthMm) + spec.bleedMm * 2;
      const expectedBleedH = Number(targetHeightMm) + spec.bleedMm * 2;
      if (intrinsic.widthMm < expectedBleedW - 0.5 || intrinsic.heightMm < expectedBleedH - 0.5) {
        warnings.push({
          code: "MISSING_BLEED_MARGIN",
          severity: "warning",
          message: `Document size (${intrinsic.widthMm}×${intrinsic.heightMm} mm) may lack the full ${spec.bleedMm} mm bleed perimeter (${expectedBleedW}×${expectedBleedH} mm).`,
        });
      }
    }
  }

  let status = "PASSED";
  if (issues.length > 0) status = "FAILED";
  else if (warnings.length > 0) status = "PASSED_WITH_WARNINGS";

  return {
    preflightStatus: status,
    preflightReport: {
      status,
      format,
      printSpecApplied: spec,
      intrinsic,
      issues,
      warnings,
      checkedAt: new Date().toISOString(),
    },
  };
}

/**
 * Validate, store in private `customer-uploads`, preflight, and persist `design_assets` metadata.
 */
export async function uploadAndPreflightAsset({
  file,
  customerId,
  designId = null,
  designVersionId = null,
  orderId = null,
  productId = null,
  productSlug = null,
  targetWidthMm = null,
  targetHeightMm = null,
  actor = null,
  skipStorageUpload = false,
}) {
  if (!customerId) throw createHttpError("Authentication required.", 401);

  const format = validateArtworkFile(file);
  const checksumSha256 = Buffer.isBuffer(file.buffer)
    ? computeSha256(file.buffer)
    : crypto.randomUUID();

  let product = null;
  if (productId) product = await getProductById(productId, { includeInactive: true });
  else if (productSlug) product = await getProductBySlug(productSlug, { includeInactive: true });

  const preflight = runArtworkPreflight({
    file,
    format,
    printSpecification: product?.print_specification || {},
    targetWidthMm,
    targetHeightMm,
  });

  if (preflight.preflightStatus === "FAILED") {
    throw createHttpError(
      "Artwork failed server preflight checks.",
      400,
      preflight.preflightReport
    );
  }

  const scopeId = designId || orderId || "draft";
  const storagePath = buildCustomerUploadPath({
    customerId,
    designOrOrderId: scopeId,
    fileName: `${Date.now()}_${file.originalname}`,
  });

  if (supabaseAdmin && Buffer.isBuffer(file.buffer) && !skipStorageUpload) {
    await uploadBufferToBucket({
      bucket: BUCKETS.UPLOADS,
      path: storagePath,
      buffer: file.buffer,
      contentType: file.mimetype || "application/octet-stream",
    });
  }

  const byteSize = Number(file.size ?? file.buffer?.length ?? 0);

  if (supabaseAdmin && designVersionId && !String(designVersionId).startsWith("dver-")) {
    const { data: saved, error } = await supabaseAdmin
      .from("design_assets")
      .insert({
        design_version_id: designVersionId,
        customer_id: customerId,
        storage_bucket: BUCKETS.UPLOADS,
        storage_path: storagePath,
        file_name: file.originalname,
        mime_type: file.mimetype || "application/octet-stream",
        byte_size: byteSize,
        checksum_sha256: checksumSha256,
      })
      .select("*")
      .single();

    if (!error && saved) {
      await recordAuditLog({
        actorId: customerId,
        actorRole: actor?.role || "customer",
        entityType: "design_asset",
        entityId: saved.id,
        action: "ASSET_UPLOADED_AND_PREFLIGHTED",
        metadata: {
          storagePath,
          preflightStatus: preflight.preflightStatus,
          checksumSha256,
        },
      });

      return {
        asset: {
          ...saved,
          preflight_status: preflight.preflightStatus,
          preflight_report: preflight.preflightReport,
        },
      };
    }
  }

  const assetId = `asset-${crypto.randomUUID()}`;
  const asset = {
    id: assetId,
    customer_id: customerId,
    design_id: designId,
    design_version_id: designVersionId,
    order_id: orderId,
    file_name: file.originalname,
    mime_type: file.mimetype || "application/octet-stream",
    byte_size: byteSize,
    storage_bucket: BUCKETS.UPLOADS,
    storage_path: storagePath,
    checksum_sha256: checksumSha256,
    preflight_status: preflight.preflightStatus,
    preflight_report: preflight.preflightReport,
    _buffer: Buffer.isBuffer(file.buffer) ? file.buffer : null,
    _format: format,
    created_at: new Date().toISOString(),
  };
  inMemoryAssets.set(assetId, asset);

  const { _buffer, _format, ...publicAsset } = asset;
  return { asset: publicAsset };
}

async function loadAssetOwnedBy(assetId, requester) {
  if (!requester || !requester.id || requester.role === "visitor") {
    throw createHttpError("Authentication required.", 401);
  }

  let asset = null;
  if (supabaseAdmin && !String(assetId).startsWith("asset-")) {
    const { data } = await supabaseAdmin
      .from("design_assets")
      .select("*")
      .eq("id", assetId)
      .maybeSingle();
    asset = data || null;
  } else {
    asset = inMemoryAssets.get(assetId) || null;
  }

  if (!asset) throw createHttpError("Asset not found.", 404);
  if (requester.role !== "administrator" && asset.customer_id !== requester.id) {
    throw createHttpError("Forbidden: you do not own this asset.", 403);
  }

  return asset;
}

/**
 * Re-run preflight against a specific product/dimension configuration.
 */
export async function reRunAssetPreflight(
  assetId,
  { productId = null, productSlug = null, widthMm = null, heightMm = null } = {},
  requester
) {
  const asset = await loadAssetOwnedBy(assetId, requester);
  let product = null;
  if (productId) product = await getProductById(productId, { includeInactive: true });
  else if (productSlug) product = await getProductBySlug(productSlug, { includeInactive: true });

  const format =
    asset._format ||
    String(asset.file_name || "")
      .split(".")
      .pop()
      .toUpperCase();

  const preflight = runArtworkPreflight({
    file: {
      originalname: asset.file_name,
      mimetype: asset.mime_type,
      size: asset.byte_size,
      buffer: asset._buffer || null,
    },
    format,
    printSpecification: product?.print_specification || {},
    targetWidthMm: widthMm,
    targetHeightMm: heightMm,
  });

  asset.preflight_status = preflight.preflightStatus;
  asset.preflight_report = preflight.preflightReport;

  return {
    assetId: asset.id,
    preflight_status: preflight.preflightStatus,
    preflight_report: preflight.preflightReport,
  };
}

/**
 * Generate a short-lived signed URL for an uploaded asset (owner or admin only).
 */
export async function getAssetSignedUrl(assetId, requester) {
  const asset = await loadAssetOwnedBy(assetId, requester);
  const signedUrl = await createSignedDownloadUrl({
    bucket: asset.storage_bucket || BUCKETS.UPLOADS,
    path: asset.storage_path,
    expiresInSeconds: 300,
    actor: requester,
    reason: "asset_preview",
  });
  return { assetId: asset.id, signedUrl, expiresInSeconds: 300 };
}
