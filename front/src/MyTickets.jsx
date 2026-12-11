import { useEffect, useState } from 'react'
import { supabase, errorText, fmtDate } from './supabase.js'

function Countdown({ until, onExpire }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t) }, [])
  const left = Math.max(0, new Date(until).getTime() - now)
  useEffect(() => { if (left === 0) onExpire?.() }, [left === 0])
  const m = Math.floor(left / 60000), s = Math.floor((left % 60000) / 1000)
  return <span>{m}:{String(s).padStart(2, '0')}</span>
}

// QR code : bucket privé, accessible via une URL signée de courte durée que seul
// le titulaire peut obtenir (règle Storage sur le dossier {auth.uid()}).
function QrCode({ path }) {
  const [url, setUrl] = useState(null)
  useEffect(() => {
    supabase.storage.from('tickets').createSignedUrl(path, 300).then(({ data }) => setUrl(data?.signedUrl))
  }, [path])
  return url ? <img src={url} alt="QR code du billet" width={140} /> : null
}

export default function MyTickets({ userId }) {
  const [rows, setRows] = useState([])
  const [error, setError] = useState('')

  async function load() {
    const { data } = await supabase.from('reservations')
      .select('id, status, expires_at, created_at, events(title, starts_at, venue), tickets(status, qr_path)')
      .eq('user_id', userId).order('created_at', { ascending: false })
    setRows(data ?? [])
  }

  useEffect(() => {
    load()
    window.addEventListener('reservations-changed', load)
    // Temps réel : le billet passe de "generating" à "ready" sans recharger
    // (la RLS fait que seuls nos propres billets nous sont diffusés).
    const channel = supabase.channel('my-tickets')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tickets' }, load)
      .subscribe()
    return () => { window.removeEventListener('reservations-changed', load); supabase.removeChannel(channel) }
  }, [userId])

  async function act(fn, id) {
    const { error } = await supabase.rpc(fn, { p_reservation_id: id })
    setError(error ? errorText(error) : '')
    load()
  }

  return (
    <section>
      <h2>Mes billets</h2>
      {error && <p className="err">{error}</p>}
      <table>
        <thead><tr><th>Événement</th><th>Réservation</th><th>Billet</th><th></th></tr></thead>
        <tbody>
          {rows.map((r) => {
            const expired = r.status === 'pending' && new Date(r.expires_at) <= new Date()
            return (
              <tr key={r.id}>
                <td>{r.events.title}<div className="muted">{fmtDate(r.events.starts_at)} – {r.events.venue}</div></td>
                <td>
                  {r.status === 'pending' && !expired && <>À confirmer avant <Countdown until={r.expires_at} onExpire={load} /></>}
                  {(r.status === 'expired' || expired) && 'Expirée (place remise en vente)'}
                  {r.status === 'confirmed' && 'Confirmée'}
                  {r.status === 'cancelled' && 'Annulée'}
                </td>
                <td>
                  {r.status === 'confirmed' && r.tickets?.status === 'generating' && 'En cours de génération…'}
                  {r.status === 'confirmed' && r.tickets?.status === 'ready' && <>Prêt<br /><QrCode path={r.tickets.qr_path} /></>}
                </td>
                <td>
                  {r.status === 'pending' && !expired && <button onClick={() => act('confirm_reservation', r.id)}>Confirmer</button>}
                  {(r.status === 'confirmed' || (r.status === 'pending' && !expired)) &&
                    <button onClick={() => act('cancel_reservation', r.id)}>Annuler</button>}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {rows.length === 0 && <p className="muted">Aucune réservation.</p>}
    </section>
  )
}
