-- Allow one persona to occupy several party slots (e.g. two players fielding the
-- same identity). Slots are positional: p_party_keys and p_party_personas are
-- matched by order, so duplicate keys and duplicate per-slot snapshots are valid.
-- Capacity, allowlist, field and label validation are unchanged.

create or replace function public.apply_party_edit_v2(
  p_session_id uuid,
  p_expected_revision bigint,
  p_operation_id uuid,
  p_party_keys text[],
  p_party_personas jsonb,
  p_operation text default 'party_update'
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_user_id uuid := auth.uid();
  v_revision bigint;
  v_archived timestamptz;
  v_role text;
  v_new_revision bigint;
  v_persona jsonb;
  v_slot jsonb;
  v_color jsonb;
  v_keyword jsonb;
  v_derived_name jsonb;
  v_derived_names text[];
  v_slot_index integer;
  v_local_keys text[] := '{}'::text[];
  v_keyword_values text[];
  v_slot_colors text[];
  v_key text;
  v_numeric numeric;
  v_clean_personas jsonb := '[]'::jsonb;
  v_clean_slots jsonb;
begin
  if v_user_id is null then raise exception 'AUTH_REQUIRED' using errcode = '42501'; end if;
  if p_operation_id is null then raise exception 'OPERATION_ID_REQUIRED' using errcode = '22023'; end if;

  -- Match the per-user serialization used by the current party-edit RPC.
  perform pg_advisory_xact_lock(hashtextextended(v_user_id::text, 0));
  select s.revision,s.archived_at into v_revision,v_archived
    from public.party_sessions s where s.id=p_session_id for update;
  if not found then raise exception 'SESSION_NOT_FOUND' using errcode = 'P0002'; end if;
  if v_archived is not null then raise exception 'SESSION_CLOSED' using errcode = '55000'; end if;
  select m.role into v_role from public.session_members m
    where m.session_id=p_session_id and m.user_id=v_user_id;
  if not found or v_role not in ('owner','editor') then raise exception 'EDITOR_REQUIRED' using errcode = '42501'; end if;

  if exists (select 1 from public.session_events e where e.session_id=p_session_id and e.operation_id=p_operation_id) then
    return public._party_session_snapshot(p_session_id) || jsonb_build_object('status','duplicate','operation_id',p_operation_id);
  end if;
  if p_expected_revision is null or p_expected_revision <> v_revision then
    return public._party_session_snapshot(p_session_id) || jsonb_build_object('status','conflict');
  end if;
  if (select count(*) from public.session_events e
      where e.actor_user_id=v_user_id and e.created_at > now() - interval '1 minute') >= 60 then
    raise exception 'PARTY_EDIT_RATE_LIMIT' using errcode = '53300';
  end if;
  delete from public.session_events e
    where e.session_id=p_session_id and e.created_at < now() - interval '30 days';

  if p_party_keys is null or cardinality(p_party_keys) > 20 then
    raise exception 'PARTY_MUST_HAVE_ZERO_TO_TWENTY_PERSONAS' using errcode = '22023';
  end if;
  if exists (
    select 1 from unnest(p_party_keys) as selected(k)
    where selected.k is null or char_length(selected.k) > 180
  ) then
    raise exception 'INVALID_PERSONA_KEY_LENGTH' using errcode = '22023';
  end if;
  if p_party_personas is null or jsonb_typeof(p_party_personas) is distinct from 'array' then
    raise exception 'PARTY_PERSONAS_MUST_BE_ARRAY' using errcode = '22023';
  end if;
  if jsonb_array_length(p_party_personas) > 20 or octet_length(p_party_personas::text) > 60000 then
    raise exception 'PARTY_PERSONA_SNAPSHOT_LIMIT' using errcode = '22023';
  end if;

  for v_persona in select value from jsonb_array_elements(p_party_personas)
  loop
    if jsonb_typeof(v_persona) is distinct from 'object' then
      raise exception 'INVALID_PARTY_PERSONA_SNAPSHOT' using errcode = '22023';
    end if;

    v_key := coalesce(v_persona->>'key','');
    -- Official catalog rows use a compact assignment-only snapshot. These rows
    -- carry only a bounded PL label and an allowlisted official persona key.
    if v_persona->>'assignmentOnly' = 'true' then
      if jsonb_typeof(v_persona->'assignmentOnly') is distinct from 'boolean'
        or char_length(v_key) > 180
        or v_key !~ '^(n|t)[0-9]{1,4}$'
        or not (v_key = any(p_party_keys))
        or not exists (
          select 1 from public.party_persona_keys official where official.persona_key=v_key
        )
        or jsonb_typeof(v_persona->'playerName') is distinct from 'string'
        or char_length(v_persona->>'playerName') > 80
      then
        raise exception 'INVALID_PARTY_PLAYER_ASSIGNMENT' using errcode = '22023';
      end if;
      v_clean_personas := v_clean_personas || jsonb_build_array(jsonb_build_object(
        'key',v_key,
        'assignmentOnly',true,
        'playerName',v_persona->'playerName'
      ));
      continue;
    elsif v_persona ? 'assignmentOnly' then
      raise exception 'INVALID_PARTY_PLAYER_ASSIGNMENT' using errcode = '22023';
    end if;

    if char_length(v_key) > 180
      or v_key !~ '^(lbt-sync-|lbt-original-|manual-)[A-Za-z0-9_-]{1,180}$'
    then
      raise exception 'INVALID_LOCAL_PERSONA_KEY' using errcode = '22023';
    end if;
    v_local_keys := array_append(v_local_keys, v_key);
    if not (v_key = any(p_party_keys)) then
      raise exception 'UNSELECTED_LOCAL_PERSONA_SNAPSHOT' using errcode = '22023';
    end if;

    if jsonb_typeof(v_persona->'name') is distinct from 'string'
      or coalesce(v_persona->>'name','') = '' or char_length(v_persona->>'name') > 100
      or coalesce(v_persona->>'kind','') not in ('normal','tokui','custom')
      or coalesce(v_persona->>'variantType','') not in ('sync','custom','manual')
      or jsonb_typeof(v_persona->'no') is distinct from 'number'
      or jsonb_typeof(v_persona->'hp') is distinct from 'number'
      or jsonb_typeof(v_persona->'san') is distinct from 'number'
      or jsonb_typeof(v_persona->'speed') is distinct from 'string'
      or char_length(v_persona->>'speed') > 40
      or jsonb_typeof(v_persona->'speedAvg') is distinct from 'number'
      or jsonb_typeof(v_persona->'sourceLabel') is distinct from 'string'
      or char_length(v_persona->>'sourceLabel') > 100
      or jsonb_typeof(v_persona->'originType') is distinct from 'string'
      or char_length(v_persona->>'originType') > 40
      or jsonb_typeof(v_persona->'syncMax') is distinct from 'boolean'
      or (v_persona->>'syncRank' is not null and v_persona->>'syncRank' not in ('0','00','000'))
      or jsonb_typeof(v_persona->'passiveName') is distinct from 'string'
      or char_length(v_persona->>'passiveName') > 100
      or jsonb_typeof(v_persona->'passiveCond') is distinct from 'string'
      or char_length(v_persona->>'passiveCond') > 240
      or (v_persona ? 'playerName' and (
        jsonb_typeof(v_persona->'playerName') is distinct from 'string'
        or char_length(v_persona->>'playerName') > 80
      ))
      or (v_persona ? 'passiveEffect' and (
        jsonb_typeof(v_persona->'passiveEffect') is distinct from 'string'
        or char_length(v_persona->>'passiveEffect') > 2000
      ))
      or (v_persona ? 'resSlash' and (
        jsonb_typeof(v_persona->'resSlash') is distinct from 'string'
        or char_length(v_persona->>'resSlash') > 40
      ))
      or (v_persona ? 'resPierce' and (
        jsonb_typeof(v_persona->'resPierce') is distinct from 'string'
        or char_length(v_persona->>'resPierce') > 40
      ))
      or (v_persona ? 'resBlunt' and (
        jsonb_typeof(v_persona->'resBlunt') is distinct from 'string'
        or char_length(v_persona->>'resBlunt') > 40
      ))
      or jsonb_typeof(v_persona->'affiliation') is distinct from 'string'
      or char_length(v_persona->>'affiliation') > 100
      or jsonb_typeof(v_persona->'keywords') is distinct from 'array'
      or jsonb_typeof(v_persona->'slots') is distinct from 'array'
    then
      raise exception 'INVALID_PARTY_PERSONA_FIELDS' using errcode = '22023';
    end if;
    if (v_persona->>'variantType' in ('custom','manual') and v_persona->>'kind' <> 'custom')
      or (v_persona->>'variantType' = 'sync' and v_persona->>'kind' = 'custom')
    then
      raise exception 'INCONSISTENT_PARTY_PERSONA_KIND' using errcode = '22023';
    end if;

    v_numeric := (v_persona->>'no')::numeric;
    if v_numeric < 0 or v_numeric > 9999 then
      raise exception 'INVALID_PARTY_PERSONA_NUMBER' using errcode = '22023';
    end if;
    v_numeric := (v_persona->>'hp')::numeric;
    if v_numeric < 1 or v_numeric > 9999 then
      raise exception 'INVALID_PARTY_PERSONA_HP' using errcode = '22023';
    end if;
    v_numeric := (v_persona->>'san')::numeric;
    if v_numeric < 0 or v_numeric > 9999 then
      raise exception 'INVALID_PARTY_PERSONA_SAN' using errcode = '22023';
    end if;
    v_numeric := (v_persona->>'speedAvg')::numeric;
    if v_numeric < 0 or v_numeric > 999 then
      raise exception 'INVALID_PARTY_PERSONA_SPEED' using errcode = '22023';
    end if;

    v_keyword_values := '{}'::text[];
    if jsonb_array_length(v_persona->'keywords') > 60 then
      raise exception 'PARTY_PERSONA_KEYWORD_LIMIT' using errcode = '22023';
    end if;
    for v_keyword in select value from jsonb_array_elements(v_persona->'keywords')
    loop
      if jsonb_typeof(v_keyword) is distinct from 'string'
        or char_length(v_keyword #>> '{}') > 60
      then
        raise exception 'INVALID_PARTY_PERSONA_KEYWORDS' using errcode = '22023';
      end if;
      if (v_keyword #>> '{}') = any(v_keyword_values) then
        raise exception 'DUPLICATE_PARTY_PERSONA_KEYWORD' using errcode = '22023';
      end if;
      v_keyword_values := array_append(v_keyword_values, v_keyword #>> '{}');
    end loop;

    if jsonb_array_length(v_persona->'slots') <> 5 then
      raise exception 'PARTY_PERSONA_REQUIRES_FIVE_SLOTS' using errcode = '22023';
    end if;
    v_clean_slots := '[]'::jsonb;
    for v_slot, v_slot_index in
      select value, (ordinality - 1)::integer
      from jsonb_array_elements(v_persona->'slots') with ordinality
    loop
      if jsonb_typeof(v_slot) is distinct from 'object'
        or jsonb_typeof(v_slot->'rank') is distinct from 'string'
        or coalesce(v_slot->>'rank','') <> ('S' || v_slot_index::text)
        or jsonb_typeof(v_slot->'name') is distinct from 'string'
        or char_length(v_slot->>'name') > 120
        or jsonb_typeof(v_slot->'type') is distinct from 'string'
        or char_length(v_slot->>'type') > 80
        or jsonb_typeof(v_slot->'colors') is distinct from 'array'
        or (v_slot ? 'derivedNames' and jsonb_typeof(v_slot->'derivedNames') is distinct from 'array')
      then
        raise exception 'INVALID_PARTY_PERSONA_SLOT' using errcode = '22023';
      end if;
      if jsonb_array_length(v_slot->'colors') > 2 then
        raise exception 'PARTY_PERSONA_COLOR_LIMIT' using errcode = '22023';
      end if;
      v_slot_colors := '{}'::text[];
      for v_color in select value from jsonb_array_elements(v_slot->'colors')
      loop
        if jsonb_typeof(v_color) is distinct from 'string'
          or (v_color #>> '{}') not in ('憤怒','色欲','怠惰','暴食','憂鬱','傲慢','嫉妬')
        then
          raise exception 'INVALID_PARTY_PERSONA_COLOR' using errcode = '22023';
        end if;
        if (v_color #>> '{}') = any(v_slot_colors) then
          raise exception 'DUPLICATE_PARTY_PERSONA_COLOR' using errcode = '22023';
        end if;
        v_slot_colors := array_append(v_slot_colors, v_color #>> '{}');
      end loop;

      v_derived_names := '{}'::text[];
      if v_slot ? 'derivedNames' then
        if jsonb_array_length(v_slot->'derivedNames') > 20 then
          raise exception 'PARTY_PERSONA_DERIVED_NAME_LIMIT' using errcode = '22023';
        end if;
        for v_derived_name in select value from jsonb_array_elements(v_slot->'derivedNames')
        loop
          if jsonb_typeof(v_derived_name) is distinct from 'string'
            or coalesce(v_derived_name #>> '{}','') = ''
            or char_length(v_derived_name #>> '{}') > 120
          then
            raise exception 'INVALID_PARTY_PERSONA_DERIVED_NAME' using errcode = '22023';
          end if;
          if (v_derived_name #>> '{}') = any(v_derived_names) then
            raise exception 'DUPLICATE_PARTY_PERSONA_DERIVED_NAME' using errcode = '22023';
          end if;
          v_derived_names := array_append(v_derived_names, v_derived_name #>> '{}');
        end loop;
      end if;

      v_clean_slots := v_clean_slots || jsonb_build_array(jsonb_build_object(
        'rank',v_slot->'rank',
        'name',v_slot->'name',
        'type',v_slot->'type',
        'colors',v_slot->'colors',
        'derivedNames',to_jsonb(v_derived_names)
      ));
    end loop;

    -- Store only allowlisted fields. Never retain arbitrary fields supplied by a client.
    v_clean_personas := v_clean_personas || jsonb_build_array(jsonb_build_object(
      'key',v_key,
      'kind',v_persona->'kind',
      'variantType',v_persona->'variantType',
      'originType',v_persona->'originType',
      'sourceLabel',v_persona->'sourceLabel',
      'syncRank',v_persona->'syncRank',
      'syncMax',v_persona->'syncMax',
      'no',v_persona->'no',
      'name',v_persona->'name',
      'hp',v_persona->'hp',
      'san',v_persona->'san',
      'speed',v_persona->'speed',
      'speedAvg',v_persona->'speedAvg',
      'keywords',v_persona->'keywords',
      'affiliation',v_persona->'affiliation',
      'passiveName',v_persona->'passiveName',
      'passiveCond',v_persona->'passiveCond',
      'passiveEffect',coalesce(v_persona->'passiveEffect','""'::jsonb),
      'resSlash',coalesce(v_persona->'resSlash','"—"'::jsonb),
      'resPierce',coalesce(v_persona->'resPierce','"—"'::jsonb),
      'resBlunt',coalesce(v_persona->'resBlunt','"—"'::jsonb),
      'playerName',coalesce(v_persona->'playerName','""'::jsonb),
      'slots',v_clean_slots
    ));
  end loop;

  -- Official identities must match the allowlist. Any other selected key must be
  -- an allowed local key with at least one snapshot in this atomic edit.
  if exists (
    select 1 from unnest(p_party_keys) as selected(k)
    where exists (select 1 from public.party_persona_keys official where official.persona_key=selected.k)
      and selected.k = any(v_local_keys)
  ) then
    raise exception 'OFFICIAL_KEY_CANNOT_BE_LOCAL_SNAPSHOT' using errcode = '22023';
  end if;
  if exists (
    select 1 from unnest(p_party_keys) as selected(k)
    where not exists (select 1 from public.party_persona_keys official where official.persona_key=selected.k)
      and not (selected.k = any(v_local_keys))
  ) then
    raise exception 'UNKNOWN_PERSONA_KEY' using errcode = '22023';
  end if;

  v_new_revision := v_revision + 1;
  update public.party_sessions
    set party_keys=p_party_keys,
        party_personas=v_clean_personas,
        revision=v_new_revision,
        updated_at=now()
    where id=p_session_id;
  insert into public.session_events(session_id,revision,actor_user_id,operation_id,operation,payload)
    values (p_session_id,v_new_revision,v_user_id,p_operation_id,left(coalesce(p_operation,'party_update'),40),
      jsonb_build_object('party_keys',p_party_keys));
  return public._party_session_snapshot(p_session_id) || jsonb_build_object('status','saved','operation_id',p_operation_id);
end;
$$;

revoke all on function public.apply_party_edit_v2(uuid,bigint,uuid,text[],jsonb,text) from public, anon, authenticated;
grant execute on function public.apply_party_edit_v2(uuid,bigint,uuid,text[],jsonb,text) to authenticated;
-- The contributor trigger walks party_keys position by position. With duplicate
-- keys the "newly added" test must compare counts per key, not set membership,
-- so a second slot added for an existing persona is still attributed.
create or replace function public.track_party_session_persona_authors()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_user_id uuid := auth.uid();
  v_display_name text;
  v_key text;
begin
  if tg_op = 'UPDATE' and old.party_keys is not distinct from new.party_keys then
    return new;
  end if;

  delete from public.party_session_persona_authors a
  where a.session_id = new.id
    and not (a.persona_key = any(coalesce(new.party_keys, array[]::text[])));

  if v_user_id is null then
    return new;
  end if;

  select m.display_name into v_display_name
  from public.session_members m
  where m.session_id = new.id
    and m.user_id = v_user_id
    and m.role in ('owner', 'editor');

  if not found then
    return new;
  end if;

  for v_key in
    select distinct selected.persona_key
    from unnest(coalesce(new.party_keys, array[]::text[])) as selected(persona_key)
  loop
    if tg_op = 'INSERT'
      or (select count(*) from unnest(coalesce(old.party_keys, array[]::text[])) as o(k) where o.k = v_key)
        < (select count(*) from unnest(coalesce(new.party_keys, array[]::text[])) as n(k) where n.k = v_key)
    then
      insert into public.party_session_persona_authors(
        session_id, persona_key, user_id, display_name
      )
      values (new.id, v_key, v_user_id, v_display_name)
      on conflict (session_id, persona_key) do nothing;
    end if;
  end loop;

  return new;
end;
$$;

revoke all on function public.track_party_session_persona_authors() from public, anon, authenticated;
drop trigger if exists party_session_persona_author_tracking on public.party_sessions;
create trigger party_session_persona_author_tracking
after update of party_keys on public.party_sessions
for each row execute function public.track_party_session_persona_authors();

-- Every snapshot reply carries the label capability, not only the public read RPC:
-- poll_party_session and the edit RPCs all return this snapshot, and a client that
-- only learns the capability from one path would lose live sync on the others.
create or replace function public._party_session_snapshot(p_session_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_user_id uuid := auth.uid();
  v_session public.party_sessions%rowtype;
  v_role text;
  v_members jsonb;
begin
  if v_user_id is null then raise exception 'AUTH_REQUIRED' using errcode = '42501'; end if;
  select s.* into v_session
    from public.party_sessions s
    join public.session_members m on m.session_id = s.id and m.user_id = v_user_id
    where s.id = p_session_id;
  if not found then raise exception 'SESSION_ACCESS_DENIED' using errcode = '42501'; end if;
  select m.role into v_role
    from public.session_members m
    where m.session_id = p_session_id and m.user_id = v_user_id;
  if v_session.archived_at is not null then
    return jsonb_build_object(
      'status','closed','session_id',v_session.id,'title',v_session.title,
      'revision',v_session.revision,'role',v_role,'member_limit',v_session.member_limit,
      'can_edit_labels',coalesce(v_role in ('owner','editor','viewer'), false)
    );
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'display_name', m.display_name,
    'role', m.role,
    'joined_at', m.joined_at
  ) order by m.joined_at), '[]'::jsonb)
  into v_members
  from public.session_members m
  where m.session_id = p_session_id;

  return jsonb_build_object(
    'status','ok',
    'session_id',v_session.id,
    'title',v_session.title,
    'party_keys',to_jsonb(v_session.party_keys),
    'party_personas',public._party_personas_with_contributors(p_session_id, v_session.party_personas),
    'revision',v_session.revision,
    'updated_at',v_session.updated_at,
    'role',v_role,
    'members',v_members,'member_limit',v_session.member_limit,
    'can_edit_labels',coalesce(v_role in ('owner','editor','viewer'), false)
  );
end;
$$;

-- Grants are unchanged; only the returned object gained a field.
revoke all on function public._party_session_snapshot(uuid) from public, anon, authenticated;
grant execute on function public._party_session_snapshot(uuid) to authenticated;

-- A visitor who never joined and a member whose role is read-only both read as
-- public-viewer, but only the member may relabel slots. The role stays untouched
-- and the narrower capability travels beside it.
create or replace function public.read_public_party_session(p_session_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_session public.party_sessions%rowtype;
  v_owner_name text;
  v_user_id uuid := auth.uid();
  v_member_role text;
begin
  select s.* into v_session
  from public.party_sessions s
  where s.id = p_session_id
    and s.archived_at is null
    and (
      s.public_view_enabled = true
      or exists (
        select 1 from public.session_members access_member
        where access_member.session_id = s.id and access_member.user_id = v_user_id
      )
    );
  if not found then
    raise exception 'PUBLIC_SESSION_NOT_FOUND' using errcode = 'P0002';
  end if;

  update public.party_sessions
  set last_activity_at = now()
  where id = p_session_id
    and last_activity_at < now() - interval '5 minutes';

  select m.display_name into v_owner_name
  from public.session_members m
  where m.session_id = p_session_id and m.role = 'owner'
  limit 1;

  if v_user_id is not null then
    select m.role into v_member_role
    from public.session_members m
    where m.session_id = p_session_id and m.user_id = v_user_id;
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'session_id', v_session.id,
    'title', v_session.title,
    'party_keys', to_jsonb(v_session.party_keys),
    'party_personas', public._party_personas_with_contributors(p_session_id, v_session.party_personas),
    'revision', v_session.revision,
    'updated_at', v_session.updated_at,
    'owner_display_name', coalesce(v_owner_name, '編成主'),
    'role', case when v_member_role in ('owner', 'editor') then v_member_role else 'public-viewer' end,
    'can_edit_labels', coalesce(v_member_role in ('owner', 'editor', 'viewer'), false),
    'public_view_enabled', v_session.public_view_enabled,
    'public_edit_enabled', v_session.public_edit_enabled,
    'member_limit', v_session.member_limit
  );
end;
$$;

revoke all on function public.read_public_party_session(uuid) from public, anon;
grant execute on function public.read_public_party_session(uuid) to anon, authenticated;

-- Composition belongs to editors, but a PL name is the label on the slot a
-- participant fields. Any member may correct those labels without touching keys,
-- persona data, or the roster, so it gets its own narrow RPC instead of a
-- relaxed apply_party_edit_v2 — a failed composition save must stay a hard error.
create or replace function public.set_party_slot_labels(
  p_session_id uuid,
  p_expected_revision bigint,
  p_operation_id uuid,
  p_labels jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_user_id uuid := auth.uid();
  v_revision bigint;
  v_archived timestamptz;
  v_role text;
  v_party_keys text[];
  v_personas jsonb;
  v_pool jsonb;
  v_clean_personas jsonb;
  v_pick jsonb;
  v_key text;
  v_label jsonb;
  v_index integer;
  v_pool_index integer;
  v_used integer[] := '{}'::integer[];
  v_new_revision bigint;
begin
  if v_user_id is null then raise exception 'AUTH_REQUIRED' using errcode = '42501'; end if;
  if p_operation_id is null then raise exception 'OPERATION_ID_REQUIRED' using errcode = '22023'; end if;

  perform pg_advisory_xact_lock(hashtextextended(v_user_id::text, 0));
  select s.revision, s.archived_at, s.party_keys, s.party_personas
    into v_revision, v_archived, v_party_keys, v_personas
    from public.party_sessions s where s.id = p_session_id for update;
  if not found then raise exception 'SESSION_NOT_FOUND' using errcode = 'P0002'; end if;
  if v_archived is not null then raise exception 'SESSION_CLOSED' using errcode = '55000'; end if;

  select m.role into v_role from public.session_members m
    where m.session_id = p_session_id and m.user_id = v_user_id;
  if not found or v_role not in ('owner','editor','viewer') then
    raise exception 'MEMBER_REQUIRED' using errcode = '42501';
  end if;

  if exists (select 1 from public.session_events e where e.session_id = p_session_id and e.operation_id = p_operation_id) then
    return public._party_session_snapshot(p_session_id) || jsonb_build_object('status','duplicate','operation_id',p_operation_id);
  end if;
  if p_expected_revision is null or p_expected_revision <> v_revision then
    return public._party_session_snapshot(p_session_id) || jsonb_build_object('status','conflict');
  end if;
  if (select count(*) from public.session_events e
      where e.actor_user_id = v_user_id and e.created_at > now() - interval '1 minute') >= 60 then
    raise exception 'PARTY_EDIT_RATE_LIMIT' using errcode = '53300';
  end if;

  if p_labels is null or jsonb_typeof(p_labels) is distinct from 'array' then
    raise exception 'PARTY_LABELS_MUST_BE_ARRAY' using errcode = '22023';
  end if;
  -- One label per slot, in party order: position is the slot identity, so a label
  -- payload can never add, drop, or reorder a slot.
  if jsonb_array_length(p_labels) <> coalesce(cardinality(v_party_keys), 0) then
    raise exception 'PARTY_LABEL_COUNT_MISMATCH' using errcode = '22023';
  end if;

  -- Rebuild the snapshot list in party order, consuming one stored snapshot per
  -- slot so repeated personas keep their own label. Persona data is reused, never
  -- supplied by the caller; only playerName changes.
  v_pool := coalesce(v_personas, '[]'::jsonb);
  v_clean_personas := '[]'::jsonb;
  for v_index in 0 .. coalesce(cardinality(v_party_keys), 0) - 1 loop
    v_key := v_party_keys[v_index + 1];
    v_label := p_labels -> v_index;
    if jsonb_typeof(v_label) is distinct from 'string' or char_length(v_label #>> '{}') > 80 then
      raise exception 'INVALID_PARTY_SLOT_LABEL' using errcode = '22023';
    end if;
    -- Consume the first snapshot for this key that no earlier slot has taken, so
    -- repeated personas are matched to distinct stored snapshots in order.
    v_pick := null;
    for v_pool_index in 0 .. jsonb_array_length(v_pool) - 1 loop
      if v_pool -> v_pool_index ->> 'key' = v_key and not (v_pool_index = any(v_used)) then
        v_pick := v_pool -> v_pool_index;
        v_used := array_append(v_used, v_pool_index);
        exit;
      end if;
    end loop;
    if v_pick is null then
      select 1 into v_pool_index from public.party_persona_keys k where k.persona_key = v_key;
      if not found then
        raise exception 'PARTY_LABELS_REQUIRE_PERSONA_SNAPSHOT' using errcode = '22023';
      end if;
      v_pick := jsonb_build_object('key', v_key, 'assignmentOnly', true, 'playerName', '""'::jsonb);
    end if;
    v_clean_personas := v_clean_personas || jsonb_build_array(jsonb_set(v_pick, '{playerName}', v_label, true));
  end loop;
  v_personas := v_clean_personas;

  v_new_revision := v_revision + 1;
  update public.party_sessions
    set party_personas = v_personas,
        revision = v_new_revision,
        updated_at = now()
    where id = p_session_id;
  insert into public.session_events(session_id, revision, actor_user_id, operation_id, operation, payload)
    values (p_session_id, v_new_revision, v_user_id, p_operation_id, 'slot_labels',
      jsonb_build_object('party_keys', to_jsonb(v_party_keys)));
  return public._party_session_snapshot(p_session_id) || jsonb_build_object('status','saved','operation_id',p_operation_id);
end;
$$;

revoke all on function public.set_party_slot_labels(uuid,bigint,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.set_party_slot_labels(uuid,bigint,uuid,jsonb) to authenticated;
