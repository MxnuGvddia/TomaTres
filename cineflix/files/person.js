/* ==========================================================================
   CineFlix · Detalle de persona (biografía expandible)
   ========================================================================== */
CF.page('person', {
  init(ctx) {
    const t = (text, params) => window.CF.t(text, params);
    const { $, reduced } = CF.util;

    const bio = $('#bio');
    if (bio) {
      const text = $('.bio__text', bio);
      const toggle = $('#bioToggle');
      requestAnimationFrame(() => {
        if (text.scrollHeight <= text.clientHeight + 24) { bio.classList.remove('is-clamped'); toggle.hidden = true; }
      });
      ctx.on(toggle, 'click', () => {
        const open = bio.classList.contains('is-clamped');
        const from = text.offsetHeight;
        bio.classList.toggle('is-clamped', !open);
        toggle.setAttribute('aria-expanded', open);
        $('span', toggle).textContent = open ? t('Leer menos') : t('Leer más');
        if (window.gsap && !reduced) {
          const to = text.offsetHeight;
          gsap.fromTo(text, { height: from }, { height: to, duration: 0.6, ease: 'power3.inOut', clearProps: 'height', onComplete: () => window.ScrollTrigger && ScrollTrigger.refresh() });
        }
      });
    }

    if (window.gsap && !reduced) gsap.from('.person-photo, .person-hero__inner > div:last-child > *', { y: 30, opacity: 0, duration: 0.9, stagger: 0.07, ease: 'power3.out' });
  }
});
