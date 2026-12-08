import crypto from "node:crypto";
import { supabaseAdmin } from "../db/supabase.js";
import { recordAuditLog } from "./auditService.js";

export const OUTBOX_STATUS = Object.freeze({
  PENDING: "PENDING",
  PROCESSING: "PROCESSING",
  COMPLETED: "COMPLETED",
  FAILED: "FAILED",
  DEAD_LETTER: "DEAD_LETTER",
});

export const JOB_TYPES = Object.freeze([
  "CSV_MERGE_BATCH",
  "GENERATE_PRINT_PDF_PNG",
  "ARTWORK_PREFLIGHT",
  "SEND_NOTIFICATION_EMAIL",
  "GENERATE_INVOICE_PDF",
  "EXPORT_BULK_REPORT",
]);

// In-memory store for local/offline mode & unit tests
const inMemoryOutbox = new Map();
const inMemoryJobEvents = [];

function createHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function normalizeDbOutboxRow(row) {
  if (!row) return null;
  const meta = row.payload?._outboxMeta || {};
  return {
    id: row.id,
    job_type: row.event_type,
    aggregate_type: row.aggregate_type,
    aggregate_id: row.aggregate_id,
    idempotency_key: meta.idempotency_key || `${row.aggregate_type}:${row.aggregate_id}:${row.event_type}`,
    payload: row.payload || {},
    status: row.status,
    retry_count: row.retry_count ?? 0,
    max_retries: row.max_retries ?? 3,
    dead_letter: Boolean(row.dead_letter || row.status === OUTBOX_STATUS.DEAD_LETTER),
    next_run_at: row.next_retry_at,
    locked_at: meta.locked_at || null,
    locked_by: meta.locked_by || null,
    error_message: row.error_log || null,
    created_at: row.created_at,
    completed_at: row.processed_at || null,
  };
}

/**
 * Enqueue an asynchronous job into `outbox_events` with strict `idempotencyKey` deduplication.
 * Duplicate active (PENDING/PROCESSING) or COMPLETED keys return `{ job, deduplicated: true }`.
 */
export async function enqueueOutboxJob({
  jobType,
  idempotencyKey,
  payload = {},
  aggregateType = "outbox_job",
  aggregateId = null,
  maxRetries = 3,
  runAt = null,
}) {
  if (!jobType || typeof jobType !== "string") {
    throw createHttpError("jobType is required.", 400);
  }
  if (!idempotencyKey || typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    throw createHttpError("idempotencyKey is required and must be a non-empty string.", 400);
  }

  const key = idempotencyKey.trim();
  const nextRunAt = runAt ? new Date(runAt).toISOString() : new Date().toISOString();

  // Check in-memory deduplication
  for (const existing of inMemoryOutbox.values()) {
    if (
      existing.idempotency_key === key &&
      [OUTBOX_STATUS.PENDING, OUTBOX_STATUS.PROCESSING, OUTBOX_STATUS.COMPLETED].includes(
        existing.status
      )
    ) {
      return { job: structuredClone(existing), deduplicated: true };
    }
  }

  const isEphemeralAggregate =
    String(aggregateId || "").startsWith("csvimp-") ||
    String(aggregateId || "").startsWith("pjob-") ||
    String(aggregateId || "").startsWith("njob-") ||
    String(aggregateId || "").startsWith("inv-") ||
    String(aggregateId || "").startsWith("ord-");

  if (supabaseAdmin && !isEphemeralAggregate) {
    const { data: existingRows } = await supabaseAdmin
      .from("outbox_events")
      .select("*")
      .eq("event_type", jobType)
      .eq("aggregate_id", String(aggregateId || key))
      .in("status", [OUTBOX_STATUS.PENDING, OUTBOX_STATUS.PROCESSING, OUTBOX_STATUS.COMPLETED])
      .limit(1);

    if (existingRows && existingRows.length > 0) {
      return { job: normalizeDbOutboxRow(existingRows[0]), deduplicated: true };
    }

    const { data: inserted, error } = await supabaseAdmin
      .from("outbox_events")
      .insert({
        aggregate_type: String(aggregateType),
        aggregate_id: String(aggregateId || key),
        event_type: jobType,
        payload: {
          ...(payload || {}),
          _outboxMeta: { idempotency_key: key, locked_at: null, locked_by: null },
        },
        status: OUTBOX_STATUS.PENDING,
        retry_count: 0,
        max_retries: Number(maxRetries) || 3,
        dead_letter: false,
        next_retry_at: nextRunAt,
      })
      .select("*")
      .single();

    if (!error && inserted) {
      return { job: normalizeDbOutboxRow(inserted), deduplicated: false };
    }
  }

  const jobId = `job-${crypto.randomUUID()}`;
  const job = {
    id: jobId,
    job_type: jobType,
    aggregate_type: aggregateType,
    aggregate_id: String(aggregateId || key),
    idempotency_key: key,
    payload: structuredClone(payload || {}),
    status: OUTBOX_STATUS.PENDING,
    retry_count: 0,
    max_retries: Number(maxRetries) || 3,
    dead_letter: false,
    next_run_at: nextRunAt,
    locked_at: null,
    locked_by: null,
    error_message: null,
    result_summary: null,
    created_at: new Date().toISOString(),
    completed_at: null,
  };
  inMemoryOutbox.set(jobId, job);

  return { job: structuredClone(job), deduplicated: false };
}

