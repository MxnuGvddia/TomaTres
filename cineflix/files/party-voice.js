/* ==========================================================================
   CineFlix · Voz de CineFlix Party (CF.partyVoice)
   Quien está en una sala puede entrar a su voz y hablar con los demás.
   - El audio va de navegador a navegador (WebRTC, en malla): directo o, si no
     hay ruta, por el TURN de Cloudflare. Por Laravel solo pasan entrar, el
     micrófono y las señales (oferta, respuesta…), y cada señal llega por el
     canal privado de su destino (party-voice.{sala}.{miembro}).
   - Cada pareja tiene una sola conexión con un transceptor de audio desde el
     principio: abrir o cerrar el micrófono es cambiar su pista, sin renegociar.
     De cada pareja llama quien entró después (voice.seq); el otro solo responde.
   - Cada estancia en la voz tiene su id (sid): lo que no es de la actual se
     descarta. Las conexiones salen del estado de la sala, no de los «adiós».
   - Escuchar no pide permiso; hablar sí («Hablar»). Cada receptor silencia
     además a quien no lo tiene. Se entra silenciado y el micrófono se abre al
     hablar por primera vez; tras 30 s sin usarlo se cierra (así los auriculares
     Bluetooth no se quedan en manos libres).
   - Sigue al navegar por el sitio: el módulo vive en core y los <audio> no
     están en la página. party.js le pasa la sala (voiceHost) y lo avisa.
   - Si el anfitrión está en la voz, los demás entran solos, silenciados. Quien
     sale con el botón no vuelve a entrar solo en esa sala (en esta pestaña).
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  const t = (text, params) => window.CF.t(text, params);
  const esc = text => CF.util.esc(text);

  /* Espera para reunir los candidatos antes de mandar la descripción (sin trickle) */
  const GATHER_MS = 1500;
  const LEVEL_MS = 100;
  /* Nivel de audio (0–1) desde el que alguien habla, y cuánto silencio hace falta para que deje de hablar */
  const SPEAKING_ON = 0.04;
  const SPEAKING_OFF = 0.015;
  const QUIET_MS = 500;
  const LOCAL_ON = 0.025;
  const MIC_IDLE_MS = 30000;
  const RESTART_MAX = 2;
  const DISCONNECTED_MS = 5000;
  /* Una oferta sin respuesta (se perdió, o el otro aún no estaba del todo dentro) se repite */
  const ANSWER_MS = 10000;
  const SUBSCRIBE_MS = 8000;
  const MUTE_PATCH_MS = 600;
  const AUDIO_POOL = 9;
  const NOTICE_KEY = 'cf.partyVoiceNotice';
  const PTT_KEY = 'cf.partyVoicePtt';
  /* sessionStorage: la sala de la que esta pestaña salió de la voz a propósito */
  const DECLINED_KEY = 'cf.partyVoiceDeclined';
  /* Entrar solo: un intento fallido (sin socket, sala llena…) no se repite antes */
  const AUTO_RETRY_MS = 15000;
  const AUTO_WAIT_MS = 1000;
  /* Depuración: todo por el relé TURN */
  const RELAY_KEY = 'cf.voiceRelay';

  const storage = area => ({
    get: key => { try { return window[area].getItem(key); } catch (e) { return null; } },
    set: (key, value) => { try { window[area].setItem(key, value); } catch (e) { /* sin almacenamiento */ } },
    remove: key => { try { window[area].removeItem(key); } catch (e) { /* sin almacenamiento */ } }
  });
  const store = storage('localStorage');
  const tabStore = storage('sessionStorage');

  let host = null;            /* voiceHost de party.js */
  let voice = null;           /* { sid, code, channel, channelName, ice, ptt, open, held } */
  let joining = false;
  const peers = new Map();    /* id → { id, sid, pc, sender, audio, offerer, restarts, level, speaking, quietSince, failed, timer } */
  const pool = [];
  let ui = null;
  let levelTimer = 0;
  let micTimer = 0;
  let mutePatch = 0;
  let audioContext = null;
  let mic = null;             /* { stream, track, analyser, buffer } */
  let localSpeaking = false;
  let needsTap = false;
  /* El aviso de los audífonos y la IP: 'before' antes de entrar con el botón, 'after' tras entrar solo */
  let noticeMode = null;
  let autoTriedAt = 0;
  let autoTimer = 0;

  const config = () => window.CF_PARTY_VOICE || null;
  const supported = () => !!(window.isSecureContext && window.RTCPeerConnection && navigator.mediaDevices?.getUserMedia);
  const me = () => host?.me() ?? null;
  const myMember = () => host?.memberOf(me()) || null;
  const allowedToSpeak = () => !!host?.allowed(myMember(), 'voice');
  const voiceCount = () => (host?.room()?.members || []).filter(member => !member.gone && member.voice).length;
  const micWanted = () => !!voice && allowedToSpeak() && (voice.ptt ? voice.held : voice.open);

  /* ------------------------------------------------------------------ Entrar */
  /* Con el botón (options es el evento del clic) o sola ({ auto: true }), porque el anfitrión está en la voz */
  async function join(options) {
    const auto = options?.auto === true;
    if (voice || joining || !host?.code()) return;
    if (!config()) return;
    if (!supported()) { if (!auto) host.notice(t('La voz necesita una conexión segura (HTTPS) y un navegador compatible.'), 'ph-microphone-slash'); return; }
    if (!auto && store.get(NOTICE_KEY) !== '1') { showNotice('before'); return; }
    if (!auto) tabStore.remove(DECLINED_KEY);

    joining = true;
    render();
    prepareAudio();
    let channel = null;
    const code = host.code();
    const channelName = `private-party-voice.${code}.${me()}`;
    try {
      channel = await subscribe(channelName);
      const res = await host.api('POST', '/voz', { tab: host.tab });
      if (host.code() !== code) throw new Error('room changed');
      voice = { sid: res.sid, code, channel, channelName, ice: res.ice || [], ptt: store.get(PTT_KEY) === '1', open: false, held: false };
      clearInterval(levelTimer);
      levelTimer = setInterval(measure, LEVEL_MS);
      host.applyState(res.state);
      reconcilePeers();
      host.player()?.voiceChanged?.();
      if (auto && voice) {
        host.notice(t('Entraste a la voz de la sala con el micrófono silenciado.'), 'ph-microphone-slash');
        /* La primera vez, lo que se acepta al entrar con el botón: los audífonos y la IP, con «Salir de la voz» */
        if (store.get(NOTICE_KEY) !== '1') noticeMode = 'after';
      }
    } catch (err) {
      if (channel && !voice) host.pusher()?.unsubscribe(channelName);
      /* Sola, sin avisos: se intentará otra vez más tarde */
      if (auto) return;
      if (err?.payload) host.failed(err);
      else if (err?.message !== 'room changed') host.notice(t('No se pudo entrar a la voz. Inténtalo de nuevo.'), 'ph-microphone-slash');
    } finally {
      joining = false;
      render();
    }
  }

  /* El anfitrión está en la voz: quien no está entra solo, salvo que haya salido de ella en esta sala */
  const hostInVoice = () => {
    const room = host?.room();
    if (!room || room.host === me()) return false;
    const leader = host.memberOf(room.host);
    return !!leader?.voice && !leader.gone;
  };

  function autoJoin() {
    clearTimeout(autoTimer);
    if (voice || joining || !config() || !supported() || !host?.code() || !hostInVoice()) return;
    if (tabStore.get(DECLINED_KEY) === host.code() || myMember()?.gone) return;
    if (voiceCount() >= (config()?.max || Infinity)) return;
    /* La primera carga trae la sala antes de abrir el socket: se espera a tenerlo */
    if (!host.pusher()) { autoTimer = setTimeout(autoJoin, AUTO_WAIT_MS); return; }
    if (Date.now() - autoTriedAt < AUTO_RETRY_MS) { autoTimer = setTimeout(autoJoin, AUTO_RETRY_MS); return; }
    autoTriedAt = Date.now();
    join({ auto: true });
  }

  /* El canal privado de este miembro: las señales llegan por él. Se espera a tenerlo antes de entrar */
  function subscribe(name) {
    const pusher = host.pusher();
    if (!pusher) return Promise.reject(new Error('no socket'));
    return new Promise((resolve, reject) => {
      const channel = pusher.subscribe(name);
      if (channel.subscribed) { bindChannel(channel); resolve(channel); return; }
      const timer = setTimeout(() => { pusher.unsubscribe(name); reject(new Error('subscribe timeout')); }, SUBSCRIBE_MS);
      channel.bind('pusher:subscription_succeeded', () => { clearTimeout(timer); bindChannel(channel); resolve(channel); });
      channel.bind('pusher:subscription_error', () => { clearTimeout(timer); pusher.unsubscribe(name); reject(new Error('subscribe error')); });
    });
  }

  function bindChannel(channel) {
    channel.unbind('party.signal');
    channel.bind('party.signal', data => { onSignal(data).catch(() => {}); });
  }

  /* En el mismo clic que entra: el gesto desbloquea el audio. En iOS cada <audio> necesita el suyo */
  function prepareAudio() {
    try {
      audioContext ||= new (window.AudioContext || window.webkitAudioContext)();
      if (audioContext.state !== 'running') audioContext.resume().catch(() => {});
    } catch (err) { audioContext = null; }
    while (pool.length < AUDIO_POOL) {
      const audio = new Audio();
      audio.autoplay = true;
      audio.playsInline = true;
      audio.srcObject = new MediaStream();
      audio.play().catch(() => {});
      pool.push(audio);
    }
  }

  function takeAudio() {
    const audio = pool.pop() || new Audio();
    audio.autoplay = true;
    audio.playsInline = true;
    return audio;
  }

  function releaseAudio(audio) {
    audio.pause();
    audio.srcObject = null;
    audio.muted = false;
    if (pool.length < AUDIO_POOL) pool.push(audio);
  }

  /* ------------------------------------------------------------------ Salir */
  /* Con el botón: en esta sala ya no se vuelve a entrar solo */
  async function leave() {
    if (!voice) return;
    tabStore.set(DECLINED_KEY, voice.code);
    const signals = [...peers.values()].map(peer => ({ to: peer.id, to_sid: peer.sid, kind: 'bye' }));
    const sid = voice.sid;
    teardown();
    if (signals.length) host.api('POST', '/voz/senal', { tab: host.tab, sid, signals }).catch(() => {});
    try {
      const res = await host.api('DELETE', '/voz', { tab: host.tab });
      host.applyState(res.state);
    } catch (err) {
      if (err?.payload?.reason !== 'not_in_voice') host.failed(err);
    }
  }

  /* Cierra todo en este navegador; el servidor ya lo sabe o lo sabrá por el estado */
  function teardown(message) {
    if (!voice) return;
    const { channelName } = voice;
    voice = null;
    peers.forEach((peer, id) => closePeer(id));
    closeMic();
    clearInterval(levelTimer);
    clearTimeout(micTimer);
    clearTimeout(mutePatch);
    levelTimer = 0;
    localSpeaking = false;
    needsTap = false;
    if (noticeMode === 'after') noticeMode = null;
    host?.pusher()?.unsubscribe(channelName);
    host?.player()?.duck?.(false);
    host?.player()?.voiceChanged?.();
    document.querySelectorAll('[data-member-row].is-speaking').forEach(row => row.classList.remove('is-speaking'));
    render();
    if (message) host?.notice(message, 'ph-microphone-slash');
  }

  /* ------------------------------------------------------- Conexiones (malla) */
  /* Las que debe haber salen del estado: quien está en la voz y sigue aquí, con su estancia */
  function reconcilePeers() {
    if (!voice || !host) return;
    const room = host.room();
    const mine = myMember();
    if (!room || !mine?.voice || mine.gone || mine.voice.sid !== voice.sid) {
      teardown(t('Saliste de la voz.'));
      return;
    }

    const wanted = new Map(room.members.filter(member => member.id !== me() && !member.gone && member.voice).map(member => [member.id, member]));
    peers.forEach((peer, id) => {
      const member = wanted.get(id);
      if (!member || member.voice.sid !== peer.sid) closePeer(id);
    });

    const offers = [];
    wanted.forEach((member, id) => {
      if (peers.has(id) || !callsFirst(mine, member)) return;
      offers.push(createPeer(id, member.voice.sid, true));
    });

    /* Sin «Hablar», quien recibe no lo oye aunque su navegador mandara audio */
    peers.forEach((peer, id) => { peer.audio.muted = !host.allowed(wanted.get(id), 'voice'); });

    /* El anfitrión me quitó el permiso: el micrófono se cierra y, si lo devuelve, sigue cerrado */
    if (!allowedToSpeak()) {
      voice.open = false;
      voice.held = false;
    }
    applyMic();

    if (offers.length) sendSignals(offers);
    render();
  }

  /* De cada pareja llama quien entró después; con el mismo orden, el de id mayor */
  const callsFirst = (mine, other) => mine.voice.seq > other.voice.seq || (mine.voice.seq === other.voice.seq && mine.id > other.id);

  function createPeer(id, sid, offerer) {
    const pc = new RTCPeerConnection({ iceServers: voice.ice, iceTransportPolicy: store.get(RELAY_KEY) === '1' ? 'relay' : 'all' });
    const peer = { id, sid, pc, sender: null, audio: takeAudio(), offerer, restarts: 0, level: 0, speaking: false, quietSince: 0, failed: false, timer: 0 };
    if (offerer) peer.sender = pc.addTransceiver('audio', { direction: 'sendrecv' }).sender;
    pc.ontrack = e => {
      peer.audio.srcObject = e.streams[0] || new MediaStream([e.track]);
      peer.audio.play().catch(() => { needsTap = true; render(); });
    };
    pc.onconnectionstatechange = () => watchConnection(peer);
    /* Hasta que el estado diga que tiene «Hablar», no se le oye */
    peer.audio.muted = !host.allowed(host.memberOf(id), 'voice');
    peers.set(id, peer);
    if (peer.sender && micWanted() && mic) peer.sender.replaceTrack(mic.track).catch(() => {});
    return offerer ? describe(peer, 'offer') : null;
  }

  function closePeer(id) {
    const peer = peers.get(id);
    if (!peer) return;
    peers.delete(id);
    clearTimeout(peer.timer);
    clearTimeout(peer.answerTimer);
    peer.pc.ontrack = null;
    peer.pc.onconnectionstatechange = null;
    try { peer.pc.close(); } catch (err) { /* ya cerrada */ }
    releaseAudio(peer.audio);
    document.querySelectorAll(`[data-member-row="${id}"]`).forEach(row => row.classList.remove('is-speaking'));
  }

  /* Oferta o respuesta con todos sus candidatos dentro (como mucho GATHER_MS de espera) */
  async function describe(peer, kind, iceRestart = false) {
    const description = kind === 'offer' ? await peer.pc.createOffer({ iceRestart }) : await peer.pc.createAnswer();
    await peer.pc.setLocalDescription(description);
    await gathered(peer.pc);
    if (kind === 'offer') {
      clearTimeout(peer.answerTimer);
      peer.answerTimer = setTimeout(() => {
        if (peers.get(peer.id) === peer && peer.pc.signalingState === 'have-local-offer') restart(peer);
      }, ANSWER_MS);
    }
    return { to: peer.id, to_sid: peer.sid, kind, sdp: peer.pc.localDescription.sdp };
  }

  function gathered(pc) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', check); resolve(); };
      const check = () => { if (pc.iceGatheringState === 'complete') done(); };
      const timer = setTimeout(done, GATHER_MS);
      pc.addEventListener('icegatheringstatechange', check);
    });
  }

  /* Varias señales en una petición: quien entra llama de una vez a todos */
  async function sendSignals(pending) {
    const signals = (await Promise.all(pending.map(item => Promise.resolve(item).catch(() => null)))).filter(Boolean);
    if (!signals.length || !voice) return;
    const sid = voice.sid;
    try {
      const res = await host.api('POST', '/voz/senal', { tab: host.tab, sid, signals });
      /* Ya no estaban en la voz con esa estancia: el estado dirá si vuelven */
      (res?.stale || []).forEach(id => closePeer(id));
    } catch (err) {
      if (voice?.sid !== sid) return;
      if (err?.payload?.reason === 'not_in_voice') return teardown(t('Saliste de la voz.'));
      host.failed(err);
    }
  }

  async function onSignal(data) {
    if (!voice || data.to_sid !== voice.sid) return;
    let peer = peers.get(data.from);
    if (peer && peer.sid !== data.from_sid) { closePeer(data.from); peer = null; }

    if (data.kind === 'bye') return;
    if (data.kind === 'restart') { if (peer?.offerer) restart(peer); return; }
    if (data.kind === 'answer') {
      if (peer?.offerer && peer.pc.signalingState === 'have-local-offer') {
        clearTimeout(peer.answerTimer);
        await peer.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
      }
      return;
    }
    if (data.kind !== 'offer') return;

    /* El servidor ya comprobó a quien llama: se acepta aunque su estado aún no haya llegado */
    if (!peer) {
      createPeer(data.from, data.from_sid, false);
      peer = peers.get(data.from);
    }
    if (peer.offerer) return;
    await peer.pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
    if (!peer.sender) {
      const transceiver = peer.pc.getTransceivers()[0];
      if (transceiver) {
        transceiver.direction = 'sendrecv';
        peer.sender = transceiver.sender;
        if (micWanted() && mic) peer.sender.replaceTrack(mic.track).catch(() => {});
      }
    }
    sendSignals([describe(peer, 'answer')]);
  }

  /* Conectada, perdida un momento o fallida: el reinicio de ICE lo pide siempre quien llamó */
  function watchConnection(peer) {
    const state = peer.pc.connectionState;
    clearTimeout(peer.timer);
    if (state === 'connected') {
      peer.restarts = 0;
      if (peer.failed) { peer.failed = false; render(); }
      return;
    }
    if (state === 'disconnected') peer.timer = setTimeout(() => restart(peer), DISCONNECTED_MS);
    if (state === 'failed') restart(peer);
  }

  function restart(peer) {
    if (!voice || peers.get(peer.id) !== peer || peer.pc.connectionState === 'connected') return;
    if (!host.online(peer.id)) return;
    if (peer.restarts >= RESTART_MAX) {
      if (!peer.failed) {
        peer.failed = true;
        const name = host.memberOf(peer.id)?.name || '';
        host.notice(t('No se pudo conectar la voz con :name.', { name }), 'ph-microphone-slash');
        render();
      }
      return;
    }
    peer.restarts += 1;
    sendSignals([peer.offerer ? describe(peer, 'offer', true) : { to: peer.id, to_sid: peer.sid, kind: 'restart' }]);
  }

  /* --------------------------------------------------------------- Micrófono */
  /* Abierto (con su botón) o «pulsar para hablar» (mientras se mantiene el botón o la tecla V) */
  async function applyMic() {
    if (!voice) return;
    const want = micWanted();
    if (want && !mic) {
      await openMic();
      if (!voice) return;
    }
    const track = micWanted() && mic ? mic.track : null;
    peers.forEach(peer => { peer.sender?.replaceTrack(track).catch(() => {}); });
    clearTimeout(micTimer);
    if (!track && mic) micTimer = setTimeout(() => { if (!micWanted()) closeMic(); }, MIC_IDLE_MS);
    render();
  }

  async function openMic() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      if (!voice) { stream.getTracks().forEach(track => track.stop()); return; }
      const track = stream.getAudioTracks()[0];
      track.onended = () => { closeMic(); if (voice) { voice.open = false; render(); } };
      mic = { stream, track, analyser: null, buffer: null };
      setAudioSession('play-and-record');
      if (audioContext) {
        const analyser = audioContext.createAnalyser();
        analyser.fftSize = 512;
        audioContext.createMediaStreamSource(stream).connect(analyser);
        mic.analyser = analyser;
        mic.buffer = new Float32Array(analyser.fftSize);
      }
    } catch (err) {
      if (!voice) return;
      voice.open = false;
      voice.held = false;
      host.notice(err?.name === 'NotAllowedError' ? t('Permite el micrófono para hablar. Mientras tanto solo escuchas.') : t('No se pudo abrir el micrófono.'), 'ph-microphone-slash');
      patchMuted();
    }
  }

  function closeMic() {
    if (!mic) return;
    mic.track.onended = null;
    mic.stream.getTracks().forEach(track => track.stop());
    mic = null;
    localSpeaking = false;
    setAudioSession('auto');
  }

  /* iOS: con el micrófono abierto la sesión de audio pasa a llamada; al cerrarlo vuelve */
  function setAudioSession(type) {
    try { if (navigator.audioSession) navigator.audioSession.type = type; } catch (err) { /* no lo admite */ }
  }

  function toggleOpen() {
    if (!voice) return;
    if (voice.ptt) return;
    if (!voice.open && !allowedToSpeak()) { host.notice(t('El anfitrión no te dio permiso para hablar.'), 'ph-microphone-slash'); return; }
    voice.open = !voice.open;
    applyMic();
    patchMuted();
  }

  function hold(on) {
    if (!voice?.ptt || voice.held === on) return;
    if (on && !allowedToSpeak()) { host.notice(t('El anfitrión no te dio permiso para hablar.'), 'ph-microphone-slash'); return; }
    voice.held = on;
    applyMic();
  }

  function setPtt(on) {
    if (!voice) return;
    voice.ptt = on;
    voice.open = false;
    voice.held = false;
    store.set(PTT_KEY, on ? '1' : '0');
    applyMic();
    patchMuted();
  }

  /* Lo que los demás ven: silenciado o no. Cada pulsación de «pulsar para hablar» no se cuenta */
  function patchMuted() {
    clearTimeout(mutePatch);
    mutePatch = setTimeout(() => {
      if (!voice) return;
      const muted = voice.ptt || !voice.open;
      if (myMember()?.voice?.muted === muted) return;
      host.api('PATCH', '/voz', { tab: host.tab, muted })
        .then(res => host.applyState(res.state))
        .catch(err => { if (err?.payload?.reason === 'not_in_voice') teardown(t('Saliste de la voz.')); else host.failed(err); });
    }, MUTE_PATCH_MS);
  }

  /* --------------------------------------------------------------- Quién habla */
  /* Remotos: el nivel que trae cada paquete (sin Web Audio, que en Chrome deja mudo el audio de WebRTC) */
  function measure() {
    if (!voice) return;
    const now = performance.now();
    let hearing = false;
    peers.forEach(peer => {
      const source = peer.pc.getReceivers()[0]?.getSynchronizationSources?.()[0];
      const fresh = source && Math.min(Math.abs(now - source.timestamp), Math.abs(Date.now() - source.timestamp)) < 600;
      const level = fresh ? source.audioLevel || 0 : 0;
      const speaking = nextSpeaking(peer, level, now);
      if (speaking !== peer.speaking) {
        peer.speaking = speaking;
        markSpeaking(peer.id, speaking);
      }
      if (speaking && !peer.audio.muted) hearing = true;
    });

    let local = false;
    if (mic?.analyser && micWanted()) {
      mic.analyser.getFloatTimeDomainData(mic.buffer);
      let sum = 0;
      for (let i = 0; i < mic.buffer.length; i++) sum += mic.buffer[i] * mic.buffer[i];
      local = Math.sqrt(sum / mic.buffer.length) > LOCAL_ON;
    }
    if (local !== localSpeaking) {
      localSpeaking = local;
      markSpeaking(me(), local);
    }

    /* Solo con voces que se oyen; la propia nunca (la película colada en el micrófono la dispararía) */
    host.player()?.duck?.(hearing);
  }

  function nextSpeaking(peer, level, now) {
    if (level >= SPEAKING_ON) {
      peer.quietSince = 0;
      return true;
    }
    if (!peer.speaking) return false;
    if (level > SPEAKING_OFF) return true;
    peer.quietSince ||= now;
    return now - peer.quietSince < QUIET_MS;
  }

  function markSpeaking(id, speaking) {
    document.querySelectorAll(`[data-member-row="${id}"]`).forEach(row => row.classList.toggle('is-speaking', speaking));
    if (id === me()) ui?.mic?.classList.toggle('is-speaking', speaking);
  }

  /* party.js volvió a pintar la lista de personas: las filas nuevas no traen el anillo */
  function paintSpeaking() {
    peers.forEach(peer => { if (peer.speaking) markSpeaking(peer.id, true); });
    if (localSpeaking) markSpeaking(me(), true);
  }

  /* ----------------------------------------------------------------- Interfaz */
  function bindUi(ctx) {
    const $ = id => document.getElementById(id);
    ui = {
      bar: $('vpVoice'),
      join: $('vpVoiceJoin'),
      mic: $('vpVoiceMic'),
      ptt: $('vpVoicePtt'),
      leave: $('vpVoiceLeave'),
      count: $('vpVoiceCount'),
      note: $('vpVoiceNote'),
      lead: $('vpVoiceLead'),
      noteBefore: document.querySelector('[data-voice-note="before"]'),
      noteAfter: document.querySelector('[data-voice-note="after"]'),
      tap: $('vpVoiceTap'),
      dock: $('vpVoiceDock'),
      button: $('vpVoiceBtn'),
      mode: $('vpVoiceMode'),
      sound: $('vpVoiceSound')
    };
    if (!ui.bar) { ui = null; return; }
    ctx.on(ui.join, 'click', join);
    ctx.on($('vpVoiceAccept'), 'click', () => { store.set(NOTICE_KEY, '1'); showNotice(null); join(); });
    ctx.on($('vpVoiceCancel'), 'click', () => showNotice(null));
    ctx.on($('vpVoiceOk'), 'click', () => { store.set(NOTICE_KEY, '1'); showNotice(null); });
    ctx.on($('vpVoiceOut'), 'click', () => { store.set(NOTICE_KEY, '1'); showNotice(null); leave(); });
    ctx.on(ui.leave, 'click', leave);
    ctx.on(ui.ptt, 'change', () => setPtt(ui.ptt.checked));
    ctx.on(ui.mode, 'click', e => { e.stopPropagation(); if (voice) setPtt(!voice.ptt); });
    [ui.tap, ui.sound].forEach(button => ctx.on(button, 'click', e => { e.stopPropagation(); unlockAudio(); }));
    /* Los clics en la barra de la derecha no pausan ni muestran los controles del video */
    ctx.on(ui.dock, 'click', e => e.stopPropagation());
    [ui.mic, ui.button].forEach(button => bindMicButton(button, (target, type, handler) => ctx.on(target, type, handler)));
    render();
  }

  /* Entró sola, sin un gesto: el navegador no deja sonar las voces hasta que se toque la página */
  function unlockAudio() {
    if (!needsTap) return;
    needsTap = false;
    if (audioContext && audioContext.state !== 'running') audioContext.resume().catch(() => {});
    peers.forEach(peer => peer.audio.play().catch(() => { needsTap = true; render(); }));
    render();
  }

  /* El mismo botón sirve para los dos modos: un clic abre o silencia; con «pulsar para hablar», mantenerlo */
  function bindMicButton(button, on) {
    if (!button) return;
    on(button, 'click', e => { e.stopPropagation(); if (!voice?.ptt) toggleOpen(); });
    on(button, 'pointerdown', e => {
      if (!voice?.ptt) return;
      e.preventDefault();
      e.stopPropagation();
      try { button.setPointerCapture(e.pointerId); } catch (err) { /* sin captura */ }
      hold(true);
    });
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(type => on(button, type, () => hold(false)));
  }

  function showNotice(mode) {
    noticeMode = mode;
    render();
    if (mode === 'before' && !ui?.note) {
      /* Fuera del reproductor no hay panel: se acepta entrando */
      store.set(NOTICE_KEY, '1');
      noticeMode = null;
      join();
    }
  }

  function micLabel() {
    if (!voice) return t('Micrófono');
    if (!allowedToSpeak()) return t('El anfitrión no te dio permiso para hablar.');
    if (voice.ptt) return t('Mantén pulsado para hablar (V)');
    return voice.open ? t('Silenciar el micrófono (V)') : t('Activar el micrófono (V)');
  }

  /* handHint: el botón de la píldora, sin el del modo al lado, enseña la mano en «pulsar para hablar» */
  function micIcon(handHint = false) {
    if (!voice || !allowedToSpeak()) return 'ph-microphone-slash';
    if (voice.ptt && !voice.held) return handHint ? 'ph-hand-tap' : 'ph-microphone-slash';
    if (voice.ptt) return 'ph-microphone';
    return voice.open ? 'ph-microphone' : 'ph-microphone-slash';
  }

  function render() {
    renderPill();
    if (!ui) return;
    const enabled = !!config() && !!host?.code();
    ui.bar.hidden = !enabled;
    if (!enabled) { if (ui.dock) ui.dock.hidden = true; return; }

    const inVoice = !!voice;
    const count = voiceCount();
    const speaks = inVoice && allowedToSpeak();
    const showsNote = noticeMode === 'before' ? !inVoice : noticeMode === 'after' && inVoice;
    ui.count.textContent = count ? t(':count en la voz', { count }) : t('Nadie en la voz');
    ui.join.hidden = inVoice || noticeMode === 'before';
    ui.join.disabled = joining || !supported() || (!inVoice && count >= (config()?.max || Infinity));
    ui.join.title = !supported() ? t('La voz necesita una conexión segura (HTTPS) y un navegador compatible.') : '';
    ui.note.hidden = !showsNote;
    if (ui.lead) ui.lead.hidden = noticeMode !== 'after';
    if (ui.noteBefore) ui.noteBefore.hidden = noticeMode !== 'before';
    if (ui.noteAfter) ui.noteAfter.hidden = noticeMode !== 'after';
    ui.mic.hidden = !inVoice;
    ui.leave.hidden = !inVoice;
    ui.ptt.closest('label').hidden = !speaks;
    ui.ptt.checked = !!voice?.ptt;
    ui.tap.hidden = !needsTap;

    const live = micWanted() && !!mic;
    [ui.mic, ui.button].forEach(button => {
      if (!button) return;
      button.classList.toggle('is-on', live);
      button.classList.toggle('is-ptt', !!voice?.ptt);
      button.classList.toggle('is-locked', inVoice && !allowedToSpeak());
      button.setAttribute('aria-pressed', String(live));
      button.setAttribute('aria-label', micLabel());
      button.title = micLabel();
      button.innerHTML = `<i class="ph-bold ${micIcon()}"></i>`;
    });
    if (!ui.dock) return;
    ui.dock.hidden = !inVoice;
    ui.dock.classList.toggle('is-live', live);
    if (ui.mode) {
      ui.mode.hidden = !speaks;
      ui.mode.classList.toggle('is-on', !!voice?.ptt);
      ui.mode.setAttribute('aria-pressed', String(!!voice?.ptt));
    }
    if (ui.sound) ui.sound.hidden = !needsTap;
  }

  /* El botón de micrófono del aviso flotante, fuera del reproductor */
  function renderPill() {
    const button = document.querySelector('#partyPill [data-party-mic]');
    if (!button) return;
    button.hidden = !voice;
    if (!voice) return;
    if (!button.dataset.bound) {
      button.dataset.bound = '1';
      bindMicButton(button, (target, type, handler) => target.addEventListener(type, handler));
    }
    const live = micWanted() && !!mic;
    button.classList.toggle('is-on', live);
    button.setAttribute('aria-pressed', String(live));
    button.setAttribute('aria-label', micLabel());
    button.title = micLabel();
    button.innerHTML = `<i class="ph-bold ${micIcon(true)}"></i>`;
  }

  /* En la lista de personas: en la voz, silenciado u oyente (sin «Hablar») */
  function badge(member) {
    if (!member?.voice || member.gone) return '';
    const listener = !host.allowed(member, 'voice');
    const muted = member.voice.muted;
    const [icon, label] = listener
      ? ['ph-headphones', t('En la voz, solo escucha')]
      : muted ? ['ph-microphone-slash', t('En la voz, silenciado')] : ['ph-microphone', t('En la voz')];
    return `<span class="vp-party__voice" title="${esc(label)}"><i class="ph-fill ${icon}" aria-hidden="true"></i><span class="sr-only">${esc(label)}</span></span>`;
  }

  /* ----------------------------------------------------------------- Teclado */
  /* V: abre o silencia; con «pulsar para hablar», hablar mientras se mantiene. Nunca escribiendo */
  const typing = target => target?.closest?.('input, textarea, select, [contenteditable="true"]');
  document.addEventListener('keydown', e => {
    if (!voice || e.key?.toLowerCase() !== 'v' || e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    if (voice.ptt) hold(true);
    else toggleOpen();
  }, true);
  document.addEventListener('keyup', e => { if (voice?.ptt && e.key?.toLowerCase() === 'v') hold(false); }, true);
  window.addEventListener('blur', () => hold(false));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hold(false);
    else if (audioContext?.state !== 'running') audioContext?.resume().catch(() => {});
  });
  /* Cualquier toque o tecla es un gesto: desbloquea el audio de quien entró sola */
  const gesture = () => {
    if (!voice) return;
    if (needsTap) unlockAudio();
    else if (audioContext && audioContext.state !== 'running') audioContext.resume().catch(() => {});
  };
  /* En un toque, el gesto que cuenta es levantar el dedo (pointerup), no apoyarlo */
  ['pointerdown', 'pointerup', 'keydown'].forEach(type => document.addEventListener(type, gesture, true));
  /* Al cerrar la pestaña los demás lo saben ya, sin esperar a que se pierda la conexión */
  window.addEventListener('pagehide', () => {
    if (!voice || !host?.code()) return;
    CF.http.request('DELETE', `${window.CF_ROUTES.party}/${voice.code}/voz`, { tab: host.tab }, { keepalive: true }).catch(() => {});
  });

  /* Para comprobarla (consola, soporte): cada conexión, cómo conecta y si llega audio */
  async function stats() {
    const list = [];
    for (const peer of peers.values()) {
      const report = await peer.pc.getStats();
      let pair = null;
      let inbound = null;
      /* El par en uso es el que elige el transporte: mientras se comprueba que sigue vivo, Chrome lo da como in-progress */
      let chosen = null;
      report.forEach(item => {
        if (item.type === 'transport' && item.selectedCandidatePairId) chosen = report.get(item.selectedCandidatePairId) || chosen;
        /* Firefox no da el transporte: marca el par con selected */
        if (item.type === 'candidate-pair' && (item.selected || (item.nominated && item.state === 'succeeded'))) pair = item;
        if (item.type === 'inbound-rtp' && item.kind === 'audio') inbound = item;
      });
      pair = chosen || pair;
      list.push({
        id: peer.id,
        connection: peer.pc.connectionState,
        local: pair ? report.get(pair.localCandidateId)?.candidateType : null,
        remote: pair ? report.get(pair.remoteCandidateId)?.candidateType : null,
        bytesReceived: inbound?.bytesReceived || 0,
        audioLevel: inbound?.audioLevel ?? null,
        muted: peer.audio.muted,
        speaking: peer.speaking
      });
    }
    return { sid: voice?.sid || null, mic: !!mic, live: micWanted() && !!mic, ptt: !!voice?.ptt, peers: list };
  }

  CF.partyVoice = {
    init(voiceHost) { host = voiceHost; },
    stats,
    /* party.js: llegó un estado nuevo de la sala */
    stateChanged() { reconcilePeers(); render(); autoJoin(); },
    /* party.js: la sala terminó para esta pestaña, o entra en otra */
    ended() { clearTimeout(autoTimer); teardown(); },
    bindUi,
    playerChanged(bridge) {
      if (!bridge) { ui = null; host?.player()?.duck?.(false); }
    },
    render,
    badge,
    paintSpeaking,
    active: () => !!voice,
    toggleMic: () => { if (voice?.ptt) return; toggleOpen(); }
  };

  if (CF.party?.voiceHost) CF.partyVoice.init(CF.party.voiceHost);
})();
