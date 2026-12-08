import { createClient } from "@supabase/supabase-js";
import { env, isSupabaseConfigured } from "../config/env.js";

/**
 * Service-role Supabase client for privileged server-side operations
 * (proof approval gate enforcement, production output generation, admin console).
 * Returns null when env credentials are not yet configured so /health boots cleanly.
 */
export const supabaseAdmin = isSupabaseConfigured
  ? createClient(env.supabaseUrl, env.supabaseServiceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
  : null;

/**
 * Anon Supabase client for public/RLS-scoped operations when configured.
 */
export const supabaseAnon =
  isSupabaseConfigured && env.supabaseAnonKey
    ? createClient(env.supabaseUrl, env.supabaseAnonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    : null;

export function requireSupabaseAdmin() {
  if (!supabaseAdmin) {
    const err = new Error(
      "Supabase is not configured. Populate SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in backend/.env."
    );
    err.statusCode = 503;
    throw err;
  }
  return supabaseAdmin;
}
