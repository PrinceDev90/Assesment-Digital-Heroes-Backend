import { supabaseAdmin } from "../db/supabase.js";

const VALID_ACTOR_ROLES = new Set(["visitor", "customer", "administrator"]);

/**
 * Record a security, role, or file-access event in `audit_logs` without blocking the request path.
 * Never throws on missing Supabase configuration so local/test smoke runs stay clean.
 */
export function recordAuditLog({
  actorId = null,
  actorRole = null,
  entityType,
  entityId,
  action,
  metadata = {},
}) {
  if (!supabaseAdmin) return Promise.resolve(null);

  const normalizedRole = VALID_ACTOR_ROLES.has(actorRole) ? actorRole : null;

  return Promise.resolve(
    supabaseAdmin
      .from("audit_logs")
      .insert({
        actor_id: actorId || null,
        actor_role: normalizedRole,
        entity_type: String(entityType || "system"),
        entity_id: String(entityId || "unknown"),
        action: String(action || "UNKNOWN"),
        metadata: metadata && typeof metadata === "object" ? metadata : {},
      })
  )
    .then(({ error }) => {
      if (error) {
        console.warn(`[audit] Failed to write audit_logs (${action}): ${error.message}`);
      }
      return null;
    })
    .catch((err) => {
      console.warn(`[audit] Exception writing audit_logs (${action}): ${err.message}`);
      return null;
    });
}
