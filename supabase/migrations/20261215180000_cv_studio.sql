begin;

-- CV Studio: the owner's master CV (LaTeX + the form cut from it) and a queue
-- of tailoring jobs. A GitHub Actions worker runs an open model (Ollama) on
-- each job, applies the plan with the fact guard, compiles the PDF and
-- attaches it to the matching scheduled email. Every model call reserves
-- model credits first (automation_reserve_model_credits).

create table if not exists public.cv_studio_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  master_tex text not null check (char_length(master_tex) between 1 and 200000),
  form jsonb not null check (jsonb_typeof(form) = 'object' and pg_column_size(form) <= 800000),
  auto_tailor boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.cv_tailor_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  opportunity_id uuid references public.opportunity_records(id) on delete cascade,
  email_draft_id uuid references public.email_drafts(id) on delete set null,
  mode text not null default 'tailor' check (mode in ('tailor', 'render')),
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'cancelled')),
  -- render mode: the owner's edited tailored form, compiled without a model call
  input_form jsonb check (input_form is null or (jsonb_typeof(input_form) = 'object' and pg_column_size(input_form) <= 800000)),
  plan jsonb,
  report jsonb,
  tailored_form jsonb,
  tex text check (tex is null or char_length(tex) <= 200000),
  pdf_path text check (pdf_path is null or (char_length(pdf_path) <= 400 and pdf_path !~ '\.\.')),
  attachment_name text check (attachment_name is null or char_length(attachment_name) <= 200),
  model text check (model is null or char_length(model) <= 200),
  error text check (error is null or error ~ '^[a-z][a-z0-9_]{0,79}$'),
  attempts integer not null default 0 check (attempts between 0 and 10),
  claimed_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (mode = 'render' or opportunity_id is not null),
  check (mode = 'tailor' or input_form is not null)
);

create index if not exists cv_tailor_jobs_queue_idx on public.cv_tailor_jobs (status, created_at);
create index if not exists cv_tailor_jobs_owner_idx on public.cv_tailor_jobs (user_id, created_at desc);
create index if not exists cv_tailor_jobs_opportunity_idx on public.cv_tailor_jobs (opportunity_id);
create index if not exists cv_tailor_jobs_draft_idx on public.cv_tailor_jobs (email_draft_id);

-- An email can wait for its tailored CV: it is not sent until the PDF is attached.
alter table public.scheduled_emails add column if not exists cv_job_id uuid references public.cv_tailor_jobs(id) on delete set null;
alter table public.scheduled_emails add column if not exists wait_for_cv boolean not null default false;
create index if not exists scheduled_emails_cv_job_idx on public.scheduled_emails (cv_job_id);

drop trigger if exists cv_studio_profiles_updated_at_trigger on public.cv_studio_profiles;
create trigger cv_studio_profiles_updated_at_trigger
before update on public.cv_studio_profiles
for each row execute function public.set_updated_at();

drop trigger if exists cv_tailor_jobs_updated_at_trigger on public.cv_tailor_jobs;
create trigger cv_tailor_jobs_updated_at_trigger
before update on public.cv_tailor_jobs
for each row execute function public.set_updated_at();

-- The browser may queue a job or cancel a queued one. Results are written
-- only by the worker.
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

drop trigger if exists cv_tailor_jobs_owner_guard_trigger on public.cv_tailor_jobs;
create trigger cv_tailor_jobs_owner_guard_trigger
before insert or update on public.cv_tailor_jobs
for each row execute function private.guard_cv_job_owner_write();

-- A scheduled email may only point at the owner's own CV job.
create or replace function private.guard_scheduled_email_cv_job()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.cv_job_id is not null and not exists (
    select 1 from public.cv_tailor_jobs j where j.id = new.cv_job_id and j.user_id = new.user_id) then
    raise exception 'scheduled_email_cv_job_not_owned';
  end if;
  return new;
end;
$$;
revoke all on function private.guard_scheduled_email_cv_job() from public, anon, authenticated;

drop trigger if exists scheduled_emails_cv_job_guard_trigger on public.scheduled_emails;
create trigger scheduled_emails_cv_job_guard_trigger
before insert or update on public.scheduled_emails
for each row execute function private.guard_scheduled_email_cv_job();

alter table public.cv_studio_profiles enable row level security;
alter table public.cv_tailor_jobs enable row level security;

revoke all on table public.cv_studio_profiles, public.cv_tailor_jobs from public, anon;
revoke truncate, references, trigger on table public.cv_studio_profiles, public.cv_tailor_jobs from authenticated;
grant select, insert, update, delete on table public.cv_studio_profiles to authenticated;
grant select, insert, update, delete on table public.cv_tailor_jobs to authenticated;
grant select, insert, update on table public.cv_studio_profiles, public.cv_tailor_jobs to service_role;

drop policy if exists "Owner manages CV Studio profile" on public.cv_studio_profiles;
create policy "Owner manages CV Studio profile" on public.cv_studio_profiles for all to authenticated
  using ((select public.is_dashboard_owner()) and user_id = (select auth.uid()))
  with check ((select public.is_dashboard_owner()) and user_id = (select auth.uid()));

drop policy if exists "Owner reads CV jobs" on public.cv_tailor_jobs;
drop policy if exists "Owner queues CV jobs" on public.cv_tailor_jobs;
drop policy if exists "Owner cancels queued CV jobs" on public.cv_tailor_jobs;
drop policy if exists "Owner deletes finished CV jobs" on public.cv_tailor_jobs;
create policy "Owner reads CV jobs" on public.cv_tailor_jobs for select to authenticated
  using ((select public.is_dashboard_owner()) and user_id = (select auth.uid()));
