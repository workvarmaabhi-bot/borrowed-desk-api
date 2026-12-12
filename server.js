require('dotenv').config();
const os = require('os');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const Razorpay = require('razorpay');

const env = process.env;
const PORT = env.PORT || 3000;
const USD_INR = Number(env.USD_INR || 85);
const FEE = 1.15; // platform fee added at purchase, so usage is deducted at raw cost
const DAY = 24 * 60 * 60 * 1000;
const ALLOWED = (env.ALLOWED_MODELS || '').split(',').map(s => s.trim()).filter(Boolean);

// Start even when unconfigured, but refuse every API call until the settings are valid
const missing = [];
if (!env.JWT_SECRET || env.JWT_SECRET === 'change-me-to-a-long-random-string') missing.push('JWT_SECRET');
if (!env.OPENROUTER_API_KEY) missing.push('OPENROUTER_API_KEY');
if (!ALLOWED.length) missing.push('ALLOWED_MODELS');
if (missing.length) console.warn(`Not configured yet. Missing or invalid: ${missing.join(', ')}`);

// NOTE: the default path is temporary storage and may be wiped on redeploy. Move to PostgreSQL before real use.
const db = new Database(env.DB_PATH || path.join(os.tmpdir(), 'borrowed-desk.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, hash TEXT NOT NULL,
  balance INTEGER NOT NULL DEFAULT 0, expires_at INTEGER);           -- balance in micro-USD
CREATE TABLE IF NOT EXISTS payments(id TEXT PRIMARY KEY, user_id INTEGER, micro INTEGER, at INTEGER);
CREATE TABLE IF NOT EXISTS usage(id INTEGER PRIMARY KEY, user_id INTEGER, model TEXT, micro INTEGER, at INTEGER);
`);

const rz = env.RAZORPAY_KEY_ID ? new Razorpay({ key_id: env.RAZORPAY_KEY_ID, key_secret: env.RAZORPAY_KEY_SECRET }) : null;
const PACKS = { small: 199, medium: 499, large: 999 }; // INR

const app = express();
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: { directives: {
  'script-src': ["'self'", 'https://checkout.razorpay.com'],
  'style-src': ["'self'"],
  'connect-src': ["'self'", 'https://lumberjack.razorpay.com'],
  'frame-src': ['https://api.razorpay.com', 'https://checkout.razorpay.com'],
  'img-src': ["'self'", 'data:', 'https:']
} } }));
app.get('/healthz', (_req, res) => res.json({ ok: true, configured: missing.length === 0 }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api', (_req, res, next) => missing.length ? res.status(503).json({ error: 'Server is not configured yet' }) : next());

// Razorpay webhook: needs the raw body, so it is registered before express.json()
app.post('/api/webhooks/razorpay', express.raw({ type: 'application/json' }), (req, res) => {
  const sig = String(req.headers['x-razorpay-signature'] || '');
  const want = crypto.createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET || '').update(req.body).digest('hex');
  const ok = sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
  if (!env.RAZORPAY_WEBHOOK_SECRET || !ok) return res.sendStatus(400);
  const ev = JSON.parse(req.body.toString());
  if (ev.event === 'order.paid') {
    const pay = ev.payload.payment.entity, notes = ev.payload.order.entity.notes || {};
    const micro = Math.floor((Number(notes.inr) / USD_INR / FEE) * 1e6);
    const uid = Number(notes.uid);
    if (micro > 0 && uid) {
      db.transaction(() => { // idempotent: a repeated webhook cannot credit twice
        const r = db.prepare('INSERT OR IGNORE INTO payments VALUES(?,?,?,?)').run(pay.id, uid, micro, Date.now());
        if (r.changes) db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').run(micro, uid);
      })();
    }
  }
  res.sendStatus(200);
});

app.use(express.json({ limit: '100kb' }));
app.use('/api', rateLimit({ windowMs: 60_000, limit: 60 }));
const authLimit = rateLimit({ windowMs: 15 * 60_000, limit: 20 });

const token = id => jwt.sign({ uid: id }, env.JWT_SECRET, { expiresIn: '7d' });
const auth = (req, res, next) => {
  try { req.uid = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), env.JWT_SECRET).uid; next(); }
  catch { res.status(401).json({ error: 'Sign in required' }); }
};

app.post('/api/auth/signup', authLimit, async (req, res) => {
  const { email, password } = req.body || {};
  if (!/^\S+@\S+\.\S+$/.test(email || '') || String(password || '').length < 8)
    return res.status(400).json({ error: 'Use a valid email and a password of 8+ characters' });
  try {
    const r = db.prepare('INSERT INTO users(email, hash) VALUES(?,?)').run(email.toLowerCase(), await bcrypt.hash(password, 12));
    res.json({ token: token(r.lastInsertRowid) });
  } catch { res.status(409).json({ error: 'That email is already registered' }); }
});

app.post('/api/auth/login', authLimit, async (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(String((req.body || {}).email || '').toLowerCase());
  if (!u || !(await bcrypt.compare(String(req.body.password || ''), u.hash))) return res.status(401).json({ error: 'Wrong email or password' });
  res.json({ token: token(u.id) });
});

app.get('/api/me', auth, (req, res) => {
  const u = db.prepare('SELECT email, balance, expires_at FROM users WHERE id = ?').get(req.uid);
  res.json({ email: u.email, balanceUsd: u.balance / 1e6, expiresAt: u.expires_at });
});

// Live per-token prices come from OpenRouter's public model list, cached for an hour
let prices = {}, fetchedAt = 0;
async function priceOf(model) {
  if (Date.now() - fetchedAt > 3_600_000) {
    const j = await (await fetch('https://openrouter.ai/api/v1/models')).json();
    prices = {};
    for (const m of j.data) prices[m.id] = { p: Number(m.pricing.prompt), c: Number(m.pricing.completion) };
    fetchedAt = Date.now();
  }
  return prices[model];
}

app.get('/api/models', async (_req, res) => {
  const out = [];
  for (const id of ALLOWED) { const p = await priceOf(id); if (p) out.push({ id, promptPer1M: p.p * 1e6, completionPer1M: p.c * 1e6 }); }
  res.json(out);
});

app.post('/api/credits/order', auth, async (req, res) => {
  const inr = PACKS[(req.body || {}).pack];
  if (!inr || !rz) return res.status(400).json({ error: 'Unknown pack or payments not configured' });
  const o = await rz.orders.create({ amount: inr * 100, currency: 'INR', receipt: `u${req.uid}-${Date.now()}`, notes: { uid: String(req.uid), inr: String(inr) } });
  res.json({ orderId: o.id, amount: o.amount, key: env.RAZORPAY_KEY_ID });
});

app.post('/api/chat', auth, async (req, res) => {
  const { model, messages } = req.body || {};
  const valid = Array.isArray(messages) && messages.length > 0 && messages.length <= 40 &&
    messages.every(m => ['user', 'assistant', 'system'].includes(m.role) && typeof m.content === 'string' && m.content.length <= 8000);
  if (!ALLOWED.includes(model) || !valid) return res.status(400).json({ error: 'Invalid model or messages' });

  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.uid);
  if (u.expires_at && u.expires_at < Date.now()) { // day pass ended
    db.prepare('UPDATE users SET balance = 0, expires_at = NULL WHERE id = ?').run(u.id);
    u.balance = 0;
  }
  const pr = await priceOf(model);
  if (!pr) return res.status(502).json({ error: 'Model unavailable' });

  // Cap output so one request can never cost more than the remaining balance
  const estPrompt = Math.ceil(JSON.stringify(messages).length / 3);
  const room = u.balance / 1e6 - estPrompt * pr.p;
  const maxOut = pr.c > 0 ? Math.min(1500, Math.floor(room / pr.c)) : 1500;
  if (!(maxOut >= 50)) return res.status(402).json({ error: 'Not enough credit. Buy a day pack to continue.' });

  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, max_tokens: maxOut })
  });
  const j = await r.json();
  if (!r.ok || !j.choices) return res.status(502).json({ error: 'The model provider returned an error' });

  const cost = Math.ceil(((j.usage?.prompt_tokens || estPrompt) * pr.p + (j.usage?.completion_tokens || 0) * pr.c) * 1e6);
  db.transaction(() => {
    db.prepare('UPDATE users SET balance = MAX(balance - ?, 0), expires_at = COALESCE(expires_at, ?) WHERE id = ?').run(cost, Date.now() + DAY, u.id);
    db.prepare('INSERT INTO usage(user_id, model, micro, at) VALUES(?,?,?,?)').run(u.id, model, cost, Date.now());
  })();
  const left = db.prepare('SELECT balance FROM users WHERE id = ?').get(u.id).balance;
  res.json({ reply: j.choices[0].message.content, balanceUsd: left / 1e6 });
});

app.use((err, _req, res, _next) => { console.error(err); res.status(500).json({ error: 'Something went wrong' }); });
app.listen(PORT, () => console.log(`Listening on ${PORT}`));
