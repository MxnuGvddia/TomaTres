/* ==========================================================================
   CineFlix · Guía del reproductor para otros sitios (/embed)
   - El menú de la izquierda marca la sección que se está leyendo.
   - Botones «Copiar» de los ejemplos de código.
   - El generador: busca el título (las sugerencias del buscador) o toma su
     ID, arma el enlace del embed con las opciones elegidas, lo muestra en su
     iframe y da el enlace y el código para pegar. Abajo, para quien programa,
     los eventos que manda (postMessage) y unos comandos, como haría la página
     de otro sitio.
   ========================================================================== */
CF.page('embed-docs', {
  init(ctx) {
    const t = (text, params) => window.CF.t(text, params);
    const { $, $$, esc, debounce } = CF.util;
    const SOURCE = 'cineflix-embed';
    const MAX_EVENTS = 200;
    const DEFAULT_COLOR = '8b5cf6';
    const DEFAULT_ID = { movie: '603', tv: '1399' };

    async function copy(text, button, message = t('Código copiado')) {
      try {
        await navigator.clipboard.writeText(text);
        CF.ui?.toast(message, 'ph-copy');
      } catch (err) {
        CF.ui?.toast(t('No se pudo copiar'), 'ph-warning');
      }
      button?.blur();
    }

    $$('[data-copy-code]').forEach(button => ctx.on(button, 'click', () => copy(button.parentElement.querySelector('code')?.textContent || '', button)));

    /* ---------- El menú: la sección que se lee, marcada ---------- */
    const nav = $('[data-docs-nav]');
    if (nav) {
      const links = $$('a[href^="#"]', nav);
      const sections = links.map(link => document.getElementById(link.hash.slice(1))).filter(Boolean);
      let current = null;
      let pending = false;

      const mark = id => {
        if (id === current) return;
        current = id;
        links.forEach(link => {
          const on = link.hash === `#${id}`;
          link.classList.toggle('is-active', on);
          if (on) link.setAttribute('aria-current', 'true');
          else link.removeAttribute('aria-current');
        });
        /* En el teléfono el menú es una fila: que se vea la sección marcada */
        const active = links.find(link => link.hash === `#${id}`);
        const row = active?.closest('ol');
        if (row && row.scrollWidth > row.clientWidth) row.scrollTo({ left: Math.max(0, active.parentElement.offsetLeft - 16), behavior: 'smooth' });
      };

      const spy = () => {
        pending = false;
        if (!sections.length) return;
        const line = window.innerHeight * 0.3;
        let section = sections[0];
        sections.forEach(candidate => { if (candidate.getBoundingClientRect().top <= line) section = candidate; });
        const bottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
        mark((bottom ? sections[sections.length - 1] : section).id);
      };

      ctx.on(window, 'scroll', () => {
        if (pending) return;
        pending = true;
        setTimeout(spy, 80);
      }, { passive: true });
      links.forEach(link => ctx.on(link, 'click', () => mark(link.hash.slice(1))));
      spy();
    }

    /* ---------- El generador ---------- */
    const tester = $('[data-embed-tester]');
    if (!tester) return;
    const form = $('[data-tester-form]', tester);
    const frame = $('[data-tester-frame]', tester);
    const code = $('[data-tester-code]', tester);
    const link = $('[data-tester-link]', tester);
    const search = $('[data-tester-search]', tester);
    const results = $('[data-tester-results]', tester);
    const picked = $('[data-tester-picked]', tester);
    const log = $('[data-tester-log]', tester);
    const empty = $('[data-tester-empty]', tester);
    const base = tester.dataset.base;
    let status = { currentTime: 0 };

    /* El enlace del embed con lo elegido; lo que está como viene por defecto no va */
    function address() {
      const fields = form.elements;
      const type = fields.type.value === 'tv' ? 'tv' : 'movie';
      const id = String(fields.id.value || '').trim() || DEFAULT_ID[type];
      let path = `/embed/${type}/${encodeURIComponent(id)}`;
      if (type === 'tv') path += `/${Math.max(0, Number(fields.season.value) || 0)}/${Math.max(1, Number(fields.episode.value) || 1)}`;
      const query = new URLSearchParams();
      const color = String(fields.color.value || '').replace('#', '').toLowerCase();
      if (color && color !== DEFAULT_COLOR) query.set('color', color);
      $$('[data-option]', form).forEach(box => {
        if (box.closest('[hidden]')) return;
        if (box.checked !== (box.dataset.default === '1')) query.set(box.name, box.checked ? '1' : '0');
      });
      ['lang', 'start'].forEach(name => {
        const value = String(fields[name].value || '').trim();
        if (value) query.set(name, value);
      });
      const options = query.toString();
      return `${base}${path}${options ? `?${options}` : ''}`;
    }

    function snippet(src) {
      return [
        '<div style="position: relative; aspect-ratio: 16 / 9;">',
        '  <iframe',
        `    src="${src}"`,
        '    style="position: absolute; inset: 0; width: 100%; height: 100%; border: 0;"',
        '    allow="autoplay; fullscreen; picture-in-picture; encrypted-media"',
        '    allowfullscreen',
        '  ></iframe>',
        '</div>'
      ].join('\n');
    }

    /* El enlace y el código cambian al momento; el reproductor, al terminar de elegir */
    function update() {
      const src = address();
      link.value = src;
      code.textContent = snippet(src);
      return src;
    }

    function load() {
      const src = update();
      if (frame.getAttribute('src') !== src) frame.src = src;
    }
    const loadSoon = debounce(load, 350);

    function showType() {
      const tv = form.elements.type.value === 'tv';
      $$('[data-tv-only]', form).forEach(el => { el.hidden = !tv; });
    }

    ctx.on(form, 'input', e => { if (e.target !== search) update(); });
    ctx.on(form, 'change', e => { if (e.target !== search) loadSoon(); });
    ctx.on(form, 'submit', e => { e.preventDefault(); load(); });
    ctx.on(form.elements.type, 'change', () => {
      form.elements.id.value = DEFAULT_ID[form.elements.type.value === 'tv' ? 'tv' : 'movie'];
      picked.hidden = true;
      showType();
      update();
    });
    ctx.on(form.elements.id, 'input', () => { picked.hidden = true; });
    ctx.on($('[data-tester-copy]', tester), 'click', e => copy(code.textContent, e.currentTarget));
    ctx.on($('[data-tester-copy-link]', tester), 'click', e => copy(link.value, e.currentTarget, t('Enlace copiado')));
    ctx.on(link, 'focus', () => link.select());

    /* ---------- Buscar el título por su nombre (las sugerencias del buscador) ---------- */
    let found = [];
    let activeIndex = -1;
    let controller = null;

    function closeResults() {
      results.hidden = true;
      results.replaceChildren();
      search.setAttribute('aria-expanded', 'false');
      activeIndex = -1;
    }

    function showMessage(text) {
      results.innerHTML = `<li><p class="hint">${esc(text)}</p></li>`;
      results.hidden = false;
      search.setAttribute('aria-expanded', 'true');
    }

    function renderResults() {
      if (!found.length) {
        showMessage(t('Sin resultados. Prueba con otro nombre o con su ID.'));
        return;
      }
      const types = { movie: t('Película'), tv: t('Serie') };
      results.innerHTML = found.map((item, index) => `
        <li role="option" aria-selected="false"><button type="button" data-pick="${index}">
          ${item.image ? `<img src="${esc(item.image)}" alt="" loading="lazy" width="40" height="56">` : '<span class="avatar-ph"><i class="ph ph-film-slate"></i></span>'}
          <span><b>${esc(item.title)}</b><small>${esc(item.subtitle || '')}</small></span>
          <span class="suggest__type">${esc(types[item.type] || '')}</span>
        </button></li>`).join('');
      results.hidden = false;
      search.setAttribute('aria-expanded', 'true');
      activeIndex = -1;
    }

    function pick(item) {
      const fields = form.elements;
      fields.type.value = item.type;
      fields.id.value = String(item.id);
      if (item.type === 'tv') {
        fields.season.value = '1';
        fields.episode.value = '1';
      }
      picked.innerHTML = `<i class="ph-fill ph-check-circle" aria-hidden="true"></i><span><b>${esc(item.title)}</b>${item.subtitle ? ` · ${esc(item.subtitle)}` : ''}</span>`;
      picked.hidden = false;
      search.value = '';
      closeResults();
      showType();
      load();
    }

    const fetchResults = debounce(async () => {
      if (ctx.signal.aborted) return;
      const q = search.value.trim();
      if (q.length < 2) { closeResults(); return; }
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      try {
        const url = `${window.CF_ROUTES.suggestions}?q=${encodeURIComponent(q)}`;
        /* Con Turnstile, la primera de la visita puede pedir un token (CF.turnstile.guard) */
        const send = extra => fetch(url, { signal, headers: { Accept: 'application/json', ...extra } });
        const res = await (CF.turnstile ? CF.turnstile.guard(send) : send({}));
        if (!res.ok) throw new Error(String(res.status));
        const data = await res.json();
        if (search.value.trim() !== q || ctx.signal.aborted) return;
        found = (data.items || []).filter(item => (item.type === 'movie' || item.type === 'tv') && item.id);
        renderResults();
      } catch (err) {
        if (err?.name !== 'AbortError' && search.value.trim() === q) showMessage(t('No se pudo buscar. Escribe su ID de TMDB o IMDb.'));
      }
    }, 250);

    ctx.on(search, 'input', fetchResults);
    ctx.on(search, 'keydown', e => {
      const buttons = $$('[data-pick]', results);
      if (e.key === 'Escape') { closeResults(); return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        const index = activeIndex >= 0 ? activeIndex : (buttons.length === 1 ? 0 : -1);
        if (found[index]) pick(found[index]);
        return;
      }
      if (results.hidden || !buttons.length || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
      e.preventDefault();
      activeIndex = (activeIndex + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons.forEach((button, index) => {
        button.classList.toggle('is-active', index === activeIndex);
        button.parentElement.setAttribute('aria-selected', index === activeIndex ? 'true' : 'false');
      });
      buttons[activeIndex].scrollIntoView({ block: 'nearest' });
    });
    ctx.on(results, 'click', e => {
      const button = e.target.closest('[data-pick]');
      if (button) pick(found[Number(button.dataset.pick)]);
    });
    ctx.on(document, 'click', e => { if (!e.target.closest('.embed-gen__search')) closeResults(); });

    /* ---------- Para quien programa: los eventos de nuestro iframe y unos comandos ---------- */
    ctx.on($('[data-tester-clear]', tester), 'click', () => { log.replaceChildren(); empty.hidden = false; });

    function note(message) {
      const item = document.createElement('li');
      const time = new Date(message.timestamp || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const data = message.data && Object.keys(message.data).length ? JSON.stringify(message.data) : '';
      item.innerHTML = `<time>${esc(time)}</time><b>${esc(message.event)}</b>${data ? `<code>${esc(data)}</code>` : ''}`;
      item.classList.toggle('is-error', message.event === 'error');
      log.prepend(item);
      while (log.children.length > MAX_EVENTS) log.lastElementChild.remove();
      empty.hidden = true;
    }

    ctx.on(window, 'message', e => {
      if (e.source !== frame.contentWindow || e.origin !== location.origin) return;
      const message = e.data;
      if (!message || message.source !== SOURCE || typeof message.event !== 'string') return;
      if (message.event === 'timeupdate' || message.event === 'status') status = { ...status, ...message.data };
      note(message);
    });

    function send(command, value) {
      frame.contentWindow?.postMessage({ source: SOURCE, version: 1, command, value, id: Date.now() }, location.origin);
    }

    $$('[data-command]', tester).forEach(button => ctx.on(button, 'click', () => {
      const command = button.dataset.command;
      if (command === 'forward') send('seek', (Number(status.currentTime) || 0) + 30);
      else send(command, null);
    }));

    showType();
    /* El iframe es lazy: el reproductor se carga cuando el generador está cerca */
    load();
  }
});
