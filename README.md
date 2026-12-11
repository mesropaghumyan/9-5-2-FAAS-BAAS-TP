# Billetterie d'événements : Supabase (BaaS) + OpenFaaS (FaaS)

TP individuel du cours *Function & Back-end as a Service*, IMT Mines Alès (INFRES17), 11/12/2026.

Application de billetterie pour une association :
- les organisateurs publient des événements avec une jauge ;
- les participants réservent une place et reçoivent un billet avec QR code ;
- le site et deux revendeurs partenaires vendent **le même stock** sans jamais le dépasser.

Tout tourne en local, sans compte cloud. Le livrable d'architecte (schéma, coûts, lock-in, anti-survente) est dans [ARCHITECTURE.md](ARCHITECTURE.md).

| Exigence | Où / comment | Preuve |
|---|---|---|
| Rôles | Trigger `handle_new_user` → `profiles.role`, sans aucune règle d'UPDATE | `npm run verify:rls` |
| Cloisonnement | RLS + GRANT par colonne + RPC `SECURITY DEFINER` ([migrations](supabase/migrations)) | `npm run verify:rls` (40 vérifications) |
| Zéro survente, pas de double vente, remise en vente | `private.reserve_seat`, `pg_cron` ([migration 2](supabase/migrations/20261211110000_reservations_stock.sql)) | `npm run loadtest` → [résultats](loadtest/results/results.md) |
| API revendeurs | Fonction OpenFaaS [`reseller-api`](functions/reseller-api/handler.js) | voir § 4 |
| Billets asynchrones et idempotents | Trigger + `pg_net`, puis fonction [`ticket-generator`](functions/ticket-generator/handler.js) | `npm run test:tickets` |
| Temps réel | Realtime `postgres_changes` sur `events` et `tickets` ([Events.jsx](front/src/Events.jsx)) | `npm run test:e2e` |
| Secrets | `.env` non commité, Vault, secrets OpenFaaS ; front = clé anon uniquement | § 6 |

## 1. Prérequis

- macOS ou Linux, Docker (Docker Desktop : 8 Go de RAM conseillés), Node.js 20 ou plus.
- CLI : `brew install supabase/tap/supabase k3d kubectl helm faas-cli node`. Si `helm` est absent, le script utilise celui d'`arkade`, dans `~/.arkade/bin/helm`.
- Ports libres : 54321-54324 (Supabase), 8080 (passerelle OpenFaaS), 5050 (registre local), 5173 (front).
- Google Chrome, uniquement pour le test de bout en bout du front.

## 2. Lancer le projet (dans l'ordre)

```bash
npm install                      # dépendances des scripts (supabase-js, puppeteer-core)
supabase start                   # Auth, Postgres, Storage, Realtime, Studio (http://127.0.0.1:54323)
supabase db reset                # applique supabase/migrations/*.sql + supabase/seed.sql
./scripts/setup-cluster.sh       # cluster k3d + registre local + OpenFaaS CE (gateway :8080)
./scripts/setup-secrets.sh       # génère .env et front/.env.local, remplit Vault, secrets OpenFaaS, clés revendeurs
./scripts/deploy-functions.sh    # build, push et déploiement de reseller-api et ticket-generator
cd front && npm install && npm run dev   # http://localhost:5173
```

> Après chaque `supabase db reset`, relancer `./scripts/setup-secrets.sh` : le reset vide Vault et les empreintes des clés. Les clés déjà présentes dans `.env` sont conservées.

Parcours manuel :
1. Créer un compte **organisateur** et créer un événement.
2. Dans une fenêtre de navigation privée, créer un compte **participant**.
3. Réserver : les places restantes baissent en direct dans les deux fenêtres.
4. Dans « Mes billets », **Confirmer** : le billet passe de « en cours de génération » à « prêt », puis le QR code s'affiche.
5. **Annuler** : la place est libérée.
6. Côté organisateur, le bouton **Réservations** montre les ventes par canal.

## 3. Vérifier le cloisonnement des données

