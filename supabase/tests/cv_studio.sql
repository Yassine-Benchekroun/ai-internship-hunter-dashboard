begin;

-- Fixtures (as the migration owner).
insert into public.opportunity_records(id, user_id, dedupe_key, organization, position, description)
values ('11111111-1111-4111-8111-111111111111', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 'cv-studio-fixture', 'Fixture Lab', 'ML intern', 'Computer vision with PyTorch');
insert into public.email_drafts(id, user_id, opportunity_id, recipient, subject, body, version, is_current)
values ('22222222-2222-4222-8222-222222222222', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '11111111-1111-4111-8111-111111111111', 'lab@example.org', 'Application', 'Hello', 1, true);

-- Owner path.
set local role authenticated;
set local request.jwt.claim.sub = '3a419f7d-36e0-43d5-aa39-156b3177b84a';

insert into public.cv_studio_profiles(user_id, master_tex, form, auto_tailor)
values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', '\section{Experience}', '{"version":1,"preamble":"","postamble":"","sections":[]}', true);

insert into public.cv_tailor_jobs(id, user_id, opportunity_id, status, pdf_path, attempts)
values ('33333333-3333-4333-8333-333333333333', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '11111111-1111-4111-8111-111111111111', 'queued', '3a419f7d-36e0-43d5-aa39-156b3177b84a/forged.pdf', 5);

insert into public.email_sender_accounts(user_id, slot, email_address, daily_limit)
values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, 'sender.one@example.org', 5);
insert into public.scheduled_emails(id, user_id, sender_slot, opportunity_id, recipient, subject, body, send_at, wait_for_cv, cv_job_id)
values ('44444444-4444-4444-8444-444444444444', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, '11111111-1111-4111-8111-111111111111',
        'lab@example.org', 'Application', 'Hello', now() - interval '1 minute', true, '33333333-3333-4333-8333-333333333333');

do $$
begin
  if exists (select 1 from public.cv_tailor_jobs where pdf_path is not null or attempts <> 0) then
    raise exception 'owner forged CV job results';
  end if;
  begin
    insert into public.cv_tailor_jobs(user_id, opportunity_id, status)
    values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', '11111111-1111-4111-8111-111111111111', 'done');
    raise exception 'owner inserted a finished job';
  exception when others then
    if sqlerrm = 'owner inserted a finished job' then raise; end if;
  end;
end $$;

-- Worker path.
reset role;
set local role service_role;

do $$
declare
  v_count integer;
  v_claim jsonb;
  v_emails jsonb;
  v_finish jsonb;
begin
  -- The fixture draft already has a job, so auto-tailoring adds nothing.
  v_count := public.automation_prepare_cv_jobs(10);
  if v_count <> 1 then raise exception 'expected 1 queued job, got %', v_count; end if;

  -- The email waits for its CV.
  v_emails := public.automation_claim_due_emails(10);
  if jsonb_array_length(v_emails) <> 0 then raise exception 'email was sent before its CV was attached'; end if;

  v_claim := public.automation_claim_cv_jobs(5);
  if jsonb_array_length(v_claim) <> 1 or v_claim->0->'opportunity'->>'position' <> 'ML intern'
     or v_claim->0->'master_form'->>'version' <> '1' then
    raise exception 'claim payload wrong: %', v_claim;
  end if;
  if jsonb_array_length(public.automation_claim_cv_jobs(5)) <> 0 then raise exception 'job claimed twice'; end if;

  begin
    perform public.automation_finish_cv_job('33333333-3333-4333-8333-333333333333', true,
      '{"pdf_path":"someone-else/cv.pdf"}');
    raise exception 'foreign pdf path accepted';
  exception when others then
    if sqlerrm = 'foreign pdf path accepted' then raise; end if;
  end;

  v_finish := public.automation_finish_cv_job('33333333-3333-4333-8333-333333333333', true,
    '{"pdf_path":"3a419f7d-36e0-43d5-aa39-156b3177b84a/0d6f-cv.pdf","attachment_name":"CV - Fixture Lab.pdf","model":"qwen3","tex":"x","plan":{},"report":{}}');
  if (v_finish->>'attached_emails')::int <> 1 then raise exception 'CV not attached: %', v_finish; end if;

  v_emails := public.automation_claim_due_emails(10);
  if jsonb_array_length(v_emails) <> 1 or v_emails->0->>'attachment_name' <> 'CV - Fixture Lab.pdf' then
    raise exception 'email with CV not claimed: %', v_emails;
  end if;
end $$;

-- A waiting email whose job failed is failed, not sent without the CV.
reset role;
insert into public.cv_tailor_jobs(id, user_id, opportunity_id, status, error)
values ('55555555-5555-4555-8555-555555555555', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '11111111-1111-4111-8111-111111111111', 'failed', 'model_unavailable');
insert into public.scheduled_emails(id, user_id, sender_slot, recipient, subject, body, send_at, wait_for_cv, cv_job_id)
values ('66666666-6666-4666-8666-666666666666', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, 'x@example.org', 's', 'b', now() - interval '1 minute', true, '55555555-5555-4555-8555-555555555555');
set local role service_role;
do $$
begin
  perform public.automation_prepare_cv_jobs(0);
  if (select last_error from public.scheduled_emails where id = '66666666-6666-4666-8666-666666666666') <> 'tailored_cv_failed' then
    raise exception 'waiting email was not failed';
  end if;
end $$;

-- Other accounts see nothing and cannot call the worker functions.
reset role;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-000000000099';
do $$
begin
  if exists (select 1 from public.cv_tailor_jobs) or exists (select 1 from public.cv_studio_profiles) then
    raise exception 'uninvited account can read CV Studio data';
  end if;
  begin
    perform public.automation_claim_cv_jobs(5);
    raise exception 'authenticated called the worker';
  exception when insufficient_privilege then null;
  end;
end $$;

rollback;
