begin;

-- Fixtures (as the migration owner): an open posting with a template draft,
-- a done CV, and an email that waits for it with the draft's own words.
insert into public.opportunity_records(id, user_id, dedupe_key, organization, position, description)
values ('81111111-1111-4111-8111-111111111111', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 'model-email-a', 'Mail Lab', 'ML intern', 'Python.'),
       ('81111111-1111-4111-8111-111111111112', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 'model-email-b', 'Edited Lab', 'CV intern', 'OpenCV.');
insert into public.email_drafts(id, user_id, opportunity_id, version, is_current, recipient, subject, body, automation_content_key)
values ('82222222-2222-4222-8222-222222222221', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '81111111-1111-4111-8111-111111111111', 1, true, 'lab@example.org', 'Application — ML intern', 'Template words.', 'k1'),
       ('82222222-2222-4222-8222-222222222222', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '81111111-1111-4111-8111-111111111112', 1, true, 'cv@example.org', 'Application — CV intern', 'Template words.', 'k2');
insert into public.cv_tailor_jobs(id, user_id, opportunity_id, mode, status, tailored_form, pdf_path, finished_at)
values ('83333333-3333-4333-8333-333333333331', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '81111111-1111-4111-8111-111111111111', 'tailor', 'running', null, null, null),
       ('83333333-3333-4333-8333-333333333332', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '81111111-1111-4111-8111-111111111112', 'tailor', 'done', '{"version":1}', '3a419f7d-36e0-43d5-aa39-156b3177b84a/old.pdf', now() - interval '1 day');
insert into public.email_sender_accounts(user_id, slot, email_address, daily_limit)
values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, 'sender.one@example.org', 5);
insert into public.scheduled_emails(id, user_id, sender_slot, opportunity_id, email_draft_id, recipient, subject, body, send_at, wait_for_cv, cv_job_id)
values ('84444444-4444-4444-8444-444444444441', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, '81111111-1111-4111-8111-111111111111', '82222222-2222-4222-8222-222222222221',
        'lab@example.org', 'Application — ML intern', 'Template words.', now() + interval '1 day', true, '83333333-3333-4333-8333-333333333331'),
       ('84444444-4444-4444-8444-444444444442', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, '81111111-1111-4111-8111-111111111112', '82222222-2222-4222-8222-222222222222',
        'cv@example.org', 'Application — CV intern', 'Words the owner typed.', now() + interval '1 day', false, '83333333-3333-4333-8333-333333333332');

-- The owner cannot forge an email on a job.
set local role authenticated;
set local request.jwt.claim.sub = '3a419f7d-36e0-43d5-aa39-156b3177b84a';
insert into public.cv_tailor_jobs(id, user_id, opportunity_id, status, email_body, email_subject, email_writer)
values ('83333333-3333-4333-8333-333333333339', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '81111111-1111-4111-8111-111111111112', 'queued', 'forged', 'forged', 'model');
do $$
begin
  if exists (select 1 from public.cv_tailor_jobs where email_body = 'forged') then
    raise exception 'owner forged a job email';
  end if;
end $$;
reset role;
delete from public.cv_tailor_jobs where id = '83333333-3333-4333-8333-333333333339';

set local role service_role;

do $$
declare
  v jsonb;
  claimed jsonb;
begin
  -- The worker finishes a CV with its email: the draft and the waiting email take it.
  v := public.automation_finish_cv_job('83333333-3333-4333-8333-333333333331', true, jsonb_build_object(
    'pdf_path', '3a419f7d-36e0-43d5-aa39-156b3177b84a/new-tailored-cv.pdf', 'attachment_name', 'CV.pdf',
    'email_subject', 'Application for ML intern – Jane Doe', 'email_body', E'Dear Hiring Team,\n\nModel words.\n\nPlease find my CV attached.', 'email_writer', 'model'));
  if (v->>'rewritten_emails')::int <> 1 then raise exception 'waiting email not rewritten: %', v; end if;
  if (select body from public.scheduled_emails where id = '84444444-4444-4444-8444-444444444441') not like '%Model words.%' then
    raise exception 'scheduled email kept the template';
  end if;
  if (select writer from public.email_drafts where opportunity_id = '81111111-1111-4111-8111-111111111111' and is_current) <> 'model'
     or (select recipient from public.email_drafts where opportunity_id = '81111111-1111-4111-8111-111111111111' and is_current) <> 'lab@example.org' then
    raise exception 'model draft is not current or lost its recipient';
  end if;
  if (select email_draft_id from public.scheduled_emails where id = '84444444-4444-4444-8444-444444444441') =
     '82222222-2222-4222-8222-222222222221' then
    raise exception 'scheduled email still points at the template draft';
  end if;

  -- Discovery's template does not replace the model draft.
  v := public.automation_prepare_artifacts('3a419f7d-36e0-43d5-aa39-156b3177b84a', '81111111-1111-4111-8111-111111111111', null,
    '{"recipient":"lab@example.org","subject":"Application — ML intern","body":"Newer template words."}', 'key');
  if (v->>'email_created')::boolean then raise exception 'template replaced the model draft'; end if;

  -- Backfill: the older done CV is offered once, and saving it keeps the owner's words.
  if public.automation_count_email_backfill() <> 1 then raise exception 'backfill count wrong'; end if;
  claimed := public.automation_claim_email_backfill(5);
  if jsonb_array_length(claimed) <> 1 or claimed->0->>'id' <> '83333333-3333-4333-8333-333333333332' or claimed->0->>'mode' <> 'email' then
    raise exception 'backfill claim wrong: %', claimed;
  end if;
  if jsonb_array_length(public.automation_claim_email_backfill(5)) <> 0 then raise exception 'claim was not held'; end if;
  v := public.automation_save_job_email('83333333-3333-4333-8333-333333333332', '{"email_subject":"S","email_body":"Plain words.","email_writer":"plain"}');
  if (v->>'rewritten_emails')::int <> 0 then raise exception 'owner-edited email was rewritten'; end if;
  if (select body from public.scheduled_emails where id = '84444444-4444-4444-8444-444444444442') <> 'Words the owner typed.' then
    raise exception 'owner words changed';
  end if;
  if (select writer from public.email_drafts where opportunity_id = '81111111-1111-4111-8111-111111111112' and is_current) <> 'plain' then
    raise exception 'plain draft not saved';
  end if;
  if public.automation_count_email_backfill() <> 0 then raise exception 'backfill not finished'; end if;

  -- Rescoring updates the score; the database reclassifies it.
  if public.automation_rescore_opportunities('3a419f7d-36e0-43d5-aa39-156b3177b84a',
       '[{"id":"81111111-1111-4111-8111-111111111111","match_score":82,"verified_skills":["Python"]}]') <> 1 then
    raise exception 'rescore did not update';
  end if;
  if (select match_score from public.opportunity_records where id = '81111111-1111-4111-8111-111111111111') <> 82 then
    raise exception 'rescore lost the score';
  end if;
end $$;

reset role;
do $$
begin
  if has_function_privilege('authenticated', 'public.automation_claim_email_backfill(integer)', 'execute')
     or has_function_privilege('authenticated', 'public.automation_rescore_opportunities(uuid, jsonb)', 'execute')
     or has_function_privilege('anon', 'public.automation_save_job_email(uuid, jsonb)', 'execute') then
    raise exception 'email backfill functions are callable from the browser';
  end if;
end $$;

rollback;