create policy "Owner queues CV jobs" on public.cv_tailor_jobs for insert to authenticated
  with check ((select public.is_dashboard_owner()) and user_id = (select auth.uid()) and status = 'queued');
create policy "Owner cancels queued CV jobs" on public.cv_tailor_jobs for update to authenticated
  using ((select public.is_dashboard_owner()) and user_id = (select auth.uid()) and status = 'queued')
  with check ((select public.is_dashboard_owner()) and user_id = (select auth.uid()) and status = 'cancelled');
create policy "Owner deletes finished CV jobs" on public.cv_tailor_jobs for delete to authenticated
  using ((select public.is_dashboard_owner()) and user_id = (select auth.uid()) and status in ('done', 'failed', 'cancelled'));

drop policy if exists "Invited members only" on public.cv_studio_profiles;
create policy "Invited members only" on public.cv_studio_profiles as restrictive for all to authenticated
  using ((select public.is_dashboard_owner())) with check ((select public.is_dashboard_owner()));
drop policy if exists "Invited members only" on public.cv_tailor_jobs;
create policy "Invited members only" on public.cv_tailor_jobs as restrictive for all to authenticated
  using ((select public.is_dashboard_owner())) with check ((select public.is_dashboard_owner()));

-- Worker: housekeeping, auto-queue and the number of jobs waiting. Cheap, so
-- the 15-minute run can skip installing the model when nothing is queued.
create or replace function public.automation_prepare_cv_jobs(p_auto_limit integer default 10)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_count integer;
begin
  update public.cv_tailor_jobs
     set status = 'failed', error = 'tailor_interrupted', finished_at = now()
   where status = 'running' and claimed_at < now() - interval '90 minutes';

  -- Owners who turned on automatic tailoring get one job per current AI draft.
  insert into public.cv_tailor_jobs(user_id, opportunity_id, email_draft_id, mode)
  select d.user_id, d.opportunity_id, d.id, 'tailor'
    from public.email_drafts d
    join public.cv_studio_profiles p on p.user_id = d.user_id and p.auto_tailor
   where d.is_current and d.opportunity_id is not null
     and not exists (select 1 from public.cv_tailor_jobs j
                      where j.user_id = d.user_id and j.opportunity_id = d.opportunity_id and j.mode = 'tailor')
   order by d.updated_at desc
   limit least(greatest(coalesce(p_auto_limit, 10), 0), 50);

  -- An email waiting for a CV whose job failed or vanished fails clearly
  -- instead of waiting forever or going out without the CV.
  update public.scheduled_emails e
     set status = 'failed', last_error = 'tailored_cv_failed'
   where e.status = 'scheduled' and e.wait_for_cv and e.attachment_path is null and e.send_at <= now()
     and (e.cv_job_id is null or exists (
       select 1 from public.cv_tailor_jobs j where j.id = e.cv_job_id and j.status in ('failed', 'cancelled')));

  select count(*) into v_count from public.cv_tailor_jobs where status = 'queued';
  return v_count;
end;
$$;

create or replace function public.automation_claim_cv_jobs(p_limit integer default 5)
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
      'id', v_job.id, 'user_id', v_job.user_id, 'mode', v_job.mode,
      'opportunity', v_opp, 'master_form', v_profile.form, 'input_form', v_job.input_form);
  end loop;
  return v_rows;
end;
$$;

-- p_result: {plan, report, tailored_form, tex, pdf_path, attachment_name, model, error}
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
begin
  select * into v_job from public.cv_tailor_jobs where id = p_id and status = 'running' for update;
  if not found then
    return jsonb_build_object('updated', false);
  end if;
  if p_ok then
    if coalesce(v_r->>'pdf_path', '') = '' or split_part(v_r->>'pdf_path', '/', 1) <> v_job.user_id::text then
      raise exception 'cv_job_pdf_path_invalid';
    end if;
    update public.cv_tailor_jobs
       set status = 'done', finished_at = now(), error = null,
           plan = v_r->'plan', report = v_r->'report', tailored_form = v_r->'tailored_form',
           tex = v_r->>'tex', pdf_path = v_r->>'pdf_path',
           attachment_name = left(coalesce(nullif(v_r->>'attachment_name', ''), 'CV.pdf'), 200),
           model = left(v_r->>'model', 200)
     where id = p_id;
    update public.scheduled_emails e
       set attachment_path = v_r->>'pdf_path',
           attachment_name = left(coalesce(nullif(v_r->>'attachment_name', ''), 'CV.pdf'), 200),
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

-- Sending: an email that waits for its tailored CV is skipped until the PDF
-- is attached. Same as before otherwise.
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
      'attachment_path', v_row.attachment_path, 'attachment_name', v_row.attachment_name);
  end loop;
  return v_rows;
end;
$$;

revoke all on function public.automation_prepare_cv_jobs(integer) from public, anon, authenticated;
revoke all on function public.automation_claim_cv_jobs(integer) from public, anon, authenticated;
revoke all on function public.automation_finish_cv_job(uuid, boolean, jsonb) from public, anon, authenticated;
revoke all on function public.automation_claim_due_emails(integer) from public, anon, authenticated;
grant execute on function public.automation_prepare_cv_jobs(integer) to service_role;
grant execute on function public.automation_claim_cv_jobs(integer) to service_role;
grant execute on function public.automation_finish_cv_job(uuid, boolean, jsonb) to service_role;
grant execute on function public.automation_claim_due_emails(integer) to service_role;
grant select on table public.opportunity_records, public.email_drafts to service_role;
grant update on table public.scheduled_emails to service_role;

commit;
