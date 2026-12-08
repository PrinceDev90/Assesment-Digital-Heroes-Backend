import express from "express";
import cors from "cors";
import { env, isSupabaseConfigured, isStripeConfigured, warnIfIncompleteEnv } from "./src/config/env.js";
import { requestLogger } from "./src/middleware/requestLogger.js";
import { notFoundHandler, errorHandler } from "./src/middleware/errorHandler.js";
import { attachUser } from "./src/middleware/auth.js";
import authRoutes from "./src/routes/auth.js";
import catalogRoutes from "./src/routes/catalog.js";
import pricingRoutes from "./src/routes/pricing.js";
import orderRoutes from "./src/routes/orders.js";
import proofRoutes from "./src/routes/proofs.js";
import printEngineRoutes from "./src/routes/printEngine.js";
import adminRoutes from "./src/routes/admin.js";
import invoiceRoutes from "./src/routes/invoices.js";
import webhookRoutes from "./src/routes/webhooks.js";

const app = express();

app.use(
  cors({
    origin: env.corsOrigin,
    credentials: true,
  })
);
app.use(requestLogger);

// Raw body must be parsed before express.json() for Stripe webhook signature verification
app.use("/api/webhooks", express.raw({ type: "application/json" }), webhookRoutes);

app.use(express.json({ limit: "2mb" }));
app.use(attachUser);

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "digital-heroes-api",
    environment: env.nodeEnv,
    supabaseConfigured: isSupabaseConfigured,
    stripeConfigured: isStripeConfigured,
    timestamp: new Date().toISOString(),
  });
});

app.use("/api/auth", authRoutes);
app.use("/api/catalog", catalogRoutes);
app.use("/api/pricing", pricingRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/proofs", proofRoutes);
app.use("/api/print-engine", printEngineRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/invoices", invoiceRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

warnIfIncompleteEnv();

const server = app.listen(env.port, () => {
  console.log(`[server] Digital Heroes API listening on http://localhost:${env.port}`);
});

export { app, server };
