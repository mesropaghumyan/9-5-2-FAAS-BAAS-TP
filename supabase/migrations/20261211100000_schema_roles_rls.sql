-- =============================================================================
-- Phase 1 : modèle de données, rôles et cloisonnement (RLS)
-- Principe : tout est refusé par défaut. On retire les droits que Supabase accorde
-- d'office aux rôles anon/authenticated sur le schéma public, puis on ré-accorde
-- explicitement le strict nécessaire (GRANT par colonne + politiques RLS).
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Profils et rôles
-- ---------------------------------------------------------------------------
create table public.profiles (
  id         uuid primary key references auth.users (id) on delete cascade,
  role       text not null check (role in ('organizer', 'participant')),
  created_at timestamptz not null default now()
);

-- Création du profil à l'inscription. Le rôle choisi est lu une seule fois, ici,
-- dans les métadonnées d'inscription, et uniquement parmi les valeurs autorisées
-- (toute autre valeur donne le rôle le moins privilégié : participant).
-- Ensuite, le rôle fait foi dans profiles, jamais dans user_metadata, que
-- l'utilisateur peut modifier lui-même via auth.updateUser().
create function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  requested text := new.raw_user_meta_data ->> 'role';
begin
  insert into public.profiles (id, role)
  values (new.id,
          case when requested in ('organizer', 'participant') then requested
               else 'participant' end);
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Rôle de l'utilisateur courant, lu dans profiles (utilisable dans les politiques).
create function public.my_role()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select role from public.profiles where id = auth.uid();
$$;

-- ---------------------------------------------------------------------------
-- Événements
-- ---------------------------------------------------------------------------
create table public.events (
  id           uuid primary key default gen_random_uuid(),
  organizer_id uuid not null default auth.uid() references public.profiles (id),
  title        text not null check (length(trim(title)) between 1 and 200),
  starts_at    timestamptz not null,
  venue        text not null check (length(trim(venue)) between 1 and 200),
  capacity     integer not null check (capacity > 0),
  -- Stock partagé par les trois canaux. Modifié uniquement par les fonctions
  -- SECURITY DEFINER de réservation (aucun GRANT UPDATE sur cette colonne).
  seats_taken  integer not null default 0 check (seats_taken >= 0),
  created_at   timestamptz not null default now(),
  -- Garde-fou ultime contre la survente, et empêche de baisser la capacité
  -- sous le nombre de places déjà prises.
  constraint seats_within_capacity check (seats_taken <= capacity)
);
create index events_organizer_idx on public.events (organizer_id);
create index events_starts_at_idx on public.events (starts_at);

-- ---------------------------------------------------------------------------
-- Canaux de vente (site web + revendeurs). La clé d'API n'est jamais stockée
-- en clair : seulement son empreinte SHA-256 (renseignée par scripts/setup-secrets.sh).
-- ---------------------------------------------------------------------------
create table public.channels (
  id           text primary key check (id ~ '^[a-z0-9_]+$'),
  name         text not null,
  api_key_hash text unique  -- null pour le canal web (authentifié par Supabase Auth)
);

-- ---------------------------------------------------------------------------
-- Réservations
--   pending   : place bloquée, à confirmer avant expires_at (10 min)
--   confirmed : vente définitive (déclenche la génération du billet)
--   cancelled : annulée par le participant (place libérée)
--   expired   : non confirmée à temps (place remise en vente)
-- ---------------------------------------------------------------------------
create table public.reservations (
  id              uuid primary key default gen_random_uuid(),
  event_id        uuid not null references public.events (id) on delete cascade,
  user_id         uuid references public.profiles (id) on delete cascade, -- null pour un revendeur
  channel_id      text not null references public.channels (id),
  idempotency_key text not null,
  status          text not null default 'pending'
                    check (status in ('pending', 'confirmed', 'cancelled', 'expired')),
  expires_at      timestamptz not null,
  confirmed_at    timestamptz,
  created_at      timestamptz not null default now(),
  -- Idempotence : une même demande (canal, clé) ne peut exister qu'une fois.
  constraint reservations_idempotency_uq unique (channel_id, idempotency_key),
  constraint web_requires_user check (channel_id <> 'web' or user_id is not null)
);
-- Une seule réservation active par participant et par événement.
create unique index reservations_one_active_per_user
  on public.reservations (event_id, user_id)
  where status in ('pending', 'confirmed') and user_id is not null;
