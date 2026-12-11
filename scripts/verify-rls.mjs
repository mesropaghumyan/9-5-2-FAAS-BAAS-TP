// Vérification du cloisonnement (RLS) : chaque test tente un accès interdit avec un
// vrai compte utilisateur (clé anon + JWT, exactement comme le navigateur) et vérifie
// que la base le refuse. La clé service_role ne sert qu'à préparer des données.
// Usage : npm run verify:rls   (après ./scripts/setup-secrets.sh)
import { createClient } from '@supabase/supabase-js'

const { SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY } = process.env
const opts = { auth: { persistSession: false, autoRefreshToken: false } }
const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, opts)
const anonClient = () => createClient(SUPABASE_URL, SUPABASE_ANON_KEY, opts)

const results = []
function check(name, ok, detail = '') {
  results.push({ ok: !!ok })
  console.log(`${ok ? 'OK  ' : 'FAIL'}  ${name}${detail && !ok ? `  -> ${detail}` : ''}`)
}
const refused = ({ data, error }) => !!error || (Array.isArray(data) && data.length === 0) || data === null

const run = Date.now()
async function signUp(label, role) {
  const client = anonClient()
  const email = `${label}.${run}@rls.test`
  const { data, error } = await client.auth.signUp({
    email, password: 'Rls-test-123!', options: { data: { role } },
  })
  if (error) throw new Error(`signUp ${label}: ${error.message}`)
  return { client, id: data.user.id, email }
}

console.log('== Comptes de test')
const orgA = await signUp('orga-a', 'organizer')
const orgB = await signUp('orga-b', 'organizer')
const p1 = await signUp('part-1', 'participant')
const p2 = await signUp('part-2', 'participant')
const intruder = await signUp('intrus', 'admin') // rôle hors liste

console.log('\n== Authentification et rôles')
const roleOf = async (u) => (await u.client.from('profiles').select('role').eq('id', u.id).single()).data?.role
check('le rôle choisi à l\'inscription est enregistré (organisateur)', (await roleOf(orgA)) === 'organizer')
check('le rôle choisi à l\'inscription est enregistré (participant)', (await roleOf(p1)) === 'participant')
check('un rôle hors liste ("admin") donne participant', (await roleOf(intruder)) === 'participant')

const upd = await p1.client.from('profiles').update({ role: 'organizer' }).eq('id', p1.id).select()
check('un participant ne peut pas modifier son rôle dans profiles', refused(upd) && (await roleOf(p1)) === 'participant', JSON.stringify(upd))

await p1.client.auth.updateUser({ data: { role: 'organizer' } }) // user_metadata modifiable par l'utilisateur…
const { data: refreshed } = await p1.client.auth.refreshSession()
check('modifier user_metadata.role ne change pas le rôle effectif',
  refreshed.user?.user_metadata?.role === 'organizer' && (await roleOf(p1)) === 'participant')

console.log('\n== Événements')
const anonEvents = await anonClient().from('events').select('*')
check('un visiteur non connecté ne lit pas les événements', refused(anonEvents))

const future = new Date(Date.now() + 7 * 864e5).toISOString()
const pInsert = await p1.client.from('events').insert({ title: 'Pirate', starts_at: future, venue: 'X', capacity: 10 }).select()
check('un participant ne peut pas créer d\'événement (même avec user_metadata.role=organizer)', refused(pInsert))

const { data: evA, error: evAErr } = await orgA.client.from('events')
  .insert({ title: 'Concert A', starts_at: future, venue: 'Salle A', capacity: 50 }).select().single()
check('un organisateur crée son événement', evA && evA.organizer_id === orgA.id, evAErr?.message)
const { data: evB } = await orgB.client.from('events')
  .insert({ title: 'Atelier B', starts_at: future, venue: 'Salle B', capacity: 20 }).select().single()

