/* ==========================================================================
   CineFlix · Catálogo de Películas / Series / Animé / Doramas
   Género, orden y filtros se aplican por Ajax, sin recargar la página: el
   servidor devuelve solo los resultados y el panel de filtros (?fragment=1);
   los rieles de la sección solo vienen sin filtros. La pestaña y el encabezado
   siguen al género elegido («Películas de acción»).
   Las respuestas se guardan unos minutos y se precargan al pasar el ratón por
   un género, así volver a un filtro o elegir uno nuevo es casi instantáneo.
   ========================================================================== */
(function () {
  const t = (text, params) => window.CF.t(text, params);
  const TTL = 5 * 60 * 1000;
  /* Fuera de init: la caché sobrevive a las navegaciones SPA dentro del sitio */
  const cache = new Map();     /* url canónica → { data, time } */
  const inflight = new Map();  /* url canónica → promesa */

  const keyOf = url => {
    const u = new URL(url, location.href);
    ['fragment', 'page', 'partial'].forEach(k => u.searchParams.delete(k));
    u.searchParams.sort();
    return u.pathname + u.search;
  };

  function fetchFragment(url) {
    const key = keyOf(url);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.time < TTL) return Promise.resolve(hit.data);
    if (inflight.has(key)) return inflight.get(key);

    const target = new URL(key, location.href);
    target.searchParams.set('fragment', '1');
    const promise = fetch(target, { credentials: 'same-origin', headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' } })
      .then(res => { if (!res.ok) throw new Error(res.status); return res.json(); })
      .then(data => { cache.set(key, { data, time: Date.now() }); return data; })
      .finally(() => inflight.delete(key));
    inflight.set(key, promise);
    return promise;
  }

  /* URL de un formulario GET (orden o panel de filtros), sin campos vacíos */
  const formUrl = form => {
    const url = new URL(form.action || location.href, location.href);
    url.search = '';
    for (const [name, value] of new FormData(form)) {
      if (typeof value === 'string' && value.trim() !== '') url.searchParams.append(name, value);
    }
    return url.href;
  };

  CF.page(['movies', 'series', 'anime', 'doramas'], {
    init(ctx) {
      const { $, $$, fmt, isTouch } = CF.util;
      const ui = CF.ui;
      const results = $('[data-catalog-results]');
      if (!results) return;

      /* Scroll infinito de la lista actual; se reinicia cada vez que se repinta */
      let stopScroll = null;
      const bindResults = () => {
        stopScroll?.();
        stopScroll = ui.infiniteScroll($('#loadMore'), $('#grid'), results.dataset.endpoint, ctx);
      };

      /* Mantener visible el género activo en la fila de chips */
      const centerActiveGenre = () => {
        const row = $('#genreChips');
        const active = $('#genreChips .chip.is-active');
        if (row && active && active !== $('#genreChips .chip')) row.scrollLeft = active.offsetLeft - (row.clientWidth - active.offsetWidth) / 2;
      };

      /* Con la barra de filtros fija más abajo (rieles o cuadrícula), los resultados nuevos se ven desde el principio */
      const toResults = () => {
        const grid = $('#grid');
        const toolbar = $('#toolbar');
        if (!grid || !toolbar) return;
        const header = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--header-h')) || 60;
        const y = grid.getBoundingClientRect().top + window.scrollY - toolbar.offsetHeight - header - 12;
        if (window.scrollY > y + 10) ui.lenis ? ui.lenis.scrollTo(y) : window.scrollTo({ top: y, behavior: 'smooth' });
      };

      let request = 0;
      async function apply(url) {
        const mine = ++request;
        results.classList.add('is-loading');
        results.setAttribute('aria-busy', 'true');
        try {
          const data = await fetchFragment(url);
          if (mine !== request || ctx.signal.aborted) return;

          const chipsScroll = $('#genreChips')?.scrollLeft || 0;
          $$('.swiper-initialized', results).forEach(el => el.swiper?.destroy(true, true));
          results.innerHTML = data.results;
          results.dataset.endpoint = data.url;
          const sheet = $('#filterSheet');
          if (sheet) sheet.outerHTML = data.filters;
          const chips = $('#genreChips');
          if (chips) chips.scrollLeft = chipsScroll;

          /* Una respuesta guardada de antes de esta versión no los trae */
          if (data.title) document.title = data.title;
          const heading = $('[data-catalog] .page-title');
          if (heading && data.heading) heading.textContent = data.heading;

          /* La URL refleja los filtros (se puede compartir o recargar); se conserva history.state de Livewire */
          history.replaceState(history.state, '', data.url);

          bindResults();
          ui.rails(results);
          ui.sync(results);
          ui.reveal(results);
          /* El hueco de anuncio de los resultados nuevos (Sistema → Anuncios) */
          CF.ads?.scan();
          ui.stagger($$('#grid .card').slice(0, 18));
          window.ScrollTrigger?.refresh();
          toResults();
        } catch (err) {
          if (mine === request && !ctx.signal.aborted) ui.toast(t('No pudimos actualizar los resultados. Inténtalo de nuevo.'), 'ph-warning-circle');
        } finally {
          if (mine === request) {
            results.classList.remove('is-loading');
            results.removeAttribute('aria-busy');
          }
        }
      }

      /* Géneros, quitar un filtro, limpiar y restablecer */
      ctx.on(document, 'click', e => {
        const a = e.target.closest('a[data-catalog-link]');
        if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        if (a.closest('#genreChips')) $$('#genreChips .chip').forEach(chip => chip.classList.toggle('is-active', chip === a));
        if (a.closest('.sheet')) ui.sheet.close();
        apply(a.href);
      });

      /* Orden y panel de filtros: en captura, antes que la navegación SPA global de formularios */
      ctx.on(document, 'submit', e => {
        const form = e.target.closest('form[data-catalog-form]');
        if (!form) return;
        e.preventDefault();
        e.stopPropagation();
        if (form.closest('.sheet')) ui.sheet.close();
        apply(formUrl(form));
      }, true);

      /* Precarga al pasar el ratón por un género: el clic sale de la caché */
      if (!isTouch) {
        let hoverTimer;
        ctx.on(document, 'pointerover', e => {
          const a = e.target.closest('#genreChips a[data-catalog-link]');
          if (!a || a.classList.contains('is-active')) return;
          clearTimeout(hoverTimer);
          hoverTimer = setTimeout(() => fetchFragment(a.href).catch(() => { /* se pedirá al hacer clic */ }), 90);
        });
        ctx.on(document, 'pointerout', e => { if (e.target.closest('#genreChips a')) clearTimeout(hoverTimer); });
        ctx.cleanup(() => clearTimeout(hoverTimer));
      }

      /* Chips de radio del panel de filtros (el panel se repinta: delegado en el documento) */
      ctx.on(document, 'change', e => {
        if (e.target.type !== 'radio' || !e.target.closest('#filterForm')) return;
        $$(`#filterForm input[name="${e.target.name}"]`).forEach(r => r.closest('label')?.classList.toggle('is-active', r.checked));
      });

      /* Rango de calificación mínima */
      ctx.on(document, 'input', e => {
        if (e.target.id !== 'fMin') return;
        const v = +e.target.value;
        e.target.style.setProperty('--p', `${(v / 9) * 100}%`);
        $('#fMinOut').textContent = v ? `${fmt.rating(v)}+` : t('Cualquiera');
      });

      bindResults();
      centerActiveGenre();
      ui.stagger($$('#grid .card').slice(0, 18));
    }
  });
})();
