// Test de charge du stock partagé : 300 demandes simultanées sur 3 canaux pour un
// événement de 100 places, dont 20 % de demandes rejouées (même clé d'idempotence).
//
//   web        : 80 participants distincts, RPC book_seat avec leur JWT (comme le front)
//   reseller_a : 80 demandes via l'API OpenFaaS reseller-api (X-API-Key)
//   reseller_b : 80 demandes via l'API OpenFaaS reseller-api
//   renvois    : 20 par canal, tirés EN MÊME TEMPS que la demande d'origine
//                (cas le plus dur : deux requêtes identiques en concurrence)
// Les 300 requêtes sont mélangées et lancées dans un seul Promise.all.
//
// Puis : 30 renvois tardifs de demandes servies (réponse « perdue »), confirmation
// des 100 places et attente des 100 billets (chaîne asynchrone sous charge).
// Résultats : loadtest/results/results.json et results.md
// Usage : npm run loadtest
import { createClient } from '@supabase/supabase-js'
import { mkdirSync, writeFileSync } from 'fs'

const { SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, OPENFAAS_URL,
        RESELLER_A_API_KEY, RESELLER_B_API_KEY } = process.env
const CAPACITY = 100
const UNIQUE_PER_CHANNEL = 80
const REPLAYS_PER_CHANNEL = 20
const LATE_REPLAYS = 30

const opts = { auth: { persistSession: false, autoRefreshToken: false } }
const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, opts)
const run = Date.now()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]] } return a }
const inBatches = async (items, size, fn) => { const out = []; for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(fn))); return out }

// ---------------------------------------------------------------------------
// Préparation (hors mesure) : organisateur, événement, 80 participants connectés
// ---------------------------------------------------------------------------
console.log('Préparation…')
const password = 'Loadtest-123!'
async function createUser(label, role) {
  const email = `${label}.${run}@loadtest.test`
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { role } })
  if (error) throw error
  return { id: data.user.id, email }
}
const organizer = await createUser('orga', 'organizer')
const { data: event, error: evErr } = await admin.from('events').insert({
  organizer_id: organizer.id, title: `Test de charge ${new Date(run).toISOString()}`,
  starts_at: new Date(run + 30 * 864e5).toISOString(), venue: 'Salle de test', capacity: CAPACITY,
}).select().single()
if (evErr) throw evErr

const participants = await inBatches([...Array(UNIQUE_PER_CHANNEL).keys()], 20, async (i) => {
  const u = await createUser(`p${String(i).padStart(3, '0')}`, 'participant')
  const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, opts)
  const { data, error } = await client.auth.signInWithPassword({ email: u.email, password })
  if (error) throw error
  return { ...u, token: data.session.access_token }
})

// ---------------------------------------------------------------------------
// Construction des 300 demandes
// ---------------------------------------------------------------------------
const RESELLER_KEYS = { reseller_a: RESELLER_A_API_KEY, reseller_b: RESELLER_B_API_KEY }
const originals = []
for (let i = 0; i < UNIQUE_PER_CHANNEL; i++) {
  originals.push({ channel: 'web', key: `lt-${run}-web-${i}`, user: participants[i] })
  originals.push({ channel: 'reseller_a', key: `lt-${run}-a-${i}` })
  originals.push({ channel: 'reseller_b', key: `lt-${run}-b-${i}` })
}
const replays = ['web', 'reseller_a', 'reseller_b'].flatMap((ch) =>
  shuffle(originals.filter((o) => o.channel === ch)).slice(0, REPLAYS_PER_CHANNEL).map((o) => ({ ...o, replay: true })))
const requests = shuffle([...originals, ...replays])

async function send(req) {
  const t0 = performance.now()
  let res
  try {
    res = req.channel === 'web'
      ? await fetch(`${SUPABASE_URL}/rest/v1/rpc/book_seat`, {
          method: 'POST',
          headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${req.user.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ p_event_id: event.id, p_idempotency_key: req.key }),
        })
      : await fetch(`${OPENFAAS_URL}/function/reseller-api/reservations`, {
          method: 'POST',
          headers: { 'X-API-Key': RESELLER_KEYS[req.channel], 'Idempotency-Key': req.key, 'Content-Type': 'application/json' },
          body: JSON.stringify({ event_id: event.id }),
        })
  } catch (e) {
    return { ...req, user: undefined, http: 0, outcome: `network:${e.cause?.code || e.message}`, ms: performance.now() - t0 }
  }
  const body = await res.json().catch(() => ({}))
  const ms = performance.now() - t0
  const ok = res.status === 200 || res.status === 201
  const error = body.error || body.message
  return {
    channel: req.channel, key: req.key, replay: !!req.replay, http: res.status, ms,
    reservation_id: ok ? body.id : null, replayed: ok ? body.replayed : null,
    outcome: ok ? (body.replayed ? 'served_replayed' : 'reserved') : (error || `http_${res.status}`),
  }
}

