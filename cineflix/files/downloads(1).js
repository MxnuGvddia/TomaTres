/* ==========================================================================
   CineFlix · Mis descargas
   Lo que este navegador guardó para ver sin conexión (CF.downloads: IndexedDB
   y OPFS): primero lo que se está bajando, con su progreso, y después lo
   terminado, de lo más nuevo a lo más viejo. Los episodios van juntos en la
   tarjeta de su serie. Solo lo que ve este perfil (CF.downloads.visible: de esta
   cuenta y, en un perfil infantil, lo suyo y lo apto). La página es una copia
   que guarda el service worker (CF.pwa.warm): sin red también se abre, con un aviso.
   ========================================================================== */
CF.page('downloads', {
  init(ctx) {
    const t = (text, params) => window.CF.t(text, params);
    const { $, esc } = CF.util;
    const root = $('#downloads');
    if (!root) return;
    const listEl = $('#downloadsList');
    const format = CF.downloadDialog?.format;
    const core = CF.downloadCore;
    const records = new Map();
    const CONFIRM_MS = 3500;
    let armed = null;

    if (!CF.downloads?.supported() || !format) {
      $('#downloadsUnsupported').hidden = false;
      return;
    }

    const servedOffline = document.body.dataset.offlineShell !== undefined;
    /* «Guardar como archivo» (CF.exports, core/exports.js): el dispositivo convierte la descarga, también
       mientras se navega por CineFlix */
    const exporter = CF.exports;
    const canExport = !!exporter?.supported();
    const finished = record => record.status === 'completed';
    /* Lo que no se puede ver (caducada o ya no disponible) se marca igual que un error */
    function stateOf(record) {
      if (record.status !== 'completed') return record.status;
      if (record.blocked) return 'blocked';
      return CF.downloads.expired(record) ? 'expired' : 'completed';
    }
    const activity = record => record.completedAt || record.createdAt || 0;
    const episodeOrder = (a, b) => (core.parseKey(a.key).season - core.parseKey(b.key).season) || (core.parseKey(a.key).episode - core.parseKey(b.key).episode);

    /* Películas sueltas y series con sus episodios: primero lo que tiene algo en curso, después lo más reciente */
    function entries() {
      const series = new Map();
      const out = [];
      for (const record of records.values()) {
        if (!CF.downloads.visible(record)) continue;
        const { mediaType, tmdbId } = core.parseKey(record.key);
        if (mediaType !== 'tv') {
          out.push({ type: 'movie', items: [record] });
          continue;
        }
        if (!series.has(tmdbId)) {
          const group = { type: 'series', id: `tv-${tmdbId}`, items: [] };
          series.set(tmdbId, group);
          out.push(group);
        }
        series.get(tmdbId).items.push(record);
      }
      const busy = entry => entry.items.some(record => !finished(record));
      const latest = entry => Math.max(...entry.items.map(activity));
      return out.sort((a, b) => Number(busy(b)) - Number(busy(a)) || latest(b) - latest(a));
    }

    const dateFormat = (() => { try { return new Intl.DateTimeFormat(CF.lang, { day: 'numeric', month: 'short', year: 'numeric' }); } catch (e) { return null; } })();
    const sizeOf = record => record.output?.bytes || record.progress?.bytes || 0;

    /* ------------------------------------------------------------ Tarjetas */
    function statusText(record) {
      const percent = format.percentOf(record);
      /* Terminada, pero bloqueada: el título ya no está, o caducó (con conexión se renueva sola al cargar) */
      if (record.status === 'completed' && record.blocked) return t('Ya no está disponible.');
      if (CF.downloads.expired(record)) return dateFormat ? t('Caducó el :date · se renueva al conectarte', { date: dateFormat.format(record.expiresAt) }) : t('Caducó · se renueva al conectarte');
      /* Guardándose como archivo (aquí o en segundo plano) */
      const job = record.status === 'completed' ? exporter?.job(record.id) : null;
      if (job?.status === 'running') return t('Guardando como archivo · :percent %', { percent: Math.min(100, Math.floor(job.progress * 100)) });
      if (job?.status === 'queued') return t('En cola para guardar como archivo');
      /* Ya vista: la descarga inteligente la borra cuando el siguiente esté listo */
      if (record.status === 'completed' && record.deleteWhenReady && CF.downloads.smart()) return t('Vista · se borrará al terminar de bajar :code', { code: record.nextEpisode?.code || t('el siguiente') });
      switch (record.status) {
        case 'completed': return record.completedAt && dateFormat ? t('Descargada el :date', { date: dateFormat.format(record.completedAt) }) : t('Descargada');
        case 'paused': return `${format.pausedText(record)} · ${percent} %`;
        case 'failed': return t('La descarga no se pudo completar.');
        default: return format.labelFor(record, false);
      }
    }

    function metaText(record) {
      const quality = record.output?.quality || record.choice?.quality;
      const audio = record.output?.audio?.language || record.choice?.audio;
      const size = sizeOf(record);
      return [record.subtitle, quality ? format.heightLabel(quality) : null, audio ? format.languageName(audio) : null, size ? format.bytes(size) : null].filter(Boolean).join(' · ');
    }

    const button = (action, icon, label, css = 'btn--ghost') => `<button class="btn ${css} btn--sm" type="button" data-downloads-action="${action}"><i class="ph-bold ${icon}"></i><span>${esc(label)}</span></button>`;
    const playerUrl = record => `${window.CF_ROUTES?.downloadPlayer || ''}?id=${encodeURIComponent(record.id)}`;

    function actionsFor(record) {
      const remove = button('remove', 'ph-trash', t('Eliminar'));
      if (record.status === 'completed' && record.blocked) return remove;
      if (CF.downloads.expired(record)) return `<button class="btn btn--primary btn--sm" type="button" disabled><i class="ph-fill ph-play"></i><span>${esc(t('Ver'))}</span></button>${remove}`;
      switch (record.status) {
        case 'completed': return `<a class="btn btn--primary btn--sm" data-navigate href="${esc(playerUrl(record))}"><i class="ph-fill ph-play"></i><span>${esc(t('Ver'))}</span></a>${canExport ? button('export', 'ph-file-arrow-down', t('Guardar'), 'btn--glass') : ''}${remove}`;
        case 'paused': return `${button('resume', 'ph-play', t('Reanudar'), 'btn--glass')}${remove}`;
        case 'failed': return `${button('resume', 'ph-arrow-clockwise', t('Volver a intentar'), 'btn--glass')}${remove}`;
        default: return `${button('pause', 'ph-pause', t('Pausar'), 'btn--glass')}${remove}`;
      }
    }

    const poster = record => `<img src="${esc(core.offlineUrl(record.id, 'poster.jpg'))}" alt="" loading="lazy" decoding="async" data-fallback="${esc(record.images?.poster || '')}">`;
    const titleLink = record => (record.titleUrl ? `<a data-navigate href="${esc(record.titleUrl)}">${esc(record.title || '')}</a>` : esc(record.title || ''));
    const bar = record => `<span class="progress download-card__progress"${finished(record) ? ' hidden' : ''}><span style="width:${format.percentOf(record)}%"></span></span>`;

    function movieCard(record) {
      return `<article class="download-card is-${esc(stateOf(record))}" data-download-id="${esc(record.id)}" data-status="${esc(stateOf(record))}">
        <div class="download-card__media">${poster(record)}${bar(record)}</div>
        <div class="download-card__body">
          <h2 class="download-card__title clamp-2">${titleLink(record)}</h2>
          <p class="download-card__meta">${esc(metaText(record))}</p>
          <p class="download-card__status">${esc(statusText(record))}</p>
          <div class="download-card__actions">${actionsFor(record)}</div>
        </div>
      </article>`;
    }

    /* Una serie: su póster, cuántos episodios y lo que ocupan, y cada episodio con su estado */
    function seriesCard(group) {
      const items = [...group.items].sort(episodeOrder);
      const size = items.reduce((total, record) => total + sizeOf(record), 0);
      const meta = [t(':count episodio|:count episodios', { count: items.length }), size ? format.bytes(size) : null].filter(Boolean).join(' · ');
      return `<article class="download-card download-card--series" data-series="${esc(group.id)}">
        <div class="download-card__media">${poster(items[0])}</div>
        <div class="download-card__body">
          <h2 class="download-card__title clamp-2">${titleLink(items[0])}</h2>
          <p class="download-card__meta">${esc(meta)}</p>
          <ol class="download-episodes">${items.map(episodeRow).join('')}</ol>
        </div>
      </article>`;
    }

    function episodeRow(record) {
      return `<li class="download-episode is-${esc(stateOf(record))}" data-download-id="${esc(record.id)}" data-status="${esc(stateOf(record))}">
        <div class="download-episode__info">
          <p class="download-episode__title"><b>${esc(record.episodeCode || '')}</b> ${esc(record.episodeTitle || '')}</p>
          <p class="download-card__status">${esc(statusText(record))}</p>
          ${finished(record) ? '' : `<span class="download-episode__bar">${bar(record)}</span>`}
        </div>
        <div class="download-card__actions">${actionsFor(record)}</div>
      </li>`;
    }

    /* Una descarga que solo avanzó (mismo estado) se retoca sin volver a pintarla: el póster no parpadea */
    function patch(record) {
      const el = listEl.querySelector(`[data-download-id="${CSS.escape(record.id)}"]`);
      if (!el || el.dataset.status !== stateOf(record)) return false;
      const progress = $('.download-card__progress span', el);
      if (progress) progress.style.width = `${format.percentOf(record)}%`;
      const meta = $(':scope > .download-card__body > .download-card__meta', el);
      if (meta) meta.textContent = metaText(record);
      const status = $('.download-card__status', el);
      if (status) status.textContent = statusText(record);
      return true;
    }

    function render() {
      const list = entries();
      listEl.innerHTML = list.map(entry => (entry.type === 'series' ? seriesCard(entry) : movieCard(entry.items[0]))).join('');
      const count = list.reduce((total, entry) => total + entry.items.length, 0);
      $('#downloadsEmpty').hidden = count > 0;
      $('#downloadsCount').innerHTML = count ? t('<b>:count</b> descarga|<b>:count</b> descargas', { count }) : '';
      storage(list.flatMap(entry => entry.items));
    }

    /* Lo que ocupan (el espacio libre no: una web no puede leerlo, ver download-dialog.js); y si el
       navegador podría borrarlas por falta de espacio */
    async function storage(items) {
      const used = items.reduce((total, record) => total + sizeOf(record), 0);
      const el = $('#downloadsStorage');
      if (!el || ctx.signal.aborted) return;
      el.hidden = !items.length;
      el.innerHTML = `<i class="ph ph-hard-drives"></i>${esc(t('Ocupan :used', { used: format.bytes(used) }))}`;
      let persisted = true;
      try { persisted = navigator.storage?.persisted ? await navigator.storage.persisted() : true; } catch (e) { /* sin respuesta */ }
      if (!ctx.signal.aborted) $('#downloadsPersist').hidden = persisted || !items.length;
    }

    /* ------------------------------------------------------------ Acciones */
    ctx.on(listEl, 'click', event => {
      const action = event.target.closest('[data-downloads-action]');
      if (!action) return;
      const id = action.closest('[data-download-id]')?.dataset.downloadId;
      if (!id) return;
      const kind = action.dataset.downloadsAction;
      if (kind === 'pause') CF.downloads.pause(id);
      else if (kind === 'resume') CF.downloads.resume(id);
      else if (kind === 'export') openExport(id);
      else if (kind === 'remove') {
        /* No tiene vuelta atrás: un segundo toque */
        if (armed?.id !== id || Date.now() > armed.until) {
          armed = { id, until: Date.now() + CONFIRM_MS };
          action.classList.add('is-armed');
          $('span', action).textContent = t('Toca otra vez para eliminar');
          ctx.timeout(() => { if (action.isConnected && armed?.id === id) { action.classList.remove('is-armed'); $('span', action).textContent = t('Eliminar'); } }, CONFIRM_MS);
          return;
        }
        armed = null;
        CF.downloads.remove(id);
      }
    });

    /* Sin póster guardado: el de TMDB; sin él (o sin red), el fondo de la tarjeta */
    ctx.on(listEl, 'error', event => {
      const img = event.target;
      if (img?.tagName !== 'IMG') return;
      if (img.dataset.fallback && img.src !== img.dataset.fallback) img.src = img.dataset.fallback;
      else img.hidden = true;
    }, true);

    ctx.on(window, 'cf:downloads', event => {
      const { id, record } = event.detail || {};
      if (!id) return;
      if (record) records.set(id, record);
      else records.delete(id);
      if (!record || !patch(record)) render();
    });

    /* ------------------------------------------------- Guardar como archivo */
    /* El panel #exportSheet: elegir MP4 o MKV y lo que va haciendo CF.exports (el worker escribe en OPFS,
       exports/). Cerrar el panel o irse a otra página no lo corta: sigue en segundo plano y, al terminar, se
       guarda solo. Con el panel abierto, «Guardar» (una descarga del navegador desde ese archivo) y
       «Compartir» (en iPhone, a Fotos) */
    const exportSheet = $('#exportSheet');
    let sheet = null;

    const exportBody = () => $('[data-export-body]', exportSheet);
    const exportFoot = html => { $('[data-export-foot]', exportSheet).innerHTML = html; };
    const sheetMessage = (icon, text) => `<div class="download-sheet__message"><i class="ph-fill ${icon}" aria-hidden="true"></i><p>${esc(text)}</p></div>`;
    const closeButton = label => `<button class="btn btn--ghost" type="button" data-sheet-close>${esc(label)}</button>`;
    const cancelButton = () => `<button class="btn btn--ghost" type="button" data-export-cancel>${esc(t('Cancelar'))}</button>`;
    const episodeLine = item => (item.episodeCode ? `<p class="download-sheet__meta">${esc([item.episodeCode, item.episodeTitle].filter(Boolean).join(' · '))}</p>` : '');
    const sheetOpen = () => exportSheet.classList.contains('is-open');

    function openExport(id) {
      const record = records.get(id);
      if (!exportSheet || !record || !canExport) return;
      sheet = { id, format: 'mp4' };
      renderSheet();
      CF.ui.sheet.open('exportSheet');
      exporter.view(id);
    }

    /* Lo que toca según su trabajo en CF.exports: elegir, en cola, el progreso, listo o el error */
    function renderSheet() {
      const job = exporter.job(sheet.id);
      const record = records.get(sheet.id);
      if (!job) return record ? renderChoice(record) : CF.ui.sheet.close();
      if (job.status === 'running') return renderProgress(job);
      if (job.status === 'done') return renderDone(job);
      if (job.status === 'failed') return renderFailed(job);
      exportBody().innerHTML = sheetMessage('ph-hourglass-medium', t('En cola: empezará al terminar el archivo que se está guardando.'));
      exportFoot(cancelButton());
    }

    function renderChoice(record) {
      const chosen = sheet.format;
      const chip = (value, label, small) => `<button class="chip${chosen === value ? ' is-active' : ''}" type="button" data-export-format="${value}" aria-pressed="${chosen === value}">${esc(label)} <small>${esc(small)}</small></button>`;
      const notes = [
        exporter.config()?.watermark ? t('Lleva «cineflix.click» en una esquina de la imagen. Tarda unos minutos, y puedes seguir navegando por CineFlix mientras tanto.') : null,
        sizeOf(record) ? t('Necesita unos :size libres mientras se prepara.', { size: format.bytes(sizeOf(record)) }) : null
      ].filter(Boolean);
      exportBody().innerHTML = `<p class="download-sheet__title">${esc(record.title || '')}</p>${episodeLine(record)}
        <section class="download-sheet__group"><h4>${esc(t('Formato'))}</h4><div class="chips download-sheet__chips">${chip('mp4', 'MP4', t('Para la galería y casi cualquier reproductor'))}${chip('mkv', 'MKV', t('Para VLC y los reproductores de computadora'))}</div></section>
        ${notes.map(note => `<p class="download-sheet__hint">${esc(note)}</p>`).join('')}`;
      exportFoot(`${closeButton(t('Cancelar'))}<button class="btn btn--primary" type="button" data-export-start><i class="ph-bold ph-file-arrow-down"></i><span>${esc(t('Guardar como archivo'))}</span></button>`);
    }

    /* El progreso se retoca sin volver a pintar el panel (el icono que gira no salta) */
    function renderProgress(job) {
      const percent = Math.min(100, Math.floor((job.progress || 0) * 100));
      const left = job.eta == null ? null : t('quedan :time', { time: job.eta < 60 ? t('menos de un minuto') : t(':count min', { count: Math.ceil(job.eta / 60) }) });
      const meta = [`${percent} %`, left].filter(Boolean).join(' · ');
      const bar = $('[data-export-bar]', exportSheet);
      if (bar) {
        bar.style.width = `${percent}%`;
        $('[data-export-meta]', exportSheet).textContent = meta;
        return;
      }
      exportBody().innerHTML = `${sheetMessage('ph-circle-notch download-sheet__spin', t('Decodificando vídeo…'))}
        <div class="download-progress"><span data-export-bar style="width:${percent}%"></span></div>
        <p class="download-sheet__meta" data-export-meta>${esc(meta)}</p>
        <p class="download-sheet__hint">${esc(t('Puedes cerrar este panel y seguir navegando: se guardará solo al terminar.'))}</p>`;
      exportFoot(cancelButton());
    }

    function renderDone(job) {
      const canShare = !!navigator.canShare?.({ files: [job.file] });
      const apple = CF.pwa?.isIosSafari || (/iphone|ipad|ipod/i.test(navigator.userAgent));
      exportBody().innerHTML = `${sheetMessage('ph-check-circle', t('Listo: :name', { name: job.fileName }))}
        <p class="download-sheet__meta">${esc(format.bytes(job.size))}</p>
        ${apple && canShare ? `<p class="download-sheet__hint">${esc(t('En iPhone y iPad, toca «Compartir» y luego «Guardar video» para llevarlo a Fotos.'))}</p>` : ''}`;
      const share = canShare ? `<button class="btn btn--glass" type="button" data-export-share><i class="ph-bold ph-share-network"></i><span>${esc(t('Compartir'))}</span></button>` : '';
      exportFoot(`${share}<a class="btn btn--primary" href="${esc(job.url)}" download="${esc(job.fileName)}"><i class="ph-bold ph-download-simple"></i><span>${esc(t('Guardar'))}</span></a>`);
    }

    function renderFailed(job) {
      exportBody().innerHTML = sheetMessage('ph-warning-circle', exporter.errorText(job.code));
      const retry = job.retry && records.has(job.id) ? `<button class="btn btn--glass" type="button" data-export-retry><i class="ph-bold ph-arrow-clockwise"></i><span>${esc(t('Volver a intentar'))}</span></button>` : '';
      exportFoot(`${closeButton(t('Cerrar'))}${retry}`);
    }

    if (exportSheet && canExport) {
      ctx.on(exportSheet, 'click', event => {
        const formatChip = event.target.closest('[data-export-format]');
        const job = sheet && exporter.job(sheet.id);
        if (formatChip && sheet && !job) {
          sheet.format = formatChip.dataset.exportFormat;
          renderSheet();
        } else if (event.target.closest('[data-export-start]') || event.target.closest('[data-export-retry]')) {
          if (sheet) exporter.start(sheet.id, { format: job?.format || sheet.format });
        } else if (event.target.closest('[data-export-cancel]')) {
          if (sheet) exporter.cancel(sheet.id);
        } else if (event.target.closest('[data-export-share]') && job?.file) {
          navigator.share({ files: [job.file], title: job.file.name }).catch(err => {
            if (err?.name !== 'AbortError') CF.ui.toast(t('No se pudo compartir el archivo.'), 'ph-warning-circle');
          });
        }
      });
      /* Lo que hace CF.exports: el panel, si lo muestra, y el estado de su tarjeta */
      ctx.on(window, 'cf:exports', event => {
        const { id } = event.detail || {};
        const record = records.get(id);
        if (record && !patch(record)) render();
        if (sheet?.id === id && sheetOpen()) renderSheet();
      });
      /* Cerrado el panel con uno en marcha, sigue en segundo plano */
      const observer = new MutationObserver(() => {
        if (sheetOpen() || !sheet) return;
        const job = exporter.job(sheet.id);
        if (['queued', 'running'].includes(job?.status)) CF.ui.toast(t('Se sigue guardando en segundo plano. Al terminar, se guardará solo.'), 'ph-file-arrow-down');
        sheet = null;
        exporter.view(null);
      });
      observer.observe(exportSheet, { attributes: true, attributeFilter: ['class'] });
      ctx.cleanup(() => { observer.disconnect(); exporter.view(null); });
    }

    /* ------------------------------------------------ Descargas inteligentes */
    const smart = $('#downloadsSmart');
    const smartToggle = $('#downloadsSmartToggle');
    if (smart && smartToggle) {
      smart.hidden = false;
      smartToggle.checked = CF.downloads.smart();
      ctx.on(smartToggle, 'change', async () => {
        await CF.downloads.setSmart(smartToggle.checked);
        if (!ctx.signal.aborted) render();
      });
    }

    /* --------------------------------------------------------- iPhone y iPad */
    /* Safari de iOS borra los datos de los sitios que no se abren en unos días, salvo los de la pantalla de inicio (también con la prueba cf.downloads.compat) */
    const ios = $('#downloadsIos');
    if (ios) ios.hidden = !((CF.pwa?.isIosSafari && !CF.pwa.standalone()) || core.compat().directRead);
    ctx.on(ios, 'click', event => { if (event.target.closest('[data-pwa-offer]')) CF.pwa?.offer(); });

    /* --------------------------------------------------------- Sin conexión */
    const notice = $('#downloadsOffline');
    const connection = () => { notice.hidden = navigator.onLine && !servedOffline; };
    ctx.on(window, 'online', connection);
    ctx.on(window, 'offline', connection);
    connection();

    CF.downloads.list().then(all => {
      if (ctx.signal.aborted) return;
      all.forEach(record => records.set(record.id, record));
      render();
      if (all.length) CF.pwa?.warm([window.CF_ROUTES?.downloads, window.CF_ROUTES?.downloadPlayer], { force: true });
    });
  }
});
