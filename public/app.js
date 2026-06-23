// ── Constants ─────────────────────────────────────────────────────────────────
const SAMPLE_TARGET  = 20;
const DETECTION_MS   = 150;
const STABLE_LOGIN   = 5;    // consecutive frames before auto-login fires
const STABLE_REG     = 3;    // frames before enabling save

// ── Elements ──────────────────────────────────────────────────────────────────
const video       = document.getElementById('video');
const canvas      = document.getElementById('overlay');
const camCircle   = document.getElementById('camCircle');
const camOuter    = document.getElementById('camOuter');
const camPh       = document.getElementById('camPlaceholder');
const statusBadge = document.getElementById('statusBadge');
const badgeLabel  = document.getElementById('badgeLabel');
const techLine1   = document.getElementById('techLine1');
const techLine2   = document.getElementById('techLine2');
const pageTitle   = document.getElementById('pageTitle');
const pageSub     = document.getElementById('pageSub');
const actionBtn   = document.getElementById('actionBtn');
const actionLabel = document.getElementById('actionLabel');
const actionSpinner = document.getElementById('actionSpinner');
const actionIcon  = document.getElementById('actionIcon');
const msgBox      = document.getElementById('msgBox');
const regName     = document.getElementById('regName');
const captureWrap = document.getElementById('captureWrap');
const captureFill = document.getElementById('captureFill');
const captureCount = document.getElementById('captureCount');

// ── State ──────────────────────────────────────────────────────────────────────
let modelsReady  = false;
let stream       = null;
let loopTimer    = null;
let mode         = 'login';   // 'login' | 'register'
let desc         = null;      // current frame descriptor
let stableFrames = 0;
let loginFired   = false;
let capturing    = false;
let samples      = [];
let cameraOpen   = false;

// ── Boot ──────────────────────────────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', () => {
  loadModels();
  setMode('login');
  fetch('/me')
    .then(r => r.ok ? r.json() : null)
    .then(d => { if (d?.username) showDashboard(d.username); })
    .catch(() => {});
});

// ── Model loading ─────────────────────────────────────────────────────────────
async function loadModels() {
  setTech('POINT_MAP: LOADING…', 'ENCRYPTION: ACTIVE');
  setBadge('LOADING MODELS', false);
  try {
    await faceapi.nets.tinyFaceDetector.loadFromUri('/models');
    await faceapi.nets.faceLandmark68TinyNet.loadFromUri('/models');
    await faceapi.nets.faceRecognitionNet.loadFromUri('/models');
    modelsReady = true;
    setTech('POINT_MAP: OFFLINE', 'ENCRYPTION: ACTIVE');
    setBadge('STANDBY', false);
  } catch (e) {
    showMsg('MODEL LOAD FAILED: ' + e.message, 'error');
  }
}

// ── Mode switching (bottom nav) ───────────────────────────────────────────────
function setMode(m) {
  stopCamera();
  mode = m;

  // Nav highlight
  document.getElementById('navLogin').style.boxShadow =
    m === 'login' ? '0 0 24px rgba(0,229,255,.45), 0 4px 16px rgba(0,229,255,.3)' : 'none';
  document.getElementById('navRegister').className = m === 'register' ? 'nav-btn active-nav' : 'nav-btn';

  if (m === 'login') {
    pageTitle.textContent = 'Verifying Identity';
    pageSub.textContent   = 'Position your face within the frame';
    regName.classList.remove('visible');
    actionLabel.textContent = 'Use Passcode';
    actionBtn.disabled = false;
    actionBtn.className = 'action-btn';
    setTech('POINT_MAP: OFFLINE', 'ENCRYPTION: ACTIVE');
    setBadge('STANDBY', false);
    showMsg('');
  } else {
    pageTitle.textContent = 'Register Identity';
    pageSub.textContent   = 'We\'ll scan your face and link it to your name';
    regName.classList.add('visible');
    actionLabel.textContent = 'Open Scanner';
    actionBtn.disabled = false;
    actionBtn.className = 'action-btn primary-action';
    setTech('POINT_MAP: OFFLINE', 'ENCRYPTION: ACTIVE');
    setBadge('STANDBY', false);
    showMsg('');
  }
}

function handleAction() {
  if (mode === 'login') {
    // "Use Passcode" → switch to register
    setMode('register');
  } else {
    // "Open Scanner" → start camera in register mode
    openCamera();
  }
}

function showSettings() {
  setMode('login');
  showMsg('SETTINGS: COMING SOON', 'info');
}

