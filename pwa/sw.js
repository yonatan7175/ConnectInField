// Service worker of the installed app. It keeps every file of one version on the phone, so the app
// opens and works with no internet. tools/build.py fills in VERSION and ASSETS; the dev server
// (./serve.sh) never registers it.
//
// Updates: when the phone is online and the app opens, the browser checks this file. If the build
// changed, the new version downloads in the background and waits; the page offers "עדכן עכשיו"
// (pwa/register.js). It never switches by itself, so a transmission is never cut by an update.
const VERSION = '__VERSION__';
const ASSETS = __ASSETS__;
const CACHE = 'sheteh-' + VERSION;

self.addEventListener('install', (e) => {
  // cache: 'reload' skips the HTTP cache, so a new version never mixes in old files
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS.map((a) => new Request(a, { cache: 'reload' })))));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('sheteh-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // Cache first: the app must open the same way with or without a network. ignoreSearch so that
  // ./?anything still opens the app.
  e.respondWith(caches.open(CACHE)
    .then((c) => c.match(req, { ignoreSearch: true }))
    .then((hit) => hit || fetch(req)));
});

self.addEventListener('message', (e) => {
  if (e.data === 'skip-waiting') self.skipWaiting();
});
