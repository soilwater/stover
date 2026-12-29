// Stover (phone app): take a photo, measure residue, canopy and soil cover on the phone, keep it with a label,
// time and coordinates. Everything stays on the device (IndexedDB) until it is downloaded as a ZIP.

const APP_VERSION = '1.1.0';
const MODEL_NAME  = 'v4.0';
const MODEL_URL   = './model.onnx';
const VENDOR_URL  = new URL('../app/vendor/', location.href).href;
const NET_SIDE    = 1024;                      // model input side, about 1 mm per pixel for a 1 m x 1 m frame
const CLASS_RGB   = [[165, 42, 42], [0, 200, 0], [255, 212, 0]];   // soil, canopy, residue (the order of the model output)
const CLASSES     = [['residue', 'Residue'], ['canopy', 'Canopy'], ['soil', 'Soil']];   // the order shown on screen and in the files
const DB_NAME = 'StoverMobileDB', STORE = 'captures';
const LABEL_KEY = 'stover-mobile_label';
const THEME_KEY = 'stover-mobile_theme';     // also read at the top of index.html
const COUNT_KEY = 'stover-mobile_uncounted'; // photos analyzed but not yet counted in Google Analytics

const $ = (id) => document.getElementById(id);
const pad = (n, w = 2) => String(n).padStart(w, '0');

let db = null;
let session = null;
let modelReady = null;          // promise that resolves when the model can run
let gpsFix = null;              // latest GPS position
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

// One value of a CSV row, quoted when it needs to be.
function csvCell(value) {
  const text = value == null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// ── Storage (IndexedDB, same layout as Canopeo-Field) ────────────────────────

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'card_id' });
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
    try { session = await create(['webgpu']); backend = 'webgpu'; } catch (e) { console.warn('[stover-mobile] WebGPU failed, using the processor:', e); }
  }
  if (!session) {
    ort.env.wasm.proxy = true;     // background thread, so the screen stays responsive
    session = await create(['wasm']);
  }
  if (backend === 'webgpu') {      // the first run compiles shaders, so do a small one now
    await session.run({ input: new ort.Tensor('float32', new Float32Array(3 * 256 * 256), [1, 3, 256, 256]) });
  }
  console.log(`[stover-mobile] ${APP_VERSION} model ${MODEL_NAME} backend=${backend}`);
  $('modelText').textContent = '';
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

// The model runs one photo at a time, also when a photo is discarded and another is taken before it finishes.
let lastRun = Promise.resolve();
function classifyInTurn(canvas) {
  const run = lastRun.then(() => classify(canvas));
  lastRun = run.catch(() => {});
  return run;
}

// ── Photo counter ────────────────────────────────────────────────────────────

// Google Analytics gets one event per photo analyzed and nothing about the photo. Photos analyzed with no
// connection are added up on the phone and counted the next time the app is opened with one.
function countPhotos(n) {
  try {
    const waiting = Number(localStorage.getItem(COUNT_KEY)) + n;
    const online = navigator.onLine && window.google_tag_manager;
    if (online) for (let i = 0; i < waiting; i++) gtag('event', 'image_analyzed_mobile');
    localStorage.setItem(COUNT_KEY, online ? 0 : waiting);
  } catch (_) {}
}
window.addEventListener('load', () => countPhotos(0));

// ── GPS ──────────────────────────────────────────────────────────────────────

function startGPS() {
  if (!navigator.geolocation) return;
  navigator.geolocation.watchPosition(
    (p) => {
      gpsFix = { latitude: p.coords.latitude, longitude: p.coords.longitude, accuracy: p.coords.accuracy };
      $('gpsDot').classList.add('active');
      $('gpsText').textContent = `GPS ±${Math.round(p.coords.accuracy)} m`;
    },
    (e) => {
      gpsFix = null;
      $('gpsDot').classList.remove('active');
      $('gpsText').textContent = { 1: 'GPS denied', 2: 'No GPS', 3: 'GPS timeout' }[e.code] || 'No GPS';
    },
    { enableHighAccuracy: true, timeout: 60000, maximumAge: 1000 }
  );
}

// ── Label ────────────────────────────────────────────────────────────────────

function currentLabel() { return $('label').value.trim().replace(/\s+/g, ' '); }

