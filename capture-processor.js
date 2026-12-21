// Mikrofon -> 16 kHz mono akış. 100 Hz yüksek geçiren filtre uygulanır,
// çıkış 20 ms'lik (320 örnek) bloklar hâlinde ana iş parçacığına gönderilir.
// Düğümün ses çıkışı YOKTUR (numberOfOutputs: 0 / sıfır dolgulu çıkış) -> hoparlöre hiçbir şey gitmez.
const OUT_RATE = 16000;
const BLOCK = 320;

class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._active = true;
    this._ratio = sampleRate / OUT_RATE;       // sampleRate: AudioContext hızı (global)
    this._n = 0;                               // giriş örnek sayacı
    this._outCount = 0;
    this._boundary = this._ratio;
    this._acc = 0;
    this._accW = 0;
    this._buf = new Float32Array(BLOCK);
    this._bi = 0;

    // RBJ yüksek geçiren biquad (~100 Hz, Q=0.707)
    const f0 = 100, Q = Math.SQRT1_2;
    const w0 = 2 * Math.PI * f0 / sampleRate;
    const cos = Math.cos(w0), alpha = Math.sin(w0) / (2 * Q);
    const a0 = 1 + alpha;
    this._b0 = ((1 + cos) / 2) / a0;
    this._b1 = (-(1 + cos)) / a0;
    this._b2 = this._b0;
    this._a1 = (-2 * cos) / a0;
    this._a2 = (1 - alpha) / a0;
    this._x1 = 0; this._x2 = 0; this._y1 = 0; this._y2 = 0;

    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'stop') this._active = false;
    };
  }

  _emit(v) {
    this._buf[this._bi++] = v;
    if (this._bi === BLOCK) {
      const out = this._buf;
      this._buf = new Float32Array(BLOCK);
      this._bi = 0;
      this.port.postMessage({ pcm: out }, [out.buffer]);
    }
  }

  process(inputs, outputs) {
    if (!this._active) return false;
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch = input[0];
    const r = this._ratio;
    for (let i = 0; i < ch.length; i++) {
      const x = ch[i];
      const y = this._b0 * x + this._b1 * this._x1 + this._b2 * this._x2
              - this._a1 * this._y1 - this._a2 * this._y2;
      this._x2 = this._x1; this._x1 = x; this._y2 = this._y1; this._y1 = y;

      if (r === 1) { this._emit(y); continue; }
      // kutu (box) süzgeçli kesirli yeniden örnekleme (basit kenar yumuşatma)
      let start = this._n, end = this._n + 1;
      while (start < end - 1e-12) {
        const seg = Math.min(end, this._boundary) - start;
        this._acc += y * seg; this._accW += seg; start += seg;
        if (start >= this._boundary - 1e-9) {
          this._emit(this._acc / this._accW);
          this._acc = 0; this._accW = 0;
          this._outCount++;
          this._boundary = (this._outCount + 1) * r;
        }
      }
      this._n++;
    }
    return true;
  }
}

registerProcessor('capture-processor', CaptureProcessor);
