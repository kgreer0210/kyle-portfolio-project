-- Council round 2 fixes (spec #184). Add-only: replaced functions, nothing
-- dropped (the older overloads stay, uncalled, until a later cleanup).
--
-- 1. replace_contact_phones: the numbers it locks are read before the
--    client's lock. After taking that lock it checks again: if a save that
--    committed meanwhile added a number this save holds no lock for, it
--    refuses with 40001 (serialization_failure) and the app saves again,
--    so the reservation check always runs under every number's lock.
-- 2. desk_confirm_conversation_text: a Try again re-checks its original
--    under the original's row lock. If a late callback moved it past
--    failed (e.g. 'delivered'), the retry's claim is deleted and
--    'not_retryable' returned: nothing is sent twice.
--
-- Like every desk function: security invoker, service role only.

-- 1.
create or replace function public.replace_contact_phones(
  p_organization_id uuid,
  p_numbers jsonb
)
returns table (welcome_phone text)
language plpgsql
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_locked text[];
begin
  -- Every number this save adds, changes or removes, locked in one sorted
  -- order before the per-client lock (as desk_assign_unmatched_texts takes
  -- the number's lock before the client's), so the locks can't deadlock.
  select coalesce(array_agg(n.phone_e164 order by n.phone_e164), '{}'::text[]) into v_locked
  from (
    select w.phone_e164
    from jsonb_to_recordset(p_numbers) as w(phone_e164 text)
    union
    select c.phone_e164
    from public.contact_phone_numbers c
    where c.organization_id = p_organization_id
  ) n;
  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || n.phone_e164, 0))
  from unnest(v_locked) as n(phone_e164)
  order by n.phone_e164;

  -- One writer per client until this transaction ends.
  perform pg_advisory_xact_lock(
    hashtextextended('contact_phone_numbers:' || p_organization_id::text, 0)
  );

  -- The numbers above were read before the client's lock: a save that
  -- committed meanwhile may have added one this save doesn't hold the lock
  -- of (and so can't check its reservation under). Taking it now would
  -- break the lock order, so refuse with a retryable error; the caller
  -- saves again, reading the numbers afresh.
  if exists (
    select 1
    from public.contact_phone_numbers c
    where c.organization_id = p_organization_id
      and not (c.phone_e164 = any (v_locked))
  ) then
    raise exception 'this client''s numbers changed during the save' using errcode = '40001';
  end if;

  -- A text to one of this client's numbers is being sent right now (a
  -- Ticket reply's reservation, set by desk_confirm_client_text, or a quick
  -- reply's or Try again's, set by desk_confirm_conversation_text, both
  -- under the number's lock, which this save holds): don't remove the
  -- number or turn its texting off under it. The admin saves again in a
  -- moment.
  if exists (
    select 1
    from public.contact_phone_numbers c
    where c.organization_id = p_organization_id
      and not exists (
        select 1
        from jsonb_to_recordset(p_numbers) as w(phone_e164 text, texting_enabled boolean)
        where w.phone_e164 = c.phone_e164
          and coalesce(w.texting_enabled, true)
      )
      and (
        exists (
          select 1
          from public.outbound_client_texts o
          where o.to_number = c.phone_e164
            and o.organization_id = p_organization_id
            and o.outcome = 'sending'
            and o.sending_at >= now() - interval '60 seconds'
        )
        or exists (
          select 1
          from public.text_conversation_messages m
          where m.to_number = c.phone_e164
            and m.organization_id = p_organization_id
            and m.direction = 'out'
            and m.sending_at >= now() - interval '60 seconds'
        )
      )
  ) then
    raise exception 'a text to this number is being sent' using errcode = '55006';
  end if;

  -- Numbers to welcome: new ones with texting on, and saved ones whose
  -- texting was just turned on (the desk sends each number's welcome once).
  return query
  select w.phone_e164
  from jsonb_to_recordset(p_numbers) as w(contact_name text, phone_e164 text, texting_enabled boolean)
  where coalesce(w.texting_enabled, true)
    and not exists (
      select 1
      from public.contact_phone_numbers c
      where c.organization_id = p_organization_id
        and c.phone_e164 = w.phone_e164
        and c.texting_enabled
    );

  delete from public.contact_phone_numbers c
  where c.organization_id = p_organization_id
    and not exists (
      select 1
      from jsonb_to_recordset(p_numbers) as w(phone_e164 text)
      where w.phone_e164 = c.phone_e164
    );

  update public.contact_phone_numbers c
  set contact_name = w.contact_name,
      texting_enabled = coalesce(w.texting_enabled, true)
  from jsonb_to_recordset(p_numbers) as w(contact_name text, phone_e164 text, texting_enabled boolean)
  where c.organization_id = p_organization_id
    and c.phone_e164 = w.phone_e164
    and (
      c.contact_name is distinct from w.contact_name
      or c.texting_enabled is distinct from coalesce(w.texting_enabled, true)
    );

  -- A number saved to another client fails here with 23505, undoing it all.
  insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164, texting_enabled)
  select p_organization_id, w.contact_name, w.phone_e164, coalesce(w.texting_enabled, true)
  from jsonb_to_recordset(p_numbers) as w(contact_name text, phone_e164 text, texting_enabled boolean)
  where not exists (
    select 1
    from public.contact_phone_numbers c
    where c.organization_id = p_organization_id
      and c.phone_e164 = w.phone_e164
  );
end;
$$;


-- 2.
create or replace function public.desk_confirm_conversation_text(
  p_conversation_message_id uuid,
  p_organization_id uuid
)
returns table (out_status text, out_to_number text)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.text_conversation_messages%rowtype;
  v_owner uuid;
  v_texting boolean;
  v_status text;
  v_original_status text;
begin
  select m.* into v_row
  from public.text_conversation_messages m
  where m.id = p_conversation_message_id
    and m.organization_id = p_organization_id
    and m.direction = 'out';
  if not found or v_row.to_number is null then
    return query select 'not_found'::text, null::text;
    return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || v_row.to_number, 0));

  -- Locked and read again under the number's lock.
  select m.* into v_row
  from public.text_conversation_messages m
  where m.id = p_conversation_message_id
  for update;
  if not found or v_row.provider_message_id is not null or v_row.send_finished_at is not null then
    return query select 'not_found'::text, null::text;
    return;
  end if;

  -- A Try again: under the original's row lock (desk_record_text_delivery
  -- takes it to apply a status), the original must still be failed or
  -- undelivered. A late 'delivered' (or any status past failed) withdraws
  -- the retry's claim, so nothing is sent twice.
  if v_row.retry_of_id is not null then
    select m.delivery_status into v_original_status
    from public.text_conversation_messages m
    where m.id = v_row.retry_of_id
    for update;
    if v_original_status is null or v_original_status not in ('failed', 'undelivered') then
      delete from public.text_conversation_messages m where m.id = v_row.id;
      return query select 'not_retryable'::text, null::text;
      return;
    end if;
  end if;

  select c.organization_id, c.texting_enabled into v_owner, v_texting
  from public.contact_phone_numbers c
  where c.phone_e164 = v_row.to_number
  for update;
  if v_owner is null or v_owner <> p_organization_id then
    v_status := 'no_number';
  elsif not v_texting then
    v_status := 'texting_off';
  elsif public.sms_is_opted_out(v_row.to_number) then
    v_status := 'opted_out';
  else
    v_status := 'confirmed';
    update public.text_conversation_messages m
    set sending_at = now()
    where m.id = v_row.id;
  end if;

  return query select v_status, case when v_status = 'confirmed' then v_row.to_number end;
end;
$$;


revoke execute on function public.desk_confirm_conversation_text(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.desk_confirm_conversation_text(uuid, uuid) to service_role;
