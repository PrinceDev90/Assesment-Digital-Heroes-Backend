import { requireSupabaseAdmin } from "../db/supabase.js";
import { getAllDivisions } from "./catalogService.js";
import {
  getInMemoryOrderRaw,
  listInMemoryOrdersRaw,
  setInMemoryOrderStatusRaw,
} from "./orderService.js";
import { ORDER_STATUS, PROOF_STATUS } from "./orderStateMachine.js";
import { canUnlockProductionFiles } from "./proofService.js";

export const PIPELINE_STAGES = [
  "QUOTE",
  "ORDER",
  "ARTWORK",
  "PROOF",
  "PRODUCTION",
  "COMPLETED",
];

const STAGE_TO_ORDER_STATUSES = {
  QUOTE: [ORDER_STATUS.DRAFT],
  ORDER: [ORDER_STATUS.PENDING_PAYMENT],
  ARTWORK: [ORDER_STATUS.CONFIRMED, ORDER_STATUS.ARTWORK_PROCESSING],
  PROOF: [ORDER_STATUS.PROOF_PENDING, ORDER_STATUS.CHANGES_REQUESTED],
  PRODUCTION: [
    ORDER_STATUS.APPROVED,
    ORDER_STATUS.PRODUCTION_QUEUED,
    ORDER_STATUS.IN_PRODUCTION,
    ORDER_STATUS.QUALITY_CHECK,
  ],
  COMPLETED: [ORDER_STATUS.COMPLETED],
};

function mapOrderStatusToStage(orderStatus) {
  switch (orderStatus) {
    case ORDER_STATUS.DRAFT:
      return "QUOTE";
    case ORDER_STATUS.PENDING_PAYMENT:
      return "ORDER";
    case ORDER_STATUS.CONFIRMED:
    case ORDER_STATUS.ARTWORK_PROCESSING:
      return "ARTWORK";
    case ORDER_STATUS.PROOF_PENDING:
    case ORDER_STATUS.CHANGES_REQUESTED:
      return "PROOF";
    case ORDER_STATUS.APPROVED:
    case ORDER_STATUS.PRODUCTION_QUEUED:
    case ORDER_STATUS.IN_PRODUCTION:
    case ORDER_STATUS.QUALITY_CHECK:
      return "PRODUCTION";
    case ORDER_STATUS.COMPLETED:
      return "COMPLETED";
    default:
      return "ORDER";
  }
}

function mapStageToOrderStatus(stage) {
  switch (stage) {
    case "QUOTE":
      return ORDER_STATUS.DRAFT;
    case "ORDER":
      return ORDER_STATUS.PENDING_PAYMENT;
    case "ARTWORK":
      return ORDER_STATUS.CONFIRMED;
    case "PROOF":
      return ORDER_STATUS.PROOF_PENDING;
    case "PRODUCTION":
      return ORDER_STATUS.IN_PRODUCTION;
    case "COMPLETED":
      return ORDER_STATUS.COMPLETED;
    default:
      return ORDER_STATUS.PENDING_PAYMENT;
  }
}

