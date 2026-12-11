// Test de bout en bout du front dans un vrai navigateur (Chrome headless) :
// inscription des deux rôles, création d'événement, réservation, temps réel
// (y compris une vente revendeur via l'API), confirmation, billet + QR code,
// ventes par canal, annulation.
// Prérequis : front lancé (cd front && npm run dev), Google Chrome installé.
// Usage : npm run test:e2e   (CHROME_PATH pour un autre emplacement de Chrome)
import puppeteer from 'puppeteer-core'
const { RESELLER_A_API_KEY: RESELLER_KEY, OPENFAAS_URL: OPENFAAS, SUPABASE_URL } = process.env
const SHOTS = process.env.SHOTS_DIR || (await import('os')).tmpdir()
const run = Date.now()
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
let failed = 0
const ok = (name, cond) => { if (!cond) failed++; console.log(`${cond ? "OK  " : "FAIL"}  ${name}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function setVal(page, selector, value) {
  await page.$eval(selector, (el, v) => {
    const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v)
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  }, value)
}
async function signup(role) {
  const ctx = await browser.createBrowserContext()
  const page = await ctx.newPage()
  page.on('pageerror', (e) => console.log('PAGE ERROR', e.message))
  await page.goto('http://localhost:5173')
  await page.locator('::-p-text(Pas de compte)').click()
  await setVal(page, 'input[type=email]', `${role}.${run}@e2e.test`)
  await setVal(page, 'input[type=password]', 'E2e-test-123!')
  await setVal(page, 'select', role)
  await page.locator('::-p-text(Créer le compte)').click()
  await page.waitForFunction((r) => document.body.innerText.includes(r), {}, role === 'organizer' ? '(organisateur)' : '(participant)')
  return page
}
const text = (page) => page.evaluate(() => document.body.innerText)
const waitText = (page, t, timeout = 15000) => page.waitForFunction((t) => document.body.innerText.includes(t), { timeout }, t).then(() => true, () => false)
const remaining = (page, title) => page.evaluate((title) => {
  const row = [...document.querySelectorAll('tr')].find((tr) => tr.innerText.startsWith(title))
  return row?.querySelectorAll('td')[3]?.innerText
}, title)
// Attend (10 s max) que la page affiche la valeur attendue : le temps réel est asynchrone
const waitRemaining = async (page, title, expected) => {
  for (const t0 = Date.now(); Date.now() - t0 < 10000; await sleep(200)) if ((await remaining(page, title)) === expected) return true
  return false
}

const title = `Concert E2E ${run}`
const org = await signup('organizer')
ok('organisateur : inscrit, rôle affiché', (await text(org)).includes('(organisateur)'))
await setVal(org, 'input[placeholder=Titre]', title)
await setVal(org, 'input[type=datetime-local]', '2027-03-01T20:00')
await setVal(org, 'input[placeholder=Lieu]', 'Salle des fêtes')
await setVal(org, 'input[type=number]', '3')
await org.locator('::-p-text(Créer l\'événement)').click()
ok('organisateur : événement créé et listé', await waitText(org, title))

const part = await signup('participant')
ok('participant : voit l\'événement avec 3 / 3', await waitText(part, title) && (await remaining(part, title)) === '3 / 3')
ok('participant : pas de formulaire de création', !(await text(part)).includes('Nouvel événement'))

await part.evaluate((title) => [...document.querySelectorAll('tr')].find((tr) => tr.innerText.startsWith(title)).querySelector('button').click(), title)
ok('participant : réservation en attente avec compte à rebours', await waitText(part, 'À confirmer avant'))
ok('temps réel : l\'organisateur voit 2 / 3 sans recharger', await waitRemaining(org, title, '2 / 3'))

const SR = process.env.SUPABASE_SERVICE_ROLE_KEY
const [{ id: evId }] = await (await fetch(`${SUPABASE_URL}/rest/v1/events?select=id&title=eq.${encodeURIComponent(title)}`,
  { headers: { apikey: SR, Authorization: `Bearer ${SR}` } })).json()
const rr = await fetch(`${OPENFAAS}/function/reseller-api/reservations`, {
  method: 'POST', headers: { 'X-API-Key': RESELLER_KEY, 'Idempotency-Key': `e2e-${run}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ event_id: evId }) })
ok(`revendeur A réserve via l'API (${rr.status})`, rr.status === 201)
ok("temps réel : vente revendeur visible des deux côtés (1 / 3)", (await waitRemaining(org, title, "1 / 3")) && (await waitRemaining(part, title, "1 / 3")))
await part.screenshot({ path: `${SHOTS}/1-participant-pending.png`, fullPage: true })

await part.locator('::-p-text(Confirmer)').click()
const sawGenerating = await waitText(part, 'génération', 3000)
const ready = await waitText(part, 'Prêt', 20000)
ok(`billet : "en cours de génération" vu=${sawGenerating}, puis "Prêt" sans recharger`, ready)
const qrLoaded = await part.waitForFunction(() => { const i = document.querySelector('img[alt^="QR"]'); return i && i.complete && i.naturalWidth > 0 }, { timeout: 10000 }).then(() => true, () => false)
ok('billet : QR code affiché via URL signée', qrLoaded)
await part.screenshot({ path: `${SHOTS}/2-participant-ticket.png`, fullPage: true })

await org.evaluate((title) => [...[...document.querySelectorAll('tr')].find((tr) => tr.innerText.startsWith(title)).querySelectorAll('button')].find((b) => b.innerText === 'Réservations').click(), title)
await waitText(org, 'Ventes par canal')
await sleep(800)
const sales = await org.evaluate(() => [...document.querySelectorAll('table')][1].innerText)
ok('organisateur : ventes par canal (web 1 confirmée, revendeur A 1 en attente)', /Site de l'association\t0\t1/.test(sales) && /Revendeur A\t1\t0/.test(sales))
await org.screenshot({ path: `${SHOTS}/3-organizer-sales.png`, fullPage: true })

await part.locator('::-p-text(Annuler)').click()
ok('participant : annulation', await waitText(part, 'Annulée'))
ok("temps réel : place libérée côté organisateur (2 / 3)", await waitRemaining(org, title, "2 / 3"))

await browser.close()
console.log(`Captures d'écran : ${SHOTS}`)
process.exit(failed ? 1 : 0)
