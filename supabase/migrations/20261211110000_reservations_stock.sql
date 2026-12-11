-- =============================================================================
-- Phase 2 : stock partagé entre canaux (zéro survente, idempotence, remise en vente)
--
-- Toute écriture sur reservations / events.seats_taken passe par les fonctions
-- ci-dessous. Le cœur est dans le schéma "private", non exposé par l'API REST ;
-- seules de fines enveloppes sont exposées, chacune imposant son canal :
--   - web (front)    : book_seat / confirm_reservation / cancel_reservation, canal 'web'
--                      et user_id = auth.uid() imposés côté serveur ;
--   - revendeurs     : reseller_reserve / reseller_confirm, exécutables uniquement
--                      par service_role (donc par la fonction OpenFaaS reseller-api).
--
-- Ordre des verrous, identique partout pour éviter les interblocages :
--   1) ligne de l'événement (FOR UPDATE)  2) lignes de réservation.
-- =============================================================================

create extension if not exists pg_cron with schema pg_catalog;

create schema if not exists private;
revoke all on schema private from public;

-- Durée pendant laquelle une place réservée non confirmée reste bloquée.
create function private.hold_duration()
returns interval language sql immutable as $$ select interval '10 minutes' $$;

create function private.reservation_json(r public.reservations, p_replayed boolean)
returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'id', r.id, 'event_id', r.event_id, 'channel_id', r.channel_id,
    'status', r.status, 'expires_at', r.expires_at, 'confirmed_at', r.confirmed_at,
    'created_at', r.created_at, 'replayed', p_replayed);
$$;

