import crypto from "crypto";
import path from "path";
import { requireSupabaseAdmin } from "../db/supabase.js";
import { recordAuditLog } from "./auditService.js";

export const BUCKETS = Object.freeze({
  UPLOADS: "customer-uploads",
  PROOFS: "proof-previews",
  PRODUCTION: "production-outputs",
});

export const PRIVATE_BUCKETS = new Set(Object.values(BUCKETS));
const verifiedBuckets = new Set();

export const ALLOWED_ARTWORK_EXTENSIONS = [".pdf", ".svg", ".ai", ".png", ".csv"];
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const DEFAULT_SIGNED_URL_SECONDS = 300;
export const MAX_SIGNED_URL_SECONDS = 900;

const ALLOWED_MIME_BY_FORMAT = {
  PDF: new Set(["application/pdf", "application/x-pdf", "application/octet-stream"]),
  AI: new Set([
    "application/postscript",
    "application/illustrator",
    "application/pdf",
    "application/octet-stream",
  ]),
  PNG: new Set(["image/png", "application/octet-stream"]),
  SVG: new Set([
    "image/svg+xml",
    "text/xml",
    "application/xml",
    "text/plain",
    "application/octet-stream",
  ]),
  CSV: new Set([
    "text/csv",
    "application/csv",
    "text/plain",
    "application/vnd.ms-excel",
    "application/octet-stream",
  ]),
};

function createHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * Ensure only the 3 private buckets can ever be accessed.
 */
export function assertPrivateBucket(bucket) {
  if (!PRIVATE_BUCKETS.has(bucket)) {
    throw createHttpError(`Invalid or non-private storage bucket: '${bucket}'.`, 400);
  }
}

/**
 * Prevent path traversal or malformed object keys.
 */
export function assertSafeStoragePath(storagePath) {
  if (!storagePath || typeof storagePath !== "string") {
    throw createHttpError("Storage path is required.", 400);
  }
  if (
    storagePath.startsWith("/") ||
    storagePath.includes("\\") ||
    storagePath.includes("..") ||
    /[\x00-\x1f\x7f]/.test(storagePath)
  ) {
    throw createHttpError("Invalid storage path.", 400);
  }
  return storagePath;
}

