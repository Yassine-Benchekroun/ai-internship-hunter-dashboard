begin;

-- Owner path: schedule, cannot forge delivery state, cannot edit sent rows.
set local role authenticated;
set local request.jwt.claim.sub = '3a419f7d-36e0-43d5-aa39-156b3177b84a';

insert into public.email_sender_accounts(user_id, slot, label, email_address, daily_limit)
values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, 'Main', 'sender.one@example.org', 2);

insert into public.scheduled_emails(user_id, sender_slot, recipient, subject, body, send_at, attempts, provider_message_id)
values
  ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, 'lab@example.org', 'Internship application', 'Hello', now() - interval '1 minute', 7, 'forged'),
  ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, 'hr@example.org', 'Application', 'Hello', now() - interval '1 minute', 0, null),
  ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, 'third@example.org', 'Application', 'Hello', now() - interval '1 minute', 0, null),
  ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 2, 'nosender@example.org', 'Application', 'Hello', now() - interval '1 minute', 0, null),
  ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, 'later@example.org', 'Application', 'Hello', now() + interval '1 day', 0, null);

do $$
begin
  if exists (select 1 from public.scheduled_emails where attempts <> 0 or provider_message_id is not null) then
    raise exception 'owner forged delivery fields';
  end if;
  begin
    insert into public.scheduled_emails(user_id, sender_slot, recipient, subject, body, send_at, status)
    values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, 'x@example.org', 's', 'b', now(), 'sent');
    raise exception 'owner inserted a sent row';
  exception when others then
    if sqlerrm = 'owner inserted a sent row' then raise; end if;
  end;
end $$;

-- Worker path.
reset role;
set local role service_role;

do $$
declare
  v_claimed jsonb;
  v_id uuid;
begin
  if has_function_privilege('authenticated', 'public.automation_claim_due_emails(integer)', 'execute')
     or has_function_privilege('anon', 'public.automation_finish_email(uuid,boolean,text,text,jsonb)', 'execute') then
    raise exception 'browser roles can execute outbox worker RPCs';
  end if;

  v_claimed := public.automation_claim_due_emails(10);
  -- daily_limit 2 on slot 1: two claimed, one deferred; slot 2 has no sender.
  if jsonb_array_length(v_claimed) <> 2 then
    raise exception 'expected 2 claimed rows, got %', v_claimed;
  end if;
  if (select count(*) from public.scheduled_emails where recipient = 'nosender@example.org' and status = 'failed' and last_error = 'sender_not_configured') <> 1 then
    raise exception 'missing sender was not reported';
  end if;
  if (select status from public.scheduled_emails where recipient = 'later@example.org') <> 'scheduled' then
    raise exception 'future email was claimed';
  end if;

  v_id := (v_claimed->0->>'id')::uuid;
  perform public.automation_finish_email(v_id, true, 'msg-1', null);
  perform public.automation_finish_email((v_claimed->1->>'id')::uuid, false, null, 'smtp_auth_failed');
  if (select status from public.scheduled_emails where id = v_id) <> 'sent' then
    raise exception 'sent row not recorded';
  end if;
  if (select count(*) from public.application_records where email_subject is not null and recipient_email = (v_claimed->0->>'recipient')) <> 1 then
    raise exception 'application history not recorded';
  end if;
  if (public.automation_finish_email(v_id, true, 'msg-1', null)->>'updated')::boolean then
    raise exception 'finish was not idempotent';
  end if;
  -- limit reached for 24h: the deferred row stays scheduled
  if jsonb_array_length(public.automation_claim_due_emails(10)) <> 1 then
    raise exception 'deferred row should be claimable once the failed row frees capacity';
  end if;
end $$;

-- Owner cannot change a sent email.
reset role;
set local role authenticated;
set local request.jwt.claim.sub = '3a419f7d-36e0-43d5-aa39-156b3177b84a';
do $$
declare v_count integer;
begin
  update public.scheduled_emails set subject = 'changed' where status = 'sent';
  get diagnostics v_count = row_count;
  if v_count <> 0 then raise exception 'owner edited a sent email'; end if;
end $$;

rollback;

-- Three sender slots are allowed; a fourth is rejected.
begin;
do $$
declare v_owner uuid := '3a419f7d-36e0-43d5-aa39-156b3177b84a';
begin
  insert into public.email_sender_accounts(user_id, slot, email_address) values (v_owner, 3, 'apps3@example.org');
  begin
    insert into public.email_sender_accounts(user_id, slot, email_address) values (v_owner, 4, 'apps4@example.org');
    raise exception 'fourth sender slot was accepted';
  exception when check_violation then null;
  end;
  insert into public.scheduled_emails(user_id, sender_slot, recipient, subject, body, send_at)
    values (v_owner, 3, 'lab@example.org', 'S', 'B', now() + interval '1 day');
  begin
    insert into public.scheduled_emails(user_id, sender_slot, recipient, subject, body, send_at)
      values (v_owner, 4, 'lab@example.org', 'S', 'B', now());
    raise exception 'scheduled email with slot 4 was accepted';
  exception when check_violation then null;
  end;
end
$$;
rollback;