function normalizeAdminOrderRow(order) {
  const rawItems = Array.isArray(order.order_items) ? order.order_items : [];
  const normalizedItems = rawItems.map((item) => {
    const cfg = item.configuration_snapshot || {};
    const pricing = item.pricing_snapshot || {};
    const dv = item.design_versions || null;
    const proofStatus =
      dv?.proof_status || pricing.proof_status || PROOF_STATUS.NOT_CREATED;
    const qty = Number(item.quantity ?? cfg.quantity ?? 1);
    const subtotalExVat = Number(
      pricing.subtotalExVat ?? pricing.subtotal_ex_vat ?? order.subtotal ?? 0
    );
    const vatAmount = Number(
      pricing.vatAmount ?? pricing.vat_amount ?? order.tax ?? 0
    );
    const totalIncVat = Number(
      pricing.totalIncVat ?? pricing.total_inc_vat ?? order.grand_total ?? 0
    );

    return {
      ...item,
      quantity: qty,
      width_mm: Number(cfg.widthMm ?? cfg.width_mm ?? 0),
      height_mm: Number(cfg.heightMm ?? cfg.height_mm ?? 0),
      orientation: cfg.orientation || "Landscape",
      material_id: cfg.materialId || cfg.material_id || "",
      material_name: cfg.materialName || cfg.material_name || "",
      finish_id: cfg.finishId || cfg.finish_id || "",
      finish_name: cfg.finishName || cfg.finish_name || "",
      unit_ex_vat: Number(
        pricing.unitExVat ??
          pricing.unit_ex_vat ??
          (qty > 0 ? subtotalExVat / qty : 0)
      ),
      discount_label: pricing.discountLabel || pricing.discount_label || "Standard",
      discount_amount: Number(
        pricing.discountAmount ?? pricing.discount_amount ?? order.discount ?? 0
      ),
      subtotal_ex_vat: subtotalExVat,
      vat_amount: vatAmount,
      total_inc_vat: totalIncVat,
      proof_status: proofStatus,
    };
  });

  const firstItem = normalizedItems[0];
  const divisionSlug =
    firstItem?.products?.product_divisions?.slug ||
    firstItem?.pricing_snapshot?.divisionId ||
    firstItem?.configuration_snapshot?.divisionId ||
    "";
  const productTitle =
    firstItem?.products?.name ||
    firstItem?.pricing_snapshot?.divisionName ||
    firstItem?.configuration_snapshot?.productTitle ||
    order.order_number ||
    "Custom Print Job";
  const stage = mapOrderStatusToStage(order.order_status);
  const allItemsApproved =
    normalizedItems.length > 0 &&
    normalizedItems.every((it) => it.proof_status === PROOF_STATUS.APPROVED);
  const filesUnlocked = Boolean(
    (Array.isArray(order.production_jobs) &&
      order.production_jobs.some((j) => j.files_unlocked)) ||
      (order.payment_status === "PAID" && allItemsApproved)
  );
  const outputFolder =
    order.production_jobs?.[0]?.output_folder ||
    `${order.order_number || order.id}_${divisionSlug || "print"}_${String(order.created_at || new Date().toISOString()).slice(0, 10)}_Output`;
  const sourceVersions =
    Array.isArray(order._designVersions) && order._designVersions.length > 0
      ? order._designVersions
      : rawItems.filter((it) => it.design_versions).map((it) => it.design_versions);
  const proofVersions = sourceVersions.map((dv) => ({
    id: dv.id,
    version: dv.version_number ? `v${dv.version_number}` : "v1",
    version_number: dv.version_number || 1,
    status: dv.proof_status,
    proof_status: dv.proof_status,
    preview_file_path: dv.preview_file_path || null,
    created_at: dv.created_at,
  }));

  const normalized = {
    ...order,
    division_id: divisionSlug,
    product_title: productTitle,
    stage,
    files_unlocked: filesUnlocked,
    output_folder: outputFolder,
    profiles: order.profiles
      ? {
          id: order.profiles.id,
          name: order.profiles.full_name || order.profiles.name || "",
          company: order.profiles.company || "",
          email: order.profiles.email || "",
        }
      : null,
    items: normalizedItems,
    order_items: normalizedItems,
    proof_versions: proofVersions,
  };

  return {
    ...normalized,
    readyForProduction: canUnlockProductionFiles(normalized, proofVersions),
  };
}

/**
 * Search and filter orders for Administrator console.
 */
