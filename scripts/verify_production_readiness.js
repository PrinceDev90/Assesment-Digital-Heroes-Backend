import assert from "node:assert/strict";
import http from "node:http";
import { server } from "../index.js";
import { addCartItem, createAddress } from "../src/services/cartService.js";
import {
  checkoutToOrder,
  getOrderById,
  reorderOrder,
  transitionOrderStatus,
} from "../src/services/orderService.js";
import { ORDER_STATUS, PAYMENT_STATUS, PROOF_STATUS } from "../src/services/orderStateMachine.js";
import { createPricingRuleVersion } from "../src/services/pricingService.js";
import {
  createCheckoutPaymentSession,
  getPaymentStatus,
  processVerifiedCashfreeEvent,
} from "../src/services/paymentService.js";
import {
  approveProofVersion,
  assertOrderApprovalGate,
  createProofRevision,
  requestProofChanges,
} from "../src/services/proofService.js";
import {
  getCsvImportStatus,
  getOrderProductionOutputs,
  ingestAndEnqueueCsvImport,
  queueProductionOutputGeneration,
} from "../src/services/printMergeService.js";
import {
  enqueueOutboxJob,
  OUTBOX_STATUS,
  requeueDeadLetterJob,
} from "../src/services/outboxService.js";
import { WorkerRunner } from "../src/workers/workerRunner.js";
import { createDefaultWorkerRunner } from "../src/workers/index.js";
import {
  getImmutableXeroExportForOrder,
  getInvoiceForOrder,
  issueImmutableInvoiceForOrder,
} from "../src/services/invoiceService.js";
import { markNotificationRead, queueDomainNotification } from "../src/services/notificationService.js";
import { createOrSaveDesign, getDesignWithVersions } from "../src/services/designService.js";
import { createSignedDownloadUrl, BUCKETS } from "../src/services/storageService.js";

