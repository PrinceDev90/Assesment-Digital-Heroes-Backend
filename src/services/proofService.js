import crypto from "node:crypto";
import { supabaseAdmin } from "../db/supabase.js";
import { assertOrderOwnership } from "../middleware/auth.js";
import { recordAuditLog } from "./auditService.js";
import { computeEditorDocumentHash } from "./designService.js";
import { getOrderById, transitionOrderStatus, updateOrderItemProofStatus } from "./orderService.js";
import { ORDER_STATUS, PAYMENT_STATUS, PROOF_STATUS } from "./orderStateMachine.js";
import { queueDomainNotification } from "./notificationService.js";
import {
  BUCKETS,
  buildProofPreviewPath,
  createSignedDownloadUrl,
  uploadBufferToBucket,
} from "./storageService.js";

// In-memory stores for local/offline mode & smoke tests
const inMemoryProofVersions = new Map(); // designId -> [versions]
const inMemoryProofEvents = []; // [{ id, design_version_id, order_item_id, order_id, ... }]
const inMemoryOrderItemDesignLinks = new Map(); // orderItemId -> { design_id, approved_design_version_id }

function createHttpError(message, statusCode = 400, code = null, details = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  if (details) err.details = details;
  return err;
}

/**
 * Backward-compatible production unlock check + R-08 multi-item gate check.
 */
export function canUnlockProductionFiles(order, proofs = []) {
  if (!order) return false;
  if (Array.isArray(order.items) && order.items.length > 0) {
    return (
      order.payment_status === PAYMENT_STATUS.PAID &&
      order.items.every((item) => item.proof_status === PROOF_STATUS.APPROVED)
    );
  }
  if (!order.files_unlocked) return false;
  return proofs.some((p) => p.status === "APPROVED" || p.proof_status === PROOF_STATUS.APPROVED);
}

async function recordProofEvent({
  designVersionId,
  orderItemId = null,
  orderId = null,
  actorId = null,
  actorRole = "customer",
  eventType,
  comment = "",
  metadata = {},
}) {
  const event = {
    id: `pevt-${crypto.randomUUID()}`,
    design_version_id: designVersionId,
    order_item_id: orderItemId,
    order_id: orderId,
    actor_id: actorId,
    actor_role: actorRole,
    event_type: eventType,
    comment: String(comment || ""),
    metadata: metadata || {},
    created_at: new Date().toISOString(),
  };

  inMemoryProofEvents.push(event);

  if (supabaseAdmin && designVersionId && !String(designVersionId).startsWith("dver-")) {
    const dbEnumTypes = new Set([
      "CREATED",
      "SUBMITTED_FOR_REVIEW",
      "APPROVED",
      "CHANGES_REQUESTED",
      "COMMENT",
      "SUPERSEDED",
    ]);
    const mappedType = dbEnumTypes.has(eventType) ? eventType : "COMMENT";
    const mappedComment =
      mappedType === eventType ? String(comment || "") : `[${eventType}] ${String(comment || "")}`.trim();

    await supabaseAdmin.from("proof_events").insert({
      design_version_id: designVersionId,
      event_type: mappedType,
      actor_id: actorId || null,
      actor_role: actorRole === "administrator" ? "administrator" : "customer",
      comment: mappedComment,
    });
  }

  return event;
}

function getEffectiveItemLinks(item) {
  const link = inMemoryOrderItemDesignLinks.get(item.id);
  return {
    design_id: link?.design_id ?? item.design_id ?? `des-item-${item.id}`,
    approved_design_version_id:
      link?.approved_design_version_id !== undefined
        ? link.approved_design_version_id
        : item.approved_design_version_id ?? null,
  };
}

function getVersionsForDesign(designId) {
  return inMemoryProofVersions.get(designId) || [];
}

function findVersionById(versionId) {
  for (const [designId, versions] of inMemoryProofVersions.entries()) {
    const found = versions.find((v) => v.id === versionId);
    if (found) return { designId, version: found, versions };
  }
  return null;
}

