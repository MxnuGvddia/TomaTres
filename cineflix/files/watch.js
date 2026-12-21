/* ==========================================================================
   CineFlix · Reproductor HLS (hls.js) con subtítulos de OpenSubtitles.org
   - Fuentes: scraper vía proxy HLS del mismo origen (/sp/hls/…). El menú
     "Calidad" une las resoluciones de todas las fuentes: elegir una de otra
     fuente cambia de servidor sin perder la posición.
   - Subtítulos: Español e Inglés se descargan solos; los demás idiomas van en
     "Ver otros" y se cargan de OpenSubtitles.org (el más descargado se activa
     solo). Se dibujan en una capa propia con retardo y estilo personalizables.
   - Audio y servidores tienen su propio botón. El idioma del audio reúne los de
     todos los servidores ("Español latino"…) y cambia de pista o de servidor. Sin
     un idioma elegido suena el de la página: el latino en español, el italiano en
     italiano y, si no lo hay (o en los demás idiomas), el original del título.
   - Progreso: cada 15 s, al pausar y al salir (también al navegar sin recargar).
   - TV: botón de Google Cast (Chrome/Edge); la TV reproduce y este reproductor
     queda como mando a distancia.
   - CineFlix Party: la sala vive en core/party.js (CF.party), que sigue y mueve este
     reproductor por un puente (partyBridge) y dice qué controles puede usar cada uno.
   ========================================================================== */
