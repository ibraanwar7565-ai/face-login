import 'dotenv/config';
import express from 'express';
import session from 'express-session';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname  = path.dirname(fileURLToPath(import.meta.url));
const DB_FILE    = path.join(__dirname, 'users.json');
const PORT       = process.env.PORT       || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'vault-secure-jwt-secret-CHANGE-IN-PRODUCTION';
const JWT_EXPIRY = process.env.JWT_EXPIRY || '1h';
const API_KEY    = process.env.API_KEY;          // optional — leave blank for open access
const THRESHOLD  = 0.50;

const app = express();

// ── CORS — allow the origin(s) set in .env, or all origins in dev ─────────────
app.use(cors({
  origin: process.env.CORS_ORIGIN || '*',
  credentials: true,
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
}));

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Serve face-api.js bundle and model weights from node_modules
app.use('/face-api.js', express.static(
  path.join(__dirname, 'node_modules/@vladmandic/face-api/dist/face-api.js'),
));
app.use('/models', express.static(
  path.join(__dirname, 'node_modules/@vladmandic/face-api/model'),
));

app.use(session({
  secret: process.env.SESSION_SECRET || 'vault-session-secret-CHANGE-IN-PRODUCTION',
  resave: false,
  saveUninitialized: false,
  cookie: { secure: process.env.NODE_ENV === 'production' },
}));

// ── Persistence ───────────────────────────────────────────────────────────────
function loadUsers() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { return []; }
}
function saveUsers(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), 'utf8');
}
const users = loadUsers();
console.log(`[startup] ${users.length} registered user(s) loaded from disk`);

// ── Face math ─────────────────────────────────────────────────────────────────
function euclidean(a, b) {
  return Math.sqrt(a.reduce((s, v, i) => s + (v - b[i]) ** 2, 0));
}
function meanDescriptor(descriptors) {
  const len  = descriptors[0].length;
  const mean = new Array(len).fill(0);
  for (const d of descriptors) for (let i = 0; i < len; i++) mean[i] += d[i];
  return mean.map(v => v / descriptors.length);
}

// Returns {username, confidence, dist} for best match, or null if none within threshold.
function matchDescriptor(descriptor) {
  let best = null, bestDist = Infinity;
  for (const user of users) {
    for (const stored of user.descriptors) {
      const d = euclidean(descriptor, stored);
      if (d < bestDist) { bestDist = d; best = user; }
    }
  }
  if (!best || bestDist >= THRESHOLD) return null;
  const confidence = Math.round(Math.max(0, (1 - bestDist / THRESHOLD) * 100));
  return { username: best.username, confidence, dist: bestDist };
}

function findDuplicateFace(incomingDescriptors, selfUsername) {
  const incomingMean = meanDescriptor(incomingDescriptors);
  for (const user of users) {
    if (user.username === selfUsername) continue;
    if (euclidean(incomingMean, meanDescriptor(user.descriptors)) < THRESHOLD) {
      return user.username;
    }
  }
  return null;
}

// ── Middleware — optional API key for protected routes ────────────────────────
function requireApiKey(req, res, next) {
  if (!API_KEY) return next();   // key not configured → open in dev
  const provided = req.headers['x-api-key'];
  if (provided !== API_KEY)
    return res.status(403).json({ error: 'Invalid or missing X-API-Key header.' });
  next();
}

