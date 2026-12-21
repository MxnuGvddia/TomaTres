/* ==========================================================================
   CineFlix · Aladdín, el asistente de IA (<cf-aladdin>)
   - Burbuja flotante que abre el chat. Aladdín busca, recomienda y explica
     títulos con las herramientas del catálogo (servidor MCP propio) y responde
     en streaming: fetch POST + Server-Sent Events leídos con ReadableStream.
   - Sin iframe: un custom element con Shadow DOM (estilos aislados) dentro de
     @persist. Livewire lo saca y lo vuelve a meter al navegar y, un instante,
     construye la copia que trae la página nueva: por eso todo el estado vive
     en `store` y el elemento solo lo dibuja. La respuesta sigue llegando
     aunque la página cambie detrás.
   - Los enlaces y tarjetas de títulos navegan con CF.navigate (SPA); en móvil
     el panel, a pantalla completa, se cierra antes.
   - Oculto en el reproductor, el acceso, los perfiles y las páginas de error.
   - Saluda a los 5 s, una vez por visita, y se le puede dictar (Web Speech API).
   ========================================================================== */
(function () {
  if (!window.customElements || window.customElements.get('cf-aladdin')) return;

  const CF = (window.CF = window.CF || {});
  const t = (text, params) => window.CF.t(text, params);
  const HIDDEN_PAGES = ['watch', 'login', 'profiles', 'error', 'party'];
  const OPEN_KEY = 'cf.aladdin.open';
  const GREETED_KEY = 'cf.aladdin.greeted';
  const GREETING_DELAY_MS = 5000;
  const GREETING_VISIBLE_MS = 12000;
  /* Chrome, Edge y Safari; donde no existe no hay botón de dictar */
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const MOBILE = window.matchMedia('(max-width: 767px)');
  const TITLE_LINK = /\[([^\]\n]{1,160})\]\((ficha:(?:pelicula|serie)\/\d+|persona:\d+)\)/g;
  const MAX_CARDS = 12;
  /* Con el chat abierto, la lámpara de la burbuja se vuelve una X que lo cierra */
  const LAUNCHER_LABELS = { closed: t('Pregúntale a Aladdín, tu genio del cine'), open: t('Cerrar el chat de Aladdín') };

  const read = key => { try { return sessionStorage.getItem(key); } catch (e) { return null; } };
  const write = (key, value) => { try { sessionStorage.setItem(key, value); } catch (e) { /* sin almacenamiento */ } };
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const token = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
  const navigate = url => (CF.navigate ? CF.navigate(url) : window.location.assign(url));

  const ICONS = {
    lamp: '<svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<path d="M3 13.5c2.5 0 3.8 1.5 5.4 1.5h15.2c0 3.6-3.4 6.2-7.6 6.2-3.4 0-6.3-1.6-7.3-4"/><path d="M3 13.5c1.6 2.1 3.4 3.5 5.7 3.7"/>'
      + '<path d="M11.5 15c0-2.6 2.1-4 4.5-4s4.5 1.4 4.5 4"/><path d="M16 11V9.6"/><circle cx="16" cy="8.6" r="1"/>'
      + '<path d="M23.6 15.6c2.8-.2 4.2 1 4 2.6-.2 1.6-2 2.2-4.2 1.2"/><path d="M13 21.2 12 23.6h8l-1-2.4"/>'
      + '<path d="M25 5.6l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z" fill="currentColor" stroke="none"/>'
      + '<path d="M7.5 6.5l.4.9.9.4-.9.4-.4.9-.4-.9-.9-.4.9-.4z" fill="currentColor" stroke="none"/></svg>',
    send: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3.4 20.4 21 12 3.4 3.6l-.1 6.5L15 12 3.3 13.9z"/></svg>',
    stop: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2.5"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>',
    sparkle: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.5l1.9 5.6 5.6 1.9-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" opacity=".7"/></svg>'
  };

  const SUGGESTIONS = {
    general: [t('¿Qué veo esta noche?'), t('Películas como Interestelar'), t('Series coreanas de romance'), t('Lo más visto de la semana'), t('Una comedia corta para reír')],
    kids: [t('Películas animadas para ver en familia'), t('Series de aventuras para niños'), t('¿Qué hay de nuevo para niños?')]
  };

  /* Estado del chat: uno solo para todas las copias del elemento */
  const store = {
    host: null,
    urls: {},
    loaded: false,
    loading: null,
    loadFailed: false,
    open: false,
    messages: [],
    catalog: { titles: {}, people: {} },
    available: true,
    remaining: null,
    limit: null,
    guest: true,
    kids: false,
    full: false,
    maxLength: 1000,
    pickProfile: null,
    controller: null,
    unread: false,
    scroll: { top: 0, end: true, cards: {} },
    frame: 0,
    name: '',
    greetTimer: 0,
    greetHide: 0,
    dictation: { recognition: null, error: '' }
  };

  const root = () => store.host?.shadowRoot || null;
  const $ = selector => root()?.querySelector(selector) || null;

  /* ---------- Markdown mínimo y seguro: se escapa primero; solo enlaces a fichas y personas ---------- */
  function lookup(ref, message) {
    if (ref.startsWith('persona:')) {
      return (message.people || []).find(p => p.ref === ref) || store.catalog.people[ref] || null;
    }
    return (message.cards || []).find(c => c.ref === ref) || store.catalog.titles[ref] || null;
  }

  function inline(text, message) {
    return esc(text)
      .replace(TITLE_LINK, (all, label, ref) => {
        const item = lookup(ref, message);
        return item ? `<a class="ref" href="${esc(item.url)}" data-nav>${label}</a>` : `<span class="ref ref--plain">${label}</span>`;
      })
      /* Cualquier otro enlace se queda en su texto: Aladdín no manda fuera de CineFlix */
      .replace(/\[([^\]\n]{1,160})\]\([^)\n]*\)/g, '$1')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(¡¿])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
  }

  function markdown(text, message) {
    let source = String(text || '');
    /* El enlace que todavía se está escribiendo no se enseña a medias */
    if (message.pending) source = source.replace(/\[[^\]\n]*(\]\([^)\n]*)?$/, '');

    const out = [];
    let paragraph = [];
    let list = null;
    const flushParagraph = () => { if (paragraph.length) out.push(`<p>${paragraph.map(line => inline(line, message)).join('<br>')}</p>`); paragraph = []; };
    const flushList = () => { if (list) out.push(`<${list.tag}>${list.items.map(item => `<li>${inline(item, message)}</li>`).join('')}</${list.tag}>`); list = null; };

    source.split('\n').forEach(raw => {
      const line = raw.trimEnd();
      const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
      const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
      const heading = line.match(/^\s*#{1,6}\s+(.*)$/);
      if (bullet || numbered) {
        flushParagraph();
        const tag = bullet ? 'ul' : 'ol';
        if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
        list.items.push((bullet || numbered)[1]);
      } else if (!line.trim()) {
        flushParagraph();
        flushList();
      } else if (heading) {
        flushParagraph();
        flushList();
        out.push(`<p><strong>${inline(heading[1], message)}</strong></p>`);
      } else {
        flushList();
        paragraph.push(line);
      }
    });
    flushParagraph();
    flushList();

    return out.join('');
  }

  /* Tarjetas: las que manda el servidor al terminar o, mientras escribe, las de los enlaces ya completos */
  function cardsFor(message) {
    if (!message.pending) return message.cards || [];
    const refs = [...new Set([...String(message.reply || '').matchAll(TITLE_LINK)].map(match => match[2]))];
    return refs.filter(ref => ref.startsWith('ficha:')).map(ref => store.catalog.titles[ref]).filter(Boolean).slice(0, MAX_CARDS);
  }

  /* ---------- HTML ---------- */
  function skeleton() {
    return `
      <style>:host{visibility:hidden}</style>
      <link rel="stylesheet" href="${esc(store.urls.styles)}">
      <button class="launcher" type="button" aria-label="${esc(LAUNCHER_LABELS.closed)}" aria-expanded="false" aria-controls="aladdin-panel">
        <span class="launcher__ring" aria-hidden="true"></span>${ICONS.lamp}<span class="launcher__close" aria-hidden="true">${ICONS.close}</span><span class="launcher__dot" hidden></span>
      </button>
      <div class="greeting" role="status" hidden>
        <button class="greeting__body" type="button" data-action="greeting-open"></button>
        <button class="greeting__close" type="button" data-action="greeting-close" aria-label="${esc(t('Cerrar saludo'))}">${ICONS.close}</button>
      </div>
      <section class="panel" id="aladdin-panel" role="dialog" aria-labelledby="aladdin-title" hidden>
        <header class="head">
          <span class="avatar">${ICONS.lamp}</span>
          <div class="head__text"><strong id="aladdin-title">Aladdín</strong><span>${esc(t('Tu genio del cine'))}</span></div>
          <button class="icon-btn" type="button" data-action="new" title="${esc(t('Nueva conversación'))}" aria-label="${esc(t('Nueva conversación'))}">${ICONS.plus}</button>
          <button class="icon-btn" type="button" data-action="close" title="${esc(t('Cerrar'))}" aria-label="${esc(t('Cerrar'))}">${ICONS.close}</button>
        </header>
        <div class="messages" role="log" aria-label="${esc(t('Conversación con Aladdín'))}"></div>
        <p class="sr" aria-live="polite"></p>
        <form class="composer" novalidate>
          <div class="composer__box">
            <textarea rows="1" placeholder="${esc(t('Pídele un deseo a Aladdín…'))}" aria-label="${esc(t('Mensaje para Aladdín'))}"></textarea>
            ${Recognition ? `<button class="mic" type="button" data-action="dictate" title="${esc(t('Dictar mensaje'))}" aria-label="${esc(t('Dictar mensaje'))}" aria-pressed="false">${ICONS.mic}</button>` : ''}
            <button class="send" type="submit" aria-label="${esc(t('Enviar'))}">${ICONS.send}</button>
          </div>
          <p class="composer__note"></p>
        </form>
      </section>`;
  }

  function welcomeHtml() {
    if (store.pickProfile) {
      return `<div class="welcome">${lampHtml()}<h2>${esc(t('¿Quién está viendo?'))}</h2><p>${esc(t('Elige tu perfil para conversar con Aladdín.'))}</p>
        <button class="pill-btn" type="button" data-action="profiles">${esc(t('Elegir perfil'))}</button></div>`;
    }
    if (!store.available) {
      return `<div class="welcome">${lampHtml()}<h2>${esc(t('Aladdín está descansando'))}</h2><p>${esc(t('Ahora mismo no está disponible. Vuelve en un rato.'))}</p></div>`;
    }
    if (store.loadFailed) {
      return `<div class="welcome">${lampHtml()}<h2>${esc(t('No pude abrir el chat'))}</h2><p>${esc(t('Revisa tu conexión e inténtalo de nuevo.'))}</p>
        <button class="pill-btn" type="button" data-action="reload">${esc(t('Reintentar'))}</button></div>`;
    }
    if (!store.loaded) {
      return `<div class="loading" aria-label="${esc(t('Cargando'))}"><span></span><span></span><span></span></div>`;
    }
    const suggestions = store.kids ? SUGGESTIONS.kids : SUGGESTIONS.general;
    const note = store.guest && store.limit
      ? `<p class="welcome__note">${esc(t('Como invitado tienes :count mensaje al día. Con tu cuenta, más.|Como invitado tienes :count mensajes al día. Con tu cuenta, más.', { count: store.limit }))}</p>`
      : '';
    return `
      <div class="welcome">${lampHtml()}
        <h2>${esc(t('¡Hola! Soy Aladdín'))}</h2>
        <p>${esc(t('Tu genio del cine. Pídeme un deseo y te ayudo a encontrar qué ver, o pregúntame lo que quieras de una película o serie.'))}</p>
        <div class="chips">${suggestions.map(text => `<button class="chip" type="button" data-action="suggest" data-text="${esc(text)}">${esc(text)}</button>`).join('')}</div>
        ${note}
      </div>`;
  }

  const lampHtml = () => `<span class="welcome__lamp">${ICONS.lamp}</span>`;

  function exchangeHtml(message) {
    return `
      <article class="exchange" data-key="${esc(message.key)}">
        <div class="msg msg--user"><p>${esc(message.prompt).replace(/\n/g, '<br>')}</p></div>
        <div class="msg msg--bot">${botHtml(message)}</div>
      </article>`;
  }

  function botHtml(message) {
    const status = message.pending && message.statusText ? `<p class="status">${ICONS.sparkle}<span>${esc(message.statusText)}</span></p>` : '';
    const typing = message.pending && !message.reply && !message.statusText ? `<div class="typing" role="img" aria-label="${esc(t('Aladdín está pensando'))}"><span></span><span></span><span></span></div>` : '';
    const body = message.reply ? `<div class="md">${markdown(message.reply, message)}</div>` : '';
    /* Las tarjetas esperan a que termine la respuesta */
    const cards = message.pending ? [] : cardsFor(message);
    const stopped = message.status === 'stopped' ? `<p class="note">${esc(t('Respuesta detenida.'))}</p>` : '';
    const error = message.error ? errorHtml(message.error) : '';
    const empty = !status && !typing && !body && !cards.length && !stopped && !error ? `<p class="note">${esc(t('Sin respuesta.'))}</p>` : '';

    return `<span class="avatar avatar--sm">${ICONS.lamp}</span><div class="bubble">${status}${typing}${body}${cards.length ? cardsHtml(cards, message.reveal) : ''}${stopped}${error}${empty}</div>`;
  }

  /* reveal: la respuesta acaba de terminar y las tarjetas entran una tras otra */
  function cardsHtml(cards, reveal = false) {
    return `<div class="cards${reveal ? ' cards--reveal' : ''}" role="list" aria-label="${esc(t('Títulos mencionados'))}">${cards.map((card, index) => `
      <a class="card" role="listitem" href="${esc(card.url)}" data-nav${reveal ? ` style="animation-delay:${Math.min(index, 8) * 70}ms"` : ''}>
        <span class="poster">${card.poster ? `<img src="${esc(card.poster)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">` : ''}
          ${card.score ? `<span class="score">★ ${Number(card.score).toFixed(1)}</span>` : ''}</span>
        <span class="card__title">${esc(card.title)}</span>
        <span class="card__meta">${esc([card.year, card.kind].filter(Boolean).join(' · '))}</span>
      </a>`).join('')}</div>`;
  }

  function errorHtml(error) {
    const actions = {
      login: `<button class="link-btn" type="button" data-action="login">${esc(t('Iniciar sesión'))}</button>`,
      profiles: `<button class="link-btn" type="button" data-action="profiles">${esc(t('Elegir perfil'))}</button>`,
      new: `<button class="link-btn" type="button" data-action="new">${esc(t('Nueva conversación'))}</button>`,
      reload: `<button class="link-btn" type="button" data-action="reload-page">${esc(t('Recargar'))}</button>`
    };
    return `<p class="error" role="alert">${esc(error.message)}${error.action && actions[error.action] ? ` ${actions[error.action]}` : ''}</p>`;
  }

  /* ---------- Dibujo ---------- */
  function renderMessages() {
    const list = $('.messages');
    if (!list) return;
    list.innerHTML = store.messages.length ? store.messages.map(exchangeHtml).join('') : welcomeHtml();
    /* La conversación se lee desde el final; la bienvenida, desde arriba */
    store.scroll.top = 0;
    store.scroll.end = store.messages.length > 0;
    restoreScroll();
  }

  /* ---------- Posición del scroll ----------
     El navegador la olvida cuando el chat pierde su caja: Livewire saca el elemento del documento
     al navegar y lo vuelve a poner, el panel se cierra y la burbuja se oculta en algunas páginas.
     Se apunta mientras se desplaza (al desconectarse ya vale 0) y se repone al volver a verse */
  const atEnd = list => list.scrollHeight - list.scrollTop - list.clientHeight < 80;

  function rememberScroll(event) {
    const el = event.target;
    if (!el.clientWidth) return;
    if (el.classList.contains('messages')) {
      store.scroll.top = el.scrollTop;
      store.scroll.end = atEnd(el);
    } else if (el.classList.contains('cards')) {
      const key = el.closest('[data-key]')?.dataset.key;
      if (key) store.scroll.cards[key] = el.scrollLeft;
    }
  }

  function restoreScroll() {
    const list = $('.messages');
    if (!list?.clientWidth) return;
    list.querySelectorAll('.cards').forEach(row => {
      row.scrollLeft = store.scroll.cards[row.closest('[data-key]')?.dataset.key] || 0;
    });
    list.scrollTop = store.scroll.end ? list.scrollHeight : store.scroll.top;
  }

  /* Las tarjetas entran una sola vez: sin la clase, la animación no se repite cuando Livewire
     vuelve a insertar el chat al navegar */
  function settleCards(message) {
    const row = $(`[data-key="${CSS.escape(message.key)}"] .cards--reveal`);
    row?.lastElementChild?.addEventListener('animationend', () => row.classList.remove('cards--reveal'), { once: true });
  }

  /* Solo la respuesta que está llegando, una vez por frame */
  function scheduleUpdate(message) {
    if (store.frame) return;
    store.frame = requestAnimationFrame(() => {
      store.frame = 0;
      updateBot(message);
    });
  }

  function updateBot(message) {
    const list = $('.messages');
    const bot = list?.querySelector(`[data-key="${CSS.escape(message.key)}"] .msg--bot`);
    if (!bot) return renderMessages();
    const stick = atEnd(list);
    bot.innerHTML = botHtml(message);
    if (stick) list.scrollTop = list.scrollHeight;
  }

  function renderComposer() {
    const textarea = $('textarea');
    const send = $('.send');
    const note = $('.composer__note');
    if (!textarea || !send || !note) return;

    const streaming = !!store.controller;
    const blocked = !store.available || !!store.pickProfile || store.full;
    textarea.disabled = blocked;
    textarea.maxLength = store.maxLength;
    send.classList.toggle('send--stop', streaming);
    send.innerHTML = streaming ? ICONS.stop : ICONS.send;
    send.setAttribute('aria-label', streaming ? t('Detener la respuesta') : t('Enviar'));
    send.disabled = !streaming && (blocked || !textarea.value.trim());

    const listening = !!store.dictation.recognition;
    const mic = $('.mic');
    if (mic) {
      mic.disabled = blocked;
      mic.classList.toggle('is-listening', listening);
      mic.setAttribute('aria-pressed', String(listening));
    }

    const length = textarea.value.length;
    if (listening) {
      note.textContent = t('Te escucho…');
    } else if (store.dictation.error) {
      note.textContent = store.dictation.error;
    } else if (store.full) {
      note.innerHTML = `${esc(t('Esta conversación llegó a su límite.'))} <button class="link-btn" type="button" data-action="new">${esc(t('Empieza una nueva'))}</button>`;
    } else if (length > store.maxLength * 0.8) {
      note.textContent = `${length} / ${store.maxLength}`;
    } else if (store.remaining !== null && store.remaining <= 3 && store.available) {
      note.textContent = store.remaining === 0 ? t('No te quedan mensajes hoy.') : t('Te queda :count mensaje hoy.|Te quedan :count mensajes hoy.', { count: store.remaining });
    } else {
      note.textContent = t('Aladdín usa IA y puede equivocarse.');
    }
  }

  function autosize() {
    const textarea = $('textarea');
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 140)}px`;
  }

  function setUnread(value) {
    store.unread = value;
    const dot = $('.launcher__dot');
    if (dot) dot.hidden = !value;
  }

  function announce(message) {
    const live = $('.sr');
    if (live) live.textContent = t('Aladdín respondió: :reply', { reply: String(message.reply || '').replace(TITLE_LINK, '$1').replace(/[*_#]/g, '').slice(0, 280) });
  }

  /* ---------- Saludo: a los 5 s de la primera página con Aladdín de cada visita ---------- */
  function armGreeting() {
    if (store.greetTimer || read(GREETED_KEY) || store.open || store.host?.hidden) return;
    store.greetTimer = setTimeout(greet, GREETING_DELAY_MS);
  }

  function greet() {
    store.greetTimer = 0;
    /* Se fue a una página sin Aladdín: en la siguiente que lo tenga se vuelven a contar los 5 s */
    if (read(GREETED_KEY) || store.open || store.host?.hidden) return;
    /* «Instala CineFlix» sale en la misma esquina: nunca a la vez */
    if (document.querySelector('.pwa-install')) { store.greetTimer = setTimeout(greet, GREETING_DELAY_MS); return; }
    const bubble = $('.greeting');
    if (!bubble) return;
    write(GREETED_KEY, '1');
    bubble.hidden = false;
    /* Tras mostrarla, para que los lectores de pantalla anuncien el texto */
    $('.greeting__body').innerHTML = `<strong>${esc(store.name ? t('¡Hola, :name!', { name: store.name }) : t('¡Hola!'))}</strong><span>${esc(t('Soy Aladdín. ¿Te ayudo a encontrar algo para ver?'))}</span>`;
    store.greetHide = setTimeout(hideGreeting, GREETING_VISIBLE_MS);
  }

  function hideGreeting() {
    clearTimeout(store.greetHide);
    const bubble = $('.greeting');
    if (bubble) bubble.hidden = true;
  }

  /* ---------- Dictado: llena el campo mientras se habla; enviarlo lo decide quien escribe ---------- */
  /* El idioma de la página con el acento del navegador (es-MX, es-AR…) si coinciden */
  const speechLanguage = () => (navigator.languages || []).find(code => code.toLowerCase().startsWith(`${CF.locale}-`)) || CF.lang;

  function dictationError(code) {
    if (code === 'not-allowed' || code === 'service-not-allowed') return t('Permite el micrófono para dictar.');
    return code === 'no-speech' ? t('No te escuché. Inténtalo de nuevo.') : t('No pudimos escucharte. Intenta de nuevo.');
  }

  function startDictation() {
    const textarea = $('textarea');
    if (!Recognition || !textarea || textarea.disabled) return;
    const typed = textarea.value.trim();
    const recognition = new Recognition();
    const isCurrent = () => store.dictation.recognition === recognition;
    recognition.lang = speechLanguage();
    recognition.interimResults = true;
    recognition.onresult = event => {
      if (!isCurrent()) return;
      const spoken = Array.from(event.results).map(result => result[0].transcript).join('').trim();
      textarea.value = [typed, spoken].filter(Boolean).join(' ').slice(0, store.maxLength);
      autosize();
      renderComposer();
    };
    recognition.onerror = event => {
      if (isCurrent() && event.error !== 'aborted') store.dictation.error = dictationError(event.error);
    };
    recognition.onend = () => {
      if (!isCurrent()) return;
      store.dictation.recognition = null;
      renderComposer();
      if (!store.open) return;
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    };
    store.dictation = { recognition, error: '' };
    renderComposer();
    recognition.start();
  }

  function cancelDictation() {
    const { recognition } = store.dictation;
    store.dictation = { recognition: null, error: '' };
    recognition?.abort();
    renderComposer();
  }

  /* ---------- Abrir y cerrar ---------- */
  function lockScroll() {
    if (store.open && MOBILE.matches) document.body.style.overflow = 'hidden';
  }

  function unlockScroll() {
    if (document.body.style.overflow === 'hidden') document.body.style.overflow = '';
  }

  function open(focus = true) {
    const panel = $('.panel');
    if (!panel) return;
    store.open = true;
    write(OPEN_KEY, '1');
    write(GREETED_KEY, '1');
    clearTimeout(store.greetTimer);
    store.greetTimer = 0;
    hideGreeting();
    setUnread(false);
    store.host.setAttribute('open', '');
    $('.launcher')?.setAttribute('aria-expanded', 'true');
    $('.launcher')?.setAttribute('aria-label', LAUNCHER_LABELS.open);
    panel.setAttribute('aria-modal', MOBILE.matches ? 'true' : 'false');
    panel.hidden = false;
    /* El reflow fija el estado de partida para que la transición arranque, sin esperar a un frame,
       y la lista ya tiene caja para reponer su scroll */
    void panel.offsetWidth;
    restoreScroll();
    panel.classList.add('is-open');
    lockScroll();
    load();
    if (focus) setTimeout(() => $('textarea')?.focus(), 60);
  }

  function close({ restoreFocus = true } = {}) {
    const panel = $('.panel');
    cancelDictation();
    store.open = false;
    write(OPEN_KEY, '0');
    store.host?.removeAttribute('open');
    $('.launcher')?.setAttribute('aria-expanded', 'false');
    $('.launcher')?.setAttribute('aria-label', LAUNCHER_LABELS.closed);
    unlockScroll();
    if (!panel) return;
    panel.classList.remove('is-open');
    /* Se oculta cuando termina de volver a la lámpara; sin animación (movimiento reducido), enseguida.
       Si se vuelve a abrir a medio camino, la animación se invierte y no se oculta */
    Promise.allSettled(panel.getAnimations().map(animation => animation.finished))
      .then(() => { if (!store.open) panel.hidden = true; });
    if (restoreFocus) $('.launcher')?.focus();
  }

  /* Visible o no según la página; tras navegar, el bloqueo del scroll se vuelve a poner */
  function syncPage() {
    if (!store.host) return;
    const hidden = HIDDEN_PAGES.includes(document.body?.dataset.page || '');
    store.host.hidden = hidden;
    if (hidden) hideGreeting();
    else armGreeting();
    if (hidden && store.open) close({ restoreFocus: false });
    else lockScroll();
  }

  /* ---------- Servidor ---------- */
  function load(force = false) {
    if ((store.loaded && !force) || store.loading) return store.loading;
    store.loadFailed = false;
    store.loading = fetch(store.urls.conversation, {
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' }
    })
      .then(async response => {
        const data = await response.json().catch(() => ({}));
        if (response.status === 409 && data.redirect) {
          store.pickProfile = data.redirect;
        } else if (response.ok) {
          store.pickProfile = null;
          store.available = !!data.available;
          store.remaining = data.remaining ?? null;
          store.limit = data.limit ?? null;
          store.guest = !!data.guest;
          store.kids = !!data.kids;
          store.full = !!data.full;
          store.maxLength = data.max_length || store.maxLength;
          store.messages = (data.messages || []).map(message => ({ ...message, key: `m${message.id}`, pending: false, error: null }));
        } else {
          throw new Error(`HTTP ${response.status}`);
        }
        store.loaded = true;
      })
      .catch(() => { store.loadFailed = true; })
      .finally(() => {
        store.loading = null;
        renderMessages();
        renderComposer();
      });
    return store.loading;
  }

  async function send(text) {
    const prompt = String(text || '').trim();
    if (!prompt || store.controller || !store.available || store.full || store.pickProfile) return;
    if (!store.loaded) {
      await load();
      if (!store.loaded || !store.available || store.full || store.pickProfile) return;
    }

    cancelDictation();
    const message = { key: `local${Date.now()}`, prompt, reply: '', status: 'streaming', pending: true, cards: [], people: [], statusText: '', error: null };
    store.messages.push(message);
    const textarea = $('textarea');
    if (textarea) { textarea.value = ''; autosize(); }

    const controller = new AbortController();
    store.controller = controller;
    renderMessages();
    renderComposer();

    try {
      /* Con Turnstile, el primer mensaje de cada conversación pide un token (CF.turnstile.guard) */
      const post = extra => fetch(store.urls.messages, {
        method: 'POST',
        credentials: 'same-origin',
        signal: controller.signal,
        /* JSON en Accept: si falta elegir perfil, el servidor responde 409 en vez de redirigir */
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-TOKEN': token(), 'X-Requested-With': 'XMLHttpRequest', ...extra },
        body: JSON.stringify({ message: prompt })
      });
      const response = await (CF.turnstile ? CF.turnstile.guard(post) : post({}));

      if (!response.ok || !(response.headers.get('Content-Type') || '').includes('text/event-stream')) {
        refused(message, response.status, await response.json().catch(() => ({})));
      } else {
        await readEvents(response.body, (event, data) => handle(message, event, data));
        if (message.pending) {
          message.pending = false;
          message.error = { message: t('La conexión se cortó antes de terminar. Inténtalo de nuevo.') };
        }
      }
    } catch (error) {
      message.pending = false;
      if (error.name === 'AbortError') {
        message.status = 'stopped';
      } else {
        message.error = { message: t('No pude comunicarme con Aladdín. Revisa tu conexión e inténtalo de nuevo.') };
      }
    } finally {
      store.controller = null;
      if (store.frame) { cancelAnimationFrame(store.frame); store.frame = 0; }
      message.reveal = true;
      updateBot(message);
      message.reveal = false;
      settleCards(message);
      renderComposer();
      if (!store.open) setUnread(true);
    }
  }

  async function readEvents(body, onEvent) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let end;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        let event = 'message';
        const data = [];
        frame.split('\n').forEach(line => {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        });
        if (!data.length) continue;
        let payload = data.join('\n');
        try { payload = JSON.parse(payload); } catch (e) { /* texto plano */ }
        onEvent(event, payload);
      }
    }
  }

  function handle(message, event, data) {
    switch (event) {
      case 'delta':
        message.reply += data.text || '';
        message.statusText = '';
        break;
      case 'status':
        message.statusText = data.text || '';
        break;
      case 'catalog':
        (data.titles || []).forEach(card => { store.catalog.titles[card.ref] = card; });
        (data.people || []).forEach(person => { store.catalog.people[person.ref] = person; });
        break;
      case 'done':
        message.pending = false;
        message.status = 'complete';
        message.cards = data.titles || [];
        message.people = data.people || [];
        store.remaining = data.remaining ?? store.remaining;
        announce(message);
        return;
      case 'error':
        message.pending = false;
        message.status = 'failed';
        if (data.discard) message.reply = '';
        message.error = { message: data.message || t('Algo salió mal. Inténtalo de nuevo.') };
        return;
      default:
        return;
    }
    scheduleUpdate(message);
  }

  /* El servidor no aceptó el mensaje: límites, perfil, conversación llena… */
  function refused(message, status, data) {
    message.pending = false;
    message.status = 'failed';
    const reason = data.reason || '';
    let text = data.message || t('No pude enviar tu mensaje. Inténtalo de nuevo.');
    let action = null;

    if (status === 422) {
      text = data.errors?.message?.[0] || text;
    } else if (status === 409 && data.redirect) {
      store.pickProfile = data.redirect;
      text = t('Elige quién está viendo para conversar con Aladdín.');
      action = 'profiles';
    } else if (reason === 'full') {
      store.full = true;
      action = 'new';
    } else if (reason === 'guest_limit') {
      action = 'login';
      store.remaining = 0;
    } else if (reason === 'daily_limit') {
      store.remaining = 0;
    } else if (status === 429 && !reason) {
      text = t('Vas muy rápido. Espera unos segundos y vuelve a intentarlo.');
    } else if (status === 419) {
      text = t('Tu sesión caducó.');
      action = 'reload';
    } else if (reason === 'unavailable') {
      store.available = false;
    }

    message.error = { message: text, action };
  }

  async function startOver() {
    cancelDictation();
    if (store.controller) store.controller.abort();
    try {
      const response = await fetch(store.urls.conversation, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'X-CSRF-TOKEN': token(), 'X-Requested-With': 'XMLHttpRequest' }
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok) store.remaining = data.remaining ?? store.remaining;
    } catch (e) { /* se empieza de cero igualmente */ }
    store.messages = [];
    store.full = false;
    renderMessages();
    renderComposer();
    $('textarea')?.focus();
  }

  /* ---------- Eventos ---------- */
  function bind(shadow) {
    shadow.querySelector('.launcher').addEventListener('click', () => (store.open ? close() : open()));
    /* El scroll no burbujea: en captura llega el de la lista y el de cada carrusel */
    shadow.addEventListener('scroll', rememberScroll, { capture: true, passive: true });

    shadow.addEventListener('click', event => {
      const link = event.target.closest('a[data-nav]');
      if (link) {
        /* Ctrl/Cmd, Mayús o la rueda abren donde diga el navegador */
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (MOBILE.matches) close({ restoreFocus: false });
        navigate(link.getAttribute('href'));
        return;
      }

      const action = event.target.closest('[data-action]');
      switch (action?.dataset.action) {
        case 'close': close(); break;
        case 'new': startOver(); break;
        case 'suggest': send(action.dataset.text); break;
        case 'login': navigate(store.urls.login); break;
        case 'profiles': navigate(store.pickProfile || store.urls.profiles); break;
        case 'reload': load(true); renderMessages(); break;
        case 'reload-page': window.location.reload(); break;
        case 'greeting-open': open(); break;
        case 'greeting-close': hideGreeting(); break;
        case 'dictate':
          if (store.dictation.recognition) store.dictation.recognition.stop();
          else startDictation();
          break;
      }
    });

    const form = shadow.querySelector('.composer');
    const textarea = shadow.querySelector('textarea');
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (store.controller) store.controller.abort();
      else send(textarea.value);
    });
    textarea.addEventListener('input', () => { store.dictation.error = ''; autosize(); renderComposer(); });
    textarea.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if (!store.controller) send(textarea.value);
      }
    });
    shadow.addEventListener('keydown', event => {
      if (event.key === 'Escape' && store.open) {
        event.stopPropagation();
        close();
      } else if (event.key === 'Tab' && store.open && MOBILE.matches) {
        trapFocus(event);
      }
    });
  }

  /* A pantalla completa (móvil) el foco no sale del panel */
  function trapFocus(event) {
    const focusable = [...root().querySelectorAll('.panel button:not([disabled]), .panel textarea:not([disabled]), .panel a[href]')];
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = root().activeElement;
    if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  /* ---------- El elemento ---------- */
  function attach(host) {
    const shadow = host.shadowRoot;
    if (store.host === host && shadow?.querySelector('.panel')) {
      /* El mismo elemento, devuelto por Livewire tras navegar: se muestra u oculta según la página
         y luego se repone el scroll que el navegador olvidó al sacarlo del documento */
      syncPage();
      restoreScroll();
      return;
    }

    store.host = host;
    store.urls = { ...host.dataset };
    store.name = host.dataset.name || '';
    (shadow || host.attachShadow({ mode: 'open' })).innerHTML = skeleton();
    bind(host.shadowRoot);
    renderMessages();
    renderComposer();
    setUnread(store.unread);
    syncPage();
    /* Tras una recarga se vuelve a abrir si estaba abierto, salvo en móvil (pantalla completa) */
    if (store.open || (read(OPEN_KEY) === '1' && !MOBILE.matches)) {
      store.open = false;
      if (!host.hidden) open(false);
    }
  }

  class AladdinElement extends HTMLElement {
    connectedCallback() {
      /* Livewire conecta un instante la copia que trae la página nueva y, en el mismo paso
         síncrono, vuelve a poner el elemento de antes: tras esa microtarea el chat se queda
         con el que sigue en el documento (sin esperar a un frame, que no llega si la pestaña
         está oculta) */
      queueMicrotask(() => { if (this.isConnected) attach(this); });
    }
  }

  window.customElements.define('cf-aladdin', AladdinElement);
  document.addEventListener('livewire:navigated', syncPage);
  window.addEventListener('pagehide', cancelDictation);
  MOBILE.addEventListener?.('change', () => { if (store.open) { unlockScroll(); lockScroll(); } });
})();
