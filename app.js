/* Ses İzi — 1. Tanıt · 2. Yakala · 3. Dinle
 * Tüm veri yalnızca bu cihazın tarayıcı depolamasında (IndexedDB / localStorage) tutulur. */

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const statusEl = $('#status');

const SR = 16000;                 // işleme hattı hızı
const BLOCK = 320;                // 20 ms
const PREROLL_BLOCKS = 70;        // ≈1,4 sn ön-tampon
const SCORE_WIN_BLOCKS = 60;      // puanlama penceresi ≈1,2 sn (yalnızca konuşma blokları)
const MAX_SEG_BLOCKS = 1500;      // tek kayıt en fazla 30 sn (gereksiz uzun kayıt alınmaz)
const TAIL_BLOCKS = 25;           // kayıt sonuna ≈0,5 sn kuyruk
const ENR_TARGET_VOICED = 4.0;    // sn (≈8 sn konuşmaya karşılık gelir)
const ENR_MIN_SLICES = 4;
const DEBUG = false;

const SENS = {
  normal: { ratio: 3.0, absMin: 0.0012, thrScale: 1.0 },
  far:    { ratio: 1.9, absMin: 0.0005, thrScale: 0.72 }
};

const LANGS = [
  ['tr', 'Türkçe', 'turkish'], ['en', 'İngilizce', 'english'], ['de', 'Almanca', 'german'],
  ['fr', 'Fransızca', 'french'], ['es', 'İspanyolca', 'spanish'], ['it', 'İtalyanca', 'italian'],
  ['ru', 'Rusça', 'russian'], ['ar', 'Arapça', 'arabic'], ['az', 'Azerice', 'azerbaijani'],
  ['fa', 'Farsça', 'persian'], ['pt', 'Portekizce', 'portuguese'], ['nl', 'Felemenkçe', 'dutch']
];

function log(...a) { if (DEBUG) console.log('[Sesİzi]', ...a); }
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0; return (c === 'x' ? r : (r & 3) | 8).toString(16);
  });
}

function setStatus(msg, isError = false) {
  statusEl.textContent = msg;
  statusEl.style.color = isError ? 'var(--danger)' : '';
  log('STATUS', msg);
}

function lsGet(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch {} }
function ssGet(k, d) { try { const v = sessionStorage.getItem(k); return v === null ? d : v; } catch { return d; } }
function ssSet(k, v) { try { sessionStorage.setItem(k, v); } catch {} }

function mergeBuffers(list) {
  let total = 0; for (const b of list) total += b.length;
  const out = new Float32Array(total); let o = 0;
  for (const b of list) { out.set(b, o); o += b.length; }
  return out;
}

function rmsOf(x) { let s = 0; for (let i = 0; i < x.length; i++) s += x[i] * x[i]; return Math.sqrt(s / (x.length || 1)); }
function peakOf(x) { let p = 0; for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > p) p = a; } return p; }
const toDb = v => 20 * Math.log10(Math.max(v, 1e-8));
function rmsToPercent(rms) { return clamp(Math.round(((toDb(rms) + 60) / 50) * 100), 0, 100); }

function fmtDur(sec) { const s = Math.round(sec); return s >= 60 ? `${Math.floor(s / 60)} dk ${s % 60} sn` : `${s} sn`; }
function fmtClock(sec) { const m = Math.floor(sec / 60), s = Math.floor(sec % 60); return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0'); }
function fmtDate(ts) { return new Date(ts).toLocaleString('tr-TR', { dateStyle: 'short', timeStyle: 'medium' }); }

/* ---------- WAV ---------- */
function float32ToWav(samples, rate = SR) {
  const buf = new ArrayBuffer(44 + samples.length * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, samples.length * 2, true);
  let o = 44;
  for (let i = 0; i < samples.length; i++, o += 2) {
    const s = clamp(samples[i], -1, 1);
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

async function wavToFloat32(blob) {
  const v = new DataView(await blob.arrayBuffer());
  let p = 12, dataOff = -1, dataLen = 0;
  while (p + 8 <= v.byteLength) {
    const id = String.fromCharCode(v.getUint8(p), v.getUint8(p + 1), v.getUint8(p + 2), v.getUint8(p + 3));
    const len = v.getUint32(p + 4, true);
    if (id === 'data') { dataOff = p + 8; dataLen = Math.min(len, v.byteLength - dataOff); break; }
    p += 8 + len + (len & 1);
  }
  if (dataOff < 0) throw new Error('Geçersiz WAV dosyası');
  const n = dataLen >> 1, out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = v.getInt16(dataOff + i * 2, true) / 32768;
  return out;
}

/* Kayıt iyileştirme: kısık sesi güçlendir + taşmayı önleyen yumuşak sınırlayıcı */
function enhance(samples) {
  const rms = rmsOf(samples);
  const gain = Math.min(30, 0.1 / Math.max(rms, 1e-5));       // hedef RMS ≈ 0,1 (en çok +30x)
  const out = new Float32Array(samples.length);
  const knee = 0.6;
  for (let i = 0; i < samples.length; i++) {
    const y = samples[i] * gain, a = Math.abs(y);
    out[i] = a <= knee ? y : Math.sign(y) * (knee + (1 - knee) * Math.tanh((a - knee) / (1 - knee)));
  }
  return out;
}

/* ---------- Tarayıcı desteği ve Türkçe hata mesajları ---------- */
class UserError extends Error {}

function checkSupport() {
  if (!window.isSecureContext)
    throw new UserError('Mikrofon yalnızca HTTPS (güvenli bağlam) üzerinden çalışır. Uygulamayı https:// adresinden açın.');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)
    throw new UserError('Bu tarayıcı mikrofon erişimini (getUserMedia) desteklemiyor. Android’de güncel Chrome kullanın.');
  if (!window.AudioContext || !window.AudioWorkletNode)
    throw new UserError('Bu tarayıcı AudioWorklet’i desteklemiyor. Tarayıcınızı güncelleyin.');
  if (!window.Worker) throw new UserError('Bu tarayıcı Web Worker desteklemiyor.');
}

function micErrorMessage(err) {
  if (err instanceof UserError) return err.message;
  switch (err && err.name) {
    case 'NotAllowedError': case 'PermissionDeniedError':
      return 'Mikrofon izni reddedildi. Adres çubuğundaki kilit simgesine dokunup mikrofona izin verin (veya Android Ayarlar › Uygulamalar › Tarayıcı › İzinler), sonra tekrar deneyin.';
    case 'NotFoundError': case 'DevicesNotFoundError':
      return 'Bu cihazda mikrofon bulunamadı. Bir mikrofon bağlayın veya cihaz ayarlarını kontrol edin.';
    case 'NotReadableError': case 'TrackStartError':
      return 'Mikrofon açılamadı; başka bir uygulama kullanıyor olabilir. Diğer uygulamaları kapatıp tekrar deneyin.';
    case 'OverconstrainedError':
      return 'Mikrofon istenen ham ses ayarlarını desteklemiyor.';
    case 'SecurityError':
      return 'Güvenlik nedeniyle mikrofona erişilemedi. Uygulamayı HTTPS üzerinden açın.';
    case 'NotSupportedError':
      return 'Mikrofon bu bağlamda kullanılamıyor. Sayfa HTTPS üzerinden açılmalı ve mikrofon izni verilmelidir.';
    case 'AbortError':
      return 'Mikrofon isteği iptal edildi. Tekrar deneyin.';
    default:
      return 'Mikrofon başlatılamadı: ' + ((err && err.message) || 'bilinmeyen hata');
  }
}

/* ---------- IndexedDB ---------- */
const DB_NAME = 'ses-izi-db', DB_VERSION = 2;
let db;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (ev) => {
      const d = req.result;
      if (ev.oldVersion < 2 && d.objectStoreNames.contains('profiles')) d.deleteObjectStore('profiles'); // eski MFCC profil biçimi uyumsuz
      if (!d.objectStoreNames.contains('profiles')) d.createObjectStore('profiles', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('recordings')) d.createObjectStore('recordings', { keyPath: 'id' });
    };
    req.onsuccess = () => { db = req.result; resolve(db); };
    req.onerror = () => reject(req.error);
  });
}
const idbReq = (store, mode, fn) => new Promise((res, rej) => {
  const tx = db.transaction(store, mode); const r = fn(tx.objectStore(store));
  tx.oncomplete = () => res(r && r.result); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error);
});
const idbPut = (s, v) => idbReq(s, 'readwrite', o => o.put(v));
const idbGetAll = (s) => idbReq(s, 'readonly', o => o.getAll());
const idbGet = (s, id) => idbReq(s, 'readonly', o => o.get(id));
const idbDelete = (s, id) => idbReq(s, 'readwrite', o => o.delete(id));
function idbClearAll() {
  return new Promise((res, rej) => {
    const tx = db.transaction(['profiles', 'recordings'], 'readwrite');
    tx.objectStore('profiles').clear(); tx.objectStore('recordings').clear();
    tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
  });
}

