import { Router } from "express";
import multer from "multer";
import { requireAdminPermission, requireAuth, requireRole } from "../middleware/auth.js";
import {
  approveProofVersion,
  createProofRevision,
  getGatedProductionDownloadUrls,
  listOrderProofs,
  reopenApprovedProof,
  requestProofChanges,
} from "../services/proofService.js";
import { MAX_UPLOAD_BYTES } from "../services/storageService.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

const router = Router();

// GET /api/proofs/orders/:orderId
router.get("/orders/:orderId", requireAuth, async (req, res, next) => {
  try {
    const result = await listOrderProofs(req.params.orderId, req.user);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

// POST /api/proofs/orders/:orderId — Admin/Designer creates proof revision
router.post(
  "/orders/:orderId",
  requireAuth,
  requireAdminPermission("designer"),
  upload.single("file"),
  async (req, res, next) => {
    try {
      const created = await createProofRevision({
        orderId: req.params.orderId,
        orderItemId: req.body?.orderItemId || null,
        previewFilePath: req.body?.previewFilePath || null,
        editorDocument: req.body?.editorDocument || null,
        notes: req.body?.notes || req.body?.note || "",
        file: req.file || null,
        actor: req.user,
      });
      return res.status(201).json({ proof: created });
    } catch (err) {
      return next(err);
    }
  }
);

// POST /api/proofs/:versionId/approve (and /api/customer/proofs/:versionId/approve)
router.post(
  "/:versionId/approve",
  requireAuth,
  requireRole("customer", "administrator"),
  async (req, res, next) => {
    try {
      const result = await approveProofVersion({
        designVersionId: req.params.versionId,
        orderItemId: req.body?.orderItemId || null,
        customerId: req.user.id,
        comment: req.body?.comment || "",
        actor: req.user,
      });
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  }
);

// POST /api/proofs/:versionId/request-changes (and /api/customer/proofs/:versionId/request-changes)
router.post(
  "/:versionId/request-changes",
  requireAuth,
  requireRole("customer", "administrator"),
  async (req, res, next) => {
    try {
      const result = await requestProofChanges({
        designVersionId: req.params.versionId,
        orderItemId: req.body?.orderItemId || null,
        customerId: req.user.id,
        comment: req.body?.comment || req.body?.changeRequest || "",
        attachmentAssetId: req.body?.attachmentAssetId || null,
        actor: req.user,
      });
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  }
);

// GET /api/proofs/:orderId/production-files — Gated production files
router.get(
  "/:orderId/production-files",
  requireAuth,
  requireAdminPermission("production_operator"),
  async (req, res, next) => {
    try {
      const result = await getGatedProductionDownloadUrls(req.params.orderId, req.user);
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  }
);

// GET /api/proofs/:orderId — Compatibility alias
router.get("/:orderId", requireAuth, async (req, res, next) => {
  try {
    const result = await listOrderProofs(req.params.orderId, req.user);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

// Admin proof management router (mounted at /api/admin and /api/v1/admin)
export const adminProofsRouter = Router();
adminProofsRouter.use(requireAuth);

// POST /api/admin/orders/:orderId/proofs
adminProofsRouter.post(
  "/orders/:orderId/proofs",
  requireAdminPermission("designer"),
  upload.single("file"),
  async (req, res, next) => {
    try {
      const created = await createProofRevision({
        orderId: req.params.orderId,
        orderItemId: req.body?.orderItemId || null,
        previewFilePath: req.body?.previewFilePath || null,
        editorDocument: req.body?.editorDocument || null,
        notes: req.body?.notes || req.body?.note || "",
        file: req.file || null,
        actor: req.user,
      });
      return res.status(201).json({ proof: created });
    } catch (err) {
      return next(err);
    }
  }
);

// POST /api/admin/order-items/:itemId/reopen-proof
adminProofsRouter.post(
  "/order-items/:itemId/reopen-proof",
  requireAdminPermission("designer"),
  async (req, res, next) => {
    try {
      const result = await reopenApprovedProof({
        orderItemId: req.params.itemId,
        orderId: req.body?.orderId || null,
        reason: req.body?.reason || "",
        actor: req.user,
      });
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  }
);

// GET /api/admin/orders/:orderId/production-files
adminProofsRouter.get(
  "/orders/:orderId/production-files",
  requireAdminPermission("production_operator"),
  async (req, res, next) => {
    try {
      const result = await getGatedProductionDownloadUrls(req.params.orderId, req.user);
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  }
);

export default router;