**Automatiquement** : `npm run verify:rls`. Le script crée 2 organisateurs, 2 participants et un compte qui tente de s'inscrire avec le rôle `admin`. Il tente ensuite chaque accès interdit **avec la clé anon et le JWT de l'utilisateur**, comme le navigateur. Résultat attendu : `40/40 vérifications réussies`. Il vérifie notamment que :
- personne ne change son rôle, ni dans `profiles` ni via `user_metadata` (que l'utilisateur peut modifier : le rôle n'y est donc jamais lu) ;
- un participant ne crée pas d'événement, et un organisateur ne modifie ni ne supprime celui d'un autre ;
- `seats_taken` n'est modifiable par personne, et la capacité ne peut pas descendre sous les places prises ;
- chacun ne voit que ses réservations ; l'organisateur voit celles de **ses** événements (tous canaux) et rien d'autre ;
- personne n'écrit directement dans `reservations` ; un utilisateur ne peut ni appeler l'API revendeur, ni annuler ou confirmer la réservation d'un autre ;
- `sales_by_channel` est réservé à l'organisateur propriétaire ;
- un billet n'est visible que par son titulaire, pas même par l'organisateur ; le QR code ne se télécharge et ne se signe que par lui, et personne ne dépose de fichier dans le bucket ;
- l'empreinte des clés revendeurs n'est pas lisible.