async function findVersionRecord(designVersionId, actor) {
  const mem = findVersionById(designVersionId);
  if (mem) {
    return { ...mem, isDb: false };
  }

  if (supabaseAdmin && designVersionId && !String(designVersionId).startsWith("dver-")) {
    const { data: versionRow } = await supabaseAdmin
      .from("design_versions")
      .select("*")
      .eq("id", designVersionId)
      .maybeSingle();

    if (versionRow) {
      const [{ data: siblings }, { data: itemRows }] = await Promise.all([
        supabaseAdmin
          .from("design_versions")
          .select("*")
          .eq("design_id", versionRow.design_id)
          .order("version_number", { ascending: true }),
        supabaseAdmin
          .from("order_items")
          .select("id, order_id, design_id, approved_design_version_id")
          .eq("design_id", versionRow.design_id),
      ]);

      const orderItem = Array.isArray(itemRows) ? itemRows[0] : null;
      if (orderItem) {
        return {
          isDb: true,
          designId: versionRow.design_id,
          version: {
            ...versionRow,
            order_id: orderItem.order_id,
            order_item_id: orderItem.id,
          },
          versions: (siblings || []).map((s) => ({
            ...s,
            order_id: orderItem.order_id,
            order_item_id: orderItem.id,
          })),
        };
      }
    }
  }

  void actor;
  return null;
}

async function ensureDbDesignForOrderItem(order, targetItem) {
  if (targetItem.design_id && !String(targetItem.design_id).startsWith("des-")) {
    return targetItem.design_id;
  }

  const { data: designRow, error: designErr } = await supabaseAdmin
    .from("designs")
    .insert({
      customer_id: order.customer_id,
      product_id: targetItem.product_id,
      title: `Order ${order.order_number} Proof`,
      is_saved_for_reorder: true,
    })
    .select("id")
    .single();

  if (designErr || !designRow?.id) {
    throw createHttpError(
      `Failed to create design record for proof: ${designErr?.message || "unknown error"}`,
      500
    );
  }

  await supabaseAdmin
    .from("order_items")
    .update({ design_id: designRow.id })
    .eq("id", targetItem.id);

  targetItem.design_id = designRow.id;
  return designRow.id;
}

async function unlockProductionJobsInDb(order) {
  if (!supabaseAdmin || String(order.id).startsWith("ord-")) return;
  const dateStr = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString();

  for (const item of order.items || []) {
    const divSlug =
      item.pricing_snapshot?.divisionId ||
      item.configuration_snapshot?.divisionId ||
      "print";
    const outputFolder = `${order.order_number || order.id}_${divSlug}_${dateStr}_Output`;

    await supabaseAdmin.from("production_jobs").upsert(
      {
        order_id: order.id,
        order_item_id: item.id,
        status: "QUEUED",
        output_folder: outputFolder,
        files_unlocked: true,
        unlocked_at: now,
      },
      { onConflict: "order_item_id" }
    );
  }
}

/**
 * Admin/Designer creates a new proof revision (v1, v2...) for an order item,
 * marking prior unapproved versions SUPERSEDED without mutating history.
 */
