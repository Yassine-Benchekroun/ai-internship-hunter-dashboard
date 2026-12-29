begin;

-- Phase 1: Autonomous application pipeline foundation.
-- Adds:
-- 1. cv_studio_profiles.auto_send_enabled (OFF by default: waits for approval).
-- 2. public.application_reviews (tracks private GitHub phone review & approval).
-- 3. public.mailbox_reply_events (deduplicates IMAP replies across senders).
-- 4. Deadline-prioritized CV tailoring in automation_prepare_cv_jobs.
-- 5. automation_enqueue_application_email (50/50 sender balancer + spacing).
-- 6. automation_decide_review & automation_record_reply worker RPCs.

alter table public.cv_studio_profiles
  add column if not exists auto_send_enabled boolean not null default false;

create table if not exists public.application_reviews (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  opportunity_id uuid not null references public.opportunity_records(id) on delete cascade,
  cv_job_id uuid references public.cv_tailor_jobs(id) on delete set null,
  scheduled_email_id uuid references public.scheduled_emails(id) on delete set null,
  status text not null default 'pending_review'
    check (status in ('pending_review', 'approved', 'rejected', 'auto_queued')),
  channel text not null default 'email' check (channel in ('email', 'form')),
  github_repo text check (
    github_repo is null
    or (char_length(github_repo) between 3 and 200 and github_repo ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$')
  ),
  github_issue_number integer check (github_issue_number is null or github_issue_number > 0),
  github_issue_url text check (
    github_issue_url is null
    or (char_length(github_issue_url) <= 400 and github_issue_url ~ '^https://github\.com/')
  ),
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, opportunity_id)
);

create index if not exists application_reviews_user_status_idx
  on public.application_reviews (user_id, status, updated_at desc);
create unique index if not exists application_reviews_github_issue_uidx
  on public.application_reviews (github_repo, github_issue_number)
  where github_repo is not null and github_issue_number is not null;
create index if not exists application_reviews_cv_job_idx
  on public.application_reviews (cv_job_id)
  where cv_job_id is not null;
create index if not exists application_reviews_scheduled_email_idx
  on public.application_reviews (scheduled_email_id)
  where scheduled_email_id is not null;

drop trigger if exists application_reviews_updated_at_trigger on public.application_reviews;
create trigger application_reviews_updated_at_trigger
before update on public.application_reviews
for each row execute function public.set_updated_at();

create table if not exists public.mailbox_reply_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  sender_slot smallint not null check (sender_slot between 1 and 3),
  scheduled_email_id uuid references public.scheduled_emails(id) on delete set null,
  opportunity_id uuid references public.opportunity_records(id) on delete set null,
  message_uid text not null check (char_length(message_uid) between 1 and 200),
  message_id_header text check (message_id_header is null or char_length(message_id_header) <= 300),
  from_address text not null check (char_length(from_address) between 3 and 254),
  subject text not null default '' check (char_length(subject) <= 300),
  received_at timestamptz not null,
  snippet text check (snippet is null or char_length(snippet) <= 2000),
  is_auto_reply boolean not null default false,
  github_issue_number integer check (github_issue_number is null or github_issue_number > 0),
  notified_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, sender_slot, message_uid)
);

create index if not exists mailbox_reply_events_user_received_idx
  on public.mailbox_reply_events (user_id, received_at desc);
create index if not exists mailbox_reply_events_opportunity_idx
  on public.mailbox_reply_events (opportunity_id)
  where opportunity_id is not null;
create index if not exists mailbox_reply_events_scheduled_email_idx
  on public.mailbox_reply_events (scheduled_email_id)
  where scheduled_email_id is not null;

alter table public.application_reviews enable row level security;
alter table public.mailbox_reply_events enable row level security;

revoke all on table public.application_reviews, public.mailbox_reply_events from public, anon;
revoke insert, update, delete, truncate, references, trigger on table public.application_reviews, public.mailbox_reply_events from authenticated;
grant select on table public.application_reviews, public.mailbox_reply_events to authenticated;
grant select, insert, update, delete on table public.application_reviews to service_role;
grant select, insert, update on table public.mailbox_reply_events to service_role;

drop policy if exists "Owner reads application reviews" on public.application_reviews;
create policy "Owner reads application reviews" on public.application_reviews
  for select to authenticated
  using ((select public.is_dashboard_owner()) and user_id = (select auth.uid()));