function rememberLabel() {
  try { localStorage.setItem(LABEL_KEY, JSON.stringify({ label: $('label').value, repeat: $('labelRepeat').checked })); } catch (_) {}
}

function restoreLabel() {
  try {
    const saved = JSON.parse(localStorage.getItem(LABEL_KEY));
    if (!saved) return;
    $('labelRepeat').checked = saved.repeat === true;
    if ($('labelRepeat').checked) $('label').value = saved.label || '';
  } catch (_) {}
}

// After a save: keep the label for the next image, or clear it.
function advanceLabel() {
  $('label').value = $('labelRepeat').checked ? currentLabel() : '';
  rememberLabel();
}

// ── Classify & Save (opens after each photo) ─────────────────────────────────

function showReview() {
  const done = !!(pending && pending.maskUrl);
  $('reviewImageBox').classList.toggle('busy', !done);
  if (pending) $('reviewImage').src = done && showingMask ? pending.maskUrl : pending.photoUrl;
  $('coverResidue').textContent = done ? `${pending.residue.toFixed(1)}%` : '…';
  $('coverCanopy').textContent  = done ? `${pending.canopy.toFixed(1)}%` : '…';
  $('coverSoil').textContent    = done ? `${pending.soil.toFixed(1)}%` : '…';
  if (pending) {
    [$('metaDate').textContent, $('metaTime').textContent] = localTime(pending.date).split(' ');
    $('metaLat').textContent = coord(pending.location, 'latitude');
    $('metaLon').textContent = coord(pending.location, 'longitude');
  }
  $('btnSave').disabled = !done;
}

function coord(location, key) { return location ? location[key].toFixed(6) : 'No GPS'; }

function closeReview() {
  if (pending) { URL.revokeObjectURL(pending.photoUrl); if (pending.maskUrl) URL.revokeObjectURL(pending.maskUrl); }
  pending = null;
  $('reviewModal').classList.remove('active');
  $('reviewImage').removeAttribute('src');
  $('comment').value = '';
}

async function handlePhoto(file) {
  if (!file) return;
  const now = new Date();
  const fix = gpsFix ? { ...gpsFix } : null;     // time and place of the shot, not of the save
  let shot = null;
  try {
    const canvas = await squareCanvas(file);
    const photoBlob = await canvasToBlob(canvas, 'image/jpeg', 0.9);
    shot = pending = { date: now, location: fix, photoBlob, photoUrl: URL.createObjectURL(photoBlob), maskBlob: null, maskUrl: null };
    showingMask = true;
    $('tapHint').hidden = false;
    showReview();
    $('reviewModal').classList.add('active');
    await modelReady;
    const result = await classifyInTurn(canvas);
    countPhotos(1);
    const maskBlob = await canvasToBlob(result.mask, 'image/png');
    if (pending !== shot) return;     // discarded meanwhile
    shot.maskBlob = maskBlob;
    shot.maskUrl = URL.createObjectURL(maskBlob);
    shot.residue = result.residue; shot.canopy = result.canopy; shot.soil = result.soil;
    showReview();
  } catch (error) {
    console.error(error);
    if (shot && pending !== shot) return;     // discarded meanwhile
    closeReview();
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
    advanceLabel();
    closeReview();
    renderGallery();
    toast(card.label ? `Saved ${card.label}` : 'Card saved');
  } catch (error) {
    console.error(error);
    $('btnSave').disabled = false;
    toast('The photo could not be saved. The device may be out of storage.', true, 5000);
  }
}

// ── Gallery ──────────────────────────────────────────────────────────────────

function cardUrls(card) {
  if (!urls.has(card.card_id)) urls.set(card.card_id, { photo: URL.createObjectURL(card.originalBlob), mask: URL.createObjectURL(card.classifiedBlob) });
  return urls.get(card.card_id);
}

function forgetUrls(id) {
  const u = urls.get(id);
  if (u) { URL.revokeObjectURL(u.photo); URL.revokeObjectURL(u.mask); urls.delete(id); }
}

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}