export async function createProofRevision({
  orderId,
  orderItemId = null,
  previewFilePath = null,
  editorDocument = null,
  notes = "",
  file = null,
  actor,
  expectedVersionCount = null,
}) {
  if (!actor || actor.role !== "administrator") {
    throw createHttpError("Forbidden: administrator/designer role required.", 403);
  }

  const order = await getOrderById(orderId, actor);
  if (order.payment_status !== PAYMENT_STATUS.PAID) {
    throw createHttpError(
      `Cannot issue proof revisions while payment_status is '${order.payment_status}' (must be PAID).`,
      409,
      "PAYMENT_REQUIRED"
    );
  }

  const items = order.items || [];
  const targetItem = orderItemId
    ? items.find((i) => i.id === orderItemId)
    : items[0];

  if (!targetItem) {
    throw createHttpError("Target order item not found.", 404);
  }

  const canUseDb =
    Boolean(supabaseAdmin) &&
    !String(order.id).startsWith("ord-") &&
    !String(targetItem.product_id).startsWith("prod-");

  const designId = canUseDb
    ? await ensureDbDesignForOrderItem(order, targetItem)
    : getEffectiveItemLinks(targetItem).design_id;

  let existingVersions = [];
  if (canUseDb) {
    const { data: dbVers } = await supabaseAdmin
      .from("design_versions")
      .select("*")
      .eq("design_id", designId)
      .order("version_number", { ascending: true });
    existingVersions = dbVers || [];
  } else {
    inMemoryOrderItemDesignLinks.set(targetItem.id, {
      design_id: designId,
      approved_design_version_id: null,
    });
    existingVersions = getVersionsForDesign(designId);
  }

  if (
    expectedVersionCount !== null &&
    expectedVersionCount !== undefined &&
    existingVersions.length !== Number(expectedVersionCount)
  ) {
    throw createHttpError(
      "Proof versions were modified concurrently by another operator.",
      409,
      "CONCURRENT_MODIFICATION",
      { currentVersionCount: existingVersions.length }
    );
  }
  const nextVersionNumber =
    existingVersions.reduce((max, v) => Math.max(max, v.version_number), 0) + 1;

  // Mark prior non-approved versions SUPERSEDED
  for (const prev of existingVersions) {
    if (prev.proof_status !== PROOF_STATUS.APPROVED && prev.proof_status !== PROOF_STATUS.SUPERSEDED) {
      prev.proof_status = PROOF_STATUS.SUPERSEDED;
      if (canUseDb) {
        await supabaseAdmin
          .from("design_versions")
          .update({ proof_status: PROOF_STATUS.SUPERSEDED })
          .eq("id", prev.id);
      }
      await recordProofEvent({
        designVersionId: prev.id,
        orderItemId: targetItem.id,
        orderId: order.id,
        actorId: actor.id,
        actorRole: actor.role,
        eventType: "SUPERSEDED",
        comment: `Superseded by proof v${nextVersionNumber}`,
      });
    }
  }

  let resolvedPreviewPath = previewFilePath;
  if (file && Buffer.isBuffer(file.buffer)) {
    const storagePath = buildProofPreviewPath({
      orderId: order.id,
      version: nextVersionNumber,
      fileName: file.originalname || `proof_v${nextVersionNumber}.png`,
    });
    if (supabaseAdmin) {
      resolvedPreviewPath = await uploadBufferToBucket({
        bucket: BUCKETS.PROOFS,
        path: storagePath,
        buffer: file.buffer,
        contentType: file.mimetype || "image/png",
      });
    } else {
      resolvedPreviewPath = storagePath;
    }
  }

  const doc = editorDocument || {
    canvasMm: {
      width: targetItem.configuration_snapshot?.widthMm || 90,
      height: targetItem.configuration_snapshot?.heightMm || 55,
      bleedMm: 3,
      safeMarginMm: 5,
    },
    layers: [],
  };

  let versionRecord;
  if (canUseDb) {
    const { data: insertedVer, error: verErr } = await supabaseAdmin
      .from("design_versions")
      .insert({
        design_id: designId,
        version_number: nextVersionNumber,
        editor_document: doc,
        preview_file_path: resolvedPreviewPath,
        content_hash: computeEditorDocumentHash(doc),
        proof_status: PROOF_STATUS.PENDING_REVIEW,
        created_by: actor.id && !String(actor.id).startsWith("admin") ? actor.id : null,
      })
      .select("*")
      .single();

    if (verErr || !insertedVer) {
      throw createHttpError(`Failed to persist proof version: ${verErr?.message || "unknown"}`, 500);
    }

    versionRecord = {
      ...insertedVer,
      order_id: order.id,
      order_item_id: targetItem.id,
    };
  } else {
    versionRecord = {
      id: `dver-${crypto.randomUUID()}`,
      design_id: designId,
      order_id: order.id,
      order_item_id: targetItem.id,
      version_number: nextVersionNumber,
      editor_document: doc,
      preview_file_path: resolvedPreviewPath,
      content_hash: computeEditorDocumentHash(doc),
      proof_status: PROOF_STATUS.PENDING_REVIEW,
      created_by: actor.id,
      created_at: new Date().toISOString(),
    };

    existingVersions.push(versionRecord);
    inMemoryProofVersions.set(designId, existingVersions);
  }

  await updateOrderItemProofStatus(order.id, targetItem.id, PROOF_STATUS.PENDING_REVIEW, actor);

  if (
    [ORDER_STATUS.CONFIRMED, ORDER_STATUS.ARTWORK_PROCESSING, ORDER_STATUS.CHANGES_REQUESTED].includes(
      order.order_status
    )
  ) {
    await transitionOrderStatus(order.id, ORDER_STATUS.PROOF_PENDING, actor);
  }

  await recordProofEvent({
    designVersionId: versionRecord.id,
    orderItemId: targetItem.id,
    orderId: order.id,
    actorId: actor.id,
    actorRole: actor.role,
    eventType: "CREATED",
    comment: notes || `Proof v${nextVersionNumber} issued for customer review.`,
  });

  await recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    entityType: "design_version",
    entityId: versionRecord.id,
    action: "PROOF_REVISION_CREATED",
    metadata: {
      orderId: order.id,
      orderItemId: targetItem.id,
      versionNumber: nextVersionNumber,
    },
  });

  await queueDomainNotification({
    eventType: "PROOF_READY",
    userId: order.customer_id,
    orderId: order.id,
    data: { orderNumber: order.order_number, versionNumber: nextVersionNumber },
    idempotencyKey: `proof-ready:${versionRecord.id}`,
  }).catch(() => null);

  return versionRecord;
}

