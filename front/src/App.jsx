import { useEffect, useState } from 'react'
import { supabase, errorText } from './supabase.js'
import Events from './Events.jsx'
import MyTickets from './MyTickets.jsx'

function AuthForm() {
  const [mode, setMode] = useState('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState('participant')
  const [error, setError] = useState('')

  async function submit(e) {
    e.preventDefault()
    setError('')
    const { error } = mode === 'login'
      ? await supabase.auth.signInWithPassword({ email, password })
      // Le rôle est transmis à l'inscription ; un trigger le recopie (valeur contrôlée)
      // dans profiles, qui fait foi ensuite et n'est pas modifiable par l'utilisateur.
      : await supabase.auth.signUp({ email, password, options: { data: { role } } })
    if (error) setError(errorText(error))
  }

  return (
    <form onSubmit={submit}>
      <h2>{mode === 'login' ? 'Connexion' : 'Inscription'}</h2>
      <input type="email" placeholder="e-mail" value={email} onChange={(e) => setEmail(e.target.value)} required />
      <input type="password" placeholder="mot de passe (6+)" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={6} />
      {mode === 'signup' && (
        <select value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="participant">Participant</option>
          <option value="organizer">Organisateur</option>
        </select>
      )}
      <button type="submit">{mode === 'login' ? 'Se connecter' : 'Créer le compte'}</button>
      <p>
        <a href="#" onClick={(e) => { e.preventDefault(); setMode(mode === 'login' ? 'signup' : 'login') }}>
          {mode === 'login' ? 'Pas de compte ? Inscription' : 'Déjà inscrit ? Connexion'}
        </a>
      </p>
      {error && <p className="err">{error}</p>}
    </form>
  )
}

export default function App() {
  const [session, setSession] = useState(null)
  const [role, setRole] = useState(null)

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session))
    const { data } = supabase.auth.onAuthStateChange((_event, s) => setSession(s))
    return () => data.subscription.unsubscribe()
  }, [])

  // Le rôle est lu dans la table profiles (jamais dans user_metadata).
  useEffect(() => {
    setRole(null)
    if (!session) return
    supabase.from('profiles').select('role').eq('id', session.user.id).single()
      .then(({ data }) => setRole(data?.role ?? null))
  }, [session?.user.id])

  return (
    <>
      <header>
        <h1>Billetterie de l'association</h1>
        {session && (
          <span>
            {session.user.email}{role && ` (${role === 'organizer' ? 'organisateur' : 'participant'})`}{' '}
            <button onClick={() => supabase.auth.signOut()}>Déconnexion</button>
          </span>
        )}
      </header>
      {!session ? <AuthForm /> : !role ? <p>Chargement…</p> : (
        <>
          <Events userId={session.user.id} role={role} />
          {role === 'participant' && <MyTickets userId={session.user.id} />}
        </>
      )}
    </>
  )
}