function renderGallery() {
  const box = $('cards');
  box.textContent = '';
  $('cardCount').textContent = captures.length;
  $('btnZip').disabled = $('btnStats').disabled = $('btnClear').disabled = captures.length === 0;
  if (!captures.length) {
    box.append(el('div', 'empty-state', 'No cards yet. Swipe back to capture an image.'));
    return;
  }
  for (const card of captures) {
    const u = cardUrls(card);
    const wrapper = el('div', 'card-image-wrapper');
    const img = el('img', 'card-image'); img.loading = 'lazy'; img.alt = ''; img.src = u.photo;
    const badge = card === captures[0] ? el('div', 'card-overlay-badge', 'Photo · tap for classes') : null;     // hint on the newest card only
    wrapper.append(img);
    if (badge) wrapper.append(badge);
    wrapper.addEventListener('click', () => {
      const toMask = img.src === u.photo;
      img.src = toMask ? u.mask : u.photo;
      if (badge) badge.textContent = toMask ? 'Classes · tap for photo' : 'Photo · tap for classes';
    });

    const [date, time] = card.local_time.split(' ');
    const cover = el('div', 'cover'), meta = el('div', 'meta');
    for (const [key, name] of CLASSES) {
      const title = el('span'); title.append(el('i', `sw ${key}`), name);
      const cell = el('div', 'cell'); cell.append(title, el('b', '', `${card[key].toFixed(1)}%`)); cover.append(cell);
    }
    for (const [name, value] of [['Date', date], ['Latitude', coord(card.location, 'latitude')], ['Time', time], ['Longitude', coord(card.location, 'longitude')]]) {
      const cell = el('div', 'cell'); cell.append(el('span', '', name), el('b', '', value)); meta.append(cell);
    }
    const details = el('div', 'details'); details.append(cover, meta);
    const content = el('div', 'card-content'); content.append(details);
    if (card.label || card.comment) {     // full-width rows under the two columns
      const notes = el('div', 'notes');
      if (card.label) notes.append(el('span', '', 'Label'), el('b', '', card.label));
      if (card.comment) notes.append(el('span', '', 'Comment'), el('b', '', card.comment));
      content.append(notes);
    }
    const foot = el('div', 'card-foot');
    const del = el('button', 'card-btn delete', 'Delete'); del.type = 'button';
    del.addEventListener('click', () => deleteCard(card));
    foot.append(del); content.append(foot);

    const cardEl = el('div', 'card'); cardEl.append(wrapper, content); box.append(cardEl);
  }
}

async function deleteCard(card) {
  if (!confirm(`Delete ${card.label || 'this card'}?`)) return;
  try {
    await dbRequest('readwrite', (s) => s.delete(card.card_id));
  } catch (error) {
    console.error(error);
    toast('The card could not be deleted.', true, 4000);
    return;
  }
  captures = captures.filter((c) => c.card_id !== card.card_id);
  forgetUrls(card.card_id);
  renderGallery();
}

async function deleteAll() {
  if (!captures.length || !confirm(`Delete all ${captures.length} cards from this device? This cannot be undone.`)) return;
  try {
    await dbRequest('readwrite', (s) => s.clear());
  } catch (error) {
    console.error(error);
    toast('The cards could not be deleted.', true, 4000);
    return;
  }
  captures.forEach((c) => forgetUrls(c.card_id));
  captures = [];
  renderGallery();
}

// ── Stats ────────────────────────────────────────────────────────────────────

// Mean, sample SD (n - 1) and CV (%) of a list of values. SD needs two values, and CV a mean of at least 1%.
function summarize(values) {
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / (n - 1)) : null;
  const cv = sd != null && mean >= 1 ? sd / mean * 100 : null;
  return { mean, sd, cv };
}

// One entry for all cards, then one for each label on each day. Only cards with exactly the same label
// (upper and lower case aside) taken on the same day are averaged together.
function buildStats() {
  const groups = new Map();
  for (const c of captures) {
    const date = c.local_time.split(' ')[0];
    const key = `${c.label.toLowerCase()}\n${date}`;
    if (!groups.has(key)) groups.set(key, { name: c.label || 'No label', labeled: c.label !== '', date, cards: [] });
    groups.get(key).cards.push(c);
  }
  const entry = (name, date, cards) => ({ name, date, n: cards.length, ...Object.fromEntries(CLASSES.map(([key]) => [key, summarize(cards.map((c) => c[key]))])) });
  const list = [...groups.values()].sort((a, b) =>
    b.labeled - a.labeled                                                             // cards with no label go last
    || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    || a.date.localeCompare(b.date));
  const out = [entry('All images', '', captures)];
  if (list.length > 1) for (const g of list) out.push(entry(g.name, g.date, g.cards));
  return out;
}