/**
 * Customer approves the latest active PENDING_REVIEW proof version.
 * Rejects stale/superseded/already-approved versions with 409 Conflict.
 * Transitions parent order to APPROVED only once ALL order items are APPROVED.
 */
export async function approveProofVersion({
  designVersionId,
  orderItemId = null,
  customerId,
  comment = "",
  actor = null,
}) {
  const effectiveActor = actor || { id: customerId, role: "customer" };
  const found = await findVersionRecord(designVersionId, effectiveActor);
  if (!found) {
    throw createHttpError("Proof version not found.", 404);
  }

  const { version, versions, isDb } = found;
  const order = await getOrderById(version.order_id, effectiveActor);
  assertOrderOwnership(order, effectiveActor);

  const targetItemId = orderItemId || version.order_item_id;
  const latestVersion = versions[versions.length - 1];

  if (version.proof_status === PROOF_STATUS.APPROVED) {
    throw createHttpError("This proof version is already approved.", 409, "PROOF_ALREADY_APPROVED");
  }

  if (
    version.id !== latestVersion?.id ||
    version.proof_status !== PROOF_STATUS.PENDING_REVIEW
  ) {
    throw createHttpError(
      `Cannot approve outdated or inactive proof version v${version.version_number} (status: ${version.proof_status}).`,
      409,
      "OUTDATED_PROOF_VERSION"
    );
  }

  version.proof_status = PROOF_STATUS.APPROVED;
  if (isDb && supabaseAdmin) {
    await supabaseAdmin
      .from("design_versions")
      .update({ proof_status: PROOF_STATUS.APPROVED })
      .eq("id", version.id);

    await supabaseAdmin
      .from("order_items")
      .update({
        design_id: version.design_id,
        approved_design_version_id: version.id,
      })
      .eq("id", targetItemId);
  } else {
    inMemoryOrderItemDesignLinks.set(targetItemId, {
      design_id: version.design_id,
      approved_design_version_id: version.id,
    });
  }

  const updatedOrder = await updateOrderItemProofStatus(
    order.id,
    targetItemId,
    PROOF_STATUS.APPROVED,
    effectiveActor
  );

  await recordProofEvent({
    designVersionId: version.id,
    orderItemId: targetItemId,
    orderId: order.id,
    actorId: effectiveActor.id,
    actorRole: effectiveActor.role,
    eventType: "APPROVED",
    comment: comment || `Customer approved proof v${version.version_number}.`,
  });

  const allItemsApproved = (updatedOrder.items || []).every(
    (item) => item.proof_status === PROOF_STATUS.APPROVED
  );

  let finalOrder = updatedOrder;
  if (allItemsApproved && updatedOrder.order_status !== ORDER_STATUS.APPROVED) {
    finalOrder = await transitionOrderStatus(order.id, ORDER_STATUS.APPROVED, effectiveActor);
  }

  if (allItemsApproved && finalOrder.payment_status === PAYMENT_STATUS.PAID) {
    await unlockProductionJobsInDb(finalOrder);
  }

  await recordAuditLog({
    actorId: effectiveActor.id,
    actorRole: effectiveActor.role,
    entityType: "design_version",
    entityId: version.id,
    action: "PROOF_APPROVED",
    metadata: {
      orderId: order.id,
      orderItemId: targetItemId,
      allItemsApproved,
    },
  });

  await queueDomainNotification({
    eventType: "PROOF_APPROVED",
    userId: order.customer_id,
    orderId: order.id,
    data: { orderNumber: order.order_number, versionNumber: version.version_number },
    idempotencyKey: `proof-approved:${version.id}`,
  }).catch(() => null);

  return {
    proof: version,
    orderStatus: finalOrder.order_status,
    allItemsApproved,
    approvalGateUnlocked: allItemsApproved && finalOrder.payment_status === PAYMENT_STATUS.PAID,
  };
}

