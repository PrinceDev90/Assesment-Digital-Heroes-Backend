import { Router } from "express";
import {
  getAllDivisions,
  getDivisionById,
  getGalleryItems,
  getProductBySlug,
  listProducts,
} from "../services/catalogService.js";
import { validateProductConfiguration } from "../services/productConfigEngine.js";
import { getActivePricingRule } from "../services/pricingService.js";

const router = Router();

// GET /api/catalog/divisions (and /api/v1/public/divisions)
router.get("/divisions", async (req, res, next) => {
  try {
    const divisions = await getAllDivisions();
    res.json({ divisions });
  } catch (err) {
    next(err);
  }
});

// GET /api/catalog/divisions/:id
router.get("/divisions/:id", async (req, res, next) => {
  try {
    const division = await getDivisionById(req.params.id);
    if (!division) {
      return res.status(404).json({ error: "Not Found", message: "Division not found." });
    }
    return res.json({ division });
  } catch (err) {
    return next(err);
  }
});

// GET /api/catalog/products?division=
router.get("/products", async (req, res, next) => {
  try {
    const products = await listProducts({
      divisionSlug: req.query.division || req.query.divisionSlug || null,
    });
    const enriched = await Promise.all(
      products.map(async (p) => ({
        ...p,
        active_pricing_rule: await getActivePricingRule(p),
      }))
    );
    res.json({ products: enriched });
  } catch (err) {
    next(err);
  }
});

// GET /api/catalog/products/:slug
router.get("/products/:slug", async (req, res, next) => {
  try {
    const product = await getProductBySlug(req.params.slug);
    if (!product) {
      return res.status(404).json({ error: "Not Found", message: "Product not found." });
    }
    const active_pricing_rule = await getActivePricingRule(product);
    return res.json({ product: { ...product, active_pricing_rule } });
  } catch (err) {
    return next(err);
  }
});

// POST /api/catalog/products/:slug/validate-config
router.post("/products/:slug/validate-config", async (req, res, next) => {
  try {
    const product = await getProductBySlug(req.params.slug);
    if (!product) {
      return res.status(404).json({ error: "Not Found", message: "Product not found." });
    }

    const submitted = req.body?.configuration || req.body || {};
    const result = validateProductConfiguration(product, submitted);

    if (!result.valid) {
      return res.status(400).json({
        error: "Validation Error",
        message: "Submitted product configuration is invalid.",
        errors: result.errors,
      });
    }

    return res.json({
      valid: true,
      productSlug: product.slug,
      validatedConfig: result.validatedConfig,
      printSpecification: result.printSpecification,
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/catalog/gallery?divisionId=
router.get("/gallery", async (req, res, next) => {
  try {
    const items = await getGalleryItems(req.query.divisionId);
    res.json({ gallery: items });
  } catch (err) {
    next(err);
  }
});

export default router;
