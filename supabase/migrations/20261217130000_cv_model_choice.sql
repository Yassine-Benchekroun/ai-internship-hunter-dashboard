-- CV Studio: the member chooses the model per CV, 4B (default, faster) or
-- 14B (slower). Auto-tailored CVs use the size saved in the member's CV
-- Studio settings. The worker can claim only 4B CVs when a 14B CV would not
-- fit in the rest of its run.

alter table public.cv_tailor_jobs add column if not exists model_size text not null default '4b';
alter table public.cv_studio_profiles add column if not exists model_size text not null default '4b';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'cv_tailor_jobs_model_size_check') then
    alter table public.cv_tailor_jobs add constraint cv_tailor_jobs_model_size_check check (model_size in ('4b', '14b'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'cv_studio_profiles_model_size_check') then
    alter table public.cv_studio_profiles add constraint cv_studio_profiles_model_size_check check (model_size in ('4b', '14b'));
  end if;
end $$;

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
  insert into public.cv_tailor_jobs(user_id, opportunity_id, email_draft_id, mode, model_size)
  select d.user_id, d.opportunity_id, d.id, 'tailor', p.model_size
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

-- The claim function gains a size filter: the old one-argument version is replaced.
drop function if exists public.automation_claim_cv_jobs(integer);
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
      'opportunity', v_opp, 'master_form', v_profile.form, 'input_form', v_job.input_form);
  end loop;
  return v_rows;
end;
$$;

revoke all on function public.automation_prepare_cv_jobs(integer) from public, anon, authenticated;
revoke all on function public.automation_claim_cv_jobs(integer, text[]) from public, anon, authenticated;
grant execute on function public.automation_prepare_cv_jobs(integer) to service_role;
grant execute on function public.automation_claim_cv_jobs(integer, text[]) to service_role;