function showStats() {
  const list = $('statsList');
  list.textContent = '';
  const fmt = (v, unit) => (v == null ? '–' : `${v.toFixed(1)}${unit}`);
  for (const g of buildStats()) {
    const block = el('div', 'stats-block');
    const head = el('div', 'stats-head'); head.append(el('b', '', g.name), el('span', '', g.date ? `${g.date} · n = ${g.n}` : `n = ${g.n}`));
    const table = el('div', 'stats-table');
    table.append(el('span'));
    for (const [key, name] of CLASSES) { const th = el('span', 'th'); th.append(el('i', `sw ${key}`), name); table.append(th); }
    for (const [row, field, unit] of [['Mean', 'mean', '%'], ['SD', 'sd', ''], ['CV', 'cv', '%']]) {
      table.append(el('span', 'th', row));
      for (const [key] of CLASSES) table.append(el('b', '', fmt(g[key][field], unit)));
    }
    block.append(head, table); list.append(block);
  }
  list.scrollTop = 0;
  $('statsModal').classList.add('active');
}

function buildStatsCsv() {
  const num = (v) => (v == null ? '' : v.toFixed(2));
  const head = ['label', 'date', 'n', ...CLASSES.flatMap(([key]) => [`${key}_mean_pct`, `${key}_sd`, `${key}_cv_pct`])];
  const rows = buildStats().map((g) => [g.name, g.date, g.n, ...CLASSES.flatMap(([key]) => [num(g[key].mean), num(g[key].sd), num(g[key].cv)])].map(csvCell).join(','));
  return [head.join(','), ...rows].join('\n') + '\n';
}

// ── Photo metadata ───────────────────────────────────────────────────────────
// The label, comment, cover, time and coordinates are written inside each downloaded photo (EXIF),
// so a photo still says where it came from after it is moved away from data.csv.

function coverText(card) {
  return `Residue ${card.residue.toFixed(1)}%, Canopy ${card.canopy.toFixed(1)}%, Soil ${card.soil.toFixed(1)}%`;
}