drop policy if exists "Owner reads mailbox reply events" on public.mailbox_reply_events;
create policy "Owner reads mailbox reply events" on public.mailbox_reply_events
  for select to authenticated
  using ((select public.is_dashboard_owner()) and user_id = (select auth.uid()));

-- Prioritize approaching deadlines first when auto-tailoring open opportunities.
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

  insert into public.cv_tailor_jobs(user_id, opportunity_id, email_draft_id, mode, model_size)
  select d.user_id, d.opportunity_id, d.id, 'tailor', p.model_size
    from public.email_drafts d
    join public.cv_studio_profiles p on p.user_id = d.user_id and p.auto_tailor
    join public.opportunity_records o on o.id = d.opportunity_id and o.user_id = d.user_id
   where d.is_current and d.opportunity_id is not null
     and o.active and o.application_status = 'not_sent'
     and (o.deadline is null or o.deadline >= (now() at time zone 'UTC')::date)
     and not exists (select 1 from public.cv_tailor_jobs j
                      where j.user_id = d.user_id and j.opportunity_id = d.opportunity_id and j.mode = 'tailor')
   order by o.deadline asc nulls last, o.match_score desc nulls last, d.updated_at desc
   limit least(greatest(coalesce(p_auto_limit, 10), 0), 50);

  update public.scheduled_emails e
     set status = 'failed', last_error = 'tailored_cv_failed'
   where e.status = 'scheduled' and e.wait_for_cv and e.attachment_path is null and e.send_at <= now()
     and (e.cv_job_id is null or exists (
       select 1 from public.cv_tailor_jobs j where j.id = e.cv_job_id and j.status in ('failed', 'cancelled')));

  select count(*) into v_count from public.cv_tailor_jobs where status = 'queued';
  return v_count;
end;
$$;
revoke all on function public.automation_prepare_cv_jobs(integer) from public, anon, authenticated;
grant execute on function public.automation_prepare_cv_jobs(integer) to service_role;

