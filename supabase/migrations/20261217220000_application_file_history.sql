begin;

-- Application file history. Every application the app sends (scheduled
-- email) or helps you submit (online form filler) keeps a frozen copy of
-- the exact files that went with it: the CV, the cover letter, the sent
-- email itself (.eml) and, for online forms, a screenshot of the page after
-- you pressed Submit. Copies live in the private application-files bucket
-- under <owner id>/applications/<folder>/ and are never overwritten when
-- CV Studio writes a new version of the CV.

alter table public.application_records add column if not exists channel text not null default 'manual';
alter table public.application_records add column if not exists scheduled_email_id uuid references public.scheduled_emails(id) on delete set null;
alter table public.application_records add column if not exists sender_address text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'application_records_channel_check') then
    alter table public.application_records add constraint application_records_channel_check
      check (channel in ('manual', 'email', 'online_form'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'application_records_sender_address_check') then
    alter table public.application_records add constraint application_records_sender_address_check
      check (sender_address is null or char_length(sender_address) <= 254);
  end if;
end $$;

create unique index if not exists application_records_scheduled_email_idx
  on public.application_records (scheduled_email_id) where scheduled_email_id is not null;

create table if not exists public.application_files (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  application_id uuid not null references public.application_records(id) on delete cascade,
  kind text not null check (kind in ('cv', 'cover_letter', 'email', 'form_screenshot', 'other')),
  file_name text not null check (char_length(file_name) between 1 and 200),
  storage_path text not null check (char_length(storage_path) <= 400 and storage_path !~ '\.\.'),
  content_type text not null default 'application/pdf' check (char_length(content_type) <= 120),
  size_bytes integer check (size_bytes is null or size_bytes between 0 and 52428800),
  sha256 text check (sha256 is null or sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  unique (application_id, storage_path),
  check (split_part(storage_path, '/', 1) = user_id::text)
);

create index if not exists application_files_owner_idx on public.application_files (user_id, application_id);

-- A file row must belong to the same owner as its application.
create or replace function private.guard_application_file_owner()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not exists (select 1 from public.application_records a where a.id = new.application_id and a.user_id = new.user_id) then
    raise exception 'application_file_application_not_owned';
  end if;
  return new;
end;
$$;
revoke all on function private.guard_application_file_owner() from public, anon, authenticated;

drop trigger if exists application_files_owner_guard_trigger on public.application_files;
create trigger application_files_owner_guard_trigger
before insert or update on public.application_files
for each row execute function private.guard_application_file_owner();

alter table public.application_files enable row level security;
revoke all on table public.application_files from public, anon;
revoke truncate, references, trigger on table public.application_files from authenticated;
grant select, insert, delete on table public.application_files to authenticated;
grant select, insert on table public.application_files to service_role;
grant select, update on table public.application_records to service_role;

-- The owner reads the history and may attach files to applications sent
-- outside the app. Copies made by the app are not editable, only deletable
-- together with the application or one by one.
drop policy if exists "Owner reads application files" on public.application_files;
drop policy if exists "Owner adds application files" on public.application_files;
drop policy if exists "Owner deletes application files" on public.application_files;
create policy "Owner reads application files" on public.application_files for select to authenticated
  using ((select public.is_dashboard_owner()) and user_id = (select auth.uid()));
create policy "Owner adds application files" on public.application_files for insert to authenticated
  with check ((select public.is_dashboard_owner()) and user_id = (select auth.uid()));
create policy "Owner deletes application files" on public.application_files for delete to authenticated
  using ((select public.is_dashboard_owner()) and user_id = (select auth.uid()));

-- Shared by both workers: store the file rows of one application.
-- p_files: [{kind, file_name, storage_path, content_type, size_bytes, sha256}]
create or replace function private.record_application_files(p_user_id uuid, p_application_id uuid, p_files jsonb)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_file jsonb;
  v_count integer := 0;
begin
  for v_file in select * from jsonb_array_elements(case when jsonb_typeof(p_files) = 'array' then p_files else '[]'::jsonb end)
  loop
    if coalesce(v_file->>'storage_path', '') = '' or split_part(v_file->>'storage_path', '/', 1) <> p_user_id::text then
      raise exception 'application_file_path_invalid';
    end if;
    insert into public.application_files(user_id, application_id, kind, file_name, storage_path, content_type, size_bytes, sha256)
    values (
      p_user_id, p_application_id,
      case when v_file->>'kind' in ('cv', 'cover_letter', 'email', 'form_screenshot') then v_file->>'kind' else 'other' end,
      left(coalesce(nullif(v_file->>'file_name', ''), 'file'), 200),
      v_file->>'storage_path',
      left(coalesce(nullif(v_file->>'content_type', ''), 'application/pdf'), 120),
      nullif(v_file->>'size_bytes', '')::integer,
      case when v_file->>'sha256' ~ '^[0-9a-f]{64}$' then v_file->>'sha256' else null end)
    on conflict (application_id, storage_path) do nothing;
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;
revoke all on function private.record_application_files(uuid, uuid, jsonb) from public, anon, authenticated;
grant usage on schema private to service_role;
grant execute on function private.record_application_files(uuid, uuid, jsonb) to service_role;

-- Email sender: record the application with its frozen file copies.
drop function if exists public.automation_finish_email(uuid, boolean, text, text);
create or replace function public.automation_finish_email(
  p_id uuid,
  p_ok boolean,
  p_provider_message_id text default null,
  p_error text default null,
  p_files jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.scheduled_emails%rowtype;
  v_opp public.opportunity_records%rowtype;
  v_sender text;
  v_app uuid;
  v_files integer := 0;
begin
  select * into v_row from public.scheduled_emails where id = p_id and status = 'sending' for update;
  if not found then
    return jsonb_build_object('updated', false);
  end if;
  if p_ok then
    update public.scheduled_emails
       set status = 'sent', sent_at = now(), provider_message_id = left(p_provider_message_id, 300), last_error = null
     where id = p_id;
    select * into v_opp from public.opportunity_records where id = v_row.opportunity_id;
    select email_address into v_sender from public.email_sender_accounts where user_id = v_row.user_id and slot = v_row.sender_slot;
    insert into public.application_records(
      user_id, opportunity_id, organization, position, country, contact, source_url, recipient_email, sent_at,
      email_subject, email_body, application_status, notes, channel, scheduled_email_id, sender_address)
    values (
      v_row.user_id, v_row.opportunity_id, coalesce(v_opp.organization, split_part(v_row.recipient, '@', 2)),
      v_opp.position, v_opp.country, v_opp.contact, v_opp.source_url, v_row.recipient, now(),
      v_row.subject, v_row.body, 'sent', 'Sent by the scheduled email outbox.', 'email', v_row.id, v_sender)
    returning id into v_app;
    v_files := private.record_application_files(v_row.user_id, v_app, p_files);
    if v_row.opportunity_id is not null then
      update public.opportunity_records
         set application_status = 'sent', sent = true, sent_date = coalesce(sent_date, current_date)
       where id = v_row.opportunity_id and user_id = v_row.user_id;
    end if;
  else
    update public.scheduled_emails
       set status = 'failed',
           last_error = case when p_error ~ '^[a-z][a-z0-9_]{0,79}$' then p_error else 'send_failed' end
     where id = p_id;
  end if;
  return jsonb_build_object('updated', true, 'application_id', v_app, 'files', v_files);
end;
$$;

-- Online form filler: you pressed Submit and typed "s".
create or replace function public.automation_record_form_application(
  p_opportunity_id uuid,
  p_form_url text default null,
  p_files jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_opp public.opportunity_records%rowtype;
  v_app uuid;
  v_files integer;
begin
  select * into v_opp from public.opportunity_records where id = p_opportunity_id for update;
  if not found then
    raise exception 'opportunity_not_found';
  end if;
  insert into public.application_records(
    user_id, opportunity_id, organization, position, country, contact, source_url, sent_at,
    application_status, notes, channel)
  values (
    v_opp.user_id, v_opp.id, coalesce(nullif(v_opp.organization, ''), 'Organization not listed'), v_opp.position, v_opp.country,
    v_opp.contact, coalesce(nullif(left(p_form_url, 2000), ''), v_opp.source_url), now(),
    'sent', 'Submitted through the online form filler.', 'online_form')
  returning id into v_app;
  v_files := private.record_application_files(v_opp.user_id, v_app, p_files);
  update public.opportunity_records
     set application_status = 'sent', sent = true, sent_date = coalesce(sent_date, current_date)
   where id = v_opp.id;
  return jsonb_build_object('application_id', v_app, 'files', v_files);
end;
$$;

revoke all on function public.automation_finish_email(uuid, boolean, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.automation_record_form_application(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.automation_finish_email(uuid, boolean, text, text, jsonb) to service_role;
grant execute on function public.automation_record_form_application(uuid, text, jsonb) to service_role;

-- The bucket also holds the sent email (.eml), form screenshots and files
-- you attach yourself (Word documents, images, text).
do $storage$
begin
  if to_regclass('storage.buckets') is not null then
    update storage.buckets
       set allowed_mime_types = array[
             'application/pdf', 'message/rfc822', 'image/png', 'image/jpeg', 'text/plain',
             'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
           file_size_limit = greatest(coalesce(file_size_limit, 0), 10485760)
     where id = 'application-files';
  end if;
end
$storage$;

commit;
