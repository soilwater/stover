// Stover Field: take a photo, measure residue, canopy and soil cover on the phone, keep it with a label,
// time and coordinates. Everything stays on the device (IndexedDB) until it is downloaded as a ZIP.

const APP_VERSION = '1.0.0';
const MODEL_NAME  = 'v3.0';
const MODEL_URL   = './model.onnx';
const VENDOR_URL  = new URL('../app/vendor/', location.href).href;
const NET_SIDE    = 1024;                      // model input side, about 1 mm per pixel for a 1 m x 1 m frame
const CLASS_RGB   = [[165, 42, 42], [0, 200, 0], [255, 212, 0]];   // soil, canopy, residue
const DB_NAME = 'StoverFieldDB', STORE = 'captures';
const LABEL_KEY = 'stover-field_label';

const $ = (id) => document.getElementById(id);
const pad = (n, w = 2) => String(n).padStart(w, '0');

let db = null;
let session = null;
let modelReady = null;          // promise that resolves when the model can run
let location_ = null;           // latest GPS fix
let pending = null;             // photo taken but not saved yet
let showingMask = true;
let captures = [];              // saved records, newest first
const urls = new Map();         // card_id -> { photo, mask } object URLs for the gallery

// ── Small helpers ────────────────────────────────────────────────────────────

let toastTimer = null;
function toast(message, isError = false, ms = 2500) {
  const t = $('toast');
  t.textContent = message; t.classList.toggle('error', isError); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function localTime(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function makeId(d) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

// ── Storage (IndexedDB, same layout as Canopeo-Field) ────────────────────────

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
    request.onupgradeneeded = (event) => {
      const store = event.target.result.createObjectStore(STORE, { keyPath: 'card_id' });
      store.createIndex('timestamp', 'timestamp', { unique: false });
    };
  });
}

function dbRequest(mode, action) {
  return new Promise((resolve, reject) => {
    const request = action(db.transaction(STORE, mode).objectStore(STORE));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// ── Model ────────────────────────────────────────────────────────────────────

async function loadModel() {
  ort.env.wasm.wasmPaths = VENDOR_URL;
  ort.env.wasm.numThreads = 1;
  const create = (providers) => ort.InferenceSession.create(MODEL_URL, { executionProviders: providers, graphOptimizationLevel: 'all' });
  let adapter = null;
  if ('gpu' in navigator) { try { adapter = await navigator.gpu.requestAdapter(); } catch (_) {} }
  let backend = 'wasm';
  if (adapter) {
    try { session = await create(['webgpu']); backend = 'webgpu'; } catch (e) { console.warn('[stover-field] WebGPU failed, using the processor:', e); }
  }
  if (!session) {
    ort.env.wasm.proxy = true;     // background thread, so the screen stays responsive
    session = await create(['wasm']);
  }
  if (backend === 'webgpu') {      // the first run compiles shaders, so do a small one now
    await session.run({ input: new ort.Tensor('float32', new Float32Array(3 * 256 * 256), [1, 3, 256, 256]) });
  }
  console.log(`[stover-field] ${APP_VERSION} model ${MODEL_NAME} backend=${backend}`);
  $('modelText').textContent = 'Ready';
}

// Center square of the photo, resized to NET_SIDE, as in the training images.
async function squareCanvas(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i); i.onerror = () => reject(new Error('The photo could not be read.'));
      i.src = url;
    });
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = NET_SIDE;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, Math.round((img.naturalWidth - side) / 2), Math.round((img.naturalHeight - side) / 2), side, side, 0, 0, NET_SIDE, NET_SIDE);
    return canvas;
  } finally { URL.revokeObjectURL(url); }
}

