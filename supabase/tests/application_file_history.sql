begin;

-- Fixtures (as the migration owner).
insert into public.opportunity_records(id, user_id, dedupe_key, organization, position, source_url)
values ('81111111-1111-4111-8111-111111111111', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 'history-a', 'History Lab', 'Vision intern', 'https://example.org/jobs/1'),
       ('82222222-2222-4222-8222-222222222222', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 'history-b', 'Form Corp', 'ML intern', 'https://example.org/jobs/2');
insert into public.email_sender_accounts(user_id, slot, email_address)
values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 3, 'apply.three@example.org');
insert into public.scheduled_emails(id, user_id, sender_slot, opportunity_id, recipient, subject, body, send_at, attachment_path, attachment_name)
values ('83333333-3333-4333-8333-333333333333', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 3, '81111111-1111-4111-8111-111111111111',
        'lab@history.example.org', 'Application', 'Hello', now() - interval '1 minute',
        '3a419f7d-36e0-43d5-aa39-156b3177b84a/cv.pdf', 'CV.pdf');

set local role service_role;

do $$
declare
  v_claimed jsonb;
  v_result jsonb;
  v_app uuid;
begin
  if has_function_privilege('authenticated', 'public.automation_record_form_application(uuid,text,jsonb)', 'execute')
     or has_function_privilege('anon', 'public.automation_finish_email(uuid,boolean,text,text,jsonb)', 'execute') then
    raise exception 'browser roles can execute history worker RPCs';
  end if;

  v_claimed := public.automation_claim_due_emails(50);
  if not exists (select 1 from jsonb_array_elements(v_claimed) e where e->>'id' = '83333333-3333-4333-8333-333333333333') then
    raise exception 'fixture email not claimed: %', v_claimed;
  end if;

  -- A file outside the owner's folder is refused and nothing is recorded.
  begin
    perform public.automation_finish_email('83333333-3333-4333-8333-333333333333', true, 'm', null,
      '[{"kind":"cv","file_name":"CV.pdf","storage_path":"someone-else/cv.pdf"}]');
    raise exception 'foreign file path accepted';
  exception when others then
    if sqlerrm <> 'application_file_path_invalid' then raise; end if;
  end;

  v_result := public.automation_finish_email('83333333-3333-4333-8333-333333333333', true, 'msg-h', null, jsonb_build_array(
    jsonb_build_object('kind', 'cv', 'file_name', 'CV.pdf', 'storage_path', '3a419f7d-36e0-43d5-aa39-156b3177b84a/applications/email-83333333-3333-4333-8333-333333333333/CV.pdf', 'size_bytes', 1200, 'sha256', repeat('a', 64)),
    jsonb_build_object('kind', 'email', 'file_name', 'Email.eml', 'storage_path', '3a419f7d-36e0-43d5-aa39-156b3177b84a/applications/email-83333333-3333-4333-8333-333333333333/Email.eml', 'content_type', 'message/rfc822'),
    jsonb_build_object('kind', 'weird', 'file_name', 'x', 'storage_path', '3a419f7d-36e0-43d5-aa39-156b3177b84a/applications/email-83333333-3333-4333-8333-333333333333/x', 'sha256', 'not-a-hash')));
  v_app := (v_result->>'application_id')::uuid;
  if v_app is null or (v_result->>'files')::int <> 3 then
    raise exception 'email application not recorded: %', v_result;
  end if;
  if not exists (select 1 from public.application_records where id = v_app and channel = 'email'
                   and scheduled_email_id = '83333333-3333-4333-8333-333333333333' and sender_address = 'apply.three@example.org'
                   and position = 'Vision intern' and source_url = 'https://example.org/jobs/1') then
    raise exception 'email application fields missing';
  end if;
  if (select count(*) from public.application_files where application_id = v_app) <> 3
     or not exists (select 1 from public.application_files where application_id = v_app and kind = 'other' and sha256 is null) then
    raise exception 'email files not stored safely';
  end if;
  if not (select sent from public.opportunity_records where id = '81111111-1111-4111-8111-111111111111') then
    raise exception 'emailed posting not marked sent';
  end if;

  v_result := public.automation_record_form_application('82222222-2222-4222-8222-222222222222', 'https://example.org/apply/2', jsonb_build_array(
    jsonb_build_object('kind', 'cv', 'file_name', 'CV.pdf', 'storage_path', '3a419f7d-36e0-43d5-aa39-156b3177b84a/applications/form-1/CV.pdf'),
    jsonb_build_object('kind', 'form_screenshot', 'file_name', 'Submitted.png', 'storage_path', '3a419f7d-36e0-43d5-aa39-156b3177b84a/applications/form-1/Submitted.png', 'content_type', 'image/png')));
  v_app := (v_result->>'application_id')::uuid;
  if not exists (select 1 from public.application_records where id = v_app and channel = 'online_form' and source_url = 'https://example.org/apply/2' and organization = 'Form Corp')
     or (select count(*) from public.application_files where application_id = v_app) <> 2 then
    raise exception 'form application not recorded: %', v_result;
  end if;
  if (select application_status from public.opportunity_records where id = '82222222-2222-4222-8222-222222222222') <> 'sent' then
    raise exception 'form posting not marked sent';
  end if;
end $$;

-- Owner path: reads the history, can attach own files, never another folder.
reset role;
set local role authenticated;
set local request.jwt.claim.sub = '3a419f7d-36e0-43d5-aa39-156b3177b84a';

do $$
declare
  v_app uuid := (select id from public.application_records where channel = 'online_form' limit 1);
begin
  if (select count(*) from public.application_files) <> 5 then
    raise exception 'owner cannot read the file history';
  end if;
  insert into public.application_files(user_id, application_id, kind, file_name, storage_path)
  values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', v_app, 'other', 'Transcript.pdf', '3a419f7d-36e0-43d5-aa39-156b3177b84a/applications/' || v_app || '/Transcript.pdf');
  begin
    insert into public.application_files(user_id, application_id, kind, file_name, storage_path)
    values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', v_app, 'other', 'x.pdf', 'other-user/x.pdf');
    raise exception 'foreign path accepted from browser';
  exception when check_violation then null;
  end;
  delete from public.application_records where id = v_app;
  if exists (select 1 from public.application_files where application_id = v_app) then
    raise exception 'file rows outlived their application';
  end if;
end $$;

rollback;
