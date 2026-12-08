import "dotenv/config";
import { WorkerRunner } from "./workerRunner.js";
import {
  processCsvMergeBatch,
  processProductionPrintGeneration,
} from "../services/printMergeService.js";
import { processNotificationEmailJob } from "../services/notificationService.js";
import { processInvoicePdfJob } from "../services/invoiceService.js";

/**
 * Create a WorkerRunner pre-populated with pluggable job handler contracts
 * for R-10 (Print/CSV Engine) and R-11 (Notifications/Invoices).
 */
export function createDefaultWorkerRunner() {
  const runner = new WorkerRunner();

  runner
    .registerHandler("CSV_MERGE_BATCH", async (job) =>
      processCsvMergeBatch(job.payload?.csvImportId)
    )
    .registerHandler("GENERATE_PRINT_PDF_PNG", async (job) =>
      processProductionPrintGeneration(job.payload || {})
    )
    .registerHandler("ARTWORK_PREFLIGHT", async (job) => ({
      handledBy: "stub-r09",
      jobType: job.job_type,
      note: "Async artwork preflight completed.",
    }))
    .registerHandler("SEND_NOTIFICATION_EMAIL", async (job) =>
      processNotificationEmailJob(job.payload?.notificationJobId)
    )
    .registerHandler("GENERATE_INVOICE_PDF", async (job) =>
      processInvoicePdfJob(job.payload?.invoiceId, {
        skipStorageUpload: Boolean(job.payload?.skipStorageUpload),
      })
    )
    .registerHandler("EXPORT_BULK_REPORT", async (job) => ({
      handledBy: "stub-r09",
      jobType: job.job_type,
      note: "Bulk report export queued.",
    }));

  return runner;
}

// Run standalone worker when invoked directly (`npm run worker`)
const isMainModule =
  process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isMainModule) {
  const runner = createDefaultWorkerRunner();
  const intervalMs = Number(process.env.WORKER_POLL_MS) || 3000;
  console.log(`[worker] Starting Digital Heroes Outbox Worker (poll=${intervalMs}ms)...`);
  runner.startPolling({ intervalMs });

  const shutdown = async (signal) => {
    console.log(`[worker] Received ${signal}, shutting down gracefully...`);
    await runner.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
