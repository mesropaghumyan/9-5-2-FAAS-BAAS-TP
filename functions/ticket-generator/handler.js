'use strict'
// Génération d'un billet (fonction OpenFaaS appelée en asynchrone par Postgres via pg_net).
//
// Idempotence : un même déclenchement peut arriver plusieurs fois (relance du
// cron, double livraison). Garanties :
//   - un seul billet par réservation : contrainte UNIQUE(reservation_id) en base ;
//   - un seul fichier : chemin déterministe {titulaire}/{reservation_id}.png en upsert ;
//   - si le billet est déjà 'ready', on sort sans rien faire ;
//   - le passage à 'ready' est conditionnel (status=eq.generating).
const crypto = require('crypto')
const fs = require('fs')
const QRCode = require('qrcode')

const SUPABASE_URL = process.env.SUPABASE_URL
const readSecret = (name) => fs.readFileSync(`/var/openfaas/secrets/${name}`, 'utf8').trim()
const SERVICE_KEY = readSecret('supabase-service-role-key')
const WEBHOOK_SECRET = readSecret('ticket-webhook-secret')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const auth = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` }

function secretOk(given) {
  const a = Buffer.from(String(given || ''))
  const b = Buffer.from(WEBHOOK_SECRET)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

async function call(path, init = {}) {
  const res = await fetch(`${SUPABASE_URL}${path}`, { ...init, headers: { ...auth, ...init.headers } })
  if (!res.ok) throw new Error(`${init.method || 'GET'} ${path.split('?')[0]} -> ${res.status} ${await res.text()}`)
  return res.status === 204 ? null : res.json()
}

module.exports = async (event, context) => {
  if (!secretOk(event.headers['x-webhook-secret'])) {
    return context.status(401).succeed({ error: 'unauthorized' })
  }
  const reservationId = event.body?.reservation_id
  if (!UUID.test(reservationId || '')) return context.status(400).succeed({ error: 'reservation_id_required' })

  const rows = await call(`/rest/v1/tickets?reservation_id=eq.${reservationId}` +
    '&select=id,status,qr_path,reservations(id,user_id,channel_id,status,events(id,title,starts_at,venue))')
  const ticket = rows[0]
  if (!ticket) return context.status(404).succeed({ error: 'ticket_not_found' })
  if (ticket.status === 'ready') {
    console.log(`ticket ${ticket.id} déjà prêt : rien à faire`)
    return context.status(200).succeed({ ticket_id: ticket.id, status: 'ready', skipped: true })
  }

  const r = ticket.reservations
  const owner = r.user_id || r.channel_id // dossier du titulaire (utilisateur, ou canal revendeur)
  const path = `${owner}/${r.id}.png`
  const payload = JSON.stringify({ ticket: ticket.id, reservation: r.id, event: r.events.id })
  const png = await QRCode.toBuffer(payload, { type: 'png', width: 320, margin: 2 })

  await call(`/storage/v1/object/tickets/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'x-upsert': 'true' },
    body: png,
  })
  await call(`/rest/v1/tickets?id=eq.${ticket.id}&status=eq.generating`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify({ status: 'ready', qr_path: path, updated_at: new Date().toISOString() }),
  })
  console.log(`ticket ${ticket.id} prêt : ${path} (${r.events.title})`)
  return context.status(200).succeed({ ticket_id: ticket.id, status: 'ready', qr_path: path })
}
