import express from 'express';
import session from 'express-session';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Serve face-api.js browser bundle and model weights from node_modules
app.use('/face-api.js', express.static(
  path.join(__dirname, 'node_modules/@vladmandic/face-api/dist/face-api.js')
));
app.use('/models', express.static(
  path.join(__dirname, 'node_modules/@vladmandic/face-api/model')
));

app.use(session({
  secret: 'face-login-secret-key',
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false },
}));

// In-memory store: { username, descriptors: number[][] }
// Multiple descriptors per user dramatically improves match accuracy.
const users = [];

function euclidean(a, b) {
  return Math.sqrt(a.reduce((sum, v, i) => sum + (v - b[i]) ** 2, 0));
}

// Register: accept an array of descriptors (one per captured sample)
app.post('/face/register', (req, res) => {
  const { username, descriptors } = req.body;

  if (!username?.trim()) {
    return res.status(400).json({ error: 'Username is required.' });
  }
  if (!Array.isArray(descriptors) || descriptors.length === 0) {
    return res.status(400).json({ error: 'At least one face descriptor is required.' });
  }
  if (!descriptors.every(d => Array.isArray(d) && d.length === 128)) {
    return res.status(400).json({ error: 'Each descriptor must be a 128-element array.' });
  }

  const idx = users.findIndex(u => u.username === username.trim());
  if (idx >= 0) users.splice(idx, 1);
  users.push({ username: username.trim(), descriptors });

  console.log(`[register] "${username}" — ${descriptors.length} samples stored`);
  res.json({ success: true, samples: descriptors.length });
});

// Login: compare one live descriptor against every stored sample for every user.
// Uses minimum distance across all samples — much more robust than single-descriptor matching.
app.post('/face/login', (req, res) => {
  const { descriptor } = req.body;

  if (!Array.isArray(descriptor) || descriptor.length !== 128) {
    return res.status(400).json({ error: 'A 128-element face descriptor is required.' });
  }
  if (users.length === 0) {
    return res.status(401).json({ error: 'No registered users. Please register first.' });
  }

  const THRESHOLD = 0.50; // stricter than single-sample because we have many references

  let best = null;
  let bestDist = Infinity;

  for (const user of users) {
    for (const stored of user.descriptors) {
      const d = euclidean(descriptor, stored);
      if (d < bestDist) { bestDist = d; best = user; }
    }
  }

  if (best && bestDist < THRESHOLD) {
    req.session.loggedInUser = best.username;
    const confidence = Math.round(Math.max(0, (1 - bestDist / THRESHOLD) * 100));
    console.log(`[login]  "${best.username}" dist=${bestDist.toFixed(4)} conf=${confidence}%`);
    res.json({ success: true, username: best.username, confidence });
  } else {
    const dist = bestDist === Infinity ? 'n/a' : bestDist.toFixed(4);
    console.log(`[login]  rejected  dist=${dist} threshold=${THRESHOLD}`);
    res.status(401).json({ error: 'Face not recognised. Try re-registering in better lighting.' });
  }
});

app.get('/me', (req, res) => {
  req.session.loggedInUser
    ? res.json({ username: req.session.loggedInUser })
    : res.status(401).json({ error: 'Not logged in' });
});

app.post('/logout', (req, res) => {
  req.session.destroy(() => res.json({ success: true }));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`\n  Face Login → http://localhost:${PORT}\n`));