// Runs the model on the square photo. Returns the colored class map and the cover of each class (%).
async function classify(canvas) {
  const N = NET_SIDE * NET_SIDE;
  const { data } = canvas.getContext('2d').getImageData(0, 0, NET_SIDE, NET_SIDE);
  const input = new Float32Array(3 * N);
  for (let i = 0; i < N; i++) {
    input[i] = data[i * 4] / 255; input[i + N] = data[i * 4 + 1] / 255; input[i + 2 * N] = data[i * 4 + 2] / 255;
  }
  const result = await session.run({ input: new ort.Tensor('float32', input, [1, 3, NET_SIDE, NET_SIDE]) });
  const out = (result.output ?? result[Object.keys(result)[0]]).data;
  const pixels = new Uint8ClampedArray(N * 4), counts = [0, 0, 0];
  for (let i = 0; i < N; i++) {
    let c = 0, m = out[i];
    if (out[i + N] > m) { m = out[i + N]; c = 1; }
    if (out[i + 2 * N] > m) c = 2;
    counts[c]++;
    pixels.set(CLASS_RGB[c], i * 4); pixels[i * 4 + 3] = 255;
  }
  const mask = document.createElement('canvas');
  mask.width = mask.height = NET_SIDE;
  mask.getContext('2d').putImageData(new ImageData(pixels, NET_SIDE, NET_SIDE), 0, 0);
  const pct = (n) => Math.round(n / N * 1000) / 10;
  return { mask, soil: pct(counts[0]), canopy: pct(counts[1]), residue: pct(counts[2]) };
}

// ── GPS ──────────────────────────────────────────────────────────────────────

function startGPS() {
  if (!navigator.geolocation) return;
  navigator.geolocation.watchPosition(
    (p) => {
      location_ = { latitude: p.coords.latitude, longitude: p.coords.longitude, accuracy: p.coords.accuracy };
      $('gps').classList.add('active');
      $('gpsText').textContent = `GPS ±${Math.round(p.coords.accuracy)} m`;
    },
    (e) => {
      location_ = null;
      $('gps').classList.remove('active');
      $('gpsText').textContent = { 1: 'GPS denied', 2: 'No GPS', 3: 'GPS timeout' }[e.code] || 'No GPS';
    },
    { enableHighAccuracy: true, timeout: 60000, maximumAge: 1000 }
  );
}

// ── Label ────────────────────────────────────────────────────────────────────

function currentLabel() {
  const letters = $('labelLetters').value, number = $('labelNumber').value;
  return [letters, number ? pad(number, 4) : ''].filter(Boolean).join('-');
}

function rememberLabel() {
  try {
    localStorage.setItem(LABEL_KEY, JSON.stringify({ letters: $('labelLetters').value, number: $('labelNumber').value, keep: $('labelKeep').checked }));
  } catch (_) {}
}

function restoreLabel() {
  try {
    const saved = JSON.parse(localStorage.getItem(LABEL_KEY));
    if (!saved) return;
    $('labelKeep').checked = saved.keep !== false;
    if ($('labelKeep').checked) { $('labelLetters').value = saved.letters || ''; $('labelNumber').value = saved.number || ''; }
  } catch (_) {}
}

// After a save: keep the letters and add one to the number, or clear the label.
function advanceLabel() {
  if ($('labelKeep').checked) {
    const number = $('labelNumber').value;
    if (number) $('labelNumber').value = pad((parseInt(number, 10) + 1) % 10000, 4);
  } else {
    $('labelLetters').value = ''; $('labelNumber').value = '';
  }
  rememberLabel();
}

// ── Capture screen ───────────────────────────────────────────────────────────

function showStage() {
  const image = $('stageImage'), has = !!pending;
  $('stageEmpty').hidden = has; image.hidden = !has;
  $('stageBadge').hidden = !has || !pending.maskUrl;
  if (has) {
    const mask = showingMask && pending.maskUrl;
    image.src = mask ? pending.maskUrl : pending.photoUrl;
    $('stageBadge').textContent = mask ? 'Classified · tap for photo' : 'Photo · tap for classified';
  }
  const done = has && !!pending.maskUrl;
  $('btnCapture').hidden = has; $('btnDiscard').hidden = !done; $('btnSave').hidden = !done;
  $('coverResidue').textContent = done ? `${pending.residue.toFixed(1)}%` : '–';
  $('coverCanopy').textContent  = done ? `${pending.canopy.toFixed(1)}%` : '–';
  $('coverSoil').textContent    = done ? `${pending.soil.toFixed(1)}%` : '–';
}

function dropPending() {
  if (pending) { URL.revokeObjectURL(pending.photoUrl); if (pending.maskUrl) URL.revokeObjectURL(pending.maskUrl); }
  pending = null;
  $('stageHint').textContent = 'Tap to take a photo';
  showStage();
}

