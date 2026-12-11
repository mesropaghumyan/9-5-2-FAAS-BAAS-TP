-- =============================================================================
-- Phase 3 : génération asynchrone des billets
--
-- reservations.status -> 'confirmed'
--   => trigger : INSERT tickets(status='generating')  (UNIQUE(reservation_id) : 1 billet max)
--   => pg_net  : POST asynchrone {passerelle}/async-function/ticket-generator
--                avec l'en-tête X-Webhook-Secret (lu dans Supabase Vault)
--   => la fonction génère le QR code, l'enregistre dans Storage, passe le billet à 'ready'.
-- pg_net n'envoie la requête qu'après le COMMIT : la fonction trouve toujours le billet.
-- Aucun secret ici : le secret et l'URL sont créés dans Vault par scripts/setup-secrets.sh.
-- =============================================================================

create extension if not exists pg_net with schema extensions;

-- Envoie (ou renvoie) la demande de génération d'un billet.
create function private.dispatch_ticket(p_reservation_id uuid)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  base_url text;
  secret   text;
begin
  select decrypted_secret into base_url from vault.decrypted_secrets where name = 'openfaas_url';
  select decrypted_secret into secret   from vault.decrypted_secrets where name = 'ticket_webhook_secret';
  if base_url is null or secret is null then
    raise warning 'Vault incomplet (openfaas_url / ticket_webhook_secret) : billet % non envoyé', p_reservation_id;
    return null;
  end if;
  return net.http_post(
    url     := base_url || '/async-function/ticket-generator',
    body    := jsonb_build_object('reservation_id', p_reservation_id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-Webhook-Secret', secret),
    timeout_milliseconds := 5000);
end;
$$;

create function private.on_reservation_confirmed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.tickets (reservation_id) values (new.id)
  on conflict (reservation_id) do nothing;
  if found then
    perform private.dispatch_ticket(new.id);
  end if;
  return new;
end;
$$;

create trigger reservation_confirmed_ticket
  after update of status on public.reservations
  for each row
  when (new.status = 'confirmed' and old.status is distinct from 'confirmed')
  execute function private.on_reservation_confirmed();

-- Filet de sécurité : la file asynchrone d'OpenFaaS CE ne réessaie pas. Un billet
-- resté 'generating' plus d'une minute est redemandé (au plus pendant 1 h). Cela
-- produit volontairement des déclenchements multiples : la fonction est idempotente.
create function private.retry_stuck_tickets()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  t record;
  n integer := 0;
begin
  for t in
    select reservation_id from public.tickets
    where status = 'generating'
      and updated_at < now() - interval '1 minute'
      and created_at > now() - interval '1 hour'
  loop
    perform private.dispatch_ticket(t.reservation_id);
    update public.tickets set updated_at = now() where reservation_id = t.reservation_id;
    n := n + 1;
  end loop;
  return n;
end;
$$;

revoke all on all functions in schema private from public, anon, authenticated;

select cron.schedule('retry-stuck-tickets', '* * * * *', $$select private.retry_stuck_tickets()$$);
