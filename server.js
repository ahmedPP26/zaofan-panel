import express from 'express'
import pino from 'pino'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import makeWASocket, {
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  Browsers,
  DisconnectReason
} from '@whiskeysockets/baileys'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const app = express()
const logger = pino({ level: 'silent' })
const sleep = ms => new Promise(r => setTimeout(r, ms))

const MAX_ACTIVE = 15          // أقصى عدد عمليات ربط في نفس الوقت
const SESSION_TTL = 2 * 60e3   // مهلة الربط: دقيقتين
const active = new Map()       // number -> cleanup fn
const hits = new Map()         // ip -> [timestamps]

app.set('trust proxy', 1)
app.use(express.static(path.join(__dirname, 'public')))

function limited(ip) {
  const now = Date.now()
  const list = (hits.get(ip) || []).filter(t => now - t < 10 * 60e3)
  list.push(now)
  hits.set(ip, list)
  return list.length > 5 // 5 محاولات كل 10 دقايق
}

app.get('/api/pair', async (req, res) => {
  const num = String(req.query.number || '').replace(/\D/g, '')
  if (num.length < 8 || num.length > 15) return res.status(400).json({ error: 'bad_number' })
  if (limited(req.ip)) return res.status(429).json({ error: 'too_many_requests' })
  if (active.has(num)) return res.status(409).json({ error: 'already_running' })
  if (active.size >= MAX_ACTIVE) return res.status(503).json({ error: 'busy' })

  const dir = path.join(os.tmpdir(), `zaofan-${num}-${Date.now()}`)
  let sock, done = false, replied = false

  const cleanup = () => {
    if (done) return
    done = true
    clearTimeout(timer)
    try { sock?.end(undefined) } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    active.delete(num)
  }
  const timer = setTimeout(() => {
    if (!replied) { replied = true; res.status(504).json({ error: 'timeout' }) }
    cleanup()
  }, SESSION_TTL)
  active.set(num, cleanup)

  async function connect() {
    const { state, saveCreds } = await useMultiFileAuthState(dir)
    const { version } = await fetchLatestBaileysVersion()
    sock = makeWASocket({
      version,
      logger,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) }
    })
    sock.ev.on('creds.update', saveCreds)

    sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
      if (done) return
      if (connection === 'open') {
        try {
          await sleep(3000)
          await saveCreds()
          const file = fs.readFileSync(path.join(dir, 'creds.json'))
          await sock.sendMessage(`${num}@s.whatsapp.net`, {
            document: file,
            mimetype: 'application/json',
            fileName: 'creds.json',
            caption: '🔥 ملف الجلسة الخاص بك من لوحة زاوفان\nلا تشاركه مع أي شخص.'
          })
          await sleep(2500)
        } catch (e) { console.error('send failed:', e?.message) }
        cleanup()
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode
        // بعد الربط واتساب بيطلب إعادة اتصال (515) وده طبيعي
        if (code === DisconnectReason.restartRequired) return connect().catch(cleanup)
        if (code === DisconnectReason.loggedOut) return cleanup()
      }
    })

    if (!state.creds.registered && !replied) {
      await sleep(2500)
      try {
        const code = await sock.requestPairingCode(num)
        replied = true
        res.json({ code: code?.match(/.{1,4}/g)?.join('-') || code })
      } catch (e) {
        replied = true
        res.status(500).json({ error: 'pair_failed' })
        cleanup()
      }
    }
  }

  connect().catch(e => {
    console.error('connect failed:', e?.message)
    if (!replied) { replied = true; res.status(500).json({ error: 'connect_failed' }) }
    cleanup()
  })
})

const PORT = process.env.PORT || 3000
app.listen(PORT, () => console.log('Zaofan panel on :' + PORT))