create index reservations_event_status_idx on public.reservations (event_id, status);
create index reservations_pending_expiry_idx on public.reservations (expires_at)
  where status = 'pending';
create index reservations_user_idx on public.reservations (user_id);

-- ---------------------------------------------------------------------------
-- Billets (un par réservation confirmée, garanti par UNIQUE)
-- ---------------------------------------------------------------------------
create table public.tickets (
  id             uuid primary key default gen_random_uuid(),
  reservation_id uuid not null unique references public.reservations (id) on delete cascade,
  status         text not null default 'generating' check (status in ('generating', 'ready')),
  qr_path        text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

-- =============================================================================
-- Droits : on part de zéro
-- =============================================================================
revoke all on public.profiles, public.events, public.channels,
              public.reservations, public.tickets
  from anon, authenticated;

grant select on public.profiles to authenticated;
grant select on public.events to authenticated;
-- organizer_id est rempli par défaut avec auth.uid() ; seats_taken n'est jamais modifiable.
grant insert (title, starts_at, venue, capacity) on public.events to authenticated;
grant update (title, starts_at, venue, capacity) on public.events to authenticated;
grant select (id, name) on public.channels to authenticated; -- jamais api_key_hash
grant select on public.reservations to authenticated;        -- écritures uniquement via RPC
grant select on public.tickets to authenticated;              -- écritures uniquement par le service

revoke execute on function public.handle_new_user() from public, anon, authenticated;
revoke execute on function public.my_role() from public, anon;
grant execute on function public.my_role() to authenticated;

-- =============================================================================
-- Row Level Security
-- =============================================================================
alter table public.profiles     enable row level security;
alter table public.events       enable row level security;
alter table public.channels     enable row level security;
alter table public.reservations enable row level security;
alter table public.tickets      enable row level security;

-- Profils : chacun ne lit que le sien. Aucune politique INSERT/UPDATE/DELETE :
-- le rôle est immuable pour l'utilisateur.
create policy profiles_select_own on public.profiles
  for select to authenticated
  using (id = (select auth.uid()));

-- Événements : catalogue lisible par tout utilisateur connecté.
create policy events_select_all on public.events
  for select to authenticated
  using (true);

create policy events_insert_organizer on public.events
  for insert to authenticated
  with check (organizer_id = (select auth.uid())
              and (select public.my_role()) = 'organizer');

create policy events_update_owner on public.events
  for update to authenticated
  using (organizer_id = (select auth.uid()))
  with check (organizer_id = (select auth.uid()));

-- Canaux : liste des noms (affichage du décompte par canal).
create policy channels_select_all on public.channels
  for select to authenticated
  using (true);

-- Réservations : le participant voit les siennes, l'organisateur celles de ses événements.
create policy reservations_select_own_or_organizer on public.reservations
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or exists (select 1 from public.events e
               where e.id = reservations.event_id
                 and e.organizer_id = (select auth.uid()))
  );

-- Billets : uniquement le titulaire de la réservation.
create policy tickets_select_holder on public.tickets
  for select to authenticated
  using (exists (select 1 from public.reservations r
                 where r.id = tickets.reservation_id
                   and r.user_id = (select auth.uid())));

-- =============================================================================
-- Storage : bucket privé des QR codes, chemin {user_id}/{reservation_id}.png
-- Lecture réservée au propriétaire du dossier ; écriture réservée au service
-- (la fonction OpenFaaS utilise la clé service_role, qui contourne la RLS).
-- =============================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('tickets', 'tickets', false, 1048576, array['image/png'])
on conflict (id) do nothing;

create policy tickets_bucket_read_own on storage.objects
  for select to authenticated
  using (bucket_id = 'tickets'
         and (storage.foldername(name))[1] = (select auth.uid())::text);

-- =============================================================================
-- Temps réel : diffusion des changements (places restantes, statut des billets).
-- Realtime applique la RLS : chacun ne reçoit que les lignes qu'il peut lire.
-- =============================================================================
alter publication supabase_realtime add table public.events, public.tickets;
