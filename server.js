import express from 'express'
import pino from 'pino'
import QRCode from 'qrcode'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import makeWASocket, {
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  Browsers,
  DisconnectReason
} from '@whiskeysockets/baileys'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const app = express()
const logger = pino({ level: 'silent' })
const sleep = ms => new Promise(r => setTimeout(r, ms))

// كود الربط المخصص: لازم 8 خانات بالظبط (حروف A-Z وأرقام، بدون 0 و O و I و U)
const PAIR_CODE = (process.env.PAIR_CODE || 'ZAWFAN12').toUpperCase()
const MAX_ACTIVE = 15
const SESSION_TTL = 2 * 60e3

const sessions = new Map() // id -> session
const byNum = new Map()    // number -> id
const hits = new Map()     // ip -> timestamps

app.set('trust proxy', 1)
app.use(express.static(path.join(__dirname, 'public')))

function limited(ip) {
  const now = Date.now()
  const list = (hits.get(ip) || []).filter(t => now - t < 10 * 60e3)
  list.push(now)
  hits.set(ip, list)
  return list.length > 8
}
const activeCount = () => [...sessions.values()].filter(s => !s.done).length

function createSession(num) {
  const id = crypto.randomBytes(6).toString('hex')
  const s = { id, num, dir: path.join(os.tmpdir(), `zaofan-${id}`), qr: null, status: 'waiting', sock: null, done: false }
  s.timer = setTimeout(() => finish(s, 'expired'), SESSION_TTL)
  sessions.set(id, s)
  if (num) byNum.set(num, id)
  return s
}

function finish(s, status) {
  if (s.done) return
  s.done = true
  s.status = status
  clearTimeout(s.timer)
  try { s.sock?.end(undefined) } catch {}
  try { fs.rmSync(s.dir, { recursive: true, force: true }) } catch {}
  if (s.num && byNum.get(s.num) === s.id) byNum.delete(s.num)
  setTimeout(() => sessions.delete(s.id), 60e3)
}

async function connect(s) {
  const { state, saveCreds } = await useMultiFileAuthState(s.dir)
  const { version } = await fetchLatestBaileysVersion()
  const sock = makeWASocket({
    version,
    logger,
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) }
  })
  s.sock = sock
  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (s.done || s.sock !== sock) return
    if (qr && !s.num) s.qr = await QRCode.toDataURL(qr, { margin: 1, width: 300 })

    if (connection === 'open') {
      try {
        await sleep(3000)
        await saveCreds()
        const file = fs.readFileSync(path.join(s.dir, 'creds.json'))
        const jid = jidNormalizedUser(sock.user.id)
        await sock.sendMessage(jid, {
          document: file,
          mimetype: 'application/json',
          fileName: 'creds.json',
          caption: '🔥 ملف الجلسة الخاص بك من لوحة زاوفان\nلا تشاركه مع أي شخص.'
        })
        await sleep(2500)
        finish(s, 'linked')
      } catch (e) {
        console.error('send failed:', e?.message)
        finish(s, 'failed')
      }
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.restartRequired) return connect(s).catch(() => finish(s, 'failed'))
      finish(s, 'failed')
    }
  })
  return state
}

// ربط بكود
app.get('/api/pair', async (req, res) => {
  const num = String(req.query.number || '').replace(/\D/g, '')
  if (num.length < 8 || num.length > 15) return res.status(400).json({ error: 'bad_number' })
  if (limited(req.ip)) return res.status(429).json({ error: 'too_many_requests' })
  if (byNum.has(num)) return res.status(409).json({ error: 'already_running' })
  if (activeCount() >= MAX_ACTIVE) return res.status(503).json({ error: 'busy' })

  const s = createSession(num)
  try {
    await connect(s)
    await sleep(2500)
    let code
    try { code = await s.sock.requestPairingCode(num, PAIR_CODE) }
    catch { code = await s.sock.requestPairingCode(num) }
    res.json({ code })
  } catch (e) {
    console.error('pair failed:', e?.message)
    finish(s, 'failed')
    res.status(500).json({ error: 'pair_failed' })
  }
})

// ربط بـ QR
app.get('/api/qr', async (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: 'too_many_requests' })
  if (activeCount() >= MAX_ACTIVE) return res.status(503).json({ error: 'busy' })

  const s = createSession(null)
  try {
    await connect(s)
    for (let i = 0; i < 50 && !s.qr && !s.done; i++) await sleep(300)
    if (!s.qr) throw new Error('no_qr')
    res.json({ id: s.id, qr: s.qr })
  } catch (e) {
    console.error('qr failed:', e?.message)
    finish(s, 'failed')
    res.status(500).json({ error: 'qr_failed' })
  }
})

app.get('/api/qr/:id', (req, res) => {
  const s = sessions.get(req.params.id)
  if (!s) return res.json({ status: 'expired' })
  res.json({ status: s.status, qr: s.done ? null : s.qr })
})

const PORT = process.env.PORT || 3000
app.listen(PORT, () => console.log('Zaofan panel on :' + PORT))
