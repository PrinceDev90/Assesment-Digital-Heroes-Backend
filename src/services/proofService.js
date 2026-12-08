import { requireSupabaseAdmin } from "../db/supabase.js";
import { assertOrderOwnership } from "../middleware/auth.js";
import { BUCKETS, createSignedDownloadUrl, uploadBufferToBucket } from "./storageService.js";

/**
 * Server-side approval gate: production files remain strictly locked
 * until an order has files_unlocked = true and at least one APPROVED proof.
 */
export function canUnlockProductionFiles(order, proofs = []) {
  if (!order || !order.files_unlocked) return false;
  return proofs.some((p) => p.status === "APPROVED");
}

/**
 * List proof versions and chronological audit logs for an order (scoped by ownership/admin).
 */
export async function listOrderProofs(orderId, user) {
  const admin = requireSupabaseAdmin();

  const { data: order, error: orderErr } = await admin
    .from("orders")
    .select("*")
    .eq("id", orderId)
    .maybeSingle();

  if (orderErr) throw new Error(orderErr.message);
  assertOrderOwnership(order, user);

  const { data: proofs, error: proofsErr } = await admin
    .from("proof_versions")
    .select("*")
    .eq("order_id", orderId)
    .order("created_at", { ascending: true });

  if (proofsErr) throw new Error(proofsErr.message);

  const { data: auditLogs, error: logErr } = await admin
    .from("proof_audit_logs")
    .select("*")
    .eq("order_id", orderId)
    .order("created_at", { ascending: true });

  if (logErr) throw new Error(logErr.message);

  const unlocked = canUnlockProductionFiles(order, proofs || []);
  return {
    order,
    proofs: proofs || [],
    auditLogs: auditLogs || [],
    filesUnlocked: unlocked,
  };
}

/**
 * Administrator creates/uploads a new proof version (v1, v2...) and marks prior unapproved versions SUPERSEDED.
 */
export async function createProofVersion({ orderId, actor, note, file }) {
  const admin = requireSupabaseAdmin();

  const { data: order, error: orderErr } = await admin
    .from("orders")
    .select("*")
    .eq("id", orderId)
    .maybeSingle();

  if (orderErr) throw new Error(orderErr.message);
  if (!order) {
    const err = new Error("Order not found.");
    err.statusCode = 404;
    throw err;
  }

  const { data: existingProofs } = await admin
    .from("proof_versions")
    .select("*")
    .eq("order_id", orderId)
    .order("created_at", { ascending: true });

  const nextVersion = `v${(existingProofs?.length || 0) + 1}`;

  // Mark prior unapproved versions SUPERSEDED
  await admin
    .from("proof_versions")
    .update({ status: "SUPERSEDED" })
    .eq("order_id", orderId)
    .neq("status", "APPROVED");

  let previewStoragePath = null;
  if (file) {
    const storageKey = `${orderId}/${nextVersion}_${file.originalname}`;
    previewStoragePath = await uploadBufferToBucket({
      bucket: BUCKETS.PROOFS,
      path: storageKey,
      buffer: file.buffer,
      contentType: file.mimetype,
    });
  }

  const { data: createdProof, error: insertErr } = await admin
    .from("proof_versions")
    .insert({
      order_id: orderId,
      version: nextVersion,
      status: "PENDING_APPROVAL",
      preview_storage_path: previewStoragePath,
      note: note || `Proof ${nextVersion} uploaded for customer review.`,
    })
    .select("*")
    .single();

  if (insertErr) throw new Error(insertErr.message);

  await admin
    .from("orders")
    .update({ stage: "PROOF", files_unlocked: false, updated_at: new Date().toISOString() })
    .eq("id", orderId);

  await admin.from("proof_audit_logs").insert({
    order_id: orderId,
    version: nextVersion,
    action: "CREATED",
    actor_id: actor.id,
    actor_name: actor.name || "Administrator",
    detail: note || `Created proof ${nextVersion}`,
  });

  return createdProof;
}

/**
 * Customer (or Admin) approves a proof version, unlocking production files and logging APPROVED + UNLOCKED.
 */
