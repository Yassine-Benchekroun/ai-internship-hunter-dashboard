begin;

-- Fixtures (as the migration owner): one posting that asks for a cover letter.
insert into public.opportunity_records(id, user_id, dedupe_key, organization, position, description)
values ('71111111-1111-4111-8111-111111111111', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 'cover-letter-a', 'Letter Lab', 'ML intern',
        'Send your CV and a cover letter.');

-- Owner path.
set local role authenticated;
set local request.jwt.claim.sub = '3a419f7d-36e0-43d5-aa39-156b3177b84a';

insert into public.cv_studio_profiles(user_id, master_tex, form)
values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', '\section{Experience}', '{"version":1,"preamble":"","postamble":"","sections":[]}');

do $$
begin
  if (select cover_letter_mode from public.cv_studio_profiles) <> 'when_asked' then
    raise exception 'cover letters are not made when asked by default';
  end if;
  update public.cv_studio_profiles set cover_letter_mode = 'always';
  begin
    update public.cv_studio_profiles set cover_letter_mode = 'sometimes';
    raise exception 'unknown cover letter mode accepted';
  exception when check_violation then null;
  end;
end $$;

-- The owner cannot forge a cover letter on a job.
insert into public.cv_tailor_jobs(id, user_id, opportunity_id, status, cover_letter_path, cover_letter_text)
values ('72222222-2222-4222-8222-222222222222', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '71111111-1111-4111-8111-111111111111', 'queued',
        '3a419f7d-36e0-43d5-aa39-156b3177b84a/forged.pdf', 'forged');

insert into public.email_sender_accounts(user_id, slot, email_address, daily_limit)
values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, 'sender.one@example.org', 5);
insert into public.scheduled_emails(id, user_id, sender_slot, opportunity_id, recipient, subject, body, send_at, wait_for_cv, cv_job_id)
values ('73333333-3333-4333-8333-333333333333', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, '71111111-1111-4111-8111-111111111111',
        'lab@example.org', 'Application', 'Hello', now() - interval '1 minute', true, '72222222-2222-4222-8222-222222222222');

do $$
begin
  if exists (select 1 from public.cv_tailor_jobs where cover_letter_path is not null or cover_letter_text is not null) then
    raise exception 'owner forged a cover letter';
  end if;
  -- Emails may only attach files from the member's own folder.
  begin
    insert into public.scheduled_emails(user_id, sender_slot, recipient, subject, body, send_at, cover_letter_path)
    values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, 'lab@example.org', 'A', 'B', now(), '00000000-0000-4000-8000-000000000000/letter.pdf');
    raise exception 'foreign cover letter accepted';
  exception when others then
    if sqlerrm <> 'scheduled_email_cover_letter_not_owned' then raise; end if;
  end;
  begin
    insert into public.scheduled_emails(user_id, sender_slot, recipient, subject, body, send_at, attachment_path)
    values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, 'lab@example.org', 'A', 'B', now(), '00000000-0000-4000-8000-000000000000/cv.pdf');
    raise exception 'foreign attachment accepted';
  exception when others then
    if sqlerrm <> 'scheduled_email_attachment_not_owned' then raise; end if;
  end;
  insert into public.scheduled_emails(user_id, sender_slot, recipient, subject, body, send_at, status, cover_letter_path, cover_letter_name)
  values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, 'lab@example.org', 'A', 'B', now() + interval '1 day', 'scheduled',
          '3a419f7d-36e0-43d5-aa39-156b3177b84a/my-letter.pdf', 'my-letter.pdf');
end $$;

-- Worker path.
reset role;
set local role service_role;

do $$
declare
  v_claim jsonb;
  v_done jsonb;
  v_email record;
begin
  v_claim := public.automation_claim_cv_jobs(5);
  if jsonb_array_length(v_claim) <> 1 or v_claim->0->>'cover_letter_mode' <> 'always' then
    raise exception 'claim lacks the cover letter mode: %', v_claim;
  end if;

  begin
    perform public.automation_finish_cv_job('72222222-2222-4222-8222-222222222222', true, jsonb_build_object(
      'pdf_path', '3a419f7d-36e0-43d5-aa39-156b3177b84a/cv.pdf',
      'cover_letter_path', '00000000-0000-4000-8000-000000000000/letter.pdf'));
    raise exception 'foreign cover letter path accepted';
  exception when others then
    if sqlerrm <> 'cv_job_cover_letter_path_invalid' then raise; end if;
  end;

  v_done := public.automation_finish_cv_job('72222222-2222-4222-8222-222222222222', true, jsonb_build_object(
    'pdf_path', '3a419f7d-36e0-43d5-aa39-156b3177b84a/cv.pdf', 'attachment_name', 'CV_Jane.pdf',
    'cover_letter_path', '3a419f7d-36e0-43d5-aa39-156b3177b84a/letter.pdf', 'cover_letter_name', 'Cover_Letter_Jane.pdf',
    'cover_letter_text', 'Dear Hiring Team'));
  if (v_done->>'attached_emails')::int <> 1 then
    raise exception 'CV and letter not attached: %', v_done;
  end if;
  if (select cover_letter_name from public.cv_tailor_jobs where id = '72222222-2222-4222-8222-222222222222') <> 'Cover_Letter_Jane.pdf' then
    raise exception 'cover letter not stored on the job';
  end if;
  select * into v_email from public.scheduled_emails where id = '73333333-3333-4333-8333-333333333333';
  if v_email.attachment_path <> '3a419f7d-36e0-43d5-aa39-156b3177b84a/cv.pdf'
     or v_email.cover_letter_path <> '3a419f7d-36e0-43d5-aa39-156b3177b84a/letter.pdf'
     or v_email.cover_letter_name <> 'Cover_Letter_Jane.pdf' then
    raise exception 'email did not get both files';
  end if;

  -- The sender receives both files.
  v_claim := public.automation_claim_due_emails(10);
  if jsonb_array_length(v_claim) <> 1 or v_claim->0->>'cover_letter_path' <> '3a419f7d-36e0-43d5-aa39-156b3177b84a/letter.pdf'
     or v_claim->0->>'attachment_path' <> '3a419f7d-36e0-43d5-aa39-156b3177b84a/cv.pdf' then
    raise exception 'claimed email lacks its cover letter: %', v_claim;
  end if;
end $$;

rollback;