async function handlePhoto(file) {
  if (!file) return;
  const now = new Date();
  const fix = location_ ? { ...location_ } : null;     // time and place of the shot, not of the save
  dropPending();
  $('stageHint').textContent = 'Reading photo…';
  try {
    const canvas = await squareCanvas(file);
    const photoBlob = await canvasToBlob(canvas, 'image/jpeg', 0.9);
    pending = { date: now, location: fix, photoBlob, photoUrl: URL.createObjectURL(photoBlob), maskUrl: null };
    showingMask = true;
    showStage();
    $('modelText').textContent = 'Classifying…';
    await modelReady;
    const result = await classify(canvas);
    if (!pending || pending.photoBlob !== photoBlob) return;     // discarded meanwhile
    pending.maskBlob = await canvasToBlob(result.mask, 'image/png');
    pending.maskUrl = URL.createObjectURL(pending.maskBlob);
    pending.residue = result.residue; pending.canopy = result.canopy; pending.soil = result.soil;
    $('modelText').textContent = 'Ready';
    showStage();
  } catch (error) {
    console.error(error);
    $('modelText').textContent = session ? 'Ready' : 'Model failed';
    dropPending();
    toast(error.message || 'The photo could not be classified.', true, 4000);
  }
}

async function savePending() {
  if (!pending || !pending.maskUrl) return;
  $('btnSave').disabled = true;
  const p = pending;
  const card = {
    card_id: makeId(p.date),
    timestamp: p.date.toISOString(),
    local_time: localTime(p.date),
    label: currentLabel(),
    comment: $('comment').value.trim(),
    location: p.location,
    residue: p.residue, canopy: p.canopy, soil: p.soil,
    model: MODEL_NAME,
    originalBlob: p.photoBlob,
    classifiedBlob: p.maskBlob,
  };
  try {
    await dbRequest('readwrite', (s) => s.put(card));
    captures.unshift(card);
    $('comment').value = '';
    advanceLabel();
    dropPending();
    updateCount();
    toast(card.label ? `Saved ${card.label}` : 'Saved');
  } catch (error) {
    console.error(error);
    toast('The photo could not be saved. The device may be out of storage.', true, 5000);
  }
  $('btnSave').disabled = false;
}

// ── Gallery ──────────────────────────────────────────────────────────────────

function updateCount() {
  const n = captures.length;
  $('galleryCount').textContent = `${n} photo${n === 1 ? '' : 's'}`;
  $('tabCount').textContent = n ? `(${n})` : '';
  $('galleryEmpty').hidden = n > 0;
  $('btnZip').disabled = $('btnClear').disabled = n === 0;
}

function cardUrls(card) {
  if (!urls.has(card.card_id)) urls.set(card.card_id, { photo: URL.createObjectURL(card.originalBlob), mask: URL.createObjectURL(card.classifiedBlob) });
  return urls.get(card.card_id);
}

function forgetUrls(id) {
  const u = urls.get(id);
  if (u) { URL.revokeObjectURL(u.photo); URL.revokeObjectURL(u.mask); urls.delete(id); }
}

function renderGallery() {
  const grid = $('grid');
  grid.textContent = '';
  for (const card of captures) {
    const u = cardUrls(card);
    const el = document.createElement('div'); el.className = 'card';
    const img = document.createElement('img'); img.loading = 'lazy'; img.alt = ''; img.src = u.photo;
    img.addEventListener('click', () => { img.src = img.src === u.photo ? u.mask : u.photo; });
    const del = document.createElement('button'); del.className = 'del'; del.type = 'button'; del.textContent = '×'; del.setAttribute('aria-label', 'Delete photo');
    del.addEventListener('click', () => deleteCard(card));
    const info = document.createElement('div'); info.className = 'info';
    const name = document.createElement('div'); name.className = 'name'; name.textContent = card.label || 'No label';
    const time = document.createElement('div'); time.textContent = card.local_time;
    const pct = document.createElement('div'); pct.className = 'pct';
    for (const [cls, value] of [['residue', card.residue], ['canopy', card.canopy], ['soil', card.soil]]) {
      const s = document.createElement('span'), sw = document.createElement('i');
      sw.className = `sw ${cls}`; s.append(sw, `${value.toFixed(1)}`); pct.append(s);
    }
    info.append(name, time, pct);
    if (card.comment) { const note = document.createElement('div'); note.className = 'note'; note.textContent = card.comment; info.append(note); }
    el.append(img, del, info); grid.append(el);
  }
  updateCount();
}

