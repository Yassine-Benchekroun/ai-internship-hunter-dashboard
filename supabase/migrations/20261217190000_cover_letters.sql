begin;

-- Cover letters. When a posting asks for a cover letter (or the member chose
-- "always" in CV Studio), the CV worker writes one with the same open model,
-- checks it against the master CV, compiles it to PDF and stores it next to
-- the tailored CV. The database attaches it to the same scheduled email, and
-- the sender attaches both files.

alter table public.cv_studio_profiles add column if not exists cover_letter_mode text not null default 'when_asked';
alter table public.cv_tailor_jobs add column if not exists cover_letter_path text;
alter table public.cv_tailor_jobs add column if not exists cover_letter_name text;
alter table public.cv_tailor_jobs add column if not exists cover_letter_text text;
alter table public.scheduled_emails add column if not exists cover_letter_path text;
alter table public.scheduled_emails add column if not exists cover_letter_name text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'cv_studio_profiles_cover_letter_mode_check') then
    alter table public.cv_studio_profiles add constraint cv_studio_profiles_cover_letter_mode_check
      check (cover_letter_mode in ('when_asked', 'always', 'never'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'cv_tailor_jobs_cover_letter_check') then
    alter table public.cv_tailor_jobs add constraint cv_tailor_jobs_cover_letter_check check (
      (cover_letter_path is null or (char_length(cover_letter_path) <= 400 and cover_letter_path !~ '\.\.'))
      and (cover_letter_name is null or char_length(cover_letter_name) <= 200)
      and (cover_letter_text is null or char_length(cover_letter_text) <= 12000));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'scheduled_emails_cover_letter_check') then
    alter table public.scheduled_emails add constraint scheduled_emails_cover_letter_check check (
      (cover_letter_path is null or (char_length(cover_letter_path) <= 400 and cover_letter_path !~ '\.\.'))
      and (cover_letter_name is null or char_length(cover_letter_name) <= 200));
  end if;
end $$;

-- The browser may queue a job or cancel a queued one. Results, the cover
-- letter included, are written only by the worker.
create or replace function private.guard_cv_job_owner_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user = 'authenticated' then
    if tg_op = 'INSERT' then
      if new.status <> 'queued' then
        raise exception 'cv_job_status_is_worker_controlled';
      end if;
      new.plan := null; new.report := null; new.tailored_form := null; new.tex := null;
      new.pdf_path := null; new.attachment_name := null; new.model := null; new.error := null;
      new.cover_letter_path := null; new.cover_letter_name := null; new.cover_letter_text := null;
      new.attempts := 0; new.claimed_at := null; new.finished_at := null;
    else
      if not (old.status = 'queued' and new.status = 'cancelled') then
        raise exception 'cv_job_only_queued_jobs_can_be_cancelled';
      end if;
      new := old;
      new.status := 'cancelled';
      new.updated_at := now();
    end if;
    if new.opportunity_id is not null and not exists (
      select 1 from public.opportunity_records o where o.id = new.opportunity_id and o.user_id = new.user_id) then
      raise exception 'cv_job_opportunity_not_owned';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.guard_cv_job_owner_write() from public, anon, authenticated;

-- A member's email may only attach files from the member's own folder: the
-- sender downloads attachments with the service key.
create or replace function private.guard_scheduled_email_files()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user = 'authenticated' then
    if new.attachment_path is not null and split_part(new.attachment_path, '/', 1) <> new.user_id::text then
      raise exception 'scheduled_email_attachment_not_owned';
    end if;
    if new.cover_letter_path is not null and split_part(new.cover_letter_path, '/', 1) <> new.user_id::text then
      raise exception 'scheduled_email_cover_letter_not_owned';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.guard_scheduled_email_files() from public, anon, authenticated;

drop trigger if exists scheduled_emails_files_guard_trigger on public.scheduled_emails;
create trigger scheduled_emails_files_guard_trigger
before insert or update on public.scheduled_emails
for each row execute function private.guard_scheduled_email_files();

-- The claim also returns the member's cover letter choice.
create or replace function public.automation_claim_cv_jobs(p_limit integer default 5, p_sizes text[] default null)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 5), 1), 30);
  v_rows jsonb := '[]'::jsonb;
  v_job record;
  v_profile public.cv_studio_profiles%rowtype;
  v_opp jsonb;
begin
  for v_job in
    select * from public.cv_tailor_jobs
     where status = 'queued'
       and (p_sizes is null or model_size = any(p_sizes))
     order by created_at
     limit v_limit
     for update skip locked
  loop
    select * into v_profile from public.cv_studio_profiles where user_id = v_job.user_id;
    if v_job.mode = 'tailor' and not found then
      update public.cv_tailor_jobs set status = 'failed', error = 'master_cv_missing', finished_at = now() where id = v_job.id;
      continue;
    end if;
    select jsonb_build_object(
             'id', o.id, 'organization', o.organization, 'position', o.position,
             'research_area', o.research_area, 'opportunity_type', o.opportunity_type,
             'city', o.city, 'country', o.country, 'requirements', o.requirements,
             'description', left(o.description, 20000))
      into v_opp
      from public.opportunity_records o
     where o.id = v_job.opportunity_id and o.user_id = v_job.user_id;
    update public.cv_tailor_jobs
       set status = 'running', attempts = attempts + 1, claimed_at = now(), error = null
     where id = v_job.id;
    v_rows := v_rows || jsonb_build_object(
      'id', v_job.id, 'user_id', v_job.user_id, 'mode', v_job.mode, 'model_size', v_job.model_size,
      'cover_letter_mode', coalesce(v_profile.cover_letter_mode, 'when_asked'),
      'opportunity', v_opp, 'master_form', v_profile.form, 'input_form', v_job.input_form);
  end loop;
  return v_rows;