/* ---------- Rıza ve görünür aktiflik göstergesi ---------- */
let consent = ssGet('sesizi.consent', '0') === '1';
function renderConsent() {
  $('#consentCheck').checked = consent;
  $('#consentBox').classList.toggle('ok', consent);
}
$('#consentCheck').onchange = (e) => { consent = e.target.checked; ssSet('sesizi.consent', consent ? '1' : '0'); renderConsent(); };
function requireConsent() {
  if (consent) return true;
  setStatus('Önce sayfanın üstündeki açık rıza onayını işaretleyin.', true);
  const box = $('#consentBox'); box.scrollIntoView({ block: 'center' });
  box.animate([{ outline: '3px solid var(--danger)' }, { outline: '3px solid transparent' }], { duration: 1200 });
  return false;
}

function setBanner(on, recording = false) {
  const b = $('#micBanner');
  b.hidden = !on;
  b.classList.toggle('rec', on && recording);
  $('#micBannerText').textContent = recording ? 'KAYIT YAPILIYOR — MİKROFON AKTİF' : 'MİKROFON AKTİF — DİNLENİYOR';
  document.title = on ? (recording ? '🔴 ' : '● ') + 'Ses İzi' : 'Ses İzi';
}

/* ---------- Wake Lock ---------- */
let wakeLock = null;
async function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch (e) { log('wakeLock', e.message); }
}
async function releaseWakeLock() { if (wakeLock) { try { await wakeLock.release(); } catch {} wakeLock = null; } }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && mic.active) requestWakeLock();
});

/* ---------- Ses işleyici worker ---------- */
let vw = null;
const vPending = new Map();
let vReq = 0;
try {
  vw = new Worker('./voice-worker.js');
  vw.onmessage = ({ data }) => {
    const p = vPending.get(data.id); if (!p) return;
    vPending.delete(data.id);
    data.type === 'error' ? p.rej(new Error(data.message)) : p.res(data);
  };
  vw.onerror = (e) => {
    setStatus('Ses işleyici hatası: ' + (e.message || 'bilinmeyen'), true);
    for (const p of vPending.values()) p.rej(new Error('worker'));
    vPending.clear();
  };
} catch (e) { setStatus('Ses işleyici yüklenemedi.', true); }

function vcall(msg) {
  return new Promise((res, rej) => {
    if (!vw) return rej(new Error('Ses işleyici yok'));
    const id = ++vReq; vPending.set(id, { res, rej });
    vw.postMessage({ ...msg, id });
  });
}

/* ---------- Mikrofon motoru (ham ses, 16 kHz mono, hoparlöre çıkış YOK) ---------- */
const mic = { active: false, stream: null, ctx: null, node: null, source: null, sink: null, onBlock: null, blocks: 0, watchdog: 0 };

async function buildGraph(rate) {
  const ctx = rate ? new AudioContext({ sampleRate: rate, latencyHint: 'interactive' }) : new AudioContext({ latencyHint: 'interactive' });
  try {
    await ctx.audioWorklet.addModule('./capture-processor.js');
    const source = ctx.createMediaStreamSource(mic.stream);
    const node = new AudioWorkletNode(ctx, 'capture-processor', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit'
    });
    // Çıkış ctx.destination'a (hoparlör) BAĞLANMAZ; hiçbir yere dinlenmeyen bir MediaStream hedefine akar.
    const sink = ctx.createMediaStreamDestination();
    source.connect(node); node.connect(sink);
    node.port.onmessage = (e) => { mic.blocks++; if (mic.onBlock) mic.onBlock(e.data.pcm); };
    if (ctx.state === 'suspended') await ctx.resume();
    Object.assign(mic, { ctx, node, source, sink });
    log('AudioContext hızı:', ctx.sampleRate);
  } catch (e) { try { await ctx.close(); } catch {} throw e; }
}

async function micStart(onBlock) {
  checkSupport();
  if (mic.active) { mic.onBlock = onBlock; return; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }
    });
  } catch (e) {
    if (e && e.name === 'OverconstrainedError') {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    } else throw e;
  }
  mic.stream = stream; mic.onBlock = onBlock; mic.blocks = 0;
  try {
    try { await buildGraph(SR); }              // önce doğrudan 16 kHz bağlam
    catch (e) { log('16 kHz bağlam olmadı, varsayılan hız:', e.message); await buildGraph(0); }
  } catch (e) {
    stream.getTracks().forEach(t => t.stop()); mic.stream = null;
    throw e;
  }
  const track = stream.getAudioTracks()[0];
  if (track) {
    log('mikrofon ayarları', JSON.stringify(track.getSettings()));
    track.onended = () => { if (mic.active) { setStatus('Mikrofon bağlantısı kesildi.', true); stopEverything(); } };
  }
  mic.active = true;
  setBanner(true);
  requestWakeLock();
  mic.watchdog = setTimeout(() => {
    if (mic.active && mic.blocks === 0) { setStatus('Mikrofondan ses akışı alınamıyor.', true); stopEverything(); }
  }, 3000);
}

