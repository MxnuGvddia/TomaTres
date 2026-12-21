/* ==========================================================================
   CineFlix · Gestor de las descargas sin conexión (CF.downloads)
   La página no descarga: lo hace un Web Worker (download-worker.js) que vive lo
   que la pestaña y que este gestor crea cuando hay algo que bajar (una descarga
   nueva, o una que quedó a medias al cerrar la pestaña). Las órdenes y el
   progreso van por un BroadcastChannel: todas las pestañas ven lo mismo y, si
   ninguna está descargando, la orden se cumple aquí mismo (IndexedDB y OPFS).
   Los botones escuchan el evento «cf:downloads» ({ id, record }; record null si
   se eliminó). Solo en navegadores con OPFS, Worker, IndexedDB, Web Locks y
   BroadcastChannel (core.supported()).
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  const core = CF.downloadCore;
  if (!core) return;

  let worker = null;
  let channel = null;
  let started = false;
  const cache = new Map();

  const emit = (id, record) => window.dispatchEvent(new CustomEvent('cf:downloads', { detail: { id, record } }));
  /* «Mis descargas» y su reproductor, guardados para abrirlos sin conexión (CF.pwa.warm) */
  const offlinePages = () => [window.CF_ROUTES?.downloads, window.CF_ROUTES?.downloadPlayer];
  const remember = record => {
    const before = cache.get(record.id)?.status;
    cache.set(record.id, record);
    emit(record.id, record);
    if (record.status === 'completed' && before && before !== 'completed') {
      CF.pwa?.warm(offlinePages(), { force: true });
      /* Descargas inteligentes: la vista que esperaba a esta ya se puede borrar */
      cleanupWatched();
    }
  };
  /* Un cambio hecho aquí que las demás pestañas también deben ver */
  const publish = record => {
    remember(record);
    channel?.postMessage({ type: 'record', record });
  };

  /* Esta pestaña, para el worker (que solo usa Background Fetch sin ninguna visible) */
  const tabId = Math.random().toString(36).slice(2);
  const tabHidden = () => document.visibilityState === 'hidden';
  const announceVisibility = hidden => channel?.postMessage({ type: 'visibility', tab: tabId, hidden });

  /* Una vez por documento (las navegaciones SPA no lo repiten) */
  async function init() {
    if (started || !core.supported()) return;
    started = true;
    channel = new BroadcastChannel(core.CHANNEL);
    channel.addEventListener('message', event => {
      const data = event.data || {};
      if (data.type === 'record' && data.record) remember(data.record);
      else if (data.type === 'removed') { cache.delete(data.id); emit(data.id, null); }
      else if (data.type === 'visibility-query') announceVisibility(tabHidden());
      else if (data.type === 'visibility' && data.tab && data.tab !== tabId) {
        if (data.hidden) othersVisible.delete(data.tab);
        else othersVisible.add(data.tab);
      }
    });
    /* Para el worker: si ninguna pestaña de CineFlix se ve, lo que falta pasa a Background Fetch */
    announceVisibility(tabHidden());
    document.addEventListener('visibilitychange', () => announceVisibility(tabHidden()));
    /* Al cerrarse la pestaña, el worker muere con ella: lo que le falta pasa ya a Background Fetch */
    window.addEventListener('pagehide', () => {
      handOffOnClose();
      announceVisibility(true);
    });

    /* Recién cerrada la sesión (el servidor lo avisa una vez): se borra todo lo de las descargas */
    if (window.CF_FLASH?.wipeDownloads) {
      await wipe();
      return;
    }

    let records = await core.records.all().catch(() => []);
    /* Otra cuenta en este navegador (la anterior no cerró sesión): sus descargas se borran. Las de
       antes de guardar la cuenta se quedan con la actual */
    const { account } = viewerState();
    if (CF.library?.state?.authenticated && account) {
      for (const record of records) {
        if (record.accountKey && record.accountKey !== account) {
          await core.removeFolder(record.id);
          await core.records.remove(record.id);
        } else if (!record.accountKey) {
          await core.records.put({ ...record, accountKey: account });
        }
      }
      records = await core.records.all().catch(() => []);
    }
    records.forEach(remember);
    if (records.some(record => record.status === 'completed')) CF.pwa?.warm(offlinePages());
    syncProgress();
    renewDue();
    /* Lo que se cortó al cerrar la pestaña, lo que esperaba la sesión de nuevo y lo que paró el cupo de otro día, sigue */
    if (CF.library?.state?.authenticated) {
      for (const record of records.filter(r => r.status === 'paused' && r.pausedBy === 'login')) await core.records.put({ ...record, status: 'queued', pausedBy: null });
    }
    const today = core.utcDay();
    for (const record of records.filter(r => r.status === 'paused' && r.pausedBy === 'quota' && r.quotaDay && r.quotaDay < today)) {
      remember(await put({ ...record, status: 'queued', pausedBy: null, error: null, quotaDay: null }));
      record.status = 'queued';
    }
    /* Lo que paró la falta de red (un episodio que pidió la descarga inteligente sin conexión) sigue al
       volver: con la pestaña abierta lo retoma el worker; si se cerró, aquí */
    if (navigator.onLine && document.body?.dataset.offlineShell === undefined) {
      for (const record of records.filter(r => r.status === 'paused' && r.pausedBy === 'offline')) {
        remember(await put({ ...record, status: 'queued', pausedBy: null, error: null }));
        record.status = 'queued';
      }
    }
    /* En el reproductor local no: la descarga que abre aún no está retenida (hold) y podría ser una
       vista que espera; se limpia al salir de él */
    if (!document.querySelector('[data-mode="local"]')) cleanupWatched();
    reportPending();
    if (records.some(r => ['queued', 'downloading'].includes(r.status) || (r.status === 'paused' && r.pausedBy === 'login' && CF.library?.state?.authenticated))) ensureWorker();
  }

  function ensureWorker() {
    if (worker || !window.CF_ROUTES?.downloadWorker) return;
    worker = new Worker(window.CF_ROUTES.downloadWorker);
    worker.postMessage({ type: 'init', core: window.CF_ROUTES.downloadCore, csrf: CF.http?.token() || '', compat: core.compat(), downloadsUrl: window.CF_ROUTES?.downloads || '/descargas', tab: tabId, hidden: tabHidden() });
    worker.addEventListener('error', event => console.error('[descargas] el worker falló', event.message));
    worker.addEventListener('message', event => onWorkerMessage(event.data || {}));
    /* Al cerrarse no hay tiempo de esperar al service worker: se tiene a mano desde ya */
    backgroundManager().then(manager => { cachedManager = manager; });
  }

  /* ¿Hay un worker descargando en alguna pestaña? (tiene el lock mientras vive) */
  async function workerAlive() {
    try {
      const { held } = await navigator.locks.query();
      return held.some(lock => lock.name === core.LOCK);
    } catch (e) {
      return false;
    }
  }

  /* Una orden: al worker que descarga (en cualquier pestaña) o, si no hay ninguno, aquí */
  async function command(action, id) {
    if (action === 'pause' || action === 'remove') await abortBackground(id, { keep: action === 'pause' });
    if (await workerAlive()) {
      channel.postMessage({ type: 'command', action, id });
      return;
    }
    const record = await core.records.get(id);
    if (action === 'remove') {
      await core.removeFolder(id);
      await core.records.remove(id);
      cache.delete(id);
      emit(id, null);
      return;
    }
    if (!record) return;
    if (action === 'pause' && ['queued', 'downloading'].includes(record.status)) remember(await put({ ...record, status: 'paused', pausedBy: 'user' }));
    if (action === 'resume' && record.status !== 'completed') {
      remember(await put({ ...record, status: 'queued', pausedBy: null, error: null, attempts: {} }));
      ensureWorker();
    }
  }

  const put = async record => { const saved = { ...record, updatedAt: Date.now() }; await core.records.put(saved); return saved; };

  /* Una descarga nueva: a la cola, y el worker la toma. La que ya existe se reanuda o se elimina
     antes (resume, remove): nunca se pisa una que un worker esté bajando */
  async function start(record) {
    await init();
    const previous = await core.records.get(record.id);
    if (previous) return previous;
    await core.removeFolder(record.id);
    const saved = await put({ ...record, status: 'queued', pausedBy: null, error: null, attempts: {}, output: null, progress: { done: 0, total: 0, bytes: 0, estimate: record.progress?.estimate || 0 }, createdAt: Date.now() });
    remember(saved);
    persist();
    ensureWorker();
    if (await workerAlive()) channel.postMessage({ type: 'command', action: 'resume', id: record.id });
    return saved;
  }

  /* Episodios de un lote («Descargar temporada», «los siguientes 3»): a la cola sin fuente, en su
     orden; el worker busca y registra cada uno al llegarle el turno. Los que ya existen se saltan */
  async function enqueue(list) {
    await init();
    const added = [];
    let order = Date.now();
    for (const record of list) {
      if (await core.records.get(record.id)) continue;
      await core.removeFolder(record.id);
      const saved = await put({ ...record, source: null, status: 'queued', pausedBy: null, error: null, attempts: {}, output: null, progress: { done: 0, total: 0, bytes: 0, estimate: record.progress?.estimate || 0 }, createdAt: order++ });
      remember(saved);
      added.push(saved);
    }
    if (!added.length) return added;
    persist();
    ensureWorker();
    if (await workerAlive()) channel.postMessage({ type: 'command', action: 'resume', id: added[0].id });
    return added;
  }

  /* Que el navegador no borre lo descargado cuando le falte espacio */
  async function persist() {
    try {
      if (navigator.storage?.persisted && !(await navigator.storage.persisted())) await navigator.storage.persist();
    } catch (e) { /* no se pudo pedir */ }
  }

  /* Un cambio de la página en una descarga (change(record) devuelve la nueva o null), leído y escrito en la
     misma transacción, que ven todas las pestañas: core/exports.js marca así su «Descargar en el dispositivo» */
  async function update(id, change) {
    const saved = await core.records.update(id, change).catch(() => null);
    if (saved) publish(saved);
    return saved;
  }

  async function get(id) {
    if (cache.has(id)) return cache.get(id);
    const record = await core.records.get(id).catch(() => null);
    if (record) cache.set(id, record);
    return record || null;
  }

  async function list() {
    const records = await core.records.all().catch(() => []);
    records.forEach(record => cache.set(record.id, record));
    return records;
  }

  /* ¿La ve quien está en la página? Las de otra cuenta nunca (las de antes de guardar la cuenta, sí);
     un perfil infantil, las suyas y las aptas para niños (kidsAllowed, lo dice el servidor) */
  const viewerState = () => {
    const state = CF.library?.state || {};
    return { account: state.account ?? null, profileId: state.profileId ?? null, kids: !!state.kids };
  };
  const visible = record => core.visibleTo(record, viewerState());

  /* ------------------------------------------------- Caducidad y renovación */
  /* Una descarga terminada se ve sin conexión hasta expiresAt; con conexión, al cargar la página, se
     renueva sola (el servidor comprueba la cuenta y que el título siga permitido, y dice si es apta
     para niños). Caducada, se bloquea sin borrar el archivo; un título que ya no está, se bloquea */
  const playable = record => record?.status === 'completed' && !record.blocked && !core.expired(record);

  let renewing = null;
  function renewDue() {
    renewing ??= sendRenewals().catch(() => { /* se reintenta en la próxima página */ }).finally(() => { renewing = null; });
    return renewing;
  }

  async function sendRenewals(only = null) {
    if (!navigator.onLine || document.body?.dataset.offlineShell !== undefined || !CF.library?.state?.authenticated) return;
    const { account } = viewerState();
    for (const record of await core.records.all()) {
      if (only ? record.id !== only : !core.needsRenewal(record, { account })) continue;
      const url = record.server?.renewUrl || (record.server?.updateUrl ? `${record.server.updateUrl}/renovar` : null);
      if (!url) continue;
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'X-CSRF-TOKEN': CF.http?.token() || '', 'X-Requested-With': 'XMLHttpRequest' }
      });
      /* Sesión, perfil, límite o servidor: más tarde */
      if ([401, 409, 419, 429].includes(res.status) || res.status >= 500) return;
      const fresh = await core.records.get(record.id);
      if (!fresh) continue;
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        remember(await put({ ...fresh, expiresAt: Date.parse(json.download?.expires_at) || fresh.expiresAt, kidsAllowed: !!json.kids_allowed, renewedAt: Date.now(), blocked: null }));
      } else {
        /* 403 de un título que ya no está: bloqueada. Descargas apagadas (403) o sin su fila (404): caduca a su hora */
        remember(await put({ ...fresh, renewedAt: Date.now(), blocked: json.reason === 'title_unavailable' ? 'unavailable' : fresh.blocked || null }));
      }
    }
  }

  /* Renovar una ya (el reproductor, al abrir una caducada con conexión): la descarga como quedó */
  async function renew(id) {
    await sendRenewals(id).catch(() => {});
    return core.records.get(id).catch(() => null);
  }

  /* -------------------------------------------------- Borrar todo (cerrar sesión) */
  /* Lo que este navegador guardó de las descargas: los workers de todas las pestañas paran, y se
     borran los archivos (OPFS), los datos (IndexedDB), la copia de las páginas sin conexión y el
     progreso pendiente (va en cada descarga) */
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function wipe() {
    channel?.postMessage({ type: 'command', action: 'wipe' });
    if (worker) { worker.terminate(); worker = null; }
    await sleep(400);
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const rootDir = await navigator.storage.getDirectory();
        await rootDir.removeEntry('downloads', { recursive: true });
        break;
      } catch (err) {
        /* Ya no estaba, o un archivo seguía abierto en otra pestaña: se espera un poco */
        if (err?.name === 'NotFoundError') break;
        await sleep(600);
      }
    }
    await core.records.clear().catch(() => {});
    try { await caches.delete('cineflix-shell-v1'); } catch (e) { /* sin caché */ }
    try { localStorage.removeItem('cf.pwa.warmed'); } catch (e) { /* sin almacenamiento */ }
    for (const id of [...cache.keys()]) { cache.delete(id); emit(id, null); }
  }

  /* ------------------------------------------------- Progreso sin conexión */
  /* Lo visto en una descarga se guarda primero aquí (record.watch, por perfil) y se envía a
     /api/progreso con cuándo se vio (watched_at: el servidor no pisa uno más reciente) en cuanto
     se puede: al cargar la página, al volver la red o la pestaña, y poco después de guardar con
     red. Solo lo del perfil activo: el servidor lo guarda en el perfil de la sesión */
  const viewer = () => String(CF.library?.state?.profileId ?? '');

  /* Uno tras otro: el reproductor guarda al pausar y al terminar casi a la vez, y cada guardado
     lee y vuelve a escribir la descarga */
  let saving = Promise.resolve();
  function saveProgress(id, progress) {
    saving = saving.then(() => storeProgress(id, progress)).catch(() => { /* en el próximo guardado */ });
    return saving;
  }

  async function storeProgress(id, { position, duration }) {
    const key = viewer();
    const record = key ? await core.records.get(id).catch(() => null) : null;
    if (!record) return;
    const saved = await put({ ...record, watch: { ...(record.watch || {}), [key]: { position, duration, at: Date.now(), synced: false } } });
    remember(saved);
    if (navigator.onLine) syncSoon();
    await smartStep(saved, position, duration);
  }

  let syncing = null;
  let syncTimer = 0;
  const syncSoon = () => { clearTimeout(syncTimer); syncTimer = setTimeout(syncProgress, 2000); };

  function syncProgress() {
    syncing ??= sendPending().catch(() => { /* se reintenta más tarde */ }).finally(() => { syncing = null; });
    return syncing;
  }

  async function sendPending() {
    const key = viewer();
    if (!key || !navigator.onLine || document.body?.dataset.offlineShell !== undefined || !window.CF_ROUTES?.progress) return;
    for (const record of await core.records.all()) {
      const entry = record.watch?.[key];
      if (!entry || entry.synced) continue;
      const [mediaType] = String(record.key || '').split(':');
      /* fetch propio: CF.http navega a los perfiles ante un 409 (cuenta sin perfil elegido) */
      const res = await fetch(window.CF_ROUTES.progress, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-TOKEN': CF.http?.token() || '', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({ media_type: mediaType, tmdb_id: Number(record.tmdbId), season: Number(record.season) || null, episode: Number(record.episode) || null, position: entry.position, duration: entry.duration, watched_at: new Date(entry.at).toISOString() })
      });
      /* Sesión, perfil, límite o servidor: más tarde. Guardado, más viejo que el del servidor o rechazado (403, 404, 422): listo */
      if ([401, 409, 419, 429].includes(res.status) || res.status >= 500) return;
      const fresh = await core.records.get(record.id);
      if (fresh?.watch?.[key]?.at !== entry.at) continue;
      remember(await put({ ...fresh, watch: { ...fresh.watch, [key]: { ...entry, synced: true } } }));
    }
  }

  window.addEventListener('online', () => syncProgress());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncProgress(); });

  /* ------------------------------------------------- Descargas inteligentes */
  /* Encendidas salvo que se apaguen en «Mis descargas» (se guarda en este navegador). Al pasar del
     92 % de un episodio descargado, el siguiente entra en la cola con la misma elección
     (core.smartAction; cuenta en el cupo y, sin conexión, empieza al volver) y el visto se borra
     cuando aquel esté listo, nunca mientras se reproduce aquí o en otra pestaña (hold) */
  const SMART_KEY = 'cf.downloads.smart';
  function smart() {
    try { return localStorage.getItem(SMART_KEY) !== 'off'; } catch (e) { return true; }
  }

  /* Apagadas, lo que esperaba para borrarse se queda */
  async function setSmart(on) {
    try {
      if (on) localStorage.removeItem(SMART_KEY);
      else localStorage.setItem(SMART_KEY, 'off');
    } catch (e) { /* sin almacenamiento: siguen encendidas */ }
    if (on) {
      cleanupWatched();
      return;
    }
    for (const record of await core.records.all().catch(() => [])) {
      if (record.deleteWhenReady) publish(await put({ ...record, deleteWhenReady: null }));
    }
  }

  /* Una descarga de antes de las descargas inteligentes no sabe qué episodio sigue: se pregunta una
     vez por página, con red (el mismo payload del diálogo) */
  const askedNext = new Set();
  async function learnNext(record) {
    if (record.nextEpisode !== undefined || !record.payloadUrl || askedNext.has(record.id)) return record;
    if (!navigator.onLine || document.body?.dataset.offlineShell !== undefined) return record;
    askedNext.add(record.id);
    /* Con tiempo límite: los guardados del progreso esperan a este paso */
    const res = await fetch(record.payloadUrl, { credentials: 'same-origin', headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, signal: AbortSignal.timeout?.(8000) });
    if (!res.ok) return record;
    const json = await res.json();
    const fresh = await core.records.get(record.id);
    if (!fresh) return record;
    const saved = await put({ ...fresh, nextEpisode: json.next_episode || null });
    publish(saved);
    return saved;
  }

  async function smartStep(record, position, duration) {
    if (!smart() || record.kind !== 'episode' || record.status !== 'completed' || !(duration > 0) || position / duration < core.COMPLETED) return;
    const known = await learnNext(record);
    const action = core.smartAction(known, { position, duration, viewer: viewerState() });
    if (!action) return;
    if (!(await core.records.get(action.mark))) await enqueue([action.next]);
    const fresh = await core.records.get(record.id);
    if (fresh) publish(await put({ ...fresh, deleteWhenReady: action.mark }));
    cleanupWatched();
  }

  /* Lo que se está reproduciendo, aquí (playingHere) o en otra pestaña (un lock compartido mientras
     dura, que el navegador suelta si se cierra la pestaña): hold(id) devuelve con qué soltarlo */
  const PLAYING_LOCK = 'cineflix-downloads-playing:';
  const playingHere = new Map();
  function hold(id) {
    playingHere.set(id, (playingHere.get(id) || 0) + 1);
    let release = () => {};
    const held = new Promise(resolve => { release = resolve; });
    const done = navigator.locks ? navigator.locks.request(PLAYING_LOCK + id, { mode: 'shared' }, () => held).catch(() => {}) : Promise.resolve();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (playingHere.get(id) || 1) - 1;
      if (left > 0) playingHere.set(id, left);
      else playingHere.delete(id);
      release();
      done.then(() => cleanupWatched());
    };
  }

  async function busyIds() {
    const busy = new Set(playingHere.keys());
    try {
      const { held } = await navigator.locks.query();
      held.filter(lock => lock.name.startsWith(PLAYING_LOCK)).forEach(lock => busy.add(lock.name.slice(PLAYING_LOCK.length)));
    } catch (e) { /* sin locks: solo lo de esta pestaña */ }
    return busy;
  }

  /* Borra las vistas cuyo siguiente ya está (core.smartRemovals). Si se pide mientras trabaja, repite al acabar */
  let cleaning = null;
  let cleanAgain = false;
  function cleanupWatched() {
    if (cleaning) {
      cleanAgain = true;
      return cleaning;
    }
    cleaning = removeWatched().catch(() => { /* en la próxima página */ }).finally(() => {
      cleaning = null;
      if (cleanAgain) {
        cleanAgain = false;
        cleanupWatched();
      }
    });
    return cleaning;
  }

  async function removeWatched() {
    if (!started || !smart()) return;
    const ids = core.smartRemovals(await core.records.all(), await busyIds());
    for (const id of ids) await command('remove', id);
  }

  /* ------------------------------------------------------ Background Fetch */
  /* En Chrome y Edge, los segmentos HLS los baja el navegador por tandas (también con la pestaña
     cerrada) y el service worker los guarda. El worker no tiene el registro del service worker: se lo
     pide a esta página (available, start, check, abort) y ella contesta con su ticket. Mientras una
     tanda baja, el progreso sale de ella (solo en pantalla: lo guarda el service worker al terminar) */
  async function backgroundManager() {
    try {
      if (!('serviceWorker' in navigator) || core.compat().directRead) return null;
      const registration = await Promise.race([navigator.serviceWorker.ready, sleep(5000).then(() => null)]);
      return registration?.backgroundFetch || null;
    } catch (e) {
      return null;
    }
  }

  /* ----------------------------------------------- Relevo al cerrar la pestaña */
  /* El worker de esta pestaña manda lo que le falta de la descarga en curso (bg-plan, y bg-plan-done con lo que
     va bajando). Si la pestaña se cierra (pagehide), el worker muere con ella: la página pide en ese instante a
     Background Fetch lo que falta, sin icono (lo cargaría antes, y no hay tiempo), y el service worker lo guarda
     aunque no quede ninguna página. Si se ve otra pestaña de CineFlix, no hace falta: su worker sigue */
  let handoffPlan = null;
  let handedOff = false;
  /* Lo que se pide a Background Fetch: las URL o, si su CDN rechaza el Referer de CineFlix (noReferrer: el 13), las de
     fuera de este sitio sin él */
  const bgRequests = (urls, noReferrer) => (noReferrer
    ? urls.map(url => (new URL(url, location.href).origin === location.origin ? url : new Request(url, { referrerPolicy: 'no-referrer' })))
    : urls);
  let cachedManager = null;
  const othersVisible = new Set();
  function onPlan(data) {
    if (data.type === 'bg-plan') {
      handoffPlan = { recordId: data.recordId, n: data.n || 0, title: data.title || '', urls: data.urls || [], noReferrer: !!data.noReferrer, done: new Set() };
      handedOff = false;
    } else if (data.type === 'bg-plan-done' && handoffPlan?.recordId === data.recordId) {
      (data.urls || []).forEach(url => handoffPlan.done.add(url));
    } else if (data.type === 'bg-plan-clear' && handoffPlan?.recordId === data.recordId) {
      handoffPlan = null;
    }
  }
  function handOffOnClose() {
    const plan = handoffPlan;
    if (!plan || handedOff || !cachedManager || othersVisible.size) return;
    const urls = plan.urls.filter(url => !plan.done.has(url));
    if (!urls.length) return;
    const id = core.bgId(plan.recordId, plan.n);
    handedOff = true;
    cachedManager.fetch(id, bgRequests(urls, plan.noReferrer), { title: plan.title, downloadTotal: 0 })
      .then(registration => {
        watchBackground(registration, plan.recordId);
        worker?.postMessage({ type: 'bg-started', recordId: plan.recordId, id, urls });
      })
      .catch(() => { handedOff = false; });
  }

  async function onWorkerMessage(data) {
    if (data.type?.startsWith('bg-plan')) return onPlan(data);
    if (data.type !== 'bgfetch') return;
    const reply = value => worker?.postMessage({ type: 'bgfetch-reply', ticket: data.ticket, value });
    try {
      const manager = await backgroundManager();
      if (data.action === 'available') return reply(!!manager);
      if (!manager) return reply(null);
      if (data.action === 'start') {
        const icons = data.icon ? [{ src: data.icon, sizes: 'any', type: 'image/jpeg' }] : [];
        const registration = await manager.fetch(data.id, bgRequests(data.urls, data.noReferrer), { title: data.title, icons, downloadTotal: 0 });
        /* Aceptada tan tarde que el worker ya no la espera (o se pausó o eliminó entretanto): se cancela, para no bajarla dos veces */
        const record = await core.records.get(data.recordId).catch(() => null);
        if (!record || record.status !== 'downloading' || record.bg?.id !== data.id || record.bg.abandoned) {
          await registration.abort().catch(() => {});
          return reply({ ok: false, late: true });
        }
        watchBackground(registration, data.recordId);
        return reply({ ok: true });
      }
      if (data.action === 'check') {
        const registration = await manager.get(data.id);
        if (registration) watchBackground(registration, data.recordId);
        return reply({ exists: !!registration, downloaded: registration?.downloaded || 0 });
      }
      if (data.action === 'abort') {
        await (await manager.get(data.id))?.abort();
        return reply({ ok: true });
      }
      if (data.action === 'rescue') return reply(await rescueBackground(manager, data));
      if (data.action === 'orphans') {
        /* Las tandas de esa descarga que siguen en el navegador, con lo que piden */
        const orphans = [];
        for (const id of core.bgOrphans(await manager.getIds(), data.recordId)) {
          const registration = await manager.get(id);
          if (!registration) continue;
          const items = await registration.matchAll().catch(() => []);
          orphans.push({ id, urls: items.map(item => item.request.url) });
        }
        return reply(orphans);
      }
    } catch (err) {
      /* Sin espacio, sin permiso o un id repetido: el worker la baja él */
      console.warn('[descargas] Background Fetch no pudo', data.action, err?.name, err?.message);
      reply({ ok: false, error: String(err?.name || err) });
    }
  }

  const watching = new Set();
  function watchBackground(registration, recordId) {
    if (!recordId || watching.has(registration.id)) return;
    watching.add(registration.id);
    registration.addEventListener('progress', () => backgroundProgress(registration, recordId));
  }

  async function backgroundProgress(registration, recordId) {
    const record = cache.get(recordId) || await core.records.get(recordId).catch(() => null);
    if (!record?.bg?.active || record.bg.id !== registration.id || record.status !== 'downloading') return;
    const base = record.bg.base || { done: record.progress?.done || 0, bytes: record.progress?.bytes || 0 };
    const share = record.bg.estimate ? Math.min(0.99, registration.downloaded / record.bg.estimate) : 0;
    const done = base.done + Math.floor((record.bg.files?.length || 0) * share);
    /* También para las demás pestañas: solo esta ve el progreso de la tanda */
    const shown = { ...record, progress: { ...record.progress, done, bytes: base.bytes + registration.downloaded } };
    remember(shown);
    channel?.postMessage({ type: 'record', record: shown });
  }

  /* Volvió a verse una página con una tanda a medias: lo que ya trajo se guarda en OPFS y se cancela (el
     worker, en paralelo, baja el resto más rápido). Las respuestas que aún no llegaron no se esperan */
  async function rescueBackground(manager, { id, recordId, files }) {
    const registration = await manager.get(id);
    if (!registration) return { saved: 0 };
    const byUrl = new Map((files || []).map(file => [file.url, file]));
    const items = await registration.matchAll().catch(() => []);
    const ready = await Promise.all(items.map(item => Promise.race([item.responseReady.catch(() => null), sleep(400).then(() => null)])));
    const dir = await core.folder(recordId, true);
    const types = {};
    let saved = 0;
    let bytes = 0;
    for (const [index, response] of ready.entries()) {
      const file = byUrl.get(items[index].request.url);
      if (!file || !response?.ok) continue;
      try {
        const data = new Uint8Array(await response.arrayBuffer());
        const type = core.validate('segment', data, { encrypted: file.encrypted });
        if (type && !types[file.track]) types[file.track] = type;
        await writeOpfs(dir, file.path, data);
        saved++;
        bytes += data.length;
      } catch (e) { /* la baja el worker */ }
    }
    await registration.abort().catch(() => {});
    if (saved) {
      await core.records.update(recordId, current => ({ ...current, output: { ...current.output, mimes: { ...types, ...(current.output?.mimes || {}) } }, progress: { ...current.progress, bytes: (current.progress?.bytes || 0) + bytes } }));
    }
    return { saved };
  }

  /* Un archivo entero en OPFS (createWritable: aparece al cerrarlo) */
  async function writeOpfs(dir, path, bytes) {
    const parts = path.split('/');
    let folder = dir;
    for (const part of parts.slice(0, -1)) folder = await folder.getDirectoryHandle(part, { create: true });
    const writable = await (await folder.getFileHandle(parts[parts.length - 1], { create: true })).createWritable();
    try {
      await writable.write(bytes);
      await writable.close();
    } catch (err) {
      await writable.abort().catch(() => {});
      throw err;
    }
  }

  /* La tanda que el navegador baja de esa descarga, cancelada (pausar o eliminar). Al pausar (keep), antes se
     guarda lo que ya trajo: una tanda lleva todo lo que faltaba */
  async function abortBackground(id, { keep = false } = {}) {
    const record = await core.records.get(id).catch(() => null);
    if (!record?.bg?.active) return;
    const manager = await backgroundManager();
    if (!manager) return;
    try {
      if (keep && record.bg.files) {
        await core.records.update(id, current => (current.bg?.id === record.bg.id ? { ...current, bg: { ...current.bg, active: false, files: null, abandoned: true } } : null));
        await rescueBackground(manager, { id: record.bg.id, recordId: id, files: record.bg.files });
        return;
      }
      await (await manager.get(record.bg.id))?.abort();
    } catch (e) { /* ya terminó */ }
  }

  /* Lo que terminó el service worker sin ninguna página abierta: se le dice al servidor al cargar la siguiente */
  async function reportPending() {
    if (!navigator.onLine || document.body?.dataset.offlineShell !== undefined || !CF.library?.state?.authenticated) return;
    for (const record of await core.records.all().catch(() => [])) {
      if (record.status !== 'completed' || !record.bgClosed || record.reported || !record.server?.updateUrl) continue;
      try {
        const res = await fetch(record.server.updateUrl, {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-TOKEN': CF.http?.token() || '', 'X-Requested-With': 'XMLHttpRequest' },
          body: JSON.stringify(core.reportBody(record, 'completed'))
        });
        if (!res.ok) continue;
        const download = (await res.json().catch(() => ({}))).download || {};
        const fresh = await core.records.get(record.id);
        if (!fresh) continue;
        publish(await put({ ...fresh, reported: 'completed', expiresAt: Date.parse(download.expires_at) || fresh.expiresAt, server: { ...fresh.server, renewUrl: download.renew_url || fresh.server?.renewUrl } }));
      } catch (e) { /* en la próxima página */ }
    }
  }

  /* El token CSRF de la sesión (con el que el worker informa al servidor) puede cambiar al iniciar sesión */
  document.addEventListener('livewire:navigated', () => {
    if (worker) worker.postMessage({ type: 'csrf', csrf: CF.http?.token() || '' });
    channel?.postMessage({ type: 'csrf', csrf: CF.http?.token() || '' });
  });

  CF.downloads = {
    supported: () => core.supported(),
    init,
    get,
    update,
    list,
    start,
    enqueue,
    visible,
    playable,
    expired: record => core.expired(record),
    renew,
    renewDue,
    wipe,
    pause: id => command('pause', id),
    resume: id => command('resume', id),
    remove: id => command('remove', id),
    persist,
    saveProgress,
    syncProgress,
    smart,
    setSmart,
    hold,
    idFor: core.idFor
  };

  init();
})();
