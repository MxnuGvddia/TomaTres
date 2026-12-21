/* ==========================================================================
   CineFlix · Sugerencia de crear cuenta
   Cada 10 reproducciones que un invitado empieza con un «Reproducir» del sitio
   (10, 20, 30…), antes de abrir el reproductor sale una ventana que lo invita a
   crear una cuenta; «Ahora no» sigue al video. Se cuentan en este navegador.
   - Livewire avisa con livewire:navigate (cancelable) antes de cada navegación,
     venga de un enlace wire:navigate o de CF.navigate: un solo punto para todos
     los botones, también los de los carruseles y la vista previa.
   - Solo los invitados tienen la ventana (partials/signup-prompt), y el
     reproductor no la lleva: el episodio siguiente y el autoplay no cuentan.
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  const PLAYS_KEY = 'cf.plays';
  const EVERY = 10;
  /* Las rutas watch.movie y watch.episode, con o sin prefijo de idioma */
  const PLAYER_PATH = /^\/(?:[a-z]{2}\/)?ver\/(?:pelicula|serie)\//;

  const plays = () => { try { return Number(localStorage.getItem(PLAYS_KEY)) || 0; } catch (e) { return 0; } };
  const savePlays = count => { try { localStorage.setItem(PLAYS_KEY, String(count)); } catch (e) { /* sin almacenamiento */ } };

  /* El video al que sigue «Ahora no»: esa navegación ya se contó */
  let counted = null;

  function offer(prompt, url, count) {
    const next = encodeURIComponent(url.pathname + url.search);
    const login = window.CF_ROUTES.login;
    prompt.querySelector('[data-plays]').textContent = count;
    prompt.querySelector('#signupPromptGo').href = `${login}?registro=1&next=${next}`;
    prompt.querySelector('#signupPromptLogin').href = `${login}?next=${next}`;
    prompt.querySelector('#signupPromptSkip').onclick = () => {
      counted = url.href;
      CF.ui.sheet.close();
      CF.navigate(url.href);
    };
    CF.ui.sheet.open(prompt.id);
  }

  document.addEventListener('livewire:navigate', event => {
    const { url, history } = event.detail || {};
    const prompt = document.getElementById('signupPrompt');
    if (!prompt || history || !url || !PLAYER_PATH.test(url.pathname)) return;
    if (counted === url.href) { counted = null; return; }

    const count = plays() + 1;
    savePlays(count);
    if (count % EVERY !== 0) return;

    event.preventDefault();
    offer(prompt, url, count);
  });
})();
