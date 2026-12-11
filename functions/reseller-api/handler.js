'use strict'
// API des revendeurs partenaires (fonction OpenFaaS synchrone).
//
// Un revendeur n'accède jamais à la base : il s'authentifie ici par sa clé
// (en-tête X-API-Key). On calcule son empreinte SHA-256 et on cherche le canal
// correspondant ; c'est cette fonction, et non le revendeur, qui fixe le canal
// passé aux fonctions SQL. La base est appelée via l'API REST standard (PostgREST)
// avec la clé service_role, montée comme secret OpenFaaS (jamais dans l'image).
//
// Routes :
//   POST /reservations                 { "event_id": "…" } + en-tête Idempotency-Key
//   POST /reservations/:id/confirm
//   GET  /reservations[?event_id=…]    ventes du canal uniquement
//   GET  /reservations/:id             + URL signée du billet quand il est prêt
const crypto = require('crypto')
const fs = require('fs')

const SUPABASE_URL = process.env.SUPABASE_URL
// URL donnée aux clients (les URL signées doivent être joignables hors du cluster)
const PUBLIC_URL = process.env.SUPABASE_PUBLIC_URL || SUPABASE_URL
const SERVICE_KEY = fs.readFileSync('/var/openfaas/secrets/supabase-service-role-key', 'utf8').trim()
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Code d'erreur SQL (message levé par les fonctions) -> statut HTTP
const ERRORS = {
  event_not_found: 404, reservation_not_found: 404,
  sold_out: 409, already_booked: 409, event_started: 409,
  reservation_expired: 409, reservation_cancelled: 409,
  idempotency_key_conflict: 422, invalid_idempotency_key: 400, invalid_channel: 403,
}

async function db(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${SUPABASE_URL}${path}`, {
    method,
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    const code = data?.message
    const err = new Error(code || `HTTP ${res.status}`)
    err.status = ERRORS[code] || 500
    throw err
  }
  return data
}
const rpc = (fn, args) => db(`/rest/v1/rpc/${fn}`, { method: 'POST', body: args })

// Authentification : empreinte de la clé -> canal (cache 60 s pour ne pas
// interroger la base à chaque requête lors des pointes de trafic).
const cache = new Map()
async function channelFor(apiKey) {
  if (!apiKey) return null
  const hash = crypto.createHash('sha256').update(apiKey).digest('hex')
  const hit = cache.get(hash)
  if (hit && hit.until > Date.now()) return hit.channel
  const rows = await db(`/rest/v1/channels?select=id&api_key_hash=eq.${hash}`)
  const channel = rows[0]?.id && rows[0].id !== 'web' ? rows[0].id : null
  cache.set(hash, { channel, until: Date.now() + 60_000 })
  return channel
}

const SELECT = 'id,event_id,channel_id,status,expires_at,confirmed_at,created_at,tickets(status,qr_path)'
function present(r) {
  const { tickets, ...rest } = r
  return { ...rest, ticket_status: tickets?.status ?? null }
}

async function route(event, channel) {
  const parts = event.path.split('/').filter(Boolean) // ex. ['reservations', ':id', 'confirm']
  if (parts[0] !== 'reservations') return [404, { error: 'not_found' }]
  const id = parts[1]
  if (id && !UUID.test(id)) return [404, { error: 'reservation_not_found' }]

  if (event.method === 'POST' && parts.length === 1) {
    const key = event.headers['idempotency-key']
    const eventId = event.body?.event_id
    if (!key) return [400, { error: 'idempotency_key_required' }]
    if (!eventId || !UUID.test(eventId)) return [400, { error: 'event_id_required' }]
    const r = await rpc('reseller_reserve', { p_channel_id: channel, p_event_id: eventId, p_idempotency_key: key })
    // 201 à la création, 200 quand la même demande est rejouée (même réservation)
    return [r.replayed ? 200 : 201, r]
  }

  if (event.method === 'POST' && parts.length === 3 && parts[2] === 'confirm') {
    const r = await rpc('reseller_confirm', { p_channel_id: channel, p_reservation_id: id })
    return [200, r]
  }

  if (event.method === 'GET' && parts.length === 1) {
    let q = `/rest/v1/reservations?select=${SELECT}&channel_id=eq.${channel}&order=created_at.desc`
    const eventId = event.query?.event_id
    if (eventId) {
      if (!UUID.test(eventId)) return [400, { error: 'invalid_event_id' }]
      q += `&event_id=eq.${eventId}`
    }
    return [200, (await db(q)).map(present)]
  }

  if (event.method === 'GET' && parts.length === 2) {
    const rows = await db(`/rest/v1/reservations?select=${SELECT}&id=eq.${id}&channel_id=eq.${channel}`)
    if (!rows.length) return [404, { error: 'reservation_not_found' }]
    const out = present(rows[0])
    const qr = rows[0].tickets?.status === 'ready' && rows[0].tickets.qr_path
    if (qr) {
      const s = await db(`/storage/v1/object/sign/tickets/${qr}`, { method: 'POST', body: { expiresIn: 3600 } })
      out.ticket_url = `${PUBLIC_URL}/storage/v1${s.signedURL}`
    }
    return [200, out]
  }

  return [405, { error: 'method_not_allowed' }]
}

module.exports = async (event, context) => {
  try {
    const channel = await channelFor(event.headers['x-api-key'])
    if (!channel) return context.status(401).succeed({ error: 'invalid_api_key' })
    const [status, body] = await route(event, channel)
    return context.status(status).headers({ 'Content-Type': 'application/json' }).succeed(body)
  } catch (e) {
    if (!e.status || e.status >= 500) console.error('reseller-api error:', e.message)
    return context.status(e.status || 500).succeed({ error: e.status ? e.message : 'internal_error' })
  }
}
