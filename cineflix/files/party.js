/* ==========================================================================
   CineFlix · CineFlix Party (CF.party)
   Ver un título en grupo: alguien crea una sala e invita por enlace.
   - Las órdenes van por POST (/api/party/…: Laravel comprueba los permisos) y lo
     que la sala debe saber llega por WebSocket (Laravel Reverb, con pusher-js).
     Solo abre el socket quien está en una sala, y sigue abierto al navegar por el
     sitio: fuera del reproductor hay un botón flotante para volver o salir.
   - Línea de tiempo: una posición en un instante del reloj del servidor. Cada
     invitado calcula dónde va la sala y se corrige solo (reconcile); el anfitrión
     solo avisa si se desvió o cada 30 s (anchorCheck).
   - Cada carga de página es una «pestaña» con su id: la última que se conecta es
     la que vale y las anteriores siguen por su cuenta, con un aviso.
   - pages/watch.js da un puente con su video o su TV (attachPlayer) y pregunta aquí
     antes de cada control de la sala (denied).
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  const t = (text, params) => window.CF.t(text, params);
  const esc = text => CF.util.esc(text);

  const PUSHER_SCRIPT = 'https://cdn.jsdelivr.net/npm/pusher-js@8.4.0/dist/web/pusher.min.js';
  const AUTH_ENDPOINT = '/broadcasting/auth';
  /* Las rutas watch.movie y watch.episode, con o sin prefijo de idioma */
  const PLAYER_PATH = /^\/(?:[a-z]{2}\/)?ver\/(?:pelicula|serie)\//;

  const TICK_MS = 1000;
  /* Anfitrión: cada cuánto mira si se desvió, cuánto se tolera y cada cuánto avisa de todos modos */
  const ANCHOR_CHECK_MS = 10000;
  const ANCHOR_EVERY_MS = 30000;
  const ANCHOR_DRIFT = 0.5;
  const ANCHOR_DRIFT_TV = 2;
  const BUFFERING_AFTER_MS = 1000;
  /* Invitados: desde cuánto saltan o corrigen con la velocidad, y el descanso tras un salto */
  const SEEK_DRIFT = 2.5;
  const SEEK_DRIFT_TV = 5;
  const NUDGE_DRIFT = 0.35;
  const NUDGE_RATE = 0.05;
  const COMMAND_SEEK_DRIFT = 1;
  const SEEK_COOLDOWN_MS = 8000;
  const SEEK_COOLDOWN_TV_MS = 30000;
  const PAUSE_COOLDOWN_MS = 500;
  const PAUSE_COOLDOWN_TV_MS = 3000;
  /* Sin noticias del anfitrión que está cargando, los invitados siguen solos pasado este tiempo */
  const HOLD_MAX_SECONDS = 45;
  const CONFIRM_MS = 4000;
  const MAX_MESSAGES = 100;
  const MAX_BUBBLES = 3;
  const BUBBLE_MS = 7000;
  const BUBBLE_FADE_MS = 300;
  /* Novedad: el globo junto al botón se va solo pasado este tiempo */
  const INTRO_KEY = 'cf.partyIntro';
  const INTRO_HINT_MS = 12000;
  /* Sin almacenamiento no se insiste: ni «Nuevo» ni globo */
  const readIntro = () => { try { return localStorage.getItem(INTRO_KEY); } catch (e) { return 'opened'; } };
  const writeIntro = value => { try { localStorage.setItem(INTRO_KEY, value); } catch (e) { /* sin almacenamiento */ } };

  /* Id de esta carga de la página: no es el tabId del reproductor, que cambia al retomar una TV */
  const tab = window.crypto?.randomUUID?.() || `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;

  let session = null;         /* { code, me, link, room, messages, online, unread, synced } */
  let socket = null;          /* { pusher, channel } */
  let opening = false;
  let syncing = null;
  let clockOffset = 0;
  let bestRtt = Infinity;

  let player = null;          /* puente de pages/watch.js */
  let attached = false;       /* este reproductor sigue a la sala */
  let solo = false;           /* abre otro título y no puede llevar a la sala con él */
  let settled = false;        /* el anfitrión ya se puso donde iba la sala */
  let movedTitle = false;     /* esta página llevó a la sala a este título */
  let arriving = false;       /* se llegó aquí siguiendo a la sala */
  let ownNavigation = false;

  let tickTimer = 0;
  let lastCheck = 0;
  let lastAnchor = 0;
  let bufferingSince = 0;
  let anchorInFlight = false;
  let seekReadyAt = 0;
  let pauseReadyAt = 0;
  let triedServer = null;

  let ui = null;              /* elementos del panel del reproductor abierto */
  let panelIsOpen = false;
  let currentTab = 'chat';
  let armed = null;           /* acción que espera un segundo toque */
  let casting = false;
  let wakeLock = null;

  const PERMISSIONS = [
    ['playback', 'ph-play', () => t('Reproducción')],
    ['source', 'ph-hard-drives', () => t('Servidor e idioma')],
    ['title', 'ph-skip-forward', () => t('Episodio o título')],
    ['chat', 'ph-chat-circle-dots', () => t('Escribir en el chat')],
    ['voice', 'ph-microphone', () => t('Hablar por voz')]
  ];
  /* Lo que trae un invitado al entrar (PartyPermission::defaults): una sala de antes de un permiso no lo menciona */
  const DEFAULT_CAN = { playback: false, source: false, title: false, chat: true, voice: true };
  const DENIED = {
    playback: () => t('Solo el anfitrión controla la reproducción'),
    source: () => t('Solo el anfitrión cambia el servidor y el idioma'),
    title: () => t('Solo el anfitrión cambia de episodio o de título')
  };

  /* ------------------------------------------------------- Estado de la sala */
  const room = () => session?.room || null;
  const memberOf = id => room()?.members.find(member => member.id === id) || null;
  const mine = () => (session ? memberOf(session.me) : null);
  const isHost = () => !!room() && room().host === session.me;
  const allowed = (member, permission) => !!member && (member.id === room()?.host || (member.can?.[permission] ?? DEFAULT_CAN[permission] ?? false));
  const can = permission => isHost() || allowed(mine(), permission);
  const isActive = () => attached && !!room();
  /* Mientras se navega al título nuevo de la sala, este video ya no dice nada de ella ni tiene que seguirla */
  const followsRoom = () => isActive() && room().media.key === player.mediaKey;
  const serverNow = () => Date.now() + clockOffset;
  const localized = path => (CF.locale === (window.CF_LOCALES || ['es'])[0] ? path : `/${CF.locale}${path}`);
  const notice = (text, icon = 'ph-confetti') => (player ? player.flash(text) : CF.ui?.toast(text, icon));

  /* Dónde va la sala ahora, según su reloj */
  function expectedPosition() {
    const playback = room().playback;
    const elapsed = Math.max(0, (serverNow() - playback.at) / 1000);
    if (playback.paused) return playback.position;
    if (playback.buffering) return playback.position + Math.max(0, elapsed - HOLD_MAX_SECONDS);
    return playback.position + elapsed;
  }

  /* La sala está quieta para este reproductor: en pausa o esperando al anfitrión que carga */
  function roomHolds() {
    const playback = room().playback;
    return playback.paused || (playback.buffering && !isHost() && (serverNow() - playback.at) / 1000 < HOLD_MAX_SECONDS);
  }

  /* ------------------------------------------------------------- Peticiones */
  /* Una orden con la sala ocupada (503) se reintenta una vez */
  async function api(method, suffix, body, options = {}) {
    const url = `${window.CF_ROUTES.party}/${session.code}${suffix}`;
    try {
      return await CF.http.request(method, url, body, options);
    } catch (err) {
      if (err.status !== 503) throw err;
      await new Promise(resolve => setTimeout(resolve, 1000));
      return CF.http.request(method, url, body, options);
    }
  }

  /* El reloj del servidor, descontando la mitad de la petición más rápida vista */
  function noteClock(serverTime, rtt) {
    if (rtt > bestRtt) return;
    bestRtt = rtt;
    clockOffset = serverTime + rtt / 2 - Date.now();
  }

  /* Lo que un error de la API significa: algunos terminan la sala en esta pestaña */
  function apiFailed(err) {
    const reason = err?.payload?.reason;
    if (['ended', 'not_member', 'banned', 'full', 'replaced', 'kids'].includes(reason)) return endSession(reason);
    if (reason === 'forbidden' || reason === 'host_only') { player?.flash(err.payload.message); sync(); return; }
    if (err?.status === 429) return player?.flash(t('Demasiadas solicitudes seguidas. Espera un minuto e inténtalo de nuevo.'));
    if (err?.payload?.message) player?.flash(err.payload.message);
  }

  /* Conectar o reconectar esta pestaña: estado, chat y reloj. Las llamadas seguidas comparten una */
  function sync() {
    if (!session) return Promise.resolve(false);
    syncing ||= (async () => {
      const code = session.code;
      const started = Date.now();
      try {
        const res = await api('POST', '/sync', { tab });
        if (session?.code !== code) return false;
        noteClock(res.now, Date.now() - started);
        session.synced = true;
        adopt(res);
        openSocket();
        return true;
      } catch (err) {
        apiFailed(err);
        return false;
      }
    })().finally(() => { syncing = null; });
    return syncing;
  }

  function adopt(res) {
    session.me = res.me;
    session.link = res.link;
    mergeMessages(res.messages || []);
    applyState(res.state);
  }

  function newSession(code) {
    return { code, me: null, link: null, room: null, messages: [], online: new Set(), unread: 0, synced: false };
  }

  /* Tras crear una sala o entrar por el enlace */
  function enter(res) {
    CF.partyVoice?.ended();
    CF.partyGuide?.stop();
    closeSocket();
    stopTick();
    session = newSession(res.state.code);
    session.me = res.me;
    session.link = res.link;
    session.room = res.state;
    mergeMessages(res.messages || []);
    render();
  }

  /* ------------------------------------------------------------- WebSocket */
  async function openSocket() {
    if (socket || opening || !session) return;
    opening = true;
    try {
      await CF.util.loadScript(PUSHER_SCRIPT);
    } catch (err) {
      setStatus(t('No se pudo conectar con la sala. Reintenta en unos minutos.'));
      return;
    } finally {
      opening = false;
    }
    if (socket || !session || !window.Pusher) return;

    const port = Number(location.port);
    const pusher = new window.Pusher(window.CF_PARTY_KEY, {
      wsHost: location.hostname,
      wsPort: port || 80,
      wssPort: port || 443,
      forceTLS: location.protocol === 'https:',
      enabledTransports: ['ws', 'wss'],
      disableStats: true,
      cluster: '',
      channelAuthorization: { endpoint: AUTH_ENDPOINT, transport: 'ajax', headersProvider: () => ({ 'X-CSRF-TOKEN': CF.http.token() }) }
    });
    const channel = pusher.subscribe(`presence-party.${session.code}`);
    socket = { pusher, channel };

    let wasConnected = false;
    pusher.connection.bind('state_change', ({ current }) => {
      if (current === 'connected') {
        setStatus(null);
        if (wasConnected) sync();
        wasConnected = true;
      } else if (current !== 'initialized' && current !== 'connecting') {
        setStatus(t('Reconectando con la sala…'));
      }
    });

    channel.bind('pusher:subscription_succeeded', members => {
      if (!session) return;
      session.online = new Set();
      members.each(member => session.online.add(Number(member.id)));
      render();
    });
    channel.bind('pusher:member_added', member => {
      if (!session) return;
      session.online.add(Number(member.id));
      if (Number(member.id) !== session.me && member.info?.name && attached) notice(t(':name entró a la sala', { name: member.info.name }));
      render();
    });
    channel.bind('pusher:member_removed', member => {
      session?.online.delete(Number(member.id));
      render();
    });
    /* Sin permiso para el canal: /sync dice por qué (expulsado, sala terminada…) */
    channel.bind('pusher:subscription_error', () => sync());

    channel.bind('party.state', data => session && applyState(data));
    channel.bind('party.playback', onPlayback);
    channel.bind('party.message', onMessage);
    channel.bind('party.kicked', data => { if (session && data.member === session.me) endSession('banned'); });
    channel.bind('party.closed', () => session && endSession('ended'));
  }

  function closeSocket() {
    socket?.pusher.disconnect();
    socket = null;
  }

  /* ------------------------------------------------------------ Lo que llega */
  function applyState(next) {
    const before = room();
    if (before && next.version < before.version) return;
    session.room = next;

    const me = mine();
    if (!me) return endSession('not_member');
    /* Otra pestaña o dispositivo de este perfil se conectó después. Antes del primer /sync aún no cuenta */
    if (session.synced && me.tab && me.tab !== tab) return endSession('replaced');

    if (before) announceChanges(before, next);
    render();
    CF.partyVoice?.stateChanged();
    if (!player) return;

    if (solo && next.media.key === player.mediaKey) attachNow();
    if (!attached) return;

    if (next.media.key !== player.mediaKey) return followTitle();
    if (!before || before.server !== next.server || before.audio !== next.audio) followSource();
    if (before && playbackMoved(before.playback, next.playback) && next.playback.by !== tab) reconcile({ force: true });
  }

  const playbackMoved = (before, next) => before.version !== next.version || before.paused !== next.paused;

  function announceChanges(before, next) {
    const beforeMe = before.members.find(member => member.id === session.me);
    if (before.host !== next.host) {
      if (next.host === session.me) {
        /* Sigue donde iba: quien pasa a anfitrión no le impone a la sala su servidor */
        settled = true;
        lastAnchor = 0;
        lastCheck = 0;
        notice(t('Ahora eres el anfitrión de la sala'));
      } else {
        const host = next.members.find(member => member.id === next.host);
        if (host) notice(t(':name es ahora el anfitrión', { name: host.name }));
      }
      return;
    }
    if (!beforeMe || isHost()) return;
    PERMISSIONS.forEach(([key, , label]) => {
      if (beforeMe.can[key] !== mine().can[key]) {
        notice(mine().can[key] ? t('El anfitrión te dio permiso: :permission', { permission: label() }) : t('El anfitrión te quitó el permiso: :permission', { permission: label() }));
      }
    });
  }

  function onPlayback(data) {
    if (!session || !room() || data.version < room().version) return;
    const before = room().playback;
    room().version = data.version;
    room().playback = data.playback;
    if (data.playback.by === tab) return;
    reconcile({ force: playbackMoved(before, data.playback) });
  }

  function onMessage(message) {
    if (!session) return;
    mergeMessages([message]);
    renderMessages();
    if (message.member === session.me || !player) return;
    if (panelIsOpen && currentTab === 'chat') return;
    session.unread += 1;
    renderBadge();
    if (!panelIsOpen) showBubble(message);
  }

  function mergeMessages(list) {
    const known = new Set(session.messages.map(message => message.id));
    const fresh = list.filter(message => !known.has(message.id));
    if (!fresh.length) return;
    session.messages = [...session.messages, ...fresh].sort((a, b) => a.at - b.at).slice(-MAX_MESSAGES);
  }

  /* La sala terminó para esta pestaña: el video sigue, por su cuenta */
  function endSession(reason) {
    if (!session) return;
    const messages = {
      ended: t('La party terminó. Puedes seguir viendo por tu cuenta.'),
      not_member: t('Ya no estás en esta sala.'),
      banned: t('El anfitrión te sacó de la sala.'),
      full: t('La sala se llenó mientras no estabas.'),
      replaced: t('Esta party sigue en otra pestaña o dispositivo.'),
      kids: t('CineFlix Party no está disponible en perfiles infantiles.'),
      left: t('Saliste de la sala.')
    };
    CF.partyVoice?.ended();
    CF.partyGuide?.stop();
    closeSocket();
    stopTick();
    keepAwake(false);
    session = null;
    attached = false;
    solo = false;
    settled = false;
    movedTitle = false;
    player?.leftRoom();
    render();
    if (messages[reason]) notice(messages[reason]);
  }

  /* ---------------------------------------------------- Título, servidor y audio */
  function followTitle() {
    arriving = true;
    ownNavigation = true;
    CF.navigate(localized(room().media.path));
  }

  function followSource() {
    triedServer = null;
    const { server, audio } = room();
    if (server && player.applySource(server, audio)) triedServer = server;
    else if (!server && audio) player.applySource(null, audio);
  }

  /* El servidor de la sala llegó tarde a este navegador: se pasa a él una vez */
  function sourcesArrived() {
    if (!isActive() || !room().server) return;
    const { server, audio } = room();
    if (triedServer === server || player.source().server === server) return;
    if (player.applySource(server, audio)) triedServer = server;
  }

  /* El reproductor arrancó una fuente. Si es del anfitrión, la sala pasa a ella */
  function sourceStarted() {
    if (!followsRoom()) return;
    if (movedTitle && !isHost()) userAction({ position: 0, paused: false });
    movedTitle = false;
    localSourceChanged();
  }

  function localSourceChanged() {
    if (!followsRoom() || !isHost()) return;
    const { server, audio } = player.source();
    if (!server) return;
    const sameAudio = !audio || player.sameAudio(audio, room().audio);
    if (server !== room().server || !sameAudio) postSource(server, audio || room().audio);
  }

  /* Quien tiene permiso elige servidor o idioma en los menús */
  function userSource({ server, audio }) {
    if (!isActive() || !can('source')) return;
    postSource(server ?? room().server, audio ?? room().audio);
  }

  function postSource(server, audio) {
    api('POST', '/fuente', { tab, server, audio })
      .then(res => { if (session) applyState(res.state); })
      .catch(apiFailed);
  }

  async function moveRoomHere() {
    movedTitle = true;
    const res = await api('POST', '/titulo', { tab, ...player.media });
    if (session) applyState(res.state);
  }

  /* --------------------------------------------------------------- Línea de tiempo */
  function startTick() {
    stopTick();
    tickTimer = setInterval(tick, TICK_MS);
  }

  function stopTick() {
    clearInterval(tickTimer);
    tickTimer = 0;
  }

  function tick() {
    if (!followsRoom()) return;
    const snap = player.snapshot();
    if (!snap || snap.unknown) return;
    if (!isHost()) return reconcile();
    /* El anfitrión que vuelve sigue primero a la sala; con la TV ya reproduciendo, manda la TV */
    if (settled || snap.tv) {
      settled = true;
      return anchorCheck(snap);
    }
    reconcile({ force: true });
    settled = true;
  }

  function anchorCheck(snap) {
    const now = Date.now();
    const playback = room().playback;
    bufferingSince = snap.buffering ? (bufferingSince || now) : 0;
    const buffering = !snap.paused && bufferingSince > 0 && now - bufferingSince >= BUFFERING_AFTER_MS;

    if (snap.paused !== playback.paused || buffering !== playback.buffering) return sendAnchor(snap, buffering);
    if (now - lastCheck < ANCHOR_CHECK_MS) return;
    lastCheck = now;

    const drift = Math.abs(snap.time - expectedPosition());
    if (drift > (snap.tv ? ANCHOR_DRIFT_TV : ANCHOR_DRIFT) || (!snap.paused && now - lastAnchor >= ANCHOR_EVERY_MS)) sendAnchor(snap, buffering);
  }

  async function sendAnchor(snap, buffering) {
    if (anchorInFlight) return;
    anchorInFlight = true;
    lastAnchor = Date.now();
    const playback = room().playback;
    const body = { tab, kind: 'anchor', position: snap.time, paused: snap.paused, buffering, base: playback.version };
    room().playback = { ...playback, position: snap.time, paused: snap.paused, buffering, at: serverNow(), by: tab };
    try {
      const res = await api('POST', '/reproduccion', body);
      if (!session || res.version < room().version) return;
      room().version = res.version;
      room().playback = res.playback;
      /* Alguien con permiso movió la sala mientras tanto: el anfitrión también la sigue */
      if (!res.applied) reconcile({ force: true });
    } catch (err) {
      /* El rol pasó a otro mientras se enviaba: sin aviso, /sync lo deja como invitado */
      if (err?.payload?.reason === 'host_only') sync();
      else apiFailed(err);
    } finally {
      anchorInFlight = false;
    }
  }

  /* Reproducir, pausar o saltar desde los controles, con permiso */
  function userAction({ position, paused } = {}) {
    if (!followsRoom() || !can('playback')) return;
    const snap = player.snapshot();
    const playback = room().playback;
    const body = {
      tab,
      kind: 'command',
      position: position ?? snap?.time ?? expectedPosition(),
      paused: paused ?? snap?.paused ?? playback.paused,
      buffering: false
    };
    room().playback = { ...playback, position: body.position, paused: body.paused, buffering: false, at: serverNow(), by: tab };
    lastAnchor = Date.now();
    lastCheck = Date.now();
    bufferingSince = 0;
    api('POST', '/reproduccion', body)
      .then(res => {
        if (!session || res.version < room().version) return;
        room().version = res.version;
        room().playback = res.playback;
      })
      .catch(apiFailed);
  }

  /* Pone este reproductor donde va la sala. force: alguien acaba de moverla; no espera el descanso */
  function reconcile({ force = false } = {}) {
    if (!followsRoom()) return;
    const snap = player.snapshot();
    if (!snap || snap.unknown) return;

    const hold = roomHolds();
    player.holding(room().playback.buffering && hold);
    if (snap.needsGesture) return;

    const target = expectedPosition();
    /* Un video terminado vuelve al principio con play(): solo se toca si la sala volvió atrás */
    if (snap.ended && !(force && target < snap.duration - 2)) return;

    const now = Date.now();
    if (hold !== snap.paused && (force || now >= pauseReadyAt)) {
      player.setPaused(hold);
      pauseReadyAt = now + (snap.tv ? PAUSE_COOLDOWN_TV_MS : PAUSE_COOLDOWN_MS);
    }

    const drift = target - snap.time;
    const distance = Math.abs(drift);
    if (snap.tv) {
      if (distance > SEEK_DRIFT_TV && (force || now >= seekReadyAt)) {
        player.seek(target);
        seekReadyAt = now + SEEK_COOLDOWN_TV_MS;
      }
      return;
    }

    if (force ? distance > COMMAND_SEEK_DRIFT : (distance > SEEK_DRIFT && snap.ready && now >= seekReadyAt)) {
      player.setRate(1);
      player.seek(target);
      seekReadyAt = now + SEEK_COOLDOWN_MS;
      return;
    }
    const nudging = !hold && snap.ready && distance > NUDGE_DRIFT && distance <= SEEK_DRIFT;
    player.setRate(nudging ? 1 + Math.sign(drift) * NUDGE_RATE : 1);
  }

  /* ---------------------------------------------------------------- Reproductor */
  /* Devuelve una promesa: las fuentes se piden después, ya sabiendo qué servidor e idioma tiene la sala */
  function attachPlayer(bridge, ctx) {
    player = bridge;
    attached = false;
    solo = false;
    CF.partyVoice?.playerChanged(bridge);
    bindPanel(ctx);
    render();
    const fromTitle = takePartyParam();
    if (!session) {
      if (fromTitle) startFromTitle();
      return Promise.resolve();
    }
    return prepare(bridge).then(() => { if (fromTitle && player === bridge) togglePanel(true); });
  }

  /* «Ver con amigos» de la ficha llega con ?party=1. Se atiende una sola vez y se quita de la
     dirección: volver atrás, recargar o compartirla no crea otra sala */
  function takePartyParam() {
    const url = new URL(location.href);
    if (!url.searchParams.has('party')) return false;
    url.searchParams.delete('party');
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`);
    return true;
  }

  /* Con cuenta, la sala se crea ya y el panel queda abierto con el enlace; sin cuenta o en un perfil infantil, el panel lo explica */
  function startFromTitle() {
    if (!ui) return;
    togglePanel(true);
    if (ui.panel.dataset.access === 'member') createRoom();
  }

  async function prepare(bridge) {
    if (!session.synced) await sync();
    if (!session || !room() || player !== bridge) return;

    if (room().media.key !== bridge.mediaKey && can('title')) {
      try {
        await moveRoomHere();
      } catch (err) {
        movedTitle = false;
        apiFailed(err);
      }
    }
    if (!session || player !== bridge) return;

    if (room().media.key !== bridge.mediaKey) {
      solo = true;
      render();
      notice(t('Tu party está viendo otro título: este sigue por tu cuenta'));
      return;
    }
    attachNow();
  }

  function attachNow() {
    attached = true;
    solo = false;
    /* El anfitrión que llega a un título ya en marcha se pone primero donde va la sala */
    settled = false;
    triedServer = null;
    lastCheck = 0;
    lastAnchor = 0;
    bufferingSince = 0;
    seekReadyAt = 0;
    pauseReadyAt = 0;
    player.enteredRoom();
    startTick();
    render();
    if (arriving) {
      arriving = false;
      player.flash(t('La sala pasó a este título'));
    }
    if (casting) castNotice();
  }

  function detachPlayer() {
    stopTick();
    keepAwake(false);
    casting = false;
    CF.partyVoice?.playerChanged(null);
    CF.partyGuide?.stop();
    player = null;
    attached = false;
    solo = false;
    ui = null;
    panelIsOpen = false;
  }

  /* Quien no tiene el permiso recibe un aviso y el reproductor no hace nada */
  function denied(permission) {
    if (!isActive() || can(permission)) return false;
    player.flash(DENIED[permission]());
    return true;
  }

  /* ------------------------------------------------------------------ Chromecast */
  function castChanged(on) {
    casting = on;
    if (ui?.castNote) ui.castNote.hidden = !on;
    const note = document.getElementById('vpCastPartyNote');
    if (note) note.hidden = !(on && session);
    keepAwake(on && !!session);
    if (on && isActive()) castNotice();
  }

  function castNotice() {
    player.flash(t('La sala se sincroniza con tu TV mientras esta pestaña siga abierta en el reproductor'));
    const note = document.getElementById('vpCastPartyNote');
    if (note) note.hidden = false;
    if (ui?.castNote) ui.castNote.hidden = false;
    keepAwake(true);
  }

  /* Con el teléfono bloqueado la pestaña deja de sincronizar: mientras transmite en una sala, la pantalla sigue encendida */
  async function keepAwake(on) {
    if (!on) {
      wakeLock?.release().catch(() => {});
      wakeLock = null;
      return;
    }
    if (wakeLock || document.hidden || !navigator.wakeLock) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (err) { /* sin permiso o sin batería: solo queda el aviso */ }
  }

  /* --------------------------------------------------------------------- Panel */
  function bindPanel(ctx) {
    const panel = document.getElementById('vpParty');
    const button = document.getElementById('vpPartyBtn');
    if (!panel || !button) { ui = null; return; }
    const $ = id => document.getElementById(id);
    ui = {
      panel,
      button,
      badge: $('vpPartyBadge'),
      bubbles: $('vpPartyBubbles'),
      createView: panel.querySelector('[data-party-view="create"]'),
      roomView: panel.querySelector('[data-party-view="room"]'),
      status: $('vpPartyStatus'),
      castNote: $('vpPartyCastNote'),
      link: $('vpPartyLink'),
      share: $('vpPartyShare'),
      count: $('vpPartyCount'),
      messages: $('vpPartyMessages'),
      form: $('vpPartyForm'),
      input: $('vpPartyInput'),
      people: $('vpPartyPeople'),
      leave: $('vpPartyLeave'),
      end: $('vpPartyEnd'),
      fresh: $('vpPartyNew'),
      hint: $('vpPartyHint'),
      guide: $('vpPartyGuide')
    };
    panelIsOpen = false;

    ctx.on(button, 'click', e => { e.stopPropagation(); togglePanel(!panelIsOpen); });
    ctx.on($('vpPartyDismiss'), 'click', () => togglePanel(false));
    ctx.on($('vpPartyCreate'), 'click', createRoom);
    ctx.on($('vpPartyCopy'), 'click', copyLink);
    ctx.on(ui.share, 'click', shareLink);
    if (ui.share) ui.share.hidden = !navigator.share;
    ctx.on(ui.form, 'submit', sendMessage);
    ctx.on(ui.leave, 'click', () => { if (confirmed('leave', t('Toca otra vez para salir de la sala'))) leaveRoom(); });
    ctx.on(ui.end, 'click', () => { if (confirmed('end', t('Toca otra vez para cerrar la sala para todos'))) closeRoom(); });
    ctx.on(ui.people, 'click', peopleClick);
    panel.querySelectorAll('[data-party-tab]').forEach(tabButton => ctx.on(tabButton, 'click', () => showTab(tabButton.dataset.partyTab)));
    /* Los clics en el panel y en el globo de novedad no llegan al reproductor */
    ctx.on(panel, 'click', e => e.stopPropagation());
    ctx.on(ui.hint, 'click', e => e.stopPropagation());
    ctx.on($('vpPartyHintOpen'), 'click', () => togglePanel(true));
    ctx.on($('vpPartyHintClose'), 'click', hideHint);
    ctx.on(ui.guide, 'click', () => CF.partyGuide?.start());
    announce(ctx);
    CF.partyVoice?.bindUi(ctx);
  }

  /* --------------------------------------------------------- Novedad (mientras se anuncia) */
  /* La vista solo pinta «Nuevo» y el globo mientras dura el anuncio. «Nuevo» sigue en el botón hasta
     que se abre el panel en este dispositivo; el globo sale solo la primera vez */
  function announce(ctx) {
    if (!ui.fresh || session) return;
    const seen = readIntro();
    if (seen === 'opened') return;
    ui.fresh.hidden = false;
    if (seen === 'shown' || !ui.hint) return;
    writeIntro('shown');
    ui.hint.hidden = false;
    placeHint();
    ctx.on(window, 'resize', placeHint);
    ctx.timeout(hideHint, INTRO_HINT_MS);
  }

  /* El globo sale alineado al botón; en un teléfono el botón queda hacia el centro y se saldría de la pantalla */
  function placeHint() {
    if (!ui?.hint || ui.hint.hidden) return;
    const frame = ui.button.closest('.vp')?.getBoundingClientRect();
    if (!frame) return;
    ui.hint.style.setProperty('--hint-shift', '0px');
    const box = ui.hint.getBoundingClientRect();
    const margin = 8;
    const shift = Math.max(0, frame.left + margin - box.left) - Math.max(0, box.right - (frame.right - margin));
    ui.hint.style.setProperty('--hint-shift', `${shift}px`);
  }

  function hideHint() {
    if (ui?.hint) ui.hint.hidden = true;
  }

  function introDone() {
    if (!ui?.fresh) return;
    writeIntro('opened');
    ui.fresh.hidden = true;
    hideHint();
  }

  function togglePanel(open) {
    if (!ui) return;
    panelIsOpen = open;
    ui.panel.classList.toggle('is-open', open);
    ui.panel.inert = !open;
    ui.panel.setAttribute('aria-hidden', String(!open));
    ui.button.setAttribute('aria-expanded', String(open));
    player.panelToggled(open);
    if (open) {
      ui.bubbles?.replaceChildren();
      introDone();
      if (currentTab === 'chat') clearUnread();
      scrollChat(true);
      ui.panel.focus({ preventScroll: true });
    } else if (ui.panel.contains(document.activeElement)) {
      player.focus();
    }
  }

  function showTab(name) {
    currentTab = name;
    ui.panel.querySelectorAll('[data-party-tab]').forEach(button => {
      const selected = button.dataset.partyTab === name;
      button.classList.toggle('is-active', selected);
      button.setAttribute('aria-selected', String(selected));
    });
    ui.panel.querySelectorAll('[data-party-panel]').forEach(panel => { panel.hidden = panel.dataset.partyPanel !== name; });
    if (name === 'chat') { clearUnread(); scrollChat(true); }
  }

  function clearUnread() {
    if (session) session.unread = 0;
    renderBadge();
  }

  function renderBadge() {
    if (!ui?.badge) return;
    const unread = session?.unread || 0;
    ui.badge.hidden = !unread;
    ui.badge.textContent = unread > 9 ? '9+' : String(unread);
  }

  function setStatus(text) {
    if (!ui?.status) return;
    ui.status.hidden = !text;
    ui.status.textContent = text || '';
  }

  function render() {
    renderPill();
    CF.partyVoice?.render();
    if (!ui?.roomView) return;
    const current = room();
    ui.createView.hidden = !!session;
    ui.roomView.hidden = !session;
    ui.button.classList.toggle('is-on', !!session);
    if (ui.guide) ui.guide.hidden = !session;
    renderBadge();
    if (!session || !current) return;

    if (ui.link.value !== (session.link || '')) ui.link.value = session.link || '';
    const present = current.members.filter(member => !member.gone);
    ui.count.textContent = `(${present.length})`;
    ui.end.hidden = !isHost();
    ui.leave.textContent = isHost() ? t('Salir y ceder la sala') : t('Salir de la sala');

    const canChat = can('chat');
    ui.input.disabled = !canChat;
    ui.input.placeholder = canChat ? t('Escribe un mensaje…') : t('El anfitrión desactivó tu chat');
    renderPeople(present);
    renderMessages();
    /* La primera vez en una sala, la guía (core/party-guide.js decide si ya la vio) */
    CF.partyGuide?.offer();
  }

  function renderPeople(present) {
    const host = room().host;
    const ordered = [...present].sort((a, b) => (b.id === host) - (a.id === host) || a.joined_at - b.joined_at);
    ui.people.innerHTML = ordered.map(personRow).join('');
    CF.partyVoice?.paintSpeaking();
  }

  function personRow(member) {
    const isTheHost = member.id === room().host;
    const away = socket && !session.online.has(member.id);
    const status = [isTheHost ? t('Anfitrión') : null, away ? t('Desconectado') : null].filter(Boolean).join(' · ');
    const actions = isHost() && !isTheHost ? `<div class="vp-party__actions">${PERMISSIONS.map(([key, icon, label]) => {
      const on = allowed(member, key);
      return `<button class="vp-party__perm${on ? ' is-on' : ''}" type="button" data-member="${member.id}" data-perm="${key}" aria-pressed="${on}" aria-label="${esc(label())}" title="${esc(label())}"><i class="ph-bold ${icon}"></i></button>`;
    }).join('')}<button class="vp-party__perm" type="button" data-member="${member.id}" data-promote aria-label="${esc(t('Hacer anfitrión'))}" title="${esc(t('Hacer anfitrión'))}"><i class="ph-bold ph-crown-simple"></i></button><button class="vp-party__perm is-danger" type="button" data-member="${member.id}" data-kick aria-label="${esc(t('Expulsar'))}" title="${esc(t('Expulsar'))}"><i class="ph-bold ph-user-minus"></i></button></div>` : '';
    /* data-member-row: core/party-voice.js marca ahí quién habla sin volver a pintar la lista */
    return `<li class="vp-party__person${away ? ' is-away' : ''}" data-member-row="${member.id}">
      <span class="avatar vp-party__avatar" style="--av:${esc(member.gradient)}"><i class="ph-fill ${esc(member.icon)}" aria-hidden="true"></i></span>
      <div class="vp-party__who"><b>${esc(member.name)}${member.id === session.me ? ` <small>(${esc(t('tú'))})</small>` : ''}${isTheHost ? ' <i class="ph-fill ph-crown-simple" aria-hidden="true"></i>' : ''}${CF.partyVoice?.badge(member) || ''}</b>${status ? `<small>${esc(status)}</small>` : ''}</div>
      ${actions}
    </li>`;
  }

  async function peopleClick(e) {
    const button = e.target.closest('button[data-member]');
    if (!button) return;
    const id = Number(button.dataset.member);
    const name = memberOf(id)?.name || '';
    try {
      if (button.dataset.perm) {
        const res = await api('PATCH', `/miembros/${id}`, { permission: button.dataset.perm, allowed: button.getAttribute('aria-pressed') !== 'true' });
        if (session) applyState(res.state);
      } else if ('promote' in button.dataset) {
        if (!confirmed(`promote-${id}`, t('Toca otra vez para hacer anfitrión a :name', { name }))) return;
        const res = await api('POST', `/miembros/${id}/anfitrion`);
        if (session) applyState(res.state);
      } else if ('kick' in button.dataset) {
        if (!confirmed(`kick-${id}`, t('Toca otra vez para expulsar a :name', { name }))) return;
        const res = await api('DELETE', `/miembros/${id}`);
        if (session) applyState(res.state);
      }
    } catch (err) {
      apiFailed(err);
    }
  }

  /* Lo que no tiene vuelta atrás pide un segundo toque */
  function confirmed(key, message) {
    if (armed?.key === key && Date.now() < armed.until) {
      armed = null;
      return true;
    }
    armed = { key, until: Date.now() + CONFIRM_MS };
    player?.flash(message);
    return false;
  }

  async function createRoom() {
    const button = document.getElementById('vpPartyCreate');
    if (button) button.disabled = true;
    const snap = player.snapshot();
    const { server, audio } = player.source();
    const started = Date.now();
    try {
      const res = await CF.http.request('POST', window.CF_ROUTES.party, { tab, ...player.media, position: snap?.time ?? 0, paused: snap?.paused ?? false, server, audio });
      noteClock(res.now, Date.now() - started);
      enter(res);
      session.synced = true;
      attachNow();
      settled = true;
      openSocket();
    } catch (err) {
      player?.flash(err?.payload?.message || t('No pudimos crear la sala. Inténtalo de nuevo.'));
    } finally {
      if (button) button.disabled = false;
    }
  }

  /* Lo que acompaña al enlace, en el idioma de quien invita. El título, solo si este reproductor ve el de la sala */
  function invitationText() {
    const title = followsRoom() ? ui?.panel.dataset.title : '';
    return title ? t('Mira :title conmigo en CineFlix Party', { title }) : t('Únete a mi CineFlix Party');
  }

  async function copyLink() {
    if (!session?.link) return;
    try {
      await navigator.clipboard.writeText(`${invitationText()}\n${session.link}`);
      player.flash(t('Invitación copiada al portapapeles'));
    } catch (err) {
      /* Sin HTTPS no hay portapapeles: el enlace queda seleccionado para copiarlo a mano */
      ui.link.focus();
      ui.link.select();
      document.execCommand?.('copy');
      player.flash(t('Enlace copiado al portapapeles'));
    }
  }

  async function shareLink() {
    if (!session?.link) return;
    try {
      await navigator.share({ title: t('CineFlix Party'), text: invitationText(), url: session.link });
    } catch (err) { /* compartir cancelado */ }
  }

  async function leaveRoom() {
    try {
      await api('POST', '/salir');
    } catch (err) { /* se va igual */ }
    endSession('left');
  }

  async function closeRoom() {
    try {
      await api('DELETE', '');
      endSession('ended');
    } catch (err) {
      apiFailed(err);
    }
  }

  /* ------------------------------------------------------------------------ Chat */
  const timeLabel = at => new Intl.DateTimeFormat(CF.lang, { hour: '2-digit', minute: '2-digit' }).format(new Date(at));

  function messageRow(message) {
    return `<li class="vp-party__msg">
      <span class="avatar vp-party__avatar" style="--av:${esc(message.gradient)}"><i class="ph-fill ${esc(message.icon)}" aria-hidden="true"></i></span>
      <div><b>${esc(message.name)}</b> <time>${esc(timeLabel(message.at))}</time><p>${esc(message.text)}</p></div>
    </li>`;
  }

  function renderMessages() {
    if (!ui?.messages || !session) return;
    const box = ui.messages;
    const last = session.messages.at(-1)?.id || 'none';
    if (box.dataset.last === last) return;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    box.innerHTML = session.messages.length
      ? session.messages.map(messageRow).join('')
      : `<li class="vp-party__empty">${esc(t('Todavía no hay mensajes. ¡Saluda a la sala!'))}</li>`;
    box.dataset.last = last;
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  function scrollChat(always = false) {
    const box = ui?.messages;
    if (!box) return;
    if (always || box.scrollHeight - box.scrollTop - box.clientHeight < 200) box.scrollTop = box.scrollHeight;
  }

  async function sendMessage(e) {
    e.preventDefault();
    const text = ui.input.value.trim();
    if (!text || !session) return;
    ui.input.value = '';
    try {
      const res = await api('POST', '/mensajes', { tab, text });
      if (!session) return;
      mergeMessages([res.message]);
      renderMessages();
      scrollChat(true);
    } catch (err) {
      /* Se devuelve el texto para no perderlo */
      if (ui?.input && !ui.input.value) ui.input.value = text;
      apiFailed(err);
    }
  }

  /* Con el panel cerrado, el mensaje sale sobre el video, abajo a la derecha; tocarlo abre el chat */
  function showBubble(message) {
    if (!ui?.bubbles) return;
    const bubble = document.createElement('button');
    bubble.type = 'button';
    bubble.className = 'vp-party-bubble';
    bubble.setAttribute('aria-label', t('Abrir el chat'));
    bubble.innerHTML = `<span class="avatar vp-party-bubble__avatar" style="--av:${esc(message.gradient)}"><i class="ph-fill ${esc(message.icon)}" aria-hidden="true"></i></span><span class="vp-party-bubble__body"><b>${esc(message.name)}</b><span>${esc(message.text)}</span></span>`;
    bubble.addEventListener('click', e => {
      e.stopPropagation();
      ui.bubbles.replaceChildren();
      togglePanel(true);
      showTab('chat');
    });
    ui.bubbles.appendChild(bubble);
    while (ui.bubbles.children.length > MAX_BUBBLES) ui.bubbles.firstElementChild.remove();
    setTimeout(() => bubble.classList.add('is-leaving'), BUBBLE_MS - BUBBLE_FADE_MS);
    setTimeout(() => bubble.remove(), BUBBLE_MS);
  }

  /* ------------------------------------------------- Fuera del reproductor de la sala */
  function renderPill() {
    let pill = document.getElementById('partyPill');
    const show = !!room() && (!player || solo);
    if (!show) {
      pill?.remove();
      return;
    }
    if (!pill) {
      pill = document.createElement('div');
      pill.id = 'partyPill';
      pill.className = 'party-pill';
      pill.setAttribute('role', 'status');
      pill.innerHTML = `<i class="ph-fill ph-confetti" aria-hidden="true"></i><span>${esc(t('Estás en una party'))}</span>
        <button class="icon-btn icon-btn--glass icon-btn--sm party-pill__mic" type="button" data-party-mic hidden></button>
        <a class="btn btn--primary btn--sm" href="#" data-party-back>${esc(t('Volver a la party'))}</a>
        <button class="btn btn--glass btn--sm" type="button" data-party-leave>${esc(t('Salir'))}</button>`;
      pill.addEventListener('click', e => {
        if (e.target.closest('[data-party-back]')) {
          e.preventDefault();
          if (room()) CF.navigate(localized(room().media.path));
        } else if (e.target.closest('[data-party-leave]')) {
          leaveRoom();
        }
      });
      document.body.appendChild(pill);
    }
    pill.querySelector('[data-party-back]').href = localized(room().media.path);
  }

  /* ------------------------------------------------------------- Página de invitación */
  CF.page('party', {
    init(ctx) {
      const button = document.getElementById('partyJoin');
      const error = document.getElementById('partyJoinError');
      ctx.on(button, 'click', async () => {
        button.disabled = true;
        if (error) error.hidden = true;
        const started = Date.now();
        try {
          const res = await CF.http.request('POST', button.dataset.url);
          noteClock(res.now, Date.now() - started);
          enter(res);
          sync();
          /* Sin recargar: el gesto de este clic deja arrancar el video con sonido */
          CF.navigate(localized(res.state.media.path));
        } catch (err) {
          button.disabled = false;
          if (error) {
            error.hidden = false;
            error.textContent = err?.payload?.message || t('No pudimos completar la acción. Inténtalo de nuevo.');
          }
        }
      });
    }
  });

  /* ----------------------------------------------------------------------- Globales */
  /* Sin permiso no se cambia de episodio desde el reproductor; navegar al resto del sitio sí */
  document.addEventListener('livewire:navigate', e => {
    const { url, history } = e.detail || {};
    if (ownNavigation) { ownNavigation = false; return; }
    if (history || !url || !isActive() || can('title') || !PLAYER_PATH.test(url.pathname)) return;
    if (url.pathname === localized(room().media.path)) return;
    e.preventDefault();
    player.flash(DENIED.title());
  });

  document.addEventListener('livewire:navigated', () => {
    renderPill();
    CF.partyVoice?.render();
  });

  /* Con la página oculta el navegador frena los temporizadores: al volver se pone al día. Transmitiendo, antes pregunta a la TV */
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden || !session) return;
    if (casting) keepAwake(true);
    await player?.refresh();
    sync();
  });

  CF.party = {
    get code() { return session?.code || null; },
    attachPlayer,
    detachPlayer,
    active: isActive,
    isHost,
    can,
    denied,
    userAction,
    userSource,
    sourceStarted,
    sourcesArrived,
    localSourceChanged,
    castChanged,
    panelOpen: () => panelIsOpen,
    closePanel: () => { if (panelIsOpen) togglePanel(false); },
    /* Para la guía (core/party-guide.js) */
    openPanel: () => { if (ui && !panelIsOpen) togglePanel(true); },
    showTab: name => { if (ui?.panel) showTab(name); },
    /* Lo que el reproductor necesita saber de la sala */
    audio: () => (isActive() ? room().audio : null),
    server: () => (isActive() ? room().server : null),
    expected: () => (isActive() ? expectedPosition() : null),
    holds: () => isActive() && roomHolds(),
    role: () => (isActive() ? (isHost() ? 'host' : 'guest') : null),
    /* Tras el gesto en «Reproducir», el video se pone donde va la sala */
    catchUp: () => reconcile({ force: true }),
    /* Lo que core/party-voice.js necesita de la sala: todo lo demás de aquí es privado */
    voiceHost: {
      tab,
      code: () => session?.code || null,
      me: () => session?.me ?? null,
      room,
      memberOf,
      allowed,
      online: id => !socket || !!session?.online.has(id),
      pusher: () => socket?.pusher || null,
      player: () => player,
      api: (method, suffix, body, options) => api(method, suffix, body, options),
      applyState: state => { if (session && state) applyState(state); },
      failed: apiFailed,
      notice
    }
  };

  /* Se lee solo en una carga completa: la precarga y el historial traen datos viejos, después manda lo que hay en memoria */
  if (window.CF_STATE?.party) {
    session = newSession(window.CF_STATE.party);
    sync();
  }
})();
