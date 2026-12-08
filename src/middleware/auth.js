import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { supabaseAdmin } from "../db/supabase.js";

const AUTH_CACHE_TTL_MS = 60_000;
const AUTH_CACHE_MAX_ENTRIES = 500;
const authTokenCache = new Map();

function hashAuthToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

export function invalidateAuthCacheForUser(userId = null) {
  if (!userId) {
    authTokenCache.clear();
    return;
  }
  for (const [key, entry] of authTokenCache.entries()) {
    if (entry?.user?.id === userId) {
      authTokenCache.delete(key);
    }
  }
}

export const APP_ROLES = Object.freeze(["visitor", "customer", "administrator"]);
export const ADMIN_PERMISSION_GROUPS = Object.freeze([
  "super_admin",
  "product_manager",
  "designer",
  "production_operator",
  "finance_support",
]);

const VISITOR_USER = Object.freeze({
  id: null,
  email: null,
  role: "visitor",
  adminPermissions: [],
});

/**
 * Normalize role and admin permission groups from `user_roles` rows.
 */
export function normalizeUserRoles(roleRows = []) {
  const rows = Array.isArray(roleRows) ? roleRows : [];
  const adminPermissions = Array.from(
    new Set(
      rows
        .filter((row) => row.role === "administrator" && row.admin_permission_group)
        .map((row) => row.admin_permission_group)
        .filter((perm) => ADMIN_PERMISSION_GROUPS.includes(perm))
    )
  );

  if (rows.some((row) => row.role === "administrator")) {
    return { role: "administrator", adminPermissions };
  }

  if (rows.some((row) => row.role === "customer")) {
    return { role: "customer", adminPermissions: [] };
  }

  return { role: "customer", adminPermissions: [] };
}

/**
 * Load profile + user_roles for an authenticated Supabase user ID.
 */
export async function hydrateUserProfile(userId, authUser = null) {
  if (!supabaseAdmin || !userId) return null;

  const [{ data: profile }, { data: roleRows }] = await Promise.all([
    supabaseAdmin
      .from("profiles")
      .select("id, full_name, company, email, phone, vat_number, account_status")
      .eq("id", userId)
      .maybeSingle(),
    supabaseAdmin
      .from("user_roles")
      .select("role, admin_permission_group")
      .eq("user_id", userId),
  ]);

  let { role, adminPermissions } = normalizeUserRoles(roleRows);
  const resolvedEmail = String(profile?.email || authUser?.email || "")
    .trim()
    .toLowerCase();

  if (
    role !== "administrator" &&
    resolvedEmail &&
    Array.isArray(env.adminEmails) &&
    env.adminEmails.includes(resolvedEmail)
  ) {
    await supabaseAdmin
      .from("user_roles")
      .upsert(
        {
          user_id: userId,
          role: "administrator",
          admin_permission_group: "super_admin",
        },
        { onConflict: "user_id,role,admin_permission_group" }
      )
      .catch(() => null);
    role = "administrator";
    adminPermissions = ["super_admin"];
  }

  const fullName =
    profile?.full_name ||
    authUser?.user_metadata?.full_name ||
    authUser?.user_metadata?.name ||
    "Customer";

  return {
    id: userId,
    email: resolvedEmail,
    role,
    adminPermissions,
    fullName,
    name: fullName,
    company: profile?.company || authUser?.user_metadata?.company || "",
    phone: profile?.phone || "",
    vatNumber: profile?.vat_number || "",
    accountStatus: profile?.account_status || "STANDARD",
  };
}

/**
 * Resolve a Bearer token via Supabase Auth (primary, cached 60s) or JWT_SECRET fallback (local/test).
 */