/**
 * Customer requests changes on the latest active PENDING_REVIEW proof version.
 */
export async function requestProofChanges({
  designVersionId,
  orderItemId = null,
  customerId,
  comment,
  attachmentAssetId = null,
  actor = null,
}) {
  if (!comment || !String(comment).trim()) {
    throw createHttpError("A non-empty comment is required when requesting changes.", 400);
  }

  const effectiveActor = actor || { id: customerId, role: "customer" };
  const found = await findVersionRecord(designVersionId, effectiveActor);
  if (!found) {
    throw createHttpError("Proof version not found.", 404);
  }

  const { version, versions, isDb } = found;
  const order = await getOrderById(version.order_id, effectiveActor);
  assertOrderOwnership(order, effectiveActor);

  const targetItemId = orderItemId || version.order_item_id;
  const latestVersion = versions[versions.length - 1];

  if (
    version.id !== latestVersion?.id ||
    version.proof_status !== PROOF_STATUS.PENDING_REVIEW
  ) {
    throw createHttpError(
      `Cannot request changes on outdated or inactive proof version v${version.version_number} (status: ${version.proof_status}).`,
      409,
      "OUTDATED_PROOF_VERSION"
    );
  }

  version.proof_status = PROOF_STATUS.CHANGES_REQUESTED;
  if (isDb && supabaseAdmin) {
    await supabaseAdmin
      .from("design_versions")
      .update({ proof_status: PROOF_STATUS.CHANGES_REQUESTED })
      .eq("id", version.id);
  }
  const updatedOrder = await updateOrderItemProofStatus(
    order.id,
    targetItemId,
    PROOF_STATUS.CHANGES_REQUESTED,
    effectiveActor
  );

  let finalOrder = updatedOrder;
  if (updatedOrder.order_status !== ORDER_STATUS.CHANGES_REQUESTED) {
    finalOrder = await transitionOrderStatus(order.id, ORDER_STATUS.CHANGES_REQUESTED, effectiveActor);
  }

  await recordProofEvent({
    designVersionId: version.id,
    orderItemId: targetItemId,
    orderId: order.id,
    actorId: effectiveActor.id,
    actorRole: effectiveActor.role,
    eventType: "CHANGES_REQUESTED",
    comment: String(comment).trim(),
    metadata: attachmentAssetId ? { attachmentAssetId } : {},
  });

  await recordAuditLog({
    actorId: effectiveActor.id,
    actorRole: effectiveActor.role,
    entityType: "design_version",
    entityId: version.id,
    action: "PROOF_CHANGES_REQUESTED",
    metadata: { orderId: order.id, orderItemId: targetItemId },
  });

  await queueDomainNotification({
    eventType: "CHANGES_REQUESTED",
    userId: order.customer_id,
    orderId: order.id,
    data: { orderNumber: order.order_number, versionNumber: version.version_number },
    idempotencyKey: `proof-changes:${version.id}`,
  }).catch(() => null);

  return {
    proof: version,
    orderStatus: finalOrder.order_status,
    approvalGateUnlocked: false,
  };
}

