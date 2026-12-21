const CACHE = 'ses-izi-shell-v4';
const SHELL = [
  './', './index.html', './styles.css', './app.js',
  './capture-processor.js', './voice-worker.js', './whisper-worker.js',
  './manifest.json', './icons/icon-192.png', './icons/icon-512.png'
];
const CDN_HOSTS = ['cdn.jsdelivr.net'];     // Transformers.js betiği + ONNX wasm (model dosyalarını Transformers.js kendi Cache API'sinde tutar)

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => Promise.all(SHELL.map(u => c.add(u).catch(err => console.warn('[SW] önbelleğe alınamadı:', u, err)))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('ses-izi-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === location.origin;
  if (!sameOrigin && !CDN_HOSTS.includes(url.hostname)) return;   // API çağrıları ve model indirmeleri SW'ye uğramaz

  // Önbellek öncelikli + arka planda yenileme (stale-while-revalidate)
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(req, { ignoreSearch: false });
    const network = fetch(req).then(res => {
      if (res && res.status === 200) cache.put(req, res.clone()).catch(() => {});
      return res;
    }).catch(() => null);
    if (cached) { e.waitUntil(network); return cached; }
    const res = await network;
    if (res) return res;
    if (req.mode === 'navigate') {
      const shell = await cache.match('./index.html') || await cache.match('./');
      if (shell) return shell;
    }
    return Response.error();
  })());
});
