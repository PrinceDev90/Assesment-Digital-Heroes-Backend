import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { createAddress, listAddresses } from "../services/cartService.js";

const router = Router();

router.use(requireAuth, requireRole("customer", "administrator"));

// GET /api/addresses (and /api/v1/customer/addresses)
router.get("/", async (req, res, next) => {
  try {
    const addresses = await listAddresses(req.user.id);
    return res.json({ addresses });
  } catch (err) {
    return next(err);
  }
});

// POST /api/addresses (and /api/v1/customer/addresses)
router.post("/", async (req, res, next) => {
  try {
    const address = await createAddress(req.user.id, req.body || {});
    return res.status(201).json({ address });
  } catch (err) {
    return next(err);
  }
});

export default router;
