import { Router } from "express";
import multer from "multer";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { getDivisionById } from "../services/catalogService.js";
import {
  generateOrderProductionOutput,
  parseAndValidateCsv,
} from "../services/printMergeService.js";

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

// POST /api/print-engine/csv-preview — Customer & Admin CSV fitting & validation preview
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

      const result = parseAndValidateCsv({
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

// POST /api/print-engine/orders/:orderId/generate — Admin-only, approval-gated PDF/ZIP generation
router.post(
  "/orders/:orderId/generate",
  requireAuth,
  requireRole("administrator"),
  upload.single("file"),
  async (req, res, next) => {
    try {
      const csvText = req.file ? req.file.buffer.toString("utf8") : req.body?.csvText;
      const output = await generateOrderProductionOutput({
        orderId: req.params.orderId,
        csvText,
      });
      return res.status(201).json({ output });
    } catch (err) {
      return next(err);
    }
  }
);

export default router;
