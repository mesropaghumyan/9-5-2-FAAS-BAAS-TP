import { createClient } from '@supabase/supabase-js'

// Seules l'URL et la clé anon (publique) sont présentes dans le front, lues depuis
// front/.env.local (généré par scripts/setup-secrets.sh, non commité). Toute la
// sécurité repose sur la RLS et les fonctions SQL, pas sur ce code.
export const supabase = createClient(
  import.meta.env.VITE_SUPABASE_URL,
  import.meta.env.VITE_SUPABASE_ANON_KEY,
)

// Codes d'erreur levés par les fonctions SQL -> message lisible
const MESSAGES = {
  sold_out: 'Complet : plus aucune place disponible.',
  already_booked: 'Vous avez déjà une réservation pour cet événement.',
  event_started: 'Cet événement a déjà commencé.',
  reservation_expired: 'Délai de confirmation dépassé : la place a été remise en vente.',
  reservation_cancelled: 'Réservation annulée.',
  reservation_not_active: 'Cette réservation n\'est plus active.',
  participants_only: 'Seuls les participants peuvent réserver.',
  seats_within_capacity: 'La capacité ne peut pas être inférieure aux places déjà prises.',
}
export function errorText(error) {
  if (!error) return ''
  const key = Object.keys(MESSAGES).find((k) => error.message?.includes(k))
  return key ? MESSAGES[key] : error.message
}

export const fmtDate = (iso) => new Date(iso).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' })