const spoof = await orgA.client.from('events')
  .insert({ title: 'Usurpé', starts_at: future, venue: 'X', capacity: 5, organizer_id: orgB.id }).select()
check('un organisateur ne peut pas créer un événement au nom d\'un autre', refused(spoof))

const crossUpd = await orgB.client.from('events').update({ title: 'Piraté' }).eq('id', evA.id).select()
const { data: evAAfter } = await admin.from('events').select('title').eq('id', evA.id).single()
check('un organisateur ne modifie pas l\'événement d\'un autre', refused(crossUpd) && evAAfter.title === 'Concert A')

const seatsUpd = await orgA.client.from('events').update({ seats_taken: 0 }).eq('id', evA.id).select()
check('personne ne peut modifier seats_taken directement (même le propriétaire)', refused(seatsUpd))

const pUpd = await p1.client.from('events').update({ capacity: 999 }).eq('id', evA.id).select()
check('un participant ne modifie pas un événement', refused(pUpd))

const del = await orgB.client.from('events').delete().eq('id', evA.id).select()
check('un organisateur ne supprime pas l\'événement d\'un autre', refused(del))

const { data: ownUpd } = await orgA.client.from('events').update({ venue: 'Salle A bis' }).eq('id', evA.id).select()
check('le propriétaire modifie son événement', ownUpd?.[0]?.venue === 'Salle A bis')

console.log('\n== Profils et canaux')
const { data: profilesSeen } = await p1.client.from('profiles').select('id')
check('un utilisateur ne voit que son propre profil', profilesSeen?.length === 1 && profilesSeen[0].id === p1.id)
const hashRead = await p1.client.from('channels').select('api_key_hash')
check('l\'empreinte des clés revendeurs est illisible', refused(hashRead))

console.log('\n== Réservations (RPC)')
const b1 = await p1.client.rpc('book_seat', { p_event_id: evA.id })
const b2 = await p2.client.rpc('book_seat', { p_event_id: evB.id })
check('un participant réserve via la RPC (canal web imposé)', b1.data?.channel_id === 'web' && b2.data?.status === 'pending', b1.error?.message)
// Une vente revendeur sur l'événement A (préparée avec la clé service, comme le fait reseller-api)
const b3 = await admin.rpc('reseller_reserve', { p_channel_id: 'reseller_a', p_event_id: evA.id, p_idempotency_key: `rls-${run}` })
const res = [b1.data, b2.data, b3.data]
const [resP1] = res

check('une seule réservation active par participant et par événement',
  (await p1.client.rpc('book_seat', { p_event_id: evA.id })).error?.message === 'already_booked')
check('un organisateur ne peut pas réserver', !!(await orgA.client.rpc('book_seat', { p_event_id: evB.id })).error)
check('un visiteur non connecté ne peut pas réserver', !!(await anonClient().rpc('book_seat', { p_event_id: evA.id })).error)
check('un utilisateur ne peut pas appeler l\'API revendeur (réserver au nom d\'un canal)',
  !!(await p1.client.rpc('reseller_reserve', { p_channel_id: 'reseller_a', p_event_id: evB.id, p_idempotency_key: `x-${run}` })).error)
check('le cœur SQL (schéma private) n\'est pas exposé par l\'API',
  !!(await p1.client.schema('private').rpc('reserve_seat', { p_event_id: evB.id, p_channel_id: 'web', p_idempotency_key: `y-${run}`, p_user_id: p1.id })).error)
check('un participant ne peut pas annuler la réservation d\'un autre',
  !!(await p2.client.rpc('cancel_reservation', { p_reservation_id: resP1.id })).error)
check('un participant ne peut pas confirmer la réservation d\'un autre',
  !!(await p2.client.rpc('confirm_reservation', { p_reservation_id: resP1.id })).error)