console.log(`Rafale : ${requests.length} demandes simultanées (${originals.length} uniques + ${replays.length} renvois)…`)
const t0 = performance.now()
const results = await Promise.all(requests.map(send))
const burstMs = performance.now() - t0

// Renvois tardifs : demandes déjà servies, rejouées comme si la réponse avait été perdue
const served = results.filter((r) => r.reservation_id && !r.replay)
const late = shuffle([...served]).slice(0, LATE_REPLAYS)
const userByKey = new Map(originals.filter((o) => o.user).map((o) => [o.key, o.user]))
const lateResults = await Promise.all(late.map((r) =>
  send({ channel: r.channel, key: r.key, replay: true, user: userByKey.get(r.key) })))

// ---------------------------------------------------------------------------
// Vérifications sur l'état de la base (source de vérité)
// ---------------------------------------------------------------------------
const { data: evAfter } = await admin.from('events').select('seats_taken, capacity').eq('id', event.id).single()
const { data: rows } = await admin.from('reservations').select('id, channel_id, idempotency_key, user_id, status').eq('event_id', event.id)
const active = rows.filter((r) => ['pending', 'confirmed'].includes(r.status))

const byKey = new Map()
for (const r of [...results, ...lateResults]) {
  const k = `${r.channel}|${r.key}`
  byKey.set(k, [...(byKey.get(k) ?? []), r])
}
// Une clé ne doit jamais mener à deux réservations différentes
const inconsistentKeys = [...byKey.entries()].filter(([, rs]) => new Set(rs.filter((r) => r.reservation_id).map((r) => r.reservation_id)).size > 1)
const returnedIds = new Set(results.filter((r) => r.reservation_id).map((r) => r.reservation_id))
const dupKeysInDb = rows.length - new Set(rows.map((r) => `${r.channel_id}|${r.idempotency_key}`)).size
const webUsers = active.filter((r) => r.user_id).map((r) => r.user_id)
const dupWebUsers = webUsers.length - new Set(webUsers).size
const unexpected = [...results, ...lateResults].filter((r) => !['reserved', 'served_replayed', 'sold_out'].includes(r.outcome))

const channels = ['web', 'reseller_a', 'reseller_b']
const perChannel = Object.fromEntries(channels.map((ch) => {
  const rs = results.filter((r) => r.channel === ch)
  return [ch, {
    requests: rs.length,
    replays: rs.filter((r) => r.replay).length,
    seats_sold: active.filter((r) => r.channel_id === ch).length,
    responses_reserved: rs.filter((r) => r.outcome === 'reserved').length,
    responses_replayed: rs.filter((r) => r.outcome === 'served_replayed').length,
    responses_sold_out: rs.filter((r) => r.outcome === 'sold_out').length,
  }]
}))
const lat = results.map((r) => r.ms).sort((a, b) => a - b)
const pct = (p) => Math.round(lat[Math.min(lat.length - 1, Math.floor(p * lat.length))])

// ---------------------------------------------------------------------------
// Confirmation des 100 places puis attente des 100 billets (chaîne asynchrone)
// ---------------------------------------------------------------------------
console.log('Confirmation des places vendues et génération des billets…')
const tConfirm = performance.now()
await Promise.all(active.map((r) => r.channel_id === 'web'
  ? fetch(`${SUPABASE_URL}/rest/v1/rpc/confirm_reservation`, {
      method: 'POST',
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${participants.find((p) => p.id === r.user_id).token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_reservation_id: r.id }) })
  : fetch(`${OPENFAAS_URL}/function/reseller-api/reservations/${r.id}/confirm`, {
      method: 'POST', headers: { 'X-API-Key': RESELLER_KEYS[r.channel_id] } })))
let ticketsReady = 0, ticketRows = 0
for (const deadline = Date.now() + 90_000; Date.now() < deadline; await sleep(500)) {
  const { data: t } = await admin.from('tickets').select('status, reservations!inner(event_id)').eq('reservations.event_id', event.id)
  ticketRows = t.length
  ticketsReady = t.filter((x) => x.status === 'ready').length
  if (ticketsReady === active.length) break
}
const ticketsMs = performance.now() - tConfirm
const { count: confirmedCount } = await admin.from('reservations').select('id', { count: 'exact', head: true }).eq('event_id', event.id).eq('status', 'confirmed')

