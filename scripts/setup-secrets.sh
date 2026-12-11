#!/usr/bin/env bash
# Génère et distribue les secrets. Rien de ce qui est produit ici n'est commité.
#   .env (racine)       : toutes les valeurs, pour les scripts (verify-rls, loadtest, revendeurs)
#   front/.env.local    : URL + clé anon uniquement (la seule clé autorisée côté navigateur)
#   Supabase Vault      : secret du webhook + URL OpenFaaS, lus par le trigger Postgres
#   Secrets OpenFaaS    : clé service_role + secret du webhook, montés dans les fonctions
#   channels.api_key_hash : empreinte SHA-256 des clés revendeurs (jamais la clé en clair)
# Idempotent : une clé déjà présente dans .env est conservée.
set -euo pipefail
cd "$(dirname "$0")/.."

ENV_FILE=.env
touch "$ENV_FILE"
chmod 600 "$ENV_FILE"

get()  { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true; }
set_() { # set_ KEY VALUE : remplace ou ajoute
  grep -vE "^$1=" "$ENV_FILE" > "$ENV_FILE.tmp" || true
  echo "$1=$2" >> "$ENV_FILE.tmp" && mv "$ENV_FILE.tmp" "$ENV_FILE" && chmod 600 "$ENV_FILE"
}
rand() { openssl rand -hex 32; }

# --- Clés Supabase locales (lues depuis le CLI, propres à chaque installation)
STATUS=$(supabase status -o env 2>/dev/null)
sb() { echo "$STATUS" | grep -E "^$1=" | cut -d= -f2- | tr -d '"'; }
set_ SUPABASE_URL "$(sb API_URL)"
set_ SUPABASE_ANON_KEY "$(sb ANON_KEY)"
set_ SUPABASE_SERVICE_ROLE_KEY "$(sb SERVICE_ROLE_KEY)"
set_ OPENFAAS_URL "${OPENFAAS_URL:-http://127.0.0.1:8080}"

# --- Secrets applicatifs (générés une seule fois)
[ -n "$(get WEBHOOK_SECRET)" ]     || set_ WEBHOOK_SECRET "$(rand)"
[ -n "$(get RESELLER_A_API_KEY)" ] || set_ RESELLER_A_API_KEY "rk_a_$(rand)"
[ -n "$(get RESELLER_B_API_KEY)" ] || set_ RESELLER_B_API_KEY "rk_b_$(rand)"

# --- Front : uniquement l'URL et la clé anon (publique par nature, protégée par la RLS)
mkdir -p front
cat > front/.env.local <<EOF
VITE_SUPABASE_URL=$(get SUPABASE_URL)
VITE_SUPABASE_ANON_KEY=$(get SUPABASE_ANON_KEY)
EOF

# --- Postgres : Vault + empreintes des clés revendeurs
DB_CONTAINER=$(docker ps --format '{{.Names}}' | grep '^supabase_db_' | head -1)
sha() { printf '%s' "$1" | shasum -a 256 | cut -d' ' -f1; }
docker exec -i "$DB_CONTAINER" psql -U postgres -v ON_ERROR_STOP=1 -q -o /dev/null \
  -v webhook_secret="$(get WEBHOOK_SECRET)" \
  -v openfaas_url="http://host.docker.internal:8080" \
  -v hash_a="$(sha "$(get RESELLER_A_API_KEY)")" \
  -v hash_b="$(sha "$(get RESELLER_B_API_KEY)")" <<'SQL'
delete from vault.secrets where name in ('ticket_webhook_secret', 'openfaas_url');
select vault.create_secret(:'webhook_secret', 'ticket_webhook_secret', 'En-tête X-Webhook-Secret envoyé à OpenFaaS');
select vault.create_secret(:'openfaas_url', 'openfaas_url', 'Passerelle OpenFaaS vue depuis le conteneur Postgres');
update public.channels set api_key_hash = :'hash_a' where id = 'reseller_a';
update public.channels set api_key_hash = :'hash_b' where id = 'reseller_b';
SQL

# --- OpenFaaS : secrets montés dans /var/openfaas/secrets/ des fonctions
if curl -sf "$(get OPENFAAS_URL)/healthz" >/dev/null; then
  put_secret() {
    printf '%s' "$2" | faas-cli secret create "$1" -g "$(get OPENFAAS_URL)" >/dev/null 2>&1 \
      || printf '%s' "$2" | faas-cli secret update "$1" -g "$(get OPENFAAS_URL)" >/dev/null
  }
  put_secret supabase-service-role-key "$(get SUPABASE_SERVICE_ROLE_KEY)"
  put_secret ticket-webhook-secret "$(get WEBHOOK_SECRET)"
  echo "Secrets OpenFaaS : OK"
else
  echo "OpenFaaS injoignable : secrets OpenFaaS non créés (relancer après scripts/setup-cluster.sh)" >&2
fi
echo "Secrets en place (.env, front/.env.local, Vault, channels, OpenFaaS)."
