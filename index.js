import express from "express";
import cors from "cors";
import { env, isSupabaseConfigured, isCashfreeConfigured, warnIfIncompleteEnv } from "./src/config/env.js";
import { requestLogger } from "./src/middleware/requestLogger.js";
import { notFoundHandler, errorHandler } from "./src/middleware/errorHandler.js";
import { createRateLimiter, securityHeaders } from "./src/middleware/rateLimit.js";
import { attachUser } from "./src/middleware/auth.js";
import authRoutes from "./src/routes/auth.js";
import catalogRoutes from "./src/routes/catalog.js";
import pricingRoutes from "./src/routes/pricing.js";
import orderRoutes from "./src/routes/orders.js";
import cartRoutes from "./src/routes/cart.js";
import addressRoutes from "./src/routes/addresses.js";
import { assetsRouter, designsRouter } from "./src/routes/designs.js";
import proofRoutes, { adminProofsRouter } from "./src/routes/proofs.js";
import printEngineRoutes from "./src/routes/printEngine.js";
import adminRoutes from "./src/routes/admin.js";
import adminProductRoutes from "./src/routes/adminProducts.js";
import adminPricingRoutes from "./src/routes/adminPricing.js";
import adminOutboxRoutes from "./src/routes/adminOutbox.js";
import invoiceRoutes from "./src/routes/invoices.js";
import notificationRoutes from "./src/routes/notifications.js";
import webhookRoutes from "./src/routes/webhooks.js";
import paymentRoutes from "./src/routes/payments.js";

const app = express();

const allowedOrigins = String(env.corsOrigin || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

app.use(securityHeaders);
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes("*") || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`Origin '${origin}' not allowed by CORS.`));
    },
    credentials: true,
  })
);
app.use(requestLogger);

// Raw body must be parsed before express.json() for Cashfree webhook signature verification
app.use("/api/webhooks", express.raw({ type: "application/json" }), webhookRoutes);
app.use("/api/v1/webhooks", express.raw({ type: "application/json" }), webhookRoutes);

app.use(express.json({ limit: "2mb" }));
app.use(attachUser);

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "digital-heroes-api",
    environment: env.nodeEnv,
    supabaseConfigured: isSupabaseConfigured,
    cashfreeConfigured: isCashfreeConfigured,
    timestamp: new Date().toISOString(),
  });
});

const authLimiter = createRateLimiter({ windowMs: 60_000, max: 30, keyPrefix: "auth" });
const pricingLimiter = createRateLimiter({ windowMs: 60_000, max: 120, keyPrefix: "pricing" });
const uploadLimiter = createRateLimiter({ windowMs: 60_000, max: 30, keyPrefix: "upload" });
const paymentLimiter = createRateLimiter({ windowMs: 60_000, max: 30, keyPrefix: "payments" });

app.use("/api/auth", authLimiter, authRoutes);
app.use("/api/v1/auth", authLimiter, authRoutes);
app.use("/api/catalog", catalogRoutes);
app.use("/api/v1/public", catalogRoutes);
app.use("/api/v1/public", pricingLimiter, pricingRoutes);
app.use("/api/pricing", pricingLimiter, pricingRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/payments", paymentLimiter, paymentRoutes);
app.use("/api/v1/payments", paymentLimiter, paymentRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/addresses", addressRoutes);
app.use("/api/v1/customer/orders", orderRoutes);
app.use("/api/v1/customer/cart", cartRoutes);
app.use("/api/v1/customer/addresses", addressRoutes);
app.use("/api/designs", designsRouter);
app.use("/api/assets/upload", uploadLimiter);
app.use("/api/assets", assetsRouter);
app.use("/api/v1/customer/designs", designsRouter);
app.use("/api/proofs", proofRoutes);
app.use("/api/customer/proofs", proofRoutes);
app.use("/api/v1/customer/proofs", proofRoutes);
app.use("/api/print-engine", printEngineRoutes);
app.use("/api/admin", adminProductRoutes);
app.use("/api/admin", adminPricingRoutes);
app.use("/api/admin", adminOutboxRoutes);
app.use("/api/admin", adminProofsRouter);
app.use("/api/v1/admin", adminProofsRouter);
app.use("/api/admin", adminRoutes);
app.use("/api/invoices", invoiceRoutes);
app.use("/api/v1/customer/invoices", invoiceRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/v1/customer/notifications", notificationRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

warnIfIncompleteEnv();

let server = null;
if (!process.env.VERCEL) {
  server = app.listen(env.port, () => {
    console.log(`[server] Digital Heroes API listening on http://localhost:${env.port}`);
  });
}

export default app;
export { app, server };