// Builds the EXIF block (a small TIFF file) for one card.
function exifBlock(card) {
  const encoder = new TextEncoder();
  const ascii = (text) => { const bytes = encoder.encode(text.replace(/[^\x20-\x7E]/g, '?') + '\0'); return { type: 2, count: bytes.length, bytes }; };
  const wide = (text) => {                                   // UTF-16, the form Windows reads for Title, Subject and Comments
    const bytes = new Uint8Array((text.length + 1) * 2);
    for (let i = 0; i < text.length; i++) { const code = text.charCodeAt(i); bytes[i * 2] = code & 255; bytes[i * 2 + 1] = code >> 8; }
    return { type: 1, count: bytes.length, bytes };
  };
  const raw = (bytes, type = 7) => ({ type, count: bytes.length, bytes: Uint8Array.from(bytes) });
  const numbers = (type, size, values) => {
    const bytes = new Uint8Array(values.length * size), view = new DataView(bytes.buffer);
    values.forEach((v, i) => (size === 2 ? view.setUint16(i * 2, v, true) : view.setUint32(i * 4, v, true)));
    return { type, count: type === 5 ? values.length / 2 : values.length, bytes };
  };
  const short = (v) => numbers(3, 2, [v]), long = (v) => numbers(4, 4, [v]);
  const rationals = (pairs) => numbers(5, 4, pairs.flat());
  const degrees = (value) => {                                // degrees, minutes, seconds
    const abs = Math.abs(value), d = Math.floor(abs), m = Math.floor((abs - d) * 60);
    return rationals([[d, 1], [m, 1], [Math.round(((abs - d) * 60 - m) * 60 * 10000), 10000]]);
  };

  const taken = card.local_time.replace(/-/g, ':');           // 2026:12:12 10:30:00
  // Time zone where the photo was taken: local time minus universal time, both stored in the card.
  const [Y, M, D, h, m, sec] = card.local_time.split(/[- :]/).map(Number);
  const minutes = Math.round((Date.UTC(Y, M - 1, D, h, m, sec) - Date.parse(card.timestamp)) / 60000);
  const zone = `${minutes < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(minutes) / 60))}:${pad(Math.abs(minutes) % 60)}`;

  // Windows shows these as Title (label), Subject (cover), Comments (comment), Date taken and Program name.
  const main = [
    [0x0131, ascii(`Stover ${APP_VERSION}, model ${card.model}`)],
    [0x0132, ascii(taken)],
    [0x8769, 'photo'],
    [0x9C9F, wide(coverText(card))],                          // subject
  ];
  if (card.label) main.push([0x010E, ascii(card.label)], [0x9C9B, wide(card.label)]);     // description and title
  const photo = [
    [0x9000, raw([48, 50, 51, 50])],                          // EXIF version 2.32
    [0x9003, ascii(taken)],                                   // date taken
    [0x9011, ascii(zone)],
    [0xA001, short(1)],                                       // sRGB
    [0xA002, long(NET_SIDE)], [0xA003, long(NET_SIDE)],
  ];
  if (card.comment) {
    main.push([0x9C9C, wide(card.comment)]);
    photo.push([0x9286, raw([85, 78, 73, 67, 79, 68, 69, 0, ...wide(card.comment).bytes.slice(0, -2)])]);     // user comment, "UNICODE" form
  }
  const blocks = { main, photo };
  if (card.location) {
    const { latitude, longitude, accuracy } = card.location;
    main.push([0x8825, 'gps']);
    blocks.gps = [
      [0x0000, raw([2, 3, 0, 0], 1)],
      [0x0001, ascii(latitude < 0 ? 'S' : 'N')], [0x0002, degrees(latitude)],
      [0x0003, ascii(longitude < 0 ? 'W' : 'E')], [0x0004, degrees(longitude)],
      [0x0012, ascii('WGS-84')],
      [0x001F, rationals([[Math.round((accuracy || 0) * 100), 100]])],     // horizontal error, m
    ];
  }

  // Each block is a list of 12-byte entries followed by the values that do not fit in 4 bytes.
  const even = (n) => n + (n % 2);
  const size = (entries) => 2 + entries.length * 12 + 4 + entries.reduce((sum, [, v]) => sum + (typeof v !== 'string' && v.bytes.length > 4 ? even(v.bytes.length) : 0), 0);
  const start = {}; let offset = 8;
  for (const name of Object.keys(blocks)) { blocks[name].sort((a, b) => a[0] - b[0]); start[name] = offset; offset += size(blocks[name]); }
  const out = new Uint8Array(offset), view = new DataView(out.buffer);
  out.set([73, 73, 42, 0]); view.setUint32(4, 8, true);       // little-endian TIFF header
  for (const name of Object.keys(blocks)) {
    const entries = blocks[name];
    let at = start[name], data = at + 2 + entries.length * 12 + 4;
    view.setUint16(at, entries.length, true); at += 2;
    for (const [tag, value] of entries) {
      const v = typeof value === 'string' ? long(start[value]) : value;     // a string points to another block
      view.setUint16(at, tag, true); view.setUint16(at + 2, v.type, true); view.setUint32(at + 4, v.count, true);
      if (v.bytes.length > 4) { view.setUint32(at + 8, data, true); out.set(v.bytes, data); data += even(v.bytes.length); }
      else out.set(v.bytes, at + 8);
      at += 12;
    }
  }
  return out;
}

// Returns the photo of a card with its metadata inside. The picture itself is not touched.
async function withMetadata(card) {
  try {
    const jpeg = new Uint8Array(await card.originalBlob.arrayBuffer());
    if (jpeg[0] !== 0xFF || jpeg[1] !== 0xD8) return card.originalBlob;
    const exif = exifBlock(card);
    const length = exif.length + 8;                           // segment length: 2 length bytes, "Exif\0\0", block
    if (length > 0xFFFF) return card.originalBlob;
    const segment = new Uint8Array(length + 2);
    segment.set([0xFF, 0xE1, length >> 8, length & 255, 69, 120, 105, 102, 0, 0]);
    segment.set(exif, 10);
    let cut = 2;                                              // after the JPEG start marker and the JFIF header, if there is one
    if (jpeg[2] === 0xFF && jpeg[3] === 0xE0) cut = 4 + (jpeg[4] << 8 | jpeg[5]);
    return new Blob([jpeg.subarray(0, cut), segment, jpeg.subarray(cut)], { type: 'image/jpeg' });
  } catch (error) {
    console.warn('[stover-mobile] metadata not written:', error);
    return card.originalBlob;
  }
}