export function sanitizeFileName(fileName) {
  const base = path.basename(String(fileName || "file"));
  return base.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function buildCustomerUploadPath({ customerId, designOrOrderId, fileName }) {
  if (!customerId || !designOrOrderId) {
    throw createHttpError("customerId and designOrOrderId are required for upload path.", 400);
  }
  return assertSafeStoragePath(
    `${customerId}/${designOrOrderId}/${sanitizeFileName(fileName)}`
  );
}

export function buildProofPreviewPath({ orderId, version, fileName }) {
  if (!orderId || version === undefined || version === null) {
    throw createHttpError("orderId and version are required for proof preview path.", 400);
  }
  return assertSafeStoragePath(`${orderId}/v${version}/${sanitizeFileName(fileName)}`);
}

export function buildProductionOutputPath({ orderId, fileName }) {
  if (!orderId) {
    throw createHttpError("orderId is required for production output path.", 400);
  }
  return assertSafeStoragePath(`${orderId}/${sanitizeFileName(fileName)}`);
}

export function computeSha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function hasExecutableSignature(buffer) {
  if (!buffer || buffer.length < 2) return false;
  // MZ (Windows PE/EXE/DLL)
  if (buffer[0] === 0x4d && buffer[1] === 0x5a) return true;
  // #! (Shell/script shebang)
  if (buffer[0] === 0x23 && buffer[1] === 0x21) return true;
  if (buffer.length >= 4) {
    // ELF
    if (buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46) {
      return true;
    }
    // ZIP / JAR
    if (buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) {
      return true;
    }
    // Mach-O
    const hex4 = buffer.subarray(0, 4).toString("hex");
    if (["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe"].includes(hex4)) {
      return true;
    }
  }
  return false;
}

function assertMagicBytesMatch(format, buffer) {
  if (!buffer || buffer.length === 0) {
    throw createHttpError("Uploaded file is empty.", 400);
  }

  if (hasExecutableSignature(buffer)) {
    throw createHttpError("Executable or archive payloads are not permitted.", 400);
  }

  if (format === "PNG") {
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (buffer.length < 8 || !buffer.subarray(0, 8).equals(pngSig)) {
      throw createHttpError("File content does not match PNG signature.", 400);
    }
    return;
  }

  if (format === "PDF") {
    const head = buffer.subarray(0, 5).toString("ascii");
    if (head !== "%PDF-") {
      throw createHttpError("File content does not match PDF signature.", 400);
    }
    return;
  }

  if (format === "AI") {
    const head = buffer.subarray(0, 12).toString("ascii");
    if (!head.startsWith("%PDF-") && !head.startsWith("%!PS-Adobe")) {
      throw createHttpError("File content does not match Adobe Illustrator (PDF/PS) signature.", 400);
    }
    return;
  }

  if (format === "SVG") {
    const text = buffer.toString("utf8");
    const lower = text.toLowerCase();
    if (!lower.includes("<svg")) {
      throw createHttpError("File content does not appear to be a valid SVG document.", 400);
    }
    if (/<script[\s>]|javascript:|on\w+\s*=/i.test(text)) {
      throw createHttpError("SVG contains potentially unsafe script or event-handler content.", 400);
    }
    return;
  }

  if (format === "CSV") {
    if (buffer.includes(0x00)) {
      throw createHttpError("CSV file contains invalid binary/null bytes.", 400);
    }
  }
}

/**
 * Validate uploaded artwork/data file (PDF, SVG, AI, PNG, CSV), MIME type,
 * magic-byte header, and 25 MB cap.
 */
export function validateArtworkFile(file) {
  if (!file) {
    throw createHttpError("No file uploaded.", 400);
  }

  const lowerName = String(file.originalname || "").toLowerCase();
  const matched = ALLOWED_ARTWORK_EXTENSIONS.find((ext) => lowerName.endsWith(ext));
  if (!matched) {
    throw createHttpError("Unsupported file format. Allowed: PDF, SVG, AI, PNG, CSV.", 400);
  }

  const format = matched.replace(".", "").toUpperCase();
  const size = Number(file.size ?? file.buffer?.length ?? 0);

  if (size <= 0) {
    throw createHttpError("Uploaded file is empty.", 400);
  }
  if (size > MAX_UPLOAD_BYTES) {
    throw createHttpError("File exceeds 25 MB upload limit.", 400);
  }

  if (file.mimetype) {
    const normalizedMime = String(file.mimetype).split(";")[0].trim().toLowerCase();
    const allowedMimes = ALLOWED_MIME_BY_FORMAT[format];
    if (allowedMimes && !allowedMimes.has(normalizedMime)) {
      throw createHttpError(
        `MIME type '${normalizedMime}' is not allowed for ${format} uploads.`,
        400
      );
    }
  }

  if (Buffer.isBuffer(file.buffer)) {
    assertMagicBytesMatch(format, file.buffer);
  }

  return format;
}

async function ensurePrivateBucketExists(admin, bucket) {
  if (verifiedBuckets.has(bucket)) return;
  const { error } = await admin.storage.createBucket(bucket, {
    public: false,
    fileSizeLimit: MAX_UPLOAD_BYTES,
  });
  if (error && !String(error.message || "").toLowerCase().includes("already exists")) {
    throw error;
  }
  verifiedBuckets.add(bucket);
}

/**
 * Upload an in-memory Buffer to a private Supabase Storage bucket.
 * Auto-provisions the private bucket if it does not exist yet in Supabase Storage.
 */
export async function uploadBufferToBucket({ bucket, path: objectPath, buffer, contentType }) {
  assertPrivateBucket(bucket);
  assertSafeStoragePath(objectPath);

  const admin = requireSupabaseAdmin();
  let { data, error } = await admin.storage
    .from(bucket)
    .upload(objectPath, buffer, {
      contentType: contentType || "application/octet-stream",
      upsert: true,
    });

  if (error && String(error.message || "").toLowerCase().includes("not found")) {
    try {
      await ensurePrivateBucketExists(admin, bucket);
      const retry = await admin.storage
        .from(bucket)
        .upload(objectPath, buffer, {
          contentType: contentType || "application/octet-stream",
          upsert: true,
        });
      data = retry.data;
      error = retry.error;
    } catch (createErr) {
      error = createErr;
    }
  }

  if (error) {
    const err = new Error(
      `Storage upload failed for bucket '${bucket}': ${error.message}`
    );
    err.statusCode = error.message?.toLowerCase().includes("not found") ? 503 : 500;
    throw err;
  }

  verifiedBuckets.add(bucket);
  return data?.path || objectPath;
}

/**
 * Enforce authorization and approval-gate checks before issuing a short-lived signed URL.
 */
function assertSignedUrlAuthorization({ bucket, path: objectPath, actor, order, proofApproved }) {
  if (!actor) return;

  if (!actor.id || actor.role === "visitor") {
    throw createHttpError("Authentication required to access private storage.", 401);
  }

  if (bucket === BUCKETS.PRODUCTION) {
    if (actor.role !== "administrator") {
      throw createHttpError("Forbidden: production outputs are restricted to administrators.", 403);
    }
    if (
      Array.isArray(actor.adminPermissions) &&
      actor.adminPermissions.length > 0 &&
      !actor.adminPermissions.includes("super_admin") &&
      !actor.adminPermissions.includes("production_operator")
    ) {
      throw createHttpError(
        "Forbidden: requires production_operator or super_admin permission.",
        403
      );
    }
    if (proofApproved === false) {
      throw createHttpError(
        "Forbidden: production files are locked until customer proof approval is recorded.",
        403
      );
    }
    return;
  }

  if (actor.role === "administrator") return;

  if (order) {
    if (order.customer_id !== actor.id) {
      throw createHttpError("Forbidden: you do not have access to this order's files.", 403);
    }
    return;
  }

  if (bucket === BUCKETS.UPLOADS && objectPath.startsWith(`${actor.id}/`)) {
    return;
  }

  throw createHttpError("Forbidden: insufficient ownership context for private file access.", 403);
}

/**
 * Create a short-lived signed URL for a private Supabase Storage object.
 * Clamps expiry to [60, 900] seconds and logs privileged/signed access to `audit_logs`.
 */
export async function createSignedDownloadUrl({
  bucket,
  path: objectPath,
  expiresInSeconds = DEFAULT_SIGNED_URL_SECONDS,
  actor = null,
  order = null,
  proofApproved = undefined,
  reason = "download",
}) {
  if (!objectPath) return null;

  assertPrivateBucket(bucket);
  assertSafeStoragePath(objectPath);
  assertSignedUrlAuthorization({ bucket, path: objectPath, actor, order, proofApproved });

  const requestedTtl = Number(expiresInSeconds);
  if (!Number.isFinite(requestedTtl) || requestedTtl <= 0) {
    throw createHttpError("expiresInSeconds must be a positive number.", 400);
  }
  const clampedTtl = Math.min(Math.max(Math.floor(requestedTtl), 60), MAX_SIGNED_URL_SECONDS);

  const admin = requireSupabaseAdmin();
  const { data, error } = await admin.storage
    .from(bucket)
    .createSignedUrl(objectPath, clampedTtl);

  if (error) {
    const err = new Error(
      `Failed to sign URL for '${bucket}/${objectPath}': ${error.message}`
    );
    err.statusCode = error.message?.toLowerCase().includes("not found") ? 503 : 500;
    throw err;
  }

  if (bucket === BUCKETS.PRODUCTION || actor) {
    await recordAuditLog({
      actorId: actor?.id || null,
      actorRole: actor?.role || null,
      entityType: "storage_object",
      entityId: `${bucket}/${objectPath}`,
      action:
        bucket === BUCKETS.PRODUCTION
          ? "PRODUCTION_FILE_SIGNED_URL_ISSUED"
          : "STORAGE_SIGNED_URL_ISSUED",
      metadata: {
        bucket,
        path: objectPath,
        expiresInSeconds: clampedTtl,
        orderId: order?.id || null,
        reason,
      },
    });
  }

  return data?.signedUrl || null;
}
