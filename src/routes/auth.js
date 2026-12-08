import { Router } from "express";
import { env } from "../config/env.js";
import { requireSupabaseAdmin, supabaseAdmin, supabaseAnon } from "../db/supabase.js";
import { hydrateUserProfile, requireAuth } from "../middleware/auth.js";
import { recordAuditLog } from "../services/auditService.js";

const router = Router();

/**
 * POST /api/auth/signup (and /api/v1/auth/signup)
 * Register a customer via Supabase Auth + profiles + user_roles.
 */
router.post("/signup", async (req, res, next) => {
  try {
    const admin = requireSupabaseAdmin();
    const {
      email,
      password,
      fullName,
      name,
      company = "",
      phone = "",
      vatNumber = "",
    } = req.body || {};

    const resolvedFullName = String(fullName || name || "").trim();
    const normalizedEmail = String(email || "").trim().toLowerCase();

    if (!normalizedEmail || !password || !resolvedFullName) {
      return res.status(400).json({
        error: "Validation Error",
        message: "fullName (or name), email, and password are required.",
      });
    }

    if (String(password).length < 8) {
      return res.status(400).json({
        error: "Validation Error",
        message: "Password must be at least 8 characters.",
      });
    }

    const { data: created, error: authErr } = await admin.auth.admin.createUser({
      email: normalizedEmail,
      password,
      email_confirm: true,
      user_metadata: {
        full_name: resolvedFullName,
        company: String(company || ""),
      },
    });

    if (authErr || !created?.user) {
      return res.status(400).json({
        error: "Auth Error",
        message: authErr?.message || "Unable to create user.",
      });
    }

    const userId = created.user.id;

    const { error: profErr } = await admin.from("profiles").upsert(
      {
        id: userId,
        full_name: resolvedFullName,
        company: String(company || ""),
        email: normalizedEmail,
        phone: String(phone || ""),
        vat_number: String(vatNumber || ""),
      },
      { onConflict: "id" }
    );

    if (profErr) {
      return res.status(500).json({ error: "Database Error", message: profErr.message });
    }

    const { error: roleErr } = await admin.from("user_roles").upsert(
      {
        user_id: userId,
        role: "customer",
        admin_permission_group: null,
      },
      { onConflict: "user_id,role,admin_permission_group" }
    );

    if (roleErr) {
      return res.status(500).json({ error: "Database Error", message: roleErr.message });
    }

    const hydratedUser = await hydrateUserProfile(userId, created.user);

    await recordAuditLog({
      actorId: userId,
      actorRole: "customer",
      entityType: "profile",
      entityId: userId,
      action: "AUTH_SIGNUP",
      metadata: { email: normalizedEmail },
    });

    return res.status(201).json({ user: hydratedUser });
  } catch (err) {
    return next(err);
  }
});

/**
 * POST /api/auth/login (and /api/v1/auth/login)
 * Sign in via Supabase Auth and return access token + hydrated role/permission metadata.
 */
router.post("/login", async (req, res, next) => {
  try {
    requireSupabaseAdmin();
    if (!supabaseAnon) {
      return res.status(503).json({
        error: "Service Unavailable",
        message: "SUPABASE_ANON_KEY is required for password sign-in.",
      });
    }

    const { email, password } = req.body || {};
    const normalizedEmail = String(email || "").trim().toLowerCase();

    if (!normalizedEmail || !password) {
      return res.status(400).json({
        error: "Validation Error",
        message: "email and password are required.",
      });
    }

    const { data, error } = await supabaseAnon.auth.signInWithPassword({
      email: normalizedEmail,
      password,
    });

    if (error || !data?.session || !data?.user) {
      await recordAuditLog({
        actorId: null,
        actorRole: "visitor",
        entityType: "auth",
        entityId: normalizedEmail,
        action: "AUTH_LOGIN_FAILED",
        metadata: { reason: error?.message || "Invalid credentials" },
      });

      return res.status(401).json({
        error: "Unauthorized",
        message: error?.message || "Invalid credentials.",
      });
    }

    const hydratedUser = await hydrateUserProfile(data.user.id, data.user);

    await recordAuditLog({
      actorId: data.user.id,
      actorRole: hydratedUser?.role || "customer",
      entityType: "auth",
      entityId: data.user.id,
      action: "AUTH_LOGIN",
      metadata: {
        role: hydratedUser?.role || "customer",
        adminPermissions: hydratedUser?.adminPermissions || [],
      },
    });

    return res.json({
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token || null,
      expiresAt: data.session.expires_at,
      user: hydratedUser,
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * POST /api/auth/logout (and /api/v1/auth/logout)
 * Revoke Supabase session when available and record logout in audit_logs.
 */
router.post("/logout", requireAuth, async (req, res, next) => {
  try {
    if (supabaseAdmin && req.authToken) {
      try {
        await supabaseAdmin.auth.admin.signOut(req.authToken);
      } catch {
        // Non-fatal for local/test JWTs or already-expired sessions
      }
    }

    await recordAuditLog({
      actorId: req.user.id,
      actorRole: req.user.role,
      entityType: "auth",
      entityId: req.user.id,
      action: "AUTH_LOGOUT",
      metadata: {},
    });

    return res.json({
      success: true,
      message: "Signed out successfully.",
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * GET /api/auth/me (and /api/v1/auth/me)
 * Return authenticated user, primary role, and granular admin permissions.
 */
router.get("/me", requireAuth, (req, res) => {
  res.json({ user: req.user });
});

/**
 * POST /api/auth/password-reset (and /api/v1/auth/password-reset)
 * Trigger Supabase password reset email without leaking account existence.
 */
router.post("/password-reset", async (req, res, next) => {
  try {
    const client = supabaseAnon || requireSupabaseAdmin();
    const { email } = req.body || {};
    const normalizedEmail = String(email || "").trim().toLowerCase();

    if (!normalizedEmail) {
      return res.status(400).json({
        error: "Validation Error",
        message: "email is required.",
      });
    }

    const redirectTo = `${String(env.frontendUrl || "").replace(/\/$/, "")}/reset-password`;
    const { error } = await client.auth.resetPasswordForEmail(normalizedEmail, {
      redirectTo,
    });

    if (error) {
      console.warn(`[auth] password-reset warning: ${error.message}`);
    }

    await recordAuditLog({
      actorId: req.user?.id || null,
      actorRole: req.user?.role || "visitor",
      entityType: "auth",
      entityId: normalizedEmail,
      action: "AUTH_PASSWORD_RESET_REQUESTED",
      metadata: {},
    });

    return res.json({
      success: true,
      message: "If an account exists for that email, a password reset link has been sent.",
    });
  } catch (err) {
    return next(err);
  }
});

export default router;