// ── Download ─────────────────────────────────────────────────────────────────

// Every file is named by the time the photo was taken (the card id). The label travels inside the photo and in data.csv.

function buildCsv() {
  const head = ['label', 'local_time', 'timestamp_utc', 'latitude', 'longitude', 'gps_accuracy_m', 'residue_pct', 'canopy_pct', 'soil_pct', 'comment', 'model', 'image_file', 'mask_file'];
  const rows = [...captures].reverse().map((c) => [
    c.label, c.local_time, c.timestamp,
    c.location ? c.location.latitude.toFixed(6) : '', c.location ? c.location.longitude.toFixed(6) : '', c.location ? Math.round(c.location.accuracy) : '',
    c.residue, c.canopy, c.soil, c.comment, c.model, `${c.card_id}.jpg`, `${c.card_id}.png`,
  ].map(csvCell).join(','));
  return [head.join(','), ...rows].join('\n') + '\n';
}

async function downloadZip() {
  if (!captures.length) return;
  $('btnZip').disabled = true;
  try {
    const name = `stover_${makeId(new Date()).slice(0, 15)}`;
    const root = new JSZip().folder(name);
    for (const c of captures) {
      root.file(`images/${c.card_id}.jpg`, await withMetadata(c));
      root.file(`masks/${c.card_id}.png`, c.classifiedBlob);
    }
    root.file('data.csv', buildCsv());
    root.file('stats.csv', buildStatsCsv());
    // The images are already compressed, so they are stored as they are.
    saveAs(await root.generateAsync({ type: 'blob', compression: 'STORE' }), `${name}.zip`);
    toast('ZIP downloaded');
  } catch (error) {
    console.error(error);
    toast('The ZIP could not be created.', true, 4000);
  }
  $('btnZip').disabled = captures.length === 0;
}

// ── Screens and wiring ───────────────────────────────────────────────────────

// Swipe between Capture and Gallery, as in Canopeo-Field.
new Swiper('.swiper', {
  on: { slideChange() { document.querySelectorAll('.dot').forEach((d, i) => d.classList.toggle('active', i === this.activeIndex)); } },
});

$('captureIcon').addEventListener('click', () => $('captureInput').click());
$('captureInput').addEventListener('click', (e) => e.stopPropagation());
$('captureInput').addEventListener('change', (e) => { const file = e.target.files[0]; e.target.value = ''; handlePhoto(file); });
$('reviewImageBox').addEventListener('click', () => {
  if (!pending || !pending.maskUrl) return;
  showingMask = !showingMask; $('tapHint').hidden = true; showReview();
});
$('btnDiscard').addEventListener('click', closeReview);
$('btnSave').addEventListener('click', savePending);
$('btnZip').addEventListener('click', downloadZip);

$('aboutVersion').textContent = APP_VERSION;
$('aboutModel').textContent = MODEL_NAME;
$('btnAbout').addEventListener('click', () => $('aboutModal').classList.add('active'));
$('btnAboutClose').addEventListener('click', () => $('aboutModal').classList.remove('active'));
$('btnStats').addEventListener('click', showStats);
$('btnStatsClose').addEventListener('click', () => $('statsModal').classList.remove('active'));

// Light theme for sunlight, dark theme otherwise. The choice is remembered on this device.
$('btnTheme').addEventListener('click', () => {
  const theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]').content = theme === 'light' ? '#ffffff' : '#0f110e';
  try { localStorage.setItem(THEME_KEY, theme); } catch (_) {}
});
$('btnClear').addEventListener('click', deleteAll);

$('label').addEventListener('input', rememberLabel);
$('labelRepeat').addEventListener('change', rememberLabel);

(async function start() {
  restoreLabel();
  startGPS();
  modelReady = loadModel().catch((error) => {
    console.error(error);
    $('modelText').textContent = 'Model failed to load';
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
  renderGallery();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('service-worker.js').catch((e) => console.warn(e));
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});   // ask the browser not to clear saved photos
})();
