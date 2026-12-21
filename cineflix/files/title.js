/* ==========================================================================
   CineFlix · Detalle de película / serie
   ========================================================================== */
CF.page('detail', {
  init(ctx) {
    const t = (text, params) => window.CF.t(text, params);
    const { $, $$, esc, isTouch, reduced, loadScript } = CF.util;
    const ui = CF.ui;
    let lightbox = null;
    ctx.cleanup(() => lightbox?.destroy());

    const openGallery = () => {
      if (lightbox || !$('.glightbox')) return;
      loadScript(window.CF_ROUTES.vendor.glightbox)
        .then(() => { if (!ctx.signal.aborted && !lightbox) lightbox = GLightbox({ selector: '.glightbox', touchNavigation: true, loop: true }); })
        .catch(() => { /* sin lightbox: los enlaces abren la imagen */ });
    };

    /* ---------- Pestañas ---------- */
    const tabsEl = $('#tabs');
    const setTab = (id, scroll) => {
      if (!tabsEl || !$(`#panel-${id}`)) return;
      $$('.tab', tabsEl).forEach(b => { const on = b.dataset.tab === id; b.classList.toggle('is-active', on); b.setAttribute('aria-selected', on); });
      $$('.panel').forEach(p => { p.hidden = p.id !== `panel-${id}`; });
      ui.indicator(tabsEl, '.tab.is-active', '.tabs__ind');
      const panel = $(`#panel-${id}`);
      /* Un carrusel creado con la pestaña oculta midió 0: se recalcula al mostrarla */
      $$('.swiper-initialized', panel).forEach(el => el.swiper?.update());
      if (window.gsap && !reduced) gsap.fromTo(panel, { opacity: 0, y: 16 }, { opacity: 1, y: 0, duration: 0.45, ease: 'power3.out' });
      if (id === 'galeria') openGallery();
      /* Solo al elegir una pestaña; se conserva history.state (Livewire guarda ahí la página para Atrás) */
      if (scroll) history.replaceState(history.state, '', `${location.pathname}${location.search}#${id}`);
      if (scroll) {
        const y = $('#tabsWrap').getBoundingClientRect().top + window.scrollY - (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--header-h')) || 60) + 2;
        if (window.scrollY > y + 10 || scroll === 'force') ui.lenis ? ui.lenis.scrollTo(y) : window.scrollTo({ top: y, behavior: 'smooth' });
      }
    };

    if (tabsEl) {
      ctx.on(tabsEl, 'click', e => { const b = e.target.closest('[data-tab]'); if (b) setTab(b.dataset.tab, true); });
      /* #reparto (enlaces viejos): el reparto vive ahora en «Detalles» */
      const hash = location.hash.slice(1) === 'reparto' ? 'detalles' : location.hash.slice(1);
      const first = $('.tab', tabsEl)?.dataset.tab;
      if ($(`[data-tab="${hash}"]`, tabsEl)) setTab(hash, 'force');
      else setTab(first, false);
      ctx.on(window, 'resize', () => ui.indicator(tabsEl, '.tab.is-active', '.tabs__ind'));
      document.fonts && document.fonts.ready.then(() => ui.indicator(tabsEl, '.tab.is-active', '.tabs__ind'));
    }

    /* ---------- Selector de temporada (carga los episodios del servidor) ---------- */
    const season = $('#season');
    ctx.on(season, 'change', async () => {
      const list = $('#episodes');
      list.style.opacity = 0.4;
      try {
        const res = await CF.http.get(season.dataset.endpoint.replace('__SEASON__', season.value));
        if (!res.ok) throw new Error(res.status);
        const html = await res.text();
        if (ctx.signal.aborted) return;
        list.innerHTML = html;
        ui.sync(list);
        ui.stagger($$('.episode', list));
        /* Cómo va la descarga de cada episodio de esta temporada */
        CF.downloadDialog?.paintAll(list);
      } catch (err) {
        ui.toast(t('No pudimos cargar los episodios'), 'ph-warning-circle');
      } finally {
        list.style.opacity = '';
      }
    });

    /* ---------- Parallax del fondo + anillos ---------- */
    if (window.gsap && window.ScrollTrigger && !reduced && !isTouch && $('#detailHero')) {
      gsap.to('.detail-hero__bg img', { yPercent: 10, ease: 'none', scrollTrigger: { trigger: '#detailHero', start: 'top top', end: 'bottom top', scrub: true } });
      gsap.from('.detail-hero__info > *, .detail-hero__poster', { y: 30, opacity: 0, duration: 0.9, stagger: 0.07, ease: 'power3.out' });
    }
    ui.animateRings();

    /* ---------- Calificación de IMDb ----------
       Solo para títulos que el dataset diario de IMDb no tiene: el servidor la lee
       con un navegador (unos segundos), responde 202 mientras tanto y se vuelve a
       preguntar. Si IMDb no la tiene, "—" (nunca la de TMDB). */
    const score = $('#titleScore');
    if (score?.dataset.imdbEndpoint) loadImdbScore(score);

    async function loadImdbScore(el) {
      const delays = [0, 2000, 3000, 3000, 4000, 5000, 6000, 8000, 10000, 12000];
      for (const delay of delays) {
        if (delay) await new Promise(resolve => ctx.timeout(resolve, delay));
        if (ctx.signal.aborted) return;
        let res;
        try {
          res = await fetch(el.dataset.imdbEndpoint, { credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: ctx.signal });
        } catch (err) {
          if (ctx.signal.aborted) return;
          continue;
        }
        if (res.status === 202) continue;
        const data = res.ok ? await res.json().catch(() => null) : null;
        if (data?.status === 'ready') {
          showScore(el, { rating: data.rating, label: data.rating_label, votes: data.votes_label });
          return;
        }
        break;
      }
      showNone(el);
    }

    function showScore(el, { rating, label, votes }) {
      const ring = $('.ring', el);
      ring.dataset.ring = Math.max(0, Math.min(1, rating / 10));
      $('.ring__val > span', ring).innerHTML = `${esc(label)}<small>/10</small>`;
      $('.detail-score__label > span', el).textContent = t(':votes votos', { votes: votes || '' });
      el.classList.remove('is-loading');
      ui.animateRings(el);
      const fact = $('[data-score-fact] dd');
      if (fact) fact.textContent = t(':rating/10 · :votes votos en IMDb', { rating: label, votes });
    }

    /* IMDb no la tiene (o no se pudo leer): el anillo se queda en "—" */
    function showNone(el) {
      el.classList.remove('is-loading');
      $('.detail-score__label > span', el).textContent = el.dataset.empty || t('Sin calificación');
      const fact = $('[data-score-fact] dd');
      if (fact) fact.textContent = '—';
    }
  }
});
