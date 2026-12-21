/* ==========================================================================
   CineFlix · UI compartida y ciclo de vida de las páginas (navegación SPA)
   Livewire (wire:navigate) reemplaza el <body> en cada navegación:
   - los listeners del documento se registran una sola vez, aquí;
   - CF.boot() prepara la página nueva (livewire:navigated, también en la carga inicial);
   - CF.teardown() limpia la anterior (livewire:navigating).
   Cada página se registra con CF.page(nombre, { init(ctx), destroy(ctx) }).
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  const t = (text, params) => window.CF.t(text, params);
  const { $, $$, esc, img, isTouch, reduced, debounce, loadScript } = CF.util;
  const library = CF.library;
  const hasGsap = !!window.gsap;
  if (hasGsap && window.ScrollTrigger) gsap.registerPlugin(ScrollTrigger);
  if (hasGsap && window.Flip) gsap.registerPlugin(Flip);
  /* Si la pestaña estuvo en segundo plano, las animaciones terminan en lugar de quedar a medias */
  if (hasGsap) gsap.ticker.lagSmoothing(0);

  const pages = (CF.pages = CF.pages || {});
  CF.page = (names, module) => [].concat(names).forEach(name => { pages[name] = module; });
  const currentPage = () => document.body.dataset.page || '';

  /* ---------- Header: estado con scroll ----------
     En móvil se oculta al bajar y vuelve al subir. Se acumula el recorrido en cada
     dirección: los pasos cortos de la inercia o del rebote del final de la página
     no lo hacen subir y bajar (pestañear). */
  const HEADER_TRAVEL = 36;
  let lastY = 0;
  let headerTravel = 0;
  /* <html class="is-header-hidden">: los elementos fijos bajo el header (toolbar del
     catálogo, pestañas de la ficha) suben a ocupar su sitio */
  const setHeaderHidden = (h, hidden) => {
    h.classList.toggle('is-hidden', hidden);
    document.documentElement.classList.toggle('is-header-hidden', hidden);
  };
  function headerScroll() {
    const h = $('#cfHeader');
    if (!h) return;
    const max = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    const y = Math.min(Math.max(window.scrollY, 0), max);
    const delta = y - lastY;
    lastY = y;
    h.classList.toggle('is-scrolled', y > 24);
    if (window.innerWidth >= 1024 || y < 240 || $('.dropdown.is-open')) {
      setHeaderHidden(h, false);
      headerTravel = 0;
      return;
    }
    if (!delta) return;
    headerTravel = Math.sign(delta) === Math.sign(headerTravel) ? headerTravel + delta : delta;
    if (headerTravel > HEADER_TRAVEL) setHeaderHidden(h, true);
    else if (headerTravel < -HEADER_TRAVEL) setHeaderHidden(h, false);
  }

  /* ---------- Última página del sitio (no de cuenta) visitada en esta pestaña ----------
     La X del login vuelve aquí: nunca a una sección que pide sesión (/perfiles), que
     llevaría otra vez al login. */
  const RETURN_KEY = 'cf.returnTo';
  function rememberReturnPoint() {
    if (!document.body.hasAttribute('data-return-point')) return;
    try { sessionStorage.setItem(RETURN_KEY, location.pathname + location.search); } catch (e) { /* sin almacenamiento */ }
  }
  CF.returnPoint = () => { try { return sessionStorage.getItem(RETURN_KEY); } catch (e) { return null; } };

  /* ---------- Avisos encima del header (Sistema → Avisos) ----------
     Su altura va en --banner-h, que suman las páginas que dejan sitio al header. El
     que se cierra se guarda en una cookie (los últimos SiteBanners::REMEMBERED): la
     página siguiente ya viene sin él. */
  const BANNER_COOKIE = 'cf_banners_closed';
  const BANNERS_REMEMBERED = 20;
  let bannerObserver = null;
  const syncBannerHeight = () => {
    const box = $('[data-site-banners]');
    document.documentElement.style.setProperty('--banner-h', `${box ? box.offsetHeight : 0}px`);
  };
  const closedBanners = () => ((document.cookie.match(new RegExp(`(?:^|; )${BANNER_COOKIE}=([^;]*)`)) || [])[1] || '').split('-').filter(Boolean);
  function banners() {
    bannerObserver?.disconnect();
    bannerObserver = null;
    /* Una página precargada (wire:navigate.hover) o restaurada con Atrás puede traer uno ya cerrado */
    const closed = closedBanners();
    $$('[data-site-banner]').forEach(banner => {
      if (closed.includes(banner.dataset.siteBanner) && banner.querySelector('[data-site-banner-close]')) banner.remove();
    });
    const empty = $('[data-site-banners]:not(:has([data-site-banner]))');
    if (empty) empty.remove();
    syncBannerHeight();
    const box = $('[data-site-banners]');
    if (box && window.ResizeObserver) {
      bannerObserver = new ResizeObserver(syncBannerHeight);
      bannerObserver.observe(box);
    }
  }
  function closeBanner(banner) {
    const key = banner.dataset.siteBanner;
    const keys = closedBanners().filter(k => k !== key).concat(key).slice(-BANNERS_REMEMBERED);
    const secure = location.protocol === 'https:' ? '; secure' : '';
    document.cookie = `${BANNER_COOKIE}=${keys.join('-')}; path=/; max-age=31536000; samesite=lax${secure}`;
    const box = banner.parentElement;
    banner.remove();
    if (!box.children.length) box.remove();
    syncBannerHeight();
  }
  document.addEventListener('click', e => {
    const close = e.target.closest('[data-site-banner-close]');
    if (close) closeBanner(close.closest('[data-site-banner]'));
  });

  /* ---------- Dropdowns ---------- */
  const closeDropdowns = () => $$('.dropdown.is-open').forEach(d => { d.classList.remove('is-open'); $('[data-dropdown-trigger]', d)?.setAttribute('aria-expanded', 'false'); });
  /* Desplaza el panel lo justo para que no se salga de la pantalla (en móvil, un
     botón a media fila dejaría medio panel fuera) */
  const fitDropdown = dd => {
    const panel = $('.dropdown__panel', dd);
    if (!panel) return;
    panel.style.setProperty('--dropdown-shift', '0px');
    const box = panel.getBoundingClientRect();
    const margin = 12;
    const right = box.right - (document.documentElement.clientWidth - margin);
    const left = margin - box.left;
    panel.style.setProperty('--dropdown-shift', `${right > 0 ? -right : Math.max(left, 0)}px`);
  };
  function dropdowns() {
    document.addEventListener('click', e => {
      const trig = e.target.closest('[data-dropdown-trigger]');
      if (trig) {
        const dd = trig.closest('[data-dropdown]');
        const willOpen = !dd.classList.contains('is-open');
        closeDropdowns();
        if (willOpen) {
          dd.classList.add('is-open');
          trig.setAttribute('aria-expanded', 'true');
          fitDropdown(dd);
          if (hasGsap && !reduced) gsap.fromTo($$('.dropdown__panel > *', dd), { y: 8, opacity: 0 }, { y: 0, opacity: 1, stagger: 0.03, duration: 0.35, ease: 'power3.out' });
        }
        return;
      }
      if (!e.target.closest('.dropdown__panel') || e.target.closest('.dropdown__panel a, [data-dropdown-close]')) closeDropdowns();
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') closeDropdowns(); });
  }

  /* ---------- Toasts (sobreviven a la navegación: se mueven al body nuevo) ---------- */
  let toastHost;
  const host = () => {
    if (!toastHost) { toastHost = document.createElement('div'); toastHost.className = 'toasts'; toastHost.setAttribute('aria-live', 'polite'); }
    if (!toastHost.isConnected) document.body.appendChild(toastHost);
    return toastHost;
  };
  function toast(msg, icon = 'ph-check-circle', action) {
    const box = host();
    const item = document.createElement('div');
    item.className = 'toast';
    item.innerHTML = `<i class="ph-fill ${icon}"></i><span>${esc(msg)}</span>${action ? `<a href="${esc(action.href)}" data-navigate>${esc(action.label)}</a>` : ''}`;
    box.appendChild(item);
    while (box.children.length > 3) box.firstElementChild.remove();
    if (hasGsap) gsap.fromTo(item, { y: 24, opacity: 0, scale: 0.96 }, { y: 0, opacity: 1, scale: 1, duration: 0.45, ease: 'back.out(1.6)' });
    setTimeout(() => {
      if (hasGsap) gsap.to(item, { y: 12, opacity: 0, duration: 0.3, ease: 'power2.in', onComplete: () => item.remove() });
      else item.remove();
    }, action ? 4200 : 2800);
  }

  /* ---------- Bottom sheets ---------- */
  let overlay;
  const sheet = {
    open(id) {
      const s = document.getElementById(id);
      if (!s) return;
      if (!overlay) {
        overlay = document.createElement('div');
        overlay.className = 'overlay';
        overlay.addEventListener('click', () => sheet.close());
      }
      if (!overlay.isConnected) document.body.appendChild(overlay);
      overlay.classList.add('is-open');
      s.classList.add('is-open');
      s.setAttribute('aria-hidden', 'false');
      document.documentElement.style.overflow = 'hidden';
      ui.lenis?.stop();
      setTimeout(() => ($('[data-autofocus]', s) || $('input:not([type=hidden]), button:not([data-sheet-close])', s))?.focus({ preventScroll: true }), 300);
    },
    close() {
      $$('.sheet.is-open').forEach(s => { s.classList.remove('is-open'); s.style.transform = ''; s.setAttribute('aria-hidden', 'true'); });
      overlay?.classList.remove('is-open');
      document.documentElement.style.overflow = '';
      ui.lenis?.start();
    }
  };
  function sheetDrag() {
    let startY = 0, dy = 0, s = null;
    document.addEventListener('touchstart', e => {
      const grip = e.target.closest('.sheet__grip, .sheet__head');
      if (!grip || window.innerWidth >= 768) return;
      s = grip.closest('.sheet'); startY = e.touches[0].clientY; dy = 0; s.style.transition = 'none';
    }, { passive: true });
    document.addEventListener('touchmove', e => {
      if (!s) return;
      dy = Math.max(0, e.touches[0].clientY - startY);
      s.style.transform = `translateY(${dy}px)`;
    }, { passive: true });
    document.addEventListener('touchend', () => {
      if (!s) return;
      s.style.transition = '';
      if (dy > 110) sheet.close(); else s.style.transform = '';
      s = null;
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('.sheet.is-open')) sheet.close(); });
  }

  /* ---------- Estado de botones (Mi lista, recordatorios, seguir) ---------- */
  function sync(root = document) {
    $$('[data-list-toggle]', root).forEach(b => {
      const on = library.hasList(b.dataset.listToggle);
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on);
      b.setAttribute('aria-label', on ? t('Quitar de Mi lista') : t('Agregar a Mi lista'));
      const label = $('.js-list-label', b);
      if (label) label.textContent = on ? t('En Mi lista') : t('Mi lista');
    });
    $$('[data-remind]', root).forEach(b => {
      const on = library.hasReminder(b.dataset.remind);
      b.classList.toggle('is-on', on);
      const label = $('.js-remind-label', b);
      if (label) label.textContent = on ? t('Recordatorio activo') : t('Recordarme');
      const ic = $('i', b);
      if (ic) ic.className = on ? 'ph-fill ph-bell-ringing' : 'ph-bold ph-bell';
    });
    $$('[data-follow]', root).forEach(b => {
      const on = library.follows(b.dataset.follow);
      b.innerHTML = `<i class="ph-bold ${on ? 'ph-check' : 'ph-plus'}"></i><span>${esc(on ? t('Siguiendo') : t('Seguir'))}</span>`;
    });
  }

  const pop = el => { if (hasGsap && !reduced) gsap.fromTo(el, { scale: 0.75 }, { scale: 1, duration: 0.5, ease: 'back.out(3)' }); };

  /* Un episodio marcado como visto, o ya no, en todos los sitios donde sale (la ficha y el panel «Episodios»
     del reproductor): el botón, la barra de progreso (entera o ninguna) y lo visto que lee «Descargar los siguientes 3» */
  function paintWatched(key, watched) {
    $$(`[data-episode-watched="${key}"]`).forEach(button => {
      button.classList.toggle('is-watched', watched);
      const label = watched ? button.dataset.unmarkLabel : button.dataset.markLabel;
      button.setAttribute('aria-label', label);
      button.title = label;
      const item = button.closest('.episode-item, .vp-episode-row');
      const media = item?.querySelector('.episode__media, .vp-episode__media');
      if (media) {
        let bar = media.querySelector('.progress');
        if (watched && !bar) { media.insertAdjacentHTML('beforeend', '<span class="progress"><span></span></span>'); bar = media.querySelector('.progress'); }
        if (watched) bar.firstElementChild.style.width = '100%';
        else bar?.remove();
      }
      const download = item?.querySelector('.episode__download');
      if (download) download.dataset.fraction = watched ? '1' : '0';
    });
  }
  const updateRails = () => $$('.rail.swiper-initialized').forEach(r => r.swiper?.update());

  /* ---------- Acciones delegadas ---------- */
  function actions() {
    document.addEventListener('click', async e => {
      const el = e.target.closest('[data-trailer],[data-list-toggle],[data-share],[data-remind],[data-follow],[data-sheet-open],[data-sheet-close],[data-continue-remove],[data-episode-watched],[data-toast],[data-rate]');
      if (!el) return;
      const d = el.dataset;

      if ('trailer' in d) {
        e.preventDefault();
        CF.trailer.open(d.trailer, d.trailerTitle || '');
      } else if ('listToggle' in d) {
        e.preventDefault(); e.stopPropagation();
        pop(el);
        const res = await library.toggleList(d.listToggle);
        if (res) toast(res.message, res.on ? 'ph-check-circle' : 'ph-minus-circle', res.on ? { label: t('Ver lista'), href: window.CF_ROUTES.watchlist } : null);
      } else if ('share' in d) {
        e.preventDefault();
        const url = new URL(d.share || location.href, location.href).href;
        const title = d.shareTitle || document.title;
        try {
          if (navigator.share) await navigator.share({ title, url });
          else { await navigator.clipboard.writeText(url); toast(t('Enlace copiado al portapapeles'), 'ph-link'); }
        } catch (err) { /* compartir cancelado */ }
      } else if ('remind' in d) {
        e.preventDefault();
        const res = await library.toggleReminder(d.remind);
        if (res) toast(res.message, res.on ? 'ph-bell-ringing' : 'ph-bell-slash');
      } else if ('follow' in d) {
        e.preventDefault();
        const res = await library.toggleFollow(d.follow);
        if (res) { toast(res.message, res.on ? 'ph-user-check' : 'ph-user-minus'); pop(el); }
      } else if ('sheetOpen' in d) {
        e.preventDefault(); sheet.open(d.sheetOpen);
      } else if ('sheetClose' in d) {
        e.preventDefault(); sheet.close();
      } else if ('continueRemove' in d) {
        e.preventDefault();
        const card = el.closest('.card-continue');
        if (!(await library.dismissProgress(d.continueRemove))) return;
        const slide = card?.closest('.swiper-slide');
        const removeSlide = () => { slide?.remove(); updateRails(); };
        if (hasGsap && card) gsap.to(card, { opacity: 0, scale: 0.9, duration: 0.3, onComplete: removeSlide });
        else removeSlide();
        toast(t('Quitado de Continuar viendo'), 'ph-eye-slash');
      } else if ('episodeWatched' in d) {
        e.preventDefault(); e.stopPropagation();
        if (el.classList.contains('is-busy')) return;
        el.classList.add('is-busy');
        const res = await library.setEpisodeWatched(d.episodeWatched, !el.classList.contains('is-watched'));
        el.classList.remove('is-busy');
        if (!res) return;
        paintWatched(d.episodeWatched, res.watched);
        pop(el);
        toast(res.message, res.watched ? 'ph-check-circle' : 'ph-minus-circle');
      } else if ('rate' in d) {
        e.preventDefault();
        el.classList.toggle('is-on');
        const ic = $('i', el);
        if (ic) ic.className = el.classList.contains('is-on') ? 'ph-fill ph-thumbs-up' : 'ph-bold ph-thumbs-up';
        toast(el.classList.contains('is-on') ? t('¡Gracias! Mejoraremos tus recomendaciones') : t('Calificación eliminada'), 'ph-thumbs-up');
      } else if ('toast' in d) {
        e.preventDefault();
        toast(d.toast, 'ph-info');
      }
    });
    window.addEventListener('cf:store', ev => { if (['list', 'reminder', 'follow'].includes(ev.detail.type)) sync(); });
  }

  /* ---------- Formularios GET que se envían al cambiar (orden, filtros) ---------- */
  function autosubmit() {
    document.addEventListener('change', e => {
      const form = e.target.closest('form[data-autosubmit]');
      if (!form || e.target.matches('input[type=search], input[type=text]')) return;
      if (e.target.type === 'radio') {
        $$(`input[name="${e.target.name}"]`, form).forEach(r => r.closest('label')?.classList.toggle('is-active', r.checked));
      }
      form.requestSubmit ? form.requestSubmit() : form.submit();
    });
  }

  /* ---------- Navegación SPA de formularios GET y de enlaces data-navigate ----------
     Los enlaces con wire:navigate los gestiona Livewire. Las tarjetas usan data-navigate:
     se navega en el "click", que Swiper cancela cuando el usuario arrastra un riel. */
  const sameOrigin = url => url.origin === location.origin;
  function spaNavigation() {
    document.addEventListener('submit', e => {
      const form = e.target;
      if (e.defaultPrevented || !(form instanceof HTMLFormElement) || !window.Livewire?.navigate) return;
      if ((form.getAttribute('method') || 'get').toLowerCase() !== 'get' || (form.target && form.target !== '_self') || form.hasAttribute('data-native')) return;
      const url = new URL(form.action || location.href, location.href);
      if (!sameOrigin(url)) return;
      e.preventDefault();
      let data;
      try { data = new FormData(form, e.submitter); } catch (err) { data = new FormData(form); }
      url.search = '';
      for (const [key, value] of data) {
        if (typeof value === 'string' && value.trim() !== '') url.searchParams.append(key, value);
      }
      CF.navigate(url.pathname + url.search);
    });

    /* Las tarjetas llevan también wire:navigate.hover (precarga de Livewire al pasar el ratón):
       - fuera de un carrusel, Livewire navega solo (mousedown/mouseup) y marca el clic como
         gestionado (defaultPrevented): aquí no se hace nada;
       - dentro de un Swiper, Swiper cancela el pointerdown y Livewire nunca recibe el mousedown:
         se navega aquí en el clic, salvo que fuera un arrastre (allowClick = false).
       Livewire.navigate() reutiliza lo que se precargó al pasar el ratón. */
    document.addEventListener('click', e => {
      const a = e.target.closest('a[data-navigate]');
      if (!a || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const swiper = a.closest('.swiper')?.swiper;
      if (swiper ? !swiper.allowClick : e.defaultPrevented) return;
      if ((a.target && a.target !== '_self') || a.hasAttribute('download')) return;
      const url = new URL(a.href, location.href);
      if (!sameOrigin(url) || !window.Livewire?.navigate) return;
      if (url.pathname === location.pathname && url.search === location.search && url.hash) return;
      e.preventDefault();
      CF.navigate(url.href);
    });
  }

  /* ---------- Vista previa flotante (escritorio) ---------- */
  const preview = (() => {
    let pv, timer, hideTimer, current = null, anchor = null;
    const enabled = () => !isTouch && window.innerWidth >= 1024 && currentPage() !== 'watch';
    const el = () => {
      if (!pv) { pv = document.createElement('div'); pv.className = 'preview'; }
      if (!pv.isConnected) document.body.appendChild(pv);
      return pv;
    };

    const hide = (immediate = false) => {
      clearTimeout(timer);
      clearTimeout(hideTimer);
      if (!current || !pv) return;
      current = null;
      anchor = null;
      pv.classList.remove('is-open');
      if (immediate || !hasGsap) pv.style.opacity = 0;
      else gsap.to(pv, { opacity: 0, scale: 0.92, duration: 0.18, ease: 'power2.in' });
    };
    const show = card => {
      const d = card.dataset;
      const media = $('.card__media', card);
      if (!d.title || !media || !card.isConnected) return;
      const box = el();
      current = d.id; anchor = card;
      const play = d.upcoming === '1'
        ? `<a class="icon-btn icon-btn--play" href="${esc(d.url)}" wire:navigate.hover data-navigate aria-label="${esc(t('Próximamente: ver detalles'))}" title="${esc(t('Próximamente'))}"><i class="ph-fill ph-calendar-star"></i></a>`
        : `<a class="icon-btn icon-btn--play" href="${esc(d.watch)}" wire:navigate.hover data-navigate aria-label="${esc(t('Reproducir'))}"><i class="ph-fill ph-play"></i></a>`;
      box.innerHTML = `<div class="preview__media">${img(d.backdrop, d.title, { eager: true })}<h3 class="preview__title">${esc(d.title)}</h3></div>
        <div class="preview__body">
          <div class="preview__actions">
            ${play}
            <button class="icon-btn" type="button" data-list-toggle="${esc(d.id)}" aria-label="${esc(t('Mi lista'))}"><i class="ph-bold ph-plus ic-off"></i><i class="ph-bold ph-check ic-on"></i></button>
            <a class="icon-btn more" href="${esc(d.url)}" wire:navigate.hover data-navigate aria-label="${esc(t('Más información'))}"><i class="ph-bold ph-caret-down"></i></a>
          </div>
          <div class="preview__meta dot-sep"><span class="imdb"><b>IMDb</b>${esc(d.rating || '—')}</span>${d.meta ? `<span>${esc(d.meta)}</span>` : ''}</div>
          <p class="preview__genres">${esc(d.genres || '')}</p>
        </div>`;
      sync(box);
      const r = media.getBoundingClientRect();
      const w = Math.max(320, r.width * 1.9);
      box.style.width = w + 'px';
      const h = box.offsetHeight;
      let left = r.left + r.width / 2 - w / 2;
      left = Math.max(16, Math.min(window.innerWidth - w - 16, left));
      let top = r.top + r.height / 2 - h / 2;
      top = Math.max(80, Math.min(window.innerHeight - h - 16, top));
      box.style.left = left + 'px';
      box.style.top = top + 'px';
      box.classList.add('is-open');
      if (hasGsap) gsap.fromTo(box, { opacity: 0, scale: 0.75, y: 10 }, { opacity: 1, scale: 1, y: 0, duration: 0.32, ease: 'power3.out' });
      else box.style.opacity = 1;
    };

    function listen() {
      document.addEventListener('mouseover', e => {
        if (!enabled()) return;
        const card = e.target.closest('.card[data-title]');
        if (e.target.closest('.preview')) { clearTimeout(hideTimer); return; }
        if (!card) return;
        if (card === anchor && current) { clearTimeout(hideTimer); return; }
        clearTimeout(timer);
        timer = setTimeout(() => { hide(); show(card); }, 650);
      });
      document.addEventListener('mouseout', e => {
        if (!enabled()) return;
        const from = e.target.closest('.card[data-title], .preview');
        const to = e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('.card[data-title], .preview');
        if (from && from !== to && !(to && (to === anchor || to === pv))) {
          clearTimeout(timer);
          hideTimer = setTimeout(hide, 160);
        }
      });
      document.addEventListener('click', e => { if (e.target.closest('.preview a')) hide(true); });
      window.addEventListener('scroll', () => hide(), { passive: true });
    }

    return { listen, hide };
  })();

  /* ---------- Rieles (Swiper) ---------- */
  const gutter = () => {
    const g = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--gutter')) || 16;
    const maxw = 1680;
    return window.innerWidth > maxw ? (window.innerWidth - maxw) / 2 + Math.min(56, g) : Math.min(56, Math.max(16, window.innerWidth * 0.04));
  };
  function rails(root = document) {
    if (!window.Swiper) return;
    $$('.rail:not(.swiper-initialized)', root).forEach(el => {
      const section = el.closest('.section');
      const gap = parseFloat(getComputedStyle(el).getPropertyValue('--gap')) || 12;
      /* Un riel dentro de un contenedor (pestañas de la ficha) ya tiene su margen: sin sangría */
      const offset = el.classList.contains('rail--contained') ? () => 0 : gutter;
      new Swiper(el, {
        slidesPerView: 'auto',
        spaceBetween: gap,
        slidesOffsetBefore: offset(),
        slidesOffsetAfter: offset(),
        slidesPerGroupAuto: true,
        speed: 650,
        grabCursor: true,
        watchSlidesProgress: true,
        freeMode: isTouch ? { enabled: true, momentumRatio: 0.6, sticky: false } : false,
        mousewheel: { forceToAxis: true },
        navigation: section ? { prevEl: $('.js-prev', section), nextEl: $('.js-next', section) } : false,
        a11y: { prevSlideMessage: t('Anterior'), nextSlideMessage: t('Siguiente') },
        on: {
          beforeResize(s) {
            s.params.slidesOffsetBefore = offset();
            s.params.slidesOffsetAfter = offset();
            s.params.spaceBetween = parseFloat(getComputedStyle(s.el).getPropertyValue('--gap')) || 12;
          }
        }
      });
    });
  }

  /* ---------- Animaciones de aparición (en teléfonos y tablets el contenido ya está: se traban en gama baja) ---------- */
  function reveal(root = document) {
    if (!hasGsap || !window.ScrollTrigger || reduced || isTouch) return;
    const els = $$('[data-reveal]:not(.is-revealed)', root);
    if (!els.length) return;
    els.forEach(el => el.classList.add('is-revealed'));
    gsap.set(els, { opacity: 0, y: 34 });
    ScrollTrigger.batch(els, {
      start: 'top 92%',
      once: true,
      onEnter: batch => gsap.to(batch, { opacity: 1, y: 0, duration: 0.8, stagger: 0.08, ease: 'power3.out', overwrite: true })
    });
  }
  function stagger(selector, root = document, opts = {}) {
    if (!hasGsap || reduced) return;
    const els = typeof selector === 'string' ? $$(selector, root) : selector;
    if (!els.length) return;
    gsap.fromTo(els, { opacity: 0, y: 24, scale: 0.98 }, { opacity: 1, y: 0, scale: 1, duration: 0.6, stagger: 0.035, ease: 'power3.out', clearProps: 'transform', ...opts });
  }

  /* ---------- Indicadores animados (tabs / seg) ---------- */
  function indicator(container, activeSel, indSel) {
    if (!container) return;
    const ind = $(indSel, container);
    const act = $(activeSel, container);
    if (!ind || !act) return;
    ind.style.width = act.offsetWidth + 'px';
    ind.style.transform = `translateX(${act.offsetLeft}px)`;
  }
  const segIndicators = () => $$('.seg').forEach(seg => indicator(seg, '.is-active', '.seg__ind'));

  /* ---------- Anillo de puntuación ---------- */
  function animateRings(root = document) {
    $$('[data-ring]', root).forEach(el => {
      const fg = $('.ring__fg', el);
      const c = +fg.dataset.c, pct = +el.dataset.ring;
      if (hasGsap && !reduced) gsap.to(fg, { strokeDashoffset: c * (1 - pct), duration: 1.6, ease: 'power3.out', delay: 0.3 });
      else fg.style.strokeDashoffset = c * (1 - pct);
    });
  }

  /* ---------- Scroll infinito (catálogo y personas) ----------
     La página siguiente se pide sola al acercarse al final de la lista. Sin
     conexión o con un error del servidor se detiene y muestra «Cargar más»
     para reintentar a mano; si el reintento sale bien, vuelve a cargar sola.
     Devuelve una función que lo detiene (el catálogo repinta la lista). */
  const PRELOAD_MARGIN = '0px 0px 800px 0px';
  const MAX_EMPTY_PAGES = 3;  /* filtros que dejan páginas vacías: no encadenar pedidos sin fin */
  const LOAD_MORE_TEXT = {
    offline: t('Sin conexión a internet. Revisa tu conexión y vuelve a intentarlo.'),
    failed: t('No pudimos cargar más resultados.')
  };

  function infiniteScroll(box, grid, endpoint, ctx) {
    const button = box && $('button', box);
    const message = box && $('.load-more__msg', box);
    if (!button || !message || !grid || !endpoint) return () => {};
    let loading = false;
    let stopped = false;
    let emptyPages = 0;
    let observer = null;

    const show = (state, text = '') => {
      box.dataset.state = state;
      message.textContent = text;
      button.hidden = state !== 'manual';
    };
    const stop = () => { stopped = true; observer?.disconnect(); };
    /* observe() vuelve a avisar al momento si el final sigue a la vista (pantallas altas) */
    const watch = () => {
      if (stopped || !observer) return;
      observer.unobserve(box);
      observer.observe(box);
    };

    async function next() {
      if (loading || stopped) return;
      if (navigator.onLine === false) { show('manual', LOAD_MORE_TEXT.offline); return; }
      loading = true;
      show('loading');
      const url = new URL(endpoint, location.href);
      url.searchParams.set('page', box.dataset.nextPage);
      url.searchParams.set('partial', '1');
      let res, html;
      try {
        res = await CF.http.get(url);
        if (!res.ok) throw new Error(res.status);
        html = await res.text();
      } catch (err) {
        if (!stopped) show('manual', navigator.onLine === false ? LOAD_MORE_TEXT.offline : LOAD_MORE_TEXT.failed);
        return;
      } finally {
        loading = false;
      }
      if (stopped) return;

      /* Sin animación de entrada: se dispararía en pleno scroll y hace perder fotogramas */
      const before = grid.children.length;
      grid.insertAdjacentHTML('beforeend', html);
      const added = grid.children.length - before;
      sync(grid);
      if (res.headers.get('X-Has-More') !== '1') { stop(); box.remove(); return; }
      box.dataset.nextPage = res.headers.get('X-Next-Page');
      emptyPages = added ? 0 : emptyPages + 1;
      if (emptyPages >= MAX_EMPTY_PAGES) { emptyPages = 0; show('manual'); return; }
      show('idle');
      watch();
    }

    ctx.on(button, 'click', next);
    ctx.cleanup(stop);
    show('idle');
    if ('IntersectionObserver' in window) {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting) && box.dataset.state === 'idle') next();
      }, { rootMargin: PRELOAD_MARGIN });
      observer.observe(box);
    } else {
      show('manual');
    }
    return stop;
  }

  /* ---------- Atajos de teclado ---------- */
  function shortcuts() {
    document.addEventListener('keydown', e => {
      const page = currentPage();
      if (page === 'watch' || page.startsWith('admin')) return;
      /* composedPath: el campo puede estar dentro de un Shadow DOM (Aladdín), donde activeElement es su anfitrión */
      const typing = /input|textarea|select/i.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable
        || e.composedPath().some(el => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)));
      if ((e.key === '/' && !typing) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        if (page === 'search') { $('#q')?.focus(); return; }
        CF.navigate(window.CF_ROUTES.search);
      }
    });
  }

  /* ---------- Scroll suave (Lenis, solo escritorio) ----------
     Se recrea en cada página: Livewire reemplaza los atributos de <html>.
     La librería se descarga solo donde se usa: en teléfonos y tablets, nunca. */
  const NO_SMOOTH = ['watch', 'login', 'profiles'];
  const LENIS_URL = 'https://cdn.jsdelivr.net/npm/lenis@1.1.13/dist/lenis.min.js';
  let tickerBound = false;
  function smooth(page) {
    if (ui.lenis) { ui.lenis.destroy(); ui.lenis = null; }
    if (isTouch || reduced || NO_SMOOTH.includes(page)) return;
    if (!window.Lenis) {
      /* Si mientras se descarga ya se navegó a otra página, decide la nueva */
      const ctx = scope?.ctx;
      loadScript(LENIS_URL).then(() => { if (window.Lenis && scope?.ctx === ctx) smooth(page); }).catch(() => { /* scroll nativo */ });
      return;
    }
    ui.lenis = new Lenis({ lerp: 0.11, wheelMultiplier: 1, smoothWheel: true });
    if (window.ScrollTrigger) ui.lenis.on('scroll', () => ScrollTrigger.update());
    if (tickerBound) return;
    tickerBound = true;
    if (hasGsap) gsap.ticker.add(time => ui.lenis?.raf(time * 1000));
    else { const raf = time => { ui.lenis?.raf(time); requestAnimationFrame(raf); }; requestAnimationFrame(raf); }
  }

  /* ---------- Mensajes flash del servidor ---------- */
  function flash() {
    const f = window.CF_FLASH || {};
    if (f.toast) toast(f.toast, 'ph-check-circle');
    if (f.status) toast(f.status, 'ph-info');
    if (f.error) toast(f.error, 'ph-warning-circle');
  }

  /* ======================= Ciclo de vida de las páginas ======================= */
  let scope = null;
  let bootedBody = null;
  let restoring = false;

  function createScope(page) {
    const controller = new AbortController();
    const cleanups = [];
    const ctx = {
      page,
      restoring,
      signal: controller.signal,
      on(target, type, handler, options = {}) {
        if (!target) return;
        const opts = typeof options === 'boolean' ? { capture: options } : options;
        target.addEventListener(type, handler, { ...opts, signal: controller.signal });
      },
      cleanup(fn) { cleanups.push(fn); },
      timeout(fn, ms) { const id = setTimeout(fn, ms); cleanups.push(() => clearTimeout(id)); return id; }
    };
    return { ctx, controller, cleanups, animations: hasGsap ? gsap.context(() => {}) : null };
  }

  /* Ejecuta dentro del contexto de GSAP de la página (se revierte al salir) sin romper el resto si algo falla */
  function within(fn) {
    const run = () => { try { fn(); } catch (err) { console.error('[CineFlix]', err); } };
    scope?.animations ? scope.animations.add(run) : run();
  }

  /* Lo que a la página le falta en su idioma (sinopsis, biografía) se pide aquí, cuando alguien la ve: no al
     precargarla al pasar el ratón ni para los crawlers. Si falla, lo vuelve a pedir la próxima visita */
  function askForTranslations() {
    if (window.CF_TRANSLATE) CF.http.request('POST', window.CF_TRANSLATE).catch(() => {});
  }

  function boot() {
    if (document.body === bootedBody) return;
    if (scope) teardown();
    bootedBody = document.body;
    const page = currentPage();
    if (!restoring) { library.reload(); askForTranslations(); }
    scope = createScope(page);
    const { ctx } = scope;

    if (toastHost?.children.length) host();
    rememberReturnPoint();
    banners();
    lastY = window.scrollY;
    headerTravel = 0;
    headerScroll();
    smooth(page);
    within(() => { rails(); reveal(); segIndicators(); sync(); });
    if (document.fonts) document.fonts.ready.then(() => { if (scope?.ctx === ctx) segIndicators(); });
    const module = pages[page];
    if (module?.init) within(() => module.init(ctx));
    if (!restoring) flash();
    restoring = false;
  }

  function teardown() {
    if (!scope) return;
    const { ctx, controller, cleanups, animations } = scope;
    scope = null;
    bootedBody = null;
    try { pages[ctx.page]?.destroy?.(ctx); } catch (err) { console.error('[CineFlix]', err); }
    cleanups.reverse().forEach(fn => { try { fn(); } catch (err) { console.error('[CineFlix]', err); } });
    controller.abort();
    $$('.swiper-initialized').forEach(el => el.swiper?.destroy(true, true));
    animations?.revert();
    window.ScrollTrigger?.getAll().forEach(trigger => trigger.kill());
    preview.hide(true);
    closeDropdowns();
    sheet.close();
    CF.trailer?.close(true);
    if (ui.lenis) { ui.lenis.destroy(); ui.lenis = null; }
  }

  const ui = { toast, sheet, sync, rails, reveal, stagger, indicator, animateRings, infiniteScroll, lenis: null };
  CF.ui = ui;
  CF.boot = boot;
  CF.teardown = teardown;

  /* Listeners globales: una sola vez por documento */
  window.addEventListener('scroll', headerScroll, { passive: true });
  dropdowns();
  actions();
  autosubmit();
  sheetDrag();
  shortcuts();
  preview.listen();
  spaNavigation();
  /* ScrollTrigger se recalcula solo si cambió el ancho: en el teléfono, la barra del navegador cambia el alto al hacer scroll */
  let lastWidth = window.innerWidth;
  window.addEventListener('resize', debounce(() => {
    segIndicators();
    if (window.innerWidth === lastWidth) return;
    lastWidth = window.innerWidth;
    window.ScrollTrigger?.refresh();
  }, 200));

  document.addEventListener('livewire:navigate', e => { restoring = !!e.detail?.history; });
  document.addEventListener('livewire:navigating', teardown);
  document.addEventListener('livewire:navigated', boot);
  /* Páginas sin Livewire (p. ej. errores renderizados sin layout) */
  document.addEventListener('DOMContentLoaded', () => { if (!window.Livewire) boot(); });
})();
