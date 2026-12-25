/* الغميضة 3D — offline shell.
   The whole game is one HTML file, so precaching the page, the manifest and the two icons is
   the entire app. Bump CACHE with every build. */
const CACHE = 'ghomayda-v95b';
const ASSETS = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => Promise.all(ASSETS.map(a => c.add(a).catch(() => null))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (err) { return; }
  /* our own files only: the room registry lives on another origin and must never be cached */
  if (url.origin !== location.origin) return;

  const isNav = req.mode === 'navigate' ||
                ((req.headers.get('accept') || '').indexOf('text/html') >= 0);
  if (isNav) {
    /* the page is network-first: a fresh build always wins, the cache is only the offline fallback */
    e.respondWith(
      fetch(req).then(res => {
        if (res && res.ok) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(req, cp)); }
        return res;
      }).catch(() =>
        caches.match(req, { ignoreSearch: true })
          .then(hit => hit || caches.match('./index.html'))
          .then(hit => hit || caches.match('./'))
      )
    );
    return;
  }

  /* icons, manifest and everything else: cache-first, refreshed quietly in the background */
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then(hit => {
      if (hit) {
        fetch(req).then(res => { if (res && res.ok) caches.open(CACHE).then(c => c.put(req, res.clone())); }).catch(() => {});
        return hit;
      }
      return fetch(req).then(res => {
        if (res && res.ok) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(req, cp)); }
        return res;
      });
    })
  );
});
