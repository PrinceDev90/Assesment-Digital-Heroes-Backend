import crypto from "node:crypto";
import { z } from "zod";
import { supabaseAdmin } from "../db/supabase.js";
import { recordAuditLog } from "./auditService.js";
import { getProductById, getProductBySlug } from "./catalogService.js";
import { PROOF_STATUS } from "./orderStateMachine.js";

const inMemoryDesigns = new Map();

function createHttpError(message, statusCode = 400, details = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (details) err.details = details;
  return err;
}

const textLayerSchema = z.object({
  id: z.string().min(1),
  type: z.literal("text"),
  text: z.string(),
  fontFamily: z.string().min(1).default("Geist"),
  fontSizePt: z.number().positive().default(18),
  color: z.string().min(1).default("#111827"),
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
  rotation: z.number().default(0),
  shrinkToFit: z.boolean().default(true),
});

const assetLayerSchema = z.object({
  id: z.string().min(1),
  type: z.enum(["asset", "image", "vector"]),
  assetId: z.string().min(1),
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
  rotation: z.number().default(0),
  crop: z
    .object({
      x: z.number().min(0),
      y: z.number().min(0),
      width: z.number().positive(),
      height: z.number().positive(),
    })
    .optional(),
});

export const editorDocumentSchema = z.object({
  canvasMm: z.object({
    width: z.number().positive(),
    height: z.number().positive(),
    bleedMm: z.number().min(0).default(3),
    safeMarginMm: z.number().min(0).default(5),
  }),
  templateId: z.string().optional().nullable(),
  layers: z.array(z.union([textLayerSchema, assetLayerSchema])).default([]),
});

function sortKeysCanonical(value) {
  if (Array.isArray(value)) return value.map(sortKeysCanonical);
  if (value && typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce((acc, k) => {
        acc[k] = sortKeysCanonical(value[k]);
        return acc;
      }, {});
  }
  return value;
}