export async function listAdminJobs({
  stage = "ALL",
  divisionId = "ALL",
  customerId = "ALL",
  dateFrom = "",
  dateTo = "",
  search = "",
  archivedOnly = false,
} = {}) {
  const admin = requireSupabaseAdmin();

  let query = admin
    .from("orders")
    .select(
      `
      *,
      profiles(id, full_name, company, email),
      order_items(
        *,
        products(id, slug, name, division_id, product_divisions(id, slug, name)),
        design_versions:approved_design_version_id(id, version_number, proof_status, preview_file_path, created_at)
      ),
      production_jobs(id, status, files_unlocked, output_folder)
    `
    )
    .order("created_at", { ascending: false });

  const stageStatuses = archivedOnly
    ? [ORDER_STATUS.COMPLETED]
    : stage && stage !== "ALL"
      ? STAGE_TO_ORDER_STATUSES[stage] || [mapStageToOrderStatus(stage)]
      : null;

  if (stageStatuses) {
    query =
      stageStatuses.length === 1
        ? query.eq("order_status", stageStatuses[0])
        : query.in("order_status", stageStatuses);
  }

  if (customerId && customerId !== "ALL") {
    query = query.eq("customer_id", customerId);
  }

  if (dateFrom) {
    query = query.gte("created_at", `${dateFrom}T00:00:00Z`);
  }

  if (dateTo) {
    query = query.lte("created_at", `${dateTo}T23:59:59Z`);
  }

  const { data, error } = await query;
  if (error) throw new Error(error.message);

  // Merge in-memory orders (e.g., ord-* created when catalog products are in-memory)
  const memRaw = listInMemoryOrdersRaw().filter((o) => {
    if (stageStatuses && !stageStatuses.includes(o.order_status)) {
      return false;
    }
    if (customerId && customerId !== "ALL" && o.customer_id !== customerId) return false;
    if (dateFrom && o.created_at < `${dateFrom}T00:00:00Z`) return false;
    if (dateTo && o.created_at > `${dateTo}T23:59:59Z`) return false;
    return true;
  });

  // Hydrate profiles for any in-memory orders missing profile info
  const missingCustomerIds = Array.from(
    new Set(memRaw.map((o) => o.customer_id).filter(Boolean))
  );
  const profileMap = new Map();
  if (missingCustomerIds.length > 0 && admin) {
    const { data: profs } = await admin
      .from("profiles")
      .select("id, full_name, company, email")
      .in("id", missingCustomerIds);
    for (const p of profs || []) {
      profileMap.set(p.id, p);
    }
  }

  // Batch-fetch all design_versions for DB orders so Admin sees PENDING_REVIEW / CHANGES_REQUESTED / APPROVED
  const allDesignIds = Array.from(
    new Set(
      (data || []).flatMap((o) =>
        (o.order_items || []).map((it) => it.design_id).filter(Boolean)
      )
    )
  );
  const versionsByDesignId = new Map();
  if (allDesignIds.length > 0 && admin) {
    const { data: dvRows } = await admin
      .from("design_versions")
      .select("id, design_id, version_number, proof_status, preview_file_path, created_at")
      .in("design_id", allDesignIds)
      .order("version_number", { ascending: true });
    for (const dv of dvRows || []) {
      const list = versionsByDesignId.get(dv.design_id) || [];
      list.push(dv);
      versionsByDesignId.set(dv.design_id, list);
    }
  }

  const combinedRaw = [
    ...(data || []).map((o) => ({
      ...o,
      _designVersions: (o.order_items || []).flatMap(
        (it) => versionsByDesignId.get(it.design_id) || []
      ),
    })),
    ...memRaw.map((o) => ({
      ...o,
      profiles: o.profiles || profileMap.get(o.customer_id) || null,
    })),
  ];

  let jobs = combinedRaw
    .map(normalizeAdminOrderRow)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

  if (divisionId && divisionId !== "ALL") {
    jobs = jobs.filter((j) => j.division_id === divisionId);
  }

  if (search && search.trim()) {
    const q = search.trim().toLowerCase();
    jobs = jobs.filter(
      (j) =>
        String(j.id).toLowerCase().includes(q) ||
        String(j.order_number || "").toLowerCase().includes(q) ||
        String(j.product_title || "").toLowerCase().includes(q) ||
        String(j.profiles?.name || "").toLowerCase().includes(q) ||
        String(j.profiles?.company || "").toLowerCase().includes(q)
    );
  }

  return jobs;
}

/**
 * Advance or transition an order's pipeline stage.
 * Strictly blocks PRODUCTION / COMPLETED unless proof approval gate passes (403).
 */
