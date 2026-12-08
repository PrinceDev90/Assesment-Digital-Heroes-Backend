import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import {
  createCheckoutPaymentSession,
  getPaymentStatus,
  verifyCashfreeOrderPayment,
} from "../services/paymentService.js";

const router = Router();

router.use(requireAuth);

// POST /api/payments/create-session (and /api/v1/payments/create-session)
router.post("/create-session", requireRole("customer", "administrator"), async (req, res, next) => {
  try {
    const { orderId, successUrl, cancelUrl, provider } = req.body || {};
    const session = await createCheckoutPaymentSession({
      orderId,
      customerId: req.user.id,
      successUrl,
      cancelUrl,
      provider,
      actor: req.user,
    });
    return res.status(201).json(session);
  } catch (err) {
    return next(err);
  }
});

// POST /api/payments/:id/verify — Direct server-side Cashfree verification on return_url
router.post("/:id/verify", requireRole("customer", "administrator"), async (req, res, next) => {
  try {
    const status = await verifyCashfreeOrderPayment({
      orderId: req.params.id,
      customerId: req.user.id,
      isAdmin: req.user.role === "administrator",
    });
    return res.json({ payment: status });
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