async function micStop() {
  clearTimeout(mic.watchdog);
  const { node, stream, ctx } = mic;
  mic.active = false; mic.onBlock = null;
  Object.assign(mic, { node: null, stream: null, ctx: null, source: null, sink: null });
  if (node) { try { node.port.postMessage({ type: 'stop' }); node.port.onmessage = null; node.disconnect(); } catch {} }
  if (stream) stream.getTracks().forEach(t => { t.onended = null; t.stop(); });
  if (ctx) { try { await ctx.close(); } catch {} }
  setBanner(false);
  await releaseWakeLock();
}

/* ---------- Uyarlanabilir gürültü tabanlı VAD ---------- */
class Vad {
  constructor() { this.reset(); }
  reset() { this.calib = []; this.ready = false; this.nf = 0.0005; this.speech = false; this.hang = 0; }
  threshold(ratio, absMin) { return Math.max(this.nf * ratio, absMin); }
  step(rms, ratio, absMin) {
    if (!this.ready) {
      this.calib.push(rms);
      if (this.calib.length >= 50) {                       // 50 × 20 ms = 1 sn
        const s = [...this.calib].sort((a, b) => a - b);
        this.nf = clamp(s[s.length >> 1], 1e-4, 0.05); this.ready = true; this.calib = [];
        return 'ready';
      }
      return 'calibrating';
    }
    const on = this.threshold(ratio, absMin);
    const thr = this.speech ? on * 0.8 : on;               // histerezis
    if (rms > thr) { this.speech = true; this.hang = 8; this.nf = Math.min(0.05, this.nf * 1.0002); }
    else {
      if (this.hang > 0) this.hang--; else this.speech = false;
      this.nf = clamp(this.nf + (rms - this.nf) * 0.05, 1e-4, 0.05);
    }
    return 'ok';
  }
}

function pauseAllPlayback() { $$('audio').forEach(a => { try { a.pause(); } catch {} }); }

/* =====================================================================
 *  1. TANIT
 * ===================================================================== */
const enr = {
  mode: null, session: 0, vad: new Vad(), slice: [], sliceLen: 0, slices: [], voiced: 0,
  inflight: 0, holding: false, finishing: false, rejected: 0, lastUi: 0
};

function enrollUi() { return enr.mode === 'auto'
  ? { screen: '#autoScreen', prog: '#autoProg', pct: '#autoPct', level: '#autoLevel', hint: '#autoHint' }
  : { screen: '#manualScreen', prog: '#manualProg', pct: '#manualPct', level: '#manualLevel', hint: '#manualHint' }; }

function enrollProgress() {
  const p = Math.min(1, enr.voiced / 100 / ENR_TARGET_VOICED);
  return Math.round((enr.slices.length < ENR_MIN_SLICES ? Math.min(p, 0.99) : p) * 100);
}

function renderEnrollProgress() {
  if (!enr.mode) return;
  const u = enrollUi(), pct = enrollProgress();
  $(u.prog).style.width = pct + '%'; $(u.pct).textContent = '%' + pct;
}

async function startEnroll(mode) {
  if (!requireConsent()) return;
  if (cap.active) { setStatus('Önce yakalamayı durdurun.', true); return; }
  Object.assign(enr, { mode, session: enr.session + 1, slice: [], sliceLen: 0, slices: [], voiced: 0, inflight: 0, holding: false, finishing: false, rejected: 0 });
  enr.vad.reset();
  const u = enrollUi();
  $(u.screen).hidden = false;
  $(u.prog).style.width = '0%'; $(u.pct).textContent = '%0'; $(u.level).style.width = '0%';
  $(u.hint).textContent = 'Mikrofon açılıyor…';
  if (mode === 'manual') $('#btnHold').disabled = true;
  try {
    await micStart(onEnrollBlock);
    $(u.hint).textContent = 'Ortam ölçülüyor… 1 sn sessiz kalın.';
  } catch (e) {
    enr.mode = null; $(u.screen).hidden = true;
    setStatus(micErrorMessage(e), true);
  }
}

function resetEnroll() {
  enr.session++; enr.slice = []; enr.sliceLen = 0; enr.slices = []; enr.voiced = 0; enr.rejected = 0; enr.inflight = 0;
  enr.finishing = false;
  renderEnrollProgress();
  if (enr.mode) $(enrollUi().hint).textContent = enr.mode === 'auto'
    ? 'Sıfırlandı. Hedef kişi konuşsun…' : 'Sıfırlandı. “Yakala”ya basılı tutarak yeniden başlayın.';
}

async function cancelEnroll(msg = 'Tanıtma iptal edildi.') {
  if (!enr.mode) return;
  const u = enrollUi();
  enr.session++; enr.mode = null; enr.holding = false;
  $(u.screen).hidden = true;
  $('#btnHold').classList.remove('down');
  await micStop();
  setStatus(msg);
}

function onEnrollBlock(block) {
  if (!enr.mode || enr.finishing) return;
  const rms = rmsOf(block), peak = peakOf(block);
  const st = enr.vad.step(rms, 3.5, 0.003);
  const u = enrollUi();

  const now = performance.now();
  if (now - enr.lastUi > 80) {
    enr.lastUi = now;
    const pct = rmsToPercent(rms);
    $(u.level).style.width = pct + '%';
    if (enr.mode === 'auto') $('#autoLevelText').textContent = `Ses: %${pct}`;
  }
  if (st === 'calibrating') return;
  if (st === 'ready') {
    $(u.hint).textContent = enr.mode === 'auto'
      ? 'Hedef kişi şimdi konuşsun. Yalnızca temiz konuşma öğrenilir.'
      : 'Hedef kişi konuştukça “Yakala”ya basılı tutun, sustuğunda bırakın.';
    if (enr.mode === 'manual') $('#btnHold').disabled = false;
  }

  const clean = enr.vad.speech && rms >= Math.max(enr.vad.nf * 4, 0.003) && peak < 0.98;
  const collecting = enr.mode === 'auto' || enr.holding;
  if (collecting && clean) {
    enr.slice.push(block); enr.sliceLen += block.length;
    if (enr.sliceLen >= SR) flushSlice(false);
  }
}

function flushSlice(partial) {
  if (!enr.slice.length) return;
  const samples = mergeBuffers(enr.slice); enr.slice = []; enr.sliceLen = 0;
  if (samples.length < SR * 0.5) return;
  const session = enr.session; enr.inflight++;
  vcall({ type: 'analyze', samples }).then(({ summary }) => {
    if (session !== enr.session || !enr.mode) return;
    enr.inflight--;
    if (summary.n >= 15) {
      enr.slices.push(summary); enr.voiced += summary.n; enr.rejected = 0;
      renderEnrollProgress();
      $(enrollUi().hint).textContent = `Temiz konuşma toplandı: ${(enr.voiced / 100).toFixed(1)} / ${ENR_TARGET_VOICED} sn`;
      if (enrollProgress() >= 100) finishEnroll();
    } else {
      enr.rejected++;
      $(enrollUi().hint).textContent = 'Konuşma karakteristiği bulunamadı (gürültü/fısıltı?). Mikrofona yaklaşıp net konuşun.';
    }
  }).catch(err => { if (session === enr.session) { enr.inflight--; setStatus('Analiz hatası: ' + err.message, true); } });
}

