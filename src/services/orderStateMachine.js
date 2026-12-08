export const ORDER_STATUS = Object.freeze({
  DRAFT: "DRAFT",
  PENDING_PAYMENT: "PENDING_PAYMENT",
  CONFIRMED: "CONFIRMED",
  ARTWORK_PROCESSING: "ARTWORK_PROCESSING",
  PROOF_PENDING: "PROOF_PENDING",
  CHANGES_REQUESTED: "CHANGES_REQUESTED",
  APPROVED: "APPROVED",
  PRODUCTION_QUEUED: "PRODUCTION_QUEUED",
  IN_PRODUCTION: "IN_PRODUCTION",
  QUALITY_CHECK: "QUALITY_CHECK",
  COMPLETED: "COMPLETED",
  CANCELLED: "CANCELLED",
});

export const PAYMENT_STATUS = Object.freeze({
  PENDING: "PENDING",
  PROCESSING: "PROCESSING",
  PAID: "PAID",
  FAILED: "FAILED",
  REFUND_PENDING: "REFUND_PENDING",
  REFUNDED: "REFUNDED",
});

export const PROOF_STATUS = Object.freeze({
  NOT_CREATED: "NOT_CREATED",
  PENDING_REVIEW: "PENDING_REVIEW",
  CHANGES_REQUESTED: "CHANGES_REQUESTED",
  APPROVED: "APPROVED",
  SUPERSEDED: "SUPERSEDED",
});

export const ORDER_TRANSITIONS = Object.freeze({
  DRAFT: ["PENDING_PAYMENT", "CANCELLED"],
  PENDING_PAYMENT: ["CONFIRMED", "CANCELLED"],
  CONFIRMED: ["ARTWORK_PROCESSING", "PROOF_PENDING", "CANCELLED"],
  ARTWORK_PROCESSING: ["PROOF_PENDING", "CANCELLED"],
  PROOF_PENDING: ["CHANGES_REQUESTED", "APPROVED", "CANCELLED"],
  CHANGES_REQUESTED: ["PROOF_PENDING", "APPROVED", "CANCELLED"],
  APPROVED: ["PRODUCTION_QUEUED", "CANCELLED"],
  PRODUCTION_QUEUED: ["IN_PRODUCTION"],
  IN_PRODUCTION: ["QUALITY_CHECK"],
  QUALITY_CHECK: ["COMPLETED"],
  COMPLETED: [],
  CANCELLED: [],
});

export const PAYMENT_TRANSITIONS = Object.freeze({
  PENDING: ["PROCESSING", "PAID", "FAILED"],
  PROCESSING: ["PAID", "FAILED"],
  PAID: ["REFUND_PENDING"],
  FAILED: ["PROCESSING", "PAID"],
  REFUND_PENDING: ["REFUNDED"],
  REFUNDED: [],
});

export const PROOF_TRANSITIONS = Object.freeze({
  NOT_CREATED: ["PENDING_REVIEW", "APPROVED"],
  PENDING_REVIEW: ["CHANGES_REQUESTED", "APPROVED", "SUPERSEDED"],
  CHANGES_REQUESTED: ["PENDING_REVIEW", "SUPERSEDED"],
  APPROVED: ["SUPERSEDED"],
  SUPERSEDED: [],
});

const PAYMENT_REQUIRED_ORDER_STATES = new Set([
  ORDER_STATUS.CONFIRMED,
  ORDER_STATUS.ARTWORK_PROCESSING,
  ORDER_STATUS.PROOF_PENDING,
  ORDER_STATUS.CHANGES_REQUESTED,
  ORDER_STATUS.APPROVED,
  ORDER_STATUS.PRODUCTION_QUEUED,
  ORDER_STATUS.IN_PRODUCTION,
  ORDER_STATUS.QUALITY_CHECK,
  ORDER_STATUS.COMPLETED,
]);

const PROOF_APPROVAL_REQUIRED_ORDER_STATES = new Set([
  ORDER_STATUS.APPROVED,
  ORDER_STATUS.PRODUCTION_QUEUED,
  ORDER_STATUS.IN_PRODUCTION,
  ORDER_STATUS.QUALITY_CHECK,
  ORDER_STATUS.COMPLETED,
]);

function createStateError(message, statusCode = 409) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * Validate an `order_status` transition against the transition graph,
 * payment invariant (`payment_status === 'PAID'`), and multi-item Proof Approval Gate.
 */
export function assertOrderTransition({ order, targetOrderStatus, items = [] }) {
  if (!order) {
    throw createStateError("Order not found.", 404);
  }
  if (!Object.values(ORDER_STATUS).includes(targetOrderStatus)) {
    throw createStateError(`Invalid order_status '${targetOrderStatus}'.`, 400);
  }

  const current = order.order_status;
  if (current === targetOrderStatus) {
    return true;
  }

  const allowedNext = ORDER_TRANSITIONS[current] || [];
  if (!allowedNext.includes(targetOrderStatus)) {
    throw createStateError(
      `Invalid order_status transition from '${current}' to '${targetOrderStatus}'.`,
      409
    );
  }

  if (
    PAYMENT_REQUIRED_ORDER_STATES.has(targetOrderStatus) &&
    order.payment_status !== PAYMENT_STATUS.PAID
  ) {
    throw createStateError(
      `Cannot transition order to '${targetOrderStatus}' while payment_status is '${order.payment_status}' (must be PAID).`,
      409
    );
  }

  if (PROOF_APPROVAL_REQUIRED_ORDER_STATES.has(targetOrderStatus)) {
    if (!Array.isArray(items) || items.length === 0) {
      throw createStateError(
        `Cannot transition order to '${targetOrderStatus}' without order items.`,
        409
      );
    }
    const unapproved = items.filter((item) => item.proof_status !== PROOF_STATUS.APPROVED);
    if (unapproved.length > 0) {
      throw createStateError(
        `Approval Gate blocked transition to '${targetOrderStatus}': ${unapproved.length} order item(s) do not have proof_status = APPROVED.`,
        403
      );
    }
  }

  return true;
}

/**
 * Validate a `payment_status` transition.
 */
export function assertPaymentTransition({ currentStatus, targetStatus }) {
  if (!Object.values(PAYMENT_STATUS).includes(targetStatus)) {
    throw createStateError(`Invalid payment_status '${targetStatus}'.`, 400);
  }
  if (currentStatus === targetStatus) return true;

  const allowed = PAYMENT_TRANSITIONS[currentStatus] || [];
  if (!allowed.includes(targetStatus)) {
    throw createStateError(
      `Invalid payment_status transition from '${currentStatus}' to '${targetStatus}'.`,
      409
    );
  }
  return true;
}

/**
 * Validate a `proof_status` transition on an `order_item` or `design_version`.
 */
export function assertProofTransition({ currentStatus, targetStatus }) {
  if (!Object.values(PROOF_STATUS).includes(targetStatus)) {
    throw createStateError(`Invalid proof_status '${targetStatus}'.`, 400);
  }
  if (currentStatus === targetStatus) return true;

  const allowed = PROOF_TRANSITIONS[currentStatus] || [];
  if (!allowed.includes(targetStatus)) {
    throw createStateError(
      `Invalid proof_status transition from '${currentStatus}' to '${targetStatus}'.`,
      409
    );
  }
  return true;
}
