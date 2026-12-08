import { requireSupabaseAdmin } from "../db/supabase.js";
import { getAllDivisions } from "./catalogService.js";
import { canUnlockProductionFiles } from "./proofService.js";

export const PIPELINE_STAGES = [
  "QUOTE",
  "ORDER",
  "ARTWORK",
  "PROOF",
  "PRODUCTION",
  "COMPLETED",
];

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
    .select("*, order_items(*), profiles(id, name, company, email), proof_versions(id, version, status)")
    .order("created_at", { ascending: false });

  if (archivedOnly) {
    query = query.eq("stage", "COMPLETED");
  } else if (stage && stage !== "ALL") {
    query = query.eq("stage", stage);
  }

  if (divisionId && divisionId !== "ALL") {
    query = query.eq("division_id", divisionId);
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

  let jobs = (data || []).map((order) => ({
    ...order,
    readyForProduction: canUnlockProductionFiles(order, order.proof_versions || []),
  }));

  if (search && search.trim()) {
    const q = search.trim().toLowerCase();
    jobs = jobs.filter(
      (j) =>
        j.id.toLowerCase().includes(q) ||
        j.product_title.toLowerCase().includes(q) ||
        (j.profiles?.name || "").toLowerCase().includes(q) ||
        (j.profiles?.company || "").toLowerCase().includes(q)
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
    const err = new Error(`Invalid stage '${targetStage}'. Allowed: ${PIPELINE_STAGES.join(", ")}.`);
    err.statusCode = 400;
    throw err;
  }

  const admin = requireSupabaseAdmin();
  const { data: order, error: orderErr } = await admin
    .from("orders")
    .select("*, proof_versions(*)")
    .eq("id", orderId)
    .maybeSingle();

  if (orderErr) throw new Error(orderErr.message);
  if (!order) {
    const err = new Error("Order not found.");
    err.statusCode = 404;
    throw err;
  }

  if (
    (targetStage === "PRODUCTION" || targetStage === "COMPLETED") &&
    !canUnlockProductionFiles(order, order.proof_versions || [])
  ) {
    const err = new Error(
      `Cannot advance ${orderId} to ${targetStage}: customer proof approval is required first.`
    );
    err.statusCode = 403;
    throw err;
  }

  const { data: updated, error: updErr } = await admin
    .from("orders")
    .update({ stage: targetStage, updated_at: new Date().toISOString() })
    .eq("id", orderId)
    .select("*")
    .single();

  if (updErr) throw new Error(updErr.message);
  return updated;
}

/**
 * Compute summary analytics (order counts, GBP revenue ex-VAT & inc-VAT, division throughput).
 */
export async function getAdminAnalyticsSummary() {
  const admin = requireSupabaseAdmin();
  const divisions = await getAllDivisions();

  const { data: orders, error } = await admin
    .from("orders")
    .select("id, division_id, stage, files_unlocked, order_items(subtotal_ex_vat, vat_amount, total_inc_vat), proof_versions(status)");

  if (error) throw new Error(error.message);
  const rows = orders || [];

  let totalExVat = 0;
  let totalIncVat = 0;
  let unlockedCount = 0;
  let completedCount = 0;

  for (const o of rows) {
    if (canUnlockProductionFiles(o, o.proof_versions || [])) unlockedCount += 1;
    if (o.stage === "COMPLETED") completedCount += 1;
    for (const item of o.order_items || []) {
      totalExVat += Number(item.subtotal_ex_vat || 0);
      totalIncVat += Number(item.total_inc_vat || 0);
    }
  }

  const divisionThroughput = divisions.map((d) => {
    const divOrders = rows.filter((r) => r.division_id === d.id);
    const revIncVat = divOrders.reduce(
      (sum, r) =>
        sum + (r.order_items || []).reduce((s, it) => s + Number(it.total_inc_vat || 0), 0),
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