(function () {
  const t = (text, params) => window.CF.t(text, params);
  /* hls.js desde el sitio (public/assets/vendor): también sin conexión */
  const hlsScript = () => window.CF_ROUTES?.vendor?.hls;
  /* Visto hasta aquí cuenta como terminado (config cineflix.playback.completed_threshold): una descarga empieza de nuevo */
  const COMPLETED_THRESHOLD = 0.92;
  /* Cada cuánto se guarda la posición mientras suena (al pausar y al salir, en el acto). Cada guardado es una
     petición a PHP por espectador: con 15 s eran casi la mitad de todo lo que atendía el servidor (nov/2026) */
  const PROGRESS_SAVE_MS = 30000;
  /* Códec del HEVC del Servidor 7 (hev1, Main, nivel 4.0), en MP4 o en el HLS fMP4 que el proxy saca de su DASH:
     solo se ofrece si el navegador lo decodifica */
  const HEVC_MP4 = 'video/mp4; codecs="hev1.1.6.L120.90"';
  const CAST_SDK = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
  let player = null;
  /* El contexto de Google Cast se configura una sola vez por carga del sitio */
  let castConfigured = false;

  CF.page('watch', {
    init(ctx) { stopCastPresence(); player = createPlayer(ctx); },
    destroy() { player?.destroy(); player = null; }
  });

  /* ------------------------------------------------ Presencia (Sistema) */
  /* Latido y despedida de un reproductor (Sistema → «Personas en el reproductor»), con lo que
     hace (App\Enums\PlayerState), el número del servidor, si transmite a una TV, si la página está oculta, su papel en una party,
     si está en su voz y de dónde llegó la visita (document.referrer: la página de la entrada, que la navegación sin recargar no cambia) */
  function sendBeat(tab, playing, { state = null, server = null, cast = false, direct = false, party = null, voice = false } = {}) {
    if (!window.CF_ROUTES?.playerHeartbeat) return;
    CF.http.request('POST', window.CF_ROUTES.playerHeartbeat, { tab, playing: !!playing, state, server, cast: !!cast, hidden: document.hidden, direct: !!direct, party, voice: !!(party && voice), referrer: document.referrer || null })
      .catch(() => { /* solo es una estadística */ });
  }

  /* Lo que hace la TV en el latido: reproduciendo, cargando o en pausa (también al terminar). Un
     estado que aún no llegó (la TV sin sincronizar tras despertar el teléfono) va como null: el
     servidor se queda con el último, en vez de dar la TV por pausada */
  function castBeatState(playerState) {
    const S = window.chrome?.cast?.media?.PlayerState;
    if (!S) return null;
    return { [S.PLAYING]: 'playing', [S.BUFFERING]: 'buffering', [S.PAUSED]: 'paused', [S.IDLE]: 'paused' }[playerState] ?? null;
  }

  /* El id de la pestaña con el que la TV pide el video (?cast= en su URL). Algunos estados de la TV
     llegan sin el customData del video (lo trae otra vez getStatus); la URL nunca falta */
  function castTabOf(media) {
    try { return new URL(media?.media?.contentId || '').searchParams.get('cast'); } catch { return null; }
  }

  /* Al salir (sendBeacon, con el token CSRF en el cuerpo) */
  function sendLeaving(tab) {
    if (!window.CF_ROUTES?.playerHeartbeat) return;
    const body = new FormData();
    body.append('_token', CF.http.token());
    if (window.CF_EMBED?.token) body.append('_embed', window.CF_EMBED.token);
    body.append('tab', tab);
    body.append('leaving', '1');
    navigator.sendBeacon(window.CF_ROUTES.playerHeartbeat, body);
  }

  /* Transmisión que sigue en la TV tras salir del reproductor (se navega por el sitio): la
     persona sigue contando, con el mismo id, mientras la TV tenga ese título; cuando la TV
     termina o pasa a otro video, al cerrar la pestaña o al abrir otro reproductor, se despide */
  let castPresence = null;
  function keepCastPresence(tab, key, castServer = null) {
    stopCastPresence();
    const leave = () => sendLeaving(tab);
    const tick = () => {
      const S = window.chrome?.cast?.media?.PlayerState;
      const media = window.cast?.framework?.CastContext.getInstance().getCurrentSession()?.getMediaSession();
      if (!S || !media || (media.media?.customData?.cineflix !== key && castTabOf(media) !== tab) || media.playerState === S.IDLE) { stopCastPresence(); return; }
      const state = castBeatState(media.playerState);
      sendBeat(tab, state === 'playing' || state === 'buffering', { state, server: media.media?.customData?.server ?? castServer, cast: true });
    };
    castPresence = { leave, timer: setInterval(tick, 30000) };
    window.addEventListener('pagehide', leave);
    tick();
  }

  function stopCastPresence() {
    if (!castPresence) return;
    const { leave, timer } = castPresence;
    castPresence = null;
    clearInterval(timer);
    window.removeEventListener('pagehide', leave);
    leave();
  }

  function createPlayer(ctx) {
    const { $, esc, fmt, clamp, debounce, loadScript } = CF.util;
    const ui = CF.ui;
    const party = CF.party;

    const root = $('#player');
    if (!root) return null;

    const video = $('#video');
    const vp = $('#vp');
    const cuesEl = $('#vpCues');
    const menu = $('#vpMenu');
    const ccBtn = $('#vpCc');
    const settingsBtn = $('#vpSettings');
    const audioBtn = $('#vpAudio');
    const serversBtn = $('#vpServers');
    const audioOffer = $('#vpAudioOffer');
    const data = root.dataset;
    /* Una descarga de este navegador (/descargas/ver?id=…): sin fuentes del servidor, latido, Party
       ni TV; el video sale de /offline/<id>/…, que sirve el service worker. Ver loadLocal() */
    const local = data.mode === 'local';
    /* El reproductor para otros sitios (/embed): sin cuenta, progreso, Party ni TV. Sigue las opciones de
       su URL y avisa de lo que pasa a la página que lo incrusta (core/embed.js, CF.embed) */
    const embed = data.mode === 'embed' ? CF.embed || null : null;
    const embedOptions = embed?.options || {};
    let localRecord = null;
    /* Mientras se ve, la descarga no se borra (la descarga inteligente espera): CF.downloads.hold */
    let releaseLocal = null;

    /* ----------------------------------------------------- Preferencias */
    const stored = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch (e) { return fallback; } };
    const remember = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* sin almacenamiento */ } };
    const prefs = { ...stored('cf.player', {}) };
    const savePrefs = () => remember('cf.player', prefs);
    if (embedOptions.audio) prefs.audio = String(embedOptions.audio).toLowerCase();
    if (embedOptions.sub) prefs.subtitles = embedOptions.sub;

    const STYLE_DEFAULTS = (() => { try { return JSON.parse(data.styleDefaults || '{}'); } catch (e) { return {}; } })();
    const COLORS = [['white', t('Blanco'), '#FFFFFF'], ['yellow', t('Amarillo'), '#FDE047'], ['cyan', t('Cian'), '#67E8F9'], ['green', t('Verde'), '#86EFAC'], ['pink', t('Rosa'), '#F9A8D4']];
    const BACKGROUNDS = { none: t('Ninguno'), translucent: t('Translúcido'), solid: t('Opaco') };
    const FONTS = {
      inter: ['Inter', "'Inter', system-ui, sans-serif"],
      sora: ['Sora', "'Sora', system-ui, sans-serif"],
      serif: ['Serif', "Georgia, 'Times New Roman', serif"],
      mono: ['Mono', "ui-monospace, 'SFMono-Regular', Consolas, monospace"]
    };
    const EDGES = {
      none: [t('Ninguno'), 'none'],
      shadow: [t('Sombra'), '0 2px 4px rgb(0 0 0 / .9), 0 0 2px rgb(0 0 0 / .8)'],
      outline: [t('Borde'), '-1.5px -1.5px 0 #000, 1.5px -1.5px 0 #000, -1.5px 1.5px 0 #000, 1.5px 1.5px 0 #000, 0 0 2px #000'],
      raised: [t('Relieve'), '1px 1px 0 #000, 2px 2px 0 rgb(0 0 0 / .7), 3px 3px 3px rgb(0 0 0 / .5)']
    };
    const RANGES = { size: [60, 220, 5], opacity: [0, 100, 5], position: [0, 30, 1] };

    /* Solo claves conocidas con valores válidos (igual que App\Support\SubtitleStyle) */
    const normalizeStyle = raw => {
      const s = { ...STYLE_DEFAULTS };
      const src = raw && typeof raw === 'object' ? raw : {};
      if (COLORS.some(([k]) => k === src.color)) s.color = src.color;
      if (src.background in BACKGROUNDS) s.background = src.background;
      if (src.font in FONTS) s.font = src.font;
      if (src.edge in EDGES) s.edge = src.edge;
      Object.entries(RANGES).forEach(([k, [min, max]]) => { if (Number.isFinite(Number(src[k]))) s[k] = clamp(Math.round(Number(src[k])), min, max); });
      if (typeof src.bold === 'boolean') s.bold = src.bold;
      return s;
    };

    const state = {
      payload: null,
      sources: [],
      seenUrls: new Set(),   /* URL de cada fuente recibida: la misma no se añade dos veces */
      stream: null,          /* El stream de las fuentes (sources_stream_url) mientras llegan: close() lo corta */
      sourcesStarted: false, /* ya se eligió la primera fuente */
      sourceIndex: 0,
      connecting: false,     /* se prueba la fuente sourceIndex: su video aún no arrancó */
      sourceHeights: {},     /* índice de fuente → alturas leídas de su master */
      hls: null,
      directNow: false,      /* la clave y los segmentos de la fuente en curso salen de su CDN (video directo) */
      directErrors: 0,       /* errores seguidos pidiéndoselos al CDN */
      directOff: new Set(),  /* índices de fuente a los que el video directo les falló: van por el proxy */
      tracks: [],            /* { id, language, languageName, catalogCode, label, release, url, source, auto, hi, fileId, origin, cues } */
      activeTrack: null,
      pending: new Set(),    /* idiomas automáticos que aún se están descargando */
      requested: new Set(),  /* idiomas ya pedidos a OpenSubtitles (una vez por idioma) */
      polling: false,
      delay: 0,
      style: normalizeStyle(stored('cf.subtitleStyle', null)),
      panel: '',
      versions: null,        /* { code, name, back } */
      languages: null,
      languagesLoading: false,
      languagesError: null,
      candidates: {},        /* code → { loading, error, items } */
      downloading: null,
      langCode: null,
      lastSaved: 0,
      resumeApplied: false,
      skips: null,           /* { duration, segments } de TheIntroDB: el recap, la intro y los créditos (ver checkSkips) */
      failedSources: new Set(),
      resolving: new Map(),     /* servidor conocido → su resolución bajo demanda en curso (ensureResolved) */
      streamServers: new Set(), /* servidores conocidos que resuelve ahora el stream principal (pedidos con «servidores») */
      serverWaiters: new Map(), /* servidor → quienes esperan a que se resuelva (waitForServer) */
      awaiting: -1,             /* la fuente conocida que va a sonar en cuanto se resuelva su servidor (playPending) */
      onDemand: 0,              /* resoluciones bajo demanda que el reproductor pidió solo en esta apertura (como mucho ON_DEMAND_MAX) */
      handPicked: false,     /* alguien eligió servidor, idioma o calidad en los menús: ya no se cambia solo a una vía más barata */
      pickedServer: null,    /* el número del servidor que se eligió en el menú de servidores: si va lento, no se cambia por otro */
      wantAudio: null,       /* idioma de audio pedido al cambiar de servidor */
      audioOffered: false,   /* el aviso de otro idioma sale una sola vez por video */
      offerTimer: 0,
      castOffered: false,    /* la sugerencia de verlo en la TV, también */
      castOfferTimer: 0,
      startedAt: 0,
      mediaRecoveries: 0,
      outageSince: 0,        /* cuándo empezó el corte de nuestro servidor que se está esperando (0: ninguno; ver OUTAGE) */
      scraperUpAt: 0,        /* cuándo salió la última petición a nuestro proxy que contestó el scraper (ver scraperAnswers) */
      scraperProbeAt: 0,     /* la última comprobación de que el scraper contesta durante un corte (probeScraper) */
      mp4Listeners: null,    /* AbortController de los listeners del MP4 que suena */
      timers: new Set(),
      challenge: false,      /* el desafío de Turnstile antes de buscar fuentes no fue inmediato (ver TURNSTILE_SLOW_MS) */
      raf: 0,
      destroyed: false
    };

    const later = (fn, ms) => { const id = setTimeout(() => { state.timers.delete(id); fn(); }, ms); state.timers.add(id); return id; };
    const cancel = id => { clearTimeout(id); state.timers.delete(id); };
    /* El pre-roll y el mid-roll (#vpVast, ver «Anuncio de video»): null si este reproductor no los lleva */
    let videoAds = null;

    /* ---------------------------------------------------------------- UI */
    /* El anuncio del reproductor (Sistema → Anuncios, #vpAd dentro del cargador) solo sale mientras se
       buscan fuentes o servidores (searching): nunca al conectar, al cargar, en la pausa ni en una sala
       de Party. core/ads.js lo rellena la primera vez que se muestra */
    const searchAd = $('#vpAd');
    /* buffering: el video ya está abierto y solo espera datos (tras un salto, o se acabó lo cargado). Los
       controles siguen a mano, también los botones del centro del móvil, para seguir saltando (ver seekBy) */
    /* verify: es la verificación de Turnstile (is-verifying); todos los avisos van en blanco sobre la imagen oscurecida (components.css) */
    const loader = (text, { searching = false, buffering = false, verify = false } = {}) => {
      $('#vpLoader').hidden = !text;
      $('#vpLoader').classList.toggle('is-verifying', !!text && verify);
      if (text) $('#vpLoaderText').textContent = text;
      vp.classList.toggle('is-buffering', !!text && buffering);
      if (searchAd) searchAd.hidden = !(text && searching) || party.active() || !!window.CF_STATE?.party;
    };
    const message = (title, text, { retry = true, code = 'playback' } = {}) => {
      loader(false);
      $('#vpMessage').hidden = false;
      $('#vpMessageTitle').textContent = title;
      $('#vpMessageText').textContent = text || '';
      $('#vpRetry').hidden = !retry;
      heartbeatSoon();
      embed?.emit('error', { code, title, message: text || '' });
    };
    /* El embed rechazado por sus topes o en un sitio bloqueado (EnforceEmbedLimits): 429 o 403 con embed_limit */
    const embedRefusal = async res => {
      if (!embed || ![403, 429].includes(res.status)) return null;
      const refusal = await res.clone().json().catch(() => null);
      return refusal?.embed_limit ? refusal : null;
    };
    const embedStopped = refusal => {
      state.moreLoading = false;
      const blocked = refusal.embed_limit === 'blocked';
      message(blocked ? t('No disponible en este sitio') : t('Límite alcanzado'), refusal.message, { retry: !blocked, code: blocked ? 'blocked' : 'limit' });
    };
    let toastTimer;
    const flash = text => {
      const toast = $('#vpToast');
      toast.textContent = text;
      toast.hidden = false;
      cancel(toastTimer);
      toastTimer = later(() => { toast.hidden = true; }, 2200);
    };
    const number = n => new Intl.NumberFormat(CF.lang).format(n || 0);
    /* Con un decimal y el separador del idioma: 0,5 en español, 0.5 en inglés */
    const decimal = n => new Intl.NumberFormat(CF.lang, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(n);
    /* Nombre de un idioma dentro de una frase: en minúsculas («en español latino»), salvo en inglés, que lo escribe con mayúscula */
    const inSentence = name => (CF.locale === 'en' ? name : name.charAt(0).toLocaleLowerCase(CF.lang) + name.slice(1));
    const heightLabel = h => (h >= 2160 ? '4K' : `${h}p`);
    /* Altura "efectiva" del rótulo Np: un 1920x800 panorámico es 1080p (cuenta la
       anchura), redondeada hacia abajo al escalón estándar como hace el scraper:
       un 1728x720 es 720p, no "972p" */
    const QUALITY_STEPS = [2160, 1440, 1080, 720, 480, 360, 240];
    const effectiveHeight = (width, height) => {
      const h = Math.max(height || 0, Math.round((width || 0) * 9 / 16));
      return QUALITY_STEPS.find(step => h >= step) || h;
    };
    const levelHeight = level => effectiveHeight(level?.width, level?.height);
    /* Calidades de las cuentas: lo que sale por un proxy de salida le llega a un invitado como mucho en
       locked_above (lo dice el servidor). Las de encima siguen en el master, al final, pero su lista
       responde 401: se enseñan con candado y piden iniciar sesión. Si ninguna queda por debajo, la más
       baja se ve igual (el scraper hace lo mismo, con los mismos escalones de effectiveHeight) */
    const lockedAbove = index => state.sources[index]?.locked_above || 0;
    const isLocked = (index, height, heights = state.sourceHeights[index] || []) => {
      const cap = lockedAbove(index);
      if (!cap || !height || height <= cap) return false;
      const known = heights.filter(Boolean);
      return known.some(h => h <= cap) || height !== Math.min(...known);
    };
    /* Cada proveedor tiene un número fijo (lo da el servidor): "Servidor 3" es siempre el
       mismo, llegue cuando llegue. El proveedor de origen nunca se muestra al usuario */
    const serverName = index => (state.sources[index]?.local ? t('Descargada') : t('Servidor :n', { n: state.sources[index]?.server ?? index + 1 }));
    /* Índices de las fuentes en el orden de sus números (para listarlas) */
    const byServerNumber = () => state.sources.map((s, i) => i).filter(i => !state.sources[i].retired).sort((a, b) => (state.sources[a].server ?? a + 1) - (state.sources[b].server ?? b + 1));
    /* Las fuentes con el mismo número son un solo servidor con varios idiomas (el 12: Latino,
       Castellano y Subtitulado, cada uno su video): una fila en la lista, y el idioma se cambia
       desde el botón de audio */
    const serverKey = index => state.sources[index]?.server ?? index + 1;
    const sameServer = (a, b) => serverKey(a) === serverKey(b);
    const serverMembers = index => state.sources.map((s, i) => i).filter(i => sameServer(i, index) && !state.sources[i].retired);
    const serverGroups = () => {
      const groups = new Map();
      byServerNumber().forEach(i => groups.set(serverKey(i), [...(groups.get(serverKey(i)) || []), i]));
      return [...groups.values()];
    };
    /* Fuentes conocidas (known_sources del payload): su servidor ya las tuvo y se ofrecen al instante, sin
       URL; se resuelven al reproducirlas (playPending). La que su servidor ya no trae (otro idioma) queda
       retirada (retired) y no se ve */
    const isPending = index => !!state.sources[index]?.pending;
    const usable = index => !!state.sources[index] && !state.sources[index].retired && !state.failedSources.has(index);
    const audioNames = codes => (codes || []).map(code => audioName(code)).join(', ');
    /* "en · English" → "English"; "en-0" → "" (el código de idioma ya se muestra aparte) */
    const trackName = label => String(label || '').replace(/^[a-z]{2,3}(?:-\d+)?(?:\s*·\s*|$)/i, '');
    const errorMessage = (err, fallback) => (err?.status === 429
      ? t('Demasiadas solicitudes seguidas. Espera un minuto e inténtalo de nuevo.')
      : (err?.payload?.message || fallback));

    /* Ocultar controles por inactividad (no con un menú o la información abiertos) */
    const info = $('#vpInfo');
    const infoOpen = () => info.classList.contains('is-open');
    let idleTimer;
    const wake = () => {
      root.classList.remove('is-idle');
      vp.classList.remove('is-idle');
      cancel(idleTimer);
      const sleep = () => {
        /* Mientras carga siguen a la vista: se sigue saltando sin un toque de más para despertarlos */
        if (vp.classList.contains('is-buffering')) { idleTimer = later(sleep, 1000); return; }
        if (!video.paused && menu.hidden && !infoOpen() && !episodesOpen() && !party.panelOpen()) { root.classList.add('is-idle'); vp.classList.add('is-idle'); }
      };
      idleTimer = later(sleep, 3000);
    };
    /* En teléfonos y tablets los despierta el touchstart; el mousemove y el click que
       el navegador simula tras cada toque no cuentan: si no, volvían a mostrar los
       controles que el toque en la imagen acababa de ocultar */
    const touchUi = window.matchMedia('(hover: none)').matches;
    /* Teléfono en vertical: la barra solo lleva lo básico y el resto (.vp-secondary en app.css, misma medida) va en Ajustes */
    const COMPACT_BAR = window.matchMedia('(max-width: 520px)');
    ['mousemove', 'touchstart', 'keydown', 'click'].forEach(ev => ctx.on(root, ev, () => {
      if (touchUi && (ev === 'mousemove' || ev === 'click')) return;
      wake();
    }, { passive: true }));

    /* ------------------------------------------------------- Fuentes HLS */
    /* Cloudflare Turnstile (core/turnstile.js): un token por búsqueda de fuentes de este título, que va con
       la primera petición (el stream, o el fetch si no lo hay). Con él, el servidor deja buscar ese título en
       esta sesión unos minutos sin otro (el respaldo si se corta el stream, las tandas extra). El widget se
       monta al abrir el reproductor, para que el token esté listo cuando llegue el payload, y se quita al
       salir; reintentar pide otro. Mientras falta el token, el cargador dice «Verificando que no eres un robot…»
       (con el anuncio, como al buscar fuentes) y, si Cloudflare pide un clic, que lo haga. Cuando el desafío no es
       inmediato (pide un clic o tarda más de TURNSTILE_SLOW_MS), el latido lo cuenta en Sistema → Rendimiento
       (estado «Turnstile», App\Enums\PlayerState) */
    const TURNSTILE_SLOW_MS = 3000;
    const challenging = on => {
      if (state.challenge === on) return;
      state.challenge = on;
      heartbeatSoon();
    };
    let askingClick = false;
    const verifying = () => loader(askingClick ? t('Confirma que eres una persona para ver el video.') : t('Verificando que no eres un robot…'), { searching: true, verify: true });
    const human = !local && CF.turnstile?.enabled('sources') && $('#vpTurnstile')
      ? CF.turnstile.mount($('#vpTurnstile'), {
        action: 'sources',
        /* Con el token, el widget se va: su «¡Operación exitosa!» no se queda encima del video */
        hideWhenDone: true,
        onInteractive: on => {
          askingClick = on;
          if (state.destroyed || state.sourcesStarted) return;
          verifying();
          if (on) challenging(true);
        }
      })
      : null;
    ctx.cleanup(() => human?.remove());
    const humanFailed = () => message(t('No pudimos comprobar que eres una persona'), t('La verificación de seguridad de Cloudflare no se completó. Vuelve a intentarlo.'), { code: 'turnstile' });
    /* El servidor rechazó la búsqueda por Turnstile (403 con «turnstile»), no por otra cosa */
    const rejectedByTurnstile = async res => res.status === 403 && (await res.clone().json().catch(() => null))?.turnstile === true;

    async function loadPayload() {
      embed?.emit('loading');
      /* El pre-roll sale ya, mientras los servidores se buscan detrás; la película empieza al terminar */
      videoAds?.openPreroll();
      if (human && !human.ready()) verifying();
      else loader(t('Buscando fuentes…'), { searching: true });
      $('#vpMessage').hidden = true;
      try {
        const res = await fetch(data.sourcesUrl, { credentials: 'same-origin', headers: { Accept: 'application/json', ...CF.embedHeaders?.() }, signal: ctx.signal });
        if (res.status === 429) throw new Error(t('Demasiadas solicitudes. Espera unos segundos.'));
        if (!res.ok) throw new Error(t('El servidor respondió :status.', { status: res.status }));
        state.payload = await res.json();
      } catch (err) {
        if (state.destroyed) return;
        return message(t('No pudimos conectar'), err.message, { code: 'network' });
      }
      if (state.destroyed) return;

      const p = state.payload;
      if (p.subtitle_style) state.style = normalizeStyle(p.subtitle_style);
      applyStyle();
      loadSkips(p);
      /* Con cuenta, la reproducción automática de su perfil también en este navegador: una descarga la sigue sin conexión */
      if (window.CF_STATE?.authenticated && typeof p.autoplay_next === 'boolean' && prefs.autoplayNext !== p.autoplay_next) {
        prefs.autoplayNext = p.autoplay_next;
        savePrefs();
      }

      (p.subtitles || []).forEach(subtitle => addTrack(fromServer(subtitle)));
      /* Los servidores que ya se sabe que lo tienen: en el menú desde ya, y se resuelven al elegirlos */
      if (addKnownSources(p.known_sources)) party.sourcesArrived();

      /* El payload no trae fuentes: se buscan en sus URL firmadas, por Server-Sent Events servidor a
         servidor o, sin stream, las rápidas y después las tandas. Sin ninguna URL (el título no tiene
         id de IMDb) se muestra su error. Con Turnstile, antes el token de esta búsqueda */
      let proof = null;
      if (human && (p.sources_stream_url || p.fallback_url)) {
        if (!human.ready()) verifying();
        const slow = later(() => challenging(true), TURNSTILE_SLOW_MS);
        try {
          proof = await human.token();
        } catch (err) {
          if (state.destroyed || err?.code === 'removed') return;
          console.warn('[player] Turnstile no dio un token', err?.code || err);
          return humanFailed();
        } finally {
          cancel(slow);
          if (!state.destroyed) challenging(false);
        }
        if (state.destroyed) return;
        loader(t('Buscando fuentes…'), { searching: true });
      }
      if (p.sources_stream_url) return streamSources(p, proof);
      if (p.fallback_url) return fallbackToFetch(p, proof);
      await startWithSources(p);
    }

    /* Una búsqueda de fuentes: por POST, con el token CSRF, a la URL firmada que dio el payload. La primera
       de cada título lleva además el token de Turnstile (proof). body: los servidores conocidos que se
       piden ({ servidores, solo }) */
    const searchSources = (url, accept, signal, proof = null, body = null) => fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { Accept: accept, 'X-CSRF-TOKEN': CF.http.token(), 'X-Requested-With': 'XMLHttpRequest', ...CF.embedHeaders?.(), ...(proof ? { 'X-Turnstile-Token': proof } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal
    });

    /* Un stream de Server-Sent Events pedido por POST (EventSource solo sabe GET): onEvent(evento, data)
       con cada uno; termina cuando el servidor cierra la conexión, y falla si no llega a abrirse (con su
       status y turnstile: true si lo rechazó Turnstile) */
    async function readEventStream(url, signal, onEvent, proof = null, body = null) {
      const res = await searchSources(url, 'text/event-stream', signal, proof, body);
      if (!res.ok || !res.body) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status, turnstile: await rejectedByTurnstile(res), embed: await embedRefusal(res) });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = (frame.match(/^event: ?(.*)$/m) || [])[1];
          const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
          if (event) onEvent(event, data);
        }
      }
    }

    /* Con las fuentes que haya: sin ninguna, se espera a la primera tanda de servidores extra que
       traiga alguno (fetch por fases); después arranca la de la calidad preferida y llegan las demás */
    async function startWithSources(p) {
      if (!state.sources.length && p.more_sources_urls?.length) {
        loader(t('Buscando más servidores…'), { searching: true });
        await loadMoreSources();
        if (state.destroyed) return;
      }

      if (!state.sources.length) {
        return message(t('Video no disponible'), p.error || t('No encontramos una fuente para este título.'));
      }

      startFirstSource();
      loadMoreSources();
    }

    /* En una sala, el servidor de la sala puede llegar en otra tanda: se le espera un poco antes de
       arrancar con otro (con cada tanda se vuelve a mirar). Si llega más tarde, sourcesArrived cambia a él */
    const PARTY_SERVER_WAIT_MS = 5000;
    function waitsForRoomServer() {
      const server = party.server();
      if (!server || !state.moreLoading || roomSourceIndex(server, party.audio()) >= 0) return false;
      state.partyWaitUntil ||= Date.now() + PARTY_SERVER_WAIT_MS;
      const left = state.partyWaitUntil - Date.now();
      if (left <= 0) return false;
      state.partyWaitTimer ||= later(() => { state.partyWaitTimer = 0; if (!state.sourcesStarted && !state.destroyed) startFirstSource(); }, left);
      return true;
    }

    /* El servidor de la sala o el que se elige solo (autoSource) */
    function startFirstSource() {
      if (waitsForRoomServer()) return;
      state.sourcesStarted = true;
      const roomIndex = party.server() ? roomSourceIndex(party.server(), party.audio()) : -1;
      playSource(roomIndex >= 0 ? roomIndex : autoSource(), { height: preferredHeight(), auto: roomIndex < 0 });
    }

    const parseEvent = data => { try { return JSON.parse(data) || {}; } catch (err) { return {}; } };

    /* Fuentes por Server-Sent Events: cada servidor llega en cuanto el scraper lo resuelve y se suma
       a la lista; con el primero que trae video empieza la reproducción. El servidor cierra con "done"
       (como mucho a los 5 min). Si la conexión falla antes, se sigue con el fetch de siempre.
       Con servidores conocidos (known_sources) el video arranca enseguida con el que se elige solo: si
       es uno de ellos, este mismo stream lo resuelve («servidores»), sin otro token de Turnstile */
    const STREAM_MAX_MS = 310000;
    function streamSources(p, proof = null) {
      loader(t('Buscando servidores…'), { searching: true });
      state.moreLoading = true;
      const controller = new AbortController();
      ctx.signal.addEventListener('abort', () => controller.abort(), { once: true });
      const stream = { close: () => controller.abort() };
      state.stream = stream;
      let finished = false;
      const stop = () => {
        finished = true;
        controller.abort();
        if (state.stream === stream) state.stream = null;
        cancel(limit);
        releaseStreamServers();
      };
      const limit = later(() => { if (!finished) { stop(); sourcesDone(t('La búsqueda de servidores tardó demasiado. Inténtalo de nuevo.')); } }, STREAM_MAX_MS);
      const parse = parseEvent;
      const pick = state.sources.length ? autoSource() : -1;
      const ask = isPending(pick) ? [state.sources[pick].server] : [];
      ask.forEach(server => state.streamServers.add(server));

      const onEvent = (event, data) => {
        if (finished || state.destroyed) return;
        if (event === 'done') {
          stop();
          return sourcesDone(parse(data).error);
        }
        if (event === 'outcome') return sourceOutcome(parse(data));
        if (event !== 'sources') return;
        const added = addSources(parse(data).sources);
        if (!added.length) return;
        if (!state.sourcesStarted) {
          startFirstSource();
          rerender('quality', 'source', 'audio', 'cc');
        } else {
          moreSourcesArrived(added);
        }
      };
      /* Sin "done": la conexión se cortó (o no llegó a abrirse). Se sigue por fases, sin repetir lo que
         ya llegó (sin otro token: vale el de este título). Si lo rechazó Turnstile, el fetch también lo
         haría: se avisa y «Reintentar» pide otro token */
      const cut = err => {
        if (finished || state.destroyed) return;
        stop();
        if (err?.embed) return embedStopped(err.embed);
        if (err?.turnstile && !state.sources.length) {
          state.moreLoading = false;
          return humanFailed();
        }
        console.warn('[player] el stream de fuentes se cortó; se piden por fases', err?.message || err || '');
        fallbackToFetch(p);
      };
      readEventStream(p.sources_stream_url, controller.signal, onEvent, proof, ask.length ? { servidores: ask } : null).then(() => cut(), cut);
      if (state.sources.length && !state.sourcesStarted) {
        startFirstSource();
        rerender('quality', 'source', 'audio', 'cc');
      }
    }

    /* Ya no llegan más servidores por el stream */
    function sourcesDone(error) {
      state.moreLoading = false;
      if (!state.sources.some((s, i) => usable(i)) && !state.resolving.size) {
        return message(t('Video no disponible'), error || t('No encontramos una fuente para este título.'), { code: 'not_found' });
      }
      if (!state.sourcesStarted) startFirstSource();
      moreSourcesArrived([]);
    }

    /* ------------------------------------------- Servidores conocidos (pendientes) */
    /* Las fuentes de los servidores que ya tuvieron el título (known_sources): en el menú desde ya, sin
       URL, con las calidades que se recuerdan (probeSources no las pide). Las que solo existen en HEVC no
       entran en un navegador que no lo decodifica. Devuelve cuántas entraron */
    function addKnownSources(list) {
      let added = 0;
      (list || []).forEach(src => {
        if (!src?.pending || !Number.isInteger(src.server)) return;
        if (src.codec === 'hevc' && !canPlayHevc(src.format)) return;
        const id = state.sources.length;
        state.sources.push({ ...src, url: null, tracks: [], id });
        state.sourceHeights[id] = (src.heights || []).length ? src.heights : (src.height ? [src.height] : []);
        added++;
      });
      return added;
    }

    /* Cómo terminó un servidor en una búsqueda (evento «outcome»): con «ok», sus fuentes conocidas que no
       llegaron ya no las tiene (un idioma que perdió); con «missing» o «failed», ninguna */
    function sourceOutcome({ server, status } = {}) {
      if (!Number.isInteger(server)) return;
      state.sources.forEach((s, i) => {
        if (!s.pending || s.server !== server) return;
        if (status === 'ok') s.retired = true;
        else state.failedSources.add(i);
      });
      wakeServer(server, status === 'ok' ? 'ok' : 'failed', { final: true });
      rerender('source', 'audio', 'quality');
    }

    const waitForServer = server => new Promise(resolve => state.serverWaiters.set(server, [...(state.serverWaiters.get(server) || []), resolve]));
    /* Avisa a quien espera a ese servidor: 'ok' (llegó algo suyo), 'failed' o 'gone' (nadie lo va a
       resolver). final: ya no lo resuelve el stream principal */
    function wakeServer(server, result, { final = false } = {}) {
      if (final) state.streamServers.delete(server);
      const waiters = state.serverWaiters.get(server);
      if (!waiters) return;
      state.serverWaiters.delete(server);
      waiters.forEach(resolve => resolve(result));
    }
    /* El stream principal terminó: lo que se le pidió y no contestó ya no llega por él */
    function releaseStreamServers() {
      [...state.streamServers].forEach(server => wakeServer(server, 'gone', { final: true }));
      state.streamServers.clear();
    }

    /* Espera a que se resuelva el servidor de una fuente conocida: por el stream principal si se le pidió,
       o bajo demanda (una búsqueda solo de ese servidor, una a la vez por servidor).
       `auto`: lo eligió el reproductor solo (al arrancar o en el relevo). Así resuelve como mucho
       ON_DEMAND_MAX por apertura; pasado eso, 'capped' sin pedir nada. autoSource ya no elige conocidas y
       quedan sin estado en la lista, por resolver al elegirlas. Lo que elige alguien (un servidor, un idioma, la sala, la TV) se
       resuelve siempre. Hasta nov/2026 el tope contaba todo: pasadas 4, cada conocida salía «No responde»
       al instante sin haberse pedido, y el relevo las marcaba así una tras otra */
    const ON_DEMAND_MAX = 4;
    const autoOnDemandLeft = () => state.onDemand < ON_DEMAND_MAX;
    function ensureResolved(server, { auto = false } = {}) {
      if (state.streamServers.has(server) || state.resolving.has(server)) return waitForServer(server);
      if (auto) {
        if (!autoOnDemandLeft()) return Promise.resolve('capped');
        state.onDemand++;
      }
      const waiting = waitForServer(server);
      state.resolving.set(server, resolvePending(server).finally(() => {
        state.resolving.delete(server);
        wakeServer(server, 'gone', { final: true });
        rerender('source');
        /* Todo había fallado mientras tanto: con esta ya no queda nada en camino, se avisa (moreSourcesArrived) */
        if (state.exhausted && !state.destroyed) moreSourcesArrived([]);
      }));
      rerender('source');
      return waiting;
    }

    /* La búsqueda bajo demanda de un servidor conocido ({ servidores: [n], solo: true }): sus fuentes
       sustituyen a las conocidas y lo que se recuerda de él se pone al día. El permiso de Turnstile del
       título dura 10 min: si ya caducó, un token nuevo; si caducó la URL firmada (30 min), una nueva del
       payload. Una vez cada cosa, y como mucho ON_DEMAND_MS */
    const ON_DEMAND_MS = 60000;
    async function resolvePending(server) {
      const controller = new AbortController();
      ctx.signal.addEventListener('abort', () => controller.abort(), { once: true });
      const limit = later(() => controller.abort(), ON_DEMAND_MS);
      const onEvent = (event, data) => {
        if (state.destroyed) return;
        if (event === 'outcome') return sourceOutcome(parseEvent(data));
        if (event !== 'sources') return;
        const added = addSources(parseEvent(data).sources);
        if (added.length) moreSourcesArrived(added);
      };
      let proof = null;
      let renewed = false;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await readEventStream(state.payload.sources_stream_url, controller.signal, onEvent, proof, { servidores: [server], solo: true });
            return;
          } catch (err) {
            if (state.destroyed || controller.signal.aborted) return;
            if (err?.turnstile && human && !proof) {
              proof = await human.token().catch(() => null);
              if (proof) continue;
            } else if (err?.status === 403 && !renewed) {
              renewed = true;
              const res = await fetch(data.sourcesUrl, { credentials: 'same-origin', headers: { Accept: 'application/json', ...CF.embedHeaders?.() }, signal: controller.signal });
              const fresh = res.ok ? await res.json() : null;
              if (fresh?.sources_stream_url) { state.payload.sources_stream_url = fresh.sources_stream_url; continue; }
            }
            console.warn('[player] no se pudo resolver el servidor', server, err?.message || err);
            return;
          }
        }
      } catch (err) {
        /* sin red o cancelada: el servidor queda sin resolver */
      } finally {
        cancel(limit);
      }
    }

    /* Una fuente conocida: se resuelve su servidor y suena lo que trae en ese idioma. Sin video en marcha,
       el cargador lo dice y, si tarda más de PENDING_WAIT_MS y ya hay otra resuelta, se empieza con esa
       (preferCheaperRoute vuelve después a la conocida si va por una vía más barata). Con un video
       sonando, sigue sonando hasta que llega. true si al final suena esa fuente.
       `auto`: la eligió el reproductor solo. Pasado su tope (ON_DEMAND_MAX) no se pide ni se marca como
       fallida: sigue lo que suena o, sin video, otra */
    const PENDING_WAIT_MS = 8000;
    async function playPending(index, { height = null, at = null, auto = false } = {}) {
      const server = state.sources[index].server;
      const playing = state.startedAt > 0 && !state.connecting && !!(state.hls || video.currentSrc);
      if (auto && !autoOnDemandLeft() && !state.streamServers.has(server) && !state.resolving.has(server)) {
        if (!playing) failOver();
        return false;
      }
      state.awaiting = index;
      if (playing) {
        flash(t('Conectando con el servidor :n…', { n: server }));
      } else {
        state.sourceIndex = index;
        state.connecting = true;
        loader(t('Conectando con el servidor :n…', { n: server }));
        $('#vpMessage').hidden = true;
        $('#vpSourceLabel').textContent = serverName(index);
        heartbeatSoon();
      }
      const early = playing ? 0 : later(() => {
        if (state.awaiting !== index) return;
        const ready = autoSource({ resolvedOnly: true });
        if (ready < 0) return;
        state.awaiting = -1;
        playSource(ready, { height });
      }, PENDING_WAIT_MS);
      let result;
      do {
        result = await ensureResolved(server, { auto });
      } while (result === 'ok' && isPending(index) && usable(index) && state.awaiting === index && !state.destroyed);
      cancel(early);
      if (state.destroyed || state.awaiting !== index) return false;
      state.awaiting = -1;
      rerender('source');
      if (!isPending(index) && usable(index)) {
        await playSource(index, { height, at });
        return true;
      }
      /* No se llegó a pedir (el tope de lo automático): sigue sin estado en la lista */
      if (result === 'capped') {
        if (!playing) failOver();
        return false;
      }
      state.failedSources.add(index);
      if (playing && state.handPicked) {
        flash(t('El Servidor :n no respondió.', { n: server }));
        return false;
      }
      failOver();
      return false;
    }

    /* El fetch de siempre (fallback_url): las rápidas y las tandas de servidores extra. Lo que ya llegó
       por el stream no se repite (addSources descarta las URL ya vistas) */
    async function fallbackToFetch(p, proof = null) {
      let legacy;
      try {
        const res = await searchSources(p.fallback_url, 'application/json', ctx.signal, proof);
        if (!res.ok) throw Object.assign(new Error(t('El servidor respondió :status.', { status: res.status })), { turnstile: await rejectedByTurnstile(res), embed: await embedRefusal(res) });
        legacy = await res.json();
      } catch (err) {
        if (state.destroyed) return;
        if (err?.embed) return embedStopped(err.embed);
        state.moreLoading = false;
        if (!state.sources.length) return err?.turnstile ? humanFailed() : message(t('No pudimos conectar'), err.message);
        return moreSourcesArrived([]);
      }
      if (state.destroyed) return;
      state.moreLoading = false;
      state.payload.more_sources_urls = legacy.more_sources_urls || [];
      const added = addSources(legacy.sources);
      if (!state.sourcesStarted) return startWithSources(legacy);
      moreSourcesArrived(added);
      loadMoreSources();
    }

    /* ¿Decodifica este navegador HEVC? (Chrome y Edge con aceleración por hardware; Firefox no). Un MP4 lo
       reproduce el <video>; el HLS fMP4, hls.js con Media Source Extensions: se pregunta a cada uno */
    const hevcSupport = {};
    const canPlayHevc = format => (hevcSupport[format] ??= format === 'mp4'
      ? video.canPlayType(HEVC_MP4) !== ''
      : !!window.MediaSource?.isTypeSupported?.(HEVC_MP4));

    /* Variantes del Servidor 7: sin HEVC se quita la fuente que solo existe en HEVC; con HEVC, la mejora (el DASH
       de varias calidades o un MP4 de más resolución) sustituye a la H.264, que queda de respaldo por si no arranca */
    function playableVariant(src) {
      if (src.codec === 'hevc' && !canPlayHevc(src.format)) return null;
      const up = src.upgrade;
      const upFormat = up?.format || src.format;
      if (!up?.url || (up.codec === 'hevc' && !canPlayHevc(upFormat))) return src;
      return { ...src, url: up.url, quality: up.quality, height: up.height || src.height, codec: up.codec, format: upFormat, upgrade: null,
        fallback: { url: src.url, quality: src.quality, height: src.height, codec: src.codec, format: src.format } };
    }

    /* Añade servidores al final de la lista (los del navegador llegan con el video ya en marcha). La fuente
       de un servidor conocido sustituye en su sitio (el mismo índice) a la conocida de ese idioma */
    function addSources(list) {
      const fresh = (list || []).filter(src => src?.url && !state.seenUrls.has(src.url));
      fresh.forEach(src => state.seenUrls.add(src.url));
      return fresh.map(playableVariant).filter(Boolean).map(src => {
        const known = state.sources.findIndex(s => s.pending && !s.retired && s.server === src.server
          && normalizeAudio(s.audio?.[0]) === normalizeAudio(src.audio?.[0]) && (s.hardsubs || null) === (src.hardsubs || null));
        const source = { ...src, id: known >= 0 ? known : state.sources.length };
        if (known >= 0) {
          state.sources[known] = source;
          delete state.sourceHeights[known];
          state.failedSources.delete(known);
        } else {
          state.sources.push(source);
        }
        wakeServer(source.server, 'ok');
        (source.tracks || []).forEach((track, i) => addTrack({
          id: `src-${source.id}-${i}`, language: shortLanguage(track.lang), languageName: null, catalogCode: null, label: trackName(track.label),
          release: '', url: track.url, source: serverName(source.id), sourceId: source.id, auto: false, hi: false, fileId: null, origin: 'server', cues: null
        }));
        return source;
      });
    }

    /* Servidores extra, en tandas que se piden a la vez sin bloquear la reproducción:
       VidCore y EmbedMaster (solo HTTP) y los resueltos con un navegador real (los más lentos).
       Cada tanda se añade al llegar. Devuelve una promesa que se cumple con la
       primera tanda que trae servidores, o cuando ya no queda ninguna por llegar. */
    function loadMoreSources() {
      const urls = (state.payload?.more_sources_urls || []).filter(Boolean);
      if (!urls.length || state.moreRequested) return state.moreFirst || Promise.resolve([]);
      state.moreRequested = true;
      state.morePending = urls.length;
      state.moreLoading = true;
      rerender('quality', 'source', 'audio');

      let settleFirst;
      state.moreFirst = new Promise(resolve => { settleFirst = resolve; });
      urls.forEach(async url => {
        let added = [];
        try {
          const res = await searchSources(url, 'application/json', ctx.signal);
          if (res.ok) added = addSources((await res.json()).sources);
        } catch (err) { /* sin servidores en esta tanda */ }
        if (state.destroyed) return;
        state.moreLoading = --state.morePending > 0;
        if (added.length || !state.moreLoading) settleFirst(added);
        moreSourcesArrived(added);
      });
      return state.moreFirst;
    }

    function moreSourcesArrived(added) {
      if (state.exhausted) {
        /* Todos los servidores fallaron mientras tanto: se sigue con los nuevos, o se avisa si ya no llegan más */
        if (added.length) {
          state.exhausted = false;
          playSource(autoSource(), { height: preferredHeight(), auto: true });
        } else if (!state.moreLoading && !state.resolving.size) {
          state.exhausted = false;
          message(t('No se pudo reproducir'), t('Ningún servidor respondió. Vuelve a intentarlo en unos minutos.'));
        }
      } else if (added.length && state.hls) {
        probeSources();
      }
      rerender('quality', 'source', 'audio', 'cc');
      updateAudioButton();
      offerAudio();
      if (added.length) preferCheaperRoute();
      party.sourcesArrived();
    }

    const preferredHeight = () => { const q = stored('cf.player.quality', 'auto'); return typeof q === 'number' && q > 0 ? q : null; };
    /* El video aún no arrancó o acaba de empezar: cambiar de servidor todavía no interrumpe casi nada */
    const JUST_STARTED_MS = 20000;
    const justStarted = () => !state.startedAt || Date.now() - state.startedAt < JUST_STARTED_MS;

    /* El CDN no le da el video directo a este navegador (un bloqueador, su proveedor de internet, un
       enlace caducado). hls.js reintentaría unos 30 s: a los dos errores seguidos, el mismo servidor por
       el proxy y en el mismo minuto. No cuenta como un fallo del servidor; el aviso va al panel */
    const DIRECT_LOAD_ERRORS = ['fragLoadError', 'fragLoadTimeOut', 'keyLoadError', 'keyLoadTimeOut'];
    const DIRECT_MAX_ERRORS = 2;
    function directVideoFailed(index, err) {
      state.directOff.add(index);
      reportFailure(index, `directo: ${err.details}`, err.response?.code);
      playSource(index, { height: preferredHeight() });
    }

    /* El video directo que llega más despacio de lo que dura no da error: el video se queda cargando
       (nov/2026, Servidor 14: segmentos de 10 s que tardaban 13–32 s desde su CDN y 2–12 s por el
       proxy). Un segmento que tarda más que sus segundos de video, con DIRECT_SLOW_MARGIN_MS para abrir
       la conexión, es lento, y cuenta en cuanto pasa ese plazo (un temporizador por segmento, sin
       esperar a que acabe de llegar). Basta uno si es el primero de la fuente (el video aún no empezó)
       o si lo cargado no da para DIRECT_SLOW_MARGIN_MS más de video (se va a parar de todos modos); si
       no, hacen falta DIRECT_SLOW_FRAGS seguidos (antes, la calidad automática puede bajar). Entonces,
       como con los errores, el mismo servidor por el proxy, en el mismo minuto («directo: lento»); si es
       un servidor lento (isSlow), mejor otro servidor con el mismo audio (directVideoSlow) */
    const DIRECT_SLOW_MARGIN_MS = 2000;
    const DIRECT_SLOW_FRAGS = 2;
    /* Un servidor lento (el 14) cuyo video directo va lento: otro servidor que no lo sea, con el mismo
       idioma de audio que suena (latino, castellano, inglés…) y sin perder la posición, en lugar del
       mismo por el proxy. Si no hay ninguno, el proxy. Tampoco si se eligió este servidor en el menú, ni
       en una sala (su servidor es el de ella) */
    function directVideoSlow(index) {
      const audio = currentAudio();
      const other = isSlow(index) && audio && !party.active() && state.pickedServer !== serverKey(index)
        ? pickSource(state.sources.map((s, i) => i).filter(i => !sameServer(i, index) && !isSlow(i) && !isPending(i) && usable(i) && hasAudio(i, code => sameAudio(code, audio))))
        : -1;
      if (other < 0) return directVideoFailed(index, { details: 'lento' });
      state.directOff.add(index);
      reportFailure(index, 'directo: lento', null);
      state.wantAudio = audio; /* el otro servidor sigue en el mismo idioma */
      flash(t('Cambiando a otro servidor…'));
      playSource(other, { height: preferredHeight() });
    }
    /* Lo que sale por un proxy de salida (outbound_proxy) se paga por gigabyte: como mucho estos segundos
       de video por delante. hls.js llega a guardar 60 MB (minutos en 720p), que se tiran si alguien
       pausa, cierra o cambia de servidor */
    const OUTBOUND_BUFFER_S = 60;
    /* Lo que pasa por nuestro proxy (los segmentos por /sp, sin video directo) gasta el ancho de banda de la
       VPS: como mucho estos segundos por delante (nov/2026; hls.js llegaba a guardar 10 min de un video de
       poco bitrate). Por un proxy de salida, OUTBOUND_BUFFER_S */
    const VPS_BUFFER_S = 120;
    /* Segundos de video ya cargados por delante de lo que suena */
    const bufferedAhead = () => {
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= video.currentTime + 0.25 && video.currentTime < video.buffered.end(i)) return video.buffered.end(i) - video.currentTime;
      }
      return 0;
    };
    function watchDirectSpeed(hls, index) {
      let loaded = 0;     /* segmentos de video que ya llegaron de su CDN */
      let slowInRow = 0;  /* los últimos que fueron lentos, seguidos (el que está llegando, si ya lo es) */
      let watchdog = 0;
      let counted = null; /* el segmento (nivel/número) que el temporizador ya contó como lento */
      const isVideo = frag => frag?.type === 'main' && frag.sn !== 'initSegment';
      const keyOf = frag => `${frag.level}/${frag.sn}`;
      const slowOne = frag => {
        counted = keyOf(frag);
        /* Con la TV conectada el video va a ella, y en pausa no se espera nada: no cuenta (cambiar de
           vía recargaría la fuente y la pondría a sonar) */
        if (tv.connected() || (loaded > 0 && video.paused)) return;
        slowInRow++;
        if (loaded === 0 || slowInRow >= DIRECT_SLOW_FRAGS || bufferedAhead() * 1000 < DIRECT_SLOW_MARGIN_MS) {
          cancel(watchdog);
          if (!state.destroyed && state.hls === hls) directVideoSlow(index);
        }
      };
      hls.on(Hls.Events.FRAG_LOADING, (event, { frag }) => {
        if (!isVideo(frag) || counted === keyOf(frag)) return;
        cancel(watchdog);
        watchdog = later(() => slowOne(frag), frag.duration * 1000 + DIRECT_SLOW_MARGIN_MS);
      });
      hls.on(Hls.Events.FRAG_LOADED, (event, { frag }) => {
        state.directErrors = 0;
        if (!isVideo(frag)) return;
        cancel(watchdog);
        const { start = 0, end = 0 } = frag.stats?.loading || {};
        const slow = start > 0 && end - start > frag.duration * 1000 + DIRECT_SLOW_MARGIN_MS;
        if (counted !== keyOf(frag)) {
          if (slow) slowOne(frag);
          else slowInRow = 0;
        }
        loaded++;
      });
      hls.on(Hls.Events.DESTROYING, () => cancel(watchdog));
    }
    /* ¿Esa fuente tendría video directo en este navegador? Lo mismo que decide playSource: solo con
       hls.js (aún sin cargar, si hay Media Source Extensions), nunca en MP4 y no si aquí ya le falló.
       La TV lo pide todo por el proxy */
    const playsDirect = index => {
      const src = state.sources[index];
      return !!src?.direct_video && src.format !== 'mp4' && !state.directOff.has(index) && !tv.active
        && (window.Hls ? Hls.isSupported() : !!(window.MediaSource || window.ManagedMediaSource));
    };
    /* Por dónde sale el video de una fuente, de la vía más barata a la más cara: 0, directo de su CDN
       (playsDirect; con una TV conectada, nunca); 1, por nuestro proxy con la IP del servidor; 2, por
       nuestro proxy y un proxy de salida (outbound_proxy: lo dice el scraper) */
    const routeRank = index => (playsDirect(index) && !tv.connected() ? 0 : state.sources[index]?.outbound_proxy ? 2 : 1);
    /* Servidor lento (slow, lo dice el servidor: el 14, cuyo CDN da el video más despacio de lo que
       dura): etiqueta interna, el usuario no la ve. Es la última opción al elegir solo servidor o idioma */
    const isSlow = index => !!state.sources[index]?.slow;
    /* Orden en que se elige sola una fuente: las que no son lentas primero y, entre ellas, la vía más
       barata (las lentas, detrás de todas, también por su vía). A igual vía, mejor una ya resuelta que una
       conocida (pending: hay que resolverla antes); una conocida con video directo gana a una resuelta por
       el proxy */
    const pickRank = index => (isSlow(index) ? 3 : 0) + routeRank(index) + (isPending(index) ? 0.5 : 0);
    /* Esas fuentes en ese orden; a igual rango, en el orden en que venían */
    const byPreference = indexes => [...indexes].sort((a, b) => pickRank(a) - pickRank(b));
    /* De esas fuentes, las del mejor rango (pickRank) y, entre ellas, la de la calidad preferida o la
       primera de la lista. -1 si no hay ninguna */
    function pickSource(indexes) {
      const pool = byPreference(indexes);
      const best = pool.filter(i => pickRank(i) === pickRank(pool[0]));
      const want = preferredHeight();
      return (want ? best.find(i => state.sources[i].height === want) : undefined) ?? best[0] ?? -1;
    }

    /* La fuente que se elige sola, entre las que no fallaron: de las que tienen el idioma de audio que
       debería sonar (wantedAudio), si hay alguna, la que da pickSource. resolvedOnly: sin las conocidas
       (pending); también cuando el reproductor ya resolvió solo todas las que puede (ON_DEMAND_MAX), salvo
       las que ya se están resolviendo. -1 si no queda ninguna */
    function autoSource({ resolvedOnly = false } = {}) {
      const skipPending = i => isPending(i) && (resolvedOnly || (!autoOnDemandLeft() && !state.streamServers.has(state.sources[i].server) && !state.resolving.has(state.sources[i].server)));
      const candidates = state.sources.map((s, i) => i).filter(i => usable(i) && !skipPending(i));
      const wanted = wantedAudio();
      const withAudio = wanted ? candidates.filter(i => hasAudio(i, wanted.test)) : [];
      const pool = withAudio.length ? withAudio : candidates;
      /* El embed con ?server=: ese servidor mientras no lo cambie nadie */
      const asked = !state.handPicked && embedOptions.server ? pool.filter(i => serverKey(i) === embedOptions.server) : [];
      return pickSource(asked.length ? asked : pool);
    }

    /* Llega un servidor que autoSource elegiría antes que el que suena (por una vía más barata, o el que
       suena es lento y el nuevo no): se pasa a él mientras el video no ha arrancado, espera el primer clic
       o acaba de empezar, como al aparecer el idioma que debería sonar (offerAudio). No si alguien eligió
       ya servidor, idioma o calidad, ni en una sala (su servidor es el de ella), ni con una TV conectada */
    function preferCheaperRoute() {
      if (state.handPicked || tv.connected() || party.active()) return;
      if (!state.connecting && $('#vpBigPlay').hidden && (video.paused || !justStarted())) return;
      /* Nunca una conocida: resolverla a mitad del video cortaría lo que suena */
      const index = autoSource({ resolvedOnly: true });
      if (index < 0 || pickRank(index) >= pickRank(state.sourceIndex)) return;
      hideAudioOffer();
      playSource(index, { height: preferredHeight() });
    }

    /* Corte de nuestro servidor (nov/2026). Al desplegar, nginx da 502 mientras se recrean la app y el
       scraper, y Traefik 404 mientras no hay contenedor; al guardar el scraper en el panel, nginx da 502
       unos segundos. hls.js no reintenta un 4xx ni un error de red, y el reproductor lo tomaba por una
       fuente rota: saltaba de servidor en servidor (todos pasan por el mismo nginx) hasta «Ningún
       servidor respondió», con el búfer lleno. Lo que se pide a este sitio (las listas, la clave y los
       segmentos de /sp) y no contesta el scraper —sin su cabecera X-CF-Proxy: la red caída, o un 404 o
       un 5xx de nginx, Traefik o Cloudflare— es un corte: se vuelve a pedir en la misma fuente durante
       OUTAGE_MAX_MS, lo cargado sigue sonando y, al volver, el video sigue donde iba. Lo que sí contesta
       el scraper (un 404 o un 503 de la fuente) sigue el camino de siempre. Pasado OUTAGE_MAX_MS, también.
       Cloudflare cambia el 502 del origen por su página, sin la cabecera (dic/2026: un segmento borrado del Servidor 3
       daba «Reconectando» en bucle con el resto del sitio funcionando). Por eso, al empezar un corte se pide el master
       de la fuente (probeScraper): si lo contesta el scraper, el servidor está, y lo que siga fallando sin la cabecera
       es de la fuente (scraperAnswers) */
    const OUTAGE = 'cf-outage';
    const OUTAGE_MAX_MS = 5 * 60 * 1000;
    /* Lo que se espera para volver a abrir una fuente que no llegó a abrirse por el corte */
    const OUTAGE_RETRY_MS = 4000;
    const PROXY_HEADER = 'X-CF-Proxy';
    const isOutage = err => err?.response?.text === OUTAGE;
    /* La misma URL con un parámetro nuevo (el scraper no lo lee): Cloudflare guarda en caché el 404 de
       Traefik de un .mp4 (unos 3 min, medido en nov/2026) y la URL de siempre seguiría dándolo con el
       servidor ya de vuelta. Las listas y los segmentos de HLS no los guarda */
    const freshUrl = url => `${url}${url.includes('?') ? '&' : '?'}cf_retry=${Date.now().toString(36)}`;
    const sameSite = url => { try { return new URL(url, location.href).origin === location.origin; } catch (err) { return false; } };
    /* Un error de este sitio que no contestó el scraper: el servidor no está */
    const outageResponse = (status, scraperAnswered) => !scraperAnswered && (status === 0 || status === 404 || status >= 500);
    /* ¿Se sigue esperando al servidor? La primera vez anota cuándo empezó el corte y mira si el scraper contesta */
    function outageGoesOn() {
      if (!state.outageSince) {
        state.outageSince = Date.now();
        console.warn('[player] corte del servidor: se espera en la misma fuente');
        probeScraper();
      }
      return Date.now() - state.outageSince < OUTAGE_MAX_MS;
    }
    /* Lo que el scraper contestó hace más de esto ya no dice que esté */
    const SCRAPER_UP_FRESH_MS = 60000;
    /* Entre dos comprobaciones durante un mismo corte */
    const SCRAPER_PROBE_EVERY_MS = 10000;
    /* ¿El scraper contestó una petición que salió después de que empezara el corte? Entonces el servidor está, y lo que
       falla sin su cabecera (el 502 que Cloudflare tapa con su página) es de la fuente, no un corte */
    const scraperAnswers = () => !!state.outageSince && state.scraperUpAt >= state.outageSince && Date.now() - state.scraperUpAt < SCRAPER_UP_FRESH_MS;
    /* El master de la fuente que suena, otra vez y sin caché: si lo contesta el scraper, anota cuándo salió la petición.
       Como mucho una cada SCRAPER_PROBE_EVERY_MS */
    async function probeScraper() {
      const src = state.sources[state.sourceIndex];
      if (local || !src?.url || !sameSite(src.url) || Date.now() - state.scraperProbeAt < SCRAPER_PROBE_EVERY_MS) return;
      const sentAt = state.scraperProbeAt = Date.now();
      if (!(await serverDown(src.url))) {
        state.scraperUpAt = Math.max(state.scraperUpAt, sentAt);
        console.info('[player] el scraper contesta: lo que falla es de la fuente, no un corte');
      }
    }
    function outageOver() {
      if (!state.outageSince) return;
      console.info(`[player] el servidor volvió a los ${Math.round((Date.now() - state.outageSince) / 1000)} s`);
      state.outageSince = 0;
    }
    /* Con el video parado por el corte (se acabó lo cargado), el aviso dice que se reconecta */
    function outageNotice() {
      if (!video.paused && bufferedAhead() < 0.5) loader(t('Reconectando con el servidor…'), { buffering: true });
    }
    /* El loader de hls.js que marca el corte en el error (text: OUTAGE): solo él ve la URL y las
       cabeceras de la respuesta; las políticas de carga (outagePolicies) solo reciben el código */
    let OutageLoader = null;
    function outageLoader() {
      OutageLoader ||= class extends Hls.DefaultConfig.loader {
        load(context, config, callbacks) {
          if (!sameSite(context.url)) return super.load(context, config, callbacks);
          const sentAt = Date.now();
          return super.load(context, config, {
            ...callbacks,
            onSuccess: (...args) => {
              /* Contestó el scraper: lo que salió desde entonces lo vio vivo (una petición que salió antes del corte no cuenta) */
              if (args[3]?.getResponseHeader?.(PROXY_HEADER)) state.scraperUpAt = Math.max(state.scraperUpAt, sentAt);
              outageOver();
              callbacks.onSuccess(...args);
            },
            onError: (error, ctx, xhr, stats) => {
              const outage = outageResponse(error.code, !!xhr?.getResponseHeader?.(PROXY_HEADER)) && !scraperAnswers();
              /* Sigue el corte: de vez en cuando, otra comprobación de si el scraper contesta */
              if (outage && state.outageSince) probeScraper();
              callbacks.onError(outage ? { ...error, text: OUTAGE } : error, ctx, xhr, stats);
            }
          });
        }
      };
      return OutageLoader;
    }
    /* La configuración de hls.js para las fuentes de nuestro proxy: el corte se reintenta mientras se
       espera (outageGoesOn), con la pausa creciente de siempre (de 1 a 8 s). El master y la clave
       reintentan antes dentro del loader, sin saber del corte, y llegan después como corte */
    /* El FetchLoader de hls.js, que el UMD no exporta: lo pone en config.loader al crear una instancia con
       progressive (y fetch), y se toma de una de prueba que no carga nada. null si no se puede */
    let fetchLoader;
    function fetchLoaderClass() {
      if (fetchLoader !== undefined) return fetchLoader;
      try {
        const probe = new Hls({ progressive: true, autoStartLoad: false });
        fetchLoader = probe.config.loader !== Hls.DefaultConfig.loader ? probe.config.loader : null;
        probe.destroy();
      } catch (err) {
        fetchLoader = null;
      }
      return fetchLoader;
    }
    function outagePolicies() {
      const policy = name => {
        const base = Hls.DefaultConfig[name].default;
        const errorRetry = { ...base.errorRetry, shouldRetry: (config, count, timeout, response, retry) => (response?.text === OUTAGE ? outageGoesOn() : retry) };
        return { default: { ...base, errorRetry } };
      };
      return { loader: outageLoader(), fragLoadPolicy: policy('fragLoadPolicy'), playlistLoadPolicy: policy('playlistLoadPolicy'), keyLoadPolicy: policy('keyLoadPolicy') };
    }
    /* La fuente que no llegó a abrirse por el corte, otra vez al rato y en el mismo punto, si mientras
       tanto no se eligió otra */
    function reopenAfterOutage(index, at) {
      loader(t('Reconectando con el servidor…'));
      later(() => {
        if (state.destroyed || state.sourceIndex !== index) return;
        playSource(index, { height: preferredHeight(), at, fresh: true });
        loader(t('Reconectando con el servidor…'));
      }, OUTAGE_RETRY_MS);
    }
    /* ¿Lo que da ahora esa URL es un corte? (para el <video> que pide solo: no se ven sus respuestas) */
    async function serverDown(url) {
      try {
        const res = await fetch(freshUrl(url), { headers: { Range: 'bytes=0-0' }, cache: 'no-store', credentials: 'same-origin', signal: ctx.signal });
        res.body?.cancel().catch(() => {});
        return outageResponse(res.status, res.headers.has(PROXY_HEADER));
      } catch (err) {
        return err?.name !== 'AbortError';
      }
    }
    /* El <video> que pide solo (el MP4 por el proxy, el HLS nativo de Safari) dio error: si la fuente da
       ahora un corte, se vuelve a abrir al rato en el mismo punto; si no, falló la fuente */
    async function elementFailed(index, reason) {
      const at = video.currentTime > 1 ? video.currentTime : null;
      const src = state.sources[index];
      if (!local && src && sameSite(src.url) && await serverDown(src.url) && outageGoesOn()) {
        if (!state.destroyed && state.sourceIndex === index) reopenAfterOutage(index, at);
        return;
      }
      if (state.destroyed || state.sourceIndex !== index) return;
      sourceFailed(reason);
    }

    /* fresh: se vuelve a abrir tras un corte (el MP4, con una URL que Cloudflare no tenga guardada).
       auto: la eligió el reproductor solo (autoSource al arrancar o en el relevo), no alguien */
    async function playSource(index, { height = null, at = null, fresh = false, auto = false } = {}) {
      const src = state.sources[index];
      if (!src) return;
      /* Un servidor conocido: primero se resuelve */
      if (src.pending) return playPending(index, { height, at, auto });
      /* Otra fuente: ya no se espera a la conocida que se estaba resolviendo */
      state.awaiting = -1;
      state.sourceIndex = index;
      state.connecting = true;
      heartbeatSoon();
      const resumeAt = at ?? (video.currentTime > 1 ? video.currentTime : null);

      /* La pista incluida en otro servidor no cuadra con este video: se vuelve a elegir. Y si este
         servidor trae ese idioma quemado en la imagen (Subtitulado de MovieMaster), nada encima */
      const active = state.tracks.find(track => track.id === state.activeTrack);
      if ((active?.origin === 'server' && active.sourceId !== index) || (active && src.hardsubs && baseOf(active.language) === baseOf(src.hardsubs))) {
        state.activeTrack = null;
        ccBtn.classList.remove('is-on');
        cuesEl.innerHTML = '';
      }
      loader(src.local ? t('Abriendo la descarga…') : t('Conectando con el servidor :n…', { n: serverKey(index) }));
      $('#vpMessage').hidden = true;
      $('#vpSourceLabel').textContent = [serverName(index), src.height ? heightLabel(src.height) : null].filter(Boolean).join(' · ');
      embed?.emit('serverchange', { server: serverKey(index), quality: src.height || null, audio: normalizeAudio(src.audio?.[0]) });
      state.mediaRecoveries = 0;
      state.directNow = false;
      state.directErrors = 0;

      if (state.hls) { state.hls.destroy(); state.hls = null; }
      /* Los listeners del MP4 anterior no deben saltar con el video de otra fuente */
      state.mp4Listeners?.abort();
      state.mp4Listeners = null;

      /* MP4 progresivo (Servidor 7): el navegador lo reproduce solo, pidiendo rangos al proxy */
      if (src.format === 'mp4') {
        const listeners = new AbortController();
        ctx.signal.addEventListener('abort', () => listeners.abort(), { once: true });
        state.mp4Listeners = listeners;
        state.sourceHeights[index] = src.height ? [src.height] : [];
        video.src = fresh ? freshUrl(src.url) : src.url;
        video.addEventListener('loadedmetadata', () => {
          outageOver();
          if (resumeAt) video.currentTime = resumeAt;
          start();
          probeSources();
        }, { once: true, signal: listeners.signal });
        video.addEventListener('error', () => elementFailed(index, `mp4: ${video.error?.code ?? '?'} ${video.error?.message || ''}`.trim()), { once: true, signal: listeners.signal });
        return;
      }

      if (!window.Hls) {
        try { await loadScript(hlsScript()); } catch (err) { /* sin hls.js: se intenta HLS nativo */ }
        if (state.destroyed || state.sourceIndex !== index) return;
      }

      if (window.Hls && Hls.isSupported()) {
        /* Video directo: las listas siguen por el proxy, que da la clave y los segmentos con la URL de su CDN */
        const direct = !!src.direct_video && !state.directOff.has(index);
        state.directNow = direct;
        /* Una descarga que el service worker no sirve se lee de OPFS desde aquí (CF.offline) */
        const offlineLoader = src.local && state.offlineDirect && CF.offline ? { loader: CF.offline.loaderClass(Hls) } : {};
        /* Por un proxy de salida, 60 s por delante; por nuestro proxy sin video directo, 120 s */
        const viaVps = !direct && !src.local && sameSite(src.url);
        const bufferCap = src.outbound_proxy ? OUTBOUND_BUFFER_S : viaVps ? VPS_BUFFER_S : null;
        const bufferLimit = bufferCap ? { maxMaxBufferLength: bufferCap } : {};
        /* El CDN de esa fuente rechaza el Referer de CineFlix (no_referrer: el 13, vimeos, da 403 a «cineflix.click» y
           el reproductor caía siempre al proxy). En video directo, sus segmentos van con el FetchLoader de hls.js
           (fLoader) y, si no son de este sitio, sin Referer; las listas y la clave, por el loader de siempre */
        const FetchLoader = direct && src.no_referrer ? fetchLoaderClass() : null;
        const withoutReferer = FetchLoader ? {
          fLoader: FetchLoader,
          fetchSetup: (context, init) => new Request(context.url, sameSite(context.url) ? init : { ...init, referrerPolicy: 'no-referrer' })
        } : {};
        /* Una descarga no pasa por nuestro servidor: sin la espera del corte */
        const loading = src.local ? offlineLoader : outagePolicies();
        const hls = new Hls({ enableWorker: true, lowLatencyMode: false, backBufferLength: 90, capLevelToPlayerSize: false, ...bufferLimit, ...withoutReferer, ...loading });
        state.hls = hls;
        hls.attachMedia(video);
        hls.on(Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(direct ? `${src.url}${src.url.includes('?') ? '&' : '?'}video=direct` : src.url));
        if (direct) watchDirectSpeed(hls, index);
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          state.sourceHeights[index] = [...new Set(hls.levels.map(levelHeight).filter(Boolean))];
          capLockedLevels(hls, index);
          if (height) {
            const level = levelFor(isLocked(index, height) ? lockedAbove(index) : height);
            if (level >= 0) hls.currentLevel = level;
          }
          if (resumeAt) video.currentTime = resumeAt;
          start();
          probeSources();
        });
        hls.on(Hls.Events.LEVEL_SWITCHED, () => rerender('settings', 'quality'));
        hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => preferAudio());
        hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, () => { updateAudioButton(); rerender('audio', 'quality'); });
        hls.on(Hls.Events.ERROR, (event, err) => {
          /* Un corte del servidor: hls.js lo vuelve a pedir (outagePolicies). Si se rinde mientras se
             espera (el master, que no tiene otra calidad a la que pasar), la misma fuente al rato */
          if (isOutage(err)) {
            outageNotice();
            if (!err.fatal) return;
            if (outageGoesOn()) {
              if (state.hls === hls) reopenAfterOutage(index, resumeAt);
              return;
            }
          }
          if (direct && DIRECT_LOAD_ERRORS.includes(err.details) && (err.fatal || ++state.directErrors >= DIRECT_MAX_ERRORS)) {
            directVideoFailed(index, err);
            return;
          }
          if (!err.fatal) return;
          if (err.type === Hls.ErrorTypes.MEDIA_ERROR && state.mediaRecoveries < 2) {
            state.mediaRecoveries++;
            hls.recoverMediaError();
            return;
          }
          sourceFailed(`${err.type}: ${err.details}`, err.response?.code);
        });
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = src.url;
        video.addEventListener('loadedmetadata', () => { outageOver(); if (resumeAt) video.currentTime = resumeAt; start(); }, { once: true, signal: ctx.signal });
        video.addEventListener('error', () => elementFailed(index, 'native'), { once: true, signal: ctx.signal });
      } else {
        message(t('Navegador no compatible'), t('Tu navegador no puede reproducir HLS. Prueba con Chrome, Edge, Firefox o Safari.'), { retry: false });
      }
    }

    /* Diagnóstico: el servidor que falló en este navegador (el admin lo ve en Sistema).
       Distingue una fuente que se encuentra pero no se puede reproducir de una que
       nunca llega a la lista */
    function reportFailure(index, reason, status) {
      const src = state.sources[index];
      if (local || !src || !window.CF_ROUTES?.playbackFailure) return;
      CF.http.request('POST', window.CF_ROUTES.playbackFailure, {
        server: src.server ?? index + 1,
        reason: String(reason).slice(0, 200),
        status: Number.isInteger(status) ? status : null,
        title: [state.payload?.title, state.payload?.subtitle].filter(Boolean).join(' · ').slice(0, 150) || 'Sin título'
      }).catch(() => { /* el diagnóstico nunca molesta al reproductor */ });
    }

    function sourceFailed(reason, status = null) {
      console.warn('[player] fuente fallida', reason);
      if (local) return localFailed();
      reportFailure(state.sourceIndex, reason, status);
      /* La variante HEVC no arrancó: el mismo servidor en H.264 antes de pasar a otro */
      const failed = state.sources[state.sourceIndex];
      if (failed?.fallback) {
        Object.assign(failed, failed.fallback, { fallback: null });
        flash(t('Cambiando a una versión compatible…'));
        playSource(state.sourceIndex, { height: preferredHeight() });
        return;
      }
      state.failedSources.add(state.sourceIndex);
      failOver();
    }

    /* Servidor de relevo: el que se elige solo entre los que quedan (también uno conocido, que se resuelve
       antes). Sin ninguno, se espera a los que aún llegan o se avisa */
    function failOver() {
      const next = autoSource();
      if (next >= 0) {
        flash(t('Cambiando a otro servidor…'));
        playSource(next, { height: preferredHeight(), auto: true });
      } else if (state.moreLoading || state.resolving.size) {
        state.exhausted = true;
        loader(t('Buscando más servidores…'), { searching: true });
        heartbeatSoon();
      } else {
        message(t('No se pudo reproducir'), t('Ningún servidor respondió. Vuelve a intentarlo en unos minutos.'));
      }
    }

    /* La calidad automática de un invitado no pasa de las que puede ver (autoLevelCapping: hls.js
       ordena los niveles por bitrate), así nunca pide la lista cerrada de una de las cuentas */
    function capLockedLevels(hls, index) {
      if (!lockedAbove(index)) return;
      let top = -1;
      hls.levels.forEach((level, i) => { if (!isLocked(index, levelHeight(level))) top = Math.max(top, i); });
      if (top >= 0) hls.autoLevelCapping = top;
    }

    /* Nivel de la fuente actual más cercano (por debajo) a una altura */
    function levelFor(height) {
      const levels = state.hls?.levels || [];
      let best = -1;
      levels.forEach((l, i) => { if (levelHeight(l) <= height && (best < 0 || levelHeight(l) > levelHeight(levels[best]))) best = i; });
      if (best < 0) levels.forEach((l, i) => { if (best < 0 || levelHeight(l) < levelHeight(levels[best])) best = i; });
      return best;
    }

    /* Lee en segundo plano las resoluciones del master de las demás fuentes */
    async function probeSources() {
      if (state.probing) { state.probeAgain = true; return; }
      state.probing = true;
      const pending = state.sources.map((s, i) => i).filter(i => i !== state.sourceIndex && !state.sourceHeights[i] && !isPending(i));
      for (const i of pending) {
        if (state.destroyed) return;
        const announced = state.sources[i].height ? [state.sources[i].height] : [];
        /* Un MP4 no tiene master que leer (pedirlo descargaría el video): vale la resolución anunciada */
        if (state.sources[i].format === 'mp4') { state.sourceHeights[i] = announced; continue; }
        try {
          const res = await fetch(state.sources[i].url, { credentials: 'same-origin', signal: ctx.signal });
          if (!res.ok) throw new Error(res.status);
          const heights = [...(await res.text()).matchAll(/RESOLUTION=(\d+)x(\d+)/g)].map(m => effectiveHeight(Number(m[1]), Number(m[2])));
          state.sourceHeights[i] = heights.length ? [...new Set(heights)] : announced;
        } catch (err) {
          if (state.destroyed) return;
          state.sourceHeights[i] = announced;
        }
      }
      state.probing = false;
      if (state.probeAgain) { state.probeAgain = false; return probeSources(); }
      rerender('quality', 'settings');
    }

    /* Otros servidores con el mismo idioma de audio que suena: elegir una calidad
       nunca cambia el idioma (sin idioma conocido, ninguno se da por igual). En una
       sala, ninguno: el servidor lo marca ella */
    function sameAudioSources() {
      if (party.active()) return [];
      const audio = currentAudio();
      return state.sources
        .map((s, i) => i)
        .filter(i => i !== state.sourceIndex && !state.failedSources.has(i) && audio
          && (state.sources[i].audio || []).some(code => normalizeAudio(code) === audio));
    }

    /* Alturas disponibles: las de la fuente actual y, si faltan, las de otras
       fuentes con el mismo idioma de audio (si varias tienen una, la que no es lenta y,
       entre esas, la de la vía más barata) */
    function qualityOptions() {
      const options = new Map();
      const current = state.sources[state.sourceIndex];
      if (current?.format === 'mp4' && current.height) options.set(current.height, { source: state.sourceIndex, level: null });
      (state.hls?.levels || []).forEach((l, i) => {
        const height = levelHeight(l);
        if (!height) return;
        const known = options.get(height);
        if (!known || (known.bitrate || 0) < (l.bitrate || 0)) options.set(height, { source: state.sourceIndex, level: i, bitrate: l.bitrate, locked: isLocked(state.sourceIndex, height) });
      });
      byPreference(sameAudioSources()).forEach(i => {
        (state.sourceHeights[i] || []).forEach(h => {
          const known = options.get(h);
          /* Una calidad de las cuentas aquí puede estar abierta en otro servidor: se ofrece esa */
          if (h && (!known || (known.locked && !isLocked(i, h)))) options.set(h, { source: i, level: null, locked: isLocked(i, h) });
        });
      });
      return [...options.entries()].sort((a, b) => b[0] - a[0]).map(([height, o]) => ({ height, ...o }));
    }

    /* Elegir una calidad de las cuentas siendo invitado: el aviso para iniciar sesión o crear la cuenta
       (watch/partials/quality-signup), fuera de la pantalla completa, donde no se vería */
    async function askAccountForQuality() {
      closeMenu();
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
      ui.sheet.open('qualitySignup');
    }

    /* false: era una calidad de las cuentas y se abrió el aviso (el menú queda cerrado) */
    function chooseQuality(value) {
      if (tv.active) { flash(t('En la TV la calidad se ajusta sola a la conexión')); return; }
      embed?.emit('qualitychange', { quality: value === 'auto' ? 'auto' : Number(value) });
      if (value === 'auto') {
        state.handPicked = true;
        remember('cf.player.quality', 'auto');
        if (state.hls) state.hls.currentLevel = -1;
        flash(t('Calidad automática'));
        return;
      }
      const height = Number(value);
      const option = qualityOptions().find(o => o.height === height);
      if (!option) return;
      if (option.locked) { askAccountForQuality(); return false; }
      state.handPicked = true;
      remember('cf.player.quality', height);
      if (option.source === state.sourceIndex) {
        if (option.level !== null) state.hls.currentLevel = option.level;
        flash(t('Calidad :quality', { quality: heightLabel(height) }));
      } else {
        flash(t(':quality · cambiando al servidor :n', { quality: heightLabel(height), n: serverKey(option.source) }));
        state.wantAudio = currentAudio(); /* el otro servidor sigue en el mismo idioma */
        playSource(option.source, { height });
      }
    }

    /* Pista de audio al cargar un servidor: la que se acaba de pedir, la que el usuario
       eligió antes o la primera de la página que tenga (pageAudio); si no, el inglés */
    function preferAudio() {
      const hls = state.hls;
      if (hls?.audioTracks?.length) {
        let choice = -1;
        for (const code of [state.wantAudio, party.audio(), prefs.audio].map(normalizeAudio).filter(Boolean)) {
          choice = audioTrackIndex(code, { loose: true });
          if (choice >= 0) break;
        }
        const codes = hls.audioTracks.map(track => normalizeAudio(track.lang));
        for (const wanted of pageAudio()) {
          if (choice >= 0) break;
          choice = codes.findIndex(code => isPageAudio(code, wanted));
        }
        if (choice < 0) choice = audioTrackIndex('en', { loose: true });
        if (choice >= 0 && hls.audioTrack !== choice) hls.audioTrack = choice;
      }
      state.wantAudio = null;
      updateAudioButton();
      autoSubtitles();
      offerAudio();
      party.localSourceChanged();
    }

    /* ------------------------------------------------------------ Idioma del audio */
    /* Nombres que cualquiera entiende: el código es-419 es "Español latino" */
    const AUDIO_NAMES = { 'es-419': t('Español latino'), 'es-mx': t('Español latino'), 'es-es': t('Español de España') };
    const AUDIO_SHORT = { 'es-419': 'LAT', 'es-mx': 'LAT', 'es-es': 'CAST' };
    function normalizeAudio(code) {
      const c = shortLanguage(code).replace('_', '-');
      return c && c !== 'und' ? c : null;
    }
    const audioName = code => AUDIO_NAMES[normalizeAudio(code)] || languageName(baseOf(normalizeAudio(code)));
    const audioShort = code => AUDIO_SHORT[normalizeAudio(code)] || baseOf(normalizeAudio(code)).toUpperCase();
    /* Orden de los idiomas: español —el latino antes que el de España—, luego inglés y el resto */
    const audioRank = code => (AUDIO_SHORT[code] === 'LAT' ? 0 : baseOf(code) === 'es' ? 1 : code === 'en' ? 2 : 3);
    /* El mismo idioma aunque llegue con otro código: el latino es es-419 o es-MX */
    const sameAudio = (a, b) => {
      const first = normalizeAudio(a);
      const second = normalizeAudio(b);
      return !!first && !!second && (first === second || (!!AUDIO_SHORT[first] && AUDIO_SHORT[first] === AUDIO_SHORT[second]));
    };
    /* " · con subtítulos en español" si esa fuente los lleva quemados en la imagen */
    const hardsubsNote = index => (state.sources[index]?.hardsubs ? ` · ${t('con subtítulos en :language', { language: inSentence(languageName(baseOf(state.sources[index].hardsubs))) })}` : '');

    /* Idiomas de audio de una sesión sin elección, por orden (los da el servidor según la página):
       en español, el latino, luego el castellano y el español sin variante; el italiano en italiano;
       y después el original del título */
    const pageAudio = () => (state.payload?.preferred_audio || []).map(normalizeAudio).filter(Boolean);
    /* ¿Suena `code` en el idioma `wanted` de la página? Una variante solo vale ella misma (el latino,
       es-419, también llega como es-MX; el de España no cuenta); un idioma sin variante, en cualquiera */
    const isPageAudio = (code, wanted) => !!code && (code === wanted
      || (wanted.includes('-') ? !!AUDIO_SHORT[wanted] && AUDIO_SHORT[code] === AUDIO_SHORT[wanted] : baseOf(code) === wanted));
    const hasAudio = (index, test) => (state.sources[index]?.audio || []).some(code => test(normalizeAudio(code)));
    /* Pruebas de los idiomas que se buscan, por orden: el de la sala, el que eligió el usuario y los de la página */
    function audioWishes() {
      const room = party.audio();
      const saved = normalizeAudio(prefs.audio);
      return [...(room ? [code => sameAudio(code, room)] : []), ...(saved ? [code => code === saved] : []), ...pageAudio().map(wanted => code => isPageAudio(code, wanted))];
    }
    /* El idioma que debería sonar, entre los de los servidores que no fallaron: el que eligió el
       usuario o, si no eligió ninguno (o ya no lo tiene nadie), el primero de la página que haya.
       Su prueba y su opción del menú de audio, o null */
    function wantedAudio() {
      const options = audioOptions().filter(o => o.sources.some(i => usable(i)));
      for (const test of audioWishes()) {
        const option = options.find(o => test(o.code));
        if (option) return { test, code: option.code };
      }
      return null;
    }

    /* Al elegir un servidor de varios idiomas: el que ya suena en él, el idioma que eligió el
       usuario, el de la página (el Subtitulado lleva el audio original) o, si no, el latino (el
       español primero, luego el inglés) */
    function serverEntry(index) {
      const members = serverMembers(index);
      if (members.includes(state.sourceIndex)) return state.sourceIndex;
      const audioOf = i => normalizeAudio(state.sources[i].audio?.[0]);
      for (const test of audioWishes()) {
        const match = members.find(i => test(audioOf(i)));
        if (match !== undefined) return match;
      }
      return [...members].sort((a, b) => audioRank(audioOf(a)) - audioRank(audioOf(b)))[0];
    }

    /* Lo que suena: la pista elegida o, si el audio va dentro del video, el idioma del servidor */
    function currentAudio() {
      const track = state.hls?.audioTracks?.[state.hls.audioTrack];
      if (track?.lang) return normalizeAudio(track.lang);
      return normalizeAudio(state.sources[state.sourceIndex]?.audio?.[0]);
    }

    /* Pista del servidor en curso con ese idioma; `loose` acepta la misma lengua (es ↔ es-419) */
    function audioTrackIndex(code, { loose = false } = {}) {
      const codes = (state.hls?.audioTracks || []).map(track => normalizeAudio(track.lang));
      const exact = codes.findIndex(c => sameAudio(c, code));
      return exact >= 0 || !loose ? exact : codes.findIndex(c => c && baseOf(c) === baseOf(code));
    }

    /* Idiomas de todos los servidores (los que anuncian y las pistas del que suena):
       español primero —el latino antes que el de España—, luego inglés y el resto */
    function audioOptions() {
      const options = new Map();
      const add = (raw, index) => {
        const code = normalizeAudio(raw);
        if (!code) return;
        const option = options.get(code) || { code, sources: [] };
        if (!option.sources.includes(index)) option.sources.push(index);
        options.set(code, option);
      };
      state.sources.forEach((s, i) => { if (!s.retired) (s.audio || []).forEach(code => add(code, i)); });
      (state.hls?.audioTracks || []).forEach(track => add(track.lang, state.sourceIndex));
      return [...options.values()].sort((a, b) => audioRank(a.code) - audioRank(b.code) || audioName(a.code).localeCompare(audioName(b.code), CF.lang));
    }

    /* La fuente con ese audio que no haya fallado: una que no sea lenta y, de ellas, la de la vía más
       barata (pickRank); a igual rango, la del mismo servidor que suena (cambiar de idioma en el 12 no
       cambia de servidor) y, si no, la de más calidad. Un servidor lento, solo si nadie más lo tiene */
    function bestSourceFor(code) {
      return state.sources
        .map((s, i) => ({ i, rank: pickRank(i), height: s.height || 0, here: sameServer(i, state.sourceIndex) ? 1 : 0, has: (s.audio || []).some(a => sameAudio(a, code)) }))
        .filter(s => s.has && usable(s.i))
        .sort((a, b) => a.rank - b.rank || b.here - a.here || b.height - a.height)[0]?.i ?? -1;
    }

    /* Cambia de pista si el servidor en curso lo tiene; si no, de servidor sin perder la posición.
       Lo que se elige en una sala no se guarda como preferencia: es de esa sala. `save: false`: no lo
       eligió nadie aquí (el cambio solo al idioma de la página, el de la sala) */
    function chooseAudio(code, { save = true } = {}) {
      if (save) state.handPicked = true;
      if (save && !party.active()) { prefs.audio = code; savePrefs(); }
      hideAudioOffer();
      embed?.emit('audiochange', { language: normalizeAudio(code) });
      const track = audioTrackIndex(code);
      const here = track >= 0 || (!state.hls?.audioTracks?.length && (state.sources[state.sourceIndex]?.audio || []).some(a => sameAudio(a, code)));
      if (here) {
        if (track >= 0 && state.hls.audioTrack !== track) state.hls.audioTrack = track;
        if (tv.active) tv.setAudio(code);
        updateAudioButton();
        return flash(t('Audio: :audio', { audio: audioName(code) }));
      }
      const index = bestSourceFor(code);
      if (index < 0) return flash(t('Ese idioma ya no está disponible'));
      state.wantAudio = code;
      /* El cambio solo al idioma de la página (offerAudio) es del reproductor: cuenta para su tope de
         conocidas (ON_DEMAND_MAX) y no olvida qué servidores fallaron */
      const auto = !save && !party.active();
      if (!auto) state.failedSources.clear();
      flash(t('Cambiando a :audio…', { audio: audioName(code) }));
      playSource(index, { height: preferredHeight(), auto });
    }

    /* El botón muestra lo que suena (EN, LAT, IT…) para que se vea que se puede cambiar */
    function updateAudioButton() {
      const code = currentAudio();
      $('#vpAudioLabel').textContent = code ? audioShort(code) : '';
      audioBtn.classList.toggle('has-label', !!code);
      const text = code ? t('Audio: :audio', { audio: audioName(code) }) : t('Idioma del audio');
      audioBtn.title = text;
      audioBtn.setAttribute('aria-label', text);
    }

    /* Pasar al idioma que debería sonar (wantedAudio: el que eligió el usuario o, en una sesión
       sin elección, el de la página) sin buscarlo en los menús, una vez por video: al aparecer un
       servidor que lo tiene, se cambia solo si el video acaba de empezar y, si no, se ofrece */
    function offerAudio() {
      if (state.audioOffered || tv.active || !state.sources.length || party.active()) return;
      const wanted = wantedAudio();
      const current = currentAudio();
      if (!wanted || (current && wanted.test(current))) return;
      state.audioOffered = true;
      if (justStarted()) return chooseAudio(wanted.code, { save: false });
      showAudioOffer(wanted.code);
    }

    function showAudioOffer(code) {
      hideCastOffer();
      state.audioOffered = true;
      audioOffer.dataset.code = code;
      $('#vpAudioOfferLabel').textContent = audioName(code);
      audioOffer.hidden = false;
      cancel(state.offerTimer);
      state.offerTimer = later(hideAudioOffer, 15000);
    }
    function hideAudioOffer() { audioOffer.hidden = true; }

    /* Sugerencia de verlo en la TV: con una TV con Google Cast en la red (el botón de transmitir a
       la vista) y el video sonando aquí desde hace CAST_OFFER_AFTER_MS, una vez por video. Como mucho
       una vez al día; con la X no vuelve en una semana, y a quien ya transmitió no se le sugiere en
       un mes (cf.castHint, en este navegador). Sale en el sitio del aviso de audio: nunca a la vez */
    const castOffer = $('#vpCastOffer');
    const CAST_OFFER_AFTER_MS = 8000;
    const DAY_MS = 86400000;
    function castHintDue() {
      const hint = stored('cf.castHint', {});
      const since = at => Date.now() - (Number(at) || 0);
      return since(hint.castAt) > 30 * DAY_MS && since(hint.dismissedAt) > 7 * DAY_MS && since(hint.shownAt) > DAY_MS;
    }
    const noteCastHint = field => remember('cf.castHint', { ...stored('cf.castHint', {}), [field]: Date.now() });

    function offerCast() {
      if (state.castOffered || state.destroyed || !tv.available() || tv.active || video.paused || !audioOffer.hidden) return;
      if (!state.startedAt || Date.now() - state.startedAt < CAST_OFFER_AFTER_MS || !castHintDue()) return;
      state.castOffered = true;
      noteCastHint('shownAt');
      castOffer.hidden = false;
      cancel(state.castOfferTimer);
      state.castOfferTimer = later(hideCastOffer, 15000);
    }
    function hideCastOffer() { castOffer.hidden = true; }

    function start() {
      loader(false);
      state.connecting = false;
      state.startedAt = state.startedAt || Date.now();
      updateAudioButton();
      offerAudio();
      if (!state.castOffered) { cancel(state.castOfferTimer); state.castOfferTimer = later(offerCast, CAST_OFFER_AFTER_MS); }
      applyResume();
      autoSubtitles();
      requestMissingSubtitles();
      party.sourceStarted();
      /* Con la TV conectada el video va a la TV (otro servidor, el episodio siguiente…) */
      if (tv.connected()) {
        state.hls?.stopLoad();
        tv.takeOver(video.currentTime);
        wake();
        return;
      }
      /* La sala está en pausa o esperando al anfitrión: arranca con ella */
      if (party.holds()) { wake(); return; }
      /* La primera vez, el pre-roll antes (si toca); la película arranca al terminar */
      if (videoAds?.prerollDue()) { videoAds.preroll(() => { playVideo(); wake(); }, { spinner: true }); return; }
      playVideo();
      wake();
    }

    /* Si el navegador no deja empezar solo, el botón grande. Un pause() mientras arrancaba (la sala se
       detuvo) también rechaza la promesa con AbortError, y eso no es que no lo deje. Con un anuncio de
       video sonando o esperando el clic de su pre-roll, espera: el anuncio la arranca al terminar */
    function playVideo() {
      if (videoAds?.holds()) { videoAds.queuePlay(); return; }
      const playing = video.play();
      if (playing?.catch) playing.catch(err => {
        if (err?.name === 'AbortError') return;
        if (embedOptions.autoplay && !video.muted && !state.mutedRetry) { state.mutedRetry = true; video.muted = true; playVideo(); return; }
        $('#vpBigPlay').hidden = false;
        heartbeatSoon();
      });
    }

    function applyResume() {
      if (state.resumeApplied) return;
      state.resumeApplied = true;
      /* En una sala se empieza donde va ella, no donde lo dejó cada uno */
      if (!local && party.active()) {
        const roomAt = party.expected();
        if (roomAt > 1 && (!video.duration || roomAt < video.duration - 1)) video.currentTime = roomAt;
        return;
      }
      if (embed) {
        const start = Number(embedOptions.start) || 0;
        if (start > 0 && (!video.duration || start < video.duration - 1)) video.currentTime = start;
        return;
      }
      const at = state.payload?.resume_at || 0;
      if (at > 10 && (!video.duration || at < video.duration - 30)) {
        video.currentTime = at;
        flash(t('Reanudando desde :time', { time: fmt.time(at) }));
      }
    }

    /* ---------------------------------------------------------- Subtítulos */
    /* Códigos de 3 letras al de 2 (el «Multi» del Servidor 15 trae 18 pistas así: ces, hun, ind…) */
    const SHORT = {
      spa: 'es', eng: 'en', ita: 'it', por: 'pt', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', jpn: 'ja', kor: 'ko', chi: 'zh', zho: 'zh', rus: 'ru', ara: 'ar',
      hin: 'hi', tur: 'tr', pol: 'pl', dut: 'nl', nld: 'nl', cze: 'cs', ces: 'cs', hun: 'hu', ind: 'id', tam: 'ta', tel: 'te', tha: 'th', ukr: 'uk',
      vie: 'vi', ben: 'bn', mal: 'ml', kan: 'kn', tgl: 'tl', swe: 'sv', dan: 'da', fin: 'fi', nor: 'no', gre: 'el', ell: 'el', rum: 'ro', ron: 'ro', heb: 'he',
    };
    const shortLanguage = code => SHORT[String(code || '').toLowerCase()] || String(code || 'und').toLowerCase();
    const baseOf = code => String(code || '').toLowerCase().split('-')[0];
    const displayNames = (() => { try { return new Intl.DisplayNames([CF.lang], { type: 'language' }); } catch (e) { return null; } })();

    function languageName(code) {
      const own = (state.payload?.subtitle_languages || []).find(l => l.code === code);
      if (own) return own.name;
      const track = state.tracks.find(x => x.language === code && x.languageName);
      if (track) return track.languageName;
      try {
        const name = displayNames?.of(code);
        if (name && name.toLowerCase() !== String(code).toLowerCase()) return name.charAt(0).toUpperCase() + name.slice(1);
      } catch (e) { /* código no reconocido */ }
      return String(code || '').toUpperCase() || t('Otro idioma');
    }

    const fromServer = subtitle => ({
      id: String(subtitle.id), language: subtitle.language, languageName: subtitle.language_name || null, catalogCode: subtitle.catalog_code || null,
      label: subtitle.label, release: subtitle.release || '', url: subtitle.url, source: subtitle.source, auto: !!subtitle.auto, hi: !!subtitle.hearing_impaired,
      fileId: subtitle.file_id || null, origin: 'os', cues: null
    });

    function addTrack(track) {
      const existing = state.tracks.find(x => x.id === track.id || x.url === track.url);
      if (existing) return existing;
      state.tracks.push(track);
      return track;
    }

    async function loadCues(track) {
      if (track.cues) return track.cues;
      const res = await fetch(track.url, { credentials: 'same-origin', signal: ctx.signal });
      if (!res.ok) throw new Error(res.status);
      track.cues = parseVtt(await res.text());
      return track.cues;
    }

    function parseVtt(text) {
      const toSec = ts => {
        const parts = ts.trim().replace(',', '.').split(':').map(Number);
        return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
      };
      const cues = [];
      text.replace(/\r/g, '').split(/\n{2,}/).forEach(block => {
        const lines = block.split('\n');
        const i = lines.findIndex(l => l.includes('-->'));
        if (i < 0) return;
        const [a, b] = lines[i].split('-->');
        const body = lines.slice(i + 1).join('\n').trim();
        if (body) cues.push({ start: toSec(a), end: toSec(b.trim().split(/\s+/)[0]), text: body });
      });
      return cues.sort((x, y) => x.start - y.start);
    }

    /* Solo se permiten <i>, <b> y <u> dentro del texto del subtítulo */
    const cueHtml = text => esc(text).replace(/&lt;(\/?)(i|b|u)&gt;/g, '<$1$2>');

    /* remember: false en las elecciones automáticas, que no deben pisar lo que eligió la persona
       (p. ej. el español elegido en /es no se impone al abrir /pt) */
    async function selectTrack(id, { silent = false, remember = true } = {}) {
      state.activeTrack = id ? String(id) : null;
      const track = state.tracks.find(x => x.id === state.activeTrack);
      if (remember) {
        prefs.subtitles = track ? track.language : 'off';
        savePrefs();
      }
      ccBtn.classList.toggle('is-on', !!track);
      cuesEl.innerHTML = '';
      tv.syncTracks();
      embed?.emit('subtitlechange', { language: track?.language || null });
      if (!track) { if (!silent) flash(t('Subtítulos desactivados')); return; }
      try {
        await loadCues(track);
        if (!silent) flash(`${t('Subtítulos: :language', { language: languageName(track.language) })}${track.auto ? '' : ` · ${track.release || track.label}`}`);
      } catch (err) {
        if (state.destroyed) return;
        if (state.activeTrack === track.id) { state.activeTrack = null; ccBtn.classList.remove('is-on'); }
        flash(t('No se pudo cargar el subtítulo'));
      }
    }

    /* Pistas que trae el video del servidor en curso */
    const currentSourceTracks = () => state.tracks.filter(track => track.origin === 'server' && track.sourceId === state.sourceIndex);

    /* La pista del video de un servidor para un idioma (la mejor sincronizada). Las forzadas o SDH
       solo si no hay otra; en español, la latina antes que la de España */
    const LATINO = /latin|latam|\blat\b|m[eé]xic/i;
    const EUROPEO = /europe|españa|espana|spain|castell/i;
    function sourceTrack(index, code) {
      const base = baseOf(code);
      const rank = track => (/forced|forzad|sdh|\[cc\]/i.test(track.label) ? 4 : 0)
        + (base === 'es' ? (LATINO.test(track.label) ? 0 : EUROPEO.test(track.label) ? 2 : 1) : 0)
        + (isOtherVariant(track, code) ? 1 : 0);
      return state.tracks
        .filter(track => track.origin === 'server' && track.sourceId === index && baseOf(track.language) === base)
        .sort((a, b) => rank(a) - rank(b))[0] || null;
    }

    /* Otra variante regional del idioma pedido (pt-PT cuando se pide pt-BR) */
    const isOtherVariant = (track, code) => String(code).includes('-') && String(track.language).toLowerCase() !== String(code).toLowerCase();

    /* El subtítulo de OpenSubtitles de un idioma, el automático primero */
    const osTrack = code => {
      const tracks = state.tracks.filter(track => track.origin === 'os' && baseOf(track.language) === baseOf(code))
        .sort((a, b) => (isOtherVariant(a, code) - isOtherVariant(b, code)) || (b.auto - a.auto));
      return tracks[0];
    };

    /* Activa sola la pista del idioma preferido si el audio está en otro idioma:
       la que trae el propio video y, si no trae ninguna, la de OpenSubtitles */
    function autoSubtitles() {
      if (state.activeTrack !== null || prefs.subtitles === 'off') return;
      const preferred = prefs.subtitles || state.payload?.preferred_language;
      if (!preferred) return;
      const base = baseOf(preferred);

      const src = state.sources[state.sourceIndex];
      const audio = state.hls?.audioTracks?.[state.hls.audioTrack]?.lang || (src?.audio || [])[0] || '';
      if (audio && audio.toLowerCase().startsWith(base)) return;
      /* Subtítulos de ese idioma ya quemados en la imagen (Subtitulado de MovieMaster): nada encima */
      if (src?.hardsubs && baseOf(src.hardsubs) === base) return;

      const track = sourceTrack(state.sourceIndex, preferred) || osTrack(preferred);
      if (track) selectTrack(track.id, { silent: true, remember: false }).then(() => { if (state.activeTrack === track.id) flash(t('Subtítulos automáticos: :language', { language: languageName(track.language) })); });
    }

    /* Pide a OpenSubtitles.org solo los idiomas automáticos que el video no trae
       (el preferido primero); llegan por la cola y el sondeo los recoge */
    async function requestMissingSubtitles() {
      if (!state.payload?.subtitle_catalog) return;
      const preferred = state.payload.preferred_language;
      const codes = (state.payload.subtitle_languages || []).map(l => l.code)
        .filter(code => !state.requested.has(code) && !sourceTrack(state.sourceIndex, baseOf(code)) && !osTrack(baseOf(code)))
        .sort((a, b) => (b === preferred) - (a === preferred));
      if (!codes.length) return;
      codes.forEach(code => state.requested.add(code));
      try {
        const res = await CF.http.request('POST', data.subtitlesUrl, { languages: codes });
        if (state.destroyed) return;
        (res.subtitles || []).forEach(subtitle => addTrack(fromServer(subtitle)));
        (res.pending || []).forEach(code => state.pending.add(code));
        autoSubtitles();
        rerender('cc');
        if (state.pending.size && !state.polling) pollSubtitles(0);
      } catch (err) {
        codes.forEach(code => state.requested.delete(code));
      }
    }

    /* Los automáticos se descargan en la cola (el video no los espera): se
       consulta pronto y luego cada vez más espaciado, unos 40 s en total */
    const POLL_DELAYS = [2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000];
    function pollSubtitles(attempt) {
      if (state.destroyed) return;
      if (attempt >= POLL_DELAYS.length) { state.polling = false; state.pending.clear(); rerender('cc'); return; }
      state.polling = true;
      later(async () => {
        try {
          const res = await fetch(data.subtitlesUrl, { credentials: 'same-origin', headers: { Accept: 'application/json', ...CF.embedHeaders?.() }, signal: ctx.signal });
          if (res.ok) {
            const body = await res.json();
            body.subtitles.forEach(subtitle => addTrack(fromServer(subtitle)));
            /* Siguen en camino solo los pedidos que el servidor aún no resolvió (los que OpenSubtitles no tiene salen) */
            if (Array.isArray(body.pending)) state.pending = new Set([...state.pending].filter(code => body.pending.includes(code)));
            state.pending.forEach(code => { if (state.tracks.some(track => track.origin === 'os' && track.language === code)) state.pending.delete(code); });
            autoSubtitles();
            rerender('cc');
          }
        } catch (err) { /* reintento silencioso */ }
        if (state.pending.size) pollSubtitles(attempt + 1);
        else state.polling = false;
      }, POLL_DELAYS[attempt]);
    }

    function renderCues() {
      const track = state.tracks.find(x => x.id === state.activeTrack);
      if (!track?.cues) { if (cuesEl.innerHTML) cuesEl.innerHTML = ''; return; }
      const now = video.currentTime - state.delay;
      const active = track.cues.filter(c => c.start <= now && now < c.end);
      const html = active.map(c => `<span>${cueHtml(c.text)}</span>`).join('');
      if (cuesEl.innerHTML !== html) cuesEl.innerHTML = html;
    }

    /* Catálogo de OpenSubtitles.org: idiomas y versiones */
    const catalog = () => state.payload?.subtitle_catalog || null;

    async function loadLanguages(force = false) {
      if (!catalog() || state.languagesLoading || ((state.languages || state.languagesError) && !force)) return;
      state.languagesLoading = true;
      state.languagesError = null;
      rerender('languages');
      try {
        state.languages = (await CF.http.json(catalog().languages)).languages || [];
      } catch (err) {
        state.languagesError = errorMessage(err, t('No pudimos consultar OpenSubtitles.org.'));
      } finally {
        state.languagesLoading = false;
        if (!state.destroyed) rerender('languages', 'cc');
      }
    }

    async function loadCandidates(code, force = false) {
      const entry = state.candidates[code];
      if (entry?.loading || (entry?.items && !force)) return;
      state.candidates[code] = { loading: true };
      try {
        const res = await CF.http.json(`${catalog().languages}/${encodeURIComponent(code)}`);
        state.candidates[code] = { items: res.candidates || [] };
      } catch (err) {
        state.candidates[code] = { error: errorMessage(err, t('No pudimos consultar OpenSubtitles.org.')) };
      }
      if (!state.destroyed && state.versions?.code === code) rerender('versions');
    }

    function openVersions(code, name, back, autoPick = false) {
      state.versions = { code, name, back, autoPick };
      render('versions');
      loadCandidates(code).then(() => pickMostDownloaded(code));
    }

    /* Desde «Cargar más idiomas»: si aún no hay subtítulos de ese idioma, se descarga
       y activa solo el más descargado (como los automáticos de español e inglés) */
    function pickMostDownloaded(code) {
      const v = state.versions;
      const items = state.candidates[code]?.items;
      if (state.destroyed || !v?.autoPick || v.code !== code || !items) return;
      v.autoPick = false;
      if (!items.length || state.tracks.some(track => track.origin === 'os' && (track.catalogCode === code || track.language === code))) return;
      const human = items.filter(c => !c.auto_translation);
      const best = (human.length ? human : items).reduce((a, b) => (b.downloads > a.downloads ? b : a));
      pickCandidate(code, best.file_id, { auto: true });
    }

    async function pickCandidate(code, fileId, { auto = false } = {}) {
      const existing = state.tracks.find(x => x.fileId === fileId);
      if (existing) { await selectTrack(existing.id); rerender('versions'); return; }
      if (state.downloading) return;
      state.downloading = fileId;
      rerender('versions');
      try {
        const res = await CF.http.request('POST', catalog().download, { language: code, file_id: fileId });
        if (state.destroyed) return;
        const track = addTrack(fromServer(res.track));
        if (auto) track.auto = true;
        await selectTrack(track.id, { silent: auto });
        if (auto && !state.destroyed && state.activeTrack === track.id) flash(t('Subtítulos en :language: el más descargado', { language: languageName(track.language) }));
      } catch (err) {
        if (!state.destroyed) flash(errorMessage(err, t('No se pudo descargar el subtítulo')));
      } finally {
        state.downloading = null;
        if (!state.destroyed) rerender('versions');
      }
    }

    /* ------------------------------------------------------ Estilo de subtítulos */
    function applyStyle() {
      const s = state.style;
      const color = (COLORS.find(([k]) => k === s.color) || COLORS[0])[2];
      vp.style.setProperty('--cue-scale', String(s.size / 100));
      vp.style.setProperty('--cue-color', color);
      vp.style.setProperty('--cue-bg', s.background === 'none' ? 'transparent' : `rgb(0 0 0 / ${s.background === 'solid' ? 1 : s.opacity / 100})`);
      vp.style.setProperty('--cue-pad', s.background === 'none' ? '0' : '0.12em 0.45em');
      vp.style.setProperty('--cue-font', (FONTS[s.font] || FONTS.inter)[1]);
      vp.style.setProperty('--cue-shadow', (EDGES[s.edge] || EDGES.shadow)[1]);
      vp.style.setProperty('--cue-weight', s.bold ? '700' : '500');
      vp.style.setProperty('--cue-offset', `${s.position + 4}%`);
    }

    /* Siempre en el navegador; con perfil, también en la cuenta */
    const pushStyle = debounce(() => {
      if (local || state.destroyed || !state.payload?.can_save_progress || !window.CF_ROUTES?.subtitleStyle) return;
      CF.http.request('PUT', window.CF_ROUTES.subtitleStyle, state.style).catch(() => { /* se guarda localmente */ });
    }, 700);
    function styleChanged() {
      applyStyle();
      tv.syncStyle();
      remember('cf.subtitleStyle', state.style);
      pushStyle();
    }
    applyStyle();

    /* --------------------------------------------------------------- Menús */
    const attrs = obj => Object.entries(obj)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `data-${k.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)}="${esc(v)}"`)
      .join(' ');
    /* `mark`: HTML propio (un icono) que va tras el texto, ya escapado por quien lo da */
    /* `sub`: texto, o { html } ya escapado (con el 4K en dorado, qualityHtml) */
    const item = (data, label, sub = '', active = false, extra = '', mark = '') =>
      `<button class="vp-menu__item${active ? ' is-active' : ''}${extra ? ` ${extra}` : ''}" type="button" ${attrs(data)}><span class="vp-menu__label"><span>${esc(label)}${mark}</span>${sub ? `<small>${typeof sub === 'object' ? sub.html : esc(sub)}</small>` : ''}</span></button>`;
    /* El rótulo de una calidad dentro de un texto: el 4K, en dorado */
    const qualityHtml = h => (h >= 2160 ? `<span class="vp-menu__4k">${esc(heightLabel(h))}</span>` : esc(heightLabel(h)));
    /* Candado de una calidad de las cuentas (isLocked) */
    const lockMark = () => {
      const text = esc(t('Solo con cuenta'));
      return `<i class="ph-fill ph-lock-simple vp-menu__lock" role="img" aria-label="${text}" title="${text}"></i>`;
    };
    /* Una fila con interruptor (role="switch"): pulsarla lo cambia sin cerrar el menú */
    const switchItem = (data, label, sub, on) =>
      `<button class="vp-menu__item vp-menu__item--switch" type="button" role="switch" aria-checked="${on}" ${attrs(data)}><span class="vp-menu__label"><span>${esc(label)}</span>${sub ? `<small>${esc(sub)}</small>` : ''}</span><span class="switch__track" aria-hidden="true"></span></button>`;
    /* Rayo de un servidor con video directo: sus segmentos salen de su CDN, no de nuestro proxy */
    const directMark = () => {
      const text = esc(t('Video directo desde la fuente'));
      return `<i class="ph-fill ph-lightning vp-menu__direct" role="img" aria-label="${text}" title="${text}"></i>`;
    };
    const title = (text, back = null) => `<div class="vp-menu__title">${back ? `<button type="button" ${attrs({ action: 'open', value: back })} aria-label="${esc(t('Volver'))}"><i class="ph-bold ph-caret-left"></i></button>` : ''}${esc(text)}</div>`;
    const note = (text, spin = false) => `<p class="vp-menu__note">${spin ? '<span class="vp-spin"></span>' : ''}${esc(text)}</p>`;
    const errorNote = (text, retry) => `<p class="vp-menu__note vp-menu__note--error">${esc(text)}<button class="btn btn--glass btn--sm" type="button" ${attrs(retry)}>${esc(t('Reintentar'))}</button></p>`;

    const catalogCount = code => (state.languages || []).find(l => l.code === code)?.count ?? null;

    /* Un grupo por idioma (primero las pistas del video en curso, luego las de
       OpenSubtitles). Español e inglés —los automáticos— siempre a la vista; los
       demás idiomas, del video o cargados de OpenSubtitles, van en «Ver otros» por
       orden alfabético */
    function languageGroups() {
      const own = (state.payload?.subtitle_languages || []).map(l => l.code);
      const fromVideo = currentSourceTracks();
      const fromOs = state.tracks.filter(track => track.origin === 'os');
      const isOwn = code => own.some(c => baseOf(c) === baseOf(code));
      const placed = new Set();
      const groupOf = code => {
        const video = fromVideo.filter(track => !placed.has(track.id) && baseOf(track.language) === baseOf(code));
        video.forEach(track => placed.add(track.id));
        const os = fromOs.filter(track => (own.includes(code) ? baseOf(track.language) === baseOf(code) : track.language === code));
        return { code, name: languageName(code), tracks: [...video, ...os], catalogCode: own.includes(code) ? code : (os.find(track => track.catalogCode)?.catalogCode || null) };
      };
      const groups = own.map(groupOf);
      const codes = [];
      fromOs.forEach(track => { if (!isOwn(track.language) && !codes.includes(track.language)) codes.push(track.language); });
      fromVideo.forEach(track => { if (!placed.has(track.id) && !codes.some(c => baseOf(c) === baseOf(track.language))) codes.push(baseOf(track.language)); });
      const others = codes.map(groupOf).sort((a, b) => a.name.localeCompare(b.name, CF.lang));
      return { groups, others };
    }

    const trackTitle = track => (track.origin === 'server' ? t('Incluido en el video') : track.auto ? t('Automático') : (track.release || track.label));
    const trackSub = track => (track.origin === 'server'
      ? (track.label || languageName(track.language))
      : [track.auto ? track.release : track.source, track.hi && 'SDH'].filter(Boolean).join(' · '));

    /* Lo que se ve bajo un idioma: la pista elegida o cuántas hay */
    function groupSummary(g) {
      const active = g.tracks.find(track => track.id === state.activeTrack);
      if (active) return [trackTitle(active), trackSub(active)].filter(Boolean).join(' · ');
      if (g.tracks.length) return t(':count opción|:count opciones', { count: g.tracks.length });
      if (state.pending.has(g.code)) return t('Buscando en OpenSubtitles…');
      return catalog() && g.catalogCode ? t('Elegir en OpenSubtitles') : t('Sin subtítulos');
    }

    /* Principal: español, inglés y «Ver otros» (los demás idiomas y OpenSubtitles) */
    function panelCc() {
      let html = title(t('Subtítulos'));
      html += item({ action: 'track', value: '' }, t('Desactivados'), '', state.activeTrack === null);
      const { groups, others } = languageGroups();
      groups.forEach(g => {
        html += item({ action: 'open-lang', value: g.code }, g.name, groupSummary(g), false, `has-caret${g.tracks.some(track => track.id === state.activeTrack) ? ' is-current' : ''}`);
      });
      if (others.length || catalog()) {
        const active = others.find(g => g.tracks.some(track => track.id === state.activeTrack));
        const sub = active ? `${active.name} · ${groupSummary(active)}`
          : others.length ? `${others.slice(0, 3).map(g => g.name).join(', ')}${others.length > 3 ? '…' : ''}`
          : t('Más idiomas en OpenSubtitles.org');
        html += item({ action: 'open', value: 'others' }, others.length ? t('Ver otros (:count)', { count: others.length }) : t('Ver otros'), sub, false, `has-caret${active ? ' is-current' : ''}`);
      }

      html += '<div class="vp-menu__sep"></div>';
      const delay = `${state.delay > 0 ? '+' : ''}${decimal(state.delay)} s`;
      html += `<div class="vp-menu__item"><span class="vp-menu__label"><span>${esc(t('Sincronización'))}</span><small>${esc(state.delay ? t('Toca el valor para reiniciar') : t('Adelanta o retrasa el texto'))}</small></span><span class="vp-menu__stepper"><button type="button" ${attrs({ action: 'delay', value: '-0.5' })} aria-label="${esc(t('Adelantar :seconds s', { seconds: decimal(0.5) }))}">−</button><button class="vp-menu__stepper-value" type="button" ${attrs({ action: 'delay', value: '0' })} aria-label="${esc(t('Reiniciar sincronización'))}"><output>${delay}</output></button><button type="button" ${attrs({ action: 'delay', value: '0.5' })} aria-label="${esc(t('Retrasar :seconds s', { seconds: decimal(0.5) }))}">+</button></span></div>`;
      html += item({ action: 'open', value: 'style' }, t('Personalizar'), t('Tamaño, color, fondo, fuente…'), false, 'has-caret');
      return html;
    }

    /* Opciones de un idioma: pistas del video, de OpenSubtitles y "Ver disponibles" */
    function panelLang() {
      const { groups, others } = languageGroups();
      const g = [...groups, ...others].find(x => x.code === state.langCode);
      if (!g) return panelCc();
      let html = title(g.name, others.includes(g) ? 'others' : 'cc');
      if (!g.tracks.length) {
        html += state.pending.has(g.code) ? note(t('Buscando en OpenSubtitles…'), true) : note(catalog() && g.catalogCode ? t('Sin subtítulos todavía: elige uno en «Ver disponibles».') : t('No hay subtítulos en este idioma.'));
      }
      g.tracks.forEach(track => { html += item({ action: 'track', value: track.id }, trackTitle(track), trackSub(track), state.activeTrack === track.id); });
      if (catalog() && g.catalogCode) {
        const count = catalogCount(g.catalogCode);
        html += '<div class="vp-menu__sep"></div>';
        html += item({ action: 'versions', code: g.catalogCode, name: g.name }, count !== null ? t('Ver disponibles (:count)', { count: number(count) }) : t('Ver disponibles'), t('Más versiones en OpenSubtitles.org'), false, 'has-caret');
      }
      return html;
    }

    /* Los demás idiomas: los del video y los ya cargados, y el acceso a OpenSubtitles */
    function panelOthers() {
      const { others } = languageGroups();
      let html = title(t('Otros idiomas'), 'cc');
      if (!others.length) html += note(t('El video no trae subtítulos en otros idiomas.'));
      others.forEach(g => {
        html += item({ action: 'open-lang', value: g.code }, g.name, groupSummary(g), false, `has-caret${g.tracks.some(track => track.id === state.activeTrack) ? ' is-current' : ''}`);
      });
      if (catalog()) {
        html += '<div class="vp-menu__sep"></div>';
        html += item({ action: 'open', value: 'languages' }, t('Cargar más idiomas'), t('Desde OpenSubtitles.org'), false, 'has-caret');
      }
      return html;
    }

    /* Idiomas de OpenSubtitles.org: español e inglés fijos arriba y el resto en orden
       alfabético. Elegir uno activa solo el subtítulo más descargado */
    function panelLanguages() {
      let html = title(t('Cargar más idiomas'), 'others');
      if (state.languagesError) return html + errorNote(state.languagesError, { action: 'retry-languages' });
      if (!state.languages) return html + note(t('Consultando OpenSubtitles.org…'), true);
      const own = (state.payload?.subtitle_languages || []).map(l => l.code);
      const pinned = own.map(code => state.languages.find(l => l.code === code)).filter(Boolean);
      const rest = state.languages.filter(l => !own.includes(l.code)).sort((a, b) => a.name.localeCompare(b.name, CF.lang));
      const row = l => {
        const sub = l.count === null
          ? t('Buscar en OpenSubtitles')
          : [l.count ? t(':n subtítulo|:n subtítulos', { count: l.count, n: number(l.count) }) : t('Sin resultados'), l.stored && t(':count descargado|:count descargados', { count: l.stored })].filter(Boolean).join(' · ');
        return item({ action: 'versions', code: l.code, name: l.name, auto: 1 }, l.name, sub, false, 'has-caret');
      };
      pinned.forEach(l => { html += row(l); });
      if (pinned.length && rest.length) html += '<div class="vp-menu__sep"></div>';
      rest.forEach(l => { html += row(l); });
      return html;
    }

    function panelVersions() {
      const v = state.versions;
      if (!v) return panelCc();
      const entry = state.candidates[v.code];
      let html = title(v.name, v.back || 'cc');
      if (!entry || entry.loading) return html + note(t('Buscando versiones…'), true);
      if (entry.error) return html + errorNote(entry.error, { action: 'retry-versions', code: v.code });
      if (!entry.items.length) return html + note(t('No hay subtítulos en este idioma para este título.'));
      entry.items.forEach(c => {
        const track = state.tracks.find(x => x.fileId === c.file_id);
        const meta = [t(':n descarga|:n descargas', { count: c.downloads, n: number(c.downloads) }), c.format.toUpperCase(), c.hearing_impaired && 'SDH', c.auto_translation && t('Traducción automática'), c.trusted && t('De confianza'), (track || c.stored_id) && t('Descargado')].filter(Boolean).join(' · ');
        html += item({ action: 'candidate', value: c.file_id, code: v.code }, c.release, meta, !!track && state.activeTrack === track.id, state.downloading === c.file_id ? 'is-loading' : '');
      });
      return html;
    }

    function panelStyle() {
      const s = state.style;
      const range = (key, label, out) => {
        const [min, max, step] = RANGES[key];
        return `<label class="vp-style__row"><span>${esc(label)}<output ${attrs({ styleOut: key })}>${esc(out)}</output></span><input class="range" type="range" min="${min}" max="${max}" step="${step}" value="${s[key]}" ${attrs({ styleKey: key })} style="--p:${((s[key] - min) / (max - min)) * 100}%"></label>`;
      };
      const seg = (key, label, options) => `<div class="vp-style__row"><span>${esc(label)}</span><div class="vp-seg" role="group" aria-label="${esc(label)}">${Object.entries(options).map(([value, text]) => `<button type="button" class="${s[key] === value ? 'is-active' : ''}" ${attrs({ action: 'style', key, value })} aria-pressed="${s[key] === value}">${esc(Array.isArray(text) ? text[0] : text)}</button>`).join('')}</div></div>`;

      return `${title(t('Personalizar subtítulos'), 'cc')}<div class="vp-style">
        <div class="vp-style__preview" aria-hidden="true"><span class="vp-style__sample">${esc(t('Así se verán tus subtítulos'))}</span></div>
        ${range('size', t('Tamaño'), `${s.size}%`)}
        <div class="vp-style__row"><span>${esc(t('Color'))}</span><div class="vp-swatches">${COLORS.map(([k, label, hex]) => `<button type="button" class="vp-swatch${s.color === k ? ' is-active' : ''}" style="--sw:${hex}" ${attrs({ action: 'style', key: 'color', value: k })} aria-label="${esc(label)}" aria-pressed="${s.color === k}"></button>`).join('')}</div></div>
        ${seg('background', t('Fondo'), BACKGROUNDS)}
        ${s.background === 'translucent' ? range('opacity', t('Opacidad del fondo'), `${s.opacity}%`) : ''}
        ${seg('font', t('Fuente'), FONTS)}
        ${seg('edge', t('Contorno'), EDGES)}
        <label class="vp-style__row vp-style__toggle"><span>${esc(t('Negrita'))}</span><span class="switch"><input type="checkbox" ${attrs({ styleKey: 'bold' })} ${s.bold ? 'checked' : ''}><span class="switch__track"></span></span></label>
        ${range('position', t('Posición vertical'), positionLabel(s.position))}
        <button class="btn btn--ghost btn--sm vp-style__reset" type="button" ${attrs({ action: 'style-reset' })}><i class="ph-bold ph-arrow-counter-clockwise"></i><span>${esc(t('Restablecer'))}</span></button>
      </div>`;
    }
    const positionLabel = p => (p <= 2 ? t('Abajo') : p >= 24 ? t('Arriba') : `${p}`);

    function panelSettings() {
      const hls = state.hls;
      const levels = hls?.levels || [];
      const current = levelHeight(levels[hls?.currentLevel]);
      const mp4 = state.sources[state.sourceIndex]?.format === 'mp4' ? state.sources[state.sourceIndex] : null;
      const quality = mp4 ? (mp4.height ? heightLabel(mp4.height) : '—') : !hls ? t('Automática') : hls.autoLevelEnabled ? (current ? t('Automática (:quality)', { quality: heightLabel(current) }) : t('Automática')) : (current ? heightLabel(current) : '—');
      let html = title(t('Ajustes'));
      html += item({ action: 'open', value: 'quality' }, t('Calidad'), quality, false, 'has-caret');
      html += item({ action: 'open', value: 'speed' }, t('Velocidad'), video.playbackRate === 1 ? t('Normal') : `${number(video.playbackRate)}×`, false, 'has-caret');
      /* En una serie: pasar solo al siguiente episodio al terminar */
      if (episodic()) html += switchItem({ action: 'autoplay' }, t('Reproducción automática'), t('Pasa solo al siguiente episodio'), autoplayNext());
      /* Lo que en vertical no cabe en la barra: cada fila pulsa su botón, que sigue ahí aunque no se vea */
      if (COMPACT_BAR.matches) {
        const audio = currentAudio();
        const more = [
          [episodesBtn, t('Episodios'), ''],
          [audioBtn, t('Idioma del audio'), audio ? audioName(audio) : ''],
          [serversBtn, t('Servidores'), state.sources[state.sourceIndex] ? serverName(state.sourceIndex) : ''],
          [$('#vpPartyBtn'), t('CineFlix Party'), ''],
          [castBtn, t('Transmitir a la TV'), '']
        ].filter(([button]) => button && !button.hidden);
        if (more.length) html += '<div class="vp-menu__sep"></div>';
        more.forEach(([button, label, sub]) => { html += item({ action: 'press', value: button.id }, label, sub, false, 'has-caret'); });
      }
      return html;
    }

    function panelQuality() {
      const hls = state.hls;
      const manual = hls && !hls.autoLevelEnabled ? levelHeight(hls.levels[hls.currentLevel]) : null;
      let html = title(t('Calidad'), 'settings');
      html += item({ action: 'quality', value: 'auto' }, t('Automática'), t('Se ajusta a tu conexión'), !manual);
      qualityOptions().forEach(o => {
        const sub = o.locked
          ? t('Inicia sesión para verla')
          : o.source === state.sourceIndex
            ? (o.bitrate ? `${decimal(o.bitrate / 1e6)} Mbps` : '')
            : serverName(o.source);
        /* El 4K va en dorado; una de las cuentas, con candado */
        const classes = [o.height >= 2160 ? 'is-4k' : '', o.locked ? 'is-locked' : ''].filter(Boolean).join(' ');
        html += item({ action: 'quality', value: o.height }, heightLabel(o.height), sub, !o.locked && manual === o.height && o.source === state.sourceIndex, classes, o.locked ? lockMark() : '');
      });
      const audio = currentAudio();
      if (audio) html += note(t('Calidades en :audio: para otras, cambia el idioma del audio.', { audio: inSentence(audioName(audio)) }));
      if (sameAudioSources().some(i => !state.sourceHeights[i])) html += note(t('Consultando las calidades de los otros servidores…'), true);
      else if (state.moreLoading) html += note(t('Buscando más servidores…'), true);
      return html;
    }

    /* Un idioma por fila, de todos los servidores: elegir uno cambia lo necesario */
    function panelAudio() {
      const current = currentAudio();
      const options = audioOptions();
      let html = title(t('Idioma del audio'));
      if (!options.length && !state.moreLoading) html += note(t('Los servidores no indican el idioma del audio.'));
      options.forEach(o => {
        const other = o.sources.includes(state.sourceIndex) ? -1 : bestSourceFor(o.code);
        const sub = o.code === current ? `${t('Suena ahora')}${hardsubsNote(state.sourceIndex)}`
          : o.sources.includes(state.sourceIndex) ? t('En este servidor')
          : other >= 0 && sameServer(other, state.sourceIndex) ? `${t('En este servidor')}${hardsubsNote(other)}`
          : other >= 0 ? `${t('Cambia al Servidor :n', { n: serverKey(other) })}${state.sources[other].height ? ` · ${heightLabel(state.sources[other].height)}` : ''}${hardsubsNote(other)}`
          : t('No responde');
        html += item({ action: 'audio-lang', value: o.code }, audioName(o.code), sub, o.code === current);
      });
      if (state.moreLoading) html += note(t('Buscando más idiomas en otros servidores…'), true);
      return html;
    }

    function panelSource() {
      let html = title(t('Servidores'));
      serverGroups().forEach(members => {
        /* Un servidor de varios idiomas: sus audios en el orden de siempre (latino primero), el Subtitulado marcado */
        const ordered = members.length > 1
          ? [...members].sort((a, b) => audioRank(normalizeAudio(state.sources[a].audio?.[0])) - audioRank(normalizeAudio(state.sources[b].audio?.[0])))
          : members;
        const audio = ordered.map(i => {
          const names = inSentence(audioNames(state.sources[i].audio));
          return names && state.sources[i].hardsubs ? t(':audio (subtitulado)', { audio: names }) : names;
        }).filter(Boolean);
        /* Su calidad más alta, también para un invitado (la que pasa del tope se ve con cuenta: locked_above) */
        const height = Math.max(0, ...members.map(i => state.sources[i].height || 0));
        const failed = members.every(i => state.failedSources.has(i));
        /* Un servidor conocido se resuelve al elegirlo; mientras, «Conectando…» (antes de elegirlo, nada: «Se conecta
           al elegirlo» sobraba, nov/2026) */
        const connecting = !failed && (state.resolving.has(serverKey(members[0])) || members.includes(state.awaiting));
        const status = failed ? t('No responde') : connecting ? t('Conectando…') : '';
        const subHtml = [height && qualityHtml(height), audio.length && esc(t('Audio: :audio', { audio: audio.join(', ') })), status && esc(status)].filter(Boolean).join(' · ');
        const sub = subHtml ? { html: subHtml } : '';
        /* El rayo, si la fuente que sonaría al elegirlo tiene video directo; un servidor lento (isSlow), nunca */
        const entry = serverEntry(members[0]);
        const mark = playsDirect(entry) && !isSlow(entry) ? directMark() : '';
        html += item({ action: 'source', value: members[0] }, serverName(members[0]), sub, members.includes(state.sourceIndex), '', mark);
      });
      if (state.moreLoading) html += note(t('Buscando más servidores…'), true);
      return html;
    }

    function panelSpeed() {
      let html = title(t('Velocidad'), 'settings');
      [0.5, 0.75, 1, 1.25, 1.5, 2].forEach(r => { html += item({ action: 'rate', value: r }, r === 1 ? t('Normal') : `${number(r)}×`, '', video.playbackRate === r); });
      return html;
    }

    const PANELS = { cc: panelCc, lang: panelLang, others: panelOthers, languages: panelLanguages, versions: panelVersions, style: panelStyle, settings: panelSettings, quality: panelQuality, audio: panelAudio, source: panelSource, speed: panelSpeed };
    const CC_PANELS = ['cc', 'lang', 'others', 'languages', 'versions', 'style'];

    function render(panel) {
      const keepScroll = state.panel === panel ? menu.scrollTop : 0;
      state.panel = panel;
      menu.dataset.panel = panel;
      menu.innerHTML = PANELS[panel]();
      menu.hidden = false;
      menu.scrollTop = keepScroll;
      if (panel === 'cc' || panel === 'languages') loadLanguages();
    }
    /* Vuelve a pintar el panel abierto si es uno de los indicados (los paneles de un
       idioma y de "Ver otros" cambian con las mismas pistas que el principal) */
    const rerender = (...panels) => {
      if (menu.hidden) return;
      if (panels.includes(state.panel) || (panels.includes('cc') && ['lang', 'others'].includes(state.panel))) render(state.panel);
    };
    const closeMenu = () => { menu.hidden = true; menu.dataset.panel = ''; state.panel = ''; };

    /* El menú se repinta mientras dura el click: stopPropagation evita que el
       listener del documento lo tome por un click fuera y cierre el panel */
    ctx.on(menu, 'click', e => {
      e.stopPropagation();
      const b = e.target.closest('[data-action]');
      if (!b || b.disabled) return;
      const d = b.dataset;
      switch (d.action) {
        case 'open': return render(d.value);
        case 'open-lang': state.langCode = d.value; return render('lang');
        case 'track': selectTrack(d.value || null); return render('cc');
        case 'versions': return openVersions(d.code, d.name, ['languages', 'lang'].includes(state.panel) ? state.panel : 'cc', d.auto === '1');
        case 'candidate': return pickCandidate(d.code, Number(d.value));
        case 'delay':
          state.delay = Number(d.value) === 0 ? 0 : Math.round((state.delay + Number(d.value)) * 10) / 10;
          renderCues();
          return render('cc');
        case 'style': state.style[d.key] = d.value; styleChanged(); return render('style');
        case 'style-reset': state.style = { ...STYLE_DEFAULTS }; styleChanged(); return render('style');
        case 'quality': return chooseQuality(d.value) === false ? undefined : render('settings');
        case 'audio-lang':
          if (party.denied('source')) return closeMenu();
          chooseAudio(d.value);
          party.userSource({ server: serverKey(state.awaiting >= 0 ? state.awaiting : state.sourceIndex), audio: d.value });
          return closeMenu();
        case 'source': {
          if (party.denied('source')) return closeMenu();
          state.handPicked = true;
          state.pickedServer = serverKey(Number(d.value));
          state.failedSources.clear();
          const entry = serverEntry(Number(d.value));
          /* Uno conocido se resuelve antes: la sala cambia cuando ya suena, no al elegirlo */
          if (isPending(entry)) playSource(entry, { height: preferredHeight() }).then(ok => { if (ok) party.userSource(partyBridge.source()); });
          else {
            playSource(entry, { height: preferredHeight() });
            party.userSource(partyBridge.source());
          }
          return closeMenu();
        }
        case 'rate':
          /* La sala va a velocidad normal: los invitados corrigen la deriva con la velocidad */
          if (party.active()) { flash(t('En una party la velocidad queda en normal')); return render('settings'); }
          video.playbackRate = Number(d.value);
          return render('settings');
        case 'autoplay':
          setAutoplay(!autoplayNext());
          return render('settings');
        /* Desde Ajustes en vertical: como pulsar ese botón de la barra (abre su menú o su panel) */
        case 'press':
          closeMenu();
          return document.getElementById(d.value)?.click();
        case 'retry-languages': return loadLanguages(true);
        case 'retry-versions': loadCandidates(d.code, true); return render('versions');
      }
    });
    /* Deslizadores y casillas del panel de estilo: cambio en vivo, sin repintar */
    ctx.on(menu, 'input', e => {
      const key = e.target.dataset.styleKey;
      if (!key || e.target.type !== 'range') return;
      const [min, max] = RANGES[key];
      state.style[key] = Number(e.target.value);
      e.target.style.setProperty('--p', `${((state.style[key] - min) / (max - min)) * 100}%`);
      const out = menu.querySelector(`[data-style-out="${key}"]`);
      if (out) out.textContent = key === 'position' ? positionLabel(state.style[key]) : `${state.style[key]}%`;
      styleChanged();
    });
    ctx.on(menu, 'change', e => {
      if (e.target.dataset.styleKey !== 'bold') return;
      state.style.bold = e.target.checked;
      styleChanged();
    });

    /* Cada botón abre su menú y, si ya está abierto, lo cierra */
    const MENU_BUTTONS = [
      [ccBtn, 'cc', CC_PANELS],
      [audioBtn, 'audio', ['audio']],
      [serversBtn, 'source', ['source']],
      [settingsBtn, 'settings', ['settings', 'quality', 'speed']]
    ];
    MENU_BUTTONS.forEach(([button, panel, panels]) => ctx.on(button, 'click', e => {
      e.stopPropagation();
      if (!menu.hidden && panels.includes(state.panel)) closeMenu();
      else { party.closePanel(); render(panel); }
    }));
    ctx.on(document, 'click', e => {
      if (menu.hidden) return;
      const path = e.composedPath();
      if (!path.includes(menu) && !MENU_BUTTONS.some(([button]) => path.includes(button))) closeMenu();
    });
    ctx.on($('#vpAudioOfferGo'), 'click', e => { e.stopPropagation(); chooseAudio(audioOffer.dataset.code); });
    ctx.on($('#vpAudioOfferClose'), 'click', e => { e.stopPropagation(); hideAudioOffer(); });
    ctx.on($('#vpCastOfferGo'), 'click', e => { e.stopPropagation(); hideCastOffer(); tv.toggle(); });
    ctx.on($('#vpCastOfferClose'), 'click', e => { e.stopPropagation(); hideCastOffer(); noteCastHint('dismissedAt'); });

    /* ------------------------------------------------ Panel de información */
    /* Resumen del título a un lado del video; se cierra con la X, Escape o un clic
       en el video. Usa una clase (no hidden) para poder deslizarse. */
    const infoBtn = $('#vpInfoBtn');
    const toggleInfo = open => {
      info.classList.toggle('is-open', open);
      info.inert = !open;
      info.setAttribute('aria-hidden', String(!open));
      infoBtn.setAttribute('aria-expanded', String(open));
      wake();
      if (open) {
        closeMenu();
        party.closePanel();
        if (episodesOpen()) toggleEpisodes(false);
        info.focus({ preventScroll: true });
      } else if (info.contains(document.activeElement)) {
        vp.focus({ preventScroll: true });
      }
    };
    ctx.on(infoBtn, 'click', e => { e.stopPropagation(); toggleInfo(!infoOpen()); });
    ctx.on($('#vpInfoClose'), 'click', () => toggleInfo(false));

    /* ------------------------------------------------ Temporadas y episodios */
    /* Solo en una serie (con una descarga no está): un panel como el de información con las temporadas y
       los episodios de una. La que se ve llega en la página; las demás se piden a seasons.player al
       elegirlas y se guardan mientras dure el reproductor. Al abrirlo vuelve a la temporada que suena, con
       su episodio a la vista. Elegir otro es navegar a su reproductor, como con «Siguiente»: en una party,
       solo con permiso (la sala pasa a él y los invitados lo siguen, core/party.js) y, transmitiendo, la TV
       recibe el episodio nuevo en cuanto arranca (start) */
    const episodes = $('#vpEpisodes');
    const episodesBtn = $('#vpEpisodesBtn');
    const episodesList = $('#vpEpisodesList');
    const episodesBody = $('#vpEpisodesBody');
    const seasonSelect = $('#vpSeason');
    const episodesOpen = () => !!episodes?.classList.contains('is-open');
    const playingSeason = Number(data.season) || 0;
    const playingEpisode = `${playingSeason}:${Number(data.episode) || 0}`;
    const seasonLists = new Map();
    let shownSeason = playingSeason;

    /* En una sala sin permiso para cambiar de episodio, el panel lo dice (el aviso de denied queda detrás) */
    const refreshEpisodesNote = (force = false) => {
      const note = $('#vpEpisodesNote');
      if (note) note.hidden = !force && !(party.active() && !party.can('title'));
    };

    /* El episodio que suena: marcado y, si ya se sabe, con lo que va de él */
    function markPlayingEpisode({ progress = false } = {}) {
      const item = episodesList?.querySelector(`[data-episode="${playingEpisode}"]`);
      if (!item) return null;
      item.classList.add('is-current');
      item.setAttribute('aria-current', 'true');
      let meta = item.querySelector('.vp-episode__meta');
      if (!meta) {
        meta = document.createElement('span');
        meta.className = 'vp-episode__meta';
        item.querySelector('.vp-episode__title').after(meta);
      }
      if (!meta.querySelector('.vp-episode__now')) meta.insertAdjacentHTML('afterbegin', `<span class="vp-episode__now">${esc(t('Viendo ahora'))}</span>`);
      const p = progress && !state.markedWatched ? playback() : null;
      if (p?.duration && isFinite(p.duration)) {
        if (!item.querySelector('.progress')) item.querySelector('.vp-episode__media').insertAdjacentHTML('beforeend', '<span class="progress"><span></span></span>');
        item.querySelector('.progress > span').style.width = `${Math.round(clamp(p.time / p.duration, 0, 1) * 100)}%`;
      }
      return item;
    }

    /* Desplaza la lista (no la página) hasta dejar ese episodio en el centro */
    const centerEpisode = item => {
      if (!item) { episodesBody.scrollTop = 0; return; }
      episodesBody.scrollTop += item.getBoundingClientRect().top - episodesBody.getBoundingClientRect().top - (episodesBody.clientHeight - item.offsetHeight) / 2;
    };

    function paintSeason(number, html) {
      episodesList.classList.remove('is-loading');
      episodesList.innerHTML = html;
      centerEpisode(number === playingSeason ? markPlayingEpisode({ progress: true }) : null);
    }

    async function showSeason(number) {
      shownSeason = number;
      if (seasonSelect.value !== String(number)) seasonSelect.value = String(number);
      if (seasonLists.has(number)) return paintSeason(number, seasonLists.get(number));
      episodesList.classList.add('is-loading');
      try {
        const res = await CF.http.get(episodes.dataset.endpoint.replace('__SEASON__', number));
        if (!res.ok) throw new Error(res.status);
        const html = await res.text();
        if (state.destroyed) return;
        seasonLists.set(number, html);
        if (shownSeason === number) paintSeason(number, html);
      } catch (err) {
        if (state.destroyed || shownSeason !== number) return;
        episodesList.classList.remove('is-loading');
        episodesList.innerHTML = errorNote(t('No pudimos cargar los episodios'), { action: 'retry-season' });
      }
    }

    const toggleEpisodes = open => {
      if (!episodes) return;
      episodes.classList.toggle('is-open', open);
      episodes.inert = !open;
      episodes.setAttribute('aria-hidden', String(!open));
      episodesBtn?.setAttribute('aria-expanded', String(open));
      wake();
      if (open) {
        closeMenu();
        party.closePanel();
        if (infoOpen()) toggleInfo(false);
        refreshEpisodesNote();
        if (shownSeason !== playingSeason) showSeason(playingSeason);
        else centerEpisode(markPlayingEpisode({ progress: true }));
        episodes.focus({ preventScroll: true });
      } else if (episodes.contains(document.activeElement)) {
        vp.focus({ preventScroll: true });
      }
    };

    if (episodes) {
      seasonLists.set(playingSeason, episodesList.innerHTML);
      markPlayingEpisode();
    }
    ctx.on(episodesBtn, 'click', e => { e.stopPropagation(); toggleEpisodes(!episodesOpen()); });
    ctx.on($('#vpEpisodesClose'), 'click', () => toggleEpisodes(false));
    ctx.on(seasonSelect, 'change', () => showSeason(Number(seasonSelect.value)));
    /* «Marcar como visto» (core/ui.js lo pinta en la lista a la vista): las otras temporadas guardadas se vuelven a
       pedir. Marcado el que suena, deja de guardarse por dónde va (el siguiente guardado quitaría la marca) */
    ctx.on(window, 'cf:store', e => {
      if (e.detail?.type !== 'watched') return;
      seasonLists.clear();
      if (e.detail.id === `${Number(data.tmdbId)}:${playingEpisode}`) state.markedWatched = !!e.detail.watched;
    });
    ctx.on(episodes, 'click', e => {
      if (e.target.closest('[data-action="retry-season"]')) return showSeason(shownSeason);
      const link = e.target.closest('a.vp-episode');
      /* Con Ctrl, Mayús o Cmd se abre aparte, como cualquier enlace */
      if (!link || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      if (link.classList.contains('is-current')) return toggleEpisodes(false);
      if (party.denied('title')) return refreshEpisodesNote(true);
      toggleEpisodes(false);
      CF.navigate(link.href);
    });

    /* ------------------------------------------------ Reporte y feedback (core/feedback.js) */
    /* El modal sale fuera del video: en pantalla completa no se vería. Va con lo que se ve
       (Sistema → Feedback): el título, el servidor, el segundo, la calidad, el audio y los subtítulos */
    function reportAbout() {
      const p = playback();
      const source = state.sources[state.sourceIndex];
      const hls = state.hls;
      const height = source?.format === 'mp4' ? source.height : levelHeight(hls?.levels?.[hls?.currentLevel]);
      const track = state.tracks.find(x => x.id === state.activeTrack);
      const audio = source ? currentAudio() : null;
      const position = p && Number.isFinite(p.time) ? Math.floor(p.time) : null;
      /* El título y, en un episodio, su código y nombre (en una película el subtítulo es el año y la duración) */
      const heading = [$('#vpHeading')?.textContent, Number(data.episode) ? $('#vpSubheading')?.textContent : ''].map(text => (text || '').trim()).filter(Boolean).join(' · ');
      return {
        position,
        heading,
        about: {
          media_type: data.mediaType,
          tmdb_id: Number(data.tmdbId),
          season: Number(data.season) || null,
          episode: Number(data.episode) || null,
          title: heading.slice(0, 200) || null,
          server: source ? `Servidor ${serverKey(state.sourceIndex)}` : null,
          position,
          context: {
            quality: height ? heightLabel(height) : null,
            audio: audio || null,
            subtitles: track ? [track.language, trackTitle(track)].filter(Boolean).join(' · ').slice(0, 80) : null,
            party: party.active() ? party.role() || 'sí' : null,
            cast: tv.active ? 'sí' : null,
            direct: !tv.active && state.directNow ? 'sí' : null
          }
        }
      };
    }
    ctx.on($('#vpReportBtn'), 'click', async e => {
      e.stopPropagation();
      if (!CF.feedback) return;
      const { position, heading, about } = reportAbout();
      closeMenu();
      toggleInfo(false);
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
      const summary = [heading, position !== null ? fmt.time(position) : null].filter(Boolean).join(' · ');
      CF.feedback.open({ source: 'player', about, summary });
    });


    /* ------------------------------------------------ Transmitir a la TV (Google Cast) */
    /* El receptor por defecto de Google Cast (Chromecast, Android TV) descarga el
       video y los subtítulos por su cuenta: se le pasan URLs a las que pueda
       llegar (cast_base_url, nunca "localhost"). Mientras se transmite, el video
       local se detiene y los controles del reproductor manejan la TV. */
    const castBtn = $('#vpCast');
    const tv = (() => {
      let context = null, remote = null, controller = null;
      let active = false, loading = false, lastTime = 0, lastDuration = 0, finished = false, ids = new Map();
      const listeners = [];
      const listen = (target, type, fn) => { target.addEventListener(type, fn); listeners.push(() => target.removeEventListener(type, fn)); };
      const session = () => context?.getCurrentSession() || null;
      const media = () => session()?.getMediaSession() || null;
      const deviceName = () => session()?.getCastDevice()?.friendlyName || t('tu TV');
      /* Qué reproduce la TV: el URL firmado cambia con cada búsqueda de fuentes, esta clave no */
      const mediaKey = [data.mediaType, data.tmdbId, Number(data.season) || 0, Number(data.episode) || 0].join(':');
      const playingHere = () => {
        const current = media();
        return !!current && current.playerState !== chrome.cast.media.PlayerState.IDLE && current.media?.customData?.cineflix === mediaKey;
      };
      /* La TV ya reproduce el video de esta página. Mientras carga uno nuevo (otro episodio,
         otro servidor) sigue informando del anterior: su tiempo no es el de este video. Un
         estado sin customData se reconoce por el id de la pestaña en la URL (castTabOf) */
      const isOurs = () => !loading && (media()?.media?.customData?.cineflix === mediaKey || castTabOf(media()) === tabId);
      /* Posición en la TV: la estimada por la sesión de video (un RemotePlayer recién creado
         marca 0 hasta sincronizarse); mientras carga, el punto pedido */
      const remoteTime = () => (isOurs() ? media().getEstimatedTime() : lastTime);
      /* Lo que hace la TV: el de la sesión de video, que getStatus deja al día, antes que el del RemotePlayer */
      const remoteState = () => media()?.playerState ?? remote?.playerState;
      /* Pide a la TV su estado al momento (como mucho 2 s) */
      const freshStatus = current => new Promise(resolve => { current.getStatus(null, resolve, resolve); setTimeout(resolve, 2000); });
      /* La TV reproduce este video, o lo está cargando para reproducirlo (autoplay) */
      const tvPlaying = () => active && (loading || (isOurs() && [chrome.cast.media.PlayerState.PLAYING, chrome.cast.media.PlayerState.BUFFERING].includes(remoteState())));

      /* Mientras la TV reproduce, el video de este equipo está en pausa y el sistema apagaría la
         pantalla como en cualquier página quieta: se mantiene encendida (Screen Wake Lock), igual
         que al ver el video aquí. Con la TV en pausa se suelta. El navegador la suelta al ocultar
         la pestaña: al volver se pide otra */
      let wakeLock = null, wakeRequest = null;
      const wantsAwake = () => !state.destroyed && !document.hidden && tvPlaying();
      function keepAwake() {
        if (!wantsAwake()) {
          wakeLock?.release().catch(() => {});
          wakeLock = null;
          return;
        }
        if (wakeLock || wakeRequest || !navigator.wakeLock) return;
        wakeRequest = navigator.wakeLock.request('screen').then(lock => {
          /* La TV se detuvo mientras se pedía */
          if (!wantsAwake()) { lock.release().catch(() => {}); return; }
          wakeLock = lock;
          lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
        }, () => { /* sin permiso (p. ej. con ahorro de batería): la pantalla se apaga como siempre */ }).finally(() => { wakeRequest = null; });
      }
      /* activeTrackIds mezcla el audio del HLS con el subtítulo: solo se toca el texto */
      const textTrackIds = current => new Set((current.media?.tracks || []).filter(track => track.type === chrome.cast.media.TrackType.TEXT).map(track => track.trackId));

      /* URL con la que la TV llega a un recurso del sitio */
      const reachable = url => {
        const u = new URL(url, location.href);
        return new URL(u.pathname + u.search, `${state.payload?.cast_base_url || location.origin}/`).href;
      };

      function metadata() {
        const M = chrome.cast.media;
        const title = state.payload?.title || document.title;
        const subtitle = state.payload?.subtitle || '';
        let md;
        if (Number(data.season) > 0) {
          /* Episodio: la serie aparte y "T1:E2 · Nombre" como título */
          md = new M.TvShowMediaMetadata();
          md.seriesTitle = title;
          md.title = subtitle || title;
          md.season = Number(data.season);
          md.episode = Number(data.episode);
        } else {
          md = new M.MovieMediaMetadata();
          md.title = title;
          md.subtitle = subtitle;
        }
        if (video.poster) md.images = [new chrome.cast.Image(video.poster)];
        return md;
      }

      /* Subtítulos de OpenSubtitles y, de los que trae el video, los de los idiomas
         automáticos, el del perfil y el activo (la TV los descarga todos al empezar;
         elegir otro recarga el video con él) */
      function tracks() {
        ids = new Map();
        const M = chrome.cast.media;
        const wanted = new Set([...(state.payload?.subtitle_languages || []).map(l => l.code), state.payload?.preferred_language]
          .filter(Boolean).map(code => code.slice(0, 2)));
        const fromVideo = currentSourceTracks().filter(subtitle => subtitle.id === state.activeTrack || wanted.has((subtitle.language || '').slice(0, 2)));
        return [...state.tracks.filter(subtitle => subtitle.origin === 'os'), ...fromVideo].map((subtitle, i) => {
          ids.set(subtitle.id, i + 1);
          const track = new M.Track(i + 1, M.TrackType.TEXT);
          track.trackContentId = reachable(subtitle.url);
          track.trackContentType = 'text/vtt';
          track.subtype = M.TextTrackType.SUBTITLES;
          track.name = subtitle.origin === 'server' ? `${languageName(subtitle.language)} · ${subtitle.label || t('del video')}` : `${languageName(subtitle.language)}${subtitle.auto ? '' : ` · ${subtitle.release || subtitle.label}`}`;
          track.language = subtitle.language;
          track.customData = { id: subtitle.id };
          return track;
        });
      }

      /* El estilo elegido en "Personalizar" (la posición vertical la decide la TV) */
      function textStyle() {
        const M = chrome.cast.media;
        const st = state.style;
        const alpha = v => Math.round(clamp(v, 0, 1) * 255).toString(16).padStart(2, '0').toUpperCase();
        const style = new M.TextTrackStyle();
        style.foregroundColor = `${(COLORS.find(([k]) => k === st.color) || COLORS[0])[2]}FF`;
        style.backgroundColor = st.background === 'none' ? '#00000000' : `#000000${alpha(st.background === 'solid' ? 1 : st.opacity / 100)}`;
        style.edgeType = { none: M.TextTrackEdgeType.NONE, outline: M.TextTrackEdgeType.OUTLINE, raised: M.TextTrackEdgeType.RAISED }[st.edge] || M.TextTrackEdgeType.DROP_SHADOW;
        style.edgeColor = '#000000FF';
        style.fontScale = st.size / 100;
        style.fontGenericFamily = { serif: M.TextTrackFontGenericFamily.SERIF, mono: M.TextTrackFontGenericFamily.MONOSPACED_SANS_SERIF }[st.font] || M.TextTrackFontGenericFamily.SANS_SERIF;
        style.fontStyle = st.bold ? M.TextTrackFontStyle.BOLD : M.TextTrackFontStyle.NORMAL;
        return style;
      }

      function begin() {
        if (active) return;
        active = true;
        hideCastOffer();
        noteCastHint('castAt');
        lastTime = video.currentTime;
        video.pause();
        state.hls?.stopLoad();
        vp.classList.add('is-casting');
        $('#vpCastInfo').hidden = false;
        $('#vpCastDevice').textContent = deviceName();
        castBtn.classList.add('is-on');
        castBtn.setAttribute('aria-label', t('Dejar de transmitir'));
        loader(false);
        party.castChanged(true);
        if (remote?.isMediaLoaded && isOurs()) {
          lastTime = remoteTime();
          playIcon(!remote.isPaused);
          volumeIcon(remote.volumeLevel, remote.isMuted);
          renderProgress(lastTime, remote.duration);
        }
        keepAwake();
      }

      function end() {
        if (!active) return;
        active = false;
        vp.classList.remove('is-casting');
        $('#vpCastInfo').hidden = true;
        castBtn.classList.remove('is-on');
        castBtn.setAttribute('aria-label', t('Transmitir a la TV'));
        keepAwake();
        if (state.destroyed) return;
        party.castChanged(false);
        heartbeatSoon();
        /* Se sigue en este equipo donde iba la TV */
        if (lastTime > 0) video.currentTime = lastTime;
        state.hls?.startLoad(lastTime > 0 ? lastTime : -1);
        playIcon(false);
        flash(t('Transmisión finalizada: continúa aquí'));
      }

      /* Al volver a esta página con la TV ya reproduciendo este título: solo se toma el
         control, y el subtítulo que se ve en la TV pasa a ser el del reproductor */
      function follow() {
        if (!playingHere()) return false;
        const current = media();
        /* Por el número de servidor y su audio: el índice de una fuente es el orden en que
           llegó, y cambia al recargar */
        const { server, audio } = current.media.customData;
        const members = state.sources.map((s, i) => i).filter(i => serverKey(i) === server);
        const source = members.find(i => sameAudio(state.sources[i].audio?.[0], audio)) ?? (members.includes(state.sourceIndex) ? state.sourceIndex : members[0]) ?? -1;
        if (source !== state.sourceIndex) {
          /* La TV va por otro servidor: el reproductor pasa a ese (start() vuelve aquí) o,
             si aún no está en la lista, la TV recibe este en el mismo punto */
          if (state.sources[source] && !state.failedSources.has(source)) playSource(source);
          else load(current.getEstimatedTime());
          return true;
        }
        ids = new Map((current.media.tracks || []).filter(track => track.customData?.id).map(track => [track.customData.id, track.trackId]));
        adoptTab(current.media.customData.tab);
        begin();
        const texts = textTrackIds(current);
        const remoteId = (current.activeTrackIds || []).find(id => texts.has(id));
        const ours = [...ids].find(([, trackId]) => trackId === remoteId)?.[0] || null;
        if (ours !== state.activeTrack && (!ours || state.tracks.some(track => track.id === ours))) selectTrack(ours, { silent: true });
        return true;
      }

      /* Con la TV conectada: si ya reproduce este título se toma el control; si no, recibe
         este video. Tras recargar la página la sesión vuelve antes que el video de la TV, y
         su primer estado llega incompleto (sin customData ni la posición al día): se espera
         a que aparezca y se pide uno completo antes de decidir. */
      let takingOver = null;
      function takeOver(at) {
        if (active) return load(remoteTime());
        takingOver ||= (async () => {
          const until = Date.now() + 2500;
          while (!media() && Date.now() < until && !state.destroyed) await new Promise(resolve => setTimeout(resolve, 100));
          const current = media();
          if (current) await freshStatus(current);
          if (state.destroyed || active) return;
          if (!follow()) await load(at);
        })().finally(() => { takingOver = null; });
        return takingOver;
      }

      async function load(at = 0) {
        const current = session();
        const src = state.sources[state.sourceIndex];
        /* Una conocida aún sin resolver no tiene URL: la TV la recibe cuando suene aquí */
        if (!current || !src || src.pending) return;
        const M = chrome.cast.media;
        /* subs=0: el proxy quita los subtítulos incrustados en el HLS (la TV los recibe aparte).
           Un MP4 (Servidor 7) va tal cual: la TV pide los rangos al proxy. cast: el id de esta
           pestaña, que el proxy lleva a cada segmento; mientras la TV los pida, el scraper sabe
           que reproduce aunque este teléfono se duerma (Sistema → «Personas en el reproductor») */
        const url = new URL(reachable(src.url));
        const mp4 = src.format === 'mp4';
        if (!mp4) url.searchParams.set('subs', '0');
        url.searchParams.set('cast', tabId);
        const info = new M.MediaInfo(url.href, mp4 ? 'video/mp4' : 'application/x-mpegurl');
        info.streamType = M.StreamType.BUFFERED;
        if (!mp4) {
          info.hlsSegmentFormat = M.HlsSegmentFormat.TS;
          info.hlsVideoSegmentFormat = M.HlsVideoSegmentFormat.MPEG2_TS;
        }
        info.metadata = metadata();
        info.tracks = tracks();
        info.textTrackStyle = textStyle();
        info.customData = { cineflix: mediaKey, source: state.sourceIndex, server: serverKey(state.sourceIndex), audio: normalizeAudio(src.audio?.[0]), tab: tabId };
        const request = new M.LoadRequest(info);
        request.currentTime = Math.max(0, at || 0);
        /* En una sala en pausa, la TV carga el video y espera */
        request.autoplay = !party.holds();
        const activeId = ids.get(state.activeTrack);
        request.activeTrackIds = activeId ? [activeId] : [];
        finished = false;
        lastDuration = 0;
        loading = true;
        begin();
        lastTime = request.currentTime;
        renderProgress(lastTime, video.duration);
        try {
          await current.loadMedia(request);
          flash(t('Reproduciendo en :device', { device: deviceName() }));
        } catch (err) {
          console.warn('[cast] la TV no cargó el video', err);
          flash(t('La TV no pudo cargar el video'));
          return;
        } finally {
          loading = false;
          heartbeatSoon();
          keepAwake();
        }
        /* Subtítulo elegido mientras la TV cargaba (p. ej. llegó el de OpenSubtitles) */
        if ((ids.get(state.activeTrack) || null) !== (activeId || null)) syncTracks();
        /* El idioma de la sala, si el master trae varias pistas: cada carga vuelve a la primera */
        if (party.audio()) setAudio(party.audio());
      }

      /* Pasa la TV a la pista de audio de ese idioma, sin tocar el subtítulo. false si la TV no da esa pista */
      function setAudio(code) {
        const current = media();
        if (!active || loading || !current) return false;
        const M = chrome.cast.media;
        const audios = (current.media?.tracks || []).filter(track => track.type === M.TrackType.AUDIO);
        const wanted = audios.find(track => sameAudio(track.language, code)) || audios.find(track => baseOf(track.language) === baseOf(code));
        if (!wanted) return false;
        const others = (current.activeTrackIds || []).filter(trackId => !audios.some(track => track.trackId === trackId));
        current.editTracksInfo(new M.EditTracksInfoRequest([...others, wanted.trackId]), () => {}, err => console.warn('[cast] audio', err));
        return true;
      }

      /* Cambio de subtítulo en la TV (si es uno que la TV no tiene, se recarga el video con él) */
      function syncTracks() {
        const current = media();
        if (!active || loading || !current) return;
        const id = ids.get(state.activeTrack);
        if (state.activeTrack && !id) { load(remoteTime()); return; }
        const texts = textTrackIds(current);
        const keep = (current.activeTrackIds || []).filter(trackId => !texts.has(trackId));
        current.editTracksInfo(new chrome.cast.media.EditTracksInfoRequest(id ? [...keep, id] : keep), () => {}, err => console.warn('[cast] subtítulos', err));
      }

      function attach() {
        const F = cast.framework;
        context = F.CastContext.getInstance();
        if (!castConfigured) {
          context.setOptions({ receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID, autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED });
          castConfigured = true;
        }
        remote = new F.RemotePlayer();
        controller = new F.RemotePlayerController(remote);

        const showButton = castState => {
          castBtn.hidden = castState === F.CastState.NO_DEVICES_AVAILABLE;
          castBtn.classList.toggle('is-on', castState === F.CastState.CONNECTED && active);
          /* Una TV a la vista: se sugiere verla (offerCast decide si toca); sin TV o ya conectando, fuera */
          if (castState === F.CastState.NOT_CONNECTED) offerCast(); else hideCastOffer();
        };
        listen(context, F.CastContextEventType.CAST_STATE_CHANGED, e => showButton(e.castState));
        listen(context, F.CastContextEventType.SESSION_STATE_CHANGED, e => {
          if (e.sessionState === F.SessionState.SESSION_STARTED) load(video.currentTime);
          /* Sesión recuperada al recargar: si la TV ya reproduce este video se sigue
             controlando; si no, recibe este (antes de arrancar lo hace start()) */
          else if (e.sessionState === F.SessionState.SESSION_RESUMED) {
            if (state.sources[state.sourceIndex] && state.resumeApplied) takeOver(video.currentTime);
          } else if (e.sessionState === F.SessionState.SESSION_ENDED) end();
        });
        listen(controller, F.RemotePlayerEventType.CURRENT_TIME_CHANGED, () => {
          if (!active || !remote.isMediaLoaded || !isOurs()) return;
          lastTime = remote.currentTime;
          lastDuration = remote.duration || lastDuration;
          renderProgress(remote.currentTime, remote.duration);
          if (Date.now() - state.lastSaved > PROGRESS_SAVE_MS) saveProgress();
        });
        listen(controller, F.RemotePlayerEventType.DURATION_CHANGED, () => { if (active && isOurs()) $('#vpDuration').textContent = fmt.time(remote.duration); });
        listen(controller, F.RemotePlayerEventType.IS_PAUSED_CHANGED, () => {
          if (!active || !isOurs()) return;
          heartbeatSoon();
          keepAwake();
          playIcon(!remote.isPaused);
          if (remote.isPaused) saveProgress(true);
        });
        listen(controller, F.RemotePlayerEventType.VOLUME_LEVEL_CHANGED, () => { if (active) volumeIcon(remote.volumeLevel, remote.isMuted); });
        listen(controller, F.RemotePlayerEventType.IS_MUTED_CHANGED, () => { if (active) volumeIcon(remote.volumeLevel, remote.isMuted); });
        listen(controller, F.RemotePlayerEventType.PLAYER_STATE_CHANGED, () => {
          if (!active || loading) return;
          heartbeatSoon();
          keepAwake();
          const S = chrome.cast.media.PlayerState;
          playIcon(remote.playerState === S.PLAYING || remote.playerState === S.BUFFERING);
          /* La TV terminó el video: mismo flujo que en local (siguiente episodio) */
          if (!finished && remote.playerState === S.IDLE && lastDuration && lastDuration - lastTime < 10) {
            finished = true;
            onEnded();
          }
        });
        showButton(context.getCastState());
      }

      return {
        /* Solo Chrome/Edge traen Google Cast: en el resto el botón no aparece */
        setup() {
          if (!castBtn || !/Chrome|CriOS|Edg\//.test(navigator.userAgent)) return;
          if (window.cast?.framework) { attach(); return; }
          window.__onGCastApiAvailable = available => { if (available && !state.destroyed && !context) attach(); };
          loadScript(CAST_SDK).catch(() => { /* sin Google Cast */ });
        },
        detach() { listeners.splice(0).forEach(off => off()); active = false; keepAwake(); },
        get active() { return active; },
        /* Hay una TV con Google Cast en la red y no se le transmite nada desde aquí */
        available: () => !!context && context.getCastState() === window.cast?.framework?.CastState?.NOT_CONNECTED,
        /* Transmitiendo y con el video de esta página ya cargado en la TV */
        ready: () => active && isOurs(),
        playing: tvPlaying,
        keepAwake,
        /* Lo mismo para el latido: mientras la TV lo carga, cargando; sin el video de esta página
           a la vista (aún sin sincronizar), null */
        state: () => (loading ? 'buffering' : isOurs() ? castBeatState(remoteState()) : null),
        /* El estado de la TV al momento (al volver a la página: el que había puede ser de antes de dormirse) */
        refresh: () => (media() ? freshStatus(media()) : Promise.resolve()),
        key: mediaKey,
        connected: () => !!session(),
        load,
        takeOver,
        toggle() {
          if (!context) return;
          if (active) context.endCurrentSession(true);
          else if (session()) load(video.currentTime);
          else context.requestSession().catch(() => { /* diálogo cerrado */ });
        },
        time: () => remoteTime(),
        duration: () => remote?.duration || 0,
        paused: () => !!remote?.isPaused,
        volume: () => remote?.volumeLevel ?? 1,
        playOrPause: () => controller?.playOrPause(),
        /* Sin alternar: una sala dice en qué estado debe quedar */
        setPaused(paused) {
          const current = media();
          if (!current || !isOurs()) return;
          if (paused) current.pause(null, () => {}, err => console.warn('[cast] pausa', err));
          else current.play(null, () => {}, err => console.warn('[cast] reproducir', err));
        },
        setAudio,
        seekTo(position) {
          if (!remote || !isOurs()) return;
          remote.currentTime = clamp(position, 0, remote.duration || position);
          controller.seek();
          lastTime = remote.currentTime;
          renderProgress(remote.currentTime, remote.duration);
        },
        setVolume(v) {
          if (!remote) return;
          remote.volumeLevel = clamp(v, 0, 1);
          controller.setVolumeLevel();
        },
        toggleMute: () => controller?.muteOrUnmute(),
        syncTracks,
        syncStyle() {
          const current = media();
          if (!active || loading || !current) return;
          current.editTracksInfo(new chrome.cast.media.EditTracksInfoRequest(null, textStyle()), () => {}, err => console.warn('[cast] estilo', err));
        }
      };
    })();
    ctx.on(castBtn, 'click', e => { e.stopPropagation(); tv.toggle(); });

    /* ------------------------------------------------------------ Controles */
    /* Mientras se transmite, los mismos controles manejan la TV */
    const togglePlay = () => {
      if (videoAds?.takeClick() || party.denied('playback') || videoAds?.active()) return;
      const paused = !(tv.active ? tv.state() === 'paused' : video.paused);
      if (tv.active) tv.playOrPause();
      else if (video.paused) video.play();
      else video.pause();
      party.userAction({ paused });
    };
    /* Aquí o en la TV; en una sala, solo con permiso (false si no lo hay) */
    const seekTo = position => {
      if (party.denied('playback')) return false;
      if (tv.active) tv.seekTo(position);
      else video.currentTime = position;
      party.userAction({ position });
      return true;
    };
    /* Saltos seguidos (±10 s con los botones o las flechas) se suman: cada uno parte de adonde iba el
       anterior, aunque el video siga cargando o la TV aún no lo haya dicho, y el aviso da el total
       (+30 s). El primero se aplica en el acto; los demás cuando se deja de pulsar (SEEK_SETTLE_MS),
       para no pedir y cortar un fragmento por toque. La racha sigue mientras carga en el punto pedido */
    const SEEK_STREAK_MS = 1200;
    const SEEK_SETTLE_MS = 300;
    let seekStreak = null;     /* { origin, target, at, timer }: timer = el salto que falta aplicar */
    const seekBy = s => {
      if (party.denied('playback')) return;
      const position = tv.active ? tv.time() : video.currentTime;
      const loading = tv.active ? tv.state() === 'buffering' : video.seeking || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA;
      const last = seekStreak;
      const goesOn = !!last && (Date.now() - last.at < SEEK_STREAK_MS || (loading && Math.abs(position - last.target) < 2));
      if (last?.timer) cancel(last.timer);
      const streak = { origin: goesOn ? last.origin : position, target: clamp((goesOn ? last.target : position) + s, 0, currentDuration() || Infinity), at: Date.now(), timer: null };
      seekStreak = streak;
      if (goesOn) {
        streak.timer = later(() => { streak.timer = null; seekTo(streak.target); }, SEEK_SETTLE_MS);
        renderProgress(streak.target, currentDuration());
      } else if (!seekTo(streak.target)) return;
      const total = Math.round(streak.target - streak.origin);
      flash(`${total > 0 ? '+' : ''}${total} s`);
    };
    /* El volumen que eligió la persona. El del video baja mientras alguien habla en la voz de la party
       (duck): ese descenso nunca se guarda ni mueve la barra */
    let userVolume = 1;
    let duckLevel = 1;
    let duckOn = false;
    let duckTimer = 0;
    let duckRamp = 0;
    const DUCK_LEVEL = 0.35;
    const applyVolume = () => { video.volume = clamp(userVolume * duckLevel, 0, 1); };
    const rampDuck = (target, ms) => {
      clearInterval(duckRamp);
      const from = duckLevel;
      const started = performance.now();
      duckRamp = setInterval(() => {
        const k = Math.min(1, (performance.now() - started) / ms);
        duckLevel = from + (target - from) * k;
        applyVolume();
        if (k >= 1) clearInterval(duckRamp);
      }, 30);
    };
    /* Baja en 150 ms y vuelve en 600 ms tras 800 ms sin voces. Con la TV no: es su volumen, compartido y lento */
    const duck = on => {
      if (on === duckOn) return;
      duckOn = on;
      clearTimeout(duckTimer);
      if (on && !tv.active) rampDuck(DUCK_LEVEL, 150);
      else if (!on) duckTimer = setTimeout(() => rampDuck(1, 600), 800);
    };
    const resetDuck = () => {
      duckOn = false;
      clearTimeout(duckTimer);
      clearInterval(duckRamp);
      duckLevel = 1;
      applyVolume();
    };
    const toggleMute = () => { if (tv.active) return tv.toggleMute(); video.muted = !video.muted; };
    const nudgeVolume = delta => {
      if (tv.active) { const v = clamp(tv.volume() + delta, 0, 1); tv.setVolume(v); flash(t('Volumen de la TV :volume%', { volume: Math.round(v * 100) })); return; }
      userVolume = clamp(userVolume + delta, 0, 1);
      applyVolume();
      flash(t('Volumen :volume%', { volume: Math.round(userVolume * 100) }));
    };
    const currentDuration = () => (tv.active ? tv.duration() : video.duration) || 0;
    const playIcon = playing => {
      const icon = `<i class="ph-fill ${playing ? 'ph-pause' : 'ph-play'}"></i>`;
      $('#vpPlay').innerHTML = icon;
      $('#vpCenterPlay').innerHTML = icon;
      $('#vpCenterPlay').setAttribute('aria-label', playing ? t('Pausar') : t('Reproducir'));
    };
    const volumeIcon = (level, muted) => {
      const icon = muted || level === 0 ? 'ph-speaker-slash' : level < 0.5 ? 'ph-speaker-low' : 'ph-speaker-high';
      $('#vpMute').innerHTML = `<i class="ph-fill ${icon}"></i>`;
      $('#vpVolume').value = muted ? 0 : level;
    };
    const toggleFull = () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else (vp.requestFullscreen || vp.webkitRequestFullscreen)?.call(vp);
    };
    /* En pantalla completa el video gira con el teléfono (ver CF.pwa.allowRotation) */
    ctx.on(document, 'fullscreenchange', () => CF.pwa?.allowRotation?.());

    ctx.on($('#vpPlay'), 'click', togglePlay);
    /* También el clic que espera el pre-roll de una red que solo empieza así (Adwise): entonces suena él */
    ctx.on($('#vpBigPlay'), 'click', () => { $('#vpBigPlay').hidden = true; if (videoAds?.takeClick()) return; video.play(); party.catchUp(); });
    ctx.on($('#vpCenterPlay'), 'click', togglePlay);
    ctx.on($('#vpCenterBack'), 'click', () => seekBy(-10));
    ctx.on($('#vpCenterFwd'), 'click', () => seekBy(10));

    /* Escritorio: clic en el video = reproducir/pausar. Táctil: un toque muestra u
       oculta los controles (se reproduce con el botón central). El estado se lee en
       pointerdown, antes de que el touchstart los despierte. */
    /* Teléfonos y tablets: un toque en la imagen —fuera de botones, menús y barras—
       muestra u oculta los controles, también en pantalla completa y con el video en
       pausa. Se mira en el pointerup de #vp, no en el click del <video>: no depende de
       qué capa recibe el toque. Si estaban ocultos, el touchstart ya los mostró */
    let controlsWereHidden = false;
    let tap = null;
    ctx.on(vp, 'pointerdown', e => {
      controlsWereHidden = vp.classList.contains('is-idle');
      tap = e.pointerType === 'mouse' ? null : { x: e.clientX, y: e.clientY, at: Date.now() };
    }, { capture: true });
    ctx.on(vp, 'pointerup', e => {
      const start = tap;
      tap = null;
      if (!touchUi || !start || e.pointerType === 'mouse') return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 12 || Date.now() - start.at > 600) return;
      if (e.target.closest('button, a, input, .vp-menu, .vp-info, .vp-party, .vp-party-bubbles, .vp-voice-dock, .vp-guide, .vp-controls, .player__bar, .vp-next, .vp-offer, .vp-message, .vp-ad, .vp-vast')) return;
      if (infoOpen()) return toggleInfo(false);
      if (episodesOpen()) return toggleEpisodes(false);
      if (controlsWereHidden || !menu.hidden || tv.active || party.panelOpen()) return;
      cancel(idleTimer);
      root.classList.add('is-idle');
      vp.classList.add('is-idle');
    });
    ctx.on(video, 'click', () => {
      if (touchUi) return;
      if (infoOpen()) return toggleInfo(false);
      if (episodesOpen()) return toggleEpisodes(false);
      togglePlay();
    });
    /* Solo con el ratón: en el teléfono, dos toques rápidos de los que el segundo caía en la imagen (al
       saltar mientras cargaba) ponían la pantalla completa. Ahí tiene su botón */
    ctx.on(video, 'dblclick', () => { if (!touchUi) toggleFull(); });
    ctx.on($('#vpBack'), 'click', () => seekBy(-10));
    ctx.on($('#vpFwd'), 'click', () => seekBy(10));
    ctx.on($('#vpMute'), 'click', toggleMute);
    ctx.on($('#vpFull'), 'click', toggleFull);
    ctx.on($('#vpRetry'), 'click', () => {
      state.failedSources.clear();
      state.onDemand = 0;
      /* Si el servidor sigue sin estar, otra vez la espera entera */
      state.outageSince = 0;
      /* Con una descarga: probar otra vez el archivo, o recargar la página si no llegó a abrirse */
      if (local) return state.sources.length ? playSource(state.sourceIndex) : location.reload();
      if (state.sources.length) return playSource(state.sourceIndex, { height: preferredHeight() });
      /* Sin ninguna fuente (o sin respuesta): se vuelven a buscar desde el principio */
      state.stream?.close();
      Object.assign(state, { payload: null, stream: null, sourcesStarted: false, moreRequested: false, moreFirst: null, moreLoading: false, exhausted: false });
      loadPayload();
    });
    ctx.on($('#vpPip'), 'click', async () => {
      try {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();
        else await video.requestPictureInPicture();
      } catch (err) { flash(t('Imagen en imagen no disponible')); }
    });
    if (!document.pictureInPictureEnabled) $('#vpPip').hidden = true;

    const volume = $('#vpVolume');
    userVolume = clamp(Number(prefs.volume ?? 1), 0, 1);
    volume.value = userVolume;
    applyVolume();
    ctx.on(volume, 'input', () => {
      if (tv.active) { tv.setVolume(Number(volume.value)); return; }
      userVolume = Number(volume.value); video.muted = userVolume === 0; applyVolume(); prefs.volume = userVolume; savePrefs();
    });
    ctx.on(video, 'volumechange', () => { if (!tv.active) volumeIcon(userVolume, video.muted); });

    ctx.on(video, 'play', () => { playIcon(true); $('#vpBigPlay').hidden = true; wake(); });
    ctx.on(video, 'pause', () => { if (!tv.active) playIcon(false); wake(); saveProgress(true); });
    ctx.on(video, 'waiting', () => loader(state.outageSince ? t('Reconectando con el servidor…') : t('Cargando…'), { buffering: true }));
    ctx.on(video, 'playing', () => loader(false));

    /* Barra de progreso */
    const seek = $('#vpSeek');
    const tip = $('#vpTip');
    let scrubbing = false;
    ctx.on(seek, 'input', () => {
      /* Sin permiso en una sala, la barra vuelve a donde va el video */
      if (party.denied('playback')) {
        scrubbing = false;
        const p = playback();
        if (p) renderProgress(p.time, p.duration);
        return;
      }
      scrubbing = true;
      const position = (Number(seek.value) / 1000) * currentDuration();
      $('#vpFill').style.width = `${seek.value / 10}%`;
      $('#vpCurrent').textContent = fmt.time(position);
    });
    ctx.on(seek, 'change', () => {
      if (!scrubbing) return;
      const target = (Number(seek.value) / 1000) * currentDuration();
      if (tv.active) tv.seekTo(target);
      else video.currentTime = target;
      scrubbing = false;
      party.userAction({ position: target });
    });
    ctx.on($('#vpProgress'), 'mousemove', e => {
      if (!currentDuration()) return;
      const r = e.currentTarget.getBoundingClientRect();
      const x = clamp(e.clientX - r.left, 0, r.width);
      tip.hidden = false;
      tip.style.left = `${x}px`;
      tip.textContent = fmt.time((x / r.width) * currentDuration());
    });
    ctx.on($('#vpProgress'), 'mouseleave', () => { tip.hidden = true; });

    /* Barra y tiempo: del video local o, mientras se transmite, de la TV */
    function renderProgress(current, duration) {
      if (scrubbing || !duration) return;
      const pct = (current / duration) * 100;
      $('#vpFill').style.width = `${pct}%`;
      seek.value = pct * 10;
      $('#vpCurrent').textContent = fmt.time(current);
      $('#vpDuration').textContent = fmt.time(duration);
      checkSkips(current, duration);
    }

    ctx.on(video, 'loadedmetadata', () => { $('#vpDuration').textContent = fmt.time(video.duration); });
    ctx.on(video, 'timeupdate', () => {
      if (tv.active) return;
      /* Con un salto por aplicar, la barra ya está donde va (seekBy) */
      if (!seekStreak?.timer) renderProgress(video.currentTime, video.duration);
      if (video.buffered.length && video.duration) {
        $('#vpBuffer').style.width = `${(video.buffered.end(video.buffered.length - 1) / video.duration) * 100}%`;
      }
      if (Date.now() - state.lastSaved > PROGRESS_SAVE_MS) saveProgress();
    });

    /* Bucle de subtítulos (más preciso que timeupdate) */
    const loop = () => { renderCues(); state.raf = requestAnimationFrame(loop); };
    state.raf = requestAnimationFrame(loop);

    /* Teclado (los controles del menú conservan sus teclas) */
    ctx.on(document, 'keydown', e => {
      /* Con un modal abierto (Reporte y feedback, la calidad de las cuentas), las teclas son suyas */
      if (document.querySelector('.sheet.is-open')) return;
      /* Con el panel de episodios abierto, ninguna (Escape lo cierra): las flechas mueven su lista, no el video */
      if (episodesOpen()) { if (e.key === 'Escape') toggleEpisodes(false); return; }
      if (e.target.closest?.('#vpMenu')) { if (e.key === 'Escape') { closeMenu(); vp.focus({ preventScroll: true }); } return; }
      if (e.target.closest?.('#vpInfo')) { if (e.key === 'Escape') toggleInfo(false); return; }
      if (e.target.closest?.('#vpParty')) { if (e.key === 'Escape') party.closePanel(); return; }
      if (/input|select|textarea/i.test(e.target.tagName) && e.target.type !== 'range') return;
      const k = e.key.toLowerCase();
      /* Con un anuncio de video, solo la pantalla completa (sus botones van con Tab y Enter) */
      if (videoAds?.active()) { if (k === 'f') toggleFull(); return; }
      if (k === ' ' || k === 'k') { e.preventDefault(); togglePlay(); }
      else if (k === 'f') toggleFull();
      else if (k === 'm') toggleMute();
      else if (k === 'i') toggleInfo(!infoOpen());
      else if (k === 'c') {
        if (state.activeTrack) { selectTrack(null); return; }
        const preferred = prefs.subtitles && prefs.subtitles !== 'off' ? prefs.subtitles : state.payload?.preferred_language;
        const next = sourceTrack(state.sourceIndex, preferred || 'es') || osTrack(preferred || 'es') || currentSourceTracks()[0] || state.tracks.find(track => track.origin === 'os');
        if (next) selectTrack(next.id);
      }
      else if (k === 'arrowleft') { e.preventDefault(); seekBy(-10); }
      else if (k === 'arrowright') { e.preventDefault(); seekBy(10); }
      else if (k === 'arrowup') { e.preventDefault(); nudgeVolume(0.1); }
      else if (k === 'arrowdown') { e.preventDefault(); nudgeVolume(-0.1); }
      else if (k === 'escape' && !document.fullscreenElement) {
        if (infoOpen()) toggleInfo(false);
        else if (party.panelOpen()) party.closePanel();
        else if (!menu.hidden) closeMenu();
        else if (!embed) CF.navigate(data.backUrl);
      }
    });

    /* -------------------------------------------------------------- Progreso */
    /* Posición actual: la del video local o, mientras se transmite, la de la TV (null
       mientras la TV aún carga este video y sigue con el anterior) */
    const playback = () => {
      if (!tv.active) return { time: video.currentTime, duration: video.duration, paused: video.paused };
      return tv.ready() ? { time: tv.time(), duration: tv.duration(), paused: tv.paused() } : null;
    };

    /* En los créditos finales ya se vio entero: cuenta como terminado (sale de «Continuar viendo») */
    function progressBody() {
      const p = playback();
      return {
        media_type: data.mediaType,
        tmdb_id: Number(data.tmdbId),
        season: Number(data.season) || null,
        episode: Number(data.episode) || null,
        position: Math.floor((inFinalCredits(p.time, p.duration) ? p.duration : p.time) || 0),
        duration: Math.floor(p.duration || 0)
      };
    }

    function saveProgress(force = false) {
      const p = playback();
      if (!p || !state.payload?.can_save_progress || state.markedWatched || !p.duration || !isFinite(p.duration)) return;
      if (!force && (p.paused || p.time < 5)) return;
      state.lastSaved = Date.now();
      /* Con una descarga se guarda en el navegador, que lo envía con su fecha en cuanto puede */
      if (local) {
        const { position, duration } = progressBody();
        CF.downloads?.saveProgress(localRecord.id, { position, duration });
        return;
      }
      CF.http.request('POST', window.CF_ROUTES.progress, progressBody()).catch(() => { /* se reintenta en el siguiente ciclo */ });
    }

    /* Al salir se usa sendBeacon (con el token CSRF en el cuerpo). Con una descarga, además, en el
       navegador (sin red se envía al volver) y con la hora, para no pisar uno más reciente */
    function beaconProgress() {
      const p = playback();
      if (!p || !state.payload?.can_save_progress || state.markedWatched || !p.duration || !isFinite(p.duration) || p.time < 5) return;
      const progress = progressBody();
      if (local) {
        CF.downloads?.saveProgress(localRecord.id, { position: progress.position, duration: progress.duration });
        if (!navigator.onLine || document.body.dataset.offlineShell !== undefined) return;
        progress.watched_at = new Date().toISOString();
      }
      const body = new FormData();
      body.append('_token', CF.http.token());
      Object.entries(progress).forEach(([k, v]) => { if (v !== null) body.append(k, v); });
      navigator.sendBeacon(window.CF_ROUTES.progress, body);
    }
    ctx.on(window, 'pagehide', beaconProgress);

    /* -------------------------------------------------------------- Presencia */
    /* Cuenta a esta persona en Sistema → «Personas en el reproductor»: un latido cada 30 s
       mientras la página está abierta (y al empezar o parar el video, aquí o en la TV) y un
       aviso al salir. Si al salir la TV sigue con el video, el latido sigue fuera del
       reproductor (keepCastPresence). Cada pestaña lleva su id; el servidor junta las de
       una misma sesión. Transmitiendo, la TV pide el video con ese id: si el teléfono se
       duerme y deja de latir, el scraper sabe si la TV sigue reproduciendo */
    let tabId = window.crypto?.randomUUID?.() || `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    let heartbeatTimer;
    function heartbeat() {
      cancel(heartbeatTimer);
      if (state.destroyed || local) return;
      /* Transmitiendo, lo que hace la TV (también mientras carga el video); si no, este video */
      sendBeat(tabId, tv.active ? tv.playing() : !video.paused, { ...presence(), cast: tv.active, direct: !tv.active && state.directNow, party: party.role(), voice: !!CF.partyVoice?.active() });
      heartbeatTimer = later(heartbeat, 30000);
    }
    const heartbeatSoon = () => { cancel(heartbeatTimer); heartbeatTimer = later(heartbeat, 1000); };
    ctx.on(video, 'playing', heartbeatSoon);
    ctx.on(video, 'pause', heartbeatSoon);
    ctx.on(video, 'waiting', heartbeatSoon);

    /* Con la página oculta (pantalla apagada, otra app) el navegador frena sus temporizadores o la
       congela: se manda el latido al ocultarse y, al volver, otro con el estado al día (transmitiendo,
       el que la TV da en ese momento) */
    ctx.on(document, 'visibilitychange', () => {
      if (document.hidden || !tv.active) heartbeat();
      else tv.refresh().then(() => { tv.keepAwake(); heartbeat(); });
    });

    /* Al retomar una TV que ya reproduce este título (tras recargar la página), la pestaña pasa a
       usar el id con el que la TV pide el video */
    function adoptTab(id) {
      if (typeof id !== 'string' || id === tabId || !/^[\w-]{1,40}$/.test(id)) return;
      sendLeaving(tabId);
      tabId = id;
      heartbeatSoon();
    }

    /* Qué hace el reproductor (transmitiendo, lo que hace la TV) y el número del servidor que suena o se prueba.
       Con un error a la vista, nada. Esperando un desafío de Turnstile que no fue inmediato, «turnstile». Con un servidor elegido ya no se busca: se conecta con él (en una página abierta
       en segundo plano, hasta que alguien la mire: el navegador no carga antes su video). Parado no siempre es en
       pausa: puede haber terminado o no haber arrancado nunca, si el navegador no lo dejó empezar solo (#vpBigPlay).
       Con el pre-roll o el mid-roll sonando, «ad» (la película espera en pausa) */
    function presence() {
      const server = state.sourcesStarted && !state.exhausted && state.sources[state.sourceIndex] ? serverKey(state.sourceIndex) : null;
      if (tv.active) return { state: tv.state(), server };
      if (videoAds?.active()) return { state: 'ad', server };
      if (!$('#vpMessage').hidden) return { state: null, server: null };
      if (state.challenge) return { state: 'turnstile', server: null };
      if (!state.sourcesStarted || state.exhausted) return { state: 'searching', server };
      if (state.connecting) return { state: 'connecting', server };
      if (video.ended) return { state: 'ended', server };
      if (video.paused) return { state: $('#vpBigPlay').hidden ? 'paused' : 'not_started', server };
      return { state: video.seeking || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA ? 'buffering' : 'playing', server };
    }

    const beaconLeaving = () => { if (!local) sendLeaving(tabId); };
    ctx.on(window, 'pagehide', beaconLeaving);

    /* ------------------------------------------------------ Siguiente episodio */
    let nextTimer;
    function onEnded() {
      saveProgress(true);
      offerNext();
    }

    /* Reproducción automática (Ajustes): con cuenta manda su perfil (autoplay_next, el mismo de
       /perfiles); un invitado o una descarga, lo elegido en este navegador. Lo que se elige aquí vale
       ya, sin esperar a que se guarde */
    const episodic = () => data.mediaType === 'tv' || !!state.payload?.next || !!state.payload?.previous;
    const account = () => !local && !!window.CF_STATE?.authenticated;
    let autoplayChoice = typeof embedOptions.autonext === 'boolean' ? embedOptions.autonext : null;
    const autoplayNext = () => autoplayChoice ?? (account() ? state.payload?.autoplay_next !== false : prefs.autoplayNext ?? state.payload?.autoplay_next !== false);
    function setAutoplay(on) {
      autoplayChoice = on;
      /* También en el navegador: las descargas lo siguen sin conexión */
      prefs.autoplayNext = on;
      savePrefs();
      if (account() && window.CF_ROUTES?.autoplay) CF.http.request('PUT', window.CF_ROUTES.autoplay, { autoplay_next: on }).catch(() => { /* vale en este navegador */ });
      /* Con la tarjeta del siguiente a la vista, su cuenta atrás se para o empieza */
      if (!$('#vpNext').hidden) countdown();
      flash(on ? t('Reproducción automática activada') : t('Reproducción automática desactivada'));
    }

    /* La cuenta atrás de la tarjeta del siguiente: al llegar a 0, a él. Sin reproducción automática,
       o en una sala sin ser el anfitrión (pasa él), la tarjeta se queda sin cuenta */
    function countdown() {
      const next = state.payload?.next;
      cancel(nextTimer);
      if (!next || !autoplayNext() || (party.active() && !party.isHost())) { $('#vpNextCount').textContent = ''; return; }
      let left = 8;
      const tick = () => {
        $('#vpNextCount').textContent = t('en :seconds', { seconds: left });
        if (left-- <= 0) { CF.navigate(next.url); return; }
        nextTimer = later(tick, 1000);
      };
      tick();
    }

    /* Al terminar el video o al llegar a sus créditos finales */
    function offerNext() {
      const next = state.payload?.next;
      if (!next) return false;
      /* En una sala, el episodio siguiente lo elige quien puede: solo el anfitrión pasa solo */
      if (party.active() && !party.can('title')) return false;
      cancel(nextTimer);
      const box = $('#vpNext');
      $('#vpNextLabel').textContent = next.label;
      $('#vpNextGo').href = next.url;
      box.hidden = false;
      countdown();
      return true;
    }
    const closeNext = () => { cancel(nextTimer); $('#vpNext').hidden = true; };
    ctx.on(video, 'ended', onEnded);
    ctx.on($('#vpNextCancel'), 'click', closeNext);

    /* ------------------------------------------- Saltar el recap, la intro y los créditos */
    /* Los tramos de TheIntroDB: en el payload si ya estaban en caché o, si no, en su URL, que se pide
       mientras se buscan las fuentes (sin ellos no hay botones). Mientras suena el recap o la intro
       sale «Saltar…»; en unos créditos con una escena después, «Saltar créditos». Al llegar a los
       créditos finales sale el episodio siguiente, como al terminar el video, o que ya terminó */
    const SKIP_LABELS = { recap: t('Saltar recap'), intro: t('Saltar intro'), credits: t('Saltar créditos') };
    /* Los tiempos son de una versión del video («duration»): con una más de 2 minutos más larga o más
       corta, los créditos caerían en otro sitio y no se ofrecen (el recap y la intro, al principio, sí) */
    const SKIP_CUT_TOLERANCE = 120;
    const skipButton = $('#vpSkip');
    let skipping = null;      /* el tramo cuyo botón está a la vista */
    let creditsCard = false;  /* la tarjeta del siguiente episodio o del final salió por los créditos */
    /* El embed con ?autoskip=1 salta solo el recap y la intro, una vez cada uno (si se vuelve atrás, sale el botón) */
    const autoSkip = !!embedOptions.autoskip;
    const autoSkipped = new Set();

    async function loadSkips(p) {
      skipping = null;
      creditsCard = false;
      autoSkipped.clear();
      skipButton.hidden = true;
      state.skips = p.skip_segments || null;
      if (state.skips || !p.skip_segments_url) return;
      try {
        const res = await fetch(p.skip_segments_url, { credentials: 'same-origin', headers: { Accept: 'application/json', ...CF.embedHeaders?.() }, signal: ctx.signal });
        if (res.ok && !state.destroyed && state.payload === p) state.skips = await res.json();
      } catch (err) { /* sin tramos: no hay botones */ }
    }

    function skipSegments(duration) {
      const segments = state.skips?.segments;
      if (!segments?.length || !duration || !isFinite(duration)) return [];
      const sameCut = !state.skips.duration || Math.abs(state.skips.duration - duration) <= SKIP_CUT_TOLERANCE;
      return segments.filter(s => s.start < duration && (s.type !== 'credits' || sameCut));
    }

    /* Los créditos que llegan hasta el final (después no queda ninguna escena) */
    const isFinalCredits = (segment, duration) => segment.type === 'credits' && (segment.end === null || segment.end >= duration - 2);
    const finalCreditsAt = duration => skipSegments(duration).find(s => isFinalCredits(s, duration))?.start ?? null;
    function inFinalCredits(time, duration) {
      const start = finalCreditsAt(duration);
      return start !== null && time >= start;
    }

    function checkSkips(current, duration) {
      const segment = skipSegments(duration).find(s => current >= s.start && current < (s.end ?? duration) - 1) || null;
      const credits = !!segment && isFinalCredits(segment, duration);
      if (credits && !creditsCard) reachCredits();
      /* Volvió atrás desde los créditos: fuera la tarjeta (al volver a llegar sale otra vez) */
      if (!credits && creditsCard && current < (finalCreditsAt(duration) ?? 0)) leaveCredits();

      const shown = credits ? null : segment;
      if (shown === skipping) return;
      skipping = shown;
      if (shown && autoSkip && shown.type !== 'credits' && !autoSkipped.has(shown)) {
        autoSkipped.add(shown);
        if (seekTo(Math.min(shown.end ?? currentDuration(), currentDuration() || Infinity))) { skipButton.hidden = true; skipping = null; return; }
      }
      /* En una sala, sin permiso para mover el video no hay botón */
      skipButton.hidden = !shown || (party.active() && !party.can('playback'));
      if (shown) {
        $('#vpSkipLabel').textContent = SKIP_LABELS[shown.type];
        skipButton.setAttribute('aria-label', SKIP_LABELS[shown.type]);
      }
    }

    function reachCredits() {
      creditsCard = true;
      saveProgress(true);
      if (offerNext() || state.payload?.next) return;
      /* Una película o el último episodio que hay: que terminó, y volver a la ficha */
      $('#vpEndKicker').textContent = data.mediaType === 'movie' ? t('Fin de la película') : t('Último episodio disponible');
      $('#vpEndLabel').textContent = data.mediaType === 'movie' ? state.payload?.title || '' : state.payload?.subtitle || '';
      $('#vpEnd').hidden = false;
    }

    function leaveCredits() {
      creditsCard = false;
      closeNext();
      $('#vpEnd').hidden = true;
    }

    ctx.on(skipButton, 'click', e => {
      e.stopPropagation();
      if (!skipping) return;
      const target = Math.min(skipping.end ?? currentDuration(), currentDuration() || Infinity);
      if (seekTo(target)) { skipButton.hidden = true; skipping = null; }
    });
    ctx.on($('#vpEndClose'), 'click', () => { $('#vpEnd').hidden = true; });

    /* ------------------------------------------------- Anuncio sobre el video */
    /* Sistema → Anuncios, «Reproductor · sobre el video» (#vpOverlayAd): un banner centrado encima de los
       controles, como los de YouTube. El primero sale a los data-ad-first segundos de empezar el video y se
       queda hasta que se cierra con su X (o hasta que el reproductor lo quita: Party, la TV, otro anuncio, el
       final o un reproductor en el que ya no cabe). El siguiente llega data-ad-every segundos después con la
       pestaña a la vista, también si el video está en pausa (y entonces sale en la pausa). Los dos tiempos se
       eligen en el panel, y cada vez que se abre o se recarga el reproductor la cuenta empieza de cero. Cada
       uno es un anuncio nuevo: nunca se refresca el que está a la vista */
    const overlayAd = local ? null : $('#vpOverlayAd');
    if (overlayAd) {
      const FIRST_AFTER_S = Number(overlayAd.dataset.adFirst) || 60;
      const AGAIN_AFTER_S = Number(overlayAd.dataset.adEvery) || 15 * 60;
      /* Sin el alto suficiente no lleva anuncio; por debajo de TALL_PX (un teléfono en horizontal), el 320×50 */
      const MIN_HEIGHT_PX = 300;
      const TALL_PX = 500;
      /* Segundos con la pestaña a la vista que faltan para el siguiente; no corre mientras hay uno a la vista
         ni antes de que el video empiece (mientras se buscan las fuentes) */
      let wait = FIRST_AFTER_S;
      let showing = false;
      let started = false;
      let lastTick = Date.now();

      const room = () => {
        const width = vp.clientWidth - 32;
        return vp.clientHeight >= TALL_PX ? width : Math.min(width, 727);
      };
      const fits = () => vp.clientHeight >= MIN_HEIGHT_PX && room() >= 320
        && (!overlayAd.classList.contains('is-filled') || overlayAd.offsetWidth <= vp.clientWidth - 8);
      /* Lo que lo quita (no el «Cargando…» de un corte breve) */
      const mustGo = () => party.active() || !!window.CF_STATE?.party || tv.active || (searchAd && !searchAd.hidden) || !!videoAds?.active()
        || !$('#vpMessage').hidden || !$('#vpNext').hidden || !$('#vpEnd').hidden;
      const canShow = () => !mustGo() && $('#vpLoader').hidden && fits();

      const putAway = () => {
        showing = false;
        overlayAd.hidden = true;
        vp.classList.remove('has-ad');
        vp.style.removeProperty('--ad-h');
        wait = AGAIN_AFTER_S;
      };
      const dismiss = ({ closed = false } = {}) => {
        if (!showing) return;
        CF.ads?.hide(overlayAd, { closed });
        putAway();
      };
      const show = () => {
        if (!CF.ads) return putAway();
        showing = true;
        overlayAd.hidden = false;
        CF.ads.show(overlayAd, room());
      };

      /* Con anuncio, los subtítulos y los avisos de la derecha suben su alto; sin anuncio, se prueba en el siguiente turno */
      ctx.on(overlayAd, 'cf:ad', e => {
        if (!showing) return;
        if (e.detail?.state !== 'filled') return putAway();
        vp.style.setProperty('--ad-h', `${overlayAd.offsetHeight}px`);
        vp.classList.add('has-ad');
        if (!fits()) dismiss();
      });
      ctx.on($('#vpOverlayAdClose'), 'click', e => { e.stopPropagation(); dismiss({ closed: true }); });

      /* La cuenta, cada segundo: en marcha o en pausa, con la pestaña a la vista. Con otra pestaña delante
         se detiene donde iba y sigue al volver (el tiempo oculto no cuenta; como mucho 2 s por vuelta) */
      const tick = () => {
        const now = Date.now();
        const step = Math.min(now - lastTick, 2000) / 1000;
        lastTick = now;
        if (showing) {
          if (mustGo() || !fits()) dismiss();
        } else if (started && document.visibilityState === 'visible') {
          wait -= step;
          if (wait <= 0 && canShow()) show();
        }
        later(tick, 1000);
      };
      later(tick, 1000);
      ctx.on(document, 'visibilitychange', () => { lastTick = Date.now(); });
      ctx.on(video, 'playing', () => { started = true; });
      ctx.on(video, 'ended', () => dismiss());
      ctx.on(window, 'resize', () => { if (showing && !fits()) dismiss(); });
    }

    /* --------------------------------------------- Anuncio de video (VAST) */
    /* Sistema → Anuncios, «Reproductor · pre-roll» y «· mid-roll» (#vpVast, core/vast.js). Cada tanda tiene sus
       redes en orden (data-preroll y data-midroll, AdSlots::videoAd()): Adwise y Zaid. De una red sale un anuncio:
       el de su primera etiqueta que trae uno y arranca (el pre-roll n.º 2 de Adwise es el respaldo del n.º 1, y
       solo se pide si este no trae anuncio; el mid-roll es otra etiqueta). La primera red que pone su anuncio
       llena la tanda y las siguientes ya no se piden; con data-both="1" («Las dos redes seguidas») salen
       todas, una detrás de otra, y sus etiquetas se piden al empezar la tanda. El pre-roll sale en cuanto el
       reproductor empieza a buscar servidores (loadPayload: al abrirlo, o en el embed tras su clic), que siguen
       buscándose detrás; mientras suena o se espera su etiqueta (PREROLL_WAIT_MS como mucho), la película no
       arranca: si su fuente llega antes, queda pedida y empieza al terminar la tanda. Sin anuncio, la película
       empieza sin él. Una red con click (el pre-roll de Adwise) solo empieza con un clic: sin uno fresco, sale el
       botón grande (sin la búsqueda detrás, is-vast-click) y la tanda espera a que lo toquen. Una con sound (Adwise) suena siempre: con el reproductor en
       silencio se la salta, y si el navegador no la deja sonar, pasa a la siguiente. El mid-roll llega cada
       data-midroll-every segundos de video sonando con la pestaña a la vista (la pausa, otra pestaña y los
       anuncios no cuentan): pausa la película y la sigue al terminar; nunca en los últimos MIDROLL_TAIL_S ni
       con un aviso, el cargador o el siguiente episodio a la vista. Mientras suena, los controles se esconden
       y la película no arranca. Nunca en Party, con la TV ni con una descarga (sin #vpVast); tras uno, el
       pre-roll de otro video espera data-preroll-gap segundos (cf.videoAdAt, en este navegador; 0: nunca). «Saltar anuncio» sale a
       data-skip-after segundos como mucho (0: cuando diga cada anuncio). La red fallback (el relleno de Cineflix Ads)
       va la última y solo sale si nada salió antes, también con data-both */
    const vastLayer = local ? null : $('#vpVast');
    if (vastLayer && CF.vast) {
      const networksOf = name => {
        try {
          const list = JSON.parse(vastLayer.dataset[name] || '[]');
          return Array.isArray(list) ? list.filter(network => Array.isArray(network?.tags) && network.tags.length) : [];
        } catch (e) {
          return [];
        }
      };
      const PREROLL = networksOf('preroll');
      const MIDROLL = networksOf('midroll');
      const MIDROLL_S = MIDROLL.length ? Number(vastLayer.dataset.midrollEvery) || 0 : 0;
      const SKIP_AFTER_S = Number(vastLayer.dataset.skipAfter) || 0;
      const BOTH = vastLayer.dataset.both === '1';
      const PREROLL_GAP_MS = Math.max(0, Number(vastLayer.dataset.prerollGap ?? 300) || 0) * 1000;
      const PREROLL_WAIT_MS = 4000;
      const MIDROLL_WAIT_MS = 3000;
      /* La etiqueta del mid-roll se pide este tiempo antes, para que su video llegue cargado */
      const MIDROLL_PREFETCH_S = 30;
      const MIDROLL_TAIL_S = 180;
      const excluded = () => party.active() || !!window.CF_STATE?.party || tv.active || tv.connected();
      const recent = () => Date.now() - (Number(stored('cf.videoAdAt', 0)) || 0) < PREROLL_GAP_MS;
      const silent = () => video.muted || video.volume === 0;
      /* La red puede salir ahora: la que solo suena con sonido, no con el reproductor en silencio */
      const fits = network => !(network.sound && silent());
      /* El clic aún fresco (navigator.userActivation): lo que empieza ahora cuenta como empezado con un clic */
      const clickedNow = () => navigator.userActivation?.isActive === true;
      /* Las etiquetas de una red, pedidas antes de tiempo: get(i) da la promesa de anuncios de la etiqueta i (null si
         no hay más), pidiéndola la primera vez. La de respaldo (i + 1) solo se pide si la anterior no trajo anuncio
         (o, al llegar a ella, si su anuncio no arrancó). El video del primer anuncio que llega se queda cargando */
      const ask = (network, slot) => {
        const requests = [];
        const get = index => {
          if (index >= network.tags.length) return null;
          if (!requests[index]) {
            requests[index] = CF.vast.request(network.tags[index], { stats: { slot, network: network.network } });
            requests[index].then(ads => {
              if (!ads.length) { get(index + 1); return; }
              if (!state.destroyed && !session) CF.vast.preload(vastLayer, ads, vp.clientWidth);
            });
          }
          return requests[index];
        };
        get(0);
        return { network, get };
      };
      /* La primera red de la tanda que puede salir, pedida ya */
      const prefetch = (networks, slot) => {
        const first = networks.find(fits);
        return first ? ask(first, slot) : null;
      };
      /* Sus anuncios si llegan antes de ms; si no, ninguno */
      const within = (asked, ms) => Promise.race([asked || Promise.resolve([]), new Promise(resolve => later(() => resolve([]), ms))]);
      /* «Cargando…» si la espera pasa de 200 ms; devuelve con qué quitarlo */
      const spin = () => {
        const spinner = later(() => loader(t('Cargando…')), 200);
        return () => { cancel(spinner); loader(false); };
      };

      let prerollPending = PREROLL.length > 0 && !recent();
      let prerollFirst = prerollPending ? prefetch(PREROLL, 'player-preroll') : null;
      let midrollFirst = null;
      let session = null;
      let inBreak = false;
      let breakId = 0;
      /* La tanda que puso la capa a la vista: solo ella la quita, aunque la hayan cortado */
      let layerOwner = 0;
      let clickWaiter = null;
      /* El pre-roll en marcha (esperando su etiqueta, su clic o sonando) y la película pedida mientras tanto */
      let prerollRunning = false;
      let playQueued = false;
      let starting = false;
      let watched = 0;
      let lastTick = Date.now();

      const showLayer = id => {
        layerOwner = id;
        if (inBreak) return;
        inBreak = true;
        if (!menu.hidden) closeMenu();
        vastLayer.hidden = false;
        vp.classList.add('is-vast');
        /* En Sistema, el estado «Anuncio» mientras suena */
        heartbeatSoon();
      };
      /* Al terminar la tanda, la película vuelve a la vista (la arranca quien la pidió) */
      const hideLayer = () => {
        if (!inBreak) return;
        inBreak = false;
        vastLayer.hidden = true;
        vp.classList.remove('is-vast');
        watched = 0;
        wake();
        heartbeatSoon();
      };
      /* Uno de ads en la capa: el primero que arranca (core/vast.js) */
      const run = (ads, slot, network) => {
        session = CF.vast.play(vastLayer, ads, {
          slot,
          network: network.network,
          contentAt: video.currentTime,
          muted: network.sound ? false : video.muted,
          volume: video.volume,
          width: vp.clientWidth,
          skipAfter: SKIP_AFTER_S,
          soundRequired: !!network.sound,
        });
        return session.done.finally(() => { session = null; });
      };

      /* El botón grande hasta que lo tocan: true. null si la película arrancó por otro lado o se cortó la tanda */
      const waitClick = () => new Promise(resolve => {
        clickWaiter = resolve;
        vp.classList.add('is-vast-click');
        $('#vpBigPlay').hidden = false;
        heartbeatSoon();
      });
      const releaseClick = value => {
        const resolve = clickWaiter;
        clickWaiter = null;
        vp.classList.remove('is-vast-click');
        resolve?.(value);
      };

      /* Una tanda: sus redes en orden, y de cada una el anuncio de su primera etiqueta que arranca. gate(network,
         get) antes de cada red (false: se la salta; null: se corta la tanda), prepare() antes del primer anuncio
         (false: no cabe, nada) y onWait() mientras se esperan sus anuncios (devuelve con qué terminar). Resuelve
         'played' si salió alguno, 'stopped' si se cortó y 'none' si ninguno */
      const runBreak = async (networks, { slot, first, wait, gate, prepare, onWait }) => {
        const id = ++breakId;
        const cut = () => id !== breakId || state.destroyed || excluded();
        let played = false;
        let prepared = false;
        const asks = new Map(first ? [[first.network, first]] : []);
        const askOnce = network => {
          if (!asks.has(network)) asks.set(network, ask(network, slot));
          return asks.get(network);
        };
        /* Todas seguidas: las etiquetas de las demás se piden ya, para que lleguen mientras suena la primera */
        if (BOTH) networks.filter(network => fits(network) && !network.fallback).forEach(askOnce);
        try {
          for (const network of networks) {
            if (cut()) return 'stopped';
            if (!fits(network) || (network.fallback && played)) continue;
            const { get } = askOnce(network);
            if (gate) {
              const go = await gate(network, get);
              if (go === null || cut()) return 'stopped';
              if (!go) continue;
            }
            let shown = false;
            for (let index = 0; !shown && get(index); index++) {
              const done = onWait?.();
              const ads = await within(get(index), wait);
              done?.();
              if (cut()) return 'stopped';
              if (!ads.length) continue;
              if (!prepared) {
                if (!prepare()) return 'none';
                prepared = true;
              }
              showLayer(id);
              const result = await run(ads, slot, network);
              if (result === 'stopped') return 'stopped';
              /* Salió: la etiqueta de respaldo ya no hace falta */
              if (result === 'completed' || result === 'skipped') {
                played = true;
                shown = true;
                remember('cf.videoAdAt', Date.now());
              }
            }
            if (played && !BOTH) return 'played';
          }
          return played ? 'played' : 'none';
        } finally {
          if (layerOwner === id) {
            layerOwner = 0;
            hideLayer();
          }
        }
      };
      const stopBreak = () => {
        breakId += 1;
        releaseClick(null);
        session?.stop();
      };

      const midrollFits = () => !video.paused && $('#vpLoader').hidden && $('#vpMessage').hidden && $('#vpNext').hidden && $('#vpEnd').hidden
        && (!Number.isFinite(video.duration) || video.duration - video.currentTime > MIDROLL_TAIL_S);

      const midroll = async () => {
        const first = midrollFirst || prefetch(MIDROLL, 'player-midroll');
        midrollFirst = null;
        watched = 0;
        let paused = false;
        const result = await runBreak(MIDROLL, {
          slot: 'player-midroll',
          first,
          wait: MIDROLL_WAIT_MS,
          /* La película sigue hasta que llega un anuncio; entonces se pausa, si todavía cabe */
          prepare: () => {
            if (!midrollFits()) return false;
            video.pause();
            paused = true;
            return true;
          },
        });
        playQueued = false;
        if (paused && result !== 'stopped' && !state.destroyed && !excluded()) playVideo();
      };

      videoAds = {
        active: () => !!session || inBreak,
        /* Con un anuncio sonando, esperando el clic de su pre-roll o el pre-roll en marcha: la película no arranca sola */
        holds: () => !!session || inBreak || !!clickWaiter || prerollRunning,
        /* La película quiso empezar durante el pre-roll: empieza al terminar */
        queuePlay: () => { if (prerollRunning) playQueued = true; },
        stop: stopBreak,
        prerollDue: () => prerollPending && !excluded(),
        /* El clic (botón grande, barra espaciadora…) que esperaba el pre-roll: true si era para él */
        takeClick() {
          if (!clickWaiter) return false;
          $('#vpBigPlay').hidden = true;
          releaseClick(true);
          return true;
        },
        /* Al empezar a buscar servidores: el pre-roll ya, y la película al terminar si su fuente llegó mientras */
        openPreroll() {
          if (!videoAds.prerollDue()) return;
          videoAds.preroll(() => {
            if (!playQueued) return;
            playQueued = false;
            playVideo();
            wake();
          });
        },
        /* El pre-roll y luego then (que arranca la película); con la sala o la TV de por medio, nada. spinner:
           «Cargando…» mientras llega su etiqueta (cuando la película ya estaba lista) */
        preroll(then, { spinner = false } = {}) {
          prerollPending = false;
          prerollRunning = true;
          const first = prerollFirst;
          prerollFirst = null;
          const wait = () => (spinner ? spin() : null);
          runBreak(PREROLL, {
            slot: 'player-preroll',
            first,
            wait: PREROLL_WAIT_MS,
            /* La red que solo empieza con un clic: si no hay uno fresco, primero se mira que alguna de sus etiquetas
               traiga anuncio (para no pedir un clic por nada) y luego el botón grande */
            gate: async (network, get) => {
              if (!network.click || clickedNow()) return true;
              const done = wait();
              let ready = false;
              for (let index = 0; !ready && get(index); index++) ready = (await within(get(index), PREROLL_WAIT_MS)).length > 0;
              done?.();
              if (!ready) return false;
              return clickedNow() ? true : waitClick();
            },
            prepare: () => true,
            onWait: wait,
          }).then(result => {
            prerollRunning = false;
            if (result === 'stopped' || state.destroyed) { playQueued = false; return; }
            then();
          });
        },
      };

      /* La cuenta del mid-roll, cada segundo (como mucho 2 s por vuelta: el tiempo con otra pestaña delante no cuenta) */
      const tick = () => {
        const now = Date.now();
        const step = Math.min(now - lastTick, 2000) / 1000;
        lastTick = now;
        if (session || inBreak || clickWaiter || prerollRunning) {
          if (excluded()) stopBreak();
        } else if (MIDROLL_S && !starting && !video.paused && !video.seeking && document.visibilityState === 'visible' && !excluded()) {
          watched += step;
          if (!midrollFirst && watched >= MIDROLL_S - MIDROLL_PREFETCH_S) midrollFirst = prefetch(MIDROLL, 'player-midroll');
          if (watched >= MIDROLL_S && midrollFits()) {
            starting = true;
            midroll().finally(() => { starting = false; });
          }
        }
        later(tick, 1000);
      };
      later(tick, 1000);
      ctx.on(document, 'visibilitychange', () => { lastTick = Date.now(); });
      /* Por si algo arranca la película con el anuncio a la vista (la sala, el botón grande…). Si arranca mientras
         el pre-roll esperaba su clic (la sala, la TV), el pre-roll ya no sale */
      ctx.on(video, 'play', () => {
        if (session || inBreak) video.pause();
        else if (clickWaiter) stopBreak();
      });
    }

    /* ------------------------------------------------------- CineFlix Party */
    /* La fuente de la sala en este navegador: ese servidor si aquí no falló, con su idioma si tiene varios */
    function roomSourceIndex(server, audio) {
      const members = state.sources.map((s, i) => i).filter(i => serverKey(i) === server && usable(i));
      return members.find(i => hasAudio(i, code => sameAudio(code, audio))) ?? members[0] ?? -1;
    }

    /* Pasa a lo que dice la sala. false si ese servidor aún no llegó aquí o aquí falló: se sigue con otro */
    function followRoomSource(server, audio) {
      if (!state.sourcesStarted) return false;
      const index = server ? roomSourceIndex(server, audio) : -1;
      if (index >= 0 && index !== state.sourceIndex) {
        state.wantAudio = audio;
        flash(t('La sala cambió al servidor :n', { n: server }));
        playSource(index, { height: preferredHeight() });
        return true;
      }
      if (audio && !sameAudio(currentAudio(), audio)) chooseAudio(audio, { save: false });
      return index >= 0;
    }

    /* Esperando al anfitrión que carga: el aviso de carga dice por qué está quieto el video */
    let partyHolding = false;
    const partyLoader = holding => {
      if (holding === partyHolding) return;
      partyHolding = holding;
      if (holding) loader(t('Esperando al anfitrión…'));
      else if (!state.connecting) loader(false);
    };

    const partyBridge = {
      mediaKey: tv.key,
      media: { media_type: data.mediaType, tmdb_id: Number(data.tmdbId), season: Number(data.season) || 0, episode: Number(data.episode) || 0 },
      /* Qué hace ahora el video o la TV; null si aún no se sabe: con la TV conectada y sin tomar
         el control, o sin arrancar, el video local parado en 0 no dice nada */
      snapshot() {
        if (tv.active) {
          if (!tv.ready()) return null;
          const beat = tv.state();
          return { tv: true, time: tv.time(), duration: tv.duration(), paused: beat === 'paused', buffering: beat === 'buffering', unknown: beat === null };
        }
        if (tv.connected() || !state.startedAt || state.connecting) return null;
        const ready = video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
        return { tv: false, time: video.currentTime, duration: video.duration || 0, paused: video.paused, ended: video.ended, ready, buffering: video.seeking || !ready, needsGesture: !$('#vpBigPlay').hidden };
      },
      seek(position) {
        const duration = currentDuration();
        const target = duration ? Math.min(position, Math.max(0, duration - 1)) : position;
        if (tv.active) tv.seekTo(target);
        else video.currentTime = target;
      },
      setPaused(paused) {
        if (tv.active) return tv.setPaused(paused);
        if (paused) return video.pause();
        playVideo();
      },
      setRate(rate) { if (!tv.active && video.playbackRate !== rate) video.playbackRate = rate; },
      /* Lo que suena, para la sala: si el servidor tiene el idioma de la sala, ese (la pista aún puede estar cambiando) */
      source() {
        if (!state.sourcesStarted || !state.sources[state.sourceIndex]) return { server: null, audio: null };
        const roomAudio = party.audio();
        const keeps = roomAudio && hasAudio(state.sourceIndex, code => sameAudio(code, roomAudio));
        return { server: serverKey(state.sourceIndex), audio: keeps ? roomAudio : currentAudio() };
      },
      sameAudio,
      applySource: followRoomSource,
      holding: partyLoader,
      flash,
      focus: () => vp.focus({ preventScroll: true }),
      refresh: () => (tv.active ? tv.refresh() : Promise.resolve()),
      panelToggled(open) {
        vp.classList.toggle('is-party-open', open);
        wake();
        if (!open) return;
        closeMenu();
        if (infoOpen()) toggleInfo(false);
        if (episodesOpen()) toggleEpisodes(false);
      },
      enteredRoom() {
        video.playbackRate = 1;
        hideAudioOffer();
        rerender('settings', 'speed', 'quality');
        refreshEpisodesNote();
      },
      leftRoom() {
        video.playbackRate = 1;
        partyLoader(false);
        resetDuck();
        rerender('settings', 'speed', 'quality');
        refreshEpisodesNote();
      },
      /* La voz de la party: alguien habla y se le oye (core/party-voice.js, cada 100 ms) */
      duck,
      /* Entró o salió de la voz: el latido lo cuenta enseguida en Overview */
      voiceChanged: () => heartbeatSoon()
    };

    /* ------------------------------------------------------ Con una descarga */
    /* Lo que guardó el navegador (CF.downloads) para la descarga de ?id=: una sola fuente en
       /offline/<id>/… (HLS o MP4), sus subtítulos y el panel de información. Un perfil infantil
       solo abre las suyas. Si la página no está en manos del service worker (que es quien lee
       las descargas), se le pide que la tome; si no, hay que recargarla */
    async function loadLocal() {
      loader(t('Abriendo la descarga…'));
      const id = new URLSearchParams(location.search).get('id') || '';
      if (CF.downloads?.hold && /^[a-z0-9-]+$/.test(id)) releaseLocal = CF.downloads.hold(id);
      let record = CF.downloads?.supported() && /^[a-z0-9-]+$/.test(id) ? await CF.downloads.get(id) : null;
      if (state.destroyed) return;
      if (!record || record.status !== 'completed' || !CF.downloads.visible(record)) {
        message(t('Esta descarga no está en este navegador'), t('Descárgala desde la ficha del título para verla sin conexión.'), { retry: false });
        return localActions(record?.watchUrl);
      }
      if (record.blocked) {
        message(t('Ya no está disponible'), t('Este título ya no se puede ver en CineFlix. Puedes eliminar la descarga.'), { retry: false });
        return localActions(null);
      }
      /* Caducada: con conexión se renueva al momento; sin ella, hay que conectarse */
      if (CF.downloads.expired(record)) {
        loader(t('Renovando la descarga…'));
        const renewed = navigator.onLine ? await CF.downloads.renew(record.id) : null;
        if (state.destroyed) return;
        if (!renewed || renewed.blocked || CF.downloads.expired(renewed)) {
          message(t('Esta descarga caducó'), renewed?.blocked ? t('Este título ya no se puede ver en CineFlix. Puedes eliminar la descarga.') : t('Conéctate a internet para renovarla: se renueva sola.'));
          return localActions(record.watchUrl);
        }
        record = renewed;
      }
      /* Lo normal: la sirve el service worker (/offline/…). Si no puede (Safari sin OPFS en el service worker, una
         recarga forzada), se lee OPFS desde aquí: hls.js con su loader y lo demás como blob: */
      await CF.pwa?.controlled();
      const viaWorker = await CF.offline?.available(record);
      if (state.destroyed) return;
      if (!viaWorker && !CF.offline) {
        message(t('Recarga la página'), t('Esta página se abrió sin acceso a las descargas de este navegador.'));
        return localActions(record.watchUrl);
      }
      state.offlineDirect = !viaWorker;
      const urls = state.offlineDirect ? await directUrls(record) : null;
      if (state.destroyed) return;
      localRecord = record;
      showLocal(record, urls);
      state.payload = localPayload(record, await nextLocalEpisode(record), urls);
      if (state.destroyed) return;
      applyStyle();
      state.payload.subtitles.forEach(subtitle => addTrack(fromServer(subtitle)));
      addSources(state.payload.sources);
      await startWithSources(state.payload);
    }

    /* Sin el service worker: el MP4, los subtítulos y el póster como blob: (hls.js lee OPFS con su loader) */
    async function directUrls(record) {
      const optional = path => CF.offline.blobUrl(record.id, path).catch(() => null);
      const subtitles = {};
      for (const subtitle of record.output?.subtitles || []) subtitles[subtitle.file] = await optional(subtitle.file);
      return { source: record.output?.kind === 'mp4' ? await optional('video.mp4') : null, poster: await optional('poster.jpg'), subtitles };
    }

    /* El siguiente episodio de la serie que está descargado entero y que este perfil puede ver, o null */
    async function nextLocalEpisode(record) {
      const current = CF.downloadCore.parseKey(record.key);
      if (current.mediaType !== 'tv') return null;
      const after = item => item.season > current.season || (item.season === current.season && item.episode > current.episode);
      const candidates = (await CF.downloads.list())
        .map(other => ({ other, key: CF.downloadCore.parseKey(other.key) }))
        .filter(({ other, key }) => key.mediaType === 'tv' && key.tmdbId === current.tmdbId && other.status === 'completed' && after(key) && CF.downloads.visible(other))
        .sort((a, b) => (a.key.season - b.key.season) || (a.key.episode - b.key.episode));
      return candidates[0]?.other || null;
    }

    /* El siguiente episodio descargado, como lo da el servidor en línea: { url, label } */
    const localNext = next => (next ? { url: `${window.CF_ROUTES?.downloadPlayer || ''}?id=${encodeURIComponent(next.id)}`, label: [next.episodeCode, next.episodeTitle].filter(Boolean).join(' · ') } : null);

    /* El siguiente que termina de bajarse mientras se ve este (lo pidió la descarga inteligente) pasa a ser «el siguiente» */
    if (local) {
      ctx.on(window, 'cf:downloads', async event => {
        if (!localRecord || state.payload?.next || event.detail?.record?.status !== 'completed') return;
        const next = await nextLocalEpisode(localRecord);
        if (next && !state.destroyed && state.payload && !state.payload.next) {
          state.payload.next = localNext(next);
          state.payload.autoplay_next = true;
        }
      });
    }

    /* El payload del servidor, armado con la descarga: sin más fuentes ni catálogo de subtítulos; el
       siguiente, el próximo episodio descargado (con su cuenta atrás, como en línea) */
    function localPayload(record, next = null, urls = null) {
      const hls = record.output?.kind !== 'mp4';
      const height = record.output?.quality || record.source?.height || 0;
      const audio = record.output?.audio?.language || record.choice?.audio || null;
      const offlineUrl = path => CF.downloadCore.offlineUrl(record.id, path);
      /* Donde lo dejó este perfil: lo último que vio de la descarga o, si no, donde iba al descargarla.
         Casi al final (el umbral de cineflix.playback.completed_threshold) se empieza de nuevo */
      const viewer = String(CF.library?.state?.profileId ?? '');
      const watched = record.watch?.[viewer];
      const resumeAt = watched
        ? (watched.duration && watched.position / watched.duration < COMPLETED_THRESHOLD ? watched.position : 0)
        : (String(record.profileId ?? '') === viewer ? record.resumeAt || 0 : 0);
      /* Los idiomas de los subtítulos guardados van arriba en el menú, como los del perfil en línea */
      const languages = [...new Set((record.output?.subtitles || []).map(subtitle => subtitle.language).filter(Boolean))];
      return {
        title: record.title,
        subtitle: record.subtitle,
        sources: [{ server: 0, local: true, url: urls?.source || offlineUrl(hls ? 'index.m3u8' : 'video.mp4'), format: hls ? 'hls' : 'mp4', quality: null, height, audio: audio ? [audio] : [], tracks: [], hardsubs: null, direct_video: false, outbound_proxy: false }],
        subtitles: (record.output?.subtitles || []).map((subtitle, index) => ({ id: `local-${index}`, language: subtitle.language, label: subtitle.label || subtitle.language, url: urls?.subtitles?.[subtitle.file] || offlineUrl(subtitle.file), source: t('Descargada') })),
        subtitle_languages: languages.map(code => ({ code, name: CF.downloadDialog?.format?.languageName(code) || code })),
        subtitle_catalog: null,
        subtitle_style: null,
        preferred_language: null,
        preferred_audio: audio ? [audio] : [],
        resume_at: resumeAt,
        autoplay_next: !!next,
        can_save_progress: !!viewer,
        next: localNext(next),
        sources_stream_url: null,
        fallback_url: null,
        more_sources_urls: [],
        error: null
      };
    }

    /* Título, póster y el panel de información de la descarga */
    function showLocal(record, urls = null) {
      const format = CF.downloadDialog?.format;
      const [mediaType] = String(record.key || 'movie').split(':');
      Object.assign(root.dataset, { mediaType, tmdbId: String(record.tmdbId || ''), season: String(record.season || 0), episode: String(record.episode || 0) });
      document.title = `${[record.title, record.episodeTitle].filter(Boolean).join(' · ')} | CineFlix`;
      $('#vpHeading').textContent = record.title || '';
      $('#vpSubheading').textContent = record.episodeCode ? [record.episodeCode, record.episodeTitle].filter(Boolean).join(' · ') : (record.subtitle || '');
      const poster = urls?.poster || CF.downloadCore.offlineUrl(record.id, 'poster.jpg');
      video.poster = navigator.onLine && record.images?.backdrop ? record.images.backdrop : poster;

      const quality = record.output?.quality || record.source?.height;
      const audio = record.output?.audio?.language || record.choice?.audio;
      const subtitles = (record.output?.subtitles || []).map(subtitle => subtitle.label || subtitle.language).filter(Boolean);
      const size = record.output?.bytes || record.progress?.bytes;
      const facts = [
        [t('Calidad'), quality && format ? format.heightLabel(quality) : null],
        [t('Audio'), audio && format ? format.languageName(audio) : null],
        [t('Subtítulos'), subtitles.join(', ') || null],
        [t('Tamaño'), size && format ? format.bytes(size) : null],
        [t('Descargada'), record.completedAt ? new Intl.DateTimeFormat(CF.lang, { dateStyle: 'medium' }).format(record.completedAt) : null]
      ].filter(([, value]) => value);
      $('#vpLocalInfo').innerHTML = `
        <div class="vp-info__intro">
          <div class="vp-info__poster"><img src="${esc(poster)}" alt="${esc(record.title || '')}"></div>
          <div>
            <h4 class="vp-info__title">${esc(record.title || '')}</h4>
            <p class="vp-info__meta">${esc(record.subtitle || '')}</p>
          </div>
        </div>
        <section class="vp-info__section">
          <dl class="vp-info__facts">${facts.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>
        </section>
        ${record.titleUrl ? `<section class="vp-info__section"><a class="btn btn--glass btn--sm" data-navigate href="${esc(record.titleUrl)}"><i class="ph-bold ph-film-slate"></i><span>${esc(t('Ver la ficha'))}</span></a></section>` : ''}`;
    }

    /* Por dónde seguir cuando la descarga no se puede ver: «Mis descargas» y, con red, verla en línea */
    function localActions(watchUrl) {
      const actions = $('#vpMessageActions');
      actions.querySelectorAll('[data-local-action]').forEach(el => el.remove());
      actions.insertAdjacentHTML('beforeend', `<a class="btn btn--glass btn--sm" data-local-action data-navigate href="${esc(data.backUrl)}"><i class="ph-bold ph-download-simple"></i><span>${esc(t('Mis descargas'))}</span></a>${watchUrl ? `<a class="btn btn--primary btn--sm" data-local-action data-navigate href="${esc(watchUrl)}"><i class="ph-fill ph-play"></i><span>${esc(t('Ver en línea'))}</span></a>` : ''}`);
    }

    /* Con una descarga no hay otro servidor al que pasar */
    function localFailed() {
      message(t('No pudimos leer la descarga'), t('Puede que el navegador la haya borrado para liberar espacio. Vuelve a descargarla o mírala en línea.'));
      localActions(localRecord?.watchUrl);
    }

    vp.focus({ preventScroll: true });
    ui.sync(root);
    if (local) {
      loadLocal();
    } else {
      tv.setup();
      heartbeat();
      if (embed) {
        if (embedOptions.muted) video.muted = true;
        embed.attach(embedApi());
        /* Sin ?autoplay=1 no se busca nada hasta el clic: una página que nadie reproduce no gasta el scraper */
        const go = $('#vpEmbedStart');
        if (go && !embedOptions.autoplay) ctx.on(go, 'click', () => { go.remove(); loadPayload(); }, { once: true });
        else { go?.remove(); loadPayload(); }
      } else {
        /* Las fuentes se piden sabiendo ya qué servidor e idioma tiene la sala */
        party.attachPlayer(partyBridge, ctx).catch(() => {}).finally(() => { if (!state.destroyed) loadPayload(); });
      }
    }

    /* Lo que la página que incrusta el embed puede pedir (core/embed.js, mensajes «command»). Durante un
       anuncio de video, nada: se salta solo con su botón */
    function embedApi() {
      const busy = () => !!videoAds?.active();
      const trackLanguage = () => state.tracks.find(track => track.id === state.activeTrack)?.language || null;
      return {
        play: () => { if (busy()) return; $('#vpEmbedStart')?.click(); if (state.sourcesStarted) { $('#vpBigPlay').hidden = true; video.play().catch(() => { $('#vpBigPlay').hidden = false; }); } },
        pause: () => { if (!busy()) video.pause(); },
        seek: seconds => { if (!busy() && Number.isFinite(seconds)) seekTo(clamp(seconds, 0, video.duration || seconds)); },
        volume: level => { if (!Number.isFinite(level)) return; userVolume = clamp(level, 0, 1); video.muted = userVolume === 0; applyVolume(); },
        mute: muted => { video.muted = !!muted; },
        server: number => {
          const index = state.sources.findIndex((s, i) => serverKey(i) === number && usable(i));
          if (index < 0) return false;
          state.handPicked = true;
          state.pickedServer = number;
          playSource(serverEntry(index), { height: preferredHeight() });
          return true;
        },
        audio: code => { if (code) chooseAudio(String(code).toLowerCase(), { save: false }); },
        subtitles: code => {
          if (!code || code === 'off') return selectTrack(null);
          const track = sourceTrack(state.sourceIndex, code) || osTrack(code);
          if (track) selectTrack(track.id);
        },
        status: () => ({
          currentTime: video.currentTime || 0,
          duration: Number.isFinite(video.duration) ? video.duration : 0,
          paused: video.paused,
          muted: video.muted,
          volume: userVolume,
          server: state.sourcesStarted ? serverKey(state.sourceIndex) : null,
          servers: [...new Set(state.sources.map((s, i) => (usable(i) ? serverKey(i) : null)).filter(Boolean))],
          quality: state.sources[state.sourceIndex]?.height || null,
          audio: state.sourcesStarted ? currentAudio() : null,
          subtitles: trackLanguage(),
          ad: busy()
        })
      };
    }

    /* Al navegar a otra página: guardar progreso y liberar el video */
    function destroy() {
      if (state.destroyed) return;
      beaconProgress();
      resetDuck();
      if (!local) party.detachPlayer();
      if (local) {
        CF.offline?.revokeAll();
        releaseLocal?.();
      }
      /* La TV sigue reproduciendo si se sale de la página: se la sigue contando desde fuera
         del reproductor; solo se sueltan los listeners */
      if (tv.ready()) keepCastPresence(tabId, tv.key, serverKey(state.sourceIndex));
      else beaconLeaving();
      tv.detach();
      videoAds?.stop();
      state.destroyed = true;
      state.stream?.close();
      state.stream = null;
      cancelAnimationFrame(state.raf);
      state.timers.forEach(id => clearTimeout(id));
      state.timers.clear();
      if (state.hls) { state.hls.destroy(); state.hls = null; }
      video.pause();
      video.removeAttribute('src');
      video.load();
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    }

    return { destroy };
  }
})();