end;
$$;

-- p_result: {plan, report, tailored_form, tex, pdf_path, attachment_name, model, error,
--            cover_letter_path, cover_letter_name, cover_letter_text}
create or replace function public.automation_finish_cv_job(p_id uuid, p_ok boolean, p_result jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_job public.cv_tailor_jobs%rowtype;
  v_r jsonb := coalesce(p_result, '{}'::jsonb);
  v_attached integer := 0;
  v_error text := v_r->>'error';
  v_letter text := nullif(v_r->>'cover_letter_path', '');
  v_letter_name text := left(coalesce(nullif(v_r->>'cover_letter_name', ''), 'Cover_Letter.pdf'), 200);
begin
  select * into v_job from public.cv_tailor_jobs where id = p_id and status = 'running' for update;
  if not found then
    return jsonb_build_object('updated', false);
  end if;
  if p_ok then
    if coalesce(v_r->>'pdf_path', '') = '' or split_part(v_r->>'pdf_path', '/', 1) <> v_job.user_id::text then
      raise exception 'cv_job_pdf_path_invalid';
    end if;
    if v_letter is not null and split_part(v_letter, '/', 1) <> v_job.user_id::text then
      raise exception 'cv_job_cover_letter_path_invalid';
    end if;
    update public.cv_tailor_jobs
       set status = 'done', finished_at = now(), error = null,
           plan = v_r->'plan', report = v_r->'report', tailored_form = v_r->'tailored_form',
           tex = v_r->>'tex', pdf_path = v_r->>'pdf_path',
           attachment_name = left(coalesce(nullif(v_r->>'attachment_name', ''), 'CV.pdf'), 200),
           model = left(v_r->>'model', 200),
           cover_letter_path = v_letter,
           cover_letter_name = case when v_letter is null then null else v_letter_name end,
           cover_letter_text = case when v_letter is null then null else left(v_r->>'cover_letter_text', 12000) end
     where id = p_id;
    update public.scheduled_emails e
       set attachment_path = v_r->>'pdf_path',
           attachment_name = left(coalesce(nullif(v_r->>'attachment_name', ''), 'CV.pdf'), 200),
           cover_letter_path = coalesce(v_letter, e.cover_letter_path),
           cover_letter_name = case when v_letter is null then e.cover_letter_name else v_letter_name end,
           cv_job_id = p_id
     where e.user_id = v_job.user_id and e.status = 'scheduled'
       and (e.cv_job_id = p_id
            or (e.wait_for_cv and e.attachment_path is null and v_job.opportunity_id is not null
                and e.opportunity_id = v_job.opportunity_id));
    get diagnostics v_attached = row_count;
  else
    update public.cv_tailor_jobs
       set status = 'failed', finished_at = now(),
           error = case when v_error ~ '^[a-z][a-z0-9_]{0,79}$' then v_error else 'tailor_failed' end,
           plan = coalesce(v_r->'plan', plan), report = coalesce(v_r->'report', report),
           model = left(coalesce(v_r->>'model', model), 200)
     where id = p_id;
  end if;
  return jsonb_build_object('updated', true, 'attached_emails', v_attached);
end;
$$;

-- Sending: the cover letter travels with the email.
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
       and not (e.wait_for_cv and e.attachment_path is null)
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
      continue;
    end if;
    update public.scheduled_emails
       set status = 'sending', attempts = attempts + 1, claimed_at = now(), last_error = null
     where id = v_row.id;
    v_rows := v_rows || jsonb_build_object(
      'id', v_row.id, 'user_id', v_row.user_id, 'sender_slot', v_row.sender_slot,
      'sender_address', v_row.sender_address, 'sender_name', v_row.sender_name,
      'recipient', v_row.recipient, 'subject', v_row.subject, 'body', v_row.body,
      'attachment_path', v_row.attachment_path, 'attachment_name', v_row.attachment_name,
      'cover_letter_path', v_row.cover_letter_path, 'cover_letter_name', v_row.cover_letter_name);
  end loop;
  return v_rows;
end;
$$;

revoke all on function public.automation_claim_cv_jobs(integer, text[]) from public, anon, authenticated;
revoke all on function public.automation_finish_cv_job(uuid, boolean, jsonb) from public, anon, authenticated;
revoke all on function public.automation_claim_due_emails(integer) from public, anon, authenticated;
grant execute on function public.automation_claim_cv_jobs(integer, text[]) to service_role;
grant execute on function public.automation_finish_cv_job(uuid, boolean, jsonb) to service_role;
grant execute on function public.automation_claim_due_emails(integer) to service_role;

commit;