/**
 * Atomically claim the next eligible outbox job (`PENDING` or `FAILED` with `next_run_at <= now()`).
 * Uses optimistic conditional UPDATE on Supabase and synchronous atomic lock in-memory so
 * concurrent workers never claim the same job.
 */
export async function claimNextOutboxJob(workerId = "worker-1") {
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  // Synchronous in-memory atomic claim (safe across concurrent async callers in Node event loop)
  const eligibleMem = Array.from(inMemoryOutbox.values())
    .filter(
      (j) =>
        (j.status === OUTBOX_STATUS.PENDING || j.status === OUTBOX_STATUS.FAILED) &&
        new Date(j.next_run_at).getTime() <= nowMs &&
        j.retry_count < j.max_retries
    )
    .sort((a, b) => new Date(a.next_run_at) - new Date(b.next_run_at));

  if (eligibleMem.length > 0) {
    const job = eligibleMem[0];
    job.status = OUTBOX_STATUS.PROCESSING;
    job.locked_by = workerId;
    job.locked_at = nowIso;
    job.retry_count += 1;
    return structuredClone(job);
  }

  if (supabaseAdmin) {
    const { data: candidates } = await supabaseAdmin
      .from("outbox_events")
      .select("*")
      .in("status", [OUTBOX_STATUS.PENDING, OUTBOX_STATUS.FAILED])
      .eq("dead_letter", false)
      .lte("next_retry_at", nowIso)
      .order("next_retry_at", { ascending: true })
      .limit(5);

    for (const candidate of candidates || []) {
      if ((candidate.retry_count ?? 0) >= (candidate.max_retries ?? 3)) continue;

      const { data: claimed, error } = await supabaseAdmin
        .from("outbox_events")
        .update({
          status: OUTBOX_STATUS.PROCESSING,
          retry_count: (candidate.retry_count ?? 0) + 1,
          payload: {
            ...(candidate.payload || {}),
            _outboxMeta: {
              ...(candidate.payload?._outboxMeta || {}),
              locked_at: nowIso,
              locked_by: workerId,
            },
          },
        })
        .eq("id", candidate.id)
        .eq("status", candidate.status)
        .eq("retry_count", candidate.retry_count)
        .select("*")
        .maybeSingle();

      if (!error && claimed) {
        return normalizeDbOutboxRow(claimed);
      }
    }
  }

  return null;
}

/**
 * Mark a claimed job COMPLETED, clear lock fields, and record completion in `job_events`.
 */
export async function completeOutboxJob(jobId, resultSummary = {}) {
  const completedAt = new Date().toISOString();

  inMemoryJobEvents.push({
    id: `jevt-${crypto.randomUUID()}`,
    job_id: jobId,
    event_type: "COMPLETED",
    detail: resultSummary || {},
    created_at: completedAt,
  });

  if (inMemoryOutbox.has(jobId)) {
    const job = inMemoryOutbox.get(jobId);
    job.status = OUTBOX_STATUS.COMPLETED;
    job.completed_at = completedAt;
    job.locked_at = null;
    job.locked_by = null;
    job.error_message = null;
    job.result_summary = resultSummary;
    return structuredClone(job);
  }

  if (supabaseAdmin) {
    const { data: existing } = await supabaseAdmin
      .from("outbox_events")
      .select("payload")
      .eq("id", jobId)
      .maybeSingle();

    const { data: updated, error } = await supabaseAdmin
      .from("outbox_events")
      .update({
        status: OUTBOX_STATUS.COMPLETED,
        processed_at: completedAt,
        error_log: null,
        payload: {
          ...(existing?.payload || {}),
          _outboxMeta: {
            ...(existing?.payload?._outboxMeta || {}),
            locked_at: null,
            locked_by: null,
            result_summary: resultSummary,
          },
        },
      })
      .eq("id", jobId)
      .select("*")
      .single();

    if (!error && updated) {
      return normalizeDbOutboxRow(updated);
    }
  }

  return null;
}

/**
 * Record job failure: schedule exponential backoff (`2^retry_count * 15s`) if retries remain,
 * or transition to `DEAD_LETTER` when `retry_count >= max_retries`.
 */
