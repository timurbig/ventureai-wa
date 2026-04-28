/**
 * VentureAI — WhatsApp Personal Account Service
 * 
 * SETUP (один раз):
 *   cd ~/Desktop/ventureai/whatsapp
 *   npm install @whiskeysockets/baileys qrcode-terminal express
 *   node wa-service.js
 * 
 * Потом открыть http://localhost:3001 и сканировать QR-код
 */

const express = require('express')
const { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys')
const QRCode = require('qrcode-terminal')
const path = require('path')
const fs = require('fs')

const app = express()
app.use(express.json())
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*')
  res.header('Access-Control-Allow-Headers', 'Content-Type')
  res.header('Access-Control-Allow-Methods', 'GET, POST, DELETE')
  if (req.method === 'OPTIONS') return res.sendStatus(200)
  next()
})

// ── State ─────────────────────────────────────────────────────────────────────
let sock = null
let currentQR = null
let isConnected = false
let phoneNumber = null
let sentCount = { today: 0, total: 0 }
const SESSION_DIR = path.join(__dirname, 'wa_session')
const LOG_FILE    = path.join(__dirname, 'wa_sent.log')

// ── Connect to WhatsApp ───────────────────────────────────────────────────────
async function connectWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR)
  const { version } = await fetchLatestBaileysVersion()

  sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: true,
    browser: ['VentureAI', 'Chrome', '120.0.0'],
    connectTimeoutMs: 60000,
    logger: { level: 'silent', trace: () => {}, debug: () => {}, info: () => {}, warn: console.warn, error: console.error, fatal: console.error, child: () => ({trace:()=>{},debug:()=>{},info:()=>{},warn:()=>{},error:()=>{},fatal:()=>{}}) },
  })

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      currentQR = qr
      isConnected = false
      console.log('\n📱 Scan QR code in VentureAI dashboard or below:\n')
      QRCode.generate(qr, { small: true })
    }

    if (connection === 'open') {
      isConnected = true
      currentQR = null
      phoneNumber = sock.user?.id?.split(':')[0] || sock.user?.id
      console.log(`\n✅ WhatsApp connected: ${phoneNumber}`)
    }

    if (connection === 'close') {
      isConnected = false
      const code = lastDisconnect?.error?.output?.statusCode
      const shouldReconnect = code !== DisconnectReason.loggedOut
      console.log(`WhatsApp disconnected (code ${code}). Reconnect: ${shouldReconnect}`)
      if (shouldReconnect) {
        setTimeout(connectWhatsApp, 3000)
      } else {
        // Logged out — clear session
        fs.rmSync(SESSION_DIR, { recursive: true, force: true })
        fs.mkdirSync(SESSION_DIR, { recursive: true })
        setTimeout(connectWhatsApp, 1000)
      }
    }
  })

  sock.ev.on('creds.update', saveCreds)

  return sock
}

// ── Format phone number ───────────────────────────────────────────────────────
function formatJID(phone) {
  // Remove all non-digits
  let num = phone.replace(/\D/g, '')
  // Ensure country code
  if (!num.startsWith('1') && !num.startsWith('7') && num.length <= 10) {
    num = '1' + num // default US
  }
  return `${num}@s.whatsapp.net`
}

// ── Log sent message ──────────────────────────────────────────────────────────
function logSent(phone, message, status) {
  const entry = JSON.stringify({ ts: new Date().toISOString(), phone, message: message.slice(0, 100), status }) + '\n'
  fs.appendFileSync(LOG_FILE, entry)
  sentCount.today++
  sentCount.total++
}

// ─────────────────────────────────────────────────────────────────────────────
// ENDPOINTS
// ─────────────────────────────────────────────────────────────────────────────

// Health / status
app.get('/health', (req, res) => {
  res.json({
    ok: true,
    connected: isConnected,
    phone: phoneNumber,
    qr_pending: !!currentQR,
    sent_today: sentCount.today,
    sent_total: sentCount.total,
    session_exists: fs.existsSync(SESSION_DIR),
  })
})

// Get QR code (for UI display)
app.get('/qr', (req, res) => {
  if (isConnected) return res.json({ connected: true, message: 'Already connected' })
  if (!currentQR)  return res.json({ qr: null, message: 'Initializing... wait 5 seconds' })
  res.json({ qr: currentQR, message: 'Scan with WhatsApp' })
})

// Send message
app.post('/send', async (req, res) => {
  const { phone, message, delay_ms } = req.body

  if (!isConnected) return res.status(503).json({ error: 'WhatsApp not connected. Scan QR first.' })
  if (!phone)       return res.status(400).json({ error: 'phone required' })
  if (!message)     return res.status(400).json({ error: 'message required' })

  // Optional delay
  if (delay_ms > 0) await new Promise(r => setTimeout(r, delay_ms))

  try {
    const jid = formatJID(phone)
    await sock.sendMessage(jid, { text: message })
    logSent(phone, message, 'sent')
    res.json({ status: 'sent', phone, jid, ts: new Date().toISOString() })
  } catch (e) {
    logSent(phone, message, `error:${e.message}`)
    res.status(500).json({ error: e.message })
  }
})

