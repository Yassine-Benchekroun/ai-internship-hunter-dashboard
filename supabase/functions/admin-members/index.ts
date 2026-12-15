// Admin-only invitations. The admin invites an email address; Supabase Auth
// sends the invite email and creates the account, and the account is then
// registered as a member with its model-credit limit. Only invited members
// can sign in to private data, run workers, or spend model credits.
import { createClient } from "npm:@supabase/supabase-js@2.119.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: corsHeaders });
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function serviceKey(): string {
  try {
    const value = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}").default;
    if (typeof value === "string" && value) return value;
  } catch { /* fall through */ }
  return Deno.env.get("SUPABASE_SECRET_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
}

async function findUserIdByEmail(admin: any, email: string): Promise<string | null> {
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) return null;
    const match = data.users.find((u: any) => (u.email || "").toLowerCase() === email);
    if (match) return match.id;
    if (data.users.length < 200) return null;
  }
  return null;
}

export async function handleAdminMembers(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const url = Deno.env.get("SUPABASE_URL");
  const key = serviceKey();
  if (!url || !key) return json({ error: "backend_not_configured" }, 503);
  const admin = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

  const token = request.headers.get("Authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token) return json({ error: "unauthorized" }, 401);
  const { data: caller, error: callerError } = await admin.auth.getUser(token);
  if (callerError || !caller.user) return json({ error: "unauthorized" }, 401);
  const { data: access } = await admin.rpc("automation_member_access", { p_user_id: caller.user.id });
  if (access?.member !== true || access?.role !== "admin") return json({ error: "admin_required" }, 403);

  let body: any;
  try { body = await request.json(); } catch { return json({ error: "invalid_request" }, 400); }
  if (body?.action !== "invite") return json({ error: "unknown_action" }, 400);
  const email = String(body.email || "").trim().toLowerCase();
  const role = body.role === "admin" ? "admin" : "member";
  const credits = Math.round(Number(body.monthly_model_credits ?? 200));
  if (!EMAIL.test(email) || email.length > 254) return json({ error: "invalid_email" }, 400);
  if (!Number.isFinite(credits) || credits < 0 || credits > 100000) return json({ error: "invalid_credits" }, 400);
  const redirectTo = typeof body.redirect_to === "string" && /^https:\/\//.test(body.redirect_to) ? body.redirect_to : undefined;

  let userId: string | null = null;
  let invited = false;
  const { data: invite, error: inviteError } = await admin.auth.admin.inviteUserByEmail(email, redirectTo ? { redirectTo } : undefined);
  if (!inviteError && invite?.user?.id) { userId = invite.user.id; invited = true; }
  else userId = await findUserIdByEmail(admin, email); // already has an account
  if (!userId) return json({ error: "invite_failed" }, 502);

  const { data: member, error: registerError } = await admin.rpc("automation_register_member", {
    p_inviter: caller.user.id, p_user_id: userId, p_email: email, p_role: role,
    p_model_access: body.model_access !== false, p_monthly_model_credits: credits,
  });
  if (registerError) return json({ error: "register_failed" }, 500);
  return json({ ok: true, invite_email_sent: invited, member });
}

if (import.meta.main) Deno.serve(handleAdminMembers);
