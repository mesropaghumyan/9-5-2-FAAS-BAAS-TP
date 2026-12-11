# Architecture : billetterie serverless (Supabase + OpenFaaS)

## 1. Composants et flux

```mermaid
flowchart LR
  subgraph Clients
    FE["Front React<br/>(clé anon uniquement)"]
    RA["Revendeur A"]
    RB["Revendeur B"]
  end
  subgraph Supabase["Supabase (BaaS)"]
    AUTH["Auth (GoTrue)<br/>JWT"]
    REST["PostgREST<br/>tables + RPC"]
    RT["Realtime"]
    ST["Storage<br/>bucket privé tickets"]
    subgraph PG["Postgres"]
      RLS["RLS + fonctions SQL<br/>book_seat / reserve_seat"]
      CRON["pg_cron<br/>remise en vente, relance billets"]
      NET["trigger + pg_net<br/>(webhook)"]
      VAULT["Vault<br/>secret webhook"]
    end
  end
  subgraph OpenFaaS["OpenFaaS sur k3d"]
    GW["Gateway"]
    Q["NATS + queue-worker<br/>(asynchrone)"]
    API["reseller-api<br/>(synchrone)"]
    TG["ticket-generator<br/>(QR code)"]
  end
  FE -- "inscription / connexion" --> AUTH
  FE -- "JWT : lectures RLS + RPC réservation" --> REST --> RLS
  RT -- "postgres_changes events / tickets" --> FE
  FE -- "URL signée du QR code" --> ST
  RA & RB -- "X-API-Key + Idempotency-Key" --> GW --> API
  API -- "service_role : RPC reseller_*" --> REST
  RLS -- "confirmed" --> NET
  VAULT -.-> NET
  NET -- "POST /async-function + X-Webhook-Secret" --> GW --> Q --> TG
  TG -- "upload PNG (upsert)" --> ST
  TG -- "ticket = ready" --> REST
  PG -- "WAL" --> RT
```

- **Réservation (3 canaux)** : le front appelle `book_seat` (canal `web` et `auth.uid()` imposés), les revendeurs passent par `reseller-api` (canal déduit de la clé). Le cœur est le même : `private.reserve_seat`. Une réservation `pending` doit être confirmée sous 10 min, sinon `pg_cron` la passe en `expired` et rend la place.
- **Billet** : la confirmation déclenche un trigger, qui crée le billet `generating`. `pg_net` appelle ensuite OpenFaaS en asynchrone après le COMMIT. La fonction génère le QR code, le dépose dans Storage et passe le billet à `ready` ; le front voit le changement via Realtime.
- **Secrets** : clé `service_role` en secret OpenFaaS, secret du webhook dans Vault et dans les secrets OpenFaaS, clés revendeurs stockées sous forme d'empreinte SHA-256. Rien de tout cela n'est dans Git ni dans le front.

## 2. Estimation de coût en production

**Hypothèses**
- 50 événements et 5 000 réservations par mois, soit environ 3 000 utilisateurs actifs.
- 1 billet PNG d'environ 2 Ko par réservation, soit environ 10 Mo par mois de Storage.
- Base de moins de 1 Go.
- Realtime : moins de 500 connexions simultanées. Environ 15 000 changements par mois, multipliés par quelques dizaines d'écrans connectés, donnent moins de 1 M de messages.
- Fonctions : environ 5 000 billets et environ 10 000 appels revendeurs par mois.

| Poste | Hypothèse | Coût mensuel |
|---|---|---|
| Supabase Pro | 25 $ ; les 10 $ de crédits de calcul couvrent une instance Micro. Inclus : 100 000 MAU, 8 Go de disque, 100 Go de fichiers, 250 Go d'egress, 500 connexions Realtime et 5 M de messages | **25 $** (tout est sous les quotas) |
| OpenFaaS : licence | La CE est réservée aux usages non productifs (*60-day limit on commercial use*). Standard = 1 250 $/mois. Edge (faasd, une VM) = à partir de 300 $/mois | **300 $ à 1 250 $** |
| OpenFaaS : infrastructure | Scaleway Kapsule : plan de contrôle gratuit, 2 nœuds DEV1-M à environ 14 € chacun (load balancer facturé en plus). Ou 1 VM DEV1-M pour faasd | **~15 à 30 €** |
| **Total** | Supabase Pro + OpenFaaS Edge sur une VM | **≈ 340 $/mois** (≈ 1 300 $ avec Standard) |

