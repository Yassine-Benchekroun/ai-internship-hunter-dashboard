# Email Outbox and free automation

The dashboard never sends an email on its own. You write an email, or open an
AI draft, choose one of your sender accounts (up to three), attach a CV (and a
cover letter, made by CV Studio when the posting asks for one, or your own PDF)
and pick the time. A free GitHub Actions job sends due emails every 15 minutes.

## What runs, and where (all free)

| Job | When | What it does |
| --- | --- | --- |
| `send-emails` | every 15 minutes | Sends emails whose time has come. Each sender has a daily maximum (default 15, max 100); extra emails wait. Also keeps the free Supabase project from pausing. |
| `daily-discovery` | 06:00 UTC (07:00 Morocco) | Runs `sync-profile`, then `discover-opportunities`. Discovery prepares drafts only. |
| `email-postings` | 06:30 UTC | Searches (Tavily) for internship pages that ask for a CV by email (Moroccan PFE announcements, company and lab pages), has an open model read them, and saves each posting with a draft addressed to the email printed on the page. Never sends. See `.github/workflows/email-postings.yml` for its secrets. |
| `keep-schedule-alive` | 1st of each month | Re-enables the workflow so GitHub's 60-day inactivity rule cannot turn it off. |

GitHub emails you when a scheduled run fails. Actions logs are public on a
public repository, so the scripts print only counts and error codes.

## One-time setup

1. **Restore Supabase.** Supabase dashboard → *AI Internship Hunter* → Restore.
2. **Apply the migration** `supabase/migrations/20261215120000_scheduled_email_outbox.sql`
   (SQL editor or `supabase db push`). It adds the outbox tables, owner-only
   access rules, the sending RPCs, and a private `application-files` bucket for CV PDFs.
3. **Prepare the sender mailboxes (one to three).** For each Gmail account: turn on
   2-Step Verification, then create an App Password (Google Account → Security →
   App passwords). Other providers work too; set `SENDER_n_SMTP_HOST` and
   `SENDER_n_SMTP_PORT` in the workflow env.
4. **GitHub secrets** (repo → Settings → Secrets and variables → Actions):
   - `SUPABASE_URL` — `https://<project-ref>.supabase.co`
   - `SUPABASE_SERVICE_ROLE_KEY` — the service role or `sb_secret_...` key
   - `SENDER_1_ADDRESS`, `SENDER_1_APP_PASSWORD`, `SENDER_2_ADDRESS`, `SENDER_2_APP_PASSWORD`,
     and for a third mailbox `SENDER_3_ADDRESS`, `SENDER_3_APP_PASSWORD` (only add the ones you use)
     (the worker only uses a password for its matching address)
   - `SCHEDULE_API_KEY` — a long random string
5. **Supabase Edge Function secrets:** the same `SCHEDULE_API_KEY`, plus
   `SCHEDULE_OWNER_USER_ID` (your Supabase user id).
6. **Dashboard → Email Outbox:** save each sender; use **Add sender** for the second and third (address, name shown
   to recipients, daily maximum).

## Sending rules

- Only rows you scheduled are sent. AI drafts are never queued automatically.
- Each email is claimed once by the database; if a run is interrupted while
  sending, the email is marked *Failed* rather than retried, so it can never be
  sent twice. Use *Edit* to schedule it again.
- Sent emails are recorded in Application History and cannot be edited.
- Keep volumes low (10–20 a day per mailbox) and only write to addresses that
  are published for applications. Gmail can flag or lock accounts that send
  many similar cold emails.
