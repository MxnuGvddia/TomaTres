/* ==========================================================================
   CineFlix · CineFlix Party (qué es)
   La sala de ejemplo de la portada se anima con un guion parecido a una party
   de verdad: se copia el enlace, llegan los amigos, el anfitrión le da al play
   y la pausa y el salto llegan a todas las pantallas a la vez, con el chat
   sobre el video como en el reproductor. Solo corre con la sala a la vista y
   la pestaña visible; con movimiento reducido se queda en la escena fija que
   pinta la vista.
   ========================================================================== */
CF.page('party-landing', {
  init(ctx) {
    const t = (text, params) => window.CF.t(text, params);
    const { $, $$, esc, reduced } = CF.util;
    const demo = $('#partyDemo');
    if (!demo || reduced) return;

    const HOST = 'Ana';
    const NAMES = { ana: 'Ana', luis: 'Luis', maria: 'María' };
    /* La barra avanza este % por segundo de reproducción (rápido a propósito: en una película de verdad apenas se movería) */
    const RATE = 0.9;
    const START = 22;
    const END = 96;
    const SKIP = 4;
    const BUBBLE_MS = 5200;
    const FLASH_MS = 2300;
    const FADE_MS = 450;

    const screens = $$('[data-demo-screen]', demo);
    const bars = $$('[data-demo-progress]', demo);
    const states = $$('[data-demo-state]', demo);
    const flash = $('[data-demo-flash]', demo);
    const indicator = $('[data-demo-indicator]', demo);
    const bubbles = $('[data-demo-bubbles]', demo);
    const waiting = $('[data-demo-waiting]', demo);
    const copy = $('[data-demo-copy]', demo);

    let timers = [];
    let running = false;
    let playing = false;
    let progress = START;
    let frame = 0;
    let last = 0;
    let flashes = 0;

    const later = (fn, ms) => { timers.push(setTimeout(fn, ms)); };

    /* ------------------------------------------------ Lo que ve cada pantalla */
    function paint() {
      bars.forEach(bar => { bar.style.width = `${progress}%`; });
    }

    function tick(now) {
      if (!running || !playing) { frame = 0; return; }
      if (last) progress = Math.min(END, progress + ((now - last) / 1000) * RATE);
      last = now;
      paint();
      frame = requestAnimationFrame(tick);
    }

    /* Todas las pantallas a la vez: es lo que hace la sala */
    function setPlaying(on) {
      playing = on;
      screens.forEach(screen => screen.classList.toggle('is-playing', on));
      states.forEach(state => {
        state.classList.toggle('ph-play', on);
        state.classList.toggle('ph-pause', !on);
      });
      cancelAnimationFrame(frame);
      last = 0;
      if (on) frame = requestAnimationFrame(tick);
    }

    function pulse(html) {
      indicator.innerHTML = html;
      indicator.classList.remove('is-on');
      void indicator.offsetWidth;
      indicator.classList.add('is-on');
    }

    function notify(text) {
      const shown = ++flashes;
      flash.textContent = text;
      flash.classList.add('is-on');
      later(() => { if (shown === flashes) flash.classList.remove('is-on'); }, FLASH_MS);
    }

    function say(who, text) {
      const bubble = document.createElement('p');
      bubble.className = 'party-demo__bubble';
      bubble.innerHTML = `<b>${esc(NAMES[who])}</b> ${esc(text)}`;
      bubbles.appendChild(bubble);
      while (bubbles.children.length > 2) bubbles.firstElementChild.remove();
      later(() => bubble.classList.add('is-out'), BUBBLE_MS);
      later(() => bubble.remove(), BUBBLE_MS + 400);
    }

    function join(who) {
      $(`[data-demo-member="${who}"]`, demo)?.classList.add('is-in');
      $(`[data-demo-device="${who}"]`, demo)?.classList.add('is-in');
      notify(t(':name se unió a la sala', { name: NAMES[who] }));
    }

    function play(on) {
      setPlaying(on);
      pulse(`<i class="ph-fill ${on ? 'ph-play' : 'ph-pause'}"></i>`);
      notify(on ? t(':name le dio al play', { name: HOST }) : t(':name pausó para todos', { name: HOST }));
    }

    function skip() {
      progress = Math.min(END, progress + SKIP);
      demo.classList.add('is-jumping');
      paint();
      later(() => demo.classList.remove('is-jumping'), 400);
      pulse('<b>+10 s</b>');
      notify(t(':name adelantó :seconds s', { name: HOST, seconds: 10 }));
    }

    /* ------------------------------------------------------------------ Guion */
    /* Al empezar cada vuelta: solo el anfitrión, el video quieto y el enlace de invitación a la vista */
    function reset() {
      setPlaying(false);
      progress = START;
      paint();
      bubbles.replaceChildren();
      flash.classList.remove('is-on');
      indicator.classList.remove('is-on');
      $$('[data-demo-member]:not([data-demo-member="ana"]), [data-demo-device]', demo).forEach(el => el.classList.remove('is-in'));
      waiting.classList.add('is-on');
      copy.className = 'ph-bold ph-copy';
    }

    const SCRIPT = [
      [700, () => { copy.className = 'ph-bold ph-check'; notify(t('Invitación copiada al portapapeles')); }],
      [2300, () => join('luis')],
      [3700, () => join('maria')],
      [4600, () => waiting.classList.remove('is-on')],
      [5000, () => say('ana', `${t('¿Listos? Le doy al play')} 🍿`)],
      [6400, () => play(true)],
      [9200, () => say('luis', t('Esta escena es lo mejor'))],
      [11600, () => say('maria', t('Pausa, que voy por palomitas'))],
      [12800, () => play(false)],
      [15800, () => play(true)],
      [18400, () => skip()],
      [20600, () => say('luis', `${t('¡No me lo esperaba!')} 😮`)],
      [25000, () => restart()]
    ];

    function run() {
      reset();
      SCRIPT.forEach(([at, step]) => later(step, at));
    }

    /* Entre vuelta y vuelta la sala se funde: no salta de golpe a la escena inicial */
    function restart() {
      demo.classList.add('is-fading');
      later(() => {
        run();
        demo.classList.remove('is-fading');
      }, FADE_MS);
    }

    function start() {
      if (running) return;
      running = true;
      restart();
    }

    function stop() {
      if (!running) return;
      running = false;
      timers.forEach(clearTimeout);
      timers = [];
      cancelAnimationFrame(frame);
      demo.classList.remove('is-fading', 'is-jumping');
    }

    /* Fuera de la vista o con la pestaña oculta no gasta nada; al volver, empieza de nuevo */
    let inView = false;
    const sync = () => (inView && !document.hidden ? start() : stop());
    const observer = new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      sync();
    }, { threshold: 0.25 });
    observer.observe(demo);
    ctx.on(document, 'visibilitychange', sync);
    ctx.cleanup(() => {
      observer.disconnect();
      stop();
    });
  }
});
