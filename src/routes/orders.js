import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import {
  checkoutToOrder,
  getOrderById,
  listOrdersForUser,
  reorderOrder,
} from "../services/orderService.js";

const router = Router();

router.use(requireAuth);

// GET /api/orders (and /api/v1/customer/orders)
router.get("/", async (req, res, next) => {
  try {
    const orders = await listOrdersForUser(req.user);
    return res.json({ orders });
  } catch (err) {
    return next(err);
  }
});

// GET /api/orders/:id (and /api/v1/customer/orders/:id)
router.get("/:id", async (req, res, next) => {
  try {
    const order = await getOrderById(req.params.id, req.user);
    return res.json({ order });
  } catch (err) {
    return next(err);
  }
});

// POST /api/orders/checkout (and /api/v1/customer/orders/checkout)
router.post("/checkout", requireRole("customer", "administrator"), async (req, res, next) => {
  try {
    const { quoteId, addressId, shippingAddress } = req.body || {};
    const order = await checkoutToOrder({
      customerId: req.user.id,
      quoteId,
      addressId,
      shippingAddress,
      actor: req.user,
    });
    return res.status(201).json({ order });
  } catch (err) {
    return next(err);
  }
});

// POST /api/orders — Compatibility direct checkout / quote conversion
router.post("/", requireRole("customer", "administrator"), async (req, res, next) => {
  try {
    const { quoteId, addressId, shippingAddress, ...rest } = req.body || {};
    const hasDirectConfig = Boolean(rest.productSlug || rest.productId || rest.divisionId);
    const order = await checkoutToOrder({
      customerId: req.user.id,
      quoteId,
      addressId,
      shippingAddress,
      directConfig: hasDirectConfig ? rest : null,
      actor: req.user,
    });
    return res.status(201).json({ order });
  } catch (err) {
    return next(err);
  }
});

// POST /api/orders/:id/reorder (and /api/v1/customer/orders/:id/reorder)
router.post("/:id/reorder", requireRole("customer", "administrator"), async (req, res, next) => {
  try {
    const { target = "cart", addressId, shippingAddress, requestReproof = true } = req.body || {};
    const result = await reorderOrder(
      req.params.id,
      { target, addressId, shippingAddress, requestReproof },
      req.user
    );
    return res.status(201).json(result);
  } catch (err) {
    return next(err);
  }
});

export default router;
