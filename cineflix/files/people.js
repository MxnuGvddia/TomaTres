/* ==========================================================================
   CineFlix · Directorio de personas
   ========================================================================== */
CF.page('people', {
  init(ctx) {
    const { $, $$ } = CF.util;
    const root = $('[data-people]');
    if (!root) return;

    CF.ui.infiniteScroll($('#loadMore'), $('#peopleGrid'), root.dataset.endpoint, ctx);
    CF.ui.stagger($$('.people-item', root).slice(0, 24));
  }
});
