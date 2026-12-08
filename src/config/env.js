import "dotenv/config";

function isPlaceholder(val) {
  if (!val) return true;
  const lower = String(val).toLowerCase();
  return (
    lower.includes("placeholder") ||
    lower.includes("your-new-project-ref") ||
    lower.includes("your-supabase-")
  );
}

export const env = {
  port: Number(process.env.PORT) || 5000,
  nodeEnv: process.env.NODE_ENV || "development",
  corsOrigin: process.env.CORS_ORIGIN || "http://localhost:5173",
  frontendUrl: process.env.FRONTEND_URL || process.env.CORS_ORIGIN || "http://localhost:5173",
  supabaseUrl: process.env.SUPABASE_URL || "",
  supabaseAnonKey: process.env.SUPABASE_ANON_KEY || "",
  supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || "",
  jwtSecret: process.env.JWT_SECRET || "",
  cashfreeAppId: process.env.CASHFREE_APP_ID || "",
  cashfreeSecretKey: process.env.CASHFREE_SECRET_KEY || "",
  cashfreeEnv:
    String(process.env.CASHFREE_ENV || "sandbox").toLowerCase() === "production"
      ? "production"
      : "sandbox",
  cashfreeCurrency: process.env.CASHFREE_CURRENCY || "INR",
  adminEmails: String(process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
};

export const isSupabaseConfigured =
  !isPlaceholder(env.supabaseUrl) &&
  !isPlaceholder(env.supabaseServiceRoleKey);

export const isCashfreeConfigured =
  !isPlaceholder(env.cashfreeAppId) && !isPlaceholder(env.cashfreeSecretKey);

export function warnIfIncompleteEnv() {
  if (!isSupabaseConfigured) {
    console.warn(
      "[env] Supabase credentials are not configured yet. /health and stateless catalog/pricing routes are active; DB & Auth routes await SUPABASE_URL & SUPABASE_SERVICE_ROLE_KEY."
    );
  }
  if (!env.jwtSecret || isPlaceholder(env.jwtSecret)) {
    console.warn(
      "[env] JWT_SECRET is not configured yet. Set a strong secret in backend/.env for local/test JWT fallback."
    );
  }
  if (!isCashfreeConfigured) {
    console.warn(
      "[env] CASHFREE_APP_ID / CASHFREE_SECRET_KEY are not configured yet. Cashfree payment session endpoints will return 503 until configured."
    );
  }
}
