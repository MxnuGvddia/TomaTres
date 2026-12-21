/* ==========================================================================
   CineFlix · Guía de CineFlix Party (CF.partyGuide)
   La primera vez que alguien está en una sala (en este dispositivo), un
   recorrido por el reproductor: qué es cada cosa y cómo funciona, resaltando
   cada parte. Se repite con el botón «?» del panel. Va dentro del reproductor,
   así que también sirve en pantalla completa. party.js la ofrece y la para.
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  const t = (text, params) => window.CF.t(text, params);

  const DONE_KEY = 'cf.partyGuide';
  /* Que la sala y el video se asienten antes de taparlos */
  const START_DELAY_MS = 1500;
  const RETRY_MS = 2000;
  /* Lo que tarda el panel en abrirse (su transición) */
  const PANEL_MS = 380;
  const GAP = 12;
  const PAD = 6;

  const store = {
    get: key => { try { return localStorage.getItem(key); } catch (e) { return null; } },
    set: (key, value) => { try { localStorage.setItem(key, value); } catch (e) { /* sin almacenamiento */ } }
  };

  let guide = null;           /* { root, spot, card, …, steps, index, current, off: [] } */
  let offerTimer = 0;
  let offered = false;        /* ya se ofreció en este reproductor */

  const shown = el => !!el && el.getClientRects().length > 0;

  /* Los pasos, según quién es (anfitrión o invitado) y si está en la voz */
  function buildSteps() {
    const host = !!CF.party?.isHost();
    const inVoice = !!CF.partyVoice?.active();
    return [
      {
        title: t('Bienvenido a CineFlix Party'),
        text: host
          ? t('Tus amigos ven lo mismo que tú, al mismo tiempo: cuando pausas, adelantas o cambias de episodio, la sala te sigue. Te mostramos dónde está cada cosa.')
          : t('Ves lo mismo que el anfitrión, al mismo tiempo: cuando pausa, adelanta o cambia de episodio, tu reproductor lo sigue. Te mostramos dónde está cada cosa.')
      },
      {
        target: '#vpPartyBtn',
        title: t('El panel de la sala'),
        text: t('Este botón abre y cierra el panel. Si llegan mensajes con el panel cerrado, el número te avisa.'),
        /* En un teléfono en vertical el botón está dentro de Ajustes */
        fallback: '#vpSettings',
        fallbackText: t('En el teléfono, el panel de la sala se abre desde Ajustes → CineFlix Party.')
      },
      {
        target: '.vp-party__invite',
        title: t('Invita a tus amigos'),
        text: t('Copia o comparte este enlace. Quien lo abra entra a la sala; solo necesita una cuenta de CineFlix.')
      },
      {
        target: '#vpVoice',
        title: t('Habla por voz'),
        text: t('Entra a la voz para hablar mientras ven el título. Si el anfitrión está en la voz, entras automáticamente, con el micrófono silenciado. Usa audífonos para que no se oiga la película.')
      },
      inVoice && {
        target: '#vpVoiceDock',
        title: t('Tu micrófono'),
        text: t('Actívalo o silencialo aquí o con la tecla V. Debajo está el modo pulsar para hablar: solo se te oye mientras mantienes pulsado el micrófono o la tecla V.'),
        /* En un teléfono en vertical con el panel abierto, el de la barra de voz (el modo también queda debajo) */
        fallback: '#vpVoiceMic'
      },
      !inVoice && {
        title: t('Tu micrófono'),
        text: t('Dentro de la voz, el micrófono aparece a la derecha del video: actívalo o silencialo ahí o con la tecla V. Con el modo pulsar para hablar, solo se te oye mientras lo mantienes pulsado.')
      },
      {
        target: '[data-party-panel="chat"]',
        tab: 'chat',
        title: t('Chat'),
        text: t('Escribe a la sala. Con el panel cerrado, los mensajes nuevos aparecen sobre el video, abajo a la derecha; tócalos para abrir el chat.')
      },
      {
        target: '[data-party-panel="people"]',
        tab: 'people',
        title: host ? t('Personas y permisos') : t('Personas'),
        text: host
          ? t('Quién está en la sala y en la voz. Con los botones de cada persona le das o le quitas permisos (reproducción, servidor e idioma, episodio, chat y voz), la haces anfitrión o la expulsas.')
          : t('Quién está en la sala y quién está en la voz. El anfitrión decide qué puede hacer cada uno: si algo no te deja, es que no tienes su permiso.')
      },
      {
        target: '.vp-party__foot',
        tab: 'chat',
        title: host ? t('Salir o cerrar la sala') : t('Salir de la sala'),
        text: host
          ? t('Si sales, el rol de anfitrión pasa a otra persona. «Cerrar la sala» la termina para todos.')
          : t('Puedes salir cuando quieras y seguir viendo por tu cuenta.')
      },
      {
        target: '#vpPartyGuide',
        title: t('¡Listo!'),
        text: t('Puedes volver a ver esta guía cuando quieras con este botón.')
      }
    ].filter(Boolean).filter(available);
  }

  /* Un paso con un sitio que no está a la vista se salta (el de una pestaña del panel aparece al cambiar a ella) */
  function available(step) {
    if (!step.target) return true;
    const el = document.querySelector(step.target);
    if (step.tab) return !!el;
    return shown(el) || shown(step.fallback && document.querySelector(step.fallback));
  }

  /* ---------------------------------------------------------------- Ofrecer */
  /* party.js la ofrece cada vez que pinta la sala: se abre una vez, si en este dispositivo no se vio */
  function offer() {
    if (guide || offered || store.get(DONE_KEY) === '1' || !document.getElementById('vpGuide')) return;
    offered = true;
    clearTimeout(offerTimer);
    offerTimer = setTimeout(function tryStart() {
      if (!CF.party?.code || !document.getElementById('vpGuide')) { offered = false; return; }
      /* No encima de un anuncio de video ni con la pestaña oculta */
      if (document.hidden || document.querySelector('.vp.is-vast')) { offerTimer = setTimeout(tryStart, RETRY_MS); return; }
      start();
    }, START_DELAY_MS);
  }

  /* ---------------------------------------------------------------- Recorrido */
  function start() {
    clearTimeout(offerTimer);
    const root = document.getElementById('vpGuide');
    if (guide || !root || !CF.party?.code) return;
    offered = true;
    const $ = id => document.getElementById(id);
    guide = {
      root,
      spot: root.querySelector('.vp-guide__spot'),
      card: root.querySelector('.vp-guide__card'),
      step: $('vpGuideStep'),
      title: $('vpGuideTitle'),
      text: $('vpGuideText'),
      back: root.querySelector('[data-guide="back"]'),
      next: root.querySelector('[data-guide="next"]'),
      nextLabel: root.querySelector('[data-guide-next]'),
      steps: [],
      index: 0,
      current: null,
      off: []
    };
    const on = (target, type, handler) => {
      target.addEventListener(type, handler);
      guide.off.push(() => target.removeEventListener(type, handler));
    };
    on(root, 'click', onClick);
    on(root, 'keydown', onKey);
    on(window, 'resize', place);
    on(document, 'fullscreenchange', () => setTimeout(place, 60));
    root.tabIndex = -1;
    root.hidden = false;
    root.classList.add('is-preparing');

    const wasOpen = CF.party.panelOpen();
    CF.party.openPanel();
    setTimeout(() => {
      if (!guide) return;
      guide.steps = buildSteps();
      root.classList.remove('is-preparing');
      show(0);
    }, wasOpen ? 0 : PANEL_MS);
  }

  function show(index) {
    const step = guide.steps[index];
    guide.index = index;
    if (step.tab) CF.party.showTab(step.tab);
    const target = step.target ? document.querySelector(step.target) : null;
    const useFallback = !!step.target && !shown(target) && !!step.fallback;
    guide.current = useFallback ? document.querySelector(step.fallback) : target;
    if (guide.current && !shown(guide.current)) guide.current = null;

    guide.step.textContent = t(':current de :total', { current: index + 1, total: guide.steps.length });
    guide.title.textContent = step.title;
    guide.text.textContent = useFallback ? step.fallbackText || step.text : step.text;
    guide.back.hidden = index === 0;
    guide.nextLabel.textContent = index === guide.steps.length - 1 ? t('Terminar') : t('Siguiente');
    place();
    /* Cambiar de pestaña mueve el panel: se vuelve a medir */
    setTimeout(place, 60);
    guide.next.focus({ preventScroll: true });
  }

  function go(delta) {
    if (!guide) return;
    const index = guide.index + delta;
    if (index >= guide.steps.length) return finish();
    if (index >= 0) show(index);
  }

  /* El resaltado sobre lo que se explica y la tarjeta donde haya sitio: debajo, encima, a un lado o, si no cabe, abajo */
  function place() {
    if (!guide || guide.root.classList.contains('is-preparing')) return;
    const frame = guide.root.getBoundingClientRect();
    const card = guide.card;
    const width = card.offsetWidth;
    const height = card.offsetHeight;
    const target = guide.current;
    guide.root.classList.toggle('is-centered', !target);

    let left = (frame.width - width) / 2;
    let top = (frame.height - height) / 2;
    if (target) {
      const rect = target.getBoundingClientRect();
      const box = {
        left: Math.max(2, rect.left - frame.left - PAD),
        top: Math.max(2, rect.top - frame.top - PAD)
      };
      box.right = Math.min(frame.width - 2, rect.right - frame.left + PAD);
      box.bottom = Math.min(frame.height - 2, rect.bottom - frame.top + PAD);
      Object.assign(guide.spot.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.right - box.left}px`, height: `${box.bottom - box.top}px` });

      const centerX = (box.left + box.right) / 2 - width / 2;
      const centerY = (box.top + box.bottom) / 2 - height / 2;
      if (frame.height - box.bottom - GAP >= height + GAP) { top = box.bottom + GAP; left = centerX; }
      else if (box.top - GAP >= height + GAP) { top = box.top - GAP - height; left = centerX; }
      else if (box.left - GAP >= width + GAP) { left = box.left - GAP - width; top = centerY; }
      else if (frame.width - box.right - GAP >= width + GAP) { left = box.right + GAP; top = centerY; }
      else { top = frame.height - height - GAP; left = (frame.width - width) / 2; }
    } else {
      Object.assign(guide.spot.style, { left: '50%', top: '50%', width: '0px', height: '0px' });
    }
    card.style.left = `${Math.round(Math.min(Math.max(GAP, left), frame.width - width - GAP))}px`;
    card.style.top = `${Math.round(Math.min(Math.max(GAP, top), frame.height - height - GAP))}px`;
  }

  function onClick(e) {
    /* Nada de lo de debajo recibe el toque: ni el video (pausa) ni los controles */
    e.stopPropagation();
    const action = e.target.closest('[data-guide]')?.dataset.guide;
    if (action === 'next') go(1);
    else if (action === 'back') go(-1);
    else if (action === 'skip') finish();
    else guide?.next.focus({ preventScroll: true });
  }

  /* Las teclas son de la guía (el espacio no pausa el video): Escape la cierra y las flechas pasan de paso */
  function onKey(e) {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); finish(); return; }
    if (e.key === 'ArrowRight') { e.preventDefault(); go(1); return; }
    if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); return; }
    if (e.key !== 'Tab') return;
    /* El foco no sale de la tarjeta */
    const buttons = [...guide.card.querySelectorAll('button')].filter(shown);
    const first = buttons[0];
    const last = buttons.at(-1);
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  /* Terminada o saltada: no vuelve a salir sola en este dispositivo */
  function finish() {
    if (!guide) return;
    store.set(DONE_KEY, '1');
    close();
    CF.party?.showTab('chat');
    const button = document.getElementById('vpPartyGuide');
    if (shown(button)) button.focus({ preventScroll: true });
  }

  function close() {
    if (!guide) return;
    guide.off.forEach(off => off());
    guide.root.hidden = true;
    guide.root.classList.remove('is-centered', 'is-preparing');
    guide = null;
  }

  CF.partyGuide = {
    offer,
    start,
    /* party.js: la sala terminó o el reproductor se fue. Sin terminarla, la próxima sala la ofrece otra vez */
    stop() {
      clearTimeout(offerTimer);
      offered = false;
      close();
    },
    active: () => !!guide
  };
})();