// ── Middleware — Bearer JWT verification ──────────────────────────────────────
function requireJwt(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer '))
    return res.status(401).json({ error: 'Authorization: Bearer <token> required.' });
  try {
    req.jwtPayload = jwt.verify(auth.slice(7), JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Token invalid or expired.' });
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

// ── POST /face/register ───────────────────────────────────────────────────────
// Body: { username: string, descriptors: number[][] }
// Returns: { success, samples, totalUsers }
app.post('/face/register', (req, res) => {
  const { username, descriptors } = req.body;

  if (!username?.trim())
    return res.status(400).json({ error: 'username is required.' });
  if (!Array.isArray(descriptors) || descriptors.length === 0)
    return res.status(400).json({ error: 'descriptors array is required.' });
  if (!descriptors.every(d => Array.isArray(d) && d.length === 128))
    return res.status(400).json({ error: 'Each descriptor must be a 128-element array.' });

  const duplicate = findDuplicateFace(descriptors, username.trim());
  if (duplicate) {
    console.log(`[register] BLOCKED — face already registered under a different account`);
    return res.status(409).json({
      error: 'This face is already registered under a different account.',
    });
  }

  const idx = users.findIndex(u => u.username === username.trim());
  if (idx >= 0) users.splice(idx, 1);
  users.push({ username: username.trim(), descriptors });
  saveUsers(users);

  console.log(`[register] "${username.trim()}" — ${descriptors.length} samples (total: ${users.length})`);
  res.json({ success: true, samples: descriptors.length, totalUsers: users.length });
});

// ── POST /face/login ──────────────────────────────────────────────────────────
// Body: { descriptor: number[] }
// Returns: { success, username, confidence, token }   ← token is a signed JWT
app.post('/face/login', (req, res) => {
  const { descriptor } = req.body;

  if (!Array.isArray(descriptor) || descriptor.length !== 128)
    return res.status(400).json({ error: 'A 128-element descriptor array is required.' });
  if (users.length === 0)
    return res.status(401).json({ error: 'No registered users. Register first.' });

  const match = matchDescriptor(descriptor);
  if (!match) {
    console.log(`[login]  rejected`);
    return res.status(401).json({ error: 'Face not recognised. Try better lighting or re-register.' });
  }

  // Session (browser cookie)
  req.session.loggedInUser = match.username;

  // JWT (for integration with other systems)
  const token = jwt.sign(
    { username: match.username, confidence: match.confidence },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRY },
  );

  console.log(`[login]  "${match.username}" dist=${match.dist.toFixed(4)} conf=${match.confidence}%`);
  res.json({ success: true, username: match.username, confidence: match.confidence, token });
});

// ── POST /face/verify ─────────────────────────────────────────────────────────
// Stateless endpoint — no session created, no JWT signed.
// Another backend sends a descriptor and gets a match result back.
// Protect with API_KEY so only trusted services can call it.
// Body: { descriptor: number[] }
// Returns: { match: bool, username?, confidence? }
app.post('/face/verify', requireApiKey, (req, res) => {
  const { descriptor } = req.body;

  if (!Array.isArray(descriptor) || descriptor.length !== 128)
    return res.status(400).json({ error: 'A 128-element descriptor array is required.' });

  const match = matchDescriptor(descriptor);
  if (!match) {
    return res.json({ match: false });
  }
  console.log(`[verify] "${match.username}" conf=${match.confidence}%`);
  res.json({ match: true, username: match.username, confidence: match.confidence });
});

// ── GET /face/verify/token ────────────────────────────────────────────────────
// Another system presents a JWT and gets back the payload.
// Header: Authorization: Bearer <token>
// Returns: { valid: bool, username?, confidence?, expiresAt? }
app.get('/face/verify/token', requireJwt, (req, res) => {
  const { username, confidence, exp } = req.jwtPayload;
  res.json({
    valid: true,
    username,
    confidence,
    expiresAt: new Date(exp * 1000).toISOString(),
  });
});

// ── GET /me ───────────────────────────────────────────────────────────────────
app.get('/me', (req, res) => {
  req.session.loggedInUser
    ? res.json({ username: req.session.loggedInUser })
    : res.status(401).json({ error: 'Not logged in.' });
});

// ── POST /logout ──────────────────────────────────────────────────────────────
app.post('/logout', (req, res) => {
  req.session.destroy(() => res.json({ success: true }));
});

// ── GET /users ────────────────────────────────────────────────────────────────
// Admin: list registered usernames + sample count (no raw descriptors).
// Protected by API key when API_KEY is set.
app.get('/users', requireApiKey, (req, res) => {
  res.json({
    count: users.length,
    users: users.map(u => ({ username: u.username, samples: u.descriptors.length })),
  });
});

// ── DELETE /users/:username ───────────────────────────────────────────────────
// Admin: remove a registered user by username.
app.delete('/users/:username', requireApiKey, (req, res) => {
  const idx = users.findIndex(u => u.username === req.params.username);
  if (idx < 0) return res.status(404).json({ error: 'User not found.' });
  const [removed] = users.splice(idx, 1);
  saveUsers(users);
  console.log(`[admin]  deleted user "${removed.username}"`);
  res.json({ success: true, username: removed.username });
});

// ── GET /health ───────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok', registeredUsers: users.length, uptime: process.uptime() });
});

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n  Vault Secure  →  http://localhost:${PORT}`);
  console.log(`  JWT expiry    →  ${JWT_EXPIRY}`);
  console.log(`  CORS origin   →  ${process.env.CORS_ORIGIN || '*'}`);
  console.log(`  API key       →  ${API_KEY ? 'set' : 'not set (open access)'}\n`);
});
