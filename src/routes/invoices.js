import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import {
  getImmutableXeroExportForOrder,
  getInvoiceForOrder,
  listInvoicesForUser,
} from "../services/invoiceService.js";
import { formatXeroInvoiceCsv } from "../services/xeroService.js";

const router = Router();

router.use(requireAuth);

// GET /api/invoices — List customer's own invoices (or all for administrator)
router.get("/", async (req, res, next) => {
  try {
    const invoices = await listInvoicesForUser(req.user);
    return res.json({ invoices });
  } catch (err) {
    return next(err);
  }
});

// GET /api/invoices/:orderId — Immutable invoice details + short-lived signed PDF URL
router.get("/:orderId", async (req, res, next) => {
  try {
    const invoice = await getInvoiceForOrder(req.params.orderId, req.user);
    return res.json({ invoice });
  } catch (err) {
    return next(err);
  }
});

// GET /api/invoices/:orderId/xero?format=json|csv — Frozen Xero ACCREC/OUTPUT2 export
router.get("/:orderId/xero", async (req, res, next) => {
  try {
    const payload = await getImmutableXeroExportForOrder(req.params.orderId, req.user);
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
