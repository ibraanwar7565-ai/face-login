// ── Constants ──────────────────────────────────────────────────────────────────
const SAMPLE_TARGET  = 20;   // descriptors collected per registration
const SAMPLE_MS      = 150;  // detection interval (ms) — ~6.7 fps
const STABLE_NEEDED  = 4;    // consecutive detections before actions fire
const LOGIN_STABLE   = 5;    // frames before auto-login attempt

// ── Elements ──────────────────────────────────────────────────────────────────
const video         = document.getElementById('video');
const canvas        = document.getElementById('overlay');
const camOuter      = document.getElementById('camOuter');
const placeholder   = document.getElementById('placeholder');
const faceBadge     = document.getElementById('faceBadge');
const badgeText     = document.getElementById('badgeText');
const badgeTip      = document.getElementById('badgeTip');
const sampleBarWrap = document.getElementById('sampleBarWrap');
const sampleBarFill = document.getElementById('sampleBarFill');
const sampleCount   = document.getElementById('sampleCount');
const loadFill      = document.getElementById('loadFill');

// ── State ──────────────────────────────────────────────────────────────────────
let modelsReady   = false;
let stream        = null;
let loopTimer     = null;
let mode          = null;       // 'register' | 'login'
let desc          = null;       // current frame descriptor (Float32Array → Array)
let stableFrames  = 0;
let loginFired    = false;

// Registration capture state
let capturing     = false;
let samples       = [];

// ── Boot ──────────────────────────────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', () => {
  loadModels();
  fetch('/me')
    .then(r => r.ok ? r.json() : null)
    .then(d => { if (d?.username) showDashboard(d.username); })
    .catch(() => {});
});

// ── Model loading ──────────────────────────────────────────────────────────────
async function loadModels() {
  setLoad(5);
  try {
    await faceapi.nets.tinyFaceDetector.loadFromUri('/models');   setLoad(38);
    await faceapi.nets.faceLandmark68TinyNet.loadFromUri('/models'); setLoad(70);
    await faceapi.nets.faceRecognitionNet.loadFromUri('/models');  setLoad(100);
    modelsReady = true;
    setTimeout(() => { loadFill.style.opacity = '0'; }, 500);
  } catch (e) {
    setStatus('reg', `Model load failed: ${e.message}`, 'error');
  }
}
function setLoad(pct) {
  loadFill.style.width   = pct + '%';
  loadFill.style.opacity = '1';
}

// ── Tab switching ──────────────────────────────────────────────────────────────
function switchTab(tab) {
  stopCamera();
  document.getElementById('tabRegister').classList.toggle('active', tab === 'register');
  document.getElementById('tabLogin').classList.toggle('active', tab === 'login');
  document.getElementById('registerPanel').style.display = tab === 'register' ? 'block' : 'none';
  document.getElementById('loginPanel').style.display    = tab === 'login'    ? 'block' : 'none';
  clearStatus('reg');
  clearStatus('login');
}

// ── Camera lifecycle ──────────────────────────────────────────────────────────
async function openCamera(m) {
  if (!modelsReady) {
    setStatus(m === 'register' ? 'reg' : 'login', 'Models are still loading — please wait a moment.', 'info');
    return;
  }

  mode        = m;
  loginFired  = false;
  stableFrames = 0;
  desc        = null;
  samples     = [];
  capturing   = false;

  const statusEl = m === 'register' ? 'reg' : 'login';

  setBtnLoading(m, true);

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
      audio: false,
    });
  } catch {
    setStatus(statusEl, 'Camera access denied — please allow camera permission and retry.', 'error');
    setBtnLoading(m, false);
    return;
  }

  video.srcObject = stream;
  video.style.display = 'block';
  placeholder.style.display = 'none';
  setCamState('scanning');

  await new Promise(r => { video.onloadedmetadata = r; });
  video.play();

  canvas.width  = video.videoWidth  || 640;
  canvas.height = video.videoHeight || 480;

  setBtnLoading(m, false);

  if (m === 'login') setStatus('login', 'Position your face in the frame…', 'info');

  setBadge('scanning', 'Detecting face…');
  startLoop();
}