// ── Camera ────────────────────────────────────────────────────────────────────
async function openCamera() {
  if (!modelsReady) { showMsg('MODELS LOADING — PLEASE WAIT', 'info'); return; }

  stopCamera();
  loginFired  = false;
  stableFrames = 0;
  desc        = null;
  samples     = [];
  capturing   = false;

  setBtnLoading(true);

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
      audio: false,
    });
  } catch {
    showMsg('CAMERA ACCESS DENIED', 'error');
    setBtnLoading(false);
    return;
  }

  video.srcObject = stream;
  video.style.display = 'block';
  camPh.style.display = 'none';
  camCircle.classList.add('scanning');
  cameraOpen = true;

  await new Promise(r => { video.onloadedmetadata = r; });
  video.play();

  // Set canvas to match circle display size
  canvas.width  = camCircle.offsetWidth;
  canvas.height = camCircle.offsetHeight;

  setBtnLoading(false);
  setBadge('SCANNING…', true);
  setTech('POINT_MAP: CALIBRATING', 'ENCRYPTION: ACTIVE');

  if (mode === 'login') {
    actionLabel.textContent = 'Stop Scanner';
    actionBtn.onclick = stopCamera;
  } else {
    actionLabel.textContent = 'Save My Face';
    actionBtn.disabled = true;
    actionBtn.onclick = startCapture;
  }

  startLoop();
}

function stopCamera() {
  stopLoop();
  stream?.getTracks().forEach(t => t.stop());
  stream = null;

  video.srcObject = null;
  video.style.display = 'none';
  camPh.style.display = 'flex';
  camCircle.className = 'cam-circle';
  camOuter.classList.remove('face-on');
  cameraOpen = false;

  desc         = null;
  stableFrames = 0;
  loginFired   = false;
  capturing    = false;
  samples      = [];

  captureWrap.classList.remove('visible');
  setBadge('STANDBY', false);
  setTech('POINT_MAP: OFFLINE', 'ENCRYPTION: ACTIVE');

  // Restore default action button
  actionBtn.onclick = handleAction;
  actionBtn.disabled = false;
  if (mode === 'login') {
    actionLabel.textContent = 'Use Passcode';
  } else {
    actionLabel.textContent = 'Open Scanner';
  }
}

// ── Detection loop ────────────────────────────────────────────────────────────
function startLoop() { loopTimer = setInterval(runDetection, DETECTION_MS); }
function stopLoop()  { clearInterval(loopTimer); loopTimer = null; }

async function runDetection() {
  if (!video.readyState || video.readyState < 2) return;

  const result = await faceapi
    .detectSingleFace(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.5 }))
    .withFaceLandmarks(true)
    .withFaceDescriptor();

  canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);

  if (result) {
    stableFrames = Math.min(stableFrames + 1, 99);
    desc = Array.from(result.descriptor);

    camCircle.classList.remove('scanning');
    camCircle.classList.add('face-on');
    camOuter.classList.add('face-on');

    const score = Math.round(result.detection.score * 100);
    setBadge(`FACE LOCKED · ${score}%`, true);
    setTech('POINT_MAP: LOCKED', 'ENCRYPTION: ACTIVE', true);

    onFaceDetected();
  } else {
    stableFrames = 0;
    desc = null;
    camCircle.classList.remove('face-on');
    camCircle.classList.add('scanning');
    camOuter.classList.remove('face-on');
    setBadge('SCANNING…', true);
    setTech('POINT_MAP: CALIBRATING', 'ENCRYPTION: ACTIVE');
    onNoFace();
  }
}

function onFaceDetected() {
  if (mode === 'register') {
    if (stableFrames >= STABLE_REG) actionBtn.disabled = false;

    if (capturing && samples.length < SAMPLE_TARGET) {
      samples.push([...desc]);
      const pct = (samples.length / SAMPLE_TARGET) * 100;
      captureFill.style.width = pct + '%';
      captureCount.textContent = `${samples.length} / ${SAMPLE_TARGET}`;

      if (samples.length >= SAMPLE_TARGET) {
        capturing = false;
        stopLoop();
        setTech('POINT_MAP: RECORDING COMPLETE', 'ENCRYPTION: ACTIVE', true);
        sendRegistration();
      }
    }
  }

  if (mode === 'login' && stableFrames >= STABLE_LOGIN && !loginFired) {
    loginFired = true;
    performLogin();
  }
}

function onNoFace() {
  if (mode === 'register') {
    actionBtn.disabled = true;
    if (capturing) setBadge('FACE LOST — HOLD STILL', true);
  }
  if (mode === 'login' && loginFired) {
    loginFired = false;
  }
}

