/* ==========================================================================
   CineFlix · Mi lista (quitar títulos con animación)
   ========================================================================== */
CF.page('mylist', {
  init(ctx) {
    const t = (text, params) => window.CF.t(text, params);
    const { $, $$, reduced, query } = CF.util;
    const ui = CF.ui;
    const grid = $('#listGrid');
    if (!grid) return;

    const updateCount = () => {
      const total = $$('.card', grid).length;
      const count = $('#listCount');
      if (count && !query().get('tipo')) {
        count.innerHTML = t('<b>:count</b> título guardado|<b>:count</b> títulos guardados', { count: total });
      }
      $('#listEmpty').hidden = total > 0;
    };

    ctx.on(grid, 'click', async e => {
      const b = e.target.closest('[data-list-remove]');
      if (!b) return;
      e.preventDefault();
      e.stopPropagation();
      const card = b.closest('.card');
      const res = await CF.library.toggleList(b.dataset.listRemove);
      if (!res || res.on || !card.isConnected) return;
      ui.toast(t('Quitado de Mi lista'), 'ph-minus-circle');
      if (window.gsap && window.Flip && !reduced) {
        gsap.to(card, {
          opacity: 0, scale: 0.8, duration: 0.3, ease: 'power2.in', onComplete: () => {
            const st = Flip.getState($$('.card', grid));
            card.remove();
            Flip.from(st, { duration: 0.5, ease: 'power3.inOut' });
            updateCount();
          }
        });
      } else {
        card.remove();
        updateCount();
      }
    });

    ui.stagger($$('.card', grid));
  }
});
