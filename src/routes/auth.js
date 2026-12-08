import { Router } from "express";
import { requireSupabaseAdmin, supabaseAnon } from "../db/supabase.js";
import { requireAuth } from "../middleware/auth.js";

const router = Router();

// POST /api/auth/signup — Register a customer via Supabase Auth + profiles row
router.post("/signup", async (req, res, next) => {
  try {
    const admin = requireSupabaseAdmin();
    const { email, password, name, company } = req.body || {};

    if (!email || !password || !name) {
      return res.status(400).json({
        error: "Validation Error",
        message: "name, email, and password are required.",
      });
    }

    const { data: created, error: authErr } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { name, company: company || "" },
    });

    if (authErr) {
      return res.status(400).json({ error: "Auth Error", message: authErr.message });
    }

    const { data: profile, error: profErr } = await admin
      .from("profiles")
      .upsert(
        {
          id: created.user.id,
          role: "customer",
          name,
          company: company || "",
          email,
        },
        { onConflict: "id" }
      )
      .select("id, role, name, company, email, account_status")
      .single();

    if (profErr) {
      return res.status(500).json({ error: "Database Error", message: profErr.message });
    }

    return res.status(201).json({ user: profile });
  } catch (err) {
    return next(err);
  }
});

// POST /api/auth/login — Sign in via Supabase Auth and return access token + role metadata
router.post("/login", async (req, res, next) => {
  try {
    const admin = requireSupabaseAdmin();
    if (!supabaseAnon) {
      return res.status(503).json({
        error: "Service Unavailable",
        message: "SUPABASE_ANON_KEY is required for password sign-in.",
      });
    }

    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({
        error: "Validation Error",
        message: "email and password are required.",
      });
    }

    const { data, error } = await supabaseAnon.auth.signInWithPassword({ email, password });
    if (error || !data?.session) {
      return res.status(401).json({
        error: "Unauthorized",
        message: error?.message || "Invalid credentials.",
      });
    }

    const { data: profile } = await admin
      .from("profiles")
      .select("id, role, name, company, email, account_status")
      .eq("id", data.user.id)
      .maybeSingle();

    return res.json({
      accessToken: data.session.access_token,
      expiresAt: data.session.expires_at,
      user: profile || {
        id: data.user.id,
        email: data.user.email,
        role: "customer",
      },
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/auth/me — Return authenticated user & role metadata
router.get("/me", requireAuth, (req, res) => {
  res.json({ user: req.user });
});

export default router;