function stopCamera() {
  stopLoop();
  stream?.getTracks().forEach(t => t.stop());
  stream = null;
  video.srcObject = null;
  video.style.display = 'none';
  placeholder.style.display = 'flex';
  setCamState('');
  canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);

  desc         = null;
  stableFrames = 0;
  loginFired   = false;
  capturing    = false;
  samples      = [];
  mode         = null;

  setBadge('off', 'Camera off');
  hideSampleBar();
  document.getElementById('saveBtn').disabled = true;
}

// ── Detection loop ────────────────────────────────────────────────────────────
function startLoop() { loopTimer = setInterval(runDetection, SAMPLE_MS); }
function stopLoop()  { clearInterval(loopTimer); loopTimer = null; }

async function runDetection() {
  if (!video.readyState || video.readyState < 2) return;

  const result = await faceapi
    .detectSingleFace(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.5 }))
    .withFaceLandmarks(true)
    .withFaceDescriptor();

  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  if (result) {
    stableFrames = Math.min(stableFrames + 1, 99);
    desc = Array.from(result.descriptor);

    const sx = canvas.width  / (video.videoWidth  || canvas.width);
    const sy = canvas.height / (video.videoHeight || canvas.height);
    const b  = result.detection.box;
    const score = result.detection.score;

    drawBrackets(ctx, {
      x: b.x * sx, y: b.y * sy,
      w: b.width * sx, h: b.height * sy,
    }, score);

    // Update badge
    const conf = Math.round(score * 100);
    setBadge('detected', `Face detected · ${conf}% clarity`);
    setCamState('detected');

    onFaceDetected();
  } else {
    stableFrames = 0;
    desc         = null;
    setBadge('scanning', 'Looking for face…');
    setCamState('scanning');
    onNoFace();
  }
}

function onFaceDetected() {
  if (mode === 'register') {
    document.getElementById('saveBtn').disabled = false;

    if (capturing) {
      // Auto-collect samples
      if (samples.length < SAMPLE_TARGET) {
        samples.push([...desc]);
        updateSampleBar(samples.length, SAMPLE_TARGET);
      }
      if (samples.length >= SAMPLE_TARGET) {
        capturing = false;
        stopLoop();
        sendRegistration();
      }
    }
  }

  if (mode === 'login' && stableFrames >= LOGIN_STABLE && !loginFired) {
    loginFired = true;
    performLogin();
  }
}

function onNoFace() {
  if (mode === 'register') {
    document.getElementById('saveBtn').disabled = true;
    if (capturing) setBadge('scanning', 'Face lost — hold still');
  }
  if (mode === 'login' && loginFired) {
    // Reset login if face disappears (allow retry)
    loginFired = false;
    setStatus('login', 'Face lost — look at the camera again.', 'info');
  }
}

// ── Register ──────────────────────────────────────────────────────────────────
function startCapture() {
  const name = document.getElementById('regName').value.trim();
  if (!name)  { setStatus('reg', 'Enter a username first.', 'error'); return; }
  if (!desc)  { setStatus('reg', 'No face in frame — wait for detection.', 'error'); return; }

  samples   = [];
  capturing = true;

  document.getElementById('saveBtn').disabled = true;
  setCamState('capturing');
  showSampleBar();
  setStatus('reg', 'Hold still — collecting face samples…', 'info');
}

async function sendRegistration() {
  const name = document.getElementById('regName').value.trim();
  setStatus('reg', `Saving ${samples.length} samples for "${name}"…`, 'info');

  try {
    const res  = await fetch('/face/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: name, descriptors: samples }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);

    hideSampleBar();
    setStatus('reg', `"${name}" registered with ${data.samples} samples. Switch to Sign In.`, 'success');
    stopCamera();
    setTimeout(() => switchTab('login'), 2200);
  } catch (e) {
    setStatus('reg', e.message || 'Registration failed.', 'error');
    capturing = false;
    hideSampleBar();
    startLoop();
  }
}

// ── Login ─────────────────────────────────────────────────────────────────────
async function performLogin() {
  stopLoop();
  setStatus('login', 'Matching face against registered users…', 'info');

  try {
    const res  = await fetch('/face/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ descriptor: desc }),
    });
    const data = await res.json();

    if (!res.ok) {
      setStatus('login', data.error || 'Face not recognised.', 'error');
      setTimeout(() => {
        if (mode === 'login') { loginFired = false; startLoop(); }
      }, 3000);
      return;
    }

    stopCamera();
    showDashboard(data.username, data.confidence);
  } catch (e) {
    setStatus('login', 'Error: ' + e.message, 'error');
    loginFired = false;
    startLoop();
  }
}

