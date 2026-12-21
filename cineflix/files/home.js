/* ==========================================================================
   CineFlix · Inicio (carrusel del hero; los rieles los inicializa ui.js)
   ========================================================================== */
CF.page('home', {
  init(ctx) {
    const { $, $$, reduced } = CF.util;
    const hero = $('.hero__swiper');
    if (!hero || !window.Swiper) return;

    const animateSlide = slide => {
      if (!window.gsap || reduced || !slide) return;
      const parts = $$('.hero-slide__badges, .hero-slide__title, .hero-slide__original, .hero-slide__meta, .hero-slide__plot, .hero-slide__actions', slide);
      gsap.fromTo(parts, { y: 28, opacity: 0 }, { y: 0, opacity: 1, duration: 0.9, stagger: 0.08, ease: 'power3.out', delay: 0.15 });
    };

    const slides = $$('#heroSlides .hero-slide').length;
    const heroSwiper = new Swiper(hero, {
      effect: 'fade',
      fadeEffect: { crossFade: true },
      speed: 900,
      loop: slides > 1,
      autoplay: slides > 1 ? { delay: 7000, disableOnInteraction: false, pauseOnMouseEnter: true } : false,
      keyboard: { enabled: true },
      on: {
        init(s) { animateSlide(s.slides[s.activeIndex]); },
        slideChangeTransitionStart(s) {
          const i = s.realIndex;
          $$('#heroThumbs .hero-thumb').forEach((b, k) => { b.classList.toggle('is-active', k === i); $('.hero-thumb__bar span', b).style.width = k < i ? '100%' : '0%'; });
          $$('#heroDots button').forEach((b, k) => b.classList.toggle('is-active', k === i));
          animateSlide(s.slides[s.activeIndex]);
        },
        autoplayTimeLeft(s, time, progress) {
          const bar = $(`#heroThumbs .hero-thumb[data-go="${s.realIndex}"] .hero-thumb__bar span`);
          if (bar) bar.style.width = `${(1 - progress) * 100}%`;
        }
      }
    });

    ctx.on(document, 'click', e => {
      const go = e.target.closest('[data-go]');
      if (go) heroSwiper.slideToLoop(+go.dataset.go);
    });

    /* Con la pregunta de "Próximamente" abierta el carrusel espera (en móvil no hay
       mouseenter que lo pause). ui.js abre y cierra los desplegables antes. */
    let heldByDropdown = false;
    const holdForDropdown = () => {
      const open = Boolean($('.dropdown.is-open', hero));
      const autoplay = heroSwiper.autoplay;
      if (open && !heldByDropdown && autoplay?.running && !autoplay.paused) {
        heldByDropdown = true;
        autoplay.pause();
      } else if (!open && heldByDropdown) {
        heldByDropdown = false;
        autoplay.resume();
      }
    };
    ctx.on(document, 'click', holdForDropdown);
    ctx.on(document, 'keydown', e => { if (e.key === 'Escape') holdForDropdown(); });
  }
});
