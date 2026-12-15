# Invited members and AI model credits

Only accounts the admin invites can use the app's private data, the backend
workers (profile sync, discovery, mailbox monitor, Gmail connection) and AI
model credits. Everyone else, signed in or not, sees the read-only demo.

## How it works

- `private.app_members` lists invited accounts by Supabase user ID, with a
  role (`admin` or `member`), whether AI models are allowed, and a monthly
  model-credit limit. The existing owner account becomes the first admin.
- Every private table gets a restrictive "Invited members only" policy, so a
  removed or uninvited account cannot read or write anything, even with a
  valid Supabase session.
- The workers check membership before doing any work (`not_invited`, 403).
- Any future AI model call must first call
  `automation_reserve_model_credits(user_id, units)` (service role only). It
  refuses uninvited accounts, blocked model access, and spending past the
  monthly limit.
- The dashboard's sign-in never creates accounts (`shouldCreateUser: false`).
  New accounts only come from an admin invitation.

## Setup

1. Apply `supabase/migrations/20261215130000_invited_members_model_credits.sql`.
2. Deploy the `admin-members` Edge Function.
3. Recommended: Supabase → Authentication → Sign In / Providers → turn off
   "Allow new users to sign up", so nobody can create an account through the
   Auth API directly. Invitations still work.
4. In the dashboard, open **Members** (admins only) → **Invite account**.
   The person receives an email invitation, signs in, and gets their own
   private workspace.