async function finishEnroll() {
  if (enr.finishing) return;
  enr.finishing = true;
  const u = enrollUi(), slices = enr.slices.slice(), session = enr.session;
  $(u.hint).textContent = 'Profil kaydediliyor…';
  try {
    const { profile } = await vcall({ type: 'profile', slices });
    if (session !== enr.session) return;
    const profiles = await idbGetAll('profiles');
    const order = profiles.reduce((m, p) => Math.max(m, p.order || 0), 0) + 1;
    const rec = {
      id: uuid(), name: `${order}. kişi`, order, createdAt: Date.now(), version: 2,
      mean: profile.mean, sigma: profile.sigma, f0: profile.f0, thr: profile.thr, selfScore: profile.selfScore,
      voicedFrames: profile.voicedFrames
    };
    await idbPut('profiles', rec);
    const screen = u.screen;
    enr.mode = null; enr.holding = false;
    $(screen).hidden = true; $('#btnHold').classList.remove('down');
    await micStop();
    lsSet('sesizi.target', rec.id);
    await renderPeople();
    setStatus(`“${rec.name}” kaydedildi (tutarlılık %${Math.round(profile.selfScore * 100)}). Yakalamaya geçildi.`);
    go('capture');
  } catch (e) {
    enr.finishing = false;
    setStatus('Profil kaydedilemedi: ' + e.message, true);
  }
}

$('#btnAuto').onclick = () => startEnroll('auto');
$('#btnManual').onclick = () => startEnroll('manual');
$('#autoReset').onclick = $('#manualReset').onclick = resetEnroll;
$('#autoCancel').onclick = $('#manualCancel').onclick = () => cancelEnroll();

const holdBtn = $('#btnHold');
holdBtn.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  if (holdBtn.disabled || !enr.mode || !enr.vad.ready) return;
  try { holdBtn.setPointerCapture(e.pointerId); } catch {}
  enr.holding = true; holdBtn.classList.add('down');
});
const releaseHold = () => {
  if (!enr.holding) return;
  enr.holding = false; holdBtn.classList.remove('down');
  flushSlice(true);
};
['pointerup', 'pointercancel', 'lostpointercapture'].forEach(ev => holdBtn.addEventListener(ev, releaseHold));
['contextmenu', 'selectstart', 'dragstart'].forEach(ev => holdBtn.addEventListener(ev, e => e.preventDefault()));

/* ---- Kayıtlı kişiler ---- */
function armDelete(btn, onConfirm, idleText = 'Sil') {
  let timer = 0, armed = false;
  btn.onclick = (e) => {
    e.stopPropagation();
    if (!armed) {
      armed = true; btn.textContent = 'Emin misin? Dokun'; btn.classList.add('armed');
      timer = setTimeout(() => { armed = false; btn.textContent = idleText; btn.classList.remove('armed'); }, 4000);
    } else {
      clearTimeout(timer); armed = false; btn.textContent = idleText; btn.classList.remove('armed'); onConfirm();
    }
  };
}

async function renderPeople() {
  const profiles = (await idbGetAll('profiles')).sort((a, b) => (a.order || 0) - (b.order || 0));
  const box = $('#peopleList');
  box.innerHTML = '';
  if (!profiles.length) box.innerHTML = '<p class="empty">Henüz kişi yok.</p>';
  for (const p of profiles) {
    const row = document.createElement('div'); row.className = 'person';
    row.innerHTML = `<div class="name">${escapeHtml(p.name)}<small>${new Date(p.createdAt).toLocaleDateString('tr-TR')} · tutarlılık %${Math.round((p.selfScore || 0) * 100)}</small></div>
      <button type="button" class="alt" data-rename>Adlandır</button>
      <button type="button" class="danger" data-del>Sil</button>`;
    row.querySelector('[data-rename]').onclick = () => startRename(row, p);
    armDelete(row.querySelector('[data-del]'), async () => {
      await idbDelete('profiles', p.id);
      if (lsGet('sesizi.target') === p.id) localStorage.removeItem('sesizi.target');
      await refreshPeopleViews(); setStatus(`“${p.name}” profili silindi.`);
    });
    box.appendChild(row);
  }
  fillTargetSelect(profiles);
}

