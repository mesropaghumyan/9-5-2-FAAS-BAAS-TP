# Résultats du test de charge

- Date : 2026-12-11T10:47:58.050Z
- Événement : 100 places (`af7c4089-1e35-4d7e-81d4-48533de89b15`)
- Rafale : **300 demandes simultanées** (240 uniques + 60 renvois avec la même clé, tirés en même temps que l'original), durée 756 ms, latence p50 563 ms / p95 741 ms / max 755 ms
- Résultat global : **RÉUSSI**

## Décompte par canal

| Canal | Demandes | dont renvois | **Places vendues** | Réponses « réservé » | Réponses « rejoué » | Réponses « complet » |
|---|---:|---:|---:|---:|---:|---:|
| web (site) | 100 | 20 | **62** | 62 | 19 | 19 |
| reseller_a | 100 | 20 | **13** | 13 | 8 | 79 |
| reseller_b | 100 | 20 | **25** | 25 | 12 | 63 |
| **Total** | 300 | 60 | **100** | 100 | 39 | 161 |

## Vérifications

| Vérification | Valeur | Statut |
|---|---|---|
| exactement 100 places vendues (events.seats_taken) | 100 | OK |
| exactement 100 réservations actives en base | 100 | OK |
| 100 réservations distinctes renvoyées aux clients | 100 | OK |
| aucun doublon (canal, clé d'idempotence) en base | 0 | OK |
| aucune clé rejouée n'a obtenu une seconde réservation | 0 | OK |
| aucun participant web avec deux places | 0 | OK |
| renvois tardifs : même réservation renvoyée, rien de plus vendu | 30/30 | OK |
| seules réponses : réservé, rejoué ou complet (aucune erreur serveur) | 0 | OK |
| 100 confirmations | 100 | OK |
| 100 billets générés et prêts (1 par réservation) | 100 prêts / 100 | OK |

## Après la rafale

- Renvois tardifs (réponse perdue) : 30/30 ont reçu la réservation d'origine, aucune place en plus.
- Confirmation des 100 places puis génération asynchrone de 100 billets en 3132 ms.
- Le partage entre canaux dépend de l'ordre d'arrivée et varie d'une exécution à l'autre ; le total est toujours 100.
