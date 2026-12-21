/* ==========================================================================
   CineFlix · Utilidades (CF.util)
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const debounce = (fn, ms = 200) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
  const params = new URLSearchParams(location.search);
  const isTouch = matchMedia('(hover: none), (pointer: coarse)').matches;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const fmt = {
    rating: n => (n ? Number(n).toFixed(1) : '—'),
    /* Segundos → "1:02:03" o "4:05" */
    time(seconds) {
      const s = Math.max(0, Math.floor(seconds || 0));
      const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
      return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
    },
    initials: name => String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase()
  };

  /* Imagen con aparición suave y carga diferida */
  const img = (src, alt = '', { cls = '', eager = false } = {}) => src
    ? `<img class="fade ${cls}" src="${esc(src)}" alt="${esc(alt)}" ${eager ? 'fetchpriority="high"' : 'loading="lazy"'} decoding="async" onload="this.classList.add('is-loaded')" onerror="this.classList.add('is-loaded');this.style.visibility='hidden'">`
    : '';

  /* Carga un script externo una sola vez (hls.js, GLightbox…) */
  const loaded = {};
  const loadScript = src => (loaded[src] ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.dataset.navigateOnce = 'true';
    s.onload = resolve;
    s.onerror = () => { delete loaded[src]; reject(new Error(`No se pudo cargar ${src}`)); };
    document.head.appendChild(s);
  }));

  /* Parámetros de la URL actual (cambian con cada navegación SPA) */
  const query = () => new URLSearchParams(location.search);

  CF.util = { $, $$, esc, debounce, clamp, query, fmt, img, isTouch, reduced, loadScript };
})();