export function computeEditorDocumentHash(editorDocument) {
  const canonical = JSON.stringify(sortKeysCanonical(editorDocument));
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

/**
 * Validate `editor_document` against Zod schema and product `print_specification`.
 * Returns normalized document + safe-margin warnings.
 */
export function validateEditorDocument(editorDocument, product = null) {
  const parsed = editorDocumentSchema.safeParse(editorDocument);
  if (!parsed.success) {
    throw createHttpError(
      "Invalid editor_document JSON structure.",
      400,
      parsed.error.issues.map((i) => ({
        field: i.path.join("."),
        message: i.message,
      }))
    );
  }

  const doc = parsed.data;
  const spec = product?.print_specification || {};
  const safeMargin = doc.canvasMm.safeMarginMm ?? spec.safeMarginMm ?? 5;
  const warnings = [];

  for (const layer of doc.layers) {
    if (
      layer.x < -doc.canvasMm.bleedMm ||
      layer.y < -doc.canvasMm.bleedMm ||
      layer.x + layer.width > doc.canvasMm.width + doc.canvasMm.bleedMm ||
      layer.y + layer.height > doc.canvasMm.height + doc.canvasMm.bleedMm
    ) {
      warnings.push({
        code: "LAYER_OUTSIDE_BLEED_BOUNDS",
        layerId: layer.id,
        message: `Layer '${layer.id}' extends outside the ${doc.canvasMm.bleedMm} mm bleed perimeter.`,
      });
    }

    if (
      layer.type === "text" &&
      (layer.x < safeMargin ||
        layer.y < safeMargin ||
        layer.x + layer.width > doc.canvasMm.width - safeMargin ||
        layer.y + layer.height > doc.canvasMm.height - safeMargin)
    ) {
      warnings.push({
        code: "TEXT_OUTSIDE_SAFE_MARGIN",
        layerId: layer.id,
        message: `Text layer '${layer.id}' crosses the ${safeMargin} mm safe margin.`,
      });
    }
  }

  return {
    editorDocument: doc,
    contentHash: computeEditorDocumentHash(doc),
    warnings,
  };
}

/**
 * Create a new design (`version_number = 1`) or update an unapproved draft design.
 * Blocks mutation (`409 Conflict`) if the latest `design_versions` row is `APPROVED`.
 */
export async function createOrSaveDesign({
  customerId,
  productId = null,
  productSlug = null,
  title = "Untitled Design",
  editorDocument,
  previewFilePath = null,
  uploadedArtworkPath = null,
  designId = null,
  actor = null,
}) {
  if (!customerId) throw createHttpError("Authentication required.", 401);

  let product = null;
  if (productId) product = await getProductById(productId, { includeInactive: true });
  else if (productSlug) product = await getProductBySlug(productSlug, { includeInactive: true });

  if (!designId && !product) {
    throw createHttpError("productId or productSlug is required when creating a design.", 400);
  }

  const { editorDocument: normalizedDoc, contentHash, warnings } = validateEditorDocument(
    editorDocument,
    product
  );

  const canUseDb =
    supabaseAdmin &&
    (!designId || !String(designId).startsWith("des-")) &&
    (!product || !String(product.id).startsWith("prod-"));

  if (canUseDb) {
    if (designId) {
      const { data: existingDesign } = await supabaseAdmin
        .from("designs")
        .select("*, design_versions(*)")
        .eq("id", designId)
        .maybeSingle();

      if (!existingDesign) throw createHttpError("Design not found.", 404);
      if (actor?.role !== "administrator" && existingDesign.customer_id !== customerId) {
        throw createHttpError("Forbidden: you do not own this design.", 403);
      }

      const versions = (existingDesign.design_versions || []).sort(
        (a, b) => b.version_number - a.version_number
      );
      const latest = versions[0];

      if (latest?.proof_status === PROOF_STATUS.APPROVED) {
        throw createHttpError(
          "Approved design versions are immutable and cannot be overwritten. Clone into a new design instead.",
          409
        );
      }

      if (title) {
        await supabaseAdmin.from("designs").update({ title: String(title) }).eq("id", designId);
      }

      const { data: updatedVer, error: verErr } = await supabaseAdmin
        .from("design_versions")
        .update({
          editor_document: normalizedDoc,
          content_hash: contentHash,
          preview_file_path: previewFilePath ?? latest?.preview_file_path ?? null,
          uploaded_artwork_path: uploadedArtworkPath ?? latest?.uploaded_artwork_path ?? null,
        })
        .eq("id", latest.id)
        .select("*")
        .single();

      if (verErr) throw createHttpError(verErr.message, 400);

      await recordAuditLog({
        actorId: customerId,
        actorRole: actor?.role || "customer",
        entityType: "design_version",
        entityId: updatedVer.id,
        action: "DESIGN_DRAFT_UPDATED",
        metadata: { designId, contentHash },
      });

      return {
        design: await getDesignWithVersions(designId, actor || { id: customerId, role: "customer" }),
        warnings,
      };
    }

    const { data: createdDesign, error: desErr } = await supabaseAdmin
      .from("designs")
      .insert({
        customer_id: customerId,
        product_id: product.id,
        title: String(title || "Untitled Design"),
      })
      .select("*")
      .single();

    if (desErr) throw createHttpError(desErr.message, 400);

    const { data: createdVer, error: verErr } = await supabaseAdmin
      .from("design_versions")
      .insert({
        design_id: createdDesign.id,
        version_number: 1,
        editor_document: normalizedDoc,
        preview_file_path: previewFilePath,
        uploaded_artwork_path: uploadedArtworkPath,
        content_hash: contentHash,
        proof_status: PROOF_STATUS.NOT_CREATED,
        created_by: customerId,
      })
      .select("*")
      .single();

    if (verErr) throw createHttpError(verErr.message, 400);

    await recordAuditLog({
      actorId: customerId,
      actorRole: actor?.role || "customer",
      entityType: "design",
      entityId: createdDesign.id,
      action: "DESIGN_CREATED",
      metadata: { versionId: createdVer.id, contentHash },
    });

    return {
      design: { ...createdDesign, versions: [createdVer] },
      warnings,
    };
  }

  // In-memory store
  const now = new Date().toISOString();
  if (designId) {
    const existing = inMemoryDesigns.get(designId);
    if (!existing) throw createHttpError("Design not found.", 404);
    if (actor?.role !== "administrator" && existing.customer_id !== customerId) {
      throw createHttpError("Forbidden: you do not own this design.", 403);
    }

    const latest = existing.versions[existing.versions.length - 1];
    if (latest?.proof_status === PROOF_STATUS.APPROVED) {
      throw createHttpError(
        "Approved design versions are immutable and cannot be overwritten. Clone into a new design instead.",
        409
      );
    }

    if (title) existing.title = String(title);
    existing.updated_at = now;
    latest.editor_document = normalizedDoc;
    latest.content_hash = contentHash;
    if (previewFilePath !== null) latest.preview_file_path = previewFilePath;
    if (uploadedArtworkPath !== null) latest.uploaded_artwork_path = uploadedArtworkPath;

    return { design: structuredClone(existing), warnings };
  }

  const newId = `des-${crypto.randomUUID()}`;
  const version = {
    id: `dver-${crypto.randomUUID()}`,
    design_id: newId,
    version_number: 1,
    editor_document: normalizedDoc,
    preview_file_path: previewFilePath,
    uploaded_artwork_path: uploadedArtworkPath,
    content_hash: contentHash,
    proof_status: PROOF_STATUS.NOT_CREATED,
    created_by: customerId,
    created_at: now,
  };
  const design = {
    id: newId,
    customer_id: customerId,
    product_id: product.id,
    title: String(title || "Untitled Design"),
    is_saved_for_reorder: true,
    created_at: now,
    updated_at: now,
    versions: [version],
  };
  inMemoryDesigns.set(newId, design);

  await recordAuditLog({
    actorId: customerId,
    actorRole: actor?.role || "customer",
    entityType: "design",
    entityId: newId,
    action: "DESIGN_CREATED",
    metadata: { versionId: version.id, contentHash },
  });

  return { design: structuredClone(design), warnings };
}

/**
 * List designs owned by `customerId`.
 */
export async function listCustomerDesigns(customerId) {
  if (!customerId) throw createHttpError("Authentication required.", 401);

  const results = [];
  if (supabaseAdmin) {
    const { data, error } = await supabaseAdmin
      .from("designs")
      .select("*, design_versions(*), products(id, slug, name, product_divisions(slug, name))")
      .eq("customer_id", customerId)
      .order("updated_at", { ascending: false });

    if (!error && Array.isArray(data)) {
      for (const row of data) {
        results.push({
          ...row,
          divisionId: row.products?.product_divisions?.slug || "",
          versions: (row.design_versions || []).sort((a, b) => a.version_number - b.version_number),
        });
      }
    }
  }

  for (const d of inMemoryDesigns.values()) {
    if (d.customer_id === customerId) {
      results.push(structuredClone(d));
    }
  }

  return results;
}

/**
 * Retrieve a single design with full version history, enforcing ownership or admin role.
 */
export async function getDesignWithVersions(designId, requester) {
  if (!requester || !requester.id || requester.role === "visitor") {
    throw createHttpError("Authentication required.", 401);
  }

  let design = null;
  if (supabaseAdmin && !String(designId).startsWith("des-")) {
    const { data } = await supabaseAdmin
      .from("designs")
      .select("*, design_versions(*)")
      .eq("id", designId)
      .maybeSingle();

    if (data) {
      design = {
        ...data,
        versions: (data.design_versions || []).sort((a, b) => a.version_number - b.version_number),
      };
    }
  } else {
    design = inMemoryDesigns.get(designId) || null;
  }

  if (!design) throw createHttpError("Design not found.", 404);
  if (requester.role !== "administrator" && design.customer_id !== requester.id) {
    throw createHttpError("Forbidden: you do not own this design.", 403);
  }

  return structuredClone(design);
}

/**
 * Internal helper to update proof_status on an in-memory design version (used by R-08 & tests).
 */
export function _setInMemoryDesignVersionProofStatus(designId, versionNumber, proofStatus) {
  const design = inMemoryDesigns.get(designId);
  if (!design) return null;
  const ver = design.versions.find((v) => v.version_number === versionNumber);
  if (!ver) return null;
  ver.proof_status = proofStatus;
  return ver;
}