// Check if number has WhatsApp
app.post('/check', async (req, res) => {
  const { phone } = req.body
  if (!isConnected) return res.status(503).json({ error: 'Not connected' })
  if (!phone)       return res.status(400).json({ error: 'phone required' })

  try {
    const jid = formatJID(phone)
    const [result] = await sock.onWhatsApp(jid)
    res.json({ phone, has_whatsapp: !!result?.exists, jid })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Bulk send with delay
app.post('/bulk', async (req, res) => {
  const { messages, delay_min = 45000, delay_max = 120000 } = req.body
  if (!isConnected) return res.status(503).json({ error: 'Not connected' })
  if (!Array.isArray(messages)) return res.status(400).json({ error: 'messages array required' })

  const results = []

  // Start bulk in background, return immediately
  res.json({ status: 'started', count: messages.length, message: 'Sending in background with delays' })

  for (let i = 0; i < messages.length; i++) {
    const { phone, message } = messages[i]
    try {
      const jid = formatJID(phone)
      await sock.sendMessage(jid, { text: message })
      logSent(phone, message, 'sent')
      results.push({ phone, status: 'sent' })
      console.log(`✓ Sent to ${phone} (${i + 1}/${messages.length})`)
    } catch (e) {
      logSent(phone, message, `error:${e.message}`)
      results.push({ phone, status: 'error', error: e.message })
      console.error(`✗ Failed ${phone}: ${e.message}`)
    }

    // Random delay between messages
    if (i < messages.length - 1) {
      const delay = delay_min + Math.random() * (delay_max - delay_min)
      console.log(`   Waiting ${Math.round(delay/1000)}s...`)
      await new Promise(r => setTimeout(r, delay))
    }
  }

  console.log(`\n✅ Bulk done: ${results.filter(r => r.status === 'sent').length}/${messages.length} sent`)
})

// Disconnect / logout
app.post('/disconnect', async (req, res) => {
  try {
    if (sock) await sock.logout()
    isConnected = false
    phoneNumber = null
    fs.rmSync(SESSION_DIR, { recursive: true, force: true })
    fs.mkdirSync(SESSION_DIR, { recursive: true })
    res.json({ status: 'disconnected' })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Simple web UI for QR scanning
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<title>VentureAI WhatsApp</title>
<meta http-equiv="refresh" content="5">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #080810; color: #f0f0ff; font-family: -apple-system, sans-serif;
    display: flex; align-items: center; justify-content: center; min-height: 100vh; }
  .card { background: #0e0e1c; border: 1px solid #1e1e30; border-radius: 16px;
    padding: 32px; text-align: center; max-width: 400px; width: 90%; }
  h1 { font-size: 20px; margin-bottom: 8px; }
  .sub { color: #6b6b8a; font-size: 13px; margin-bottom: 24px; }
  .status { display: inline-flex; align-items: center; gap: 8px; padding: 8px 16px;
    border-radius: 20px; font-size: 13px; font-weight: 600; margin-bottom: 20px; }
  .ok { background: rgba(0,229,160,.12); color: #00e5a0; border: 1px solid rgba(0,229,160,.3); }
  .wait { background: rgba(91,111,255,.12); color: #5b6fff; border: 1px solid rgba(91,111,255,.3); }
  .qr-wrap { background: white; border-radius: 12px; padding: 16px; display: inline-block; margin: 12px 0; }
  .qr-wrap img { display: block; width: 200px; height: 200px; }
  .hint { font-size: 12px; color: #6b6b8a; line-height: 1.6; margin-top: 16px; }
  #phone { font-size: 18px; font-weight: 700; color: #00e5a0; margin: 8px 0; }
</style>
</head>
<body>
<div class="card">
  <h1>✦ VentureAI WhatsApp</h1>
  <p class="sub">Personal account · Baileys · localhost:3001</p>
  ${isConnected
    ? `<div class="status ok">✅ Connected</div><div id="phone">${phoneNumber || ''}</div>`
    : currentQR
      ? `<div class="status wait">📱 Scan QR Code</div>
         <div class="qr-wrap"><img src="https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(currentQR)}" /></div>
         <p class="hint">Open WhatsApp → Menu → Linked Devices → Link a Device → Scan</p>`
      : `<div class="status wait">⏳ Initializing...</div><p class="hint">Wait a moment...</p>`
  }
  <p class="hint" style="margin-top:16px">Page refreshes every 5 seconds</p>
</div>
</body>
</html>`)
})

// ── Start ─────────────────────────────────────────────────────────────────────
const PORT = process.env.WA_PORT || 3001
fs.mkdirSync(SESSION_DIR, { recursive: true })

connectWhatsApp()

app.listen(PORT, () => {
  console.log(`\n✦ VentureAI WhatsApp Service`)
  console.log(`  UI:  http://localhost:${PORT}`)
  console.log(`  API: http://localhost:${PORT}/send`)
  console.log(`\n  Waiting for WhatsApp connection...`)
})