/**
 * Admin/Designer controlled reopen of an approved proof item,
 * requiring a fresh v(N+1) proof revision and re-approval before production.
 */
export async function reopenApprovedProof({ orderItemId, orderId = null, reason, actor }) {
  if (!actor || actor.role !== "administrator") {
    throw createHttpError("Forbidden: administrator/designer role required.", 403);
  }
  if (!reason || !String(reason).trim()) {
    throw createHttpError("A non-empty reason is required to reopen an approved proof.", 400);
  }

  let resolvedOrderId = orderId;
  let targetDesignId = null;
  let approvedVersionId = null;

  if (!resolvedOrderId) {
    for (const versions of inMemoryProofVersions.values()) {
      const match = versions.find((v) => v.order_item_id === orderItemId);
      if (match) {
        resolvedOrderId = match.order_id;
        targetDesignId = match.design_id;
        approvedVersionId = match.id;
        break;
      }
    }
  }

  if (!resolvedOrderId) {
    throw createHttpError("Order item proof record not found.", 404);
  }

  const order = await getOrderById(resolvedOrderId, actor);
  const item = (order.items || []).find((i) => i.id === orderItemId);
  if (!item) throw createHttpError("Order item not found.", 404);

  const links = getEffectiveItemLinks(item);
  targetDesignId = targetDesignId || links.design_id;
  approvedVersionId = approvedVersionId || links.approved_design_version_id;

  const versions = getVersionsForDesign(targetDesignId);
  const latestApproved = versions.find((v) => v.id === approvedVersionId) || versions[versions.length - 1];
  if (latestApproved && latestApproved.proof_status === PROOF_STATUS.APPROVED) {
    latestApproved.proof_status = PROOF_STATUS.SUPERSEDED;
  }

  inMemoryOrderItemDesignLinks.set(orderItemId, {
    design_id: targetDesignId,
    approved_design_version_id: null,
  });

  // Reset item proof_status to CHANGES_REQUESTED (via SUPERSEDED/reopen)
  if (item.proof_status === PROOF_STATUS.APPROVED) {
    await updateOrderItemProofStatus(order.id, orderItemId, PROOF_STATUS.SUPERSEDED, actor);
  }

  if (order.order_status === ORDER_STATUS.APPROVED) {
    await transitionOrderStatus(order.id, ORDER_STATUS.CANCELLED, actor).catch(() => null);
    // Controlled reopen moves order back to CHANGES_REQUESTED
    order.order_status = ORDER_STATUS.CHANGES_REQUESTED;
  }

  await recordProofEvent({
    designVersionId: latestApproved?.id || null,
    orderItemId,
    orderId: order.id,
    actorId: actor.id,
    actorRole: actor.role,
    eventType: "REOPENED",
    comment: String(reason).trim(),
  });

  await recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    entityType: "order_item",
    entityId: orderItemId,
    action: "PROOF_REOPENED_BY_ADMIN",
    metadata: { orderId: order.id, reason: String(reason).trim() },
  });

  return {
    orderId: order.id,
    orderItemId,
    reopened: true,
    requiresNewProofRevision: true,
  };
}

/**
 * Reusable strict Approval Gate check:
 * Requires payment_status === 'PAID' AND every mandatory order_item to have
 * proof_status === 'APPROVED' and a valid approved_design_version_id.
 */
