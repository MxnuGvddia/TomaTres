/* ==========================================================================
   CineFlix · Anuncios (Sistema → Anuncios)
   Rellena los huecos de <x-ad-slot> (.ad-slot[data-ad-slot]) cuando están a una
   pantalla de distancia, con el código de Adsterra tal cual dentro del hueco
   (nada de iframes propios: sus términos no lo permiten). Formato: el primero de
   data-ad-formats (desde 768 px) o de data-ad-formats-narrow que tenga código;
   «leaderboard» es el 728×90 si cabe y, si no, el 320×50.
   - Banners: su <script> con atOptions y su invoke, de uno en uno (atOptions es
     global). Al navegar sin recargar (wire:navigate) se vuelven a pedir.
   - Native Banner: su <script async> y su contenedor. Adsterra solo lo pinta una
     vez por pestaña (al volver a insertarlo tras navegar, su contenedor queda
     vacío; comprobado en producción el 2026-11-20): después del primero, sus
     huecos usan su siguiente formato.
   Si en FILL_TIMEOUT_MS no aparece nada (sin anuncio, un bloqueador), el hueco se
   cierra. Cada hueco se mide en Umami («Anuncio cargado» y «Anuncio visto», con
   el hueco y el formato): Adsterra solo separa por unidad.
   Los huecos con data-ad-manual (el de encima del video) los lleva su página:
   CF.ads.show() pide un anuncio nuevo cada vez y CF.ads.hide() lo quita; el hueco
   avisa con el evento «cf:ad» (detail.state: filled o empty).
   Con WizAds como proveedor (CF_ADS.provider) va aparte: ver «WizAds» más abajo.
   Cineflix Ads va primero en los huecos con data-cfads: ver «Cineflix Ads» más abajo.
   Códigos: window.CF_ADS (partials/scripts), solo si la página lleva un hueco de la red.
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  const WIDE_FROM = 768;
  const BARS = ['728x90', '320x50'];
  const FILL_TIMEOUT_MS = 10000;
  const CHECK_MS = 400;
  /* Un banner que no termina de cargar no detiene a los siguientes más de esto */
  const BANNER_WAIT_MS = 8000;
  /* «Visto»: más de la mitad del anuncio en la pantalla durante este tiempo (el criterio de Adsterra) */
  const VIEW_MS = 1000;
  /* Se empieza a cargar a una pantalla de distancia: llega pintado cuando el hueco entra en la vista.
     Un hueco al que nadie se acerca no se pide */
  const ROOT_MARGIN = '100% 0px';

  let observer = null;
  let viewer = null;
  const viewTimers = new WeakMap();
  /* El Native Banner ya se insertó en esta pestaña (dura entre navegaciones sin recarga) */
  let nativeUsed = false;
  /* Banners en fila; cada navegación invalida los que aún esperan */
  let queue = Promise.resolve();
  let generation = 0;
  /* Cada relleno lleva su número (data-ad-run): uno que se quitó o se volvió a pedir no sigue */
  let runs = 0;

  const config = () => window.CF_ADS || null;
  const isWizAds = ads => ads?.provider === 'wizads';

  /* Un evento de Umami del hueco (el dispositivo y el país los pone Umami). Su script es diferido:
     si aún no está, se reintenta unas veces */
  function track(name, slot, tries = 0) {
    const data = { hueco: slot.dataset.adSlot, formato: slot.dataset.adFormat, proveedor: slot.dataset.adProvider || config()?.provider || 'adsterra' };
    if (window.umami?.track) {
      try { window.umami.track(name, data); } catch (e) { /* sin medición */ }
    } else if (tries < 5) {
      setTimeout(() => track(name, slot, tries + 1), 2000);
    }
  }

  /* «Anuncio visto», una vez por hueco y página: su anuncio, visible en más de la mitad durante VIEW_MS
     (el del reproductor deja de contar al ocultarse) */
  function watchView(slot) {
    if (!('IntersectionObserver' in window)) return;
    viewer ||= new IntersectionObserver(entries => entries.forEach(({ target, isIntersecting }) => {
      clearTimeout(viewTimers.get(target));
      if (!isIntersecting) return;
      viewTimers.set(target, setTimeout(() => {
        const owner = target.closest('.ad-slot');
        if (!owner?.isConnected || owner.dataset.adSeen) return;
        owner.dataset.adSeen = '1';
        viewer?.unobserve(target);
        track('Anuncio visto', owner);
        /* Cineflix Ads cobra la impresión aquí, una vez */
        if (owner.dataset.adImpression) countImpression(owner.dataset.adImpression);
      }, VIEW_MS));
    }), { threshold: 0.5 });
    viewer.observe(slot.querySelector('.ad-slot__frame'));
  }

  function choose(slot, ads) {
    const narrow = window.innerWidth < WIDE_FROM;
    const formats = ((narrow ? slot.dataset.adFormatsNarrow : slot.dataset.adFormats) || '').split(/\s+/).filter(Boolean);
    const frame = slot.querySelector('.ad-slot__frame');
    /* data-ad-room: el ancho que deja su página (el de encima del video se ajusta a su anuncio) */
    const width = Number(slot.dataset.adRoom) || frame?.clientWidth || slot.clientWidth || window.innerWidth;
    const banners = ads.banners || {};

    for (const format of formats) {
      if (format === 'native') {
        if (ads.native && !nativeUsed) return { kind: 'native', code: ads.native };
      } else if (format === 'leaderboard') {
        const sizes = BARS.filter(size => banners[size]);
        const size = sizes.find(s => banners[s].width <= width) || sizes[sizes.length - 1];
        if (size) return { kind: 'banner', code: banners[size] };
      } else if (banners[format]) {
        return { kind: 'banner', code: banners[format] };
      }
    }
    return null;
  }

  const refreshScroll = (() => {
    let timer = 0;
    return () => { clearTimeout(timer); timer = setTimeout(() => window.ScrollTrigger?.refresh(), 250); };
  })();

  /* El código del Native Banner como lo da Adsterra: <script async data-cfasync="false" src> y su contenedor */
  function insertNative(frame, code) {
    const script = document.createElement('script');
    script.async = true;
    script.setAttribute('data-cfasync', 'false');
    script.src = code.src;
    const container = document.createElement('div');
    container.id = code.container;
    frame.replaceChildren(script, container);
  }

  /* El de un banner: <script>atOptions = {…}</script> y <script src>; el siguiente espera a que este cargue */
  function insertBanner(frame, code, current) {
    const mine = generation;
    queue = queue.then(() => new Promise(resolve => {
      if (mine !== generation || !current()) return resolve();
      const options = document.createElement('script');
      options.textContent = `atOptions = ${JSON.stringify({ key: code.key, format: 'iframe', height: code.height, width: code.width, params: {} })};`;
      const invoke = document.createElement('script');
      const done = () => { clearTimeout(limit); resolve(); };
      const limit = setTimeout(done, BANNER_WAIT_MS);
      invoke.onload = done;
      invoke.onerror = done;
      invoke.src = code.src;
      frame.replaceChildren(options, invoke);
    }));
  }

  /* Primero la campaña de Cineflix Ads del hueco, si trae una; si ninguna de sus imágenes cabe, la red
     (data-cfads-fallback) o nada */
  function fill(slot) {
    if (slot.dataset.adState) return;
    if (slot.dataset.cfads && !slot.dataset.cfadsTried) {
      slot.dataset.cfadsTried = '1';
      if (fillOwn(slot, ownCampaign(slot))) return;
      if (slot.dataset.cfadsFallback !== '1' || !config() || isWizAds(config())) return close(slot);
    }
    fillNetwork(slot);
  }

  function fillNetwork(slot) {
    const ads = config();
    if (!ads || slot.dataset.adState) return;
    const choice = choose(slot, ads);
    if (!choice) return close(slot);

    const run = String(++runs);
    slot.dataset.adRun = run;
    const current = () => slot.isConnected && slot.dataset.adRun === run;
    slot.dataset.adState = 'loading';
    const frame = slot.querySelector('.ad-slot__frame');
    if (choice.kind === 'native') {
      nativeUsed = true;
      slot.dataset.adFormat = 'native';
      insertNative(frame, choice.code);
    } else {
      slot.dataset.adFormat = `${choice.code.width}x${choice.code.height}`;
      frame.style.minHeight = `${choice.code.height}px`;
      insertBanner(frame, choice.code, current);
    }
    watch(slot, frame, current);
  }

  const announce = (slot, state) => slot.dispatchEvent(new CustomEvent('cf:ad', { detail: { state } }));

  /* Hay anuncio cuando el hueco tiene algo con alto aparte de los scripts (el iframe del banner, la rejilla
     del nativo). Sin nada en FILL_TIMEOUT_MS, el hueco se cierra. WizAds trae su propia prueba (shown) */
  const hasContent = frame => [...frame.children].some(el => el.tagName !== 'SCRIPT' && el.offsetHeight > 10);

  function watch(slot, frame, current, { shown = () => hasContent(frame), timeout = FILL_TIMEOUT_MS } = {}) {
    const started = Date.now();
    const timer = setInterval(() => {
      if (!current()) return clearInterval(timer);
      if (shown()) {
        clearInterval(timer);
        slot.dataset.adState = 'filled';
        slot.classList.add('is-filled');
        refreshScroll();
        track('Anuncio cargado', slot);
        watchView(slot);
        announce(slot, 'filled');
      } else if (Date.now() - started > timeout) {
        clearInterval(timer);
        close(slot);
      }
    }, CHECK_MS);
  }

  /* ---------------------------------------------------------------- WizAds
     Su script (s.js, el «código multiuso») se inicia una vez por carga de página: entonces busca sus huecos
     (<div id="movie_banner_<pkey>">, uno por id) y el contenedor de su video autoplay (#movie_video); lo que
     aparece después no lo ve, y si ya se inició (window.movieadsPlaced) no hace nada. Pegado en Sistema →
     Scripts, con wire:navigate solo funcionaba en la primera página: su reproductor flotante se iba con el
     cambio de página y el script se paraba («Movieads already initiated», double_load en sus registros;
     comprobado en producción el 2026-11-24). Aquí cada página prepara sus huecos visibles y lo vuelve a
     iniciar, como si se hubiera cargado de nuevo. Los huecos que llegan después (Ajax) se cierran */
  /* Tarda en iniciarse (espera a la pestaña visible y a cargar su segundo script) y hasta 5 s más a que el
     hueco tenga tamaño */
  const WIZ_FILL_TIMEOUT_MS = 20000;
  let wizStarted = false;
  /* Sus huecos ya puestos en esta página: cada uno solo se rellena una vez */
  let wizUsed = new Set();
  /* Los que esperan a verse para empezar a contar su plazo */
  let wizViewer = null;
  const wizPending = new WeakMap();

  /* El tamaño que se le da: sus banners son adaptables y se ajustan a él */
  function wizSize(format, width) {
    if (format === 'native') return { name: 'grande', width: Math.min(970, width), height: 250 };
    if (format === 'leaderboard') return width >= 728 ? { name: '728x90', width: 728, height: 90 } : { name: '320x50', width: 320, height: 50 };
    return { name: '300x250', width: 300, height: 250 };
  }

  /* Hay anuncio cuando su marco (un iframe sin dirección que escribe él) tiene dentro algo que se ve: una
     imagen, un iframe, un video, un lienzo, un fondo con imagen o texto. Sin anuncio deja cajas vacías del
     tamaño del hueco (comprobado en local el 2026-11-24), que no cuentan. Si no se puede mirar dentro, basta
     con el marco */
  const WIZ_MEDIA = ['IMG', 'IFRAME', 'VIDEO', 'CANVAS', 'svg', 'OBJECT', 'EMBED', 'PICTURE'];
  function wizShown(box) {
    return [...box.querySelectorAll('iframe')].some(frame => {
      if (frame.offsetHeight <= 10) return false;
      try {
        const doc = frame.contentDocument;
        if (!doc?.body) return false;
        return [...doc.body.querySelectorAll('*')].some(el => {
          if (el.getBoundingClientRect().height <= 10) return false;
          if (WIZ_MEDIA.includes(el.tagName)) return true;
          return doc.defaultView.getComputedStyle(el).backgroundImage !== 'none' || (el.children.length === 0 && el.textContent.trim() !== '');
        });
      } catch (e) {
        return true;
      }
    });
  }

  function wizPlace(slot, ads) {
    const frame = slot.querySelector('.ad-slot__frame');
    /* Uno oculto (la versión apilada o la de columna de la persona, según el ancho) lo rellenaría igual */
    if (!frame || !slot.getClientRects().length) return close(slot);
    const narrow = window.innerWidth < WIDE_FROM;
    const formats = ((narrow ? slot.dataset.adFormatsNarrow : slot.dataset.adFormats) || '').split(/\s+/).filter(Boolean);
    const format = formats.find(f => ads.placements?.[f] && !wizUsed.has(ads.placements[f]));
    if (!format) return close(slot);

    const pkey = ads.placements[format];
    wizUsed.add(pkey);
    const size = wizSize(format, frame.clientWidth || slot.clientWidth || window.innerWidth);
    const run = String(++runs);
    slot.dataset.adRun = run;
    slot.dataset.adState = 'loading';
    slot.dataset.adFormat = size.name;
    const box = document.createElement('div');
    box.id = `movie_banner_${pkey}`;
    /* color-scheme: el de su marco. Con el oscuro del sitio, Chrome pinta el marco de blanco mientras espera */
    box.style.cssText = `width: ${size.width}px; max-width: 100%; height: ${size.height}px; margin: 0 auto; color-scheme: normal;`;
    frame.style.minHeight = `${size.height}px`;
    frame.replaceChildren(box);
    const start = () => watch(slot, frame, () => slot.isConnected && slot.dataset.adRun === run, { shown: () => wizShown(box), timeout: WIZ_FILL_TIMEOUT_MS });
    /* WizAds pide el banner cuando el hueco se ve (su propio IntersectionObserver): el plazo cuenta desde
       entonces, o uno de más abajo se cerraría antes de que se llegue a él */
    if (!('IntersectionObserver' in window)) return start();
    wizViewer ||= new IntersectionObserver(entries => entries.forEach(({ target, isIntersecting }) => {
      if (!isIntersecting) return;
      wizViewer.unobserve(target);
      wizPending.get(target)?.();
    }), { threshold: 0.5 });
    wizPending.set(box, start);
    wizViewer.observe(box);
  }

  function wizStart(ads) {
    wizStarted = true;
    if (!ads.script) return;
    /* El contenedor de su video autoplay, dentro de <body> como lo da WizAds */
    if (!document.getElementById('movie_video')) {
      const video = document.createElement('div');
      video.id = 'movie_video';
      document.body.prepend(video);
    }
    /* Que se inicie de nuevo en esta página: lo del anterior se fue con el cambio de página */
    try { delete window.movieadsPlaced; } catch (e) { window.movieadsPlaced = undefined; }
    const script = document.createElement('script');
    script.async = true;
    script.src = ads.script;
    document.body.append(script);
  }

  /* ---------------------------------------------------------------- Cineflix Ads
     El servidor eligió la campaña del hueco (data-cfads: sus imágenes, la más ancha primero, con la dirección de
     su impresión y la de su clic). Se pone la del primer formato del hueco que tenga una imagen que cabe, como
     un enlace con su imagen (rel="sponsored"). La impresión se pide cuando más de la mitad estuvo VIEW_MS en la
     pantalla (watchView): una vez por hueco. El de encima del video pide otra campaña cada vez que su página lo
     muestra (data-cfads-refresh) */
  const SIZES_OF = { native: ['728x90'], leaderboard: BARS };

  function ownCampaign(slot) {
    try { return JSON.parse(slot.dataset.cfads || 'null'); } catch (e) { return null; }
  }

  function chooseOwn(slot, campaign) {
    const ads = campaign?.ads || [];
    const narrow = window.innerWidth < WIDE_FROM;
    const formats = ((narrow ? slot.dataset.adFormatsNarrow : slot.dataset.adFormats) || '').split(/\s+/).filter(Boolean);
    const frame = slot.querySelector('.ad-slot__frame');
    const width = Number(slot.dataset.adRoom) || frame?.clientWidth || slot.clientWidth || window.innerWidth;
    for (const format of formats) {
      const sizes = SIZES_OF[format] || [format];
      const ad = ads.find(item => sizes.includes(`${item.w}x${item.h}`) && item.w <= width);
      if (ad) return ad;
    }
    return null;
  }

  function fillOwn(slot, campaign) {
    const ad = chooseOwn(slot, campaign);
    const frame = slot.querySelector('.ad-slot__frame');
    if (!ad || !frame) return false;

    const run = String(++runs);
    slot.dataset.adRun = run;
    slot.dataset.adState = 'loading';
    slot.dataset.adProvider = 'cineflix';
    slot.dataset.adFormat = `${ad.w}x${ad.h}`;
    slot.dataset.adImpression = ad.i;
    frame.style.minHeight = `${ad.h}px`;
    const link = document.createElement('a');
    link.className = 'ad-slot__own';
    link.href = ad.c;
    link.target = '_blank';
    link.rel = 'noopener sponsored';
    const image = new Image(ad.w, ad.h);
    image.alt = ad.alt || '';
    image.decoding = 'async';
    image.src = ad.src;
    link.append(image);
    frame.replaceChildren(link);
    watch(slot, frame, () => slot.isConnected && slot.dataset.adRun === run, { shown: () => image.complete && image.naturalWidth > 0 });
    return true;
  }

  function countImpression(url) {
    try {
      fetch(url, { method: 'POST', keepalive: true, credentials: 'omit', cache: 'no-store' }).catch(() => {});
    } catch (e) { /* sin red */ }
  }

  /* El de encima del video: otra campaña cada vez; sin ninguna que quepa, la red (si puede) o nada */
  async function showOwn(slot) {
    const run = String(++runs);
    slot.dataset.adRun = run;
    slot.dataset.adState = 'loading';
    let campaign = null;
    try {
      const response = await fetch(slot.dataset.cfadsRefresh, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
      if (response.ok) campaign = await response.json();
    } catch (e) { /* sin campaña */ }
    if (!slot.isConnected || slot.dataset.adRun !== run) return;
    delete slot.dataset.adRun;
    delete slot.dataset.adState;
    if (fillOwn(slot, campaign)) return;
    if (slot.dataset.cfadsFallback === '1' && config() && !isWizAds(config())) return fillNetwork(slot);
    close(slot);
  }

  async function fillHouse(slot) {
    const run = String(++runs);
    slot.dataset.adRun = run;
    slot.dataset.adState = 'loading';
    slot.querySelector('.ad-slot__frame')?.replaceChildren();
    let campaign = null;
    try {
      const response = await fetch(slot.dataset.cfadsHouse, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
      if (response.ok) campaign = await response.json();
    } catch (e) { /* sin campaña */ }
    if (!slot.isConnected || slot.dataset.adRun !== run) return;
    delete slot.dataset.adRun;
    delete slot.dataset.adState;
    if (!fillOwn(slot, campaign)) close(slot);
  }

  function wizScan(slots, ads) {
    slots.forEach(slot => { slot.dataset.adWatched = '1'; });
    if (wizStarted) return slots.forEach(close);
    slots.forEach(slot => wizPlace(slot, ads));
    wizStart(ads);
  }

  /* Vacío: antes de cerrarlo, la campaña de relleno del admin si el hueco la admite (data-cfads-house, una vez) */
  function close(slot) {
    if (slot.dataset.cfadsHouse && !slot.dataset.cfadsHouseTried && slot.isConnected) {
      slot.dataset.cfadsHouseTried = '1';
      fillHouse(slot);
      return;
    }
    slot.dataset.adState = 'empty';
    delete slot.dataset.adRun;
    slot.classList.add('is-empty');
    slot.querySelector('.ad-slot__frame')?.replaceChildren();
    refreshScroll();
    announce(slot, 'empty');
  }

  /* Deja el hueco como nuevo: sin anuncio, sin medir y sin relleno en curso */
  function reset(slot) {
    const frame = slot.querySelector('.ad-slot__frame');
    if (frame) {
      viewer?.unobserve(frame);
      clearTimeout(viewTimers.get(frame));
      frame.replaceChildren();
      frame.style.minHeight = '';
    }
    ['adState', 'adRun', 'adSeen', 'adFormat', 'adProvider', 'adImpression', 'cfadsTried', 'cfadsHouseTried'].forEach(key => delete slot.dataset[key]);
    slot.classList.remove('is-filled', 'is-empty');
  }

  /* Un hueco data-ad-manual: un anuncio nuevo (room: el ancho que tiene). Nunca se llama con el anterior
     a la vista: su página lo quita antes con hide() */
  function show(slot, room) {
    reset(slot);
    if (room > 0) slot.dataset.adRoom = String(Math.floor(room));
    else delete slot.dataset.adRoom;
    if (slot.dataset.cfadsRefresh) return showOwn(slot);
    /* WizAds no los rellena (la página ni siquiera los lleva): solo ve los huecos del principio */
    if (!config() || isWizAds(config())) return close(slot);
    fill(slot);
  }

  /* Lo quita; closed: lo cerró quien lo veía («Anuncio cerrado» en Umami) */
  function hide(slot, { closed = false } = {}) {
    if (closed && slot.dataset.adState === 'filled') track('Anuncio cerrado', slot);
    reset(slot);
  }

  /* Los huecos nuevos de la página (también los que llegan por Ajax, como los resultados del catálogo).
     Uno oculto (el del cargador del reproductor) se rellena cuando se muestra: entonces entra en la
     pantalla. Los data-ad-manual los lleva su página */
  function scan() {
    const slots = [...document.querySelectorAll('.ad-slot[data-ad-slot]:not([data-ad-watched]):not([data-ad-manual])')];
    if (!slots.length) return;
    /* Los de Cineflix Ads van con su campaña aunque no haya red (CF_ADS null) y fuera de WizAds */
    const own = slots.filter(slot => slot.dataset.cfads);
    const rest = slots.filter(slot => !slot.dataset.cfads);
    if (own.length) observe(own);
    if (!rest.length) return;
    if (!config()) {
      rest.forEach(close);
      return;
    }
    if (isWizAds(config())) return wizScan(rest, config());
    observe(rest);
  }

  function observe(slots) {
    if (!('IntersectionObserver' in window)) {
      slots.forEach(slot => { slot.dataset.adWatched = '1'; fill(slot); });
      return;
    }
    observer ||= new IntersectionObserver(entries => entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      observer.unobserve(entry.target);
      fill(entry.target);
    }), { rootMargin: ROOT_MARGIN });
    slots.forEach(slot => { slot.dataset.adWatched = '1'; observer.observe(slot); });
  }

  CF.ads = { scan, show, hide };

  document.addEventListener('livewire:navigating', () => {
    generation++;
    wizStarted = false;
    wizUsed = new Set();
    wizViewer?.disconnect();
    wizViewer = null;
    observer?.disconnect();
    observer = null;
    viewer?.disconnect();
    viewer = null;
  });
  document.addEventListener('livewire:navigated', scan);
})();
