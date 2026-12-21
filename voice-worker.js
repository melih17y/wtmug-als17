// Konuşmacı profili çıkarma ve karşılaştırma (Web Worker).
// Özellikler: 0.97 ön-vurgu -> 24 bantlı Mel filtre bankası -> c1..c12 MFCC + otokorelasyonla F0.
const SR = 16000;
const WINDOW = 400;          // 25 ms
const HOP = 160;             // 10 ms
const FFT_SIZE = 512;
const MEL_BANDS = 24;
const NCEP = 12;             // c1..c12
const PREEMPH = 0.97;
const F0_WIN = 640;          // 40 ms
const F0_MIN = 70, F0_MAX = 400;

const hzToMel = hz => 2595 * Math.log10(1 + hz / 700);
const melToHz = m => 700 * (10 ** (m / 2595) - 1);

const HAMMING = Float32Array.from({ length: WINDOW }, (_, i) => 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (WINDOW - 1)));

const MEL_FB = (() => {
  const lo = hzToMel(0), hi = hzToMel(SR / 2);
  const pts = Array.from({ length: MEL_BANDS + 2 }, (_, i) => melToHz(lo + (hi - lo) * i / (MEL_BANDS + 1)));
  const bins = FFT_SIZE / 2 + 1;
  const fb = Array.from({ length: MEL_BANDS }, () => new Float32Array(bins));
  for (let m = 1; m <= MEL_BANDS; m++) {
    const L = pts[m - 1], C = pts[m], R = pts[m + 1];
    for (let k = 0; k < bins; k++) {
      const f = k * SR / FFT_SIZE;
      if (f >= L && f <= C) fb[m - 1][k] = (f - L) / (C - L);
      else if (f > C && f <= R) fb[m - 1][k] = (R - f) / (R - C);
    }
  }
  return fb;
})();

const COS_TABLE = Array.from({ length: NCEP + 1 }, (_, k) =>
  Float32Array.from({ length: MEL_BANDS }, (_, m) => Math.cos(Math.PI * k * (m + 0.5) / MEL_BANDS)));

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let pr = 1, pi = 0;
      for (let j = 0; j < half; j++) {
        const a = i + j, b = a + half;
        const vr = re[b] * pr - im[b] * pi, vi = re[b] * pi + im[b] * pr;
        re[b] = re[a] - vr; im[b] = im[a] - vi;
        re[a] += vr; im[a] += vi;
        const nr = pr * wr - pi * wi; pi = pr * wi + pi * wr; pr = nr;
      }
    }
  }
}

const _re = new Float32Array(FFT_SIZE), _im = new Float32Array(FFT_SIZE);
function mfccFrame(x, off) {
  _re.fill(0); _im.fill(0);
  for (let i = 0; i < WINDOW; i++) _re[i] = x[off + i] * HAMMING[i];
  fft(_re, _im);
  const bins = FFT_SIZE / 2 + 1;
  const p = new Float32Array(bins);
  for (let k = 0; k < bins; k++) p[k] = _re[k] * _re[k] + _im[k] * _im[k];
  const mel = new Float32Array(MEL_BANDS);
  for (let m = 0; m < MEL_BANDS; m++) {
    let s = 0; const fb = MEL_FB[m];
    for (let k = 0; k < bins; k++) s += p[k] * fb[k];
    mel[m] = Math.log(Math.max(s, 1e-10));
  }
  const c = new Float32Array(NCEP);
  for (let k = 1; k <= NCEP; k++) {
    let s = 0; const t = COS_TABLE[k];
    for (let m = 0; m < MEL_BANDS; m++) s += mel[m] * t[m];
    c[k - 1] = s;
  }
  return c;
}

// Normalize otokorelasyon ile temel frekans. 0 = sessiz/tonsuz.
function f0Frame(x, off) {
  if (off + F0_WIN > x.length) return 0;
  const minLag = Math.floor(SR / F0_MAX), maxLag = Math.ceil(SR / F0_MIN);
  const n = F0_WIN - maxLag;
  let mean = 0;
  for (let i = 0; i < F0_WIN; i++) mean += x[off + i];
  mean /= F0_WIN;
  let e0 = 0;
  for (let i = 0; i < n; i++) { const v = x[off + i] - mean; e0 += v * v; }
  if (e0 < 1e-9) return 0;
  const r = new Float32Array(maxLag + 2);
  let best = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0, e1 = 0;
    for (let i = 0; i < n; i++) {
      const a = x[off + i] - mean, b = x[off + i + lag] - mean;
      s += a * b; e1 += b * b;
    }
    r[lag] = s / Math.sqrt(e0 * e1 + 1e-12);
    if (r[lag] > best) best = r[lag];
  }
  if (best < 0.45) return 0;
  // oktav hatasına karşı: en küçük lag'daki yerel tepe (en iyinin %90'ı)
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    if (r[lag] >= 0.9 * best && r[lag] >= r[lag - 1] && r[lag] >= r[lag + 1]) return SR / lag;
  }
  return 0;
}

