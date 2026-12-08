import "dotenv/config";
import { requireSupabaseAdmin } from "../src/db/supabase.js";
import { ADMIN_PERMISSION_GROUPS } from "../src/middleware/auth.js";

const [, , rawEmail, rawGroup = "super_admin"] = process.argv;
const email = String(rawEmail || "").trim().toLowerCase();
const permissionGroup = String(rawGroup || "super_admin").trim();

if (!email) {
  console.error("Usage: npm run make-admin -- <email> [permission_group]");
  console.error(`Valid permission groups: ${ADMIN_PERMISSION_GROUPS.join(", ")}`);
  process.exit(1);
}

if (!ADMIN_PERMISSION_GROUPS.includes(permissionGroup)) {
  console.error(
    `Invalid permission group '${permissionGroup}'. Allowed: ${ADMIN_PERMISSION_GROUPS.join(", ")}`
  );
  process.exit(1);
}

async function run() {
  const admin = requireSupabaseAdmin();

  let { data: profile } = await admin
    .from("profiles")
    .select("id, email, full_name")
    .eq("email", email)
    .maybeSingle();

  if (!profile) {
    const { data: usersPage, error: listErr } = await admin.auth.admin.listUsers({
      page: 1,
      perPage: 1000,
    });
    if (listErr) throw new Error(listErr.message);

    const authUser = (usersPage?.users || []).find(
      (u) => String(u.email || "").toLowerCase() === email
    );
    if (!authUser) {
      console.error(`No user found with email '${email}'. Sign up first, then re-run.`);
      process.exit(1);
    }

    const fullName =
      authUser.user_metadata?.full_name || authUser.user_metadata?.name || "Admin";
    const { data: inserted, error: profErr } = await admin
      .from("profiles")
      .upsert(
        { id: authUser.id, full_name: fullName, email },
        { onConflict: "id" }
      )
      .select("id, email, full_name")
      .single();
    if (profErr) throw new Error(profErr.message);
    profile = inserted;
  }

  const { error: roleErr } = await admin.from("user_roles").upsert(
    {
      user_id: profile.id,
      role: "administrator",
      admin_permission_group: permissionGroup,
    },
    { onConflict: "user_id,role,admin_permission_group" }
  );

  if (roleErr) throw new Error(roleErr.message);

  console.log(
    `Granted 'administrator' (${permissionGroup}) to ${profile.email} (${profile.id}).`
  );
}

run().catch((err) => {
  console.error("[make-admin] Failed:", err.message);
  process.exit(1);
});
