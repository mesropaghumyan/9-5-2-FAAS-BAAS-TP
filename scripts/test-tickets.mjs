// Test des billets asynchrones : confirmation -> trigger -> pg_net -> OpenFaaS
// -> QR code dans Storage -> billet 'ready'. Vérifie aussi l'idempotence : des
// déclenchements multiples (simultanés ou répétés) donnent 1 billet et 1 fichier.
// Usage : npm run test:tickets
import { createClient } from '@supabase/supabase-js'

const { SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, OPENFAAS_URL, WEBHOOK_SECRET, RESELLER_A_API_KEY } = process.env
const opts = { auth: { persistSession: false, autoRefreshToken: false } }
const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, opts)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'OK  ' : 'FAIL'}  ${name}${!ok && detail ? `  -> ${detail}` : ''}`)
}

const run = Date.now()
async function user(label, role) {
  const email = `${label}.${run}@tickets.test`
  const password = 'Tickets-test-123!'
  const { error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { role } })
  if (error) throw error
  const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, opts)
  const { data } = await client.auth.signInWithPassword({ email, password })
  return { client, id: data.user.id }
}
const trigger = (reservation_id, { async = true, secret = WEBHOOK_SECRET } = {}) =>
  fetch(`${OPENFAAS_URL}/${async ? 'async-function' : 'function'}/ticket-generator`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': secret },
    body: JSON.stringify({ reservation_id }),
  })
async function waitReady(reservation_id, timeoutMs = 30_000) {
  for (const t0 = Date.now(); Date.now() - t0 < timeoutMs; await sleep(300)) {
    const { data } = await admin.from('tickets').select('*').eq('reservation_id', reservation_id)
    if (data?.[0]?.status === 'ready') return { ticket: data[0], ms: Date.now() - t0 }
  }
  return { ticket: null }
}
const countTickets = async (reservation_id) =>
  (await admin.from('tickets').select('id').eq('reservation_id', reservation_id)).data.length
const countFiles = async (folder, reservation_id) =>
  ((await admin.storage.from('tickets').list(folder)).data ?? []).filter((f) => f.name.startsWith(reservation_id)).length

const org = await user('orga', 'organizer')
const p1 = await user('part-1', 'participant')
const p2 = await user('part-2', 'participant')
const { data: ev } = await org.client.from('events')
  .insert({ title: 'Concert billets', starts_at: new Date(Date.now() + 864e5).toISOString(), venue: 'Salle', capacity: 10 })
  .select().single()

console.log('== Parcours nominal (site web)')
const { data: resv } = await p1.client.rpc('book_seat', { p_event_id: ev.id })
const { data: none } = await p1.client.from('tickets').select('id').eq('reservation_id', resv.id)
check('pas de billet tant que la réservation est seulement pending', none.length === 0)
await p1.client.rpc('confirm_reservation', { p_reservation_id: resv.id })
const { data: gen } = await p1.client.from('tickets').select('status').eq('reservation_id', resv.id).single()
check('à la confirmation, le billet existe aussitôt en "generating"', gen?.status === 'generating', JSON.stringify(gen))
const { ticket, ms } = await waitReady(resv.id)
check(`le billet passe à "ready" de façon asynchrone (${ms} ms)`, !!ticket)
check('le QR code est rangé dans le dossier du titulaire', ticket?.qr_path === `${p1.id}/${resv.id}.png`)
const dl = await p1.client.storage.from('tickets').download(ticket.qr_path)
const bytes = dl.data ? Buffer.from(await dl.data.arrayBuffer()) : Buffer.alloc(0)
check('le titulaire télécharge un PNG valide', bytes.subarray(1, 4).toString() === 'PNG')
check('un autre participant ne peut pas le télécharger', !!(await p2.client.storage.from('tickets').download(ticket.qr_path)).error)

console.log('\n== Idempotence : même déclenchement reçu plusieurs fois')
const again = await Promise.all([trigger(resv.id), trigger(resv.id), trigger(resv.id, { async: false })])
check('3 déclenchements supplémentaires acceptés (202, 202, 200)', again.map((r) => r.status).join() === '202,202,200')
const syncBody = await again[2].json()
check('la fonction détecte le billet déjà prêt et ne fait rien', syncBody.skipped === true)
await sleep(2000)
check('toujours 1 billet et 1 fichier', (await countTickets(resv.id)) === 1 && (await countFiles(p1.id, resv.id)) === 1)

// Doublons pendant la génération : on confirme puis on tire 5 déclenchements en
// parallèle tout de suite, avant que le premier ait fini.
const { data: resv2 } = await p2.client.rpc('book_seat', { p_event_id: ev.id })
await p2.client.rpc('confirm_reservation', { p_reservation_id: resv2.id })
const burst = await Promise.all(Array.from({ length: 5 }, () => trigger(resv2.id)))
check('5 déclenchements concurrents pendant la génération acceptés', burst.every((r) => r.status === 202))
const r2 = await waitReady(resv2.id)
await sleep(3000)
check('billet prêt, et toujours 1 billet et 1 fichier', !!r2.ticket && (await countTickets(resv2.id)) === 1 && (await countFiles(p2.id, resv2.id)) === 1)
check('reconfirmer ne crée pas de second billet',
  (await p2.client.rpc('confirm_reservation', { p_reservation_id: resv2.id })).data?.replayed === true && (await countTickets(resv2.id)) === 1)

console.log('\n== Sécurité du webhook')
const bad = await trigger(resv.id, { async: false, secret: 'mauvais-secret' })
check('un appel sans le bon secret est refusé (401)', bad.status === 401)

console.log('\n== Canal revendeur')
const api = `${OPENFAAS_URL}/function/reseller-api/reservations`
const h = { 'X-API-Key': RESELLER_A_API_KEY, 'Content-Type': 'application/json' }
const rr = await (await fetch(api, { method: 'POST', headers: { ...h, 'Idempotency-Key': `tk-${run}` }, body: JSON.stringify({ event_id: ev.id }) })).json()
await fetch(`${api}/${rr.id}/confirm`, { method: 'POST', headers: h })
const r3 = await waitReady(rr.id)
check('une vente revendeur confirmée produit aussi un billet', r3.ticket?.qr_path === `reseller_a/${rr.id}.png`)
const detail = await (await fetch(`${api}/${rr.id}`, { headers: h })).json()
const img = await fetch(detail.ticket_url)
check('le revendeur obtient une URL signée vers son billet', img.ok && img.headers.get('content-type') === 'image/png')

console.log(failed ? `\n${failed} échec(s)` : '\nTous les tests billets sont passés')
process.exit(failed ? 1 : 0)
