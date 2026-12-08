import { Router } from "express";
import { calculateAuthoritativeQuote } from "../services/pricingService.js";

const router = Router();

// POST /api/pricing/calculate
router.post("/calculate", async (req, res, next) => {
  try {
    const quote = await calculateAuthoritativeQuote(req.body || {});
    res.json({ quote });
  } catch (err) {
    next(err);
  }
});

export default router;