-- Enqueue one verified email application with balanced 50/50 sender allocation
-- across all enabled sender accounts and anti-spam send-time spacing.
create or replace function public.automation_enqueue_application_email(
  p_user_id uuid,
  p_opportunity_id uuid,
  p_cv_job_id uuid default null,
  p_source text default 'auto_send',
  p_spacing_minutes integer default 25
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_opp public.opportunity_records%rowtype;
  v_profile public.cv_studio_profiles%rowtype;
  v_draft public.email_drafts%rowtype;
  v_job public.cv_tailor_jobs%rowtype;
  v_sender record;
  v_recipient text;
  v_subject text;
  v_body text;
  v_last_slot smallint;
  v_last_send_at timestamptz;
  v_send_at timestamptz;
  v_window_count integer;
  v_window_oldest timestamptz;
  v_spacing integer := least(greatest(coalesce(p_spacing_minutes, 25), 1), 120);
  v_email_id uuid;
  v_review_status text;
begin
  if p_source not in ('auto_send', 'github_approve', 'dashboard_approve') then
    raise exception 'invalid_enqueue_source';
  end if;

  -- Serialize slot selection and send_at spacing per user inside this transaction.
  perform pg_advisory_xact_lock(hashtext('enqueue_email:' || p_user_id::text));

  select * into v_opp
    from public.opportunity_records
   where id = p_opportunity_id and user_id = p_user_id
   for update;
  if not found then
    return jsonb_build_object('queued', false, 'reason', 'opportunity_not_found');
  end if;
  if not v_opp.active or v_opp.application_status <> 'not_sent' then
    return jsonb_build_object('queued', false, 'reason', 'opportunity_not_open');
  end if;

  if exists (
    select 1 from public.scheduled_emails
     where user_id = p_user_id and opportunity_id = p_opportunity_id
       and status in ('scheduled', 'sending', 'sent')
  ) then
    return jsonb_build_object('queued', false, 'reason', 'already_scheduled');
  end if;

  select * into v_profile from public.cv_studio_profiles where user_id = p_user_id;

  select * into v_draft
    from public.email_drafts
   where user_id = p_user_id and opportunity_id = p_opportunity_id and is_current
   order by version desc
   limit 1;

  v_recipient := coalesce(
    nullif(btrim(v_draft.recipient), ''),
    case when v_opp.contact ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then btrim(v_opp.contact) else null end
  );
  if v_recipient is null or v_recipient !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    return jsonb_build_object('queued', false, 'reason', 'no_verified_recipient');
  end if;

  if p_cv_job_id is not null then
    select * into v_job
      from public.cv_tailor_jobs
     where id = p_cv_job_id and user_id = p_user_id and opportunity_id = p_opportunity_id
       and mode = 'tailor' and status = 'done';
  else
    select * into v_job
      from public.cv_tailor_jobs
     where user_id = p_user_id and opportunity_id = p_opportunity_id
       and mode = 'tailor' and status = 'done'
     order by finished_at desc nulls last, created_at desc
     limit 1;
  end if;

  if not found or nullif(btrim(coalesce(v_job.pdf_path, '')), '') is null then
    return jsonb_build_object('queued', false, 'reason', 'cv_not_ready');
  end if;

  if coalesce(v_profile.cover_letter_mode, 'when_asked') = 'always'
     and nullif(btrim(coalesce(v_job.cover_letter_path, '')), '') is null then
    return jsonb_build_object('queued', false, 'reason', 'cover_letter_not_ready');
  end if;

  v_subject := left(btrim(coalesce(nullif(btrim(v_job.email_subject), ''), nullif(btrim(v_draft.subject), ''), '')), 300);
  v_body := left(coalesce(nullif(btrim(v_job.email_body), ''), nullif(btrim(v_draft.body), ''), ''), 20000);
  if v_subject = '' or btrim(v_body) = '' then
    return jsonb_build_object('queued', false, 'reason', 'email_content_missing');
  end if;

  -- Balanced 50/50 sender allocation: pick enabled sender with lowest active/24h load,
  -- alternating away from the most recently scheduled slot on ties.
  select sender_slot into v_last_slot
    from public.scheduled_emails
   where user_id = p_user_id and status <> 'cancelled'
   order by created_at desc, id desc
   limit 1;

  select a.slot, a.email_address, a.daily_limit,
         (select count(*)
            from public.scheduled_emails e
           where e.user_id = p_user_id and e.sender_slot = a.slot
             and (e.status in ('scheduled', 'sending')
                  or (e.status = 'sent' and e.sent_at > now() - interval '24 hours'))) as load_count
    into v_sender
    from public.email_sender_accounts a
   where a.user_id = p_user_id and a.enabled
   order by load_count asc,
            case when v_last_slot is not null and a.slot = v_last_slot then 1 else 0 end asc,
            a.slot asc
   limit 1;

  if not found then
    return jsonb_build_object('queued', false, 'reason', 'sender_not_configured');
  end if;

  -- Space sends out per sender and roll over past the 24h daily limit if full.
  select max(send_at) into v_last_send_at
    from public.scheduled_emails
   where user_id = p_user_id and sender_slot = v_sender.slot
     and status in ('scheduled', 'sending', 'sent')
     and send_at > now() - interval '24 hours';

  v_send_at := greatest(
    now() + interval '2 minutes',
    coalesce(v_last_send_at + make_interval(mins => v_spacing), now() + interval '2 minutes')
  );

  loop
    select count(*), min(coalesce(sent_at, send_at))
      into v_window_count, v_window_oldest
      from public.scheduled_emails
     where user_id = p_user_id and sender_slot = v_sender.slot
       and status in ('scheduled', 'sending', 'sent')
       and coalesce(sent_at, send_at) > v_send_at - interval '24 hours'
       and coalesce(sent_at, send_at) <= v_send_at;
    exit when v_window_count < v_sender.daily_limit or v_window_oldest is null;
    v_send_at := greatest(v_send_at + make_interval(mins => v_spacing), v_window_oldest + interval '24 hours 5 minutes');
  end loop;

  insert into public.scheduled_emails(
    user_id, sender_slot, opportunity_id, email_draft_id,
    recipient, subject, body,
    attachment_path, attachment_name,
    cover_letter_path, cover_letter_name,
    send_at, status, cv_job_id, wait_for_cv
  )
  values (
    p_user_id, v_sender.slot, p_opportunity_id, v_draft.id,
    v_recipient, v_subject, v_body,
    v_job.pdf_path, coalesce(nullif(v_job.attachment_name, ''), 'CV.pdf'),
    v_job.cover_letter_path, v_job.cover_letter_name,
    v_send_at, 'scheduled', v_job.id, false
  )
  returning id into v_email_id;

  v_review_status := case when p_source = 'auto_send' then 'auto_queued' else 'approved' end;
  insert into public.application_reviews(user_id, opportunity_id, cv_job_id, scheduled_email_id, status, channel, decided_at)
  values (p_user_id, p_opportunity_id, v_job.id, v_email_id, v_review_status, 'email', now())
  on conflict (user_id, opportunity_id) do update
    set cv_job_id = excluded.cv_job_id,
        scheduled_email_id = excluded.scheduled_email_id,
        status = excluded.status,
        decided_at = now();

  return jsonb_build_object(
    'queued', true,
    'scheduled_email_id', v_email_id,
    'sender_slot', v_sender.slot,
    'sender_address', v_sender.email_address,
    'send_at', v_send_at,
    'opportunity_id', p_opportunity_id
  );
end;
$$;
revoke all on function public.automation_enqueue_application_email(uuid, uuid, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.automation_enqueue_application_email(uuid, uuid, uuid, text, integer) to service_role;

-- Handle an approve or reject decision coming from a private GitHub review Issue.
create or replace function public.automation_decide_review(
  p_repo text,
  p_issue_number integer,
  p_decision text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_review public.application_reviews%rowtype;
  v_enqueued jsonb;
begin
  if p_decision not in ('approve', 'reject') then
    raise exception 'invalid_review_decision';
  end if;

  select * into v_review
    from public.application_reviews
   where github_repo = p_repo and github_issue_number = p_issue_number
   for update;

  if not found then
    return jsonb_build_object('updated', false, 'reason', 'review_not_found');
  end if;

  if v_review.status in ('approved', 'rejected', 'auto_queued') then
    return jsonb_build_object('updated', false, 'reason', 'already_decided', 'status', v_review.status);
  end if;

  if p_decision = 'reject' then
    update public.application_reviews
       set status = 'rejected', decided_at = now()
     where id = v_review.id;
    return jsonb_build_object('updated', true, 'decision', 'rejected', 'opportunity_id', v_review.opportunity_id);
  end if;

  v_enqueued := public.automation_enqueue_application_email(
    v_review.user_id, v_review.opportunity_id, v_review.cv_job_id, 'github_approve'
  );
  return jsonb_build_object(
    'updated', coalesce((v_enqueued->>'queued')::boolean, false),
    'decision', 'approved',
    'opportunity_id', v_review.opportunity_id,
    'result', v_enqueued
  );
end;
$$;
revoke all on function public.automation_decide_review(text, integer, text) from public, anon, authenticated;
grant execute on function public.automation_decide_review(text, integer, text) to service_role;

-- Record an incoming mailbox reply idempotently and mark the application replied.
create or replace function public.automation_record_reply(
  p_user_id uuid,
  p_sender_slot smallint,
  p_message_uid text,
  p_from_address text,
  p_subject text,
  p_received_at timestamptz,
  p_scheduled_email_id uuid default null,
  p_opportunity_id uuid default null,
  p_message_id_header text default null,
  p_snippet text default null,
  p_is_auto_reply boolean default false,
  p_github_issue_number integer default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_id uuid;
begin
  insert into public.mailbox_reply_events(
    user_id, sender_slot, scheduled_email_id, opportunity_id,
    message_uid, message_id_header, from_address, subject,
    received_at, snippet, is_auto_reply, github_issue_number,
    notified_at
  )
  values (
    p_user_id, p_sender_slot, p_scheduled_email_id, p_opportunity_id,
    left(p_message_uid, 200), left(p_message_id_header, 300),
    left(p_from_address, 254), left(coalesce(p_subject, ''), 300),
    p_received_at, left(p_snippet, 2000), coalesce(p_is_auto_reply, false),
    p_github_issue_number,
    case when p_github_issue_number is not null then now() else null end
  )
  on conflict (user_id, sender_slot, message_uid) do nothing
  returning id into v_id;

  if v_id is null then
    return jsonb_build_object('recorded', false, 'reason', 'duplicate_reply');
  end if;

  if not coalesce(p_is_auto_reply, false) and p_opportunity_id is not null then
    update public.opportunity_records
       set application_status = 'replied'
     where id = p_opportunity_id and user_id = p_user_id
       and application_status in ('sent', 'already_sent', 'waiting');
    update public.application_records
       set application_status = 'replied'
     where opportunity_id = p_opportunity_id and user_id = p_user_id
       and application_status in ('sent', 'already_sent', 'waiting');
  end if;

  return jsonb_build_object('recorded', true, 'id', v_id);
end;
$$;
revoke all on function public.automation_record_reply(uuid, smallint, text, text, text, timestamptz, uuid, uuid, text, text, boolean, integer) from public, anon, authenticated;
grant execute on function public.automation_record_reply(uuid, smallint, text, text, text, timestamptz, uuid, uuid, text, text, boolean, integer) to service_role;

commit;