**À la main** :
- Dans Studio (http://127.0.0.1:54323), *Authentication → Policies* liste les politiques.
- Dans le navigateur, avec le compte participant, ouvrir la console et lancer :
  ```js
  // depuis la console de http://localhost:5173, une fois connecté
  const { supabase } = await import('/src/supabase.js')
  await supabase.from('profiles').update({ role: 'organizer' }).eq('id', (await supabase.auth.getUser()).data.user.id)  // -> erreur (permission denied)
  await supabase.from('reservations').select('*')   // -> uniquement ses propres réservations
  await supabase.from('events').update({ seats_taken: 0 }).neq('id', '00000000-0000-0000-0000-000000000000')  // -> erreur
  ```
- Côté revendeurs, chaque clé ne voit que ses ventes (§ 4) ; une clé inconnue reçoit `401`.

## 4. API des revendeurs (OpenFaaS `reseller-api`)

Le revendeur s'authentifie avec `X-API-Key`. Ses clés sont dans `.env` (`RESELLER_A_API_KEY`, `RESELLER_B_API_KEY`) ; la base ne stocke que leur empreinte SHA-256. Le revendeur n'accède jamais à la base.

```bash
set -a; . ./.env; set +a
API=$OPENFAAS_URL/function/reseller-api
EVENT=<uuid d'un événement>
# Réserver : Idempotency-Key obligatoire. Renvoi identique -> même réservation (200, "replayed": true)
curl -s -X POST $API/reservations -H "X-API-Key: $RESELLER_A_API_KEY" -H "Idempotency-Key: cmd-42" \
     -H 'Content-Type: application/json' -d "{\"event_id\":\"$EVENT\"}"
curl -s -X POST $API/reservations/<id>/confirm -H "X-API-Key: $RESELLER_A_API_KEY"   # confirmer (idempotent)
curl -s "$API/reservations?event_id=$EVENT" -H "X-API-Key: $RESELLER_A_API_KEY"      # ses ventes uniquement
curl -s $API/reservations/<id> -H "X-API-Key: $RESELLER_A_API_KEY"                   # + ticket_url signée quand le billet est prêt
```

Codes de retour :
- `201` créée, `200` rejouée ;
- `409` `sold_out`, `event_started` ou `reservation_expired` ;
- `404` réservation d'un autre canal ou introuvable ;
- `422` clé réutilisée pour une autre demande ;
- `401` clé invalide.

## 5. Tests et preuves

| Commande | Ce qu'elle vérifie |
|---|---|
| `npm run verify:rls` | Cloisonnement et rôles (40 vérifications) |
| `npm run test:tickets` | Billet généré en asynchrone ; 1 billet et 1 fichier malgré 3, puis 5 déclenchements concurrents ; webhook refusé sans le secret ; parcours revendeur avec URL signée |
| `npm run loadtest` | 300 demandes simultanées sur 3 canaux pour 100 places (80 uniques et 20 renvois par canal), puis 30 renvois tardifs, puis 100 confirmations et 100 billets. Écrit [`loadtest/results/results.md`](loadtest/results/results.md) et `results.json` |
| `npm run test:e2e` | Front dans Chrome headless : inscription des deux rôles, création d'événement, réservation, temps réel (y compris une vente revendeur), billet et QR code, ventes par canal, annulation. Le front doit tourner (`npm run dev`) |

Dernier test de charge commité : **100 places vendues sur 100, 0 doublon**. Répartition : web 52, reseller_a 20, reseller_b 28. Elle dépend de l'ordre d'arrivée et change à chaque exécution ; le total ne change pas.

La remise en vente se vérifie sans attendre 10 minutes : il suffit de reculer `expires_at` d'une réservation `pending` dans Studio. Le job `pg_cron` `expire-pending-reservations` la passe en `expired` dans la minute et rend la place. Une nouvelle réservation sur l'événement le fait aussi immédiatement.

## 6. Secrets

- Aucun secret n'est versionné. `.env` et `front/.env.local` sont dans le `.gitignore` et générés par `scripts/setup-secrets.sh` ; [`.env.example`](.env.example) en documente le format.
- Le front ne reçoit que l'URL et la clé **anon**. Celle-ci est publique par nature : la sécurité repose sur la RLS.
- La clé `service_role` n'existe que dans `.env` (pour les scripts) et dans le secret OpenFaaS `supabase-service-role-key`, monté dans `/var/openfaas/secrets/`.
- Le secret du webhook est dans Supabase Vault (lu par le trigger) et dans le secret OpenFaaS `ticket-webhook-secret`. La fonction le compare à temps constant.
- Les clés des revendeurs sont aléatoires (256 bits) et générées par installation ; seule leur empreinte est en base.
- Les clés Supabase locales sont celles affichées par `supabase status` sur chaque machine.

## 7. Choix et interprétations du sujet

- **Cycle de vie d'une réservation**
  - `pending` (10 min, `expires_at`), puis `confirmed` par une action explicite : bouton « Confirmer », ou `POST /reservations/:id/confirm` pour un revendeur.
  - Sans confirmation, la réservation passe en `expired` et la place est remise en vente. `cancelled` correspond à une annulation par le participant.
  - Une place `pending` est comptée comme prise : c'est elle qui protège le stock pendant les 10 minutes.
- **Billet généré à la confirmation**, et non à la simple réservation. Une réservation non confirmée expire au bout de 10 minutes ; un billet créé avant serait inutile. Le sujet dit « à chaque réservation » : je l'interprète comme « à chaque réservation ferme ».
- **Ventes revendeurs** : la réservation n'a pas de `user_id`. Le billet est rangé dans `tickets/{canal}/…`, hors de portée de tout utilisateur, et le revendeur le récupère par URL signée via l'API.
- **Rôle à l'inscription** : toute valeur autre que `organizer` ou `participant` donne `participant`, le rôle le moins privilégié.
- **Données personnelles** : un organisateur voit les réservations de ses événements, mais seulement l'identifiant tronqué du participant, pas son e-mail (moindre exposition).
- **Événements** : le catalogue n'est visible que par les utilisateurs connectés. Les « événements à venir » sont filtrés sur `starts_at >= now()`. On ne réserve plus un événement commencé.
- **Annulation** : réservée au participant, sur le site. Un billet annulé reste en base mais n'est plus affiché.
- **File asynchrone** : OpenFaaS CE ne réessaie pas en cas d'échec. Un job `pg_cron` redemande donc les billets restés `generating` plus d'une minute, ce qui provoque volontairement des déclenchements multiples, absorbés par l'idempotence.
- **OpenFaaS Community Edition et registre local**
  - Le chart Helm 15.x active la version Pro par défaut ; `setup-cluster.sh` la désactive.
  - La CE n'accepte que des images lisibles anonymement, et le vérifie depuis le pod faas-netes. Les images sont donc poussées sur `localhost:5050`, puis déployées sous le nom `172.28.0.1:5050/…` : c'est la passerelle du réseau Docker du cluster, une IP privée que le contrôle accepte en HTTP. Un miroir containerd fait le lien ([infra/k3d-registries.yaml](infra/k3d-registries.yaml)).
  - Aucune image ne quitte la machine.

## 8. Structure du dépôt

```
supabase/          config.jsonc, migrations/ (schéma + RLS, stock, billets), seed.sql (canaux)
functions/         stack.yml, reseller-api/, ticket-generator/   (template OpenFaaS node22)
front/             React + Vite + supabase-js
loadtest/          run.mjs, results/ (JSON + Markdown)
scripts/           setup-cluster.sh, setup-secrets.sh, deploy-functions.sh,
                   verify-rls.mjs, test-tickets.mjs, e2e-front.mjs
infra/             k3d-registries.yaml
ARCHITECTURE.md    livrable d'architecte
```

## 9. Dépannage

- **`faas-cli` : « Cannot connect to OpenFaaS »** juste après la création du cluster : attendre quelques secondes, le load balancer k3d démarre.
- **Billets bloqués en `generating`** :
  - vérifier que `setup-secrets.sh` a été relancé après un `db reset` (Vault vide) ;
  - consulter les logs avec `kubectl -n openfaas-fn logs deploy/ticket-generator` ;
  - consulter `select * from net._http_response order by id desc` dans Studio.
- **Tout arrêter** : `supabase stop` et `k3d cluster delete billetterie`.
