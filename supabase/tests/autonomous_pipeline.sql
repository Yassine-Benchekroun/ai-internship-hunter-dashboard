begin;

-- Phase 1 SQL contract tests:
-- 1. Deadline-prioritized auto-tailor queue ordering.
-- 2. Cover letter requirement when cover_letter_mode = 'always'.
-- 3. 50/50 balanced sender allocation across Sender 1 & Sender 2 with spacing + daily rollover.
-- 4. Duplicate send prevention & review approve/reject idempotency.
-- 5. Mailbox reply deduplication & status propagation to opportunity/application records.
-- 6. RLS & privilege isolation for authenticated/anon roles.

insert into public.cv_studio_profiles(user_id, master_tex, form, auto_tailor, cover_letter_mode, auto_send_enabled)
values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', '\section{Experience}', '{"version":1,"preamble":"","postamble":"","sections":[]}', true, 'always', false)
on conflict (user_id) do update
  set auto_tailor = true, cover_letter_mode = 'always', auto_send_enabled = false;

insert into public.email_sender_accounts(user_id, slot, email_address, display_name, daily_limit, enabled)
values
  ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 1, 'sender1@example.org', 'Candidate One', 2, true),
  ('3a419f7d-36e0-43d5-aa39-156b3177b84a', 2, 'sender2@example.org', 'Candidate Two', 2, true)
on conflict (user_id, slot) do update
  set email_address = excluded.email_address, daily_limit = excluded.daily_limit, enabled = true;

-- 4 open opportunities with varying deadlines + 1 expired opportunity.
insert into public.opportunity_records(id, user_id, dedupe_key, organization, position, description, contact, deadline, match_score)
values
  ('91111111-1111-4111-8111-111111111101', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 'p1-later', 'Later Lab', 'AI Intern', 'ML', 'later@example.org', current_date + 30, 95),
  ('91111111-1111-4111-8111-111111111102', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 'p1-soon', 'Soon Lab', 'CV Intern', 'CV', 'soon@example.org', current_date + 3, 72),
  ('91111111-1111-4111-8111-111111111103', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 'p1-none', 'No Deadline Lab', 'NLP Intern', 'NLP', 'none@example.org', null, 88),
  ('91111111-1111-4111-8111-111111111104', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 'p1-fourth', 'Fourth Lab', 'RL Intern', 'RL', 'fourth@example.org', current_date + 10, 80),
  ('91111111-1111-4111-8111-111111111105', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 'p1-expired', 'Expired Lab', 'Old Intern', 'AI', 'old@example.org', current_date - 2, 99),
  ('91111111-1111-4111-8111-111111111106', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 'p1-fifth', 'Fifth Lab', 'Robotics Intern', 'ROS', 'fifth@example.org', current_date + 15, 75);

insert into public.email_drafts(id, user_id, opportunity_id, version, is_current, recipient, subject, body, writer)
values
  ('92222222-2222-4222-8222-222222222201', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '91111111-1111-4111-8111-111111111101', 1, true, 'later@example.org', 'App Later', 'Body 1', 'model'),
  ('92222222-2222-4222-8222-222222222202', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '91111111-1111-4111-8111-111111111102', 1, true, 'soon@example.org', 'App Soon', 'Body 2', 'model'),
  ('92222222-2222-4222-8222-222222222203', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '91111111-1111-4111-8111-111111111103', 1, true, 'none@example.org', 'App None', 'Body 3', 'model'),
  ('92222222-2222-4222-8222-222222222204', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '91111111-1111-4111-8111-111111111104', 1, true, 'fourth@example.org', 'App Fourth', 'Body 4', 'model'),
  ('92222222-2222-4222-8222-222222222205', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '91111111-1111-4111-8111-111111111105', 1, true, 'old@example.org', 'App Old', 'Body 5', 'model'),
  ('92222222-2222-4222-8222-222222222206', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '91111111-1111-4111-8111-111111111106', 1, true, 'fifth@example.org', 'App Fifth', 'Body 6', 'model');

set local role service_role;

do $$
declare
  v_queued integer;
  v_first_opp uuid;
  r1 jsonb; r2 jsonb; r3 jsonb; r4 jsonb; r5 jsonb; r_dup jsonb; r_no_cl jsonb;
  v_dec jsonb; v_rep1 jsonb; v_rep2 jsonb;