export async function approveProofVersion({ orderId, version, actor }) {
  const admin = requireSupabaseAdmin();

  const { data: order, error: orderErr } = await admin
    .from("orders")
    .select("*")
    .eq("id", orderId)
    .maybeSingle();

  if (orderErr) throw new Error(orderErr.message);
  assertOrderOwnership(order, actor);

  const { data: targetProof } = await admin
    .from("proof_versions")
    .select("*")
    .eq("order_id", orderId)
    .eq("version", version)
    .maybeSingle();

  if (!targetProof) {
    const err = new Error(`Proof version ${version} not found for order ${orderId}.`);
    err.statusCode = 404;
    throw err;
  }

  // Mark target proof APPROVED and supersede other unapproved versions
  await admin
    .from("proof_versions")
    .update({ status: "SUPERSEDED" })
    .eq("order_id", orderId)
    .neq("version", version)
    .neq("status", "APPROVED");

  const { data: approvedProof, error: updErr } = await admin
    .from("proof_versions")
    .update({ status: "APPROVED" })
    .eq("id", targetProof.id)
    .select("*")
    .single();

  if (updErr) throw new Error(updErr.message);

  const nextStage = ["QUOTE", "ORDER", "ARTWORK", "PROOF"].includes(order.stage)
    ? "PRODUCTION"
    : order.stage;

  await admin
    .from("orders")
    .update({ stage: nextStage, files_unlocked: true, updated_at: new Date().toISOString() })
    .eq("id", orderId);

  await admin.from("proof_audit_logs").insert([
    {
      order_id: orderId,
      version,
      action: "APPROVED",
      actor_id: actor.id,
      actor_name: actor.name || "Customer",
      detail: `Customer approved proof ${version}`,
    },
    {
      order_id: orderId,
      version,
      action: "UNLOCKED",
      actor_id: actor.id,
      actor_name: "Approval Gate",
      detail: "Production print-ready files unlocked",
    },
  ]);

  return { proof: approvedProof, stage: nextStage, filesUnlocked: true };
}

/**
 * Customer requests changes on a proof version, locking production files and returning job to ARTWORK.
 */
export async function requestProofChanges({ orderId, version, actor, changeRequest }) {
  if (!changeRequest || !String(changeRequest).trim()) {
    const err = new Error("changeRequest note is required when requesting revisions.");
    err.statusCode = 400;
    throw err;
  }

  const admin = requireSupabaseAdmin();
  const { data: order, error: orderErr } = await admin
    .from("orders")
    .select("*")
    .eq("id", orderId)
    .maybeSingle();

  if (orderErr) throw new Error(orderErr.message);
  assertOrderOwnership(order, actor);

  const { data: updatedProof, error: updErr } = await admin
    .from("proof_versions")
    .update({ status: "CHANGES_REQUESTED", change_request: changeRequest.trim() })
    .eq("order_id", orderId)
    .eq("version", version)
    .select("*")
    .maybeSingle();

  if (updErr) throw new Error(updErr.message);
  if (!updatedProof) {
    const err = new Error(`Proof version ${version} not found for order ${orderId}.`);
    err.statusCode = 404;
    throw err;
  }

  await admin
    .from("orders")
    .update({ stage: "ARTWORK", files_unlocked: false, updated_at: new Date().toISOString() })
    .eq("id", orderId);

  await admin.from("proof_audit_logs").insert({
    order_id: orderId,
    version,
    action: "CHANGES_REQUESTED",
    actor_id: actor.id,
    actor_name: actor.name || "Customer",
    detail: changeRequest.trim(),
  });

  return { proof: updatedProof, stage: "ARTWORK", filesUnlocked: false };
}

/**
 * Administrator-only: Fetch signed production file URLs ONLY if proof approval gate has passed.
 */
export async function getGatedProductionDownloadUrls(orderId) {
  const admin = requireSupabaseAdmin();

  const { data: order, error: orderErr } = await admin
    .from("orders")
    .select("*")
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
      `Production files for ${orderId} are LOCKED until a proof version is APPROVED by the customer.`
    );
    err.statusCode = 403;
    throw err;
  }

  const { data: output } = await admin
    .from("production_outputs")
    .select("*")
    .eq("order_id", orderId)
    .maybeSingle();

  if (!output) {
    return {
      orderId,
      outputFolder: order.output_folder,
      filesUnlocked: true,
      artifacts: [],
      message: "Approval gate passed; awaiting B-04 print/CSV output generation.",
    };
  }

  const [masterPdfUrl, proofPngUrl, csvZipUrl] = await Promise.all([
    createSignedDownloadUrl({ bucket: BUCKETS.PRODUCTION, path: output.master_pdf_path }),
    createSignedDownloadUrl({ bucket: BUCKETS.PRODUCTION, path: output.proof_png_path }),
    createSignedDownloadUrl({ bucket: BUCKETS.PRODUCTION, path: output.csv_batch_zip_path }),
  ]);

  return {
    orderId,
    outputFolder: output.output_folder,
    filesUnlocked: true,
    artifacts: { masterPdfUrl, proofPngUrl, csvZipUrl },
  };
}
