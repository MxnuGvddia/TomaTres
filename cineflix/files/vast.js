/* ==========================================================================
   CineFlix · Anuncios de video VAST del reproductor (CF.vast)
   - Sistema → Anuncios, «Reproductor · pre-roll» y «Reproductor · mid-roll»:
     etiquetas VAST de Adwise y de Zaid, que el reproductor lleva en
     #vpVast (data-preroll y data-midroll). pages/watch.js decide cuándo sale
     cada uno y de qué red.
   - request(tag) la pide (siguiendo sus Wrapper, hasta MAX_WRAPPERS) y da los
     anuncios lineales que trae, en su orden. Uno sin anuncios avisa a su Error
     con el código 303. El «(host)» de las etiquetas de Adwise lleva el dominio.
   - play(layer, ads, opts) pone en la capa el primero que este navegador puede
     reproducir (MP4 o WebM progresivo; nunca VPAID) y, si no arranca, el
     siguiente: cuenta atrás, «Saltar anuncio» cuando su skipoffset lo deja
     (con opts.skipAfter, a esos segundos como mucho, también en uno que no
     deja saltarlo), silencio y «Más información». Ese botón y un toque en el
     video abren al anunciante (su ClickThrough) y dejan el anuncio en pausa; con
     el anuncio así, otro toque en el video lo reanuda. Avisa a sus píxeles: Impression al primer fotograma,
     creativeView, start, los cuartos, complete, skip, mute, unmute, pause,
     resume, progress, ClickTracking y Error con su código. Devuelve
     { done, stop }: done da 'completed', 'skipped', 'stopped', 'blocked' (el
     navegador no deja reproducir, ni sin sonido; con opts.soundRequired, el
     de una red que solo se vende con sonido, ya no se intenta sin él) o
     'none' (ninguno sirvió).
   - Umami: «Anuncio cargado» al empezar, «Anuncio visto» con VIEW_MS sonando y
     «Anuncio cerrado» al saltarlo, con hueco (player-preroll o player-midroll),
     formato «vast» y proveedor (opts.network, la red; si no, su AdSystem).
   - Overview → Anuncios de video: request(tag, { stats: { slot, network } })
     cuenta la solicitud y si trajo anuncio, y cada anuncio que empieza (su
     Impression) y cada clic al anunciante se cuentan en la etiqueta de la que
     salió. Las cuentas se
     mandan cada STATS_FLUSH_MS y al salir del reproductor (keepalive).
   ========================================================================== */
