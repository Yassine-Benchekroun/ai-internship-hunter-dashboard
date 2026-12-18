begin;

-- Application emails written by the model. The CV worker writes each
-- email from the tailored CV it attaches, checks it against that CV, and
-- names the attachments (CV, and the cover letter when there is one) in a
-- sentence the code writes itself. The email becomes the opportunity's
-- current draft and replaces the body of an email that waits for that CV,
-- but only while that body is still the draft's own words: an email the
-- owner edited is never changed.

alter table public.email_drafts add column if not exists writer text not null default 'template';
alter table public.cv_tailor_jobs add column if not exists email_subject text;
alter table public.cv_tailor_jobs add column if not exists email_body text;
alter table public.cv_tailor_jobs add column if not exists email_writer text;
alter table public.cv_tailor_jobs add column if not exists email_claimed_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'email_drafts_writer_check') then
    alter table public.email_drafts add constraint email_drafts_writer_check check (writer in ('template', 'model', 'plain'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'cv_tailor_jobs_email_check') then
    alter table public.cv_tailor_jobs add constraint cv_tailor_jobs_email_check check (
      (email_subject is null or char_length(email_subject) between 1 and 300)
      and (email_body is null or char_length(email_body) between 1 and 20000)
      and (email_writer is null or email_writer in ('model', 'plain')));
  end if;
end $$;

-- The browser may queue a job or cancel a queued one. Results, the cover
-- letter and the email included, are written only by the worker.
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
      new.email_subject := null; new.email_body := null; new.email_writer := null; new.email_claimed_at := null;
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

-- Saves a done job's email: on the job, as the opportunity's new current
-- draft, and on scheduled emails that wait for this CV and still carry
-- their draft's words. Returns how many scheduled emails were updated.
create or replace function private.save_job_email(p_job_id uuid, p_subject text, p_body text, p_writer text)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_job public.cv_tailor_jobs%rowtype;
  v_current public.email_drafts%rowtype;
  v_draft_id uuid;
  v_version integer;
  v_updated integer := 0;
  v_subject text := left(btrim(coalesce(p_subject, '')), 300);
  v_body text := left(coalesce(p_body, ''), 20000);
  v_writer text := case when p_writer = 'model' then 'model' else 'plain' end;
begin
  if v_subject = '' or btrim(v_body) = '' then
    raise exception 'job_email_invalid';
  end if;
  select * into v_job from public.cv_tailor_jobs where id = p_job_id and status = 'done' and mode = 'tailor' for update;
  if not found then
    return 0;
  end if;
  update public.cv_tailor_jobs
     set email_subject = v_subject, email_body = v_body, email_writer = v_writer, email_claimed_at = null
   where id = p_job_id;
  if v_job.opportunity_id is null then
    return 0;
  end if;
  perform 1 from public.opportunity_records where id = v_job.opportunity_id and user_id = v_job.user_id for update;
  select * into v_current from public.email_drafts
   where user_id = v_job.user_id and opportunity_id = v_job.opportunity_id and is_current
   limit 1;
  if found and v_current.subject is not distinct from v_subject and v_current.body = v_body then
    v_draft_id := v_current.id;
  else
    select coalesce(max(version), 0) + 1 into v_version from public.email_drafts
     where user_id = v_job.user_id and opportunity_id = v_job.opportunity_id;
    update public.email_drafts set is_current = false
     where user_id = v_job.user_id and opportunity_id = v_job.opportunity_id and is_current;
    insert into public.email_drafts(user_id, opportunity_id, application_id, version, is_current, recipient, subject, body, writer, automation_content_key)
    values (v_job.user_id, v_job.opportunity_id, v_current.application_id, v_version, true, v_current.recipient, v_subject, v_body, v_writer,
            'job:' || p_job_id::text || ':' || encode(extensions.digest(convert_to(v_subject || E'\n' || v_body, 'UTF8'), 'sha256'), 'hex'))
    returning id into v_draft_id;
  end if;
  -- Scheduled emails that wait for (or carry) this CV, whose words are still
  -- exactly the draft they were made from. Anything the owner typed stays.
  update public.scheduled_emails e
     set subject = v_subject, body = v_body, email_draft_id = v_draft_id
   where e.user_id = v_job.user_id and e.status = 'scheduled' and e.cv_job_id = p_job_id
     and e.email_draft_id is not null
     and exists (select 1 from public.email_drafts d
                  where d.id = e.email_draft_id and d.body = e.body and d.subject is not distinct from e.subject);
  get diagnostics v_updated = row_count;
  return v_updated;
end;
$$;
revoke all on function private.save_job_email(uuid, text, text, text) from public, anon, authenticated;
grant execute on function private.save_job_email(uuid, text, text, text) to service_role;

-- p_result: {plan, report, tailored_form, tex, pdf_path, attachment_name, model, error,
--            cover_letter_path, cover_letter_name, cover_letter_text,
--            email_subject, email_body, email_writer}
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
  v_emails integer := 0;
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
    if v_job.mode = 'tailor' and nullif(btrim(coalesce(v_r->>'email_body', '')), '') is not null
       and nullif(btrim(coalesce(v_r->>'email_subject', '')), '') is not null then
      v_emails := private.save_job_email(p_id, v_r->>'email_subject', v_r->>'email_body', v_r->>'email_writer');
    end if;
  else
    update public.cv_tailor_jobs
       set status = 'failed', finished_at = now(),
           error = case when v_error ~ '^[a-z][a-z0-9_]{0,79}$' then v_error else 'tailor_failed' end,
           plan = coalesce(v_r->'plan', plan), report = coalesce(v_r->'report', report),
           model = left(coalesce(v_r->>'model', model), 200)
     where id = p_id;
  end if;
  return jsonb_build_object('updated', true, 'attached_emails', v_attached, 'rewritten_emails', v_emails);
end;
$$;

-- CVs made before emails were written by the model: the newest done CV of
-- each opportunity that is still open (not applied to, deadline not passed)
-- and has a current draft. A claim holds for 30 minutes.
create or replace function private.email_backfill_candidates()
returns setof public.cv_tailor_jobs
language sql
stable
set search_path = ''
as $$
  select j.* from public.cv_tailor_jobs j
    join public.opportunity_records o on o.id = j.opportunity_id and o.user_id = j.user_id
   where j.mode = 'tailor' and j.status = 'done' and j.email_body is null and j.tailored_form is not null
     and (j.email_claimed_at is null or j.email_claimed_at < now() - interval '30 minutes')
     and o.application_status = 'not_sent'
     and (o.deadline is null or o.deadline >= current_date)
     and exists (select 1 from public.email_drafts d where d.user_id = j.user_id and d.opportunity_id = j.opportunity_id and d.is_current)
     and not exists (select 1 from public.cv_tailor_jobs n
                      where n.user_id = j.user_id and n.opportunity_id = j.opportunity_id and n.mode = 'tailor'
                        and (n.status in ('queued', 'running') or (n.status = 'done' and n.finished_at > j.finished_at)))
$$;
revoke all on function private.email_backfill_candidates() from public, anon, authenticated;
grant execute on function private.email_backfill_candidates() to service_role;

create or replace function public.automation_count_email_backfill()
returns integer
language sql
stable
security invoker
set search_path = ''
as $$
  select count(*)::integer from private.email_backfill_candidates();
$$;

create or replace function public.automation_claim_email_backfill(p_limit integer default 1)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 1), 1), 20);
  v_rows jsonb := '[]'::jsonb;
  v_job record;
  v_opp jsonb;
