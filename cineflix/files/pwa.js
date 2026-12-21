/* ==========================================================================
   CineFlix · App instalable (PWA)
   - Registra el service worker (/sw.js: página sin conexión, las descargas en
     /offline/… y las copias de «Mis descargas» y su reproductor, que se guardan
     con CF.pwa.warm).
   - Ofrece instalar la app con una ventana propia: en Chrome, Edge y Android
     abre el diálogo del navegador (beforeinstallprompt); en iPhone/iPad, que no
     lo tienen, explica cómo añadirla desde "Compartir".
   - No molesta: no sale en el reproductor, el acceso ni los perfiles, ni ya instalada, ni dentro de los 14
     días de un "Ahora no"; espera a la segunda página o a 30 s en el sitio.
   La ventana vive fuera del <body> de cada página: se vuelve a colgar tras
   navegar con Livewire (como los toasts).
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  const t = (text, params) => window.CF.t(text, params);
  const LATER_KEY = 'cf.pwa.later';
  const INSTALLED_KEY = 'cf.pwa.installed';
  const LATER_DAYS = 14;
  const SKIP_PAGES = ['watch', 'login', 'profiles'];

  const read = key => { try { return localStorage.getItem(key); } catch (e) { return null; } };
  const write = (key, value) => { try { localStorage.setItem(key, value); } catch (e) { /* sin almacenamiento */ } };

  const standalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const ua = window.navigator.userAgent;
  /* iPadOS se presenta como Mac: se reconoce por la pantalla táctil */
  const isIos = /iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
  /* Solo Safari puede añadirla a la pantalla de inicio en iOS (Chrome/Firefox de iOS no) */
  const isIosSafari = isIos && /safari/i.test(ua) && !/crios|fxios|edgios|opios/i.test(ua);

  /* /sw.js?v=…: la versión de sw.js y de los scripts que importa (Assets::serviceWorker). Cada cambio es
     una URL nueva, que ninguna caché intermedia (Cloudflare guarda los .js 30 días) tiene guardada; y
     updateViaCache 'none': el navegador no usa su caché HTTP para comprobarlo */
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', () => navigator.serviceWorker.register(window.CF_ROUTES?.serviceWorker || '/sw.js', { updateViaCache: 'none' }).catch(() => { /* sin service worker */ }));
  }

  /* El service worker activo (aunque todavía no controle la página), o null si no hay en 10 s */
  function activeWorker() {
    if (!('serviceWorker' in navigator)) return Promise.resolve(null);
    const ready = navigator.serviceWorker.ready.then(registration => registration.active);
    return Promise.race([ready, new Promise(resolve => setTimeout(() => resolve(null), 10000))]).catch(() => null);
  }

  /* El service worker de esta versión de la página (CF_ROUTES.serviceWorker) ya activo, o null. Recién
     publicada una versión, la página registra la nueva y el activo todavía es el anterior (que no sabe
     guardar las páginas): se espera a que la nueva se active, como mucho NEW_WORKER_MS */
  const NEW_WORKER_MS = 20000;
  async function currentWorker() {
    if (!('serviceWorker' in navigator)) return null;
    const wanted = window.CF_ROUTES?.serviceWorker ? new URL(window.CF_ROUTES.serviceWorker, location.origin).href : null;
    const until = Date.now() + NEW_WORKER_MS;
    while (Date.now() < until) {
      const active = (await navigator.serviceWorker.getRegistration().catch(() => null))?.active;
      if (active && (!wanted || active.scriptURL === wanted)) return active;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    return null;
  }

  /* Un mensaje al service worker con su respuesta (MessageChannel), o null si no contesta a tiempo */
  function ask(worker, message, ms) {
    return new Promise(resolve => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => resolve(null), ms);
      channel.port1.onmessage = event => { clearTimeout(timer); resolve(event.data || null); };
      worker.postMessage(message, [channel.port2]);
    });
  }

  /* Guarda las páginas sin conexión que se le pasan («Mis descargas» y su reproductor) con sus recursos;
     el service worker renueva también las que ya tenía. Solo con red. Con force (al abrir «Mis descargas»
     o al terminar una descarga) como mucho cada 10 minutos; sin él (cualquier página, si hay algo
     descargado: así siguen al día tras publicar cambios) cada 6 horas. Se apunta como hecho cuando el
     service worker contesta que las guardó, y con su versión: tras publicar, la nueva las guarda de nuevo */
  const WARMED_KEY = 'cf.pwa.warmed';
  const WARM_FORCED_MS = 10 * 60 * 1000;
  const WARM_EVERY_MS = 6 * 60 * 60 * 1000;
  const WARM_REPLY_MS = 120000;
  const workerVersion = () => window.CF_ROUTES?.serviceWorker || '/sw.js';
  let warming = null;
  function warm(pages, { force = false } = {}) {
    const list = [].concat(pages || []).filter(Boolean);
    const last = CF.offlineCore ? CF.offlineCore.warmedAt(read(WARMED_KEY), workerVersion()) : 0;
    if (!list.length || !navigator.onLine || document.body?.dataset.offlineShell !== undefined || Date.now() - last < (force ? WARM_FORCED_MS : WARM_EVERY_MS)) return Promise.resolve(false);
    warming ??= (async () => {
      const worker = await currentWorker();
      const reply = worker ? await ask(worker, { type: 'warm', pages: list }, WARM_REPLY_MS) : null;
      if (reply?.ok && CF.offlineCore) write(WARMED_KEY, CF.offlineCore.warmMark(workerVersion(), Date.now()));
      return !!reply?.ok;
    })().finally(() => { warming = null; });
    return warming;
  }

  /* ¿La página está en manos del service worker, que es quien sirve /offline/…? Una recarga forzada
     la deja sin él: se le pide que la tome */
  async function controlled() {
    if (!('serviceWorker' in navigator)) return false;
    if (navigator.serviceWorker.controller) return true;
    const worker = await activeWorker();
    if (!worker) return false;
    const changed = new Promise(resolve => {
      navigator.serviceWorker.addEventListener('controllerchange', () => resolve(true), { once: true });
      setTimeout(() => resolve(false), 2000);
    });
    worker.postMessage({ type: 'claim' });
    await changed;
    return !!navigator.serviceWorker.controller;
  }

  let deferred = null;
  let sheet = null;
  let views = 0;
  let timer = 0;

  const snoozed = () => {
    const at = Number(read(LATER_KEY) || 0);
    return at && Date.now() - at < LATER_DAYS * 864e5;
  };
  const canOffer = () => !standalone() && !read(INSTALLED_KEY) && !snoozed() && (deferred || isIosSafari);
  const currentPage = () => document.body?.dataset.page || '';

  function build() {
    const el = document.createElement('section');
    el.className = 'pwa-install';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-labelledby', 'pwaInstallTitle');
    el.innerHTML = `
      <img class="pwa-install__icon" src="/assets/img/brand/icon-192.png" alt="" width="56" height="56">
      <div class="pwa-install__text">
        <b id="pwaInstallTitle">${t('Instala CineFlix')}</b>
        ${isIosSafari && !deferred
          ? `<p>${t('Toca :icon <b>Compartir</b> y luego <b>«Añadir a pantalla de inicio»</b>.', { icon: `<i class="ph-bold ph-export" aria-label="${t('Compartir')}"></i>` })}</p>`
          : `<p>${t('Ábrela desde tu pantalla de inicio, a pantalla completa y sin la barra del navegador.')}</p>`}
      </div>
      <div class="pwa-install__actions">
        ${deferred ? `<button class="btn btn--primary btn--sm" type="button" data-pwa="install"><i class="ph-bold ph-download-simple"></i><span>${t('Instalar')}</span></button>` : ''}
        <button class="btn btn--ghost btn--sm" type="button" data-pwa="later">${deferred ? t('Ahora no') : t('Entendido')}</button>
      </div>`;
    el.addEventListener('click', async e => {
      const action = e.target.closest('[data-pwa]')?.dataset.pwa;
      if (action === 'later') { write(LATER_KEY, String(Date.now())); return hide(); }
      if (action !== 'install' || !deferred) return;
      const prompt = deferred;
      deferred = null;
      hide();
      prompt.prompt();
      const { outcome } = await prompt.userChoice.catch(() => ({ outcome: 'dismissed' }));
      if (outcome === 'accepted') write(INSTALLED_KEY, '1');
      else write(LATER_KEY, String(Date.now()));
    });
    return el;
  }

  function show() {
    if (sheet?.isConnected || !canOffer() || SKIP_PAGES.includes(currentPage())) return;
    sheet = sheet || build();
    document.body.appendChild(sheet);
    requestAnimationFrame(() => sheet.classList.add('is-open'));
  }

  function hide() {
    if (!sheet) return;
    const el = sheet;
    sheet = null;
    el.classList.remove('is-open');
    setTimeout(() => el.remove(), 300);
  }

  /* Se ofrece en la segunda página vista o a los 30 s en el sitio */
  function consider() {
    if (!canOffer()) return;
    if (views >= 2) return show();
    if (!timer) timer = setTimeout(show, 30000);
  }

  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferred = e;
    sheet = null; /* se rehace con el botón "Instalar" */
    consider();
  });
  window.addEventListener('appinstalled', () => { write(INSTALLED_KEY, '1'); hide(); });

  document.addEventListener('livewire:navigated', () => {
    views++;
    if (sheet && !sheet.isConnected && !SKIP_PAGES.includes(currentPage())) document.body.appendChild(sheet);
    else if (sheet?.isConnected && SKIP_PAGES.includes(currentPage())) sheet.remove();
    consider();
  });

  /* Para abrirla a mano (p. ej. desde un menú) */
  /* Giro de pantalla. El manifest pide "any", pero una app instalada cuando
     pedía "portrait" se queda así hasta que Chrome renueva su WebAPK (puede
     tardar días). La app instalada lo pide al arrancar; donde el navegador
     solo lo permite en pantalla completa, el reproductor lo pide al entrar y
     salir de ella. En escritorio, o si no se permite, no pasa nada. */
  function allowRotation() {
    const orientation = window.screen?.orientation;
    if (!orientation?.lock) return;
    orientation.lock('any').catch(() => { /* no permitido aquí */ });
  }
  if (standalone()) allowRotation();

  CF.pwa = { offer: () => { views = 2; show(); }, canInstall: () => canOffer(), allowRotation, warm, controlled, isIosSafari, standalone };
})();