(function () {
  const t = (text, params) => window.CF.t(text, params);
  const MAX_WRAPPERS = 4;
  /* La etiqueta entera, con sus Wrapper */
  const REQUEST_TIMEOUT_MS = 6000;
  /* Del play() a su primer fotograma: si no, error 402 y el siguiente */
  const START_TIMEOUT_MS = 8000;
  const VIEW_MS = 2000;
  const STATS_FLUSH_MS = 15000;

  /* ------------------------------------------------------------------ Macros */
  const pad = (n, size = 2) => String(Math.floor(n)).padStart(size, '0');
  const playhead = s => {
    const v = Math.max(0, Number(s) || 0);
    return `${pad(v / 3600)}:${pad((v / 60) % 60)}:${pad(v % 60)}.${pad((v % 1) * 1000, 3)}`;
  };
  const random = () => String(Math.floor(Math.random() * 1e8)).padStart(8, '0');

  /* Los macros de VAST que trae una URL; los demás se quedan como están */
  function fill(url, values = {}) {
    return String(url || '').trim().replace(/\[(ERRORCODE|CACHEBUSTING|TIMESTAMP|CONTENTPLAYHEAD|ADPLAYHEAD|ASSETURI|PAGEURL|DOMAIN)\]|%%CACHEBUSTER%%|\(host\)/g, (macro, name) => {
      /* Adwise: «external_subid=(host)», el dominio del sitio */
      if (macro === '(host)') return encodeURIComponent(location.hostname);
      switch (name) {
        case 'ERRORCODE': return String(values.code ?? 900);
        case 'CACHEBUSTING': return random();
        case 'TIMESTAMP': return encodeURIComponent(new Date().toISOString());
        case 'CONTENTPLAYHEAD': return encodeURIComponent(playhead(values.contentAt));
        case 'ADPLAYHEAD': return encodeURIComponent(playhead(values.adAt));
        case 'ASSETURI': return values.asset ? encodeURIComponent(values.asset) : macro;
        /* Sin la query: solo la página */
        case 'PAGEURL': return encodeURIComponent(location.origin + location.pathname);
        case 'DOMAIN': return encodeURIComponent(location.hostname);
        default: return random();
      }
    });
  }

  /* Un píxel por URL (GET con las cookies del anunciante, como un <img>) */
  function ping(urls, values) {
    (urls || []).forEach(url => {
      if (!url) return;
      const image = new Image();
      image.src = fill(url, values);
    });
  }

  /* ----------------------------------------------------------------- Lectura */
  const named = (node, name) => node.localName.toLowerCase() === name.toLowerCase();
  const kids = (node, name) => [...(node?.children || [])].filter(child => named(child, name));
  const kid = (node, name) => kids(node, name)[0] || null;
  const deep = (node, name) => [...(node?.getElementsByTagName('*') || [])].filter(child => named(child, name));
  const text = node => (node?.textContent || '').trim();

  /* "00:00:15" o "00:00:15.500" → segundos */
  const seconds = value => {
    const match = /^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(String(value || '').trim());
    return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : null;
  };
  /* El skipoffset o el offset de un progress: un tiempo o un porcentaje de la duración */
  const offset = (value, duration) => {
    const raw = String(value || '').trim();
    if (/^\d+(\.\d+)?%$/.test(raw)) return duration ? (duration * parseFloat(raw)) / 100 : null;
    return seconds(raw);
  };

  /* Lo que importa de un <Ad> (InLine o Wrapper): su primer Linear, sus píxeles y sus videos */
  function read(adNode) {
    const body = kid(adNode, 'InLine') || kid(adNode, 'Wrapper');
    if (!body) return null;
    const linear = deep(body, 'Linear')[0] || null;
    const tracking = {};
    if (linear) {
      deep(linear, 'Tracking').forEach(node => {
        const event = node.getAttribute('event');
        const url = text(node);
        if (event && url) (tracking[event] ||= []).push({ url, offset: node.getAttribute('offset') });
      });
    }
    const wrapper = named(body, 'Wrapper');
    return {
      sequence: Number(adNode.getAttribute('sequence')) || 0,
      system: text(kid(body, 'AdSystem')),
      wrapper,
      next: wrapper ? text(kid(body, 'VASTAdTagURI')) : '',
      linear: !!linear,
      impressions: kids(body, 'Impression').map(text).filter(Boolean),
      errors: kids(body, 'Error').map(text).filter(Boolean),
      tracking,
      clickTracking: linear ? deep(linear, 'ClickTracking').map(text).filter(Boolean) : [],
      clickThrough: linear ? text(deep(linear, 'ClickThrough')[0]) : '',
      duration: linear ? seconds(text(kid(linear, 'Duration'))) : null,
      skipOffset: linear?.getAttribute('skipoffset') || null,
      media: linear ? deep(linear, 'MediaFile').map(node => ({
        url: text(node),
        type: (node.getAttribute('type') || '').toLowerCase(),
        width: Number(node.getAttribute('width')) || 0,
        delivery: (node.getAttribute('delivery') || 'progressive').toLowerCase(),
        api: (node.getAttribute('apiFramework') || '').toLowerCase(),
      })) : [],
    };
  }

  /* Un InLine con los píxeles de los Wrapper que llevaron hasta él */
  function merge(parent, ad) {
    const tracking = { ...parent.tracking };
    Object.entries(ad.tracking).forEach(([event, list]) => { tracking[event] = [...(tracking[event] || []), ...list]; });
    return {
      ...ad,
      system: ad.system || parent.system,
      impressions: [...parent.impressions, ...ad.impressions],
      errors: [...parent.errors, ...ad.errors],
      tracking,
      clickTracking: [...parent.clickTracking, ...ad.clickTracking],
    };
  }

  /* Primero con las cookies del anunciante; si su CORS no las deja (Access-Control-Allow-Origin: *), sin ellas */
  async function fetchXml(url, signal) {
    const get = credentials => fetch(url, { credentials, signal, cache: 'no-store' });
    let response;
    try { response = await get('include'); } catch (err) {
      if (signal.aborted) throw err;
      response = await get('omit');
    }
    if (!response.ok) throw Object.assign(new Error(`VAST ${response.status}`), { code: 900 });
    const xml = new DOMParser().parseFromString(await response.text(), 'text/xml');
    if (xml.getElementsByTagName('parsererror').length || !named(xml.documentElement, 'VAST')) throw Object.assign(new Error('VAST ilegible'), { code: 100 });
    return xml;
  }

  /* Los anuncios lineales de una etiqueta, en su orden (los de sequence primero). De los Wrapper se sigue
     uno tras otro hasta que alguno da un anuncio */
  async function resolve(url, signal, depth, parent) {
    const xml = await fetchXml(url, signal);
    const root = xml.documentElement;
    const nodes = kids(root, 'Ad');
    if (!nodes.length) {
      ping([...(parent?.errors || []), ...kids(root, 'Error').map(text)], { code: 303 });
      return [];
    }
    const ads = nodes.map(read).filter(Boolean).sort((a, b) => (a.sequence || Infinity) - (b.sequence || Infinity));
    const found = [];
    for (const ad of ads) {
      const merged = parent ? merge(parent, ad) : ad;
      if (!ad.wrapper) {
        if (ad.linear) found.push(merged);
        continue;
      }
      if (found.length) break;
      if (depth >= MAX_WRAPPERS || !ad.next) { ping(merged.errors, { code: 302 }); continue; }
      try {
        found.push(...await resolve(fill(ad.next), signal, depth + 1, merged));
      } catch (err) {
        if (signal.aborted) throw err;
        ping(merged.errors, { code: err?.code === 100 ? 100 : 300 });
      }
    }
    if (!found.length && parent) ping(parent.errors, { code: 303 });
    return found;
  }

  /* ------------------------------------------------------------------ Estadísticas (Overview) */
  /* Lo contado desde el último envío: por tanda, red y etiqueta */
  const counts = new Map();
  let flushTimer = null;

  function flush() {
    clearTimeout(flushTimer);
    flushTimer = null;
    const url = window.CF_ROUTES?.videoAdStats;
    if (!counts.size || !url || !CF.http) return;
    const stats = [...counts.values()];
    counts.clear();
    /* El servidor acepta hasta 20 por envío */
    for (let i = 0; i < stats.length; i += 20) {
      CF.http.request('POST', url, { stats: stats.slice(i, i + 20) }, { keepalive: true }).catch(() => {});
    }
  }

  function count(stats, field) {
    if (!stats?.slot || !stats.network || !stats.tag) return;
    const key = `${stats.slot}|${stats.network}|${stats.tag}`;
    const entry = counts.get(key) || { slot: stats.slot, network: stats.network, tag: stats.tag, requests: 0, fills: 0, impressions: 0, clicks: 0 };
    entry[field] += 1;
    counts.set(key, entry);
    /* Cada cuenta tiene un tope por envío: antes de llegar, se manda */
    if (entry[field] >= 50) flush();
    else if (!flushTimer) flushTimer = setTimeout(flush, STATS_FLUSH_MS);
  }

  /* Al salir: la pestaña se cierra o pasa al fondo, o la SPA deja el reproductor */
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  document.addEventListener('livewire:navigating', flush);

  /* Los anuncios de la etiqueta; [] si no trae, falla o tarda más de timeout. Con stats ({ slot, network }) se
     cuenta la solicitud, si trajo anuncio, y cada anuncio lleva de qué etiqueta salió (su Impression se cuenta ahí) */
  async function request(tag, { timeout = REQUEST_TIMEOUT_MS, stats = null } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const source = stats ? { slot: stats.slot, network: stats.network, tag } : null;
    let ads = [];
    try {
      ads = await resolve(fill(tag), controller.signal, 0, null);
    } catch (err) {
      ads = [];
    } finally {
      clearTimeout(timer);
    }
    if (source) {
      count(source, 'requests');
      if (ads.length) count(source, 'fills');
      ads.forEach(ad => { ad.source = source; });
    }
    return ads;
  }

  /* El video que mejor le va al reproductor: el más estrecho que lo cubre (o el más ancho si ninguno), MP4 antes que WebM */
  function pickMedia(ad, probe, width) {
    const usable = ad.media.filter(m => m.url && m.delivery === 'progressive' && !m.api && m.type.startsWith('video/') && probe.canPlayType(m.type));
    if (!usable.length) return null;
    const target = (width || 1280) * Math.min(window.devicePixelRatio || 1, 2) * 0.9;
    const widths = [...new Set(usable.map(m => m.width))].sort((a, b) => a - b);
    const chosen = widths.find(w => w >= target) ?? widths[widths.length - 1];
    const same = usable.filter(m => m.width === chosen);
    return same.find(m => m.type === 'video/mp4') || same[0];
  }

  /* --------------------------------------------------------------- Medición */
  function track(name, data, tries = 0) {
    if (window.umami?.track) {
      try { window.umami.track(name, data); } catch (e) { /* sin medición */ }
    } else if (tries < 5) {
      setTimeout(() => track(name, data, tries + 1), 2000);
    }
  }

  /* -------------------------------------------------------------- Reproducción */
  const clock = s => {
    const v = Math.max(0, Math.ceil(s));
    return `${Math.floor(v / 60)}:${String(v % 60).padStart(2, '0')}`;
  };

  /* Un anuncio en la capa. Resuelve con 'completed', 'skipped', 'stopped', 'blocked' o 'error' */
  function playOne(layer, ad, media, options, control) {
    const video = layer.querySelector('.vp-vast__video');
    const muteBtn = layer.querySelector('.vp-vast__mute');
    const timeEl = layer.querySelector('.vp-vast__time');
    const moreBtn = layer.querySelector('.vp-vast__more');
    const skipBtn = layer.querySelector('.vp-vast__skip');
    const skipLabel = layer.querySelector('.vp-vast__skip-label');
    const resumeBtn = layer.querySelector('.vp-vast__resume');
    const bar = layer.querySelector('.vp-vast__progress span');
    const umami = { hueco: options.slot, formato: 'vast', proveedor: (options.network || ad.system || 'vast').toLowerCase() };

    return new Promise(done => {
      const listeners = new AbortController();
      const on = (element, event, handler) => element?.addEventListener(event, handler, { signal: listeners.signal });
      let started = false;
      let finished = false;
      let startTimer = 0;
      let viewTimer = 0;
      const reached = new Set();
      const values = () => ({ contentAt: options.contentAt, adAt: video.currentTime, asset: media.url });
      const fire = event => ping((ad.tracking[event] || []).map(item => item.url), values());
      const duration = () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : ad.duration || 0);
      /* El skipoffset del anuncio; con options.skipAfter (Sistema → Anuncios, «Duración fija»), ese tope */
      const skipAt = () => {
        const fromAd = offset(ad.skipOffset, duration());
        if (!(options.skipAfter > 0)) return fromAd;
        return fromAd == null ? options.skipAfter : Math.min(fromAd, options.skipAfter);
      };

      const finish = result => {
        if (finished) return;
        finished = true;
        clearTimeout(startTimer);
        clearTimeout(viewTimer);
        listeners.abort();
        layer.classList.remove('is-clickable');
        video.pause();
        video.removeAttribute('src');
        video.load();
        done(result);
      };
      const fail = code => { ping(ad.errors, { ...values(), code }); finish('error'); };
      control.stop = () => finish('stopped');

      const showMute = () => {
        muteBtn.innerHTML = `<i class="ph-fill ${video.muted ? 'ph-speaker-slash' : 'ph-speaker-high'}" aria-hidden="true"></i>`;
        muteBtn.setAttribute('aria-label', video.muted ? t('Activar sonido') : t('Silenciar'));
      };
      const render = () => {
        const total = duration();
        const at = video.currentTime;
        timeEl.textContent = total ? `· ${clock(total - at)}` : '';
        bar.style.width = total ? `${Math.min(100, (at / total) * 100)}%` : '0%';
        const skip = skipAt();
        skipBtn.hidden = skip == null || !started;
        if (skip != null) {
          const left = skip - at;
          skipBtn.disabled = left > 0;
          skipLabel.textContent = left > 0 ? t('Saltar en :seconds', { seconds: Math.ceil(left) }) : t('Saltar anuncio');
        }
      };

      startTimer = setTimeout(() => fail(402), START_TIMEOUT_MS);
      moreBtn.hidden = !ad.clickThrough;
      layer.classList.toggle('is-clickable', !!ad.clickThrough);
      resumeBtn.hidden = true;
      skipBtn.hidden = true;
      timeEl.textContent = '';
      bar.style.width = '0%';

      on(video, 'playing', () => {
        resumeBtn.hidden = true;
        if (started) return;
        started = true;
        clearTimeout(startTimer);
        ping(ad.impressions, values());
        count(ad.source, 'impressions');
        fire('creativeView');
        fire('start');
        track('Anuncio cargado', umami);
        viewTimer = setTimeout(() => track('Anuncio visto', umami), VIEW_MS);
        render();
      });
      on(video, 'timeupdate', () => {
        if (!started) return;
        const total = duration();
        const at = video.currentTime;
        [['firstQuartile', 0.25], ['midpoint', 0.5], ['thirdQuartile', 0.75]].forEach(([event, share]) => {
          if (total && at >= total * share && !reached.has(event)) { reached.add(event); fire(event); }
        });
        (ad.tracking.progress || []).forEach((item, index) => {
          const when = offset(item.offset, total);
          if (when != null && at >= when && !reached.has(`progress${index}`)) { reached.add(`progress${index}`); ping([item.url], values()); }
        });
        render();
      });
      on(video, 'ended', () => { fire('complete'); finish('completed'); });
      /* 2: la red (401); 4: formato o archivo que no se puede abrir (403); lo demás, al reproducirlo (405) */
      on(video, 'error', () => fail({ 2: 401, 4: 403 }[video.error?.code] || 405));

      on(muteBtn, 'click', e => {
        e.stopPropagation();
        video.muted = !video.muted;
        if (!video.muted && video.volume === 0) video.volume = 1;
        fire(video.muted ? 'mute' : 'unmute');
        showMute();
      });
      on(skipBtn, 'click', e => {
        e.stopPropagation();
        if (skipBtn.disabled) return;
        fire('skip');
        track('Anuncio cerrado', umami);
        finish('skipped');
      });
      /* El anunciante en otra pestaña; el anuncio espera en pausa hasta que se reanuda */
      const openAdvertiser = () => {
        if (!ad.clickThrough) return;
        window.open(fill(ad.clickThrough, values()), '_blank', 'noopener');
        ping(ad.clickTracking, values());
        count(ad.source, 'clicks');
        if (!video.paused) { video.pause(); fire('pause'); }
        resumeBtn.hidden = false;
      };
      const resume = () => {
        resumeBtn.hidden = true;
        video.play().then(() => fire('resume')).catch(() => { resumeBtn.hidden = false; });
      };
      on(moreBtn, 'click', e => {
        e.stopPropagation();
        openAdvertiser();
      });
      /* Un toque en el video: el anunciante; si ya se abrió y el anuncio espera en pausa, lo reanuda */
      on(video, 'click', e => {
        e.stopPropagation();
        if (!resumeBtn.hidden) resume();
        else openAdvertiser();
      });
      on(resumeBtn, 'click', e => {
        e.stopPropagation();
        resume();
      });

      video.volume = options.volume ?? 1;
      video.muted = !!options.muted;
      showMute();
      if (video.getAttribute('src') !== media.url) video.src = media.url;
      /* Sin permiso para sonar, sin sonido (salvo la red que solo se vende con él); si tampoco, la película sigue sin anuncio */
      const attempt = () => video.play();
      attempt().catch(err => {
        if (finished || err?.name === 'AbortError') return;
        if (err?.name === 'NotAllowedError' && !video.muted && !options.soundRequired) {
          video.muted = true;
          showMute();
          attempt().catch(again => { if (!finished && again?.name !== 'AbortError') finish('blocked'); });
        } else if (err?.name === 'NotAllowedError') {
          finish('blocked');
        } else {
          fail(405);
        }
      });
    });
  }

  /* El primero de ads que arranca; los que no tienen un video para este navegador avisan con 403 */
  function play(layer, ads, options = {}) {
    const control = { stop: () => { control.stopped = true; }, stopped: false };
    const probe = layer.querySelector('.vp-vast__video');
    const done = (async () => {
      for (const ad of ads || []) {
        if (control.stopped) return 'stopped';
        const media = pickMedia(ad, probe, options.width);
        if (!media) { ping(ad.errors, { code: 403, contentAt: options.contentAt }); continue; }
        const result = await playOne(layer, ad, media, options, control);
        if (result !== 'error') return result;
      }
      return control.stopped ? 'stopped' : 'none';
    })();
    return { done, stop: () => control.stop() };
  }

  /* Deja cargando el video del primer anuncio, para que empiece al instante cuando toque */
  function preload(layer, ads, width) {
    const video = layer.querySelector('.vp-vast__video');
    const media = ads?.length ? pickMedia(ads[0], video, width) : null;
    if (media && !video.getAttribute('src')) video.src = media.url;
  }

  window.CF = window.CF || {};
  CF.vast = { request, play, preload };
})();
