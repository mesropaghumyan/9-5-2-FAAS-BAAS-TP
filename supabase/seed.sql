-- Données de référence. Les empreintes des clés d'API revendeurs ne sont pas ici :
-- scripts/setup-secrets.sh génère les clés (dans .env, non commité) et enregistre
-- leur empreinte SHA-256 dans channels.api_key_hash.
insert into public.channels (id, name) values
  ('web',        'Site de l''association'),
  ('reseller_a', 'Revendeur A'),
  ('reseller_b', 'Revendeur B')
on conflict (id) do nothing;