async function resolveTokenUser(token) {
  const tokenKey = hashAuthToken(token);
  const now = Date.now();
  const cached = authTokenCache.get(tokenKey);
  if (cached && cached.expiresAt > now) {
    return cached.user;
  }

  if (supabaseAdmin) {
    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (!error && data?.user) {
      const hydrated = await hydrateUserProfile(data.user.id, data.user);
      if (hydrated) {
        if (authTokenCache.size >= AUTH_CACHE_MAX_ENTRIES) {
          const oldestKey = authTokenCache.keys().next().value;
          if (oldestKey) authTokenCache.delete(oldestKey);
        }
        authTokenCache.set(tokenKey, {
          user: hydrated,
          expiresAt: now + AUTH_CACHE_TTL_MS,
        });
      }
      return hydrated;
    }
  }

  if (env.jwtSecret && !env.jwtSecret.toLowerCase().includes("placeholder")) {
    const decoded = jwt.verify(token, env.jwtSecret);
    const role = APP_ROLES.includes(decoded.role) ? decoded.role : "customer";
    const rawPerms = Array.isArray(decoded.adminPermissions)
      ? decoded.adminPermissions
      : decoded.admin_permission_group
        ? [decoded.admin_permission_group]
        : [];
    const adminPermissions =
      role === "administrator"
        ? Array.from(new Set(rawPerms.filter((p) => ADMIN_PERMISSION_GROUPS.includes(p))))
        : [];
    const fullName = decoded.fullName || decoded.name || "Customer";

    return {
      id: decoded.sub || decoded.id,
      email: decoded.email || "",
      role,
      adminPermissions,
      fullName,
      name: fullName,
      company: decoded.company || "",
      phone: decoded.phone || "",
      vatNumber: decoded.vatNumber || "",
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
    req.user = { ...VISITOR_USER, adminPermissions: [] };
    req.authToken = null;
    return next();
  }

  const token = header.slice(7).trim();
  if (!token) {
    req.user = { ...VISITOR_USER, adminPermissions: [] };
    req.authToken = null;
    return next();
  }

  req.authToken = token;

  try {
    const user = await resolveTokenUser(token);
    req.user = user || { ...VISITOR_USER, adminPermissions: [] };
    return next();
  } catch {
    req.user = { ...VISITOR_USER, adminPermissions: [] };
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
 * Require one of the explicitly allowed primary roles (`visitor`, `customer`, `administrator`).
 */
export function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !req.user.id || req.user.role === "visitor") {
      return res.status(401).json({
        error: "Unauthorized",
        message: "Valid authentication token required.",
      });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        error: "Forbidden",
        message: `Access restricted to roles: ${allowedRoles.join(", ")}.`,
      });
    }
    return next();
  };
}

/**
 * Require administrator role plus `super_admin` or any of the listed admin permissions.
 */
export function requireAdminPermission(...requiredPermissions) {
  return (req, res, next) => {
    if (!req.user || !req.user.id || req.user.role === "visitor") {
      return res.status(401).json({
        error: "Unauthorized",
        message: "Valid authentication token required.",
      });
    }
    if (req.user.role !== "administrator") {
      return res.status(403).json({
        error: "Forbidden",
        message: "Administrator role required.",
      });
    }

    const perms = Array.isArray(req.user.adminPermissions) ? req.user.adminPermissions : [];
    if (perms.includes("super_admin")) {
      return next();
    }

    if (
      requiredPermissions.length === 0 ||
      requiredPermissions.some((perm) => perms.includes(perm))
    ) {
      return next();
    }

    return res.status(403).json({
      error: "Forbidden",
      message: `Requires admin permission: ${requiredPermissions.join(" or ")}.`,
    });
  };
}

/**
 * Middleware factory enforcing strict customer data isolation.
 * Administrators bypass ownership checks; customers must match `customer_id` or `user_id`.
 * Attaches the loaded record to `req.resource`.
 */
export function requireCustomerOwnership(loaderFn) {
  return async (req, res, next) => {
    if (!req.user || !req.user.id || req.user.role === "visitor") {
      return res.status(401).json({
        error: "Unauthorized",
        message: "Valid authentication token required.",
      });
    }

    try {
      const resource = await loaderFn(req);
      if (!resource) {
        return res.status(404).json({
          error: "Not Found",
          message: "Requested resource was not found.",
        });
      }

      if (req.user.role === "administrator") {
        req.resource = resource;
        return next();
      }

      const ownerId = resource.customer_id ?? resource.user_id;
      if (!ownerId || ownerId !== req.user.id) {
        return res.status(403).json({
          error: "Forbidden",
          message: "You do not have permission to access this resource.",
        });
      }

      req.resource = resource;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

export const requireResourceOwnership = requireCustomerOwnership;

/**
 * Verify that a non-admin customer owns the target order record.
 */
export function assertOrderOwnership(order, user) {
  if (!order) {
    const err = new Error("Order not found.");
    err.statusCode = 404;
    throw err;
  }
  if (!user || !user.id || user.role === "visitor") {
    const err = new Error("Unauthorized.");
    err.statusCode = 401;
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
