import { Router } from "express";
import multer from "multer";
import { requireAdminPermission, requireAuth, requireRole } from "../middleware/auth.js";
import { getDivisionById } from "../services/catalogService.js";
import {
  getCsvImportStatus,
  getOrderProductionOutputs,
  ingestAndEnqueueCsvImport,
  previewCsvRows,
  queueProductionOutputGeneration,
} from "../services/printMergeService.js";

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

// POST /api/print-engine/csv-preview — Customer & Admin synchronous CSV preview
router.post(
  "/csv-preview",
  requireAuth,
  requireRole("customer", "administrator"),
  upload.single("file"),
  async (req, res, next) => {
    try {
      const csvText = req.file ? req.file.buffer.toString("utf8") : req.body?.csvText;
      const divisionId = req.body?.divisionId || "race-event-numbers";
      const division = await getDivisionById(divisionId);

      if (!division) {
        return res.status(400).json({ error: "Validation Error", message: "Invalid divisionId." });
      }

      const widthMm = Number(req.body?.widthMm) || division.dimensions?.defaultWidthMm || 210;
      const heightMm = Number(req.body?.heightMm) || division.dimensions?.defaultHeightMm || 148;
      const requestedFontSizePt = Number(req.body?.requestedFontSizePt) || undefined;
      const orderId = req.body?.orderId || "DH-PREVIEW";

      const result = previewCsvRows({
        csvText,
        division,
        widthMm,
        heightMm,
        requestedFontSizePt,
        orderId,
      });

      return res.json(result);
    } catch (err) {
      return next(err);
    }
  }
);

// POST /api/print-engine/csv-imports — Async CSV upload -> 202 Accepted
router.post(
  "/csv-imports",
  requireAuth,
  requireRole("customer", "administrator"),
  upload.single("file"),
  async (req, res, next) => {
    try {
      const csvBufferOrText = req.file ? req.file.buffer : req.body?.csvText;
      const result = await ingestAndEnqueueCsvImport({
        csvBufferOrText,
        fileName: req.file?.originalname || req.body?.fileName || "batch.csv",
        customerId: req.user.id,
        orderId: req.body?.orderId || null,
        orderItemId: req.body?.orderItemId || null,
        designId: req.body?.designId || null,
        templatePlaceholders: req.body?.templatePlaceholders || {},
        widthMm: req.body?.widthMm ? Number(req.body.widthMm) : 210,
        heightMm: req.body?.heightMm ? Number(req.body.heightMm) : 148,
        actor: req.user,
      });
      return res.status(202).json(result);
    } catch (err) {
      return next(err);
    }
  }
);

// GET /api/print-engine/csv-imports/:id — Row diagnostics & batch status
router.get("/csv-imports/:id", requireAuth, async (req, res, next) => {
  try {
    const csvImport = await getCsvImportStatus(req.params.id, req.user);
    return res.json({ csvImport });
  } catch (err) {
    return next(err);
  }
});

// POST /api/print-engine/orders/:orderId/generate — Admin/Operator-only, Approval-Gated -> 202 Accepted
router.post(
  "/orders/:orderId/generate",
  requireAuth,
  requireAdminPermission("production_operator"),
  async (req, res, next) => {
    try {
      const result = await queueProductionOutputGeneration({
        orderId: req.params.orderId,
        csvImportId: req.body?.csvImportId || null,
        actor: req.user,
      });
      return res.status(202).json(result);
    } catch (err) {
      return next(err);
    }
  }
);

// GET /api/print-engine/orders/:orderId/outputs — Admin/Operator-only gated outputs & signed URLs
router.get(
  "/orders/:orderId/outputs",
  requireAuth,
  requireAdminPermission("production_operator"),
  async (req, res, next) => {
    try {
      const result = await getOrderProductionOutputs(req.params.orderId, req.user);
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  }
);

export default router;