- **Conclusion d'architecte** : le BaaS coûte 25 $ ; c'est la licence OpenFaaS qui domine, de 10 à 50 fois plus. Pour 15 000 invocations par mois, il serait plus rationnel de garder les deux handlers tels quels et de les héberger sur un service de conteneurs serverless facturé à l'usage. C'est possible sans réécriture, puisque ce sont de simples handlers HTTP Node.
- Le plan Free de Supabase est exclu en production : projet mis en pause après une semaine d'inactivité.
- Sources (consultées le 11/12/2026) : [supabase.com/pricing](https://supabase.com/pricing), [openfaas.com/pricing](https://www.openfaas.com/pricing/), [Scaleway, instances](https://www.scaleway.com/en/pricing/virtual-instances/), [k8s-pricing : Kapsule](https://k8s-pricing.pages.dev/provider/scaleway-kapsule/).

## 3. Risques de lock-in

| Brique propre à… | Ce qu'il faudrait réécrire pour partir |
|---|---|
| Supabase Auth (`auth.users`, `auth.uid()` dans la RLS, JWT GoTrue) | Brancher un autre IdP (Keycloak…) et injecter `sub` dans `request.jwt.claims` ; réécrire l'écran de connexion du front |
| PostgREST + `supabase-js` (requêtes et `rpc()` du front) | Rien côté base si on garde PostgREST (open source) ; sinon une petite API REST devant les mêmes fonctions SQL |
| Realtime (`postgres_changes`) | `LISTEN/NOTIFY` + un serveur WebSocket/SSE, ou du sondage régulier |
| Storage (API, politiques sur `storage.objects`, URL signées) | S3/MinIO + URL pré-signées ; contrôle d'accès à déplacer dans l'API |
| Vault, `pg_net` | Secrets en variables d'environnement ; webhook remplacé par une table *outbox* lue par un worker |
| OpenFaaS : signature `(event, context)`, `/var/openfaas/secrets`, file `async-function` (NATS), `stack.yml` | Adapter environ 10 lignes d'en-tête par handler ; remplacer la file asynchrone par une autre (SQS, Pub/Sub…) |

- **Mesure qui réduit le risque** : la logique métier est en **SQL standard dans Postgres**. C'est le cas des fonctions `reserve_seat`, `confirm`, `cancel` et `expire_pending`, des contraintes et de la RLS. Les fonctions appellent l'API REST en `fetch`, sans SDK Supabase. L'API revendeurs est dans OpenFaaS, pas dans une Edge Function Supabase (Deno). Changer de fournisseur revient donc surtout à re-héberger, pas à réécrire.

## 4. Stock partagé : choix et conséquences

- **Comment on empêche la survente**
  - Toute réservation, quel que soit le canal, passe par une transaction unique qui commence par `SELECT … FOR UPDATE` sur la ligne de l'événement.
  - Puis, dans l'ordre : contrôle d'idempotence `(canal, clé)` ; remise en vente des places échues ; `UPDATE events SET seats_taken = seats_taken + 1 WHERE seats_taken < capacity` ; insertion de la réservation.
  - Filets de sécurité : contrainte `CHECK (seats_taken <= capacity)`, `UNIQUE(channel_id, idempotency_key)`, index unique partiel « une réservation active par participant ».
  - Preuve : 300 demandes simultanées pour 100 places donnent exactement 100 ventes et 0 doublon (`loadtest/results/`).
- **Ce que ça coûte en débit**
  - Les réservations **d'un même événement sont sérialisées** : une seule transaction à la fois tient le verrou, pendant quelques millisecondes. Le débit sur un événement très demandé est donc borné par la durée de cette transaction : au plus quelques centaines de réservations par seconde (estimation, non mesurée au-delà du test). Les autres attendent leur tour, ce qui allonge la latence (p95 ≈ 0,75 s pour une rafale de 300 sur un portable).
  - Les événements différents restent traités en parallèle.
  - Pour aller au-delà, il faudrait découper le stock en quotas par canal (on perd alors le partage) ou passer par un compteur en mémoire de type Redis (on ajoute une brique et un risque d'incohérence). À cette échelle (5 000 réservations par mois), c'est inutile.
- **Si un revendeur ne reçoit pas la réponse**
  - Il renvoie la même requête avec le même `Idempotency-Key` et reçoit la **même réservation** (HTTP 200, `replayed: true`), sans place supplémentaire. Le renvoi peut même arriver pendant que l'original est en cours : le verrou garantit qu'il voit le résultat.
  - S'il ne renvoie jamais, la réservation reste `pending` et la place revient au stock après 10 minutes.
  - La confirmation est elle aussi idempotente.
  - Mesuré : 60 renvois simultanés et 30 renvois tardifs, tous servis avec la réservation d'origine.
- **Ce qu'il faudrait changer pour quitter Supabase**
  - Prendre un Postgres managé avec `pg_cron`. Les migrations SQL passent telles quelles, sauf trois points :
    - le bucket et les politiques Storage ;
    - la publication Realtime ;
    - les appels Vault et `pg_net` du trigger, à remplacer par une table *outbox* et un worker.
  - Remplacer Auth en gardant un JWT dont `sub` alimente `auth.uid()` (une fonction de 1 ligne à recréer).
  - Héberger PostgREST, et remplacer Storage par S3 et Realtime par SSE.
  - Côté front, adapter `supabase.js` et les deux abonnements temps réel. Rien ne change dans les fonctions OpenFaaS, à part `SUPABASE_URL`.