export async function transitionOrderStage(orderId, targetStage) {
  if (!PIPELINE_STAGES.includes(targetStage)) {
    const err = new Error(
      `Invalid stage '${targetStage}'. Allowed: ${PIPELINE_STAGES.join(", ")}.`
    );
    err.statusCode = 400;
    throw err;
  }

  if (String(orderId).startsWith("ord-")) {
    const memOrder = getInMemoryOrderRaw(orderId);
    if (!memOrder) {
      const err = new Error("Order not found.");
      err.statusCode = 404;
      throw err;
    }
    const normalizedMem = normalizeAdminOrderRow(memOrder);
    if (
      (targetStage === "PRODUCTION" || targetStage === "COMPLETED") &&
      !canUnlockProductionFiles(normalizedMem, normalizedMem.proof_versions || [])
    ) {
      const err = new Error(
        `Cannot advance ${orderId} to ${targetStage}: customer proof approval and payment are required first.`
      );
      err.statusCode = 403;
      throw err;
    }
    const updatedMem = setInMemoryOrderStatusRaw(orderId, mapStageToOrderStatus(targetStage));
    return normalizeAdminOrderRow(updatedMem);
  }

  const admin = requireSupabaseAdmin();
  const { data: order, error: orderErr } = await admin
    .from("orders")
    .select(
      `
      *,
      order_items(
        *,
        design_versions:approved_design_version_id(id, version_number, proof_status)
      ),
      production_jobs(id, status, files_unlocked, output_folder)
    `
    )
    .eq("id", orderId)
    .maybeSingle();

  if (orderErr) throw new Error(orderErr.message);
  if (!order) {
    const err = new Error("Order not found.");
    err.statusCode = 404;
    throw err;
  }

  const normalized = normalizeAdminOrderRow(order);

  if (
    (targetStage === "PRODUCTION" || targetStage === "COMPLETED") &&
    !canUnlockProductionFiles(normalized, normalized.proof_versions || [])
  ) {
    const err = new Error(
      `Cannot advance ${orderId} to ${targetStage}: customer proof approval and payment are required first.`
    );
    err.statusCode = 403;
    throw err;
  }

  const targetStatus = mapStageToOrderStatus(targetStage);
  const { data: updated, error: updErr } = await admin
    .from("orders")
    .update({ order_status: targetStatus, updated_at: new Date().toISOString() })
    .eq("id", orderId)
    .select("*")
    .single();

  if (updErr) throw new Error(updErr.message);

  if (targetStage === "COMPLETED") {
    await admin
      .from("production_jobs")
      .update({ status: "COMPLETED", completed_at: new Date().toISOString() })
      .eq("order_id", orderId);
  }

  return normalizeAdminOrderRow({ ...order, ...updated });
}

/**
 * Compute summary analytics (order counts, GBP revenue ex-VAT & inc-VAT, division throughput).
 */
export async function getAdminAnalyticsSummary() {
  const admin = requireSupabaseAdmin();
  const divisions = await getAllDivisions();

  const { data: orders, error } = await admin
    .from("orders")
    .select(
      `
      id,
      order_status,
      payment_status,
      subtotal,
      tax,
      grand_total,
      order_items(
        id,
        configuration_snapshot,
        pricing_snapshot,
        products(division_id, product_divisions(slug, name)),
        design_versions:approved_design_version_id(proof_status)
      ),
      production_jobs(files_unlocked)
    `
    );

  if (error) throw new Error(error.message);
  const rows = [...(orders || []), ...listInMemoryOrdersRaw()].map(normalizeAdminOrderRow);

  let totalExVat = 0;
  let totalIncVat = 0;
  let unlockedCount = 0;
  let completedCount = 0;

  for (const o of rows) {
    if (canUnlockProductionFiles(o, o.proof_versions || []) || o.files_unlocked) {
      unlockedCount += 1;
    }
    if (o.stage === "COMPLETED") completedCount += 1;
    totalExVat += Number(o.subtotal || 0);
    totalIncVat += Number(o.grand_total || 0);
  }

  const divisionThroughput = divisions.map((d) => {
    const divOrders = rows.filter((r) => r.division_id === d.id);
    const revIncVat = divOrders.reduce(
      (sum, r) => sum + Number(r.grand_total || 0),
      0
    );
    return {
      divisionId: d.id,
      name: d.name,
      count: divOrders.length,
      revenueIncVat: Math.round((revIncVat + Number.EPSILON) * 100) / 100,
    };
  });

  return {
    currency: "GBP",
    totalOrders: rows.length,
    totalRevenueExVat: Math.round((totalExVat + Number.EPSILON) * 100) / 100,
    totalRevenueIncVat: Math.round((totalIncVat + Number.EPSILON) * 100) / 100,
    unlockedCount,
    completedCount,
    divisionThroughput,
  };
}
