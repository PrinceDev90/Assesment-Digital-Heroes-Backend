import { Router } from "express";
import multer from "multer";
import { requireAuth, requireRole } from "../middleware/auth.js";
import {
  createOrSaveDesign,
  getDesignWithVersions,
  listCustomerDesigns,
} from "../services/designService.js";
import {
  getAssetSignedUrl,
  reRunAssetPreflight,
  uploadAndPreflightAsset,
} from "../services/preflightService.js";
import { MAX_UPLOAD_BYTES } from "../services/storageService.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

export const designsRouter = Router();
designsRouter.use(requireAuth, requireRole("customer", "administrator"));

// POST /api/designs (and /api/v1/customer/designs)
designsRouter.post("/", async (req, res, next) => {
  try {
    const result = await createOrSaveDesign({
      customerId: req.user.id,
      ...(req.body || {}),
      actor: req.user,
    });
    return res.status(req.body?.designId ? 200 : 201).json(result);
  } catch (err) {
    return next(err);
  }
});

// GET /api/designs (and /api/v1/customer/designs)
designsRouter.get("/", async (req, res, next) => {
  try {
    const designs = await listCustomerDesigns(req.user.id);
    return res.json({ designs });
  } catch (err) {
    return next(err);
  }
});

// GET /api/designs/:id (and /api/v1/customer/designs/:id)
designsRouter.get("/:id", async (req, res, next) => {
  try {
    const design = await getDesignWithVersions(req.params.id, req.user);
    return res.json({ design });
  } catch (err) {
    return next(err);
  }
});

export const assetsRouter = Router();
assetsRouter.use(requireAuth, requireRole("customer", "administrator"));

// POST /api/assets/upload
assetsRouter.post("/upload", upload.single("file"), async (req, res, next) => {
  try {
    const result = await uploadAndPreflightAsset({
      file: req.file,
      customerId: req.user.id,
      designId: req.body?.designId || null,
      designVersionId: req.body?.designVersionId || null,
      orderId: req.body?.orderId || null,
      productId: req.body?.productId || null,
      productSlug: req.body?.productSlug || null,
      targetWidthMm: req.body?.widthMm ? Number(req.body.widthMm) : null,
      targetHeightMm: req.body?.heightMm ? Number(req.body.heightMm) : null,
      actor: req.user,
    });
    return res.status(201).json(result);
  } catch (err) {
    return next(err);
  }
});

// POST /api/assets/:id/preflight
assetsRouter.post("/:id/preflight", async (req, res, next) => {
  try {
    const result = await reRunAssetPreflight(req.params.id, req.body || {}, req.user);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

// GET /api/assets/:id/signed-url
assetsRouter.get("/:id/signed-url", async (req, res, next) => {
  try {
    const result = await getAssetSignedUrl(req.params.id, req.user);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});
