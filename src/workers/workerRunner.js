import {
  claimNextOutboxJob,
  completeOutboxJob,
  failOutboxJob,
} from "../services/outboxService.js";

/**
 * Modular Node.js Background Worker Runner for `outbox_events`.
 */
export class WorkerRunner {
  constructor({ defaultTimeoutMs = 30000 } = {}) {
    this.handlers = new Map();
    this.defaultTimeoutMs = defaultTimeoutMs;
    this._timer = null;
    this._running = false;
    this._inFlight = false;
  }

  /**
   * Register a handler function `async (job) => resultSummary` for a `jobType`.
   */
  registerHandler(jobType, handlerFn) {
    if (!jobType || typeof handlerFn !== "function") {
      throw new Error("registerHandler requires a valid jobType and handler function.");
    }
    this.handlers.set(jobType, handlerFn);
    return this;
  }

  /**
   * Claim and process a single eligible outbox job.
   * Returns `{ processed: false }` if queue is empty, or `{ processed: true, status, job }`.
   */
  async processOne(workerId = `worker-${process.pid}`) {
    const job = await claimNextOutboxJob(workerId);
    if (!job) {
      return { processed: false, job: null };
    }

    const handler = this.handlers.get(job.job_type);
    if (!handler) {
      const failed = await failOutboxJob(
        job.id,
        new Error(`No worker handler registered for jobType '${job.job_type}'.`)
      );
      return { processed: true, status: failed?.status || "FAILED", job: failed };
    }

    try {
      const resultSummary = await Promise.race([
        Promise.resolve().then(() => handler(job)),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error(`Job '${job.job_type}' timed out after ${this.defaultTimeoutMs}ms.`)),
            this.defaultTimeoutMs
          )
        ),
      ]);

      const completed = await completeOutboxJob(job.id, resultSummary || { ok: true });
      return { processed: true, status: "COMPLETED", job: completed };
    } catch (err) {
      const failed = await failOutboxJob(job.id, err);
      return { processed: true, status: failed?.status || "FAILED", job: failed };
    }
  }

  /**
   * Start polling the outbox queue on a fixed interval.
   */
  startPolling({ intervalMs = 3000, workerId = `worker-${process.pid}` } = {}) {
    if (this._running) return;
    this._running = true;

    const tick = async () => {
      if (!this._running || this._inFlight) return;
      this._inFlight = true;
      try {
        await this.processOne(workerId);
      } catch (err) {
        console.error("[worker] Unexpected polling error:", err.message);
      } finally {
        this._inFlight = false;
      }
    };

    this._timer = setInterval(tick, intervalMs);
    tick();
  }

  /**
   * Stop polling gracefully.
   */
  async stop() {
    this._running = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}