begin
  -- 1. Deadline-prioritized auto-tailor: limit 1 picks the soonest non-expired deadline (Soon Lab).
  v_queued := public.automation_prepare_cv_jobs(1);
  if v_queued <> 1 then raise exception 'expected 1 queued job, got %', v_queued; end if;
  select opportunity_id into v_first_opp from public.cv_tailor_jobs where status = 'queued' limit 1;
  if v_first_opp <> '91111111-1111-4111-8111-111111111102' then
    raise exception 'deadline ordering failed: picked % instead of soonest deadline', v_first_opp;
  end if;

  -- Queuing remaining jobs skips the expired posting (only 5 total open).
  v_queued := public.automation_prepare_cv_jobs(20);
  if v_queued <> 5 then raise exception 'expected 5 queued open jobs (expired skipped), got %', v_queued; end if;
  if exists (select 1 from public.cv_tailor_jobs where opportunity_id = '91111111-1111-4111-8111-111111111105') then
    raise exception 'expired opportunity was queued for tailoring';
  end if;

  -- 2. Mark job 1 done WITHOUT cover letter: cover_letter_mode='always' must refuse to enqueue.
  update public.cv_tailor_jobs
     set status = 'done', finished_at = now(),
         pdf_path = '3a419f7d-36e0-43d5-aa39-156b3177b84a/cv1.pdf', attachment_name = 'CV.pdf',
         email_subject = 'Subj 1', email_body = 'Model Body 1', email_writer = 'model'
   where opportunity_id = '91111111-1111-4111-8111-111111111101';

  r_no_cl := public.automation_enqueue_application_email('3a419f7d-36e0-43d5-aa39-156b3177b84a', '91111111-1111-4111-8111-111111111101', null, 'auto_send');
  if (r_no_cl->>'queued')::boolean or r_no_cl->>'reason' <> 'cover_letter_not_ready' then
    raise exception 'expected cover_letter_not_ready, got %', r_no_cl;
  end if;

  -- Mark all 5 open jobs done WITH both CV and Cover Letter PDFs.
  update public.cv_tailor_jobs
     set status = 'done', finished_at = now(),
         pdf_path = '3a419f7d-36e0-43d5-aa39-156b3177b84a/' || id::text || '-cv.pdf',
         attachment_name = 'CV.pdf',
         cover_letter_path = '3a419f7d-36e0-43d5-aa39-156b3177b84a/' || id::text || '-cl.pdf',
         cover_letter_name = 'Cover_Letter.pdf',
         email_subject = 'Model Subj', email_body = 'Model Body', email_writer = 'model'
   where opportunity_id in (
     '91111111-1111-4111-8111-111111111101',
     '91111111-1111-4111-8111-111111111102',
     '91111111-1111-4111-8111-111111111103',
     '91111111-1111-4111-8111-111111111104',
     '91111111-1111-4111-8111-111111111106'
   );

  -- 3. 50/50 balanced sender allocation across 4 emails (daily_limit = 2 per sender):
  -- Expected slots: 1, 2, 1, 2. 5th email rolls forward > 24h on slot 1.
  r1 := public.automation_enqueue_application_email('3a419f7d-36e0-43d5-aa39-156b3177b84a', '91111111-1111-4111-8111-111111111101', null, 'auto_send', 25);
  r2 := public.automation_enqueue_application_email('3a419f7d-36e0-43d5-aa39-156b3177b84a', '91111111-1111-4111-8111-111111111102', null, 'auto_send', 25);
  r3 := public.automation_enqueue_application_email('3a419f7d-36e0-43d5-aa39-156b3177b84a', '91111111-1111-4111-8111-111111111103', null, 'auto_send', 25);
  r4 := public.automation_enqueue_application_email('3a419f7d-36e0-43d5-aa39-156b3177b84a', '91111111-1111-4111-8111-111111111104', null, 'auto_send', 25);
  if (r1->>'sender_slot')::int <> 1 or (r2->>'sender_slot')::int <> 2
     or (r3->>'sender_slot')::int <> 1 or (r4->>'sender_slot')::int <> 2 then
    raise exception '50/50 split failed: slots %, %, %, %', r1->>'sender_slot', r2->>'sender_slot', r3->>'sender_slot', r4->>'sender_slot';
  end if;
  if (r3->>'send_at')::timestamptz < (r1->>'send_at')::timestamptz + interval '24 minutes' then
    raise exception 'spacing on sender 1 failed: % vs %', r1->>'send_at', r3->>'send_at';
  end if;

  -- Duplicate enqueue refused.
  r_dup := public.automation_enqueue_application_email('3a419f7d-36e0-43d5-aa39-156b3177b84a', '91111111-1111-4111-8111-111111111101', null, 'auto_send', 25);
  if (r_dup->>'queued')::boolean or r_dup->>'reason' <> 'already_scheduled' then
    raise exception 'duplicate enqueue was not blocked: %', r_dup;
  end if;

  -- 4. Phone GitHub review approve flow + daily_limit=2 rollover on 5th email.
  insert into public.application_reviews(user_id, opportunity_id, status, channel, github_repo, github_issue_number, github_issue_url)
  values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', '91111111-1111-4111-8111-111111111106', 'pending_review', 'email',
          'Yassine-Benchekroun/ai-internship-inbox', 42, 'https://github.com/Yassine-Benchekroun/ai-internship-inbox/issues/42');

  v_dec := public.automation_decide_review('Yassine-Benchekroun/ai-internship-inbox', 42, 'approve');
  if not (v_dec->>'updated')::boolean or v_dec->>'decision' <> 'approved' then
    raise exception 'review approval failed: %', v_dec;
  end if;
  r5 := v_dec->'result';
  if (r5->>'sender_slot')::int <> 1 then
    raise exception 'expected 5th email on slot 1, got %', r5;
  end if;
  if (r5->>'send_at')::timestamptz < (r1->>'send_at')::timestamptz + interval '24 hours' then
    raise exception 'daily limit rollover failed: r1=% r5=%', r1->>'send_at', r5->>'send_at';
  end if;

  -- Re-approving same issue is idempotent.
  v_dec := public.automation_decide_review('Yassine-Benchekroun/ai-internship-inbox', 42, 'approve');
  if (v_dec->>'updated')::boolean or v_dec->>'reason' <> 'already_decided' then
    raise exception 'second decision was not blocked: %', v_dec;
  end if;

  -- 5. Mailbox reply dedup + status update.
  update public.opportunity_records set application_status = 'sent' where id = '91111111-1111-4111-8111-111111111101';
  v_rep1 := public.automation_record_reply(
    '3a419f7d-36e0-43d5-aa39-156b3177b84a', 1::smallint, 'uid-999',
    'recruiter@later.org', 'Re: App Later', now(),
    (r1->>'scheduled_email_id')::uuid, '91111111-1111-4111-8111-111111111101',
    '<msg-999@later.org>', 'Let us schedule an interview!', false, 101
  );
  if not (v_rep1->>'recorded')::boolean then raise exception 'reply not recorded: %', v_rep1; end if;
  if (select application_status from public.opportunity_records where id = '91111111-1111-4111-8111-111111111101') <> 'replied' then
    raise exception 'opportunity status was not updated to replied';
  end if;

  v_rep2 := public.automation_record_reply(
    '3a419f7d-36e0-43d5-aa39-156b3177b84a', 1::smallint, 'uid-999',
    'recruiter@later.org', 'Re: App Later', now(),
    (r1->>'scheduled_email_id')::uuid, '91111111-1111-4111-8111-111111111101',
    '<msg-999@later.org>', 'Let us schedule an interview!', false, 101
  );
  if (v_rep2->>'recorded')::boolean or v_rep2->>'reason' <> 'duplicate_reply' then
    raise exception 'duplicate reply was not deduped: %', v_rep2;
  end if;