export async function failOutboxJob(jobId, errorInput) {
  const errorMessage =
    errorInput instanceof Error ? errorInput.message : String(errorInput || "Job failed");
  const nowMs = Date.now();

  if (inMemoryOutbox.has(jobId)) {
    const job = inMemoryOutbox.get(jobId);
    const exhausted = job.retry_count >= job.max_retries;
    job.locked_at = null;
    job.locked_by = null;
    job.error_message = errorMessage;

    if (exhausted) {
      job.status = OUTBOX_STATUS.DEAD_LETTER;
      job.dead_letter = true;
    } else {
      const backoffSeconds = Math.pow(2, job.retry_count) * 15;
      job.status = OUTBOX_STATUS.FAILED;
      job.next_run_at = new Date(nowMs + backoffSeconds * 1000).toISOString();
    }

    inMemoryJobEvents.push({
      id: `jevt-${crypto.randomUUID()}`,
      job_id: jobId,
      event_type: exhausted ? "DEAD_LETTERED" : "FAILED_RETRY_SCHEDULED",
      detail: { errorMessage, retryCount: job.retry_count, nextRunAt: job.next_run_at },
      created_at: new Date().toISOString(),
    });

    return structuredClone(job);
  }

  if (supabaseAdmin) {
    const { data: existing } = await supabaseAdmin
      .from("outbox_events")
      .select("*")
      .eq("id", jobId)
      .maybeSingle();

    if (existing) {
      const exhausted = (existing.retry_count ?? 0) >= (existing.max_retries ?? 3);
      const backoffSeconds = Math.pow(2, existing.retry_count ?? 1) * 15;
      const nextRetryAt = new Date(nowMs + backoffSeconds * 1000).toISOString();

      const { data: updated } = await supabaseAdmin
        .from("outbox_events")
        .update({
          status: exhausted ? OUTBOX_STATUS.DEAD_LETTER : OUTBOX_STATUS.FAILED,
          dead_letter: exhausted,
          error_log: errorMessage,
          next_retry_at: exhausted ? existing.next_retry_at : nextRetryAt,
          payload: {
            ...(existing.payload || {}),
            _outboxMeta: {
              ...(existing.payload?._outboxMeta || {}),
              locked_at: null,
              locked_by: null,
            },
          },
        })
        .eq("id", jobId)
        .select("*")
        .single();

      return normalizeDbOutboxRow(updated);
    }
  }

  return null;
}

/**
 * Requeue a DEAD_LETTER (or FAILED) job back to PENDING (`retry_count = 0`, `next_run_at = now()`).
 */
export async function requeueDeadLetterJob(jobId, actor = null) {
  const nowIso = new Date().toISOString();

  if (inMemoryOutbox.has(jobId)) {
    const job = inMemoryOutbox.get(jobId);
    job.status = OUTBOX_STATUS.PENDING;
    job.dead_letter = false;
    job.retry_count = 0;
    job.next_run_at = nowIso;
    job.locked_at = null;
    job.locked_by = null;
    job.error_message = null;

    await recordAuditLog({
      actorId: actor?.id || null,
      actorRole: actor?.role || null,
      entityType: "outbox_event",
      entityId: jobId,
      action: "OUTBOX_DEAD_LETTER_REQUEUED",
      metadata: { jobType: job.job_type },
    });

    return structuredClone(job);
  }

  if (supabaseAdmin && !String(jobId).startsWith("job-")) {
    const { data: updated, error } = await supabaseAdmin
      .from("outbox_events")
      .update({
        status: OUTBOX_STATUS.PENDING,
        dead_letter: false,
        retry_count: 0,
        next_retry_at: nowIso,
        error_log: null,
      })
      .eq("id", jobId)
      .select("*")
      .maybeSingle();

    if (error) throw createHttpError(error.message, 400);
    if (!updated) throw createHttpError("Outbox job not found.", 404);

    await recordAuditLog({
      actorId: actor?.id || null,
      actorRole: actor?.role || null,
      entityType: "outbox_event",
      entityId: jobId,
      action: "OUTBOX_DEAD_LETTER_REQUEUED",
      metadata: { jobType: updated.event_type },
    });

    return normalizeDbOutboxRow(updated);
  }

  throw createHttpError("Outbox job not found.", 404);
}

/**
 * List outbox jobs with optional status/jobType filtering for Admin inspection.
 */
export async function listOutboxJobs({ status = null, jobType = null, limit = 50 } = {}) {
  const maxLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const results = [];

  if (supabaseAdmin) {
    let query = supabaseAdmin
      .from("outbox_events")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(maxLimit);

    if (status) query = query.eq("status", status);
    if (jobType) query = query.eq("event_type", jobType);

    const { data, error } = await query;
    if (!error && Array.isArray(data)) {
      for (const row of data) {
        results.push(normalizeDbOutboxRow(row));
      }
    }
  }

  for (const job of inMemoryOutbox.values()) {
    if (status && job.status !== status) continue;
    if (jobType && job.job_type !== jobType) continue;
    results.push(structuredClone(job));
  }

  return results
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, maxLimit);
}

export function getOutboxJobEvents(jobId = null) {
  return jobId
    ? inMemoryJobEvents.filter((e) => e.job_id === jobId)
    : [...inMemoryJobEvents];
}
