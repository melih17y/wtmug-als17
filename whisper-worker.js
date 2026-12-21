// Cihaz içi Whisper (Transformers.js) — arayüzü dondurmamak için ayrı Web Worker (module).
const TF_URL = 'https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2';
let tf = null;
const pipes = new Map();

async function getTf() {
  if (!tf) {
    tf = await import(TF_URL);
    tf.env.allowLocalModels = false;
    tf.env.useBrowserCache = true;           // modeller bir kez inince çevrimdışı çalışır
  }
  return tf;
}

async function getPipe(model, id) {
  if (pipes.has(model)) return pipes.get(model);
  const { pipeline } = await getTf();
  const p = pipeline('automatic-speech-recognition', model, {
    progress_callback: (d) => self.postMessage({ type: 'progress', id, data: d })
  }).catch(e => { pipes.delete(model); throw e; });
  pipes.set(model, p);
  return p;
}

self.onmessage = async ({ data }) => {
  if (data.type !== 'transcribe') return;
  const { id, samples, model, language } = data;
  try {
    const asr = await getPipe(model, id);
    self.postMessage({ type: 'status', id, status: 'transcribing' });
    const out = await asr(samples, {
      task: 'transcribe',
      language,                      // ör. 'turkish' — otomatik dil tespiti KAPALI
      temperature: 0,
      do_sample: false,
      no_repeat_ngram_size: 3,
      chunk_length_s: 30,
      stride_length_s: 5,
      return_timestamps: false
    });
    self.postMessage({ type: 'result', id, text: (out && out.text) || '' });
  } catch (err) {
    self.postMessage({ type: 'error', id, message: String((err && err.message) || err) });
  }
};