function median(a) {
  if (!a.length) return 0;
  const s = Array.from(a).sort((p, q) => p - q);
  return s[s.length >> 1];
}

// Bir dilimin (≈1 sn) özeti: seslendirilmiş (voiced) karelerin MFCC ortalaması ve F0 medyanı.
function analyze(samples) {
  const len = samples.length;
  const emph = new Float32Array(len);
  emph[0] = samples[0];
  for (let i = 1; i < len; i++) emph[i] = samples[i] - PREEMPH * samples[i - 1];

  const frames = [];
  let peak = 0;
  for (let off = 0; off + WINDOW <= len; off += HOP) {
    let s = 0;
    for (let j = 0; j < WINDOW; j++) s += emph[off + j] * emph[off + j];
    const rms = Math.sqrt(s / WINDOW);
    frames.push({ off, rms });
    if (rms > peak) peak = rms;
  }
  const gate = Math.max(1e-4, peak * 0.1);               // tepe seviyenin -20 dB altı elenir
  const sum = new Float64Array(NCEP), sumSq = new Float64Array(NCEP);
  const f0s = [];
  let n = 0;
  for (const f of frames) {
    if (f.rms < gate) continue;
    const f0 = f0Frame(samples, f.off);
    if (!f0) continue;                                    // yalnızca seslendirilmiş kareler
    const c = mfccFrame(emph, f.off);
    for (let k = 0; k < NCEP; k++) { sum[k] += c[k]; sumSq[k] += c[k] * c[k]; }
    f0s.push(f0); n++;
  }
  const mean = new Float64Array(NCEP);
  if (n) for (let k = 0; k < NCEP; k++) mean[k] = sum[k] / n;
  return { n, sum: Array.from(sum), sumSq: Array.from(sumSq), mean: Array.from(mean), f0Med: median(f0s), frames: frames.length };
}

const F0_TOL = 0.18;    // ln oranı toleransı
function similarity(sum, profile) {
  if (!sum.n || sum.n < 6) return null;
  let z2 = 0;
  for (let k = 0; k < NCEP; k++) {
    const d = (sum.mean[k] - profile.mean[k]) / profile.sigma[k];
    z2 += d * d;
  }
  const z = Math.sqrt(z2 / NCEP);
  const mf = Math.exp(-0.5 * (z / 1.6) ** 2);
  let f0s = 1;
  if (sum.f0Med > 0 && profile.f0 > 0) {
    const d = Math.log(sum.f0Med / profile.f0) / F0_TOL;
    f0s = Math.exp(-0.5 * d * d);
  }
  return { sim: mf * (0.55 + 0.45 * f0s), z, f0: sum.f0Med };
}

function buildProfile(slices) {
  const total = slices.reduce((s, x) => s + x.n, 0);
  const mean = new Float64Array(NCEP);
  for (const s of slices) for (let k = 0; k < NCEP; k++) mean[k] += s.sum[k];
  for (let k = 0; k < NCEP; k++) mean[k] /= total;
  const sigFrame = new Float64Array(NCEP);
  for (let k = 0; k < NCEP; k++) {
    let sq = 0; for (const s of slices) sq += s.sumSq[k];
    sigFrame[k] = Math.sqrt(Math.max(sq / total - mean[k] ** 2, 1e-6));
  }
  const sigSlice = new Float64Array(NCEP);
  for (let k = 0; k < NCEP; k++) {
    let v = 0; for (const s of slices) v += (s.mean[k] - mean[k]) ** 2;
    sigSlice[k] = Math.sqrt(v / Math.max(1, slices.length - 1));
  }
  const sigma = Array.from({ length: NCEP }, (_, k) => Math.max(sigSlice[k], 0.35 * sigFrame[k], 1e-3));
  const f0 = median(slices.map(s => s.f0Med).filter(v => v > 0));
  const profile = { mean: Array.from(mean), sigma, f0 };
  const selfScores = slices.map(s => { const r = similarity(s, profile); return r ? r.sim : 0; });
  const selfScore = median(selfScores);
  const thr = Math.min(0.55, Math.max(0.30, selfScore * 0.55));
  return { ...profile, selfScore, thr, voicedFrames: total, slices: slices.length };
}

self.onmessage = ({ data }) => {
  const { type, id } = data;
  try {
    if (type === 'analyze') {
      self.postMessage({ type: 'analyzed', id, summary: analyze(data.samples) });
    } else if (type === 'profile') {
      self.postMessage({ type: 'profiled', id, profile: buildProfile(data.slices) });
    } else if (type === 'score') {
      const sum = analyze(data.samples);
      const r = similarity(sum, data.profile);
      self.postMessage({ type: 'score', id, similarity: r ? r.sim : null, z: r ? r.z : null, f0: sum.f0Med, voiced: sum.n });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id, message: String(err && err.message || err) });
  }
};
