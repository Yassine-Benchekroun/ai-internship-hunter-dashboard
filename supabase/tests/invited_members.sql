begin;

insert into auth.users(id, email) values
  ('00000000-0000-4000-8000-000000000002', 'guest@example.org'),
  ('00000000-0000-4000-8000-000000000003', 'friend@example.org');

-- The existing owner is the first admin; an uninvited account is not a member.
set local role authenticated;
set local request.jwt.claim.sub = '3a419f7d-36e0-43d5-aa39-156b3177b84a';
do $$
begin
  if not public.is_dashboard_owner() or (public.current_member_access()->>'role') <> 'admin' then
    raise exception 'owner was not seeded as admin';
  end if;
end $$;

set local request.jwt.claim.sub = '00000000-0000-4000-8000-000000000002';
do $$
begin
  if public.is_dashboard_owner() or (public.current_member_access()->>'member')::boolean then
    raise exception 'uninvited account has access';
  end if;
  begin
    perform public.admin_list_members();
    raise exception 'non-admin listed members';
  exception when others then
    if sqlerrm = 'non-admin listed members' then raise; end if;
  end;
  begin
    insert into public.user_settings(user_id) values ('00000000-0000-4000-8000-000000000002');
    raise exception 'uninvited account wrote owner-scoped data';
  exception when others then
    if sqlerrm = 'uninvited account wrote owner-scoped data' then raise; end if;
  end;
end $$;

-- Service role registers an invited member; only an admin can be the inviter.
reset role;
set local role service_role;
do $$
declare v jsonb;
begin
  if has_function_privilege('authenticated', 'public.automation_reserve_model_credits(uuid,integer)', 'execute')
     or has_function_privilege('authenticated', 'public.automation_register_member(uuid,uuid,text,text,boolean,integer)', 'execute') then
    raise exception 'browser can call privileged member RPCs';
  end if;
  begin
    perform public.automation_register_member('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000002', 'guest@example.org', 'admin', true, 10);
    raise exception 'non-admin invited';
  exception when others then
    if sqlerrm = 'non-admin invited' then raise; end if;
  end;
  v := public.automation_register_member('3a419f7d-36e0-43d5-aa39-156b3177b84a', '00000000-0000-4000-8000-000000000003', 'Friend@Example.org', 'member', true, 10);
  if (v->>'member')::boolean is distinct from true then raise exception 'member not registered'; end if;

  -- Credits: 10 per month.
  if (public.automation_reserve_model_credits('00000000-0000-4000-8000-000000000003', 6)->>'allowed')::boolean is distinct from true then
    raise exception 'first reservation refused';
  end if;
  v := public.automation_reserve_model_credits('00000000-0000-4000-8000-000000000003', 5);
  if (v->>'allowed')::boolean or v->>'reason' <> 'monthly_credits_exhausted' then raise exception 'limit not enforced: %', v; end if;
  v := public.automation_reserve_model_credits('00000000-0000-4000-8000-000000000002', 1);
  if v->>'reason' <> 'not_invited' then raise exception 'uninvited account reserved credits'; end if;
end $$;

-- Admin blocks model access, then removes the member.
reset role;
set local role authenticated;
set local request.jwt.claim.sub = '3a419f7d-36e0-43d5-aa39-156b3177b84a';
do $$
begin
  if jsonb_array_length(public.admin_list_members()) <> 2 then raise exception 'member list wrong'; end if;
  perform public.admin_update_member('00000000-0000-4000-8000-000000000003', 'member', false, 10, false);
  begin
    perform public.admin_update_member('3a419f7d-36e0-43d5-aa39-156b3177b84a', 'member', true, 10, false);
    raise exception 'admin demoted self';
  exception when others then
    if sqlerrm = 'admin demoted self' then raise; end if;
  end;
end $$;
reset role;
set local role service_role;
do $$
begin
  if public.automation_reserve_model_credits('00000000-0000-4000-8000-000000000003', 1)->>'reason' <> 'model_access_disabled' then
    raise exception 'blocked model access still reserved credits';
  end if;
end $$;
reset role;
set local role authenticated;
set local request.jwt.claim.sub = '3a419f7d-36e0-43d5-aa39-156b3177b84a';
select public.admin_update_member('00000000-0000-4000-8000-000000000003', 'member', true, 10, true);
set local request.jwt.claim.sub = '00000000-0000-4000-8000-000000000003';
do $$
begin
  if public.is_dashboard_owner() then raise exception 'removed member still has access'; end if;
end $$;

rollback;