function startRename(row, p) {
  const nameDiv = row.querySelector('.name');
  const input = document.createElement('input');
  input.type = 'text'; input.value = p.name; input.maxLength = 30; input.setAttribute('aria-label', 'Yeni ad');
  nameDiv.replaceWith(input);
  const btn = row.querySelector('[data-rename]'); btn.textContent = 'Kaydet';
  input.focus(); input.select();
  const save = async () => {
    const name = input.value.trim() || p.name;
    const cur = await idbGet('profiles', p.id);
    if (cur) { cur.name = name; await idbPut('profiles', cur); }
    await refreshPeopleViews(); setStatus(`Ad güncellendi: “${name}”.`);
  };
  btn.onclick = save;
  input.onkeydown = (e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') renderPeople(); };
}

async function refreshPeopleViews() {
  await renderPeople();
  if ($('#listen').classList.contains('active')) await renderRecordings();
}

/* =====================================================================
 *  2. YAKALA
 * ===================================================================== */
const cap = {
  active: false, vad: new Vad(), profile: null, personId: null, personName: '', sens: 'normal',
  preroll: [], win: [], scoring: false, blockCount: 0, lastScoreBlock: 0, sinceSpeech: 999,
  smooth: 0, hasScore: false, captured: false, belowBlocks: 0, seg: null,
  thrOn: 0.5, thrOff: 0.38, lastRms: 0, peakHold: 0, startedAt: 0, timer: 0, ui: 0, token: 0, saved: 0
};

function fillTargetSelect(profiles) {
  const sel = $('#targetSelect');
  const cur = sel.value || lsGet('sesizi.target', '');
  sel.innerHTML = profiles.length ? '' : '<option value="">(önce kişi tanıtın)</option>';
  for (const p of profiles) { const o = document.createElement('option'); o.value = p.id; o.textContent = p.name; sel.appendChild(o); }
  if (profiles.some(p => p.id === cur)) sel.value = cur;
  else if (profiles.length) sel.value = profiles[profiles.length - 1].id;
}
$('#targetSelect').onchange = (e) => lsSet('sesizi.target', e.target.value);
$('#sensSelect').onchange = (e) => { lsSet('sesizi.sens', e.target.value); if (cap.active) { cap.sens = e.target.value; applyThresholds(); } };

function applyThresholds() {
  const s = SENS[cap.sens];
  cap.thrOn = clamp(cap.profile.thr * s.thrScale, 0.18, 0.7);
  cap.thrOff = cap.thrOn * 0.75;                                   // çift eşik (histerezis)
  $('#matchThrMark').style.left = Math.round(cap.thrOn * 100) + '%';
}

function setCatch(state) {
  const el = $('#catchIndicator');
  el.className = 'catch ' + state;
  el.textContent = state === 'on' ? 'YAKALANIYOR' : state === 'off' ? 'YAKALANMIYOR' : state === 'idle' ? 'HAZIR' : 'ÖLÇÜLÜYOR…';
}

async function startCapture() {
  if (cap.active || enr.mode) return;
  if (!requireConsent()) return;
  const id = $('#targetSelect').value;
  const prof = id && await idbGet('profiles', id);
  if (!prof) { setStatus('Önce 1. Tanıt adımında bir kişi tanıtın ve hedefi seçin.', true); return; }

  pauseAllPlayback();
  $('#btnStartCapture').disabled = true;
  const token = ++cap.token;
  Object.assign(cap, {
    profile: { mean: prof.mean, sigma: prof.sigma, f0: prof.f0, thr: prof.thr }, personId: prof.id, personName: prof.name,
    sens: $('#sensSelect').value, preroll: [], win: [], scoring: false, blockCount: 0, lastScoreBlock: 0, sinceSpeech: 999,
    smooth: 0, hasScore: false, captured: false, belowBlocks: 0, seg: null, lastRms: 0, peakHold: 0, saved: 0
  });
  cap.vad.reset(); applyThresholds();
  try {
    await micStart(onCaptureBlock);
  } catch (e) {
    $('#btnStartCapture').disabled = false;
    setStatus(micErrorMessage(e), true); $('#captureHint').textContent = 'Mikrofon açılamadı.';
    return;
  }
  if (token !== cap.token) { await micStop(); return; }
  cap.active = true; cap.startedAt = performance.now();
  $('#btnStopCapture').disabled = false;
  $('#btnStartCapture').textContent = 'Dinleniyor…';
  setCatch('calib');
  $('#captureHint').textContent = 'Ortam ölçülüyor… 1 sn sessiz kalın.';
  setStatus(`“${prof.name}” dinleniyor. Mikrofon AKTİF.`);
  cap.timer = setInterval(updateCaptureUi, 100);
}

function onCaptureBlock(block) {
  if (!cap.active) return;
  const rms = rmsOf(block), s = SENS[cap.sens];
  cap.lastRms = rms; cap.peakHold = Math.max(rms, cap.peakHold * 0.92);
  const st = cap.vad.step(rms, s.ratio, s.absMin);
  if (st === 'calibrating') return;
  if (st === 'ready') {
    setCatch('off');
    $('#captureHint').textContent = `Dinleniyor… (eşik ${toDb(cap.vad.threshold(s.ratio, s.absMin)).toFixed(0)} dB)`;
  }

  const blk = new Float32Array(block);
  cap.preroll.push(blk); if (cap.preroll.length > PREROLL_BLOCKS) cap.preroll.shift();
  cap.blockCount++;

  if (cap.vad.speech) {
    // Duraksamadan sonra konuşan kişi değişmiş olabilir: eski sesi puanlama penceresinden at
    if (cap.sinceSpeech > 15) { cap.win = []; cap.hasScore = false; }
    cap.win.push(blk); if (cap.win.length > SCORE_WIN_BLOCKS) cap.win.shift();
    cap.sinceSpeech = 0;
    if (cap.win.length >= 30 && !cap.scoring && cap.blockCount - cap.lastScoreBlock >= 12) requestScore();
  } else {
    cap.sinceSpeech++;
    if (cap.sinceSpeech > 40) cap.smooth *= 0.95;                   // sessizlikte skor yavaşça söner
  }

  // çift eşikli yakalama kararı
  let started = false;
  if (!cap.captured) {
    if (cap.smooth >= cap.thrOn) {
      cap.captured = true; cap.belowBlocks = 0; started = true;
      cap.seg = { blocks: cap.preroll.slice(), lastSpeech: cap.preroll.length - 1, maxSim: cap.smooth, startedAt: Date.now() - cap.preroll.length * 20 };
      setBanner(true, true);
    }
  } else if (cap.smooth < cap.thrOff) {
    if (++cap.belowBlocks >= 25) { cap.captured = false; finalizeSegment(); }
  } else cap.belowBlocks = 0;

  if (cap.seg && !started) {
    cap.seg.blocks.push(blk);
    if (cap.vad.speech) cap.seg.lastSpeech = cap.seg.blocks.length - 1;
    if (cap.smooth > cap.seg.maxSim) cap.seg.maxSim = cap.smooth;
    if (cap.seg.blocks.length >= MAX_SEG_BLOCKS) {                  // çok uzun kesit: böl
      finalizeSegment();
      if (cap.captured) cap.seg = { blocks: [], lastSpeech: 0, maxSim: cap.smooth, startedAt: Date.now() }, setBanner(true, true);
    }
  }
}

function requestScore() {
  cap.scoring = true; cap.lastScoreBlock = cap.blockCount;
  const token = cap.token, samples = mergeBuffers(cap.win);
  vcall({ type: 'score', samples, profile: cap.profile }).then(r => {
    if (!cap.active || token !== cap.token) return;
    if (r.similarity != null) {
      cap.smooth = cap.hasScore ? 0.5 * cap.smooth + 0.5 * r.similarity : r.similarity;
      cap.hasScore = true;
    }
  }).catch(e => log('skor hatası', e.message)).finally(() => { cap.scoring = false; });
}

async function finalizeSegment() {
  const seg = cap.seg; cap.seg = null;
  if (!cap.captured && mic.active) setBanner(true, false);
  if (!seg) return;
  const end = Math.min(seg.blocks.length, seg.lastSpeech + 1 + TAIL_BLOCKS);
  const raw = mergeBuffers(seg.blocks.slice(0, end));
  const dur = raw.length / SR;
  if (dur < 0.8) { log('çok kısa kesit atıldı', dur); return; }
  const rec = {
    id: uuid(), personId: cap.personId, personName: cap.personName, timestamp: seg.startedAt, duration: dur,
    levelDb: toDb(rmsOf(raw)), similarity: seg.maxSim, wav: float32ToWav(enhance(raw), SR), transcript: null, source: 'capture'
  };
  try {
    await idbPut('recordings', rec); cap.saved++;
    setStatus(`Kayıt eklendi (${fmtDur(dur)}, eşleşme %${Math.round(seg.maxSim * 100)}). Toplam: ${cap.saved}`);
    if ($('#listen').classList.contains('active')) renderRecordings();
  } catch (e) { setStatus('Kayıt kaydedilemedi: ' + e.message, true); }
}

function updateCaptureUi() {
  if (!cap.active) return;
  $('#sessionTime').textContent = fmtClock((performance.now() - cap.startedAt) / 1000);
  if (!cap.vad.ready) { $('#captureLevel > i').style.width = rmsToPercent(cap.lastRms) + '%'; return; }
  const db = toDb(cap.peakHold);
  $('#dbText').textContent = (db < -79 ? '−∞' : db.toFixed(0)) + ' dB';
  $('#captureLevel > i').style.width = rmsToPercent(cap.peakHold) + '%';
  const m = Math.round(clamp(cap.smooth, 0, 1) * 100);
  $('#matchText').textContent = '%' + m;
  $('#matchBar > i').style.width = m + '%';
  setCatch(cap.captured ? 'on' : 'off');
}

async function stopCapture(navigate = true) {
  if (!cap.active && !mic.active) return;
  cap.active = false; cap.token++;
  clearInterval(cap.timer);
  if (cap.captured || cap.seg) { cap.captured = false; await finalizeSegment(); }
  await micStop();                                                   // mikrofon akışı serbest bırakılır
  $('#btnStartCapture').disabled = false; $('#btnStartCapture').textContent = 'Dinlemeyi Başlat';
  $('#btnStopCapture').disabled = true;
  $('#captureLevel > i').style.width = '0%'; $('#matchBar > i').style.width = '0%';
  $('#dbText').textContent = '— dB'; $('#matchText').textContent = '%0';
  setCatch('idle'); $('#captureHint').textContent = 'Durduruldu. Mikrofon kapalı.';
  setStatus(`Yakalama durduruldu. ${cap.saved} kayıt eklendi.`);
  if (navigate) { listenFilter = cap.personId || 'all'; go('listen'); }
}

async function stopEverything() {
  if (cap.active) await stopCapture(false);
  if (enr.mode) await cancelEnroll('Mikrofon durdu; tanıtma iptal edildi.');
  if (mic.active) await micStop();
}

$('#btnStartCapture').onclick = startCapture;
$('#btnStopCapture').onclick = () => stopCapture(true);

/* =====================================================================
 *  3. DİNLE + YAZIYA DÖKME
 * ===================================================================== */
let listenFilter = 'all';
let blobUrls = [];
const trActive = new Set();

async function peopleNames() {
  const map = new Map();
  for (const p of await idbGetAll('profiles')) map.set(p.id, p.name);
  return map;
}

async function renderChips(recs, names) {
  const ids = new Map();
  for (const [id, n] of names) ids.set(id, n);
  for (const r of recs) if (r.personId && !ids.has(r.personId)) ids.set(r.personId, r.personName || 'Silinmiş kişi');
  const hasUploads = recs.some(r => !r.personId);
  const chips = $('#chips'); chips.innerHTML = '';
  const add = (id, label) => {
    const b = document.createElement('button'); b.type = 'button';
    b.className = 'chip' + (listenFilter === id ? ' active' : ''); b.textContent = label;
    b.onclick = () => { listenFilter = id; renderRecordings(); };
    chips.appendChild(b);
  };
  add('all', 'Tümü');
  for (const [id, n] of ids) add(id, n);
  if (hasUploads) add('uploads', 'Yüklenen');
  if (listenFilter !== 'all' && !ids.has(listenFilter) && !(listenFilter === 'uploads' && hasUploads)) listenFilter = 'all';
}

async function renderRecordings() {
  blobUrls.forEach(u => URL.revokeObjectURL(u)); blobUrls = [];
  const container = $('#recordings');
  const names = await peopleNames();
  const all = (await idbGetAll('recordings')).sort((a, b) => b.timestamp - a.timestamp);
  await renderChips(all, names);
  const recs = all.filter(r => listenFilter === 'all' ? true : listenFilter === 'uploads' ? !r.personId : r.personId === listenFilter);
  container.innerHTML = '';
  if (!recs.length) { container.innerHTML = '<p class="empty">Bu filtrede kayıt yok.</p>'; return; }

  for (const r of recs) {
    const div = document.createElement('div'); div.className = 'recording'; div.dataset.id = r.id;
    const url = URL.createObjectURL(r.wav); blobUrls.push(url);
    const who = r.personId ? (names.get(r.personId) || r.personName || 'Silinmiş kişi') : (r.personName || 'Yüklenen ses');
    div.innerHTML = `<div>
      <strong>${escapeHtml(who)}</strong>
      <div class="meta">${fmtDate(r.timestamp)} · ${fmtDur(r.duration || 0)} · ${r.levelDb != null ? r.levelDb.toFixed(0) + ' dB' : ''}${r.similarity != null ? ' · eşleşme %' + Math.round(r.similarity * 100) : ''}</div>
      <audio controls preload="none" src="${url}"></audio>
      <div class="actions">
        <button type="button" data-act="tr">${r.transcript ? 'Tekrar Yazıya Dök' : 'Yazıya Dök'}</button>
        <button type="button" class="alt" data-act="copy" ${r.transcript ? '' : 'hidden'}>Kopyala</button>
        <button type="button" class="alt" data-act="dl">İndir (.wav)</button>
        <button type="button" class="danger" data-act="del">Sil</button>
      </div>
      <div class="transcript" id="tr-${r.id}">${r.transcript ? escapeHtml(r.transcript) : ''}</div>
    </div>`;
    div.querySelector('[data-act="tr"]').onclick = () => queueTranscribe(r.id);
    div.querySelector('[data-act="copy"]').onclick = (e) => copyTranscript(r.id, e.target);
    div.querySelector('[data-act="dl"]').onclick = () => downloadRecording(r, who);
    armDelete(div.querySelector('[data-act="del"]'), async () => {
      await idbDelete('recordings', r.id); await renderRecordings(); setStatus('Kayıt kalıcı olarak silindi.');
    });
    container.appendChild(div);
  }
}

function downloadRecording(r, who) {
  const d = new Date(r.timestamp), p = n => String(n).padStart(2, '0');
  const safe = who.replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '') || 'kayit';
  const name = `${safe}_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.wav`;
  const url = URL.createObjectURL(r.wav);
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function copyTranscript(id, btn) {
  const r = await idbGet('recordings', id);
  if (!r || !r.transcript) return;
  try { await navigator.clipboard.writeText(r.transcript); }
  catch {
    const ta = document.createElement('textarea'); ta.value = r.transcript; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch {} ta.remove();
  }
  const old = btn.textContent; btn.textContent = 'Kopyalandı ✓'; setTimeout(() => { btn.textContent = old; }, 1500);
}

/* ---- Ayarlar ---- */
function initTranscribeSettings() {
  const ls = $('#langSelect');
  for (const [code, name] of LANGS) { const o = document.createElement('option'); o.value = code; o.textContent = `${name} [${code.toUpperCase()}]`; ls.appendChild(o); }
  const savedLang = lsGet('sesizi.lang', 'tr');
  ls.value = LANGS.some(l => l[0] === savedLang) ? savedLang : 'tr';   // varsayılan: Türkçe [TR]
  ls.onchange = () => lsSet('sesizi.lang', ls.value);
  const eng = $('#engineSelect'); eng.value = lsGet('sesizi.engine', 'local');
  const model = $('#modelSelect'); model.value = lsGet('sesizi.model', 'Xenova/whisper-base');
  const prov = $('#providerSelect'); prov.value = lsGet('sesizi.provider', 'openai');
  const key = $('#apiKey'); key.value = ssGet('sesizi.apikey', '');
  const sync = () => $$('[data-for]').forEach(el => { el.hidden = el.dataset.for !== eng.value; });
  eng.onchange = () => { lsSet('sesizi.engine', eng.value); sync(); };
  model.onchange = () => lsSet('sesizi.model', model.value);
  prov.onchange = () => lsSet('sesizi.provider', prov.value);
  key.oninput = () => ssSet('sesizi.apikey', key.value.trim());   // API anahtarı yalnızca oturum depolamasında; kaynak koda gömülmez
  sync();
}
const langInfo = () => LANGS.find(l => l[0] === $('#langSelect').value) || LANGS[0];

/* ---- Onay penceresi ---- */
function askConfirm({ title, text, checkLabel }) {
  return new Promise(resolve => {
    const dlg = $('#confirmDialog'), chk = $('#confirmCheck'), yes = $('#confirmYes');
    $('#confirmTitle').textContent = title; $('#confirmText').textContent = text;
    $('#confirmCheckWrap').hidden = !checkLabel; $('#confirmCheckLabel').textContent = checkLabel || '';
    chk.checked = false; yes.disabled = !!checkLabel;
    chk.onchange = () => { yes.disabled = !chk.checked; };
    dlg.onclose = () => resolve(dlg.returnValue === 'ok');
    dlg.returnValue = 'cancel';
    dlg.showModal();
  });
}

/* ---- Ön-işleme: DC offset, ölü sessizlik kırpma, güvenli normalizasyon ---- */
function prepareForAsr(x) {
  const n = x.length; if (n < SR * 0.2) return null;
  let mean = 0; for (let i = 0; i < n; i++) mean += x[i]; mean /= n;
  const y = new Float32Array(n); for (let i = 0; i < n; i++) y[i] = x[i] - mean;
  const FL = 320, nf = Math.floor(n / FL), e = new Float32Array(nf); let maxE = 0;
  for (let f = 0; f < nf; f++) { e[f] = rmsOf(y.subarray(f * FL, (f + 1) * FL)); if (e[f] > maxE) maxE = e[f]; }
  if (maxE < 1e-4) return null;                                      // tamamen sessiz
  const thr = Math.max(0.0015, maxE * 0.05);
  let a = 0, b = nf - 1; while (a < nf && e[a] < thr) a++; while (b > a && e[b] < thr) b--;
  const start = Math.max(0, (a - 8) * FL), end = Math.min(n, (b + 9) * FL);
  const t = y.slice(start, end);
  const gain = Math.min(30, 0.9 / Math.max(peakOf(t), 1e-5));
  for (let i = 0; i < t.length; i++) t[i] *= gain;
  return t;
}

function cleanTranscript(text) {
  let t = (text || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/(.{2,60}?)(?:[\s,.!?]+\1){2,}/giu, '$1');         // art arda ≥3 tekrar (halüsinasyon döngüsü) tek'e indirilir
  return t;
}

/* ---- Cihaz içi Whisper (ayrı Web Worker) ---- */
let ww = null; const wPending = new Map(); let wReq = 0;
function getWhisperWorker() {
  if (ww) return ww;
  ww = new Worker('./whisper-worker.js', { type: 'module' });
  ww.onmessage = ({ data }) => {
    const p = wPending.get(data.id); if (!p) return;
    if (data.type === 'progress') p.onProgress && p.onProgress(data.data);
    else if (data.type === 'status') p.onProgress && p.onProgress({ status: data.status });
    else if (data.type === 'result') { wPending.delete(data.id); p.res(data.text); }
    else if (data.type === 'error') { wPending.delete(data.id); p.rej(new Error(data.message)); }
  };
  ww.onerror = (e) => {
    for (const p of wPending.values()) p.rej(new Error('Whisper çalışanı başlatılamadı (ilk kullanımda internet gerekir).'));
    wPending.clear(); try { ww.terminate(); } catch {} ww = null;
  };
  return ww;
}
function whisperTranscribe(samples, model, language, onProgress) {
  return new Promise((res, rej) => {
    const id = ++wReq; wPending.set(id, { res, rej, onProgress });
    getWhisperWorker().postMessage({ type: 'transcribe', id, samples, model, language }, [samples.buffer]);
  });
}

/* ---- Bulut AI ---- */
const PROVIDERS = {
  openai: { url: 'https://api.openai.com/v1/audio/transcriptions', model: 'whisper-1' },
  groq: { url: 'https://api.groq.com/openai/v1/audio/transcriptions', model: 'whisper-large-v3-turbo' }
};
function cloudPrompt(code, name) {
  if (code === 'tr') return 'Bu kayıtta Türkçe konuşuluyor. Yalnızca Türkçe yazıya dök; başka bir dile çevirme.';
  if (code === 'en') return 'The recording is in English. Transcribe only in English; do not translate.';
  return `The audio is in ${name}. Transcribe verbatim in ${name} only; never translate into another language.`;
}
async function cloudTranscribe(samples, [code, name]) {
  const key = $('#apiKey').value.trim();
  if (!key) throw new UserError('Bulut AI için API anahtarını “Yazıya dökme ayarları”na girin.');
  const prov = PROVIDERS[$('#providerSelect').value];
  const fd = new FormData();
  fd.append('file', float32ToWav(samples, SR), 'kayit.wav');
  fd.append('model', prov.model); fd.append('language', code); fd.append('temperature', '0');
  fd.append('prompt', cloudPrompt(code, name)); fd.append('response_format', 'json');
  const res = await fetch(prov.url, { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: fd });
  if (!res.ok) {
    let msg = ''; try { msg = (await res.json()).error.message; } catch {}
    throw new Error(`Bulut hatası (${res.status}) ${msg}`.trim());
  }
  return (await res.json()).text || '';
}

/* ---- Sıralı yazıya dökme ---- */
let trChain = Promise.resolve();
function queueTranscribe(id) {
  if (trActive.has(id)) return trChain;
  trActive.add(id);
  const el = document.getElementById('tr-' + id); if (el) el.textContent = 'Sırada…';
  trChain = trChain.then(() => transcribeRecording(id)).catch(() => {}).finally(() => trActive.delete(id));
  return trChain;
}

async function transcribeRecording(id) {
  const setBox = t => { const el = document.getElementById('tr-' + id); if (el) el.textContent = t; };
  const rec = await idbGet('recordings', id);
  if (!rec) { setStatus('Kayıt bulunamadı.', true); return false; }
  const engine = $('#engineSelect').value, lang = langInfo();
  try {
    if (engine === 'cloud') {
      if (ssGet('sesizi.cloudConsent') !== '1') {
        const ok = await askConfirm({
          title: 'Ses buluta gönderilecek',
          text: 'Bu kayıt, cihaz dışındaki bir sunucuya (seçtiğiniz bulut sağlayıcısına) iletilecek. Özel veya hassas görüşmeleri göndermeyin.',
          checkLabel: 'Konuşmacının ses verisinin buluta gönderilmesine açık rıza verdiğini onaylıyorum.'
        });
        if (!ok) { setBox(rec.transcript || ''); setStatus('Bulut yazıya dökme iptal edildi.'); return false; }
        ssSet('sesizi.cloudConsent', '1');
      }
    }
    const raw = await wavToFloat32(rec.wav);
    const samples = prepareForAsr(raw);
    if (!samples) { setBox('Kayıtta konuşma bulunamadı (sessiz).'); setStatus('Kayıtta konuşma bulunamadı.', true); return false; }

    let text;
    setBox(engine === 'cloud' ? 'Buluta gönderiliyor…' : 'Model hazırlanıyor… (ilk seferde internetten indirilir, sonra çevrimdışı çalışır)');
    setStatus('Yazıya dökülüyor…');
    if (engine === 'cloud') text = await cloudTranscribe(samples, lang);
    else {
      text = await whisperTranscribe(samples, $('#modelSelect').value, lang[2], (d) => {
        if (d.status === 'progress' && d.file) setBox(`Model indiriliyor: ${d.file.split('/').pop()} %${Math.round(d.progress || 0)}`);
        else if (d.status === 'transcribing') setBox('Yazıya dökülüyor…');
      });
    }
    text = cleanTranscript(text);
    const cur = await idbGet('recordings', id);
    if (!cur) { setStatus('Kayıt silinmiş; metin atıldı.'); return false; }
    cur.transcript = text || '(metin üretilemedi)'; cur.transcriptLang = lang[0]; cur.transcriptEngine = engine;
    await idbPut('recordings', cur);
    setBox(cur.transcript);
    const card = document.querySelector(`.recording[data-id="${id}"]`);
    if (card) { card.querySelector('[data-act="tr"]').textContent = 'Tekrar Yazıya Dök'; card.querySelector('[data-act="copy"]').hidden = false; }
    setStatus('Yazıya dökme tamamlandı.');
    return true;
  } catch (err) {
    let m = err instanceof UserError ? err.message : (err.message || 'bilinmeyen hata');
    if (engine === 'local' && /dynamically imported|Failed to fetch|NetworkError|Load failed|başlatılamadı/i.test(m))
      m = 'Whisper modeli yüklenemedi. İlk kullanımda internet gerekir; bağlanıp tekrar deneyin veya Bulut AI’yı seçin.';
    setBox('Hata: ' + m); setStatus('Yazıya dökme hatası: ' + m, true);
    return false;
  }
}

$('#btnTranscribeAll').onclick = async () => {
  const recs = (await idbGetAll('recordings')).filter(r => listenFilter === 'all' ? true : listenFilter === 'uploads' ? !r.personId : r.personId === listenFilter);
  const todo = recs.filter(r => !r.transcript).sort((a, b) => a.timestamp - b.timestamp);
  if (!recs.length) { setStatus('Listede kayıt yok.', true); return; }
  if (!todo.length) { setStatus('Listedeki tüm kayıtların metni hazır. Tek tek “Tekrar Yazıya Dök” kullanabilirsiniz.'); return; }
  setStatus(`${todo.length} kayıt sırayla yazıya dökülüyor…`);
  await Promise.all(todo.map(r => queueTranscribe(r.id)));
  setStatus('Tümünü yazıya dökme bitti.');
};

/* ---- Ses yükle ---- */
$('#btnUpload').onclick = () => { if (requireConsent()) $('#fileInput').click(); };
$('#fileInput').onchange = async (e) => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  try {
    setStatus('Dosya işleniyor…');
    const ctx = new OfflineAudioContext(1, 1, SR);                      // decodeAudioData çıktıyı 16 kHz'e yeniden örnekler
    const buf = await ctx.decodeAudioData(await file.arrayBuffer());
    if (buf.duration > 600) throw new UserError('Dosya 10 dakikadan uzun; daha kısa bir kesit yükleyin.');
    const mono = new Float32Array(buf.length);
    for (let c = 0; c < buf.numberOfChannels; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) mono[i] += d[i] / buf.numberOfChannels; }
    await idbPut('recordings', {      // doğrulanmamış ses: hiçbir kişiye atanmaz, "Yüklenen" grubunda durur
      id: uuid(), personId: null, personName: 'Yüklenen ses', timestamp: Date.now(), duration: mono.length / SR,
      levelDb: toDb(rmsOf(mono)), similarity: null, wav: float32ToWav(mono, SR), transcript: null, source: 'upload'
    });
    listenFilter = 'uploads'; await renderRecordings(); setStatus('Ses dosyası eklendi (“Yüklenen” filtresi).');
  } catch (err) {
    setStatus(err instanceof UserError ? err.message : 'Ses dosyası okunamadı: ' + (err.message || 'desteklenmeyen biçim'), true);
  }
};

