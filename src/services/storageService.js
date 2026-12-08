import { requireSupabaseAdmin } from "../db/supabase.js";

export const BUCKETS = {
  UPLOADS: "customer-uploads",
  PROOFS: "proof-previews",
  PRODUCTION: "production-outputs",
};

export const ALLOWED_ARTWORK_EXTENSIONS = [".pdf", ".svg", ".ai", ".png"];
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/**
 * Validate uploaded artwork file extension (PDF, SVG, AI, PNG) and 25 MB cap.
 */
export function validateArtworkFile(file) {
  if (!file) {
    const err = new Error("No file uploaded.");
    err.statusCode = 400;
    throw err;
  }
  const lower = (file.originalname || "").toLowerCase();
  const matched = ALLOWED_ARTWORK_EXTENSIONS.find((ext) => lower.endsWith(ext));
  if (!matched) {
    const err = new Error("Unsupported file format. Allowed: PDF, SVG, AI, PNG.");
    err.statusCode = 400;
    throw err;
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    const err = new Error("File exceeds 25 MB upload limit.");
    err.statusCode = 400;
    throw err;
  }
  return matched.replace(".", "").toUpperCase();
}

/**
 * Upload an in-memory Buffer to a private Supabase Storage bucket.
 */
export async function uploadBufferToBucket({ bucket, path, buffer, contentType }) {
  const admin = requireSupabaseAdmin();
  const { data, error } = await admin.storage
    .from(bucket)
    .upload(path, buffer, {
      contentType: contentType || "application/octet-stream",
      upsert: true,
    });

  if (error) {
    const err = new Error(
      `Storage upload failed for bucket '${bucket}': ${error.message}`
    );
    err.statusCode = error.message?.toLowerCase().includes("not found") ? 503 : 500;
    throw err;
  }

  return data?.path || path;
}

/**
 * Create a time-limited signed URL for a private Supabase Storage object.
 */
export async function createSignedDownloadUrl({ bucket, path, expiresInSeconds = 300 }) {
  if (!path) return null;
  const admin = requireSupabaseAdmin();
  const { data, error } = await admin.storage
    .from(bucket)
    .createSignedUrl(path, expiresInSeconds);

  if (error) {
    const err = new Error(
      `Failed to sign URL for '${bucket}/${path}': ${error.message}`
    );
    err.statusCode = error.message?.toLowerCase().includes("not found") ? 503 : 500;
    throw err;
  }

  return data?.signedUrl || null;
}
