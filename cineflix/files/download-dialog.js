/* ==========================================================================
   CineFlix · Botón «Descargar» y su diálogo (descargas sin conexión)
   El botón de la ficha ([data-download] con la URL de los datos y
   [data-download-key] con el título) muestra cómo va su descarga y abre el
   panel #downloadSheet:
   - sin descarga: pide los datos y el cupo a la API, busca las fuentes
     descargables (SSE, con el lock de búsqueda: una a la vez por navegador) y
     deja elegir el audio, la calidad (con lo que ocupará frente al espacio
     libre) y los subtítulos; al confirmar la registra (POST) y la pasa al
     gestor (CF.downloads.start);
   - con descarga: su progreso, pausar, reanudar o eliminar.
   El servidor elige solo: el primero con ese audio, con video directo primero
   (el orden de la API); los demás quedan de relevo para el worker.
   Al volver del registro (?descargar=1) se abre solo.
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  const core = CF.downloadCore;
  if (!core) return;
  const t = (text, params) => CF.t(text, params);
  const { $, $$, esc } = CF.util;

  const MAX_CANDIDATES = 3;
  let session = null;

  /* ---------------------------------------------------------- Formatos */
  const number = (value, digits = 1) => new Intl.NumberFormat(CF.lang, { maximumFractionDigits: digits }).format(value);
  function bytes(value) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let power = value > 0 ? Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1) : 0;
    const amount = value / 1024 ** power;
    return `${number(amount, power < 2 || amount >= 100 ? 0 : 1)} ${units[power]}`;
  }
  const displayNames = (() => { try { return new Intl.DisplayNames([CF.lang], { type: 'language' }); } catch (e) { return null; } })();
  function languageName(code) {
    const normalized = core.normalizeLanguage(code);
    try {
      const name = displayNames?.of(normalized);
      if (name && name.toLowerCase() !== normalized) return name.charAt(0).toUpperCase() + name.slice(1);
    } catch (e) { /* código no reconocido */ }
    return String(code || '').toUpperCase() || t('Otro idioma');
  }
  const heightLabel = height => (height >= 2160 ? '4K' : `${height}p`);
  const percentOf = record => {
    const { done = 0, total = 0 } = record?.progress || {};
    return total ? Math.min(100, Math.floor((done / total) * 100)) : 0;
  };

  /* ------------------------------------------------- Estado del botón */
  const STATES = {
    queued: { icon: 'ph-hourglass-medium', css: 'is-downloading' },
    downloading: { icon: 'ph-circle-notch', css: 'is-downloading' },
    paused: { icon: 'ph-pause-circle', css: 'is-paused' },
    completed: { icon: 'ph-check-circle', css: 'is-done' },
    failed: { icon: 'ph-warning-circle', css: 'is-failed' }
  };

  function labelFor(record, compact) {
    const percent = percentOf(record);
    switch (record?.status) {
      case 'queued': return t('En cola');
      case 'downloading': return compact ? `${percent} %` : t('Descargando :percent %', { percent });
      case 'paused': return compact ? t('En pausa') : t('En pausa · :percent %', { percent });
      case 'completed': return t('Descargada');
      case 'failed': return compact ? t('Error') : t('Error al descargar');
      default: return t('Descargar');
    }
  }

  function paint(button, record) {
    const state = STATES[record?.status] || null;
    const compact = button.classList.contains('action-tile');
    Object.values(STATES).forEach(s => button.classList.remove(s.css));
    if (state) button.classList.add(state.css);
    button.style.setProperty('--progress', `${record?.status === 'completed' ? 100 : percentOf(record)}%`);
    const icon = $('i', button);
    if (icon) icon.className = `ph-bold ${state?.icon || 'ph-download-simple'}`;
    const label = $('.js-download-label', button);
    if (label) label.textContent = labelFor(record, compact);
  }

  async function paintAll(root = document) {
    for (const button of $$('[data-download-key]', root)) {
      paint(button, await CF.downloads?.get(core.idFor(button.dataset.downloadKey)));
    }
  }

  window.addEventListener('cf:downloads', event => {
    const { id, record } = event.detail || {};
    $$('[data-download-key]').forEach(button => { if (core.idFor(button.dataset.downloadKey) === id) paint(button, record); });
    if (session && session.id === id && !session.choosing) renderRecord(record);
  });

  /* ------------------------------------------------------------- Panel */
  const sheet = () => document.getElementById('downloadSheet');
  const body = () => $('[data-download-body]', sheet());
  const foot = () => $('[data-download-foot]', sheet());
  const setFoot = html => { foot().innerHTML = html; };
  const message = (icon, text, extra = '') => `<div class="download-sheet__message"><i class="ph-fill ${icon}" aria-hidden="true"></i><p>${esc(text)}</p>${extra}</div>`;
  const closeButton = label => `<button class="btn btn--ghost" type="button" data-sheet-close>${esc(label || t('Cerrar'))}</button>`;

  /* batch: { label, items } para «Descargar temporada» y «los siguientes 3»: el diálogo es el del
     primer episodio y lo elegido vale para todos */
  async function open(button, batch = null) {
    const el = sheet();
    if (!el) return;
    end();
    const id = core.idFor(button.dataset.downloadKey);
    session = { id, key: button.dataset.downloadKey, endpoint: button.dataset.download, controller: new AbortController(), choosing: false, batch };
    watchClose(el, session);
    CF.ui.sheet.open('downloadSheet');

    if (!CF.downloads?.supported()) {
      body().innerHTML = message('ph-browser', t('Este navegador no puede guardar descargas para verlas sin conexión. Prueba con Chrome o Edge, o con Safari en iOS 17.1 o posterior.'));
      setFoot(closeButton());
      return;
    }
    const record = batch ? null : await CF.downloads.get(id);
    if (record) return renderRecord(record);
    choose(session);
  }

  /* Los episodios de la temporada a la vista que faltan por descargar: todos, o los 3 desde donde va el perfil */
  async function openBatch(trigger) {
    const list = trigger.closest('.episodes') || document;
    const items = [];
    for (const button of $$('.episode__download', list)) {
      items.push({
        key: button.dataset.downloadKey,
        endpoint: button.dataset.download,
        episodeTitle: button.dataset.episodeTitle || '',
        episodeCode: button.dataset.episodeCode || '',
        fraction: Number(button.dataset.fraction) || 0,
        resume: !!button.closest('[data-resume]'),
        downloaded: !!(await CF.downloads?.get(core.idFor(button.dataset.downloadKey)))
      });
    }
    const next = trigger.dataset.downloadBatch === 'next';
    const picked = next ? core.nextEpisodes(items, 3) : items.filter(item => !item.downloaded);
    if (!picked.length) {
      CF.ui.toast(t('Esos episodios ya están en tus descargas.'), 'ph-check-circle');
      return;
    }
    const label = next ? t('Los siguientes episodios') : (trigger.dataset.batchLabel || '');
    open({ dataset: { downloadKey: picked[0].key, download: picked[0].endpoint } }, { label, items: picked });
  }

  /* Al cerrar el panel se corta lo que estaba buscando */
  function watchClose(el, current) {
    const observer = new MutationObserver(() => {
      if (!el.classList.contains('is-open')) { observer.disconnect(); if (session === current) end(); }
    });
    observer.observe(el, { attributes: true, attributeFilter: ['class'] });
  }

  function end() {
    if (!session) return;
    session.controller.abort();
    session = null;
  }

  /* ------------------------------------------- Una descarga que ya existe */
  const PAUSED = {
    user: () => t('En pausa.'),
    offline: () => t('En pausa: sin conexión. Seguirá cuando vuelva.'),
    login: () => t('En pausa: inicia sesión para seguir descargando.'),
    space: () => t('En pausa: este navegador no deja guardar más. Libera espacio o elimina otra descarga y reanúdala.'),
    quota: () => t('En pausa: sigue mañana, cuando se renueve el cupo del día.')
  };

  function renderRecord(record) {
    if (!session || !sheet()) return;
    if (!record) {
      body().innerHTML = message('ph-trash', t('Descarga eliminada.'));
      setFoot(closeButton());
      return;
    }
    const percent = percentOf(record);
    const size = record.progress?.bytes ? bytes(record.progress.bytes) : null;
    const details = [record.output?.quality ? heightLabel(record.output.quality) : null, record.output?.audio?.language ? languageName(record.output.audio.language) : (record.choice?.audio ? languageName(record.choice.audio) : null)].filter(Boolean).join(' · ');
    const bar = `<div class="download-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><span style="width:${percent}%"></span></div>`;
    let status;
    let actions;
    switch (record.status) {
      case 'completed': {
        /* Hasta cuándo se ve sin conexión (con conexión se renueva sola), o por qué ya no */
        const date = value => { try { return new Intl.DateTimeFormat(CF.lang, { dateStyle: 'medium' }).format(value); } catch (e) { return ''; } };
        const expiry = record.expiresAt ? (core.expired(record)
          ? t('Caducó el :date. Se renueva sola al conectarte.', { date: date(record.expiresAt) })
          : t('Se puede ver sin conexión hasta el :date.', { date: date(record.expiresAt) })) : '';
        const meta = `<p class="download-sheet__meta">${esc([details, size].filter(Boolean).join(' · '))}</p>${expiry ? `<p class="download-sheet__meta">${esc(expiry)}</p>` : ''}`;
        status = record.blocked
          ? message('ph-prohibit', t('Este título ya no se puede ver en CineFlix. Puedes eliminar la descarga.'))
          : message('ph-check-circle', t('Descargada en este navegador.'), meta);
        if (record.blocked) {
          actions = `<button class="btn btn--ghost" type="button" data-download-action="remove"><i class="ph-bold ph-trash"></i><span>${t('Eliminar')}</span></button>${closeButton()}`;
          break;
        }
      }
        actions = `<button class="btn btn--ghost" type="button" data-download-action="remove"><i class="ph-bold ph-trash"></i><span>${t('Eliminar')}</span></button>${window.CF_ROUTES?.downloadPlayer ? `<a class="btn btn--primary" data-navigate href="${esc(`${window.CF_ROUTES.downloadPlayer}?id=${encodeURIComponent(record.id)}`)}"><i class="ph-fill ph-play"></i><span>${t('Ver la descarga')}</span></a>` : closeButton()}`;
        break;
      case 'failed':
        status = message('ph-warning-circle', t('La descarga no se pudo completar.'), `<p class="download-sheet__meta">${esc(details)}</p>`);
        actions = `<button class="btn btn--ghost" type="button" data-download-action="remove"><i class="ph-bold ph-trash"></i><span>${t('Eliminar')}</span></button><button class="btn btn--primary" type="button" data-download-action="resume"><i class="ph-bold ph-arrow-clockwise"></i><span>${t('Volver a intentar')}</span></button>`;
        break;
      case 'paused':
        status = `${message('ph-pause-circle', (PAUSED[record.pausedBy] || PAUSED.user)())}${bar}<p class="download-sheet__meta">${esc([`${percent} %`, size, details].filter(Boolean).join(' · '))}</p>`;
        actions = `<button class="btn btn--ghost" type="button" data-download-action="remove"><i class="ph-bold ph-trash"></i><span>${t('Eliminar')}</span></button><button class="btn btn--primary" type="button" data-download-action="resume"><i class="ph-bold ph-play"></i><span>${t('Reanudar')}</span></button>`;
        break;
      default:
        status = `${message('ph-download-simple', record.status === 'queued' ? t('En cola: empezará al terminar la que está en curso.') : t('Descargando. Puedes seguir navegando por CineFlix.'))}${bar}<p class="download-sheet__meta">${esc([`${percent} %`, size, details].filter(Boolean).join(' · '))}</p>`;
        actions = `<button class="btn btn--ghost" type="button" data-download-action="remove"><i class="ph-bold ph-trash"></i><span>${t('Eliminar')}</span></button><button class="btn btn--glass" type="button" data-download-action="pause"><i class="ph-bold ph-pause"></i><span>${t('Pausar')}</span></button>`;
    }
    const episode = record.episodeCode ? `<p class="download-sheet__meta">${esc([record.episodeCode, record.episodeTitle].filter(Boolean).join(' · '))}</p>` : '';
    body().innerHTML = `<p class="download-sheet__title">${esc(record.title || '')}</p>${episode}${status}`;
    setFoot(actions);
  }

  /* ----------------------------------------------------- Elegir y descargar */
  async function choose(current) {
    current.choosing = true;
    body().innerHTML = message('ph-circle-notch download-sheet__spin', t('Preparando la descarga…'));
    setFoot(closeButton(t('Cancelar')));

    let payload;
    try {
      payload = await CF.http.json(current.endpoint);
    } catch (err) {
      if (session !== current) return;
      return failure(err);
    }
    if (session !== current) return;
    current.payload = payload;

    if (!payload.can_search) {
      const episodes = payload.type === 'serie';
      let text;
      if (payload.quota.limit === 0) text = episodes ? t('Las descargas de episodios no están disponibles.') : t('Las descargas de películas no están disponibles.');
      else text = episodes
        ? t('Ya descargaste tu episodio de hoy. Mañana podrás descargar otro.|Ya descargaste tus :count episodios de hoy. Mañana podrás descargar más.', { count: payload.quota.limit })
        : t('Ya descargaste tu película de hoy. Mañana podrás descargar otra.|Ya descargaste tus :count películas de hoy. Mañana podrás descargar más.', { count: payload.quota.limit });
      body().innerHTML = message('ph-calendar-x', text);
      setFoot(closeButton());
      return;
    }

    current.sources = [];
    current.choice = { audio: null, quality: null, subtitles: new Set() };
    renderChoice(current);
    try {
      await navigator.locks.request(core.SEARCH_LOCK, { signal: current.controller.signal }, () => readSources(current));
    } catch (err) {
      if (session !== current || current.controller.signal.aborted) return;
      if (!current.sources.length) return failure(err);
    }
  }

  function failure(err) {
    if (err?.status === 401) {
      body().innerHTML = message('ph-sign-in', t('Inicia sesión para descargar.'));
      setFoot(`${closeButton()}<a class="btn btn--primary" data-navigate href="${esc(`${window.CF_ROUTES.login}?next=${encodeURIComponent(location.pathname + location.search)}`)}">${t('Iniciar sesión')}</a>`);
      return;
    }
    body().innerHTML = message('ph-warning-circle', err?.payload?.message || t('No pudimos preparar la descarga. Inténtalo de nuevo.'));
    setFoot(closeButton());
  }

  /* Las fuentes descargables por SSE, a medida que llegan; con la primera ya se puede elegir. Se
     buscan por POST, con el token CSRF, en la URL firmada que dio el payload */
  async function readSources(current) {
    /* Con Turnstile, la primera búsqueda de un título pide un token (CF.turnstile.guard); si se acaba de
       ver en el reproductor, vale el de sus fuentes */
    const post = extra => fetch(current.payload.sources_stream_url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { Accept: 'text/event-stream', 'X-CSRF-TOKEN': CF.http?.token() || '', 'X-Requested-With': 'XMLHttpRequest', ...extra },
      signal: current.controller.signal
    });
    /* Mientras se consigue el token, el diálogo dice «Verificando que no eres un robot…», como el reproductor */
    const onVerifying = on => {
      if (session !== current || current.verifying === on) return;
      current.verifying = on;
      renderChoice(current);
    };
    const res = await (CF.turnstile ? CF.turnstile.guard(post, { onVerifying }) : post({}));
    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      throw Object.assign(new Error(payload?.message || res.status), { status: res.status, payload });
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done || session !== current) break;
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event = (frame.match(/^event: (.+)$/m) || [])[1];
        const data = (frame.match(/^data: (.*)$/m) || [])[1];
        if (event === 'sources' && data) {
          current.sources.push(...(JSON.parse(data).sources || []));
          renderChoice(current);
        } else if (event === 'done') {
          current.searchDone = true;
          current.searchError = data ? JSON.parse(data).error : null;
          renderChoice(current);
          return;
        }
      }
    }
  }

  /* Idiomas de audio que hay: los preferidos (la página, el original) primero */
  function audioOptions(current) {
    const codes = [];
    current.sources.forEach(source => (source.audio || []).forEach(code => {
      const normalized = core.normalizeLanguage(code);
      if (!codes.includes(normalized)) codes.push(normalized);
    }));
    const preferred = (current.payload.preferred_audio || []).map(core.normalizeLanguage);
    const rank = code => {
      const exact = preferred.indexOf(code);
      if (exact >= 0) return exact;
      const base = preferred.findIndex(p => core.baseOf(p) === core.baseOf(code));
      return base >= 0 ? base + 0.5 : preferred.length + 1;
    };
    return codes.sort((a, b) => rank(a) - rank(b));
  }

  /* Las fuentes con ese audio, en el orden de la API (video directo primero) */
  const withAudio = (current, audio) => current.sources.filter(source => !audio || (source.audio || []).some(code => core.normalizeLanguage(code) === audio));

  async function renderChoice(current) {
    if (session !== current || !sheet()) return;
    const audios = audioOptions(current);
    if (!current.sources.length) {
      if (current.searchDone) {
        body().innerHTML = message('ph-cloud-slash', current.searchError || t('No encontramos un servidor que permita descargar este título.'));
        setFoot(closeButton());
      } else if (current.verifying) {
        body().innerHTML = message('ph-circle-notch download-sheet__spin', t('Verificando que no eres un robot…'));
      } else {
        body().innerHTML = message('ph-circle-notch download-sheet__spin', t('Buscando servidores…'));
      }
      return;
    }
    /* Mientras no se elija a mano, el audio preferido en cuanto llega un servidor que lo tiene */
    if (!current.choice.audioPicked || !audios.includes(current.choice.audio)) current.choice.audio = audios[0] || null;
    const candidates = withAudio(current, current.choice.audio);
    /* El servidor elegido a mano mientras tenga ese audio; si no, el primero (video directo primero) */
    const source = (current.choice.server && candidates.find(candidate => candidate.url === current.choice.server)) || candidates[0];
    if (current.source?.url !== source.url) {
      current.source = source;
      current.options = null;
      current.choice.quality = null;
      loadOptions(current, source);
    }
    draw(current, audios, candidates);
  }

  /* Calidades del servidor elegido (y lo que ocupará cada una), leídas de su master */
  async function loadOptions(current, source) {
    const caps = current.payload.max_height || {};
    const cap = (source.direct_video ? caps.direct : caps.proxy) || 0;
    const seconds = current.payload.runtime_seconds || 0;
    let options = [];
    try {
      if (source.format === 'mp4') {
        const res = await fetch(source.url, { credentials: 'same-origin', headers: { Range: 'bytes=0-0' }, signal: current.controller.signal });
        const total = Number(String(res.headers.get('content-range') || '').split('/')[1]) || 0;
        res.body?.cancel().catch(() => {});
        options = [{ quality: source.height || 0, size: total || core.estimateBytes({ quality: source.height }, seconds), exact: !!total }];
      } else {
        const text = await (await fetch(source.url, { credentials: 'same-origin', signal: current.controller.signal })).text();
        options = core.isMaster(text)
          ? core.qualities(core.parseMaster(text, new URL(source.url, location.href).href), cap).map(({ quality, variant }) => ({ quality, size: core.estimateBytes(variant, seconds) }))
          : [{ quality: source.height || 0, size: core.estimateBytes({ quality: source.height }, seconds) }];
      }
    } catch (err) {
      if (current.controller.signal.aborted) return;
      options = [];
    }
    if (session !== current || current.source !== source) return;
    current.options = options;
    if (!current.choice.quality || !options.some(o => o.quality === current.choice.quality)) current.choice.quality = options[0]?.quality ?? null;
    renderChoice(current);
  }

  /* El servidor, en un selector (el .dropdown del sitio): con muchos servidores una fila de botones no cabe.
     Los que tienen ese audio, en el orden de la API, cada uno con el rayo si es de video directo (sus
     segmentos salen de su CDN) y la calidad más alta que se puede descargar: la de su master si ya se
     leyó (el elegido) y, si no, la suya con el tope de su vía. Abierto, sigue abierto cuando el diálogo
     se vuelve a pintar (llega otro servidor, se leen las calidades) */
  function serverPicker(current, candidates) {
    const { payload, source } = current;
    const caps = payload.max_height || {};
    const isDirect = candidate => !!candidate.direct_video && candidate.format !== 'mp4';
    const best = candidate => {
      if (candidate === source && current.options?.length) return Math.max(...current.options.map(o => o.quality || 0));
      const cap = (isDirect(candidate) ? caps.direct : caps.proxy) || 0;
      const height = candidate.height || 0;
      return cap && height > cap ? cap : height;
    };
    /* Dos del mismo número y la misma calidad se distinguen por su posición */
    const name = (candidate, index) => {
      const twin = candidates.some((other, i) => i !== index && other.server === candidate.server && best(other) === best(candidate));
      return `${t('Servidor :n', { n: candidate.server })}${twin ? ` #${index + 1}` : ''}`;
    };
    const directText = esc(t('Video directo desde la fuente'));
    const content = (candidate, index) => {
      const height = best(candidate);
      return `<span class="download-server__name">${esc(name(candidate, index))}</span>${isDirect(candidate) ? `<i class="ph-fill ph-lightning download-server__direct" role="img" aria-label="${directText}" title="${directText}"></i>` : ''}<span class="download-server__quality">${height ? esc(heightLabel(height)) : ''}</span>`;
    };
    const selected = Math.max(0, candidates.indexOf(source));
    const previous = $('.download-server', body());
    const open = !!previous?.classList.contains('is-open');
    current.serverScroll = open ? $('.download-server__panel', previous)?.scrollTop || 0 : 0;
    /* El foco, en el selector o en una de sus opciones, se queda donde estaba */
    const focused = previous?.contains(document.activeElement) ? document.activeElement : null;
    current.serverFocus = focused ? (open && focused.dataset.value) || 'trigger' : null;
    const options = candidates.map((candidate, index) => {
      const active = index === selected;
      return `<button class="menu-item download-server__option${active ? ' is-active' : ''}" type="button" role="option" aria-selected="${active}" data-download-choice="server" data-value="${esc(candidate.url)}" data-dropdown-close>${content(candidate, index)}<i class="ph-bold ph-check download-server__check" aria-hidden="true"></i></button>`;
    }).join('');
    return `<div class="dropdown download-server${open ? ' is-open' : ''}" data-dropdown>
        <button class="select download-server__trigger" type="button" data-dropdown-trigger aria-haspopup="listbox" aria-expanded="${open}" aria-label="${esc(`${t('Servidor')}: ${name(source, selected)}`)}">${content(source, selected)}</button>
        <div class="dropdown__panel download-server__panel" role="listbox" aria-label="${esc(t('Servidor'))}">${options}</div>
      </div>`;
  }

  function draw(current, audios, candidates) {
    const { payload, choice, source } = current;
    const chip = (group, value, label, small, active) => `<button class="chip${active ? ' is-active' : ''}" type="button" data-download-choice="${group}" data-value="${esc(value)}" aria-pressed="${active}">${esc(label)}${small ? ` <small>${esc(small)}</small>` : ''}</button>`;

    const audioRow = audios.map(code => chip('audio', code, languageName(code), null, code === choice.audio)).join('');
    const serverSelect = serverPicker(current, candidates);
    const searching = current.searchDone ? '' : `<p class="download-sheet__hint"><i class="ph-bold ph-circle-notch download-sheet__spin"></i> ${t('Buscando más servidores…')}</p>`;
    let qualityRow;
    if (!current.options) qualityRow = `<p class="download-sheet__hint"><i class="ph-bold ph-circle-notch download-sheet__spin"></i> ${t('Leyendo las calidades…')}</p>`;
    else if (!current.options.length) qualityRow = `<p class="download-sheet__hint">${t('Este servidor no deja leer sus calidades.')}</p>`;
    else qualityRow = `<div class="chips download-sheet__chips">${current.options.map(o => chip('quality', o.quality, o.quality ? heightLabel(o.quality) : t('Automática'), `${o.exact ? '' : '≈ '}${bytes(o.size)}`, o.quality === choice.quality)).join('')}</div>`;

    /* Subtítulos: los guardados en CineFlix, los de ese servidor y, de los idiomas del reproductor que
       falten, los de OpenSubtitles (se piden al empezar la descarga), sea cual sea el audio */
    const tracks = [
      ...(payload.subtitles || []).map(s => ({ id: `cf-${s.id}`, language: s.language, label: s.language_name || languageName(s.language), detail: s.label !== s.language_name ? s.label : '', url: s.url })),
      ...(source.tracks || []).map((s, i) => ({ id: `src-${source.server}-${i}`, language: core.normalizeLanguage(s.lang), label: languageName(s.lang), detail: s.label, url: s.url }))
    ];
    const present = new Set(tracks.map(track => core.baseOf(track.language)));
    (payload.subtitle_languages || []).filter(language => !present.has(core.baseOf(language.code))).forEach(language => {
      present.add(core.baseOf(language.code));
      tracks.push({ id: `os-${language.code}`, language: language.code, label: language.name || languageName(language.code), detail: t('de OpenSubtitles'), pending: true });
    });
    if (!current.subtitlesTouched) {
      /* Hasta que se toque una casilla: el idioma del perfil si el audio va en otro, como el reproductor */
      choice.subtitles.clear();
      const base = core.baseOf(payload.preferred_language || '');
      const preferred = base && core.baseOf(choice.audio || '') !== base && tracks.find(track => core.baseOf(track.language) === base);
      if (preferred) choice.subtitles.add(preferred.id);
    } else {
      /* Una marcada que ya no está (otro servidor): la del mismo idioma que haya ahora */
      for (const id of [...choice.subtitles]) {
        if (tracks.some(track => track.id === id)) continue;
        choice.subtitles.delete(id);
        const gone = (current.tracks || []).find(track => track.id === id);
        const same = gone && tracks.find(track => core.baseOf(track.language) === core.baseOf(gone.language));
        if (same) choice.subtitles.add(same.id);
      }
    }
    current.tracks = tracks;
    const subtitleRows = tracks.length
      ? tracks.map(track => `<label class="download-sheet__check"><input type="checkbox" data-download-choice="subtitle" value="${esc(track.id)}"${choice.subtitles.has(track.id) ? ' checked' : ''}><span>${esc(track.label)}${track.detail ? ` <small>${esc(track.detail)}</small>` : ''}</span></label>`).join('')
      : `<p class="download-sheet__hint">${t('Sin subtítulos para guardar.')}</p>`;

    /* Un lote ocupa lo de un episodio por cada uno (todos duran parecido). El espacio libre no se muestra
       ni se comprueba: una web no puede leerlo, y lo que declara el navegador (navigator.storage.estimate)
       no lo es (Chrome dice siempre lo usado + 10 GiB; otros, una parte del disco). Si de verdad no cabe,
       el navegador corta la escritura y la descarga queda en pausa por espacio */
    /* «Descargar en el dispositivo»: al terminar, también como archivo MP4 (core/exports.js); y, si se
       quiere, después se borra de este navegador */
    const deviceRows = CF.exports?.supported()
      ? `<section class="download-sheet__group download-sheet__checks">
          <label class="download-sheet__check"><input type="checkbox" data-download-choice="device"${choice.device ? ' checked' : ''}><span>${t('Descargar en el dispositivo')} <small>${t('Al terminar, también como archivo MP4')}</small></span></label>
          <label class="download-sheet__check download-sheet__check--sub" data-download-device-remove${choice.device ? '' : ' hidden'}><input type="checkbox" data-download-choice="device-remove"${choice.deviceRemove ? ' checked' : ''}><span>${t('Borrar de las descargas del navegador')} <small>${t('Al guardarlo en el dispositivo')}</small></span></label>
        </section>`
      : '';

    const count = current.batch?.items.length || 1;
    const option = current.options?.find(o => o.quality === choice.quality);
    const total = option ? option.size * count : 0;
    const spaceLine = option
      ? `<p class="download-sheet__space"><i class="ph-bold ph-hard-drives"></i>${esc(t('Ocupará :size', { size: `${option.exact && count === 1 ? '' : '≈ '}${bytes(total)}` }))}</p>`
      : '';
    const episodes = payload.type === 'serie';
    let quota = episodes
      ? t('Te quedan :left de :limit episodios hoy.', { left: payload.quota.remaining, limit: payload.quota.limit })
      : t('Te quedan :left de :limit películas hoy.', { left: payload.quota.remaining, limit: payload.quota.limit });
    if (count > payload.quota.remaining) quota = t('Hoy caben :left; los demás seguirán mañana.', { left: payload.quota.remaining });
    const heading = current.batch
      ? `<p class="download-sheet__meta">${esc(`${current.batch.label} · ${t(':count episodio|:count episodios', { count })}`)}</p>`
      : (payload.episode_code ? `<p class="download-sheet__meta">${esc([payload.episode_code, payload.episode_title].filter(Boolean).join(' · '))}</p>` : '');

    body().innerHTML = `
      <p class="download-sheet__title">${esc(payload.title)}</p>
      ${heading}
      <section class="download-sheet__group"><h4>${t('Audio')}</h4><div class="chips download-sheet__chips">${audioRow}</div></section>
      <section class="download-sheet__group"><h4>${t('Servidor')}</h4>${serverSelect}${searching}</section>
      <section class="download-sheet__group"><h4>${t('Calidad')}</h4>${qualityRow}</section>
      <section class="download-sheet__group"><h4>${t('Subtítulos')}</h4><div class="download-sheet__checks">${subtitleRows}</div></section>
      ${deviceRows}
      ${spaceLine}
      ${payload.download && count === 1 ? '' : `<p class="download-sheet__meta">${esc(quota)}</p>`}`;
    if (current.serverScroll) $('.download-server__panel', body()).scrollTop = current.serverScroll;
    if (current.serverFocus) {
      const target = current.serverFocus === 'trigger' ? null : $$('.download-server__option', body()).find(option => option.dataset.value === current.serverFocus);
      (target || $('.download-server__trigger', body()))?.focus({ preventScroll: true });
    }
    const label = count > 1 ? t('Descargar :count', { count }) : t('Descargar');
    setFoot(`${closeButton(t('Cancelar'))}<button class="btn btn--primary" type="button" data-download-action="start"${option ? '' : ' disabled'}><i class="ph-bold ph-download-simple"></i><span>${esc(label)}</span></button>`);
    current.candidates = candidates;
  }

  /* Confirmar: se registra en el servidor (cupo) y pasa al gestor */
  async function start(current, button) {
    const { payload, choice, source } = current;
    const option = current.options?.find(o => o.quality === choice.quality);
    if (!option) return;
    button.disabled = true;
    button.classList.add('is-loading');
    let registered;
    try {
      registered = await CF.http.request('POST', current.endpoint, { server: source.server, height: choice.quality || null, format: source.format, direct_video: !!source.direct_video && source.format !== 'mp4' });
    } catch (err) {
      if (session !== current) return;
      button.disabled = false;
      button.classList.remove('is-loading');
      $('.download-sheet__error', body())?.remove();
      body().insertAdjacentHTML('beforeend', `<p class="download-sheet__error">${esc(err?.payload?.message || t('No pudimos registrar la descarga. Inténtalo de nuevo.'))}</p>`);
      return;
    }
    const pick = s => ({ server: s.server, url: s.url, format: s.format, direct: !!s.direct_video && s.format !== 'mp4', height: s.height || 0, audio: s.audio || [] });
    const chosen = (current.tracks || []).filter(track => choice.subtitles.has(track.id));
    let subtitles = chosen.filter(track => !track.pending).map(track => ({ language: track.language, label: track.label, url: track.url }));
    /* Los de OpenSubtitles se piden ya (como en el reproductor); los que aún no están, la descarga los
       recoge al terminar (pendingSubtitles) */
    let pendingSubtitles = chosen.filter(track => track.pending).map(track => track.language);
    if (pendingSubtitles.length && payload.subtitles_url) {
      try {
        const asked = await CF.http.request('POST', payload.subtitles_url, { languages: pendingSubtitles });
        const split = core.splitSubtitles(pendingSubtitles, asked?.subtitles || []);
        subtitles = [...subtitles, ...split.ready];
        pendingSubtitles = split.pending;
      } catch (err) { /* la descarga vuelve a mirarlos al terminar */ }
    }
    /* Elegido a mano, los demás episodios del lote y el siguiente de la descarga inteligente lo prefieren */
    const server = choice.server === source.url ? source.server : null;
    const episodes = payload.type === 'serie';
    /* Lo que comparten todas las descargas del diálogo (en un lote, cada episodio) */
    const common = {
      kind: episodes ? 'episode' : 'movie',
      type: payload.type,
      title: payload.title,
      images: payload.images,
      titleUrl: payload.title_url,
      /* El perfil y la cuenta que la descargan: un perfil infantil solo ve las suyas (y las aptas), otra cuenta ninguna */
      profileId: CF.library?.state?.profileId ?? null,
      accountKey: CF.library?.state?.account ?? null,
      kidsAllowed: !!payload.kids_allowed,
      expireDays: payload.expire_days || 30,
      caps: { direct: payload.max_height?.direct || 0, proxy: payload.max_height?.proxy || 0 },
      /* «Descargar en el dispositivo»: core/exports.js lo hace al terminar cada una */
      deviceSave: choice.device && CF.exports?.supported() ? { format: 'mp4', removeAfter: !!choice.deviceRemove, status: 'pending' } : null
    };
    await CF.downloads.start({
      ...common,
      id: current.id,
      key: current.key,
      tmdbId: payload.tmdb_id,
      season: payload.season,
      episode: payload.episode,
      subtitle: payload.subtitle,
      episodeTitle: payload.episode_title,
      episodeCode: payload.episode_code,
      runtimeSeconds: payload.runtime_seconds,
      /* Donde iba el perfil al descargarla: sin conexión se empieza ahí */
      resumeAt: payload.resume_at || 0,
      watchUrl: payload.watch_url,
      payloadUrl: current.endpoint,
      /* El episodio que sigue: lo pide la descarga inteligente al ver este */
      nextEpisode: payload.next_episode || null,
      streamUrl: payload.sources_stream_url,
      subtitlesUrl: payload.subtitles_url || null,
      server: { id: registered.download.id, updateUrl: registered.download.update_url, renewUrl: registered.download.renew_url },
      choice: { audio: choice.audio, quality: choice.quality, server, subtitles, pendingSubtitles },
      source: pick(source),
      candidates: (current.candidates || []).filter(s => s.url !== source.url).slice(0, MAX_CANDIDATES).map(pick),
      progress: { estimate: option.size }
    });

    /* El resto del lote: a la cola sin fuente, con el mismo audio, calidad, servidor (si se eligió a mano) e
       idiomas de subtítulos */
    const rest = (current.batch?.items || []).slice(1);
    if (rest.length) {
      const subtitleLanguages = [...new Set([...subtitles.map(subtitle => subtitle.language), ...pendingSubtitles])];
      await CF.downloads.enqueue(rest.map(item => {
        const { tmdbId, season, episode } = core.parseKey(item.key);
        return {
          ...common,
          id: core.idFor(item.key),
          key: item.key,
          tmdbId,
          season,
          episode,
          subtitle: '',
          episodeTitle: item.episodeTitle,
          episodeCode: item.episodeCode,
          images: { ...payload.images, still: null },
          payloadUrl: item.endpoint,
          choice: { audio: choice.audio, quality: choice.quality, server, subtitleLanguages },
          progress: { estimate: option.size }
        };
      }));
    }
    CF.ui.sheet.close();
    CF.ui.toast(rest.length
      ? t('Descargando :count episodios de «:title». Puedes seguir navegando.', { count: rest.length + 1, title: payload.title })
      : t('Descargando «:title». Puedes seguir navegando.', { title: episodes && payload.episode_code ? `${payload.title} · ${payload.episode_code}` : payload.title }), 'ph-download-simple',
    window.CF_ROUTES?.downloads ? { label: t('Mostrar descargas'), href: window.CF_ROUTES.downloads } : null);
  }

  /* ---------------------------------------------------------- Eventos */
  document.addEventListener('click', event => {
    /* Un invitado (titles/partials/download-signup): «Iniciar sesión» y «Crear cuenta» vuelven a lo que tocó,
       la ficha o un episodio (?descargar=T:E) */
    const signup = event.target.closest('[data-download-signup]');
    if (signup) {
      for (const link of $$('#downloadSignup a[href]')) {
        const url = new URL(link.getAttribute('href'), location.href);
        url.searchParams.set('next', signup.dataset.downloadSignup);
        link.setAttribute('href', url.pathname + url.search);
      }
      return;
    }
    const batch = event.target.closest('[data-download-batch]');
    if (batch) {
      event.preventDefault();
      openBatch(batch);
      return;
    }
    const trigger = event.target.closest('[data-download]');
    if (trigger) {
      event.preventDefault();
      open(trigger);
      return;
    }
    const action = event.target.closest('[data-download-action]');
    if (action && session) {
      const kind = action.dataset.downloadAction;
      if (kind === 'start') start(session, action);
      else if (kind === 'pause') CF.downloads.pause(session.id);
      else if (kind === 'resume') CF.downloads.resume(session.id);
      else if (kind === 'remove') CF.downloads.remove(session.id);
      return;
    }
    /* El selector de servidor lo abre el .dropdown del sitio (core/ui.js); abierto, su lista se ve entera */
    if (event.target.closest('.download-server__trigger')) {
      setTimeout(() => $('.download-server.is-open .download-server__panel', body())?.scrollIntoView({ block: 'nearest' }));
      return;
    }
    const choice = event.target.closest('[data-download-choice]');
    if (choice && session?.choice) {
      const group = choice.dataset.downloadChoice;
      if (group === 'audio') { session.choice.audio = choice.dataset.value; session.choice.audioPicked = true; }
      else if (group === 'server') {
        session.choice.server = choice.dataset.value;
        choice.closest('[data-dropdown]')?.classList.remove('is-open');
      }
      else if (group === 'quality') session.choice.quality = Number(choice.dataset.value);
      /* Las casillas las lee su «change» */
      else if (['subtitle', 'device', 'device-remove'].includes(group)) return;
      renderChoice(session);
      if (group === 'server') $('.download-server__trigger', body())?.focus({ preventScroll: true });
    }
  });

  /* Escape con la lista de servidores abierta la cierra a ella, no al diálogo */
  window.addEventListener('keydown', event => {
    const picker = event.key === 'Escape' && $('.download-server.is-open');
    if (!picker) return;
    event.stopImmediatePropagation();
    picker.classList.remove('is-open');
    const trigger = $('.download-server__trigger', picker);
    trigger?.setAttribute('aria-expanded', 'false');
    trigger?.focus({ preventScroll: true });
  }, true);

  document.addEventListener('change', event => {
    /* «Descargar en el dispositivo» muestra (o esconde y desmarca) «Borrar de las descargas del navegador» */
    const device = event.target.closest('input[data-download-choice="device"], input[data-download-choice="device-remove"]');
    if (device && session?.choice) {
      if (device.dataset.downloadChoice === 'device-remove') {
        session.choice.deviceRemove = device.checked;
        return;
      }
      session.choice.device = device.checked;
      const remove = $('[data-download-device-remove]', body());
      if (remove) remove.hidden = !device.checked;
      if (!device.checked) {
        session.choice.deviceRemove = false;
        const removeBox = $('input', remove || document.createElement('div'));
        if (removeBox) removeBox.checked = false;
      }
      return;
    }
    const box = event.target.closest('input[data-download-choice="subtitle"]');
    if (!box || !session?.choice) return;
    session.subtitlesTouched = true;
    if (box.checked) session.choice.subtitles.add(box.value);
    else session.choice.subtitles.delete(box.value);
  });

  /* Cada página: el estado de sus botones y, al volver del registro, el diálogo abierto: el del botón
     de la ficha (?descargar=1) o el de un episodio de la temporada a la vista (?descargar=T:E) */
  function boot() {
    end();
    paintAll();
    const params = new URLSearchParams(location.search);
    const wanted = params.get('descargar') || '';
    const episode = /^\d+:\d+$/.test(wanted) ? $(`.episode__download[data-download][data-download-key$=":${wanted}"]`) : null;
    const button = episode || $('[data-download]');
    if ((wanted === '1' || episode) && button) {
      params.delete('descargar');
      const query = params.toString();
      history.replaceState(history.state, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
      open(button);
    }
  }
  document.addEventListener('livewire:navigated', boot);
  if (!window.Livewire) document.addEventListener('DOMContentLoaded', boot);

  /* Los formatos y textos de una descarga, también para «Mis descargas» (pages/downloads.js) */
  const format = { bytes, languageName, heightLabel, percentOf, labelFor, pausedText: record => (PAUSED[record?.pausedBy] || PAUSED.user)() };

  CF.downloadDialog = { open, paintAll, format };
})();
