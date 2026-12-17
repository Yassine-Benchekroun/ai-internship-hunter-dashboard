begin;

-- Fixtures (as the migration owner): two opportunities with current drafts.
insert into public.opportunity_records(id, user_id, dedupe_key, organization, position, description)
values ('51111111-1111-4111-8111-111111111111', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 'cv-size-a', 'Lab A', 'Data intern', 'Python and SQL'),
       ('52222222-2222-4222-8222-222222222222', '3a419f7d-36e0-43d5-aa39-156b3177b84a', 'cv-size-b', 'Lab B', 'ML intern', 'PyTorch');
insert into public.email_drafts(id, user_id, opportunity_id, recipient, subject, body, version, is_current)
values ('53333333-3333-4333-8333-333333333333', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '52222222-2222-4222-8222-222222222222', 'b@example.org', 'Application', 'Hello', 1, true);

-- Owner path: the profile saves the 14B, a CV can ask for either size, nothing else.
set local role authenticated;
set local request.jwt.claim.sub = '3a419f7d-36e0-43d5-aa39-156b3177b84a';

insert into public.cv_studio_profiles(user_id, master_tex, form, auto_tailor, model_size)
values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', '\section{Experience}', '{"version":1,"preamble":"","postamble":"","sections":[]}', true, '14b');
insert into public.cv_tailor_jobs(id, user_id, opportunity_id, status, model_size)
values ('54444444-4444-4444-8444-444444444444', '3a419f7d-36e0-43d5-aa39-156b3177b84a', '51111111-1111-4111-8111-111111111111', 'queued', '4b');

do $$
begin
  if (select model_size from public.cv_tailor_jobs where id = '54444444-4444-4444-8444-444444444444') <> '4b' then
    raise exception 'model size not kept';
  end if;
  begin
    insert into public.cv_tailor_jobs(user_id, opportunity_id, status, model_size)
    values ('3a419f7d-36e0-43d5-aa39-156b3177b84a', '51111111-1111-4111-8111-111111111111', 'queued', 'xl');
    raise exception 'unknown model size accepted';
  exception when check_violation then null;
  end;
end $$;

-- Worker path.
reset role;
set local role service_role;

do $$
declare
  v_claim jsonb;
begin
  -- Auto-tailoring queues the draft's CV with the size saved in the profile.
  perform public.automation_prepare_cv_jobs(10);
  if (select model_size from public.cv_tailor_jobs where opportunity_id = '52222222-2222-4222-8222-222222222222') <> '14b' then
    raise exception 'auto CV did not use the saved model size';
  end if;

  -- Only 4B CVs when the run has no time left for a 14B one.
  v_claim := public.automation_claim_cv_jobs(5, array['4b']);
  if jsonb_array_length(v_claim) <> 1 or v_claim->0->>'model_size' <> '4b'
     or v_claim->0->>'id' <> '54444444-4444-4444-8444-444444444444' then
    raise exception 'size filter wrong: %', v_claim;
  end if;
  v_claim := public.automation_claim_cv_jobs(5);
  if jsonb_array_length(v_claim) <> 1 or v_claim->0->>'model_size' <> '14b' then
    raise exception '14B CV not claimed with its size: %', v_claim;
  end if;
end $$;

-- Other roles cannot call the new claim signature.
reset role;
set local role authenticated;
do $$
begin
  perform public.automation_claim_cv_jobs(5, null);
  raise exception 'authenticated called the worker';
exception when insufficient_privilege then null;
end $$;

rollback;