async function deleteCard(card) {
  if (!confirm(`Delete ${card.label || 'this photo'}?`)) return;
  await dbRequest('readwrite', (s) => s.delete(card.card_id));
  captures = captures.filter((c) => c.card_id !== card.card_id);
  forgetUrls(card.card_id);
  renderGallery();
}

async function deleteAll() {
  if (!captures.length || !confirm(`Delete all ${captures.length} photos from this device? This cannot be undone.`)) return;
  await dbRequest('readwrite', (s) => s.clear());
  captures.forEach((c) => forgetUrls(c.card_id));
  captures = [];
  renderGallery();
}

// ── Download ─────────────────────────────────────────────────────────────────

function fileBase(card) { return card.label ? `${card.label}_${card.card_id}` : card.card_id; }

function buildCsv() {
  const cell = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const head = ['label', 'local_time', 'timestamp_utc', 'latitude', 'longitude', 'gps_accuracy_m', 'residue_pct', 'canopy_pct', 'soil_pct', 'comment', 'model', 'image_file', 'mask_file'];
  const rows = [...captures].reverse().map((c) => [
    c.label, c.local_time, c.timestamp,
    c.location ? c.location.latitude.toFixed(6) : '', c.location ? c.location.longitude.toFixed(6) : '', c.location ? Math.round(c.location.accuracy) : '',
    c.residue, c.canopy, c.soil, c.comment, c.model, `images/${fileBase(c)}.jpg`, `masks/${fileBase(c)}.png`,
  ].map(cell).join(','));
  return [head.join(','), ...rows].join('\n') + '\n';
}

async function downloadZip() {
  if (!captures.length) return;
  $('btnZip').disabled = true;
  try {
    const name = `stover-field_${makeId(new Date()).slice(0, 15)}`;
    const root = new JSZip().folder(name);
    for (const c of captures) {
      root.file(`images/${fileBase(c)}.jpg`, c.originalBlob);
      root.file(`masks/${fileBase(c)}.png`, c.classifiedBlob);
    }
    root.file('data.csv', buildCsv());
    // The images are already compressed, so they are stored as they are.
    saveAs(await root.generateAsync({ type: 'blob', compression: 'STORE' }), `${name}.zip`);
    toast('ZIP downloaded');
  } catch (error) {
    console.error(error);
    toast('The ZIP could not be created.', true, 4000);
  }
  $('btnZip').disabled = false;
}

// ── Screens and wiring ───────────────────────────────────────────────────────

function showScreen(name) {
  for (const s of ['Capture', 'Gallery']) {
    $(`screen${s}`).classList.toggle('active', s === name);
    $(`tab${s}`).classList.toggle('active', s === name);
  }
  if (name === 'Gallery') renderGallery();
}

function openCamera() { $('captureInput').click(); }

$('stage').addEventListener('click', () => {
  if (!pending) return openCamera();
  if (pending.maskUrl) { showingMask = !showingMask; showStage(); }
});
$('btnCapture').addEventListener('click', openCamera);
$('captureInput').addEventListener('change', (e) => { const file = e.target.files[0]; e.target.value = ''; handlePhoto(file); });
$('btnDiscard').addEventListener('click', dropPending);
$('btnSave').addEventListener('click', savePending);
$('btnZip').addEventListener('click', downloadZip);
$('btnClear').addEventListener('click', deleteAll);
$('tabCapture').addEventListener('click', () => showScreen('Capture'));
$('tabGallery').addEventListener('click', () => showScreen('Gallery'));

$('labelLetters').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); rememberLabel(); });
$('labelNumber').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/\D/g, ''); rememberLabel(); });
$('labelNumber').addEventListener('blur', (e) => { if (e.target.value) { e.target.value = pad(e.target.value, 4); rememberLabel(); } });
$('labelKeep').addEventListener('change', rememberLabel);

(async function start() {
  restoreLabel();
  showStage();
  startGPS();
  modelReady = loadModel().catch((error) => {
    console.error(error);
    $('modelText').textContent = 'Model failed';
    throw new Error('The model could not be loaded. Open the app once with a connection.');
  });
  modelReady.catch(() => {});
  try {
    db = await openDB();
    captures = (await dbRequest('readonly', (s) => s.getAll())).sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
  } catch (error) {
    console.error(error);
    toast('Storage is not available in this browser.', true, 5000);
  }
  updateCount();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});   // ask the browser not to clear saved photos
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('service-worker.js').catch((e) => console.warn(e));
})();
