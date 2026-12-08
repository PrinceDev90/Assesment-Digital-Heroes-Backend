import { Router } from "express";
import { requireAdminPermission, requireAuth } from "../middleware/auth.js";
import {
  createProduct,
  updateProduct,
  upsertProductTemplate,
} from "../services/catalogService.js";

const router = Router();

router.use(requireAuth, requireAdminPermission("product_manager"));

// POST /api/admin/products
router.post("/products", async (req, res, next) => {
  try {
    const product = await createProduct(req.body, req.user);
    return res.status(201).json({ product });
  } catch (err) {
    return next(err);
  }
});

// PATCH /api/admin/products/:id
router.patch("/products/:id", async (req, res, next) => {
  try {
    const product = await updateProduct(req.params.id, req.body, req.user);
    return res.json({ product });
  } catch (err) {
    return next(err);
  }
});

// POST /api/admin/templates
router.post("/templates", async (req, res, next) => {
  try {
    const template = await upsertProductTemplate(req.body, req.user);
    return res.status(201).json({ template });
  } catch (err) {
    return next(err);
  }
});

export default router;