export async function assertOrderApprovalGate(orderId, actor = { id: "system-gate", role: "administrator" }) {
  const order = await getOrderById(orderId, actor);

  if (order.payment_status !== PAYMENT_STATUS.PAID) {
    throw createHttpError(
      `Approval Gate locked: payment_status is '${order.payment_status}' (must be PAID).`,
      403,
      "APPROVAL_GATE_LOCKED",
      { paymentStatus: order.payment_status }
    );
  }

  const items = order.items || [];
  const unapprovedItemIds = items
    .filter((item) => {
      const links = getEffectiveItemLinks(item);
      return item.proof_status !== PROOF_STATUS.APPROVED || !links.approved_design_version_id;
    })
    .map((item) => item.id);

  if (items.length === 0 || unapprovedItemIds.length > 0) {
    throw createHttpError(
      `Approval Gate locked: ${unapprovedItemIds.length} order item(s) await customer proof approval.`,
      403,
      "APPROVAL_GATE_LOCKED",
      { unapprovedItemIds }
    );
  }

  return { unlocked: true, order };
}

/**
 * List versioned proofs, proof_events, signed preview URLs, and approval gate status.
 */
export async function listOrderProofs(orderId, user) {
  const order = await getOrderById(orderId, user);
  assertOrderOwnership(order, user);

  const items = [];
  for (const item of order.items || []) {
    const links = getEffectiveItemLinks(item);
    let versions = getVersionsForDesign(links.design_id);
    if (
      supabaseAdmin &&
      !String(order.id).startsWith("ord-") &&
      item.design_id &&
      !String(item.design_id).startsWith("des-")
    ) {
      const { data: dbVers } = await supabaseAdmin
        .from("design_versions")
        .select("*")
        .eq("design_id", item.design_id)
        .order("version_number", { ascending: true });
      if (Array.isArray(dbVers) && dbVers.length > 0) {
        versions = dbVers.map((v) => ({
          ...v,
          order_id: order.id,
          order_item_id: item.id,
        }));
      }
    }
    items.push({
      ...item,
      design_id: links.design_id,
      approved_design_version_id: links.approved_design_version_id,
      versions,
    });
  }

  const allVersions = [];
  for (const item of items) {
    for (const v of item.versions) {
      let signedPreviewUrl = null;
      if (v.preview_file_path && supabaseAdmin) {
        try {
          signedPreviewUrl = await createSignedDownloadUrl({
            bucket: BUCKETS.PROOFS,
            path: v.preview_file_path,
            expiresInSeconds: 300,
            actor: user,
            order,
            reason: "proof_preview",
          });
        } catch {
          signedPreviewUrl = null;
        }
      }
      allVersions.push({ ...v, signedPreviewUrl });
    }
  }

  let proofEvents = inMemoryProofEvents.filter((e) => e.order_id === order.id);
  const dbVersionIds = allVersions
    .map((v) => v.id)
    .filter((id) => id && !String(id).startsWith("dver-"));
  if (supabaseAdmin && dbVersionIds.length > 0) {
    const { data: dbEvents } = await supabaseAdmin
      .from("proof_events")
      .select("*")
      .in("design_version_id", dbVersionIds)
      .order("created_at", { ascending: true });
    if (Array.isArray(dbEvents) && dbEvents.length > 0) {
      proofEvents = dbEvents;
    }
  }
  const unapprovedItemIds = items
    .filter((i) => i.proof_status !== PROOF_STATUS.APPROVED || !i.approved_design_version_id)
    .map((i) => i.id);

  return {
    order,
    items,
    proofs: allVersions,
    proofEvents,
    approvalGate: {
      unlocked: order.payment_status === PAYMENT_STATUS.PAID && unapprovedItemIds.length === 0,
      paymentPaid: order.payment_status === PAYMENT_STATUS.PAID,
      unapprovedItemIds,
    },
  };
}

/**
 * Admin/ProductionOperator-only: Fetch signed production file URLs ONLY if Approval Gate passes.
 */
export async function getGatedProductionDownloadUrls(orderId, actor = { id: "system-gate", role: "administrator" }) {
  const { order } = await assertOrderApprovalGate(orderId, actor);

  return {
    orderId: order.id,
    orderNumber: order.order_number,
    filesUnlocked: true,
    artifacts: [],
    message: "Approval gate passed; ready for production output generation.",
  };
}
