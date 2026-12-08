import { Router } from "express";
import { requireAdminPermission, requireAuth } from "../middleware/auth.js";
import { createPricingRuleVersion, listPricingRules } from "../services/pricingService.js";

const router = Router();

router.use(requireAuth, requireAdminPermission("product_manager"));

// GET /api/admin/pricing-rules
router.get("/pricing-rules", async (req, res, next) => {
  try {
    const rules = await listPricingRules({
      productId: req.query.productId || null,
    });
    return res.json({ pricingRules: rules });
  } catch (err) {
    return next(err);
  }
});

// POST /api/admin/pricing-rules
router.post("/pricing-rules", async (req, res, next) => {
  try {
    const pricingRule = await createPricingRuleVersion(req.body, req.user);
    return res.status(201).json({ pricingRule });
  } catch (err) {
    return next(err);
  }
});

export default router;
