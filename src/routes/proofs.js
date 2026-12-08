import { Router } from "express";
import multer from "multer";
import { assertOrderOwnership, requireAuth, requireRole } from "../middleware/auth.js";
import { requireSupabaseAdmin } from "../db/supabase.js";
import {
  BUCKETS,
  MAX_UPLOAD_BYTES,
  uploadBufferToBucket,
  validateArtworkFile,
} from "../services/storageService.js";
import {
  approveProofVersion,
  createProofVersion,
  getGatedProductionDownloadUrls,
  listOrderProofs,
  requestProofChanges,
} from "../services/proofService.js";

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

// GET /api/proofs/:orderId — List versioned proofs & audit logs (Customer own order or Admin)
router.get("/:orderId", requireAuth, async (req, res, next) => {
  try {
    const result = await listOrderProofs(req.params.orderId, req.user);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /api/proofs/:orderId/artwork — Upload finished artwork (PDF/SVG/AI/PNG) to customer-uploads
router.post(
  "/:orderId/artwork",
  requireAuth,
  requireRole("customer", "administrator"),
  upload.single("file"),
  async (req, res, next) => {
    try {
      const admin = requireSupabaseAdmin();
      const { data: order } = await admin
        .from("orders")
        .select("*")
        .eq("id", req.params.orderId)
        .maybeSingle();

      assertOrderOwnership(order, req.user);
      const format = validateArtworkFile(req.file);

      const storagePath = `${order.customer_id}/${order.id}/${Date.now()}_${req.file.originalname}`;
      const uploadedPath = await uploadBufferToBucket({
        bucket: BUCKETS.UPLOADS,
        path: storagePath,
        buffer: req.file.buffer,
        contentType: req.file.mimetype,
      });

      return res.status(201).json({
        orderId: order.id,
        format,
        fileName: req.file.originalname,
        sizeBytes: req.file.size,
        storagePath: uploadedPath,
      });
    } catch (err) {
      return next(err);
    }
  }
);

// POST /api/proofs/:orderId/versions — Admin creates/uploads v1, v2... proof version
router.post(
  "/:orderId/versions",
  requireAuth,
  requireRole("administrator"),
  upload.single("file"),
  async (req, res, next) => {
    try {
      const created = await createProofVersion({
        orderId: req.params.orderId,
        actor: req.user,
        note: req.body?.note,
        file: req.file || null,
      });
      res.status(201).json({ proof: created });
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/proofs/:orderId/versions/:version/approve — Customer approves proof & unlocks production
router.post(
  "/:orderId/versions/:version/approve",
  requireAuth,
  requireRole("customer", "administrator"),
  async (req, res, next) => {
    try {
      const result = await approveProofVersion({
        orderId: req.params.orderId,
        version: req.params.version,
        actor: req.user,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/proofs/:orderId/versions/:version/request-changes — Customer requests revisions
router.post(
  "/:orderId/versions/:version/request-changes",
  requireAuth,
  requireRole("customer", "administrator"),
  async (req, res, next) => {
    try {
      const result = await requestProofChanges({
        orderId: req.params.orderId,
        version: req.params.version,
        actor: req.user,
        changeRequest: req.body?.changeRequest,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/proofs/:orderId/production-files — Admin-only gated signed URLs (403 if not approved)
router.get(
  "/:orderId/production-files",
  requireAuth,
  requireRole("administrator"),
  async (req, res, next) => {
    try {
      const result = await getGatedProductionDownloadUrls(req.params.orderId);
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