/* =====================================================================
 *  Sekmeler, veri silme, başlangıç
 * ===================================================================== */
let currentStep = 'enroll';
function go(step) {
  if (currentStep === 'capture' && step !== 'capture' && cap.active) stopCapture(false);
  if (currentStep === 'listen' && step !== 'listen') pauseAllPlayback();
  currentStep = step;
  $$('.steps button').forEach(b => b.classList.toggle('active', b.dataset.step === step));
  $$('.panel').forEach(p => p.classList.toggle('active', p.id === step));
  if (step === 'listen') renderRecordings();
  if (step === 'capture') idbGetAll('profiles').then(ps => fillTargetSelect(ps.sort((a, b) => (a.order || 0) - (b.order || 0))));
  window.scrollTo({ top: 0 });
}
$$('.steps button').forEach(b => { b.onclick = () => go(b.dataset.step); });

armDelete($('#btnClearAll'), async () => {
  await stopEverything();
  await idbClearAll();
  try { localStorage.clear(); sessionStorage.clear(); } catch {}
  consent = false; renderConsent();
  $('#apiKey').value = ''; $('#langSelect').value = 'tr';
  listenFilter = 'all';
  await renderPeople(); await renderRecordings();
  setStatus('Tüm profiller, kayıtlar, transkriptler ve ayarlar kalıcı olarak silindi.');
}, 'Tüm Verileri Sil');

window.addEventListener('pagehide', () => { if (mic.active) stopEverything(); });

(async () => {
  renderConsent(); initTranscribeSettings();
  $('#sensSelect').value = lsGet('sesizi.sens', 'normal');
  setCatch('idle');
  try { await openDB(); } catch (err) { setStatus('Veritabanı açılamadı: ' + (err.message || 'bilinmeyen'), true); return; }
  await renderPeople();
  try { checkSupport(); setStatus('Hazır. 1. Tanıt ile başlayın.'); }
  catch (e) { setStatus(e.message, true); }
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('./sw.js').catch(e => log('SW', e.message));
})();
