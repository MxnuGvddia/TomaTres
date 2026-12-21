/* ==========================================================================
   CineFlix · Modal de tráiler (YouTube de TMDB) con la estética del reproductor
   Abre una entrada en el historial para que "Atrás" lo cierre. Ese paso por el
   historial no es una navegación: se cancela el evento de Livewire para que no
   restaure la página ni mueva el scroll.
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  const t = (text, params) => window.CF.t(text, params);
  const { $, esc } = CF.util;

  let el, frame, pushed = false, ignoreHistoryUntil = 0;

  function build() {
    el = document.createElement('div');
    el.className = 'player';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', t('Tráiler'));
    el.innerHTML = `
      <div class="player__bar">
        <button class="icon-btn icon-btn--glass" type="button" data-trailer-close aria-label="${esc(t('Cerrar tráiler'))}"><i class="ph-bold ph-arrow-left"></i></button>
        <div class="player__heading"><h3></h3><p>${esc(t('Tráiler'))}</p></div>
      </div>
      <div class="player__stage">
        <div class="player__frame"><div class="player__loader"><span class="spinner"></span><span>${esc(t('Cargando tráiler…'))}</span></div></div>
      </div>
      <div class="player__foot"><span class="player__source"><i class="ph ph-youtube-logo"></i><span>${esc(t('YouTube · vía TMDB'))}</span></span></div>`;
    frame = $('.player__frame', el);

    el.addEventListener('click', e => {
      if (e.target.closest('[data-trailer-close]') || e.target.matches('.player, .player__stage, .player__bar, .player__foot')) close();
    });
  }

  const isOpen = () => !!el?.classList.contains('is-open');

  function open(key, title = '') {
    if (!key) return;
    if (!el) build();
    if (!el.isConnected) document.body.appendChild(el);
    $('.player__heading h3', el).textContent = title;
    frame.querySelectorAll('iframe').forEach(n => n.remove());
    const loader = $('.player__loader', frame);
    loader.hidden = false;

    const ifr = document.createElement('iframe');
    ifr.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(key)}?autoplay=1&rel=0&modestbranding=1&hl=${encodeURIComponent(CF.lang)}`;
    ifr.title = t('Tráiler · :title', { title: esc(title) });
    ifr.allow = 'autoplay; fullscreen; encrypted-media; picture-in-picture';
    ifr.allowFullscreen = true;
    ifr.referrerPolicy = 'strict-origin-when-cross-origin';
    ifr.addEventListener('load', () => { loader.hidden = true; });
    frame.appendChild(ifr);

    el.classList.add('is-open');
    document.documentElement.style.overflow = 'hidden';
    CF.ui?.lenis?.stop();
    if (!pushed) { history.pushState({ cfTrailer: 1 }, ''); pushed = true; }
  }

  /* fromHistory: ya se volvió atrás (botón del navegador) o se está saliendo de la página */
  function close(fromHistory = false) {
    if (!el || !isOpen()) return;
    el.classList.remove('is-open');
    frame.querySelectorAll('iframe').forEach(n => { n.src = 'about:blank'; n.remove(); });
    document.documentElement.style.overflow = '';
    CF.ui?.lenis?.start();
    if (pushed) {
      pushed = false;
      if (!fromHistory) { ignoreHistoryUntil = Date.now() + 1000; history.back(); }
    }
  }

  document.addEventListener('keydown', e => { if (e.key === 'Escape' && isOpen()) close(); });
  window.addEventListener('popstate', () => {
    if (!isOpen()) return;
    pushed = false;
    ignoreHistoryUntil = Date.now() + 1000;
    close(true);
  });
  document.addEventListener('livewire:navigate', e => {
    if (!e.detail?.history || Date.now() > ignoreHistoryUntil) return;
    ignoreHistoryUntil = 0;
    e.preventDefault();
  });

  CF.trailer = { open, close };
})();