end $$;

-- 6. RLS & privilege isolation checks.
reset role;
do $$
begin
  if has_function_privilege('authenticated', 'public.automation_enqueue_application_email(uuid, uuid, uuid, text, integer)', 'execute')
     or has_function_privilege('authenticated', 'public.automation_decide_review(text, integer, text)', 'execute')
     or has_function_privilege('authenticated', 'public.automation_record_reply(uuid, smallint, text, text, text, timestamptz, uuid, uuid, text, text, boolean, integer)', 'execute')
     or has_table_privilege('anon', 'public.application_reviews', 'select')
     or has_table_privilege('anon', 'public.mailbox_reply_events', 'select')
     or has_table_privilege('authenticated', 'public.application_reviews', 'insert')
     or has_table_privilege('authenticated', 'public.mailbox_reply_events', 'insert') then
    raise exception 'Phase 1 table or RPC privilege boundary violated';
  end if;
end $$;

-- Owner can read own reviews and reply events; uninvited user sees zero rows.
set local role authenticated;
set local request.jwt.claim.sub = '3a419f7d-36e0-43d5-aa39-156b3177b84a';
do $$
begin
  if (select count(*) from public.application_reviews) < 5 then raise exception 'owner cannot read application_reviews'; end if;
  if (select count(*) from public.mailbox_reply_events) <> 1 then raise exception 'owner cannot read mailbox_reply_events'; end if;
end $$;

set local request.jwt.claim.sub = '00000000-0000-4000-8000-000000000099';
do $$
begin
  if exists (select 1 from public.application_reviews) or exists (select 1 from public.mailbox_reply_events) then
    raise exception 'uninvited user read private review/reply tables';
  end if;
end $$;

rollback;
