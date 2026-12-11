import { useEffect, useState } from 'react'
import { supabase, errorText, fmtDate } from './supabase.js'

// Notifie "Mes billets" qu'une réservation vient d'être créée.
export const notifyReservations = () => window.dispatchEvent(new Event('reservations-changed'))

const toLocalInput = (iso) => {
  const d = new Date(iso)
  return new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 16)
}

function EventForm({ initial, onDone }) {
  const [f, setF] = useState(initial
    ? { title: initial.title, starts_at: toLocalInput(initial.starts_at), venue: initial.venue, capacity: initial.capacity }
    : { title: '', starts_at: '', venue: '', capacity: 50 })
  const [error, setError] = useState('')
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })

  async function submit(e) {
    e.preventDefault()
    const row = { ...f, starts_at: new Date(f.starts_at).toISOString(), capacity: Number(f.capacity) }
    // organizer_id n'est pas envoyé : la base le fixe à auth.uid() ; la RLS refuse
    // la modification d'un événement qui ne vous appartient pas.
    const { error } = initial
      ? await supabase.from('events').update(row).eq('id', initial.id)
      : await supabase.from('events').insert(row)
    if (error) return setError(errorText(error))
    setError('')
    onDone?.()
    if (!initial) setF({ title: '', starts_at: '', venue: '', capacity: 50 })
  }

  return (
    <form onSubmit={submit}>
      <input placeholder="Titre" value={f.title} onChange={set('title')} required />
      <input type="datetime-local" value={f.starts_at} onChange={set('starts_at')} required />
      <input placeholder="Lieu" value={f.venue} onChange={set('venue')} required />
      <input type="number" min="1" style={{ width: '5em' }} value={f.capacity} onChange={set('capacity')} required />
      <button type="submit">{initial ? 'Enregistrer' : 'Créer l\'événement'}</button>
      {onDone && initial && <button type="button" onClick={onDone}>Fermer</button>}
      {error && <span className="err"> {error}</span>}
    </form>
  )
}

// Organisateur : ventes par canal et liste des réservations de SON événement
// (la RLS ne lui renvoie rien d'autre).
function OrganizerPanel({ event }) {
  const [sales, setSales] = useState([])
  const [rows, setRows] = useState([])

  async function load() {
    const [{ data: s }, { data: r }] = await Promise.all([
      supabase.rpc('sales_by_channel', { p_event_id: event.id }),
      supabase.from('reservations').select('id, channel_id, status, user_id, created_at, expires_at')
        .eq('event_id', event.id).order('created_at', { ascending: false }),
    ])
    setSales(s ?? [])
    setRows(r ?? [])
  }
  // Rechargement à chaque variation du stock (reçue en temps réel) ou confirmation
  useEffect(() => { load() }, [event.id, event.seats_taken])

  return (
    <div style={{ background: '#f6f6f6', padding: '.5rem' }}>
      <strong>Ventes par canal</strong> <button onClick={load}>Rafraîchir</button>
      <table>
        <thead><tr><th>Canal</th><th>En attente</th><th>Confirmées</th><th>Annulées</th><th>Expirées</th></tr></thead>
        <tbody>
          {sales.map((s) => (
            <tr key={s.channel_id}><td>{s.channel_name}</td><td>{s.pending}</td><td>{s.confirmed}</td><td>{s.cancelled}</td><td>{s.expired}</td></tr>
          ))}
        </tbody>
      </table>
      <strong>Réservations ({rows.length})</strong>
      <table>
        <thead><tr><th>Date</th><th>Canal</th><th>Statut</th><th>Participant</th></tr></thead>
        <tbody>
          {rows.slice(0, 50).map((r) => (
            <tr key={r.id}>
              <td>{fmtDate(r.created_at)}</td><td>{r.channel_id}</td><td>{r.status}</td>
              <td className="muted">{r.user_id ? r.user_id.slice(0, 8) : '(revendeur)'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > 50 && <p className="muted">50 plus récentes affichées.</p>}
    </div>
  )
}

export default function Events({ userId, role }) {
  const [events, setEvents] = useState([])
  const [open, setOpen] = useState({})   // id -> 'edit' | 'sales'
  const [msg, setMsg] = useState({})     // id -> message

  useEffect(() => {
    supabase.from('events').select('*').gte('starts_at', new Date().toISOString()).order('starts_at')
      .then(({ data }) => setEvents(data ?? []))

    // Temps réel : toute modification d'un événement (dont seats_taken, modifié
    // par les réservations des trois canaux) est poussée par Supabase Realtime.
    const channel = supabase.channel('events-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'events' }, ({ eventType, new: row, old }) => {
        setEvents((list) => {
          if (eventType === 'DELETE') return list.filter((e) => e.id !== old.id)
          const others = list.filter((e) => e.id !== row.id)
          return [...others, row].sort((a, b) => a.starts_at.localeCompare(b.starts_at))
        })
      })
      .subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [])

  async function book(ev) {
    // Clé d'idempotence générée par le navigateur : un double clic ou un renvoi
    // réseau ne réserve pas deux places.
    const { error } = await supabase.rpc('book_seat', { p_event_id: ev.id, p_idempotency_key: crypto.randomUUID() })
    setMsg({ ...msg, [ev.id]: error ? errorText(error) : 'Place réservée : confirmez-la sous 10 minutes dans « Mes billets ».' })
    if (!error) notifyReservations()
  }
  const toggle = (id, what) => setOpen({ ...open, [id]: open[id] === what ? null : what })

  return (
    <section>
      {role === 'organizer' && (
        <fieldset><legend>Nouvel événement</legend><EventForm /></fieldset>
      )}
      <h2>Événements à venir</h2>
      <table>
        <thead><tr><th>Événement</th><th>Date</th><th>Lieu</th><th>Places restantes</th><th></th></tr></thead>
        <tbody>
          {events.map((ev) => {
            const mine = ev.organizer_id === userId
            return [
              <tr key={ev.id}>
                <td>{ev.title}{mine && <span className="muted"> (mon événement)</span>}</td>
                <td>{fmtDate(ev.starts_at)}</td>
                <td>{ev.venue}</td>
                <td><strong>{ev.capacity - ev.seats_taken}</strong> / {ev.capacity}</td>
                <td>
                  {role === 'participant' && (
                    <button disabled={ev.capacity - ev.seats_taken <= 0} onClick={() => book(ev)}>Réserver</button>
                  )}
                  {mine && <>
                    <button onClick={() => toggle(ev.id, 'edit')}>Modifier</button>
                    <button onClick={() => toggle(ev.id, 'sales')}>Réservations</button>
                  </>}
                  {msg[ev.id] && <div className="muted">{msg[ev.id]}</div>}
                </td>
              </tr>,
              open[ev.id] && (
                <tr key={ev.id + '-panel'}><td colSpan={5}>
                  {open[ev.id] === 'edit'
                    ? <EventForm initial={ev} onDone={() => toggle(ev.id, 'edit')} />
                    : <OrganizerPanel event={ev} />}
                </td></tr>
              ),
            ]
          })}
        </tbody>
      </table>
      {events.length === 0 && <p className="muted">Aucun événement à venir.</p>}
    </section>
  )
}
