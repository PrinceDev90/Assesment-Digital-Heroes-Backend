import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import {
  addCartItem,
  getCart,
  removeCartItem,
  updateCartItem,
} from "../services/cartService.js";

const router = Router();

router.use(requireAuth, requireRole("customer", "administrator"));

// GET /api/cart (and /api/v1/customer/cart)
router.get("/", async (req, res, next) => {
  try {
    const cart = await getCart(req.user.id);
    return res.json({ cart });
  } catch (err) {
    return next(err);
  }
});

// POST /api/cart/items (and /api/v1/customer/cart/items)
router.post("/items", async (req, res, next) => {
  try {
    const result = await addCartItem(req.user.id, req.body || {});
    return res.status(201).json(result);
  } catch (err) {
    return next(err);
  }
});

// PATCH /api/cart/items/:itemId (and /api/v1/customer/cart/items/:itemId)
router.patch("/items/:itemId", async (req, res, next) => {
  try {
    const result = await updateCartItem(req.user.id, req.params.itemId, req.body || {});
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

// DELETE /api/cart/items/:itemId (and /api/v1/customer/cart/items/:itemId)
router.delete("/items/:itemId", async (req, res, next) => {
  try {
    const cart = await removeCartItem(req.user.id, req.params.itemId);
    return res.json({ cart });
  } catch (err) {
    return next(err);
  }
});

export default router;