begin
  for v_job in
    select j.* from public.cv_tailor_jobs j
     where j.id in (select c.id from private.email_backfill_candidates() c)
     order by j.finished_at desc
     limit v_limit
     for update skip locked
  loop
    select jsonb_build_object(
             'id', o.id, 'organization', o.organization, 'position', o.position,
             'research_area', o.research_area, 'opportunity_type', o.opportunity_type,
             'city', o.city, 'country', o.country, 'requirements', o.requirements,
             'description', left(o.description, 20000))
      into v_opp
      from public.opportunity_records o
     where o.id = v_job.opportunity_id and o.user_id = v_job.user_id;
    update public.cv_tailor_jobs set email_claimed_at = now() where id = v_job.id;
    v_rows := v_rows || jsonb_build_object(
      'id', v_job.id, 'user_id', v_job.user_id, 'mode', 'email', 'model_size', v_job.model_size,
      'opportunity', v_opp, 'tailored_form', v_job.tailored_form,
      'cover_letter', v_job.cover_letter_path is not null);
  end loop;
  return v_rows;
end;
$$;

-- p_result: {email_subject, email_body, email_writer} for a claimed job, or
-- {} to release the claim.
create or replace function public.automation_save_job_email(p_id uuid, p_result jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_r jsonb := coalesce(p_result, '{}'::jsonb);
begin
  if nullif(btrim(coalesce(v_r->>'email_body', '')), '') is null or nullif(btrim(coalesce(v_r->>'email_subject', '')), '') is null then
    update public.cv_tailor_jobs set email_claimed_at = null where id = p_id and email_body is null;
    return jsonb_build_object('saved', false);
  end if;
  return jsonb_build_object('saved', true,
    'rewritten_emails', private.save_job_email(p_id, v_r->>'email_subject', v_r->>'email_body', v_r->>'email_writer'));
end;
$$;

-- A draft written by the model (or its plain version, which names the
-- attachments) is not replaced by discovery's template on a later run.
create or replace function public.automation_prepare_artifacts(p_user_id uuid, p_opportunity_id uuid, p_cv jsonb, p_email jsonb, p_content_key text)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare v_cv_id uuid; v_email_id uuid; v_version integer; v_cv_key text; v_email_key text; v_cv_created boolean:=false; v_email_created boolean:=false;
begin
  if nullif(p_content_key,'') is null or length(p_content_key)>128 then raise exception 'invalid_content_key'; end if;
  perform 1 from public.opportunity_records where id=p_opportunity_id and user_id=p_user_id for update;
  if not found then raise exception 'opportunity_not_found'; end if;
  if p_cv is not null and jsonb_typeof(p_cv)<>'null' then
    if jsonb_typeof(p_cv)<>'object' or nullif(btrim(p_cv->>'content'),'') is null then raise exception 'invalid_cv'; end if;
    v_cv_key:=encode(extensions.digest(convert_to(p_cv->>'content','UTF8'),'sha256'),'hex');
    select id into v_cv_id from public.cv_versions where user_id=p_user_id and opportunity_id=p_opportunity_id and automation_content_key=v_cv_key;
    if v_cv_id is null then
      -- Prefer the current legacy version if historical duplicates already exist.
      -- A read lock prevents concurrent editing during this exact-content reuse.
      select id into v_cv_id from public.cv_versions
        where user_id=p_user_id and opportunity_id=p_opportunity_id
          and automation_content_key is null and content=p_cv->>'content'
        order by is_current desc,version desc,id
        limit 1 for share;
    end if;
    if v_cv_id is null then
      select coalesce(max(version),0)+1 into v_version from public.cv_versions where user_id=p_user_id and opportunity_id=p_opportunity_id;
      update public.cv_versions set is_current=false where user_id=p_user_id and opportunity_id=p_opportunity_id and is_current;
      insert into public.cv_versions(user_id,opportunity_id,version,is_current,change_summary,content,automation_content_key)
        values(p_user_id,p_opportunity_id,v_version,true,left(p_cv->>'change_summary',500),p_cv->>'content',v_cv_key) returning id into v_cv_id;
      v_cv_created:=true;
    end if;
  end if;
  if p_email is not null and jsonb_typeof(p_email)<>'null' then
    if jsonb_typeof(p_email)<>'object' or nullif(btrim(p_email->>'body'),'') is null then raise exception 'invalid_email_draft'; end if;
    select id into v_email_id from public.email_drafts
      where user_id=p_user_id and opportunity_id=p_opportunity_id and is_current and writer<>'template';
    if v_email_id is null then
      v_email_key:=encode(extensions.digest(convert_to(jsonb_build_object('recipient',p_email->>'recipient','subject',p_email->>'subject','body',p_email->>'body')::text,'UTF8'),'sha256'),'hex');
      select id into v_email_id from public.email_drafts where user_id=p_user_id and opportunity_id=p_opportunity_id and automation_content_key=v_email_key;
    end if;
    if v_email_id is null then
      select id into v_email_id from public.email_drafts
        where user_id=p_user_id and opportunity_id=p_opportunity_id and automation_content_key is null
          and recipient is not distinct from nullif(p_email->>'recipient','')
          and subject is not distinct from (p_email->>'subject') and body=p_email->>'body'
        order by is_current desc,version desc,id
        limit 1 for share;
    end if;
    if v_email_id is null then
      select coalesce(max(version),0)+1 into v_version from public.email_drafts where user_id=p_user_id and opportunity_id=p_opportunity_id;
      update public.email_drafts set is_current=false where user_id=p_user_id and opportunity_id=p_opportunity_id and is_current;
      insert into public.email_drafts(user_id,opportunity_id,version,is_current,recipient,subject,body,automation_content_key)
        values(p_user_id,p_opportunity_id,v_version,true,nullif(p_email->>'recipient',''),p_email->>'subject',p_email->>'body',v_email_key) returning id into v_email_id;
      v_email_created:=true;
    end if;
  end if;
  -- Preparation readiness remains independent from sending and matching.
  update public.opportunity_records set status='Needs review' where id=p_opportunity_id and user_id=p_user_id and application_status='not_sent';
  return jsonb_build_object('cv_id',v_cv_id,'email_draft_id',v_email_id,'cv_created',v_cv_created,'email_created',v_email_created,'duplicate',not v_cv_created and not v_email_created);
end; $$;

-- Rescoring stored postings after the scoring rules change (scripts/rescore-opportunities.mjs).
create or replace function public.automation_rescore_opportunities(p_user_id uuid, p_scores jsonb)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_count integer := 0;
  v_item jsonb;
  v_rows integer;
begin
  if jsonb_typeof(p_scores) <> 'array' or jsonb_array_length(p_scores) > 500 then
    raise exception 'invalid_scores';
  end if;
  for v_item in select * from jsonb_array_elements(p_scores) loop
    if (v_item->>'match_score') !~ '^\d{1,3}$' or (v_item->>'match_score')::integer > 100 then
      raise exception 'invalid_score';
    end if;
    update public.opportunity_records
       set match_score = (v_item->>'match_score')::integer,
           score_breakdown = coalesce(v_item->'score_breakdown', score_breakdown),
           verified_skills = coalesce(v_item->'verified_skills', verified_skills),
           missing_skills = coalesce(v_item->'missing_skills', missing_skills),
           projects = coalesce(v_item->'projects', projects)
     where id = (v_item->>'id')::uuid and user_id = p_user_id;
    get diagnostics v_rows = row_count;
    v_count := v_count + v_rows;
  end loop;
  return v_count;
end;
$$;

revoke all on function public.automation_finish_cv_job(uuid, boolean, jsonb) from public, anon, authenticated;
revoke all on function public.automation_count_email_backfill() from public, anon, authenticated;
revoke all on function public.automation_claim_email_backfill(integer) from public, anon, authenticated;
revoke all on function public.automation_save_job_email(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.automation_prepare_artifacts(uuid, uuid, jsonb, jsonb, text) from public, anon, authenticated;
revoke all on function public.automation_rescore_opportunities(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.automation_finish_cv_job(uuid, boolean, jsonb) to service_role;
grant execute on function public.automation_count_email_backfill() to service_role;
grant execute on function public.automation_claim_email_backfill(integer) to service_role;
grant execute on function public.automation_save_job_email(uuid, jsonb) to service_role;
grant execute on function public.automation_prepare_artifacts(uuid, uuid, jsonb, jsonb, text) to service_role;
grant execute on function public.automation_rescore_opportunities(uuid, jsonb) to service_role;

commit;
