import crypto from "node:crypto";
import { supabaseAdmin } from "../db/supabase.js";
import { enqueueOutboxJob } from "./outboxService.js";

export const NOTIFICATION_CATALOG = Object.freeze({
  ORDER_CONFIRMED: {
    audience: "CUSTOMER",
    title: "Order Confirmed",
    subject: (d) => `Order ${d.orderNumber || d.orderId} Confirmed — Digital Heroes`,
    body: (d) =>
      `Your order ${d.orderNumber || d.orderId} has been confirmed. Our studio will prepare your print proof shortly.`,
  },
  PAYMENT_SUCCESSFUL: {
    audience: "CUSTOMER",
    title: "Payment Received",
    subject: (d) => `Payment Receipt for ${d.orderNumber || d.orderId} — Digital Heroes`,
    body: (d) =>
      `We received your payment of £${Number(d.grandTotal || 0).toFixed(2)} for order ${d.orderNumber || d.orderId}.`,
  },
  PROOF_READY: {
    audience: "CUSTOMER",
    title: "Proof Ready for Review",
    subject: (d) => `Proof v${d.versionNumber || 1} Ready for ${d.orderNumber || d.orderId}`,
    body: (d) =>
      `Proof revision v${d.versionNumber || 1} is ready for your review and approval in your Customer Portal.`,
  },
  CHANGES_REQUESTED: {
    audience: "CUSTOMER",
    title: "Proof Revision Requested",
    subject: (d) => `Revision Requested on ${d.orderNumber || d.orderId}`,
    body: (d) =>
      `Your change request for ${d.orderNumber || d.orderId} has been logged. Our design team is preparing a revised proof.`,
  },
  PROOF_APPROVED: {
    audience: "CUSTOMER",
    title: "Proof Approved — Production Unlocked",
    subject: (d) => `Proof Approved for ${d.orderNumber || d.orderId}`,
    body: (d) =>
      `Thank you for approving your proof for ${d.orderNumber || d.orderId}. Your job is now queued for production.`,
  },
  PRODUCTION_STARTED: {
    audience: "CUSTOMER",
    title: "In Production",
    subject: (d) => `Production Started for ${d.orderNumber || d.orderId}`,
    body: (d) => `Your order ${d.orderNumber || d.orderId} is now in active production.`,
  },
  ORDER_COMPLETED: {
    audience: "CUSTOMER",
    title: "Order Completed",
    subject: (d) => `Order ${d.orderNumber || d.orderId} Completed`,
    body: (d) => `Your order ${d.orderNumber || d.orderId} is complete and ready for dispatch.`,
  },
  ADMIN_NEW_ORDER: {
    audience: "ADMIN",
    title: "New Paid Order",
    subject: (d) => `[Admin] New Paid Order ${d.orderNumber || d.orderId}`,
    body: (d) =>
      `Order ${d.orderNumber || d.orderId} (£${Number(d.grandTotal || 0).toFixed(2)}) is paid and awaiting artwork/proof prep.`,
  },
  ADMIN_ARTWORK_ISSUE: {
    audience: "ADMIN",
    title: "Artwork Preflight Issue",
    subject: (d) => `[Admin] Artwork Issue on ${d.orderNumber || d.orderId}`,
    body: (d) => `Customer artwork on ${d.orderNumber || d.orderId} requires operator review.`,
  },
  ADMIN_PENDING_PROOF_ALERT: {
    audience: "ADMIN",
    title: "Pending Proof Alert",
    subject: (d) => `[Admin] Proof Awaiting Customer Review (${d.orderNumber || d.orderId})`,
    body: (d) => `Proof for ${d.orderNumber || d.orderId} is awaiting customer sign-off.`,
  },
  ADMIN_PRODUCTION_BACKLOG: {
    audience: "ADMIN",
    title: "Production Queue Alert",
    subject: (d) => `[Admin] Production Backlog Alert`,
    body: (d) => `Production queue requires operator attention.`,
  },
});

const inMemoryNotifications = new Map();
const inMemoryNotificationJobs = new Map();
const seenNotificationKeys = new Map();

function createHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * Persist in-app `notifications` + `notification_jobs` and enqueue idempotent
 * `SEND_NOTIFICATION_EMAIL` in `outbox_events` (never sending synchronously in HTTP calls).
 */
