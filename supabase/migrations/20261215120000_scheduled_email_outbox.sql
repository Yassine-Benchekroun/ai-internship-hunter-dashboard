begin;

-- Scheduled email outbox.
-- The owner writes or approves every email and chooses when it is sent.
-- Nothing is queued automatically: AI drafts stay in email_drafts until the
-- owner schedules them here. A GitHub Actions job sends due rows through the
-- owner's dedicated sender accounts. Mailbox passwords never enter the
-- database; they live only in GitHub Actions secrets.

create table if not exists public.email_sender_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  slot smallint not null check (slot in (1, 2)),
  label text not null default '' check (char_length(label) <= 80),
  email_address text not null check (email_address ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and char_length(email_address) <= 254),
  display_name text not null default '' check (char_length(display_name) <= 120),
  daily_limit integer not null default 15 check (daily_limit between 1 and 100),
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, slot)
);

create table if not exists public.scheduled_emails (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  sender_slot smallint not null check (sender_slot in (1, 2)),
  opportunity_id uuid references public.opportunity_records(id) on delete set null,
  email_draft_id uuid references public.email_drafts(id) on delete set null,
  recipient text not null check (recipient ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and char_length(recipient) <= 254),
  subject text not null check (char_length(subject) between 1 and 300),
  body text not null check (char_length(body) between 1 and 20000),
  attachment_path text check (attachment_path is null or (char_length(attachment_path) <= 400 and attachment_path !~ '\.\.')),
  attachment_name text check (attachment_name is null or char_length(attachment_name) <= 200),
  send_at timestamptz not null,
  status text not null default 'scheduled' check (status in ('scheduled', 'sending', 'sent', 'failed', 'cancelled')),
  attempts integer not null default 0 check (attempts between 0 and 10),
  claimed_at timestamptz,
  sent_at timestamptz,
  provider_message_id text check (provider_message_id is null or char_length(provider_message_id) <= 300),
  last_error text check (last_error is null or last_error ~ '^[a-z][a-z0-9_]{0,79}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists scheduled_emails_due_idx on public.scheduled_emails (status, send_at);
create index if not exists scheduled_emails_owner_idx on public.scheduled_emails (user_id, send_at desc);
create index if not exists scheduled_emails_opportunity_idx on public.scheduled_emails (opportunity_id);
create index if not exists scheduled_emails_draft_idx on public.scheduled_emails (email_draft_id);

drop trigger if exists email_sender_accounts_updated_at_trigger on public.email_sender_accounts;
create trigger email_sender_accounts_updated_at_trigger
before update on public.email_sender_accounts
for each row execute function public.set_updated_at();

drop trigger if exists scheduled_emails_updated_at_trigger on public.scheduled_emails;
create trigger scheduled_emails_updated_at_trigger
before update on public.scheduled_emails
for each row execute function public.set_updated_at();

-- Browser edits may only schedule, reschedule, retry or cancel. Delivery
-- fields are controlled by the sending worker.
create or replace function private.guard_scheduled_email_owner_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user = 'authenticated' then
    if new.status not in ('scheduled', 'cancelled') then
      raise exception 'scheduled_email_status_is_worker_controlled';
    end if;
    if tg_op = 'UPDATE' and old.status in ('sending', 'sent') then
      raise exception 'scheduled_email_already_sent';
    end if;
    new.attempts := case when tg_op = 'INSERT' then 0 else old.attempts end;
    new.claimed_at := null;
    new.sent_at := null;
    new.provider_message_id := null;
    new.last_error := case when tg_op = 'UPDATE' and new.status = 'cancelled' then old.last_error else null end;
  end if;
  return new;
end;
$$;
revoke all on function private.guard_scheduled_email_owner_write() from public, anon, authenticated;

drop trigger if exists scheduled_emails_owner_guard_trigger on public.scheduled_emails;
create trigger scheduled_emails_owner_guard_trigger
before insert or update on public.scheduled_emails
for each row execute function private.guard_scheduled_email_owner_write();

alter table public.email_sender_accounts enable row level security;
alter table public.scheduled_emails enable row level security;

revoke all on table public.email_sender_accounts, public.scheduled_emails from public, anon;
revoke truncate, references, trigger on table public.email_sender_accounts, public.scheduled_emails from authenticated;
grant select, insert, update, delete on table public.email_sender_accounts, public.scheduled_emails to authenticated;
grant select, insert, update on table public.email_sender_accounts, public.scheduled_emails to service_role;
grant insert on table public.application_records to service_role;

drop policy if exists "Owner manages sender accounts" on public.email_sender_accounts;
create policy "Owner manages sender accounts" on public.email_sender_accounts for all to authenticated
  using ((select public.is_dashboard_owner()) and user_id = (select auth.uid()))
  with check ((select public.is_dashboard_owner()) and user_id = (select auth.uid()));

drop policy if exists "Owner reads scheduled emails" on public.scheduled_emails;
drop policy if exists "Owner creates scheduled emails" on public.scheduled_emails;
drop policy if exists "Owner edits unsent scheduled emails" on public.scheduled_emails;
drop policy if exists "Owner deletes unsent scheduled emails" on public.scheduled_emails;
create policy "Owner reads scheduled emails" on public.scheduled_emails for select to authenticated
  using ((select public.is_dashboard_owner()) and user_id = (select auth.uid()));
create policy "Owner creates scheduled emails" on public.scheduled_emails for insert to authenticated
  with check ((select public.is_dashboard_owner()) and user_id = (select auth.uid()) and status = 'scheduled');
create policy "Owner edits unsent scheduled emails" on public.scheduled_emails for update to authenticated
  using ((select public.is_dashboard_owner()) and user_id = (select auth.uid()) and status in ('scheduled', 'failed', 'cancelled'))
  with check ((select public.is_dashboard_owner()) and user_id = (select auth.uid()) and status in ('scheduled', 'cancelled'));
create policy "Owner deletes unsent scheduled emails" on public.scheduled_emails for delete to authenticated
  using ((select public.is_dashboard_owner()) and user_id = (select auth.uid()) and status in ('scheduled', 'failed', 'cancelled'));

-- Worker contract: claim due rows atomically. A row interrupted while
-- sending is marked failed instead of being retried, so no email is ever
-- sent twice by accident. Each sender's daily limit counts the last 24 hours.
create or replace function public.automation_claim_due_emails(p_limit integer default 10)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 50);
  v_rows jsonb := '[]'::jsonb;
  v_row record;
  v_sent_recent integer;
begin
  update public.scheduled_emails
     set status = 'failed', last_error = 'send_interrupted'
   where status = 'sending' and claimed_at < now() - interval '30 minutes';

  for v_row in
    select e.*, a.email_address as sender_address, a.display_name as sender_name, a.daily_limit, a.enabled as sender_enabled
      from public.scheduled_emails e
      left join public.email_sender_accounts a on a.user_id = e.user_id and a.slot = e.sender_slot
     where e.status = 'scheduled' and e.send_at <= now()
     order by e.send_at
     limit v_limit
     for update of e skip locked
  loop
    if v_row.sender_address is null or not v_row.sender_enabled then
      update public.scheduled_emails set status = 'failed', last_error = 'sender_not_configured' where id = v_row.id;
      continue;
    end if;
    select count(*) into v_sent_recent
      from public.scheduled_emails
     where user_id = v_row.user_id and sender_slot = v_row.sender_slot
       and (status = 'sending' or (status = 'sent' and sent_at > now() - interval '24 hours'));
    if v_sent_recent >= v_row.daily_limit then
      continue; -- stays scheduled; sent on a later run once under the limit
    end if;
    update public.scheduled_emails
       set status = 'sending', attempts = attempts + 1, claimed_at = now(), last_error = null
     where id = v_row.id;
    v_rows := v_rows || jsonb_build_object(
      'id', v_row.id, 'user_id', v_row.user_id, 'sender_slot', v_row.sender_slot,
      'sender_address', v_row.sender_address, 'sender_name', v_row.sender_name,
      'recipient', v_row.recipient, 'subject', v_row.subject, 'body', v_row.body,
      'attachment_path', v_row.attachment_path, 'attachment_name', v_row.attachment_name);
  end loop;
  return v_rows;
end;
$$;

create or replace function public.automation_finish_email(
  p_id uuid,
  p_ok boolean,
  p_provider_message_id text default null,
  p_error text default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.scheduled_emails%rowtype;
  v_org text;
begin
  select * into v_row from public.scheduled_emails where id = p_id and status = 'sending' for update;
  if not found then
    return jsonb_build_object('updated', false);
  end if;
  if p_ok then
    update public.scheduled_emails
       set status = 'sent', sent_at = now(), provider_message_id = left(p_provider_message_id, 300), last_error = null
     where id = p_id;
    select organization into v_org from public.opportunity_records where id = v_row.opportunity_id;
    insert into public.application_records(user_id, opportunity_id, organization, recipient_email, sent_at, email_subject, email_body, application_status, notes)
    values (v_row.user_id, v_row.opportunity_id, coalesce(v_org, split_part(v_row.recipient, '@', 2)), v_row.recipient, now(), v_row.subject, v_row.body, 'sent', 'Sent by the scheduled email outbox.');
  else
    update public.scheduled_emails
       set status = 'failed',
           last_error = case when p_error ~ '^[a-z][a-z0-9_]{0,79}$' then p_error else 'send_failed' end
     where id = p_id;
  end if;
  return jsonb_build_object('updated', true);
end;
$$;

revoke all on function public.automation_claim_due_emails(integer) from public, anon, authenticated;
revoke all on function public.automation_finish_email(uuid, boolean, text, text) from public, anon, authenticated;
grant execute on function public.automation_claim_due_emails(integer) to service_role;
grant execute on function public.automation_finish_email(uuid, boolean, text, text) to service_role;

-- Private storage for CV attachments: <owner id>/<file>. Skipped where the
-- Storage schema is absent (local PGlite contract tests).
do $storage$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    values ('application-files', 'application-files', false, 5242880, array['application/pdf'])
    on conflict (id) do nothing;
    execute 'drop policy if exists "Owner reads application files" on storage.objects';
    execute 'drop policy if exists "Owner uploads application files" on storage.objects';
    execute 'drop policy if exists "Owner deletes application files" on storage.objects';
    execute $p$create policy "Owner reads application files" on storage.objects for select to authenticated
      using (bucket_id = 'application-files' and (storage.foldername(name))[1] = (select auth.uid())::text)$p$;
    execute $p$create policy "Owner uploads application files" on storage.objects for insert to authenticated
      with check (bucket_id = 'application-files' and (storage.foldername(name))[1] = (select auth.uid())::text)$p$;
    execute $p$create policy "Owner deletes application files" on storage.objects for delete to authenticated
      using (bucket_id = 'application-files' and (storage.foldername(name))[1] = (select auth.uid())::text)$p$;
  end if;
end
$storage$;

commit;
