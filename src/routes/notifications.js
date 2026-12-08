import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import {
  listUserNotifications,
  markNotificationRead,
} from "../services/notificationService.js";

const router = Router();

router.use(requireAuth);

// GET /api/notifications
router.get("/", async (req, res, next) => {
  try {
    const notifications = await listUserNotifications(req.user.id);
    return res.json({ notifications });
  } catch (err) {
    return next(err);
  }
});

// PATCH /api/notifications/:id/read
router.patch("/:id/read", async (req, res, next) => {
  try {
    const notification = await markNotificationRead(req.params.id, req.user.id);
    return res.json({ notification });
  } catch (err) {
    return next(err);
  }
});

export default router;
