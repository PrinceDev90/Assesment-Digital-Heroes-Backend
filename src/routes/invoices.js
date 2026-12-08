import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { formatXeroInvoiceCsv, getXeroInvoiceForOrder } from "../services/xeroService.js";

const router = Router();

// GET /api/invoices/:orderId/xero?format=json|csv
router.get("/:orderId/xero", requireAuth, async (req, res, next) => {
  try {
    const payload = await getXeroInvoiceForOrder(req.params.orderId, req.user);
    if (req.query.format === "csv") {
      const csv = formatXeroInvoiceCsv(payload);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${req.params.orderId}_Xero_Invoice.csv"`
      );
      return res.send(csv);
    }
    return res.json({ invoice: payload });
  } catch (err) {
    return next(err);
  }
});

export default router;