function reqJson(port, method, path, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: payload
          ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            data: raw ? JSON.parse(raw) : null,
          })
        );
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function run() {
  await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
  const port = server.address().port;

  // 1. Health & security headers
  const health = await reqJson(port, "GET", "/health");
  assert.equal(health.status, 200);
  assert.equal(health.headers["x-content-type-options"], "nosniff");
  assert.equal(health.headers["x-frame-options"], "DENY");

  // 2. Unauthenticated isolation checks
  assert.equal((await reqJson(port, "GET", "/api/auth/me")).status, 401);
  assert.equal((await reqJson(port, "GET", "/api/orders")).status, 401);
  assert.equal((await reqJson(port, "GET", "/api/invoices")).status, 401);
  assert.equal((await reqJson(port, "GET", "/api/admin/outbox")).status, 401);

  const custA = { id: "cust-prod-A", role: "customer" };
  const custB = { id: "cust-prod-B", role: "customer" };
  const adminOp = {
    id: "admin-prod-1",
    role: "administrator",
    adminPermissions: ["designer", "production_operator", "product_manager"],
  };

  // 3. Cart -> Address -> Checkout (2-item order) -> Payment failure & retry -> Webhook idempotency
  const addr = await createAddress(custA.id, {
    label: "HQ",
    line1: "100 Press Way",
    city: "Bristol",
    postcode: "BS1 4TR",
    countryCode: "GB",
  });
  await addCartItem(custA.id, {
    productSlug: "custom-vinyl-labels",
    widthMm: 90,
    heightMm: 55,
    quantity: 100,
  });
  await addCartItem(custA.id, {
    productSlug: "tyvek-race-bibs",
    widthMm: 210,
    heightMm: 148,
    quantity: 100,
  });

  const order = await checkoutToOrder({
    customerId: custA.id,
    addressId: addr.id,
    actor: custA,
  });
  const [item1, item2] = order.items;
  const originalOrderTotal = order.grand_total;

  // Payment failure keeps PENDING_PAYMENT + retryEligible = true
  await processVerifiedCashfreeEvent({
    type: "PAYMENT_FAILED_WEBHOOK",
    data: {
      order: { order_id: "cf_fail_1", order_tags: { internal_order_id: order.id } },
      payment: { cf_payment_id: "cf_pay_fail_1", payment_message: "Declined" },
    },
  });
  const payStatFail = await getPaymentStatus({ paymentIdOrOrderId: order.id, customerId: custA.id });
  assert.equal(payStatFail.paymentStatus, PAYMENT_STATUS.FAILED);
  assert.equal(payStatFail.orderStatus, ORDER_STATUS.PENDING_PAYMENT);
  assert.equal(payStatFail.retryEligible, true);

  // Payment success + duplicate webhook replay idempotency
  const payOk1 = await processVerifiedCashfreeEvent({
    type: "PAYMENT_SUCCESS_WEBHOOK",
    data: {
      order: { order_id: "cf_ok_1", order_tags: { internal_order_id: order.id } },
      payment: { cf_payment_id: "cf_pay_ok_1", payment_status: "SUCCESS" },
    },
  });
  assert.equal(payOk1.duplicate, false);

  const payOkReplay = await processVerifiedCashfreeEvent({
    type: "PAYMENT_SUCCESS_WEBHOOK",
    data: {
      order: { order_id: "cf_ok_1", order_tags: { internal_order_id: order.id } },
      payment: { cf_payment_id: "cf_pay_ok_1", payment_status: "SUCCESS" },
    },
  });
  assert.equal(payOkReplay.duplicate, true);

  // Already-paid order rejects new checkout session (409)
  await assert.rejects(
    () => createCheckoutPaymentSession({ orderId: order.id, customerId: custA.id, actor: custA }),
    (err) => err.statusCode === 409
  );

  // 4. Optimistic Concurrency Check on order & proof creation
  const currentOrder = await getOrderById(order.id, adminOp);
  await assert.rejects(
    () =>
      transitionOrderStatus(order.id, ORDER_STATUS.ARTWORK_PROCESSING, adminOp, {
        expectedUpdatedAt: "1999-01-01T00:00:00.000Z",
      }),
    (err) => err.statusCode === 409 && err.code === "CONCURRENT_MODIFICATION"
  );
  await transitionOrderStatus(order.id, ORDER_STATUS.ARTWORK_PROCESSING, adminOp, {
    expectedUpdatedAt: currentOrder.updated_at,
  });

  // 5. Outdated Proof Rejection & Multi-Item Approval Gate
  const v1 = await createProofRevision({
    orderId: order.id,
    orderItemId: item1.id,
    actor: adminOp,
    expectedVersionCount: 0,
  });
  await requestProofChanges({ designVersionId: v1.id, customerId: custA.id, comment: "Adjust margin", actor: custA });
  const v2 = await createProofRevision({
    orderId: order.id,
    orderItemId: item1.id,
    actor: adminOp,
    expectedVersionCount: 1,
  });

  // Concurrent stale proof creation rejected (409)
  await assert.rejects(
    () => createProofRevision({ orderId: order.id, orderItemId: item1.id, actor: adminOp, expectedVersionCount: 1 }),
    (err) => err.statusCode === 409 && err.code === "CONCURRENT_MODIFICATION"
  );

  // Stale v1 approval rejected (409 OUTDATED_PROOF_VERSION)
  await assert.rejects(
    () => approveProofVersion({ designVersionId: v1.id, customerId: custA.id, actor: custA }),
    (err) => err.statusCode === 409 && err.code === "OUTDATED_PROOF_VERSION"
  );

  await approveProofVersion({ designVersionId: v2.id, customerId: custA.id, actor: custA });

  // Item 2 still unapproved -> Approval Gate locked (403)
  await assert.rejects(
    () => queueProductionOutputGeneration({ orderId: order.id, actor: adminOp, skipStorageUpload: true }),
    (err) => err.statusCode === 403 && err.code === "APPROVAL_GATE_LOCKED"
  );

  const item2v1 = await createProofRevision({ orderId: order.id, orderItemId: item2.id, actor: adminOp });
  await approveProofVersion({ designVersionId: item2v1.id, customerId: custA.id, actor: custA });
  assert.equal((await assertOrderApprovalGate(order.id)).unlocked, true);

  // 6. Immutable Invoice + Price Rule Update Isolation + Reorder Re-Validation
  const inv = await issueImmutableInvoiceForOrder(order.id, custA, { skipStorageUpload: true });
  await createPricingRuleVersion(
    { productSlug: "custom-vinyl-labels", setupFee: 75, baseRatePerSqCm: 0.04, minUnitPrice: 1.5, taxRate: 0.2 },
    adminOp
  );
  assert.equal((await getOrderById(order.id, custA)).grand_total, originalOrderTotal);
  assert.equal((await getInvoiceForOrder(order.id, custA)).grand_total, originalOrderTotal);
  assert.equal((await getImmutableXeroExportForOrder(order.id, custA)).InvoiceNumber, inv.invoice_number);

  const reordered = await reorderOrder(order.id, { target: "cart" }, custA);
  assert.notEqual(reordered.cart.summary.grandTotal, originalOrderTotal);

  // 7. CSV Invalid-Row Diagnostics & Production Output Generation
  const csvIngest = await ingestAndEnqueueCsvImport({
    csvBufferOrText: "bib_number,rider_name\n1,Jane\n2,\n",
    fileName: "prod.csv",
    customerId: custA.id,
    orderId: order.id,
    actor: custA,
    skipStorageUpload: true,
  });

  const runner = createDefaultWorkerRunner();
  while ((await runner.processOne("w-prod")).processed) {}

  const csvDiag = await getCsvImportStatus(csvIngest.csvImport.id, custA);
  assert.equal(csvDiag.valid_rows, 1);
  assert.equal(csvDiag.invalid_rows, 1);

  await queueProductionOutputGeneration({
    orderId: order.id,
    csvImportId: csvIngest.csvImport.id,
    actor: adminOp,
    skipStorageUpload: true,
  });
  while ((await runner.processOne("w-prod")).processed) {}

  const outputs = await getOrderProductionOutputs(order.id, adminOp);
  assert.equal(outputs.generatedFiles.length, 3);

  // 8. Worker Dead-Letter & Admin Requeue
  const dlq = await enqueueOutboxJob({
    jobType: "EXPORT_BULK_REPORT",
    idempotencyKey: "prod-dlq-test",
    maxRetries: 1,
  });
  const failRunner = new WorkerRunner();
  let failOnce = true;
  failRunner.registerHandler("EXPORT_BULK_REPORT", async () => {
    if (failOnce) throw new Error("Transient export error");
    return { exported: true };
  });
  const rFail = await failRunner.processOne("w-dlq");
  assert.equal(rFail.status, OUTBOX_STATUS.DEAD_LETTER);

  await requeueDeadLetterJob(dlq.job.id, adminOp);
  failOnce = false;
  const rRecovered = await failRunner.processOne("w-dlq");
  assert.equal(rRecovered.status, OUTBOX_STATUS.COMPLETED);

  // 9. Cross-Tenant Security & Private Storage Guards
  const designSave = await createOrSaveDesign({
    customerId: custA.id,
    productSlug: "custom-vinyl-labels",
    title: "Tenant A Design",
    editorDocument: { canvasMm: { width: 90, height: 55, bleedMm: 3, safeMarginMm: 5 }, layers: [] },
    actor: custA,
  });
  const notif = await queueDomainNotification({
    eventType: "ORDER_COMPLETED",
    userId: custA.id,
    orderId: order.id,
    data: { orderNumber: order.order_number },
    idempotencyKey: "prod-tenant-notif",
  });

  await assert.rejects(() => getOrderById(order.id, custB), (e) => e.statusCode === 403);
  await assert.rejects(() => getDesignWithVersions(designSave.design.id, custB), (e) => e.statusCode === 403);
  await assert.rejects(() => getInvoiceForOrder(order.id, custB), (e) => e.statusCode === 403);
  await assert.rejects(() => markNotificationRead(notif.notification.id, custB.id), (e) => e.statusCode === 403);
  await assert.rejects(
    () =>
      createSignedDownloadUrl({
        bucket: BUCKETS.PRODUCTION,
        path: "ord-1/secret.pdf",
        actor: custA,
      }),
    (e) => e.statusCode === 403
  );

  console.log("ALL_PRODUCTION_READINESS_CHECKS_PASSED");
}

run()
  .catch((err) => {
    console.error("PRODUCTION_READINESS_FAILED:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    server.close();
  });