const sales = await orgA.client.rpc('sales_by_channel', { p_event_id: evA.id })
const byCh = Object.fromEntries((sales.data ?? []).map((s) => [s.channel_id, s.pending]))
check('l\'organisateur voit les ventes de son événement par canal', byCh.web === 1 && byCh.reseller_a === 1, sales.error?.message)
check('un autre organisateur ne voit pas ces ventes', !!(await orgB.client.rpc('sales_by_channel', { p_event_id: evA.id })).error)
check('un participant ne voit pas les ventes par canal', !!(await p1.client.rpc('sales_by_channel', { p_event_id: evA.id })).error)

const capDown = await orgA.client.from('events').update({ capacity: 1 }).eq('id', evA.id).select()
check('la capacité ne peut pas descendre sous les places déjà prises (2 ici)', !!capDown.error, JSON.stringify(capDown.data))

const exp = new Date(Date.now() + 6e5).toISOString()
const mk = (event_id, user_id, channel_id) => ({ event_id, user_id, channel_id, idempotency_key: crypto.randomUUID(), expires_at: exp })

const ids = async (u) => ((await u.client.from('reservations').select('id')).data ?? []).map((r) => r.id).sort()
const sameSet = (a, b) => JSON.stringify(a) === JSON.stringify([...b].sort())
check('participant 1 ne voit que sa réservation', sameSet(await ids(p1), [res[0].id]))
check('participant 2 ne voit que sa réservation', sameSet(await ids(p2), [res[1].id]))
check('organisateur A voit toutes les réservations de son événement (tous canaux) et seulement celles-là',
  sameSet(await ids(orgA), [res[0].id, res[2].id]))
check('organisateur B ne voit que les réservations de son événement', sameSet(await ids(orgB), [res[1].id]))

const directIns = await p1.client.from('reservations').insert(mk(evB.id, p1.id, 'web')).select()
check('un participant ne peut pas écrire directement dans reservations', refused(directIns))
const statusUpd = await p1.client.from('reservations').update({ status: 'confirmed' }).eq('id', resP1.id).select()
check('un participant ne peut pas changer lui-même le statut de sa réservation', refused(statusUpd))

console.log('\n== Billets et Storage')
await admin.from('reservations').update({ status: 'confirmed', confirmed_at: new Date().toISOString() }).eq('id', resP1.id)
const path = `${p1.id}/${resP1.id}.png`
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const { error: upErr } = await admin.storage.from('tickets').upload(path, png, { contentType: 'image/png', upsert: true })
if (upErr) throw upErr
// Test de cloisonnement : on n'attend pas le webhook de la phase 3. Ce billet est
// inséré à la main pour la réservation de p1.
await admin.from('tickets').upsert({ reservation_id: resP1.id, status: 'ready', qr_path: path }, { onConflict: 'reservation_id' })

const t1 = await p1.client.from('tickets').select('id')
const t2 = await p2.client.from('tickets').select('id')
const tOrg = await orgA.client.from('tickets').select('id')
check('le titulaire voit son billet', t1.data?.length === 1)
check('un autre participant ne voit pas le billet', refused(t2))
check('l\'organisateur ne voit pas les billets (seul le titulaire y a accès)', refused(tOrg))

const dl1 = await p1.client.storage.from('tickets').download(path)
const dl2 = await p2.client.storage.from('tickets').download(path)
const signed2 = await p2.client.storage.from('tickets').createSignedUrl(path, 60)
check('le titulaire télécharge son QR code', !dl1.error && dl1.data?.size > 0, dl1.error?.message)
check('un autre utilisateur ne peut ni télécharger ni signer l\'URL du QR code', !!dl2.error && !!signed2.error)
const up2 = await p2.client.storage.from('tickets').upload(`${p2.id}/fake.png`, png, { contentType: 'image/png' })
check('un utilisateur ne peut pas déposer de fichier dans le bucket tickets', !!up2.error)

// ---------------------------------------------------------------------------
const failed = results.filter((r) => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} vérifications réussies`)
process.exit(failed ? 1 : 0)