export async function queueDomainNotification({
  eventType,
  audience = null,
  userId = null,
  recipientEmail = "",
  orderId = null,
  data = {},
  idempotencyKey = null,
}) {
  const tpl = NOTIFICATION_CATALOG[eventType];
  if (!tpl) {
    throw createHttpError(`Unsupported notification eventType '${eventType}'.`, 400);
  }

  const dedupKey = idempotencyKey || `${eventType}:${orderId || userId || crypto.randomUUID()}`;
  if (seenNotificationKeys.has(dedupKey)) {
    return {
      ...seenNotificationKeys.get(dedupKey),
      deduplicated: true,
    };
  }

  const resolvedAudience = audience || tpl.audience;
  const title = tpl.title;
  const subject = tpl.subject({ ...data, orderId });
  const message = tpl.body({ ...data, orderId });
  const now = new Date().toISOString();

  const notificationId = `notif-${crypto.randomUUID()}`;
  const notification = {
    id: notificationId,
    user_id: userId,
    audience: resolvedAudience,
    event_type: eventType,
    title,
    message,
    metadata: { orderId, ...(data || {}) },
    is_read: false,
    read_at: null,
    created_at: now,
  };
  inMemoryNotifications.set(notificationId, notification);

  const jobId = `njob-${crypto.randomUUID()}`;
  const notificationJob = {
    id: jobId,
    notification_id: notificationId,
    recipient_email: recipientEmail || "noreply@digitalheroes.co.in",
    template_key: eventType,
    template_data: {
      subject,
      textBody: message,
      htmlBody: `<p>${message}</p>`,
      orderId,
    },
    status: "QUEUED",
    provider_message_id: null,
    error_message: null,
    sent_at: null,
    created_at: now,
  };
  inMemoryNotificationJobs.set(jobId, notificationJob);

  if (supabaseAdmin && userId && !String(userId).startsWith("cust-") && !String(userId).startsWith("admin-")) {
    await supabaseAdmin.from("notifications").insert({
      user_id: userId,
      channel: "email",
      template_key: eventType,
      title,
      body: message,
    });
  }

  const { job: outboxJob } = await enqueueOutboxJob({
    jobType: "SEND_NOTIFICATION_EMAIL",
    idempotencyKey: `notif:${dedupKey}`,
    aggregateType: "notification_job",
    aggregateId: jobId,
    payload: { notificationJobId: jobId },
  });

  const result = { notification, notificationJob, outboxJob, deduplicated: false };
  seenNotificationKeys.set(dedupKey, result);
  return { ...result };
}

/**
 * Worker Handler for `SEND_NOTIFICATION_EMAIL`:
 * Delivers via Resend when `RESEND_API_KEY` is configured, or records deterministic
 * `SIMULATED_SENT` delivery in local/dev fallback mode.
 */
export async function processNotificationEmailJob(notificationJobId) {
  const nJob = inMemoryNotificationJobs.get(notificationJobId);
  if (!nJob) {
    throw createHttpError(`Notification job '${notificationJobId}' not found.`, 404);
  }

  const resendKey = process.env.RESEND_API_KEY;
  if (resendKey && !resendKey.toLowerCase().includes("placeholder")) {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM || "Digital Heroes <orders@digitalheroes.co.in>",
        to: [nJob.recipient_email],
        subject: nJob.template_data.subject,
        html: nJob.template_data.htmlBody,
        text: nJob.template_data.textBody,
      }),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      nJob.status = "FAILED";
      nJob.error_message = `Resend API error (${resp.status}): ${errText}`;
      throw new Error(nJob.error_message);
    }

    const data = await resp.json();
    nJob.status = "SENT";
    nJob.provider_message_id = data?.id || `resend-${crypto.randomUUID()}`;
    nJob.sent_at = new Date().toISOString();
    return { status: "SENT", providerMessageId: nJob.provider_message_id };
  }

  nJob.status = "SENT";
  nJob.provider_message_id = `sim-${crypto.randomUUID()}`;
  nJob.sent_at = new Date().toISOString();
  return {
    status: "SIMULATED_SENT",
    providerMessageId: nJob.provider_message_id,
    recipient: nJob.recipient_email,
  };
}

export async function listUserNotifications(userId) {
  if (!userId) throw createHttpError("Authentication required.", 401);
  return Array.from(inMemoryNotifications.values())
    .filter((n) => n.user_id === userId)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}

export async function markNotificationRead(notificationId, userId) {
  if (!userId) throw createHttpError("Authentication required.", 401);
  const notif = inMemoryNotifications.get(notificationId);
  if (!notif) throw createHttpError("Notification not found.", 404);
  if (notif.user_id !== userId) {
    throw createHttpError("Forbidden: you do not own this notification.", 403);
  }
  notif.is_read = true;
  notif.read_at = new Date().toISOString();
  return structuredClone(notif);
}