// ---------------------------------------------------------------------------
const checks = [
  ['exactement 100 places vendues (events.seats_taken)', evAfter.seats_taken === CAPACITY, `${evAfter.seats_taken}`],
  ['exactement 100 réservations actives en base', active.length === CAPACITY, `${active.length}`],
  ['100 réservations distinctes renvoyées aux clients', returnedIds.size === CAPACITY, `${returnedIds.size}`],
  ['aucun doublon (canal, clé d\'idempotence) en base', dupKeysInDb === 0, `${dupKeysInDb}`],
  ['aucune clé rejouée n\'a obtenu une seconde réservation', inconsistentKeys.length === 0, `${inconsistentKeys.length}`],
  ['aucun participant web avec deux places', dupWebUsers === 0, `${dupWebUsers}`],
  ['renvois tardifs : même réservation renvoyée, rien de plus vendu',
    lateResults.every((r) => r.outcome === 'served_replayed') && lateResults.length === LATE_REPLAYS, `${lateResults.filter((r) => r.outcome === 'served_replayed').length}/${LATE_REPLAYS}`],
  ['seules réponses : réservé, rejoué ou complet (aucune erreur serveur)', unexpected.length === 0, `${unexpected.length}`],
  ['100 confirmations', confirmedCount === CAPACITY, `${confirmedCount}`],
  ['100 billets générés et prêts (1 par réservation)', ticketsReady === CAPACITY && ticketRows === CAPACITY, `${ticketsReady} prêts / ${ticketRows}`],
]
const passed = checks.every(([, ok]) => ok)

const summary = {
  date: new Date(run).toISOString(),
  event: { id: event.id, capacity: CAPACITY, seats_taken: evAfter.seats_taken },
  burst: { requests: results.length, unique: originals.length, replays: replays.length, duration_ms: Math.round(burstMs),
           latency_ms: { p50: pct(0.5), p95: pct(0.95), max: Math.round(lat.at(-1)) } },
  per_channel: perChannel,
  late_replays: { sent: lateResults.length, same_reservation: lateResults.filter((r) => r.outcome === 'served_replayed').length },
  tickets: { confirmed: confirmedCount, ready: ticketsReady, rows: ticketRows, duration_ms: Math.round(ticketsMs) },
  unexpected: unexpected.slice(0, 10),
  checks: checks.map(([name, ok, value]) => ({ name, ok, value })),
  passed,
}

const label = { web: 'web (site)', reseller_a: 'reseller_a', reseller_b: 'reseller_b' }
const md = `# Résultats du test de charge

- Date : ${summary.date}
- Événement : ${CAPACITY} places (\`${event.id}\`)
- Rafale : **${results.length} demandes simultanées** (${originals.length} uniques + ${replays.length} renvois avec la même clé, tirés en même temps que l'original), durée ${summary.burst.duration_ms} ms, latence p50 ${summary.burst.latency_ms.p50} ms / p95 ${summary.burst.latency_ms.p95} ms / max ${summary.burst.latency_ms.max} ms
- Résultat global : **${passed ? 'RÉUSSI' : 'ÉCHEC'}**

## Décompte par canal

| Canal | Demandes | dont renvois | **Places vendues** | Réponses « réservé » | Réponses « rejoué » | Réponses « complet » |
|---|---:|---:|---:|---:|---:|---:|
${channels.map((ch) => { const c = perChannel[ch]; return `| ${label[ch]} | ${c.requests} | ${c.replays} | **${c.seats_sold}** | ${c.responses_reserved} | ${c.responses_replayed} | ${c.responses_sold_out} |` }).join('\n')}
| **Total** | ${results.length} | ${replays.length} | **${active.length}** | ${results.filter((r) => r.outcome === 'reserved').length} | ${results.filter((r) => r.outcome === 'served_replayed').length} | ${results.filter((r) => r.outcome === 'sold_out').length} |

## Vérifications

| Vérification | Valeur | Statut |
|---|---|---|
${checks.map(([name, ok, value]) => `| ${name} | ${value} | ${ok ? 'OK' : 'ÉCHEC'} |`).join('\n')}

## Après la rafale

- Renvois tardifs (réponse perdue) : ${summary.late_replays.same_reservation}/${summary.late_replays.sent} ont reçu la réservation d'origine, aucune place en plus.
- Confirmation des ${confirmedCount} places puis génération asynchrone de ${ticketsReady} billets en ${summary.tickets.duration_ms} ms.
- Le partage entre canaux dépend de l'ordre d'arrivée et varie d'une exécution à l'autre ; le total est toujours ${CAPACITY}.
`

mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
writeFileSync(new URL('./results/results.json', import.meta.url), JSON.stringify(summary, null, 2))
writeFileSync(new URL('./results/results.md', import.meta.url), md)
console.log('\n' + md)
process.exit(passed ? 0 : 1)
