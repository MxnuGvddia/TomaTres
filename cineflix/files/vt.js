/* CineFlix · Transiciones entre páginas (View Transitions): evita promesas rechazadas sin manejar cuando el navegador omite una transición. */
(function () {
  var quiet = function (vt) {
    if (!vt) return;
    ['ready', 'finished', 'updateCallbackDone'].forEach(function (k) { if (vt[k] && vt[k].catch) vt[k].catch(function () {}); });
  };
  window.addEventListener('pageswap', function (e) { quiet(e.viewTransition); });
  window.addEventListener('pagereveal', function (e) { quiet(e.viewTransition); });
})();
