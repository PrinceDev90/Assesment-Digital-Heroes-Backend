import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { supabaseAdmin } from "../db/supabase.js";

/**
 * Resolve a Bearer token via Supabase Auth (primary) or JWT_SECRET fallback (local/test).
 * Always maps to { id, email, role, name, company }.
 */
async function resolveTokenUser(token) {
  if (supabaseAdmin) {
    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (!error && data?.user) {
      const { data: profile } = await supabaseAdmin
        .from("profiles")
        .select("id, role, name, company, email, account_status")
        .eq("id", data.user.id)
        .maybeSingle();

      return {
        id: data.user.id,
        email: profile?.email || data.user.email,
        role: profile?.role || "customer",
        name: profile?.name || data.user.user_metadata?.name || "Customer",
        company: profile?.company || "",
        accountStatus: profile?.account_status || "STANDARD",
      };
    }
  }

  if (env.jwtSecret && !env.jwtSecret.toLowerCase().includes("placeholder")) {
    const decoded = jwt.verify(token, env.jwtSecret);
    return {
      id: decoded.sub || decoded.id,
      email: decoded.email || "",
      role: decoded.role || "customer",
      name: decoded.name || "Customer",
      company: decoded.company || "",
      accountStatus: decoded.accountStatus || "STANDARD",
    };
  }

  return null;
}

/**
 * Attach req.user on all requests. Unauthenticated requests default to role: "visitor".
 */
export async function attachUser(req, res, next) {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) {
    req.user = { id: null, role: "visitor" };
    return next();
  }

  const token = header.slice(7).trim();
  if (!token) {
    req.user = { id: null, role: "visitor" };
    return next();
  }

  try {
    const user = await resolveTokenUser(token);
    req.user = user || { id: null, role: "visitor" };
    return next();
  } catch {
    req.user = { id: null, role: "visitor" };
    return next();
  }
}

/**
 * Require an authenticated user (customer or administrator).
 */
export function requireAuth(req, res, next) {
  if (!req.user || !req.user.id || req.user.role === "visitor") {
    return res.status(401).json({
      error: "Unauthorized",
      message: "Valid authentication token required.",
    });
  }
  return next();
}

/**
 * Require one of the explicitly allowed roles.
 */
export function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        error: "Forbidden",
        message: `Access restricted to roles: ${allowedRoles.join(", ")}.`,
      });
    }
    return next();
  };
}

/**
 * Verify that a non-admin customer owns the target order record.
 */
export function assertOrderOwnership(order, user) {
  if (!order) {
    const err = new Error("Order not found.");
    err.statusCode = 404;
    throw err;
  }
  if (user.role === "administrator") return true;
  if (order.customer_id !== user.id) {
    const err = new Error("Forbidden: you do not have access to this order.");
    err.statusCode = 403;
    throw err;
  }
  return true;
}
