import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import {
  createCheckoutPaymentSession,
  getPaymentStatus,
} from "../services/paymentService.js";

const router = Router();

router.use(requireAuth);

// POST /api/payments/create-session (and /api/v1/payments/create-session)
router.post("/create-session", requireRole("customer", "administrator"), async (req, res, next) => {
  try {
    const { orderId, successUrl, cancelUrl } = req.body || {};
    const session = await createCheckoutPaymentSession({
      orderId,
      customerId: req.user.id,
      successUrl,
      cancelUrl,
      actor: req.user,
    });
    return res.status(201).json(session);
  } catch (err) {
    return next(err);
  }
});

// GET /api/payments/:id/status (and /api/v1/payments/:id/status)
router.get("/:id/status", async (req, res, next) => {
  try {
    const status = await getPaymentStatus({
      paymentIdOrOrderId: req.params.id,
      customerId: req.user.id,
      isAdmin: req.user.role === "administrator",
    });
    return res.json({ payment: status });
  } catch (err) {
    return next(err);
  }
});

export default router;
