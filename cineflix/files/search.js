/* ==========================================================================
   CineFlix · Buscador (sugerencias en vivo desde TMDB + resultados del servidor)
   ========================================================================== */
CF.page('search', {
  init(ctx) {
    const t = (text, params) => window.CF.t(text, params);
    const { $, $$, esc, debounce, reduced, img, fmt } = CF.util;
    const ui = CF.ui;
    const recent = CF.recent;

    const input = $('#q');
    const form = $('#searchForm');
    const suggest = $('#suggest');
    if (!input || !form || !suggest) return;
    let controller = null, activeIndex = -1;
    ctx.cleanup(() => controller?.abort());

    /* ---------- Sugerencias ---------- */
    const closeSuggest = () => { suggest.hidden = true; suggest.innerHTML = ''; activeIndex = -1; };

    const renderSuggest = (items, q) => {
      if (!items.length) { closeSuggest(); return; }
      const types = { movie: t('Película'), tv: t('Serie'), person: t('Persona') };
      suggest.innerHTML = items.map(it => `
        <a href="${esc(it.url)}" wire:navigate.hover data-navigate data-save="${esc(q)}">
          ${it.image ? img(it.image, it.title) : `<span class="avatar-ph">${esc(fmt.initials(it.title))}</span>`}
          <span><b>${esc(it.title)}</b><small>${esc(it.subtitle || '')}</small></span>
          <span class="suggest__type">${types[it.type] || ''}</span>
        </a>`).join('') + `<a class="suggest__all" href="${window.CF_ROUTES.search}?q=${encodeURIComponent(q)}" wire:navigate.hover data-navigate data-save="${esc(q)}">${esc(t('Ver todos los resultados'))}</a>`;
      suggest.hidden = false;
      activeIndex = -1;
    };

    const fetchSuggest = debounce(async () => {
      if (ctx.signal.aborted) return;
      const q = input.value.trim();
      $('#clearQ').hidden = !q;
      if (q.length < 2) { closeSuggest(); return; }
      controller?.abort();
      controller = new AbortController();
      try {
        const url = `${window.CF_ROUTES.suggestions}?q=${encodeURIComponent(q)}`;
        /* Con Turnstile, la primera de la visita puede pedir un token (CF.turnstile.guard) */
        const { signal } = controller;
        const send = extra => fetch(url, { signal, headers: { Accept: 'application/json', ...extra } });
        const res = await (CF.turnstile ? CF.turnstile.guard(send) : send({}));
        const data = await res.json();
        if (input.value.trim() === q && !ctx.signal.aborted) renderSuggest(data.items || [], q);
      } catch (err) { /* búsqueda cancelada */ }
    }, 220);

    ctx.on(input, 'input', fetchSuggest);
    ctx.on(input, 'keydown', e => {
      const links = $$('a', suggest);
      if (suggest.hidden || !links.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        activeIndex = (activeIndex + (e.key === 'ArrowDown' ? 1 : -1) + links.length) % links.length;
        links.forEach((l, i) => l.classList.toggle('is-active', i === activeIndex));
      } else if (e.key === 'Enter' && activeIndex >= 0) {
        e.preventDefault();
        links[activeIndex].click();
      } else if (e.key === 'Escape') {
        closeSuggest();
      }
    });
    ctx.on(form, 'submit', () => { recent.add(input.value); closeSuggest(); });

    /* ---------- Búsquedas recientes ---------- */
    const renderRecent = () => {
      const section = $('#recentSection');
      if (!section) return;
      const list = recent.all();
      section.hidden = !list.length;
      $('#recentList').innerHTML = list.map(r => `<span class="chip"><a href="${window.CF_ROUTES.search}?q=${encodeURIComponent(r)}" wire:navigate.hover data-navigate>${esc(r)}</a><button class="chip-x" type="button" data-rm="${esc(r)}" aria-label="${esc(t('Quitar'))}"><i class="ph-bold ph-x"></i></button></span>`).join('');
    };
    renderRecent();

    ctx.on(document, 'click', e => {
      if (!e.target.closest('#searchForm')) closeSuggest();
      const save = e.target.closest('[data-save]');
      if (save) recent.add(save.dataset.save);
      const rm = e.target.closest('[data-rm]');
      if (rm) { recent.remove(rm.dataset.rm); renderRecent(); }
      if (e.target.closest('#clearRecent')) { recent.clear(); renderRecent(); }
      const results = $('#results');
      if (results && e.target.closest('#results .card__link, #results .card-person')) recent.add(results.dataset.query);
    });

    /* ---------- Pestañas de resultados (filtran grupos ya renderizados) ---------- */
    const tabsEl = $('#sTabs');
    if (tabsEl) {
      ctx.on(tabsEl, 'click', e => {
        const b = e.target.closest('[data-t]');
        if (!b || b.disabled) return;
        const tab = b.dataset.t;
        $$('.tab', tabsEl).forEach(x => x.classList.toggle('is-active', x === b));
        ui.indicator(tabsEl, '.tab.is-active', '.tabs__ind');
        $$('#results .result-group').forEach(g => { g.hidden = tab !== 'all' && g.dataset.group !== tab; });
        const best = $('#results [data-best]');
        if (best) best.hidden = tab !== 'all';
      });
      ui.indicator(tabsEl, '.tab.is-active', '.tabs__ind');
      ctx.on(window, 'resize', () => ui.indicator(tabsEl, '.tab.is-active', '.tabs__ind'));
      document.fonts && document.fonts.ready.then(() => ui.indicator(tabsEl, '.tab.is-active', '.tabs__ind'));
      ui.stagger($$('#results .best, #results .card, #results .card-person').slice(0, 30), document, { duration: 0.45, stagger: 0.02 });
    }

    /* ---------- Búsqueda por voz (Web Speech API) ---------- */
    const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
    let recognition = null;
    ctx.cleanup(() => recognition?.abort());
    ctx.on($('#voiceBtn'), 'click', e => {
      if (!Rec) return ui.toast(t('Tu navegador no admite búsqueda por voz'), 'ph-microphone-slash');
      const btn = e.currentTarget;
      recognition = new Rec();
      recognition.lang = CF.lang;
      recognition.interimResults = true;
      btn.classList.add('is-listening');
      recognition.onresult = ev => { input.value = Array.from(ev.results).map(r => r[0].transcript).join(''); fetchSuggest(); };
      recognition.onend = () => { btn.classList.remove('is-listening'); if (!ctx.signal.aborted && input.value.trim().length > 1) form.requestSubmit(); };
      recognition.onerror = () => { btn.classList.remove('is-listening'); ui.toast(t('No pudimos escucharte. Intenta de nuevo.'), 'ph-microphone-slash'); };
      recognition.start();
    });

    if (!input.value) ctx.timeout(() => input.focus({ preventScroll: true }), 250);
    if (window.gsap && !reduced) gsap.from('.search-box', { y: 20, opacity: 0, duration: 0.7, ease: 'power3.out' });
  }
});
