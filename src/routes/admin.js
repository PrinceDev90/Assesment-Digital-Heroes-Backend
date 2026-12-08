import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import {
  getAdminAnalyticsSummary,
  listAdminJobs,
  transitionOrderStage,
} from "../services/adminService.js";

const router = Router();

// Strictly enforce Administrator role across all /api/admin routes
router.use(requireAuth, requireRole("administrator"));

// GET /api/admin/orders
router.get("/orders", async (req, res, next) => {
  try {
    const orders = await listAdminJobs({
      stage: req.query.stage,
      divisionId: req.query.divisionId,
      customerId: req.query.customerId,
      dateFrom: req.query.dateFrom,
      dateTo: req.query.dateTo,
      search: req.query.q,
      archivedOnly: req.query.archived === "1",
    });
    res.json({ orders });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/orders/:id/stage
router.patch("/orders/:id/stage", async (req, res, next) => {
  try {
    const updated = await transitionOrderStage(req.params.id, req.body?.stage);
    res.json({ order: updated });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/orders/:id/restore — Restore COMPLETED archived order back to PRODUCTION
router.post("/orders/:id/restore", async (req, res, next) => {
  try {
    const updated = await transitionOrderStage(req.params.id, "PRODUCTION");
    res.json({ order: updated });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/analytics
router.get("/analytics", async (req, res, next) => {
  try {
    const analytics = await getAdminAnalyticsSummary();
    res.json({ analytics });
  } catch (err) {
    next(err);
  }
});

export default router;
