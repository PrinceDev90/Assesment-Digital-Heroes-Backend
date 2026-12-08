import { Router } from "express";
import { requireAdminPermission, requireAuth } from "../middleware/auth.js";
import { listOutboxJobs, requeueDeadLetterJob } from "../services/outboxService.js";

const router = Router();

router.use(requireAuth, requireAdminPermission("production_operator"));

// GET /api/admin/outbox?status=&jobType=&limit=
router.get("/outbox", async (req, res, next) => {
  try {
    const jobs = await listOutboxJobs({
      status: req.query.status || null,
      jobType: req.query.jobType || null,
      limit: req.query.limit || 50,
    });
    return res.json({ jobs });
  } catch (err) {
    return next(err);
  }
});

// POST /api/admin/outbox/:id/requeue
router.post("/outbox/:id/requeue", async (req, res, next) => {
  try {
    const job = await requeueDeadLetterJob(req.params.id, req.user);
    return res.json({ job });
  } catch (err) {
    return next(err);
  }
});

export default router;