-- -----------------------------------------------------------------------------
-- Remise en vente : passe en 'expired' les réservations 'pending' échues et rend
-- leurs places au stock. Appelée par pg_cron chaque minute (tous les événements)
-- et au début de chaque réservation (pour l'événement concerné), ce qui garantit
-- qu'une place échue est revendable immédiatement, sans attendre le cron.
-- -----------------------------------------------------------------------------
create function private.expire_pending(p_event_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  ev    uuid;
  n     integer;
  total integer := 0;
begin
  for ev in
    select distinct event_id from public.reservations
    where status = 'pending' and expires_at <= now()
      and (p_event_id is null or event_id = p_event_id)
    order by event_id
  loop
    perform 1 from public.events where id = ev for update;   -- verrou 1 : événement
    with x as (
      update public.reservations set status = 'expired'        -- verrou 2 : réservations
      where event_id = ev and status = 'pending' and expires_at <= now()
      returning 1)
    select count(*) into n from x;
    if n > 0 then
      update public.events set seats_taken = seats_taken - n where id = ev;
    end if;
    total := total + n;
  end loop;
  return total;
end;
$$;

-- -----------------------------------------------------------------------------
-- Réservation d'une place, tous canaux confondus. Une seule transaction :
--   1. verrou sur la ligne de l'événement : les réservations d'un même événement
--      sont sérialisées (c'est le prix de la cohérence, cf. ARCHITECTURE.md) ;
--   2. idempotence : si (canal, clé) existe déjà, on renvoie la même réservation.
--      Comme on détient le verrou, un renvoi concurrent de la même demande voit
--      forcément la première insertion (déjà commitée) ;
--   3. remise en vente des places échues de cet événement ;
--   4. prise de place par UPDATE conditionnel (seats_taken < capacity), doublée
--      de la contrainte CHECK seats_taken <= capacity ;
--   5. insertion de la réservation 'pending' (expire dans 10 minutes).
-- Erreurs (message = code stable, repris par l'API) : event_not_found,
-- event_started, sold_out, already_booked, idempotency_key_conflict,
-- invalid_idempotency_key.
-- -----------------------------------------------------------------------------
create function private.reserve_seat(
  p_event_id uuid, p_channel_id text, p_idempotency_key text, p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  ev public.events;
  r  public.reservations;
begin
  if p_idempotency_key is null or length(p_idempotency_key) not between 8 and 200 then
    raise exception 'invalid_idempotency_key' using errcode = '22023';
  end if;

  select * into ev from public.events where id = p_event_id for update;          -- 1
  if not found then
    raise exception 'event_not_found' using errcode = 'P0002';
  end if;

  select * into r from public.reservations                                          -- 2
  where channel_id = p_channel_id and idempotency_key = p_idempotency_key;
  if found then
    if r.event_id <> p_event_id or r.user_id is distinct from p_user_id then
      raise exception 'idempotency_key_conflict' using errcode = 'P0001',
        hint = 'Cette clé a déjà servi pour une autre demande.';
    end if;
    return private.reservation_json(r, true);
  end if;

  if ev.starts_at <= now() then
    raise exception 'event_started' using errcode = 'P0001';
  end if;

  perform private.expire_pending(p_event_id);                                       -- 3

  if p_user_id is not null and exists (
       select 1 from public.reservations
       where event_id = p_event_id and user_id = p_user_id
         and status in ('pending', 'confirmed')) then
    raise exception 'already_booked' using errcode = 'P0001';
  end if;

  update public.events set seats_taken = seats_taken + 1                           -- 4
  where id = p_event_id and seats_taken < capacity;
  if not found then
    raise exception 'sold_out' using errcode = 'P0001';
  end if;

  insert into public.reservations (event_id, user_id, channel_id, idempotency_key, expires_at)
  values (p_event_id, p_user_id, p_channel_id, p_idempotency_key, now() + private.hold_duration())
  returning * into r;                                                               -- 5

  return private.reservation_json(r, false);
exception
  -- Même clé réutilisée en parallèle sur un autre événement : la contrainte UNIQUE
  -- tranche ; toute la transaction (y compris la prise de place) est annulée.
  when unique_violation then
    raise exception 'idempotency_key_conflict' using errcode = 'P0001';
end;
$$;

-- Confirmation : 'pending' non échue -> 'confirmed'. Idempotente (reconfirmer
-- une réservation confirmée renvoie la même réponse). Ne touche pas au stock.
create function private.confirm_reservation(
  p_reservation_id uuid, p_channel_id text, p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.reservations;
begin
  select * into r from public.reservations
  where id = p_reservation_id and channel_id = p_channel_id
    and (p_user_id is null or user_id = p_user_id)
  for update;
  if not found then
    raise exception 'reservation_not_found' using errcode = 'P0002';
  end if;
  if r.status = 'confirmed' then
    return private.reservation_json(r, true);
  end if;
  if r.status <> 'pending' then
    raise exception 'reservation_%', r.status using errcode = 'P0001'; -- cancelled / expired
  end if;
  if r.expires_at <= now() then
    raise exception 'reservation_expired' using errcode = 'P0001';
  end if;

  update public.reservations set status = 'confirmed', confirmed_at = now()
  where id = p_reservation_id
  returning * into r;
  return private.reservation_json(r, false);
end;
$$;

-- Annulation par le participant : libère la place (pending ou confirmed).
create function private.cancel_reservation(p_reservation_id uuid, p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  ev_id uuid;
  r     public.reservations;
begin
  select event_id into ev_id from public.reservations
  where id = p_reservation_id and user_id = p_user_id;
  if not found then
    raise exception 'reservation_not_found' using errcode = 'P0002';
  end if;

  perform 1 from public.events where id = ev_id for update;          -- verrou 1
  update public.reservations set status = 'cancelled'                 -- verrou 2
  where id = p_reservation_id and status in ('pending', 'confirmed')
  returning * into r;
  if not found then
    raise exception 'reservation_not_active' using errcode = 'P0001';
  end if;
  update public.events set seats_taken = seats_taken - 1 where id = ev_id;
  return private.reservation_json(r, false);
end;
$$;

revoke all on all functions in schema private from public, anon, authenticated;

-- =============================================================================
-- API exposée au front (rôle authenticated) : canal 'web' et identité imposés
-- =============================================================================
create function public.book_seat(p_event_id uuid, p_idempotency_key text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if public.my_role() is distinct from 'participant' then
    raise exception 'participants_only' using errcode = '42501';
  end if;
  return private.reserve_seat(p_event_id, 'web',
           coalesce(p_idempotency_key, gen_random_uuid()::text), auth.uid());
end;
$$;

create function public.confirm_reservation(p_reservation_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  return private.confirm_reservation(p_reservation_id, 'web', auth.uid());
end;
$$;

create function public.cancel_reservation(p_reservation_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  return private.cancel_reservation(p_reservation_id, auth.uid());
end;
$$;

-- Ventes par canal d'un événement : réservé à l'organisateur propriétaire.
create function public.sales_by_channel(p_event_id uuid)
returns table (channel_id text, channel_name text,
               pending bigint, confirmed bigint, cancelled bigint, expired bigint)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.events
                 where id = p_event_id and organizer_id = auth.uid()) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return query
    select c.id, c.name,
           count(*) filter (where r.status = 'pending'),
           count(*) filter (where r.status = 'confirmed'),
           count(*) filter (where r.status = 'cancelled'),
           count(*) filter (where r.status = 'expired')
    from public.channels c
    left join public.reservations r on r.channel_id = c.id and r.event_id = p_event_id
    group by c.id, c.name
    order by c.id;
end;
$$;

-- =============================================================================
-- API des revendeurs : exécutable uniquement avec la clé service_role, détenue
-- par la fonction OpenFaaS reseller-api qui authentifie le revendeur (X-API-Key)
-- et fixe p_channel_id. Un revendeur n'accède jamais à la base directement.
-- =============================================================================
create function public.reseller_reserve(p_channel_id text, p_event_id uuid, p_idempotency_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_channel_id = 'web' or not exists (select 1 from public.channels where id = p_channel_id) then
    raise exception 'invalid_channel' using errcode = '22023';
  end if;
  return private.reserve_seat(p_event_id, p_channel_id, p_idempotency_key, null);
end;
$$;

create function public.reseller_confirm(p_channel_id text, p_reservation_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_channel_id = 'web' then
    raise exception 'invalid_channel' using errcode = '22023';
  end if;
  return private.confirm_reservation(p_reservation_id, p_channel_id, null);
end;
$$;

-- =============================================================================
-- Droits d'exécution. Supabase accorde par défaut EXECUTE à anon/authenticated
-- sur toute nouvelle fonction de public : on retire tout, puis on ré-accorde.
-- =============================================================================
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function public.my_role()                       to authenticated;
grant execute on function public.book_seat(uuid, text)           to authenticated;
grant execute on function public.confirm_reservation(uuid)       to authenticated;
grant execute on function public.cancel_reservation(uuid)        to authenticated;
grant execute on function public.sales_by_channel(uuid)          to authenticated;
grant execute on function public.reseller_reserve(text, uuid, text) to service_role;
grant execute on function public.reseller_confirm(text, uuid)       to service_role;

-- =============================================================================
-- Remise en vente automatique : chaque minute
-- =============================================================================
select cron.schedule('expire-pending-reservations', '* * * * *',
                     $$select private.expire_pending()$$);
