// Installed-app support. tools/build.py adds this to the built page only; the dev server never
// loads it. Registers the service worker that keeps the app on the phone for offline use, shows
// the version and whether the app is ready offline, and offers an update when one was downloaded.
(() => {
  if (!('serviceWorker' in navigator)) return;
  const version = document.querySelector('meta[name="sheteh-version"]')?.content || '';
  const foot = document.querySelector('.foot');
  const note = document.createElement('div');
  note.className = 'foot-version';
  note.innerHTML = `גרסה <bdi dir="ltr">${version}</bdi>`;
  foot?.append(note);

  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading) location.reload();
  });

  function offer(worker) {
    if (document.getElementById('updateBar')) return;
    const bar = document.createElement('div');
    bar.id = 'updateBar';
    bar.className = 'update-bar';
    bar.innerHTML = '<span>גרסה חדשה של האפליקציה הורדה.</span> <button class="primary">עדכן עכשיו</button> <button>אחר כך</button>';
    const [now, later] = bar.querySelectorAll('button');
    now.onclick = () => { reloading = true; worker.postMessage('skip-waiting'); };
    later.onclick = () => bar.remove();
    document.body.prepend(bar);
  }

  navigator.serviceWorker.register('sw.js').then((reg) => {
    if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) offer(w);
      });
    });
    // An installed app can stay open for days: look for a new version whenever it comes back.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
  }).catch(() => {});

  navigator.serviceWorker.ready.then(() => {
    note.innerHTML += ' · <span class="c-ok">✓ שמורה במכשיר, עובדת גם בלי אינטרנט</span>';
  });
})();