// ── Register ──────────────────────────────────────────────────────────────────
function startCapture() {
  const name = regName.value.trim();
  if (!name)  { showMsg('ENTER A USERNAME FIRST', 'error'); return; }
  if (!desc)  { showMsg('NO FACE DETECTED', 'error'); return; }

  samples   = [];
  capturing = true;
  captureWrap.classList.add('visible');
  captureFill.style.width  = '0%';
  captureCount.textContent = '0 / 20';
  actionBtn.disabled = true;

  setBadge('CAPTURING…', true);
  setTech('POINT_MAP: RECORDING', 'ENCRYPTION: ACTIVE', true);
  showMsg('HOLD STILL — COLLECTING FACE DATA', 'info');
}

async function sendRegistration() {
  const name = regName.value.trim();
  showMsg(`SAVING ${samples.length} SAMPLES FOR "${name.toUpperCase()}"…`, 'info');

  try {
    const res  = await fetch('/face/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: name, descriptors: samples }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);

    captureWrap.classList.remove('visible');
    setTech('POINT_MAP: REGISTERED', 'ENCRYPTION: ACTIVE', true);
    showMsg(`"${name.toUpperCase()}" REGISTERED — ${data.samples} SAMPLES STORED`, 'success');
    regName.value = '';
    stopCamera();
    setTimeout(() => setMode('login'), 2500);
  } catch (e) {
    capturing = false;
    captureWrap.classList.remove('visible');
    showMsg(e.message.toUpperCase(), 'error');
    startLoop();
    actionBtn.disabled = false;
  }
}

// ── Login ─────────────────────────────────────────────────────────────────────
async function performLogin() {
  stopLoop();
  setBadge('MATCHING…', true);
  setTech('POINT_MAP: COMPARING', 'ENCRYPTION: ACTIVE');

  try {
    const res  = await fetch('/face/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ descriptor: desc }),
    });
    const data = await res.json();

    if (!res.ok) {
      setBadge('NO MATCH', true);
      setTech('POINT_MAP: FAILED', 'ENCRYPTION: ACTIVE');
      showMsg(data.error?.toUpperCase() || 'FACE NOT RECOGNISED', 'error');
      setTimeout(() => {
        if (cameraOpen) { loginFired = false; startLoop(); }
      }, 3000);
      return;
    }

    setTech('POINT_MAP: VERIFIED', 'ENCRYPTION: CONFIRMED', true);
    setBadge('IDENTITY CONFIRMED', true);
    setTimeout(() => { stopCamera(); showDashboard(data.username, data.confidence); }, 600);
  } catch (e) {
    showMsg('ERROR: ' + e.message.toUpperCase(), 'error');
    loginFired = false;
    startLoop();
  }
}

// ── Dashboard ─────────────────────────────────────────────────────────────────
function showDashboard(username, confidence) {
  document.getElementById('mainPanel').style.display = 'none';
  document.querySelector('.bottom-nav').style.display = 'none';

  const dash = document.getElementById('dashboard');
  dash.style.display = 'flex';

  document.getElementById('dashAvatar').textContent = username[0].toUpperCase();
  document.getElementById('dashName').textContent   = username;

  const pct = confidence ?? 0;
  document.getElementById('confPct').textContent    = `${pct}%`;
  document.getElementById('dashSession').textContent =
    pct >= 80 ? 'HIGH INTEGRITY' : pct >= 60 ? 'GOOD MATCH' : 'VERIFIED';

  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.getElementById('confFill').style.width = pct + '%';
  }));
}

async function logout() {
  await fetch('/logout', { method: 'POST' });
  document.getElementById('dashboard').style.display = 'none';
  document.querySelector('.bottom-nav').style.display = 'flex';
  document.getElementById('mainPanel').style.display = 'flex';
  setMode('login');
}

// ── UI helpers ────────────────────────────────────────────────────────────────
function setBadge(text, active) {
  badgeLabel.textContent = text;
  statusBadge.className  = 'status-badge' + (active ? ' active' : '');
}

function setTech(line1, line2, lit = false) {
  techLine1.textContent = line1;
  techLine2.textContent = line2;
  techLine1.className = 'tech-line' + (lit ? ' lit' : '');
}

function showMsg(text, type = '') {
  msgBox.textContent  = text;
  msgBox.className    = 'msg' + (type ? ' ' + type : '');
}

function setBtnLoading(on) {
  actionSpinner.style.display = on ? 'block' : 'none';
  actionIcon.style.display    = on ? 'none'  : 'inline';
  actionBtn.disabled          = on;
  actionLabel.textContent     = on ? 'OPENING…' : actionLabel.textContent;
}
