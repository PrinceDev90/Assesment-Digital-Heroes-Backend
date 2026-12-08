import { Router } from "express";
import {
  calculateAuthoritativeQuote,
  createQuoteSnapshot,
  getQuoteSnapshotById,
} from "../services/pricingService.js";

const router = Router();

// POST /api/pricing/calculate
router.post("/calculate", async (req, res, next) => {
  try {
    const body = req.body || {};
    if (body.persistQuote) {
      const snapshot = await createQuoteSnapshot(body, req.user);
      return res.status(201).json({
        quote: snapshot.pricingSnapshot,
        quoteId: snapshot.quoteId,
        expiresAt: snapshot.expiresAt,
      });
    }
    const quote = await calculateAuthoritativeQuote(body);
    return res.json({ quote });
  } catch (err) {
    return next(err);
  }
});

// POST /api/pricing/quotes (and /api/v1/public/quotes)
router.post("/quotes", async (req, res, next) => {
  try {
    const snapshot = await createQuoteSnapshot(req.body || {}, req.user);
    return res.status(201).json({
      quote: snapshot.pricingSnapshot,
      quoteId: snapshot.quoteId,
      pricingRuleId: snapshot.pricingRuleId,
      pricingRuleVersion: snapshot.pricingRuleVersion,
      expiresAt: snapshot.expiresAt,
      snapshot,
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/pricing/quotes/:id (and /api/v1/public/quotes/:id)
router.get("/quotes/:id", async (req, res, next) => {
  try {
    const snapshot = await getQuoteSnapshotById(req.params.id, req.user);
    return res.json({ snapshot });
  } catch (err) {
    return next(err);
  }
});

export default router;