// ── Dashboard ─────────────────────────────────────────────────────────────────
function showDashboard(username, confidence) {
  document.getElementById('mainPanel').style.display = 'none';
  const dash = document.getElementById('dashboard');
  dash.style.display = 'block';

  document.getElementById('dashAvatar').textContent = username[0].toUpperCase();
  document.getElementById('dashName').textContent   = username;

  const pct  = confidence ?? 0;
  document.getElementById('confPct').textContent  = `${pct}%`;
  document.getElementById('confTag').innerHTML    =
    `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M20 6L9 17l-5-5"/></svg>
     ${pct >= 80 ? 'High confidence match' : pct >= 60 ? 'Good match' : 'Matched'}`;

  // Animate fill after paint
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      document.getElementById('confFill').style.width = pct + '%';
    });
  });
}

async function logout() {
  await fetch('/logout', { method: 'POST' });
  document.getElementById('dashboard').style.display = 'none';
  document.getElementById('mainPanel').style.display = 'block';
  switchTab('login');
}

// ── Canvas drawing ────────────────────────────────────────────────────────────
function drawBrackets(ctx, { x, y, w, h }, score) {
  const arm    = Math.min(w, h) * 0.2;
  const green  = `rgba(34,197,94,${0.6 + score * 0.4})`;
  const glow   = 'rgba(34,197,94,0.35)';

  // Subtle box fill
  ctx.fillStyle = 'rgba(34,197,94,0.04)';
  ctx.fillRect(x, y, w, h);

  // Bracket corners
  ctx.lineWidth   = 2.5;
  ctx.strokeStyle = green;
  ctx.shadowColor = glow;
  ctx.shadowBlur  = 10;

  const corners = [
    [x,     y,     arm, 0,   0,   arm],
    [x + w, y,    -arm, 0,   0,   arm],
    [x,     y + h, arm, 0,   0,  -arm],
    [x + w, y + h,-arm, 0,   0,  -arm],
  ];
  for (const [cx, cy, dx1, dy1, dx2, dy2] of corners) {
    ctx.beginPath();
    ctx.moveTo(cx + dx1, cy + dy1);
    ctx.lineTo(cx, cy);
    ctx.lineTo(cx + dx2, cy + dy2);
    ctx.stroke();
  }
  ctx.shadowBlur = 0;
}

// ── UI helpers ────────────────────────────────────────────────────────────────
function setCamState(state) {
  camOuter.className = 'cam-outer' + (state ? ' ' + state : '');
}

function setBadge(state, text) {
  faceBadge.className = 'face-badge' + (state === 'detected' ? ' detected' : state === 'scanning' ? ' scanning' : '');
  badgeText.textContent = text;
}

function showSampleBar() { sampleBarWrap.classList.add('visible'); updateSampleBar(0, SAMPLE_TARGET); }
function hideSampleBar()  { sampleBarWrap.classList.remove('visible'); }
function updateSampleBar(n, total) {
  const pct = (n / total) * 100;
  sampleBarFill.style.width   = pct + '%';
  sampleCount.textContent     = `${n} / ${total}`;
}

function setStatus(panel, msg, type) {
  const id = panel === 'reg' ? 'regStatus' : 'loginStatus';
  const msgId = panel === 'reg' ? 'regMsg' : 'loginMsg';
  const el = document.getElementById(id);
  el.className = `status ${type} show`;
  document.getElementById(msgId).textContent = msg;
}

function clearStatus(panel) {
  const id = panel === 'reg' ? 'regStatus' : 'loginStatus';
  const el = document.getElementById(id);
  el.className = 'status';
}

function setBtnLoading(m, loading) {
  if (m === 'register') {
    document.getElementById('openCamBtn').disabled    = loading;
    document.getElementById('openSpinner').style.display = loading ? 'block' : 'none';
    document.getElementById('openCamText').textContent   = loading ? 'Opening…' : 'Open Camera';
  } else {
    document.getElementById('scanBtn').disabled       = loading;
    document.getElementById('scanSpinner').style.display = loading ? 'block' : 'none';
    document.getElementById('scanText').textContent      = loading ? 'Opening…' : 'Scan My Face';
  }
}
