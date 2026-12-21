/* ==========================================================================
   CineFlix · Guardar una descarga como archivo, en segundo plano (CF.exports)
   El dispositivo convierte una descarga terminada en un MP4 o un MKV
   (core/export-worker.js). El worker vive lo que el documento: con la
   navegación SPA sigue mientras se navega por CineFlix; al recargar o cerrar
   la pestaña se corta (su archivo a medias lo barre la siguiente página).
   Uno a la vez, en cola. Al terminar:
   - con su panel abierto en «Mis descargas» (view), sus botones «Guardar» y
     «Compartir» (pages/downloads.js);
   - si no, el navegador lo guarda solo (una descarga desde el archivo de OPFS)
     y un aviso lo dice.
   «Descargar en el dispositivo» del diálogo de descarga (record.deviceSave):
   al terminar la descarga se exporta en MP4 y se guarda solo; con «Borrar de
   las descargas del navegador», después se elimina de este navegador. Un lock
   por descarga: aunque haya varias pestañas, lo hace una.
   Los cambios, en el evento «cf:exports» ({ id, job }; job null si se quitó).
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  const t = (text, params) => CF.t(text, params);

  const EXPORT_DIR = 'exports';
  /* Lo terminado se queda un rato (para volver a guardarlo, y por si el navegador aún lo está copiando);
     lo de otra vez se barre al cargar */
  const KEEP_MS = 15 * 60 * 1000;
  const CANCEL_GRACE_MS = 5000;
  const DEVICE_LOCK = 'cineflix-export-device:';
  const ERRORS = {
    undecodable: () => t('Este dispositivo no puede leer el video de esta descarga.'),
    'no-encoder': () => t('Este dispositivo no puede crear el video con la marca de CineFlix.'),
    space: () => t('No hay espacio suficiente en el dispositivo.'),
    missing: () => t('Esta descarga ya no está en este navegador.')
  };
  /* Con estos no sirve volver a intentarlo */
  const FINAL_ERRORS = ['undecodable', 'no-encoder', 'missing'];

  const jobs = new Map();
  const queue = [];
  let running = null;
  let viewing = null;
  let wakeLock = null;

  /* window.CF_EXPORT (partials/scripts): los interruptores de Sistema → Configuración y los scripts; null, apagado */
  const config = () => window.CF_EXPORT || null;

  /* Con la marca en la imagen hace falta WebCodecs para volver a codificar el video */
  function supported() {
    const settings = config();
    return !!settings && typeof Worker !== 'undefined' && !!navigator.storage?.getDirectory
      && (!settings.watermark || (typeof VideoDecoder !== 'undefined' && typeof VideoEncoder !== 'undefined' && typeof OffscreenCanvas !== 'undefined'));
  }

  const emit = (id, job) => window.dispatchEvent(new CustomEvent('cf:exports', { detail: { id, job } }));
  const errorText = code => (ERRORS[code] || (() => t('No se pudo guardar el archivo.')))();
  const downloadsLink = () => (window.CF_ROUTES?.downloads ? { label: t('Mostrar descargas'), href: window.CF_ROUTES.downloads } : null);
  const nameOf = job => (job.episodeCode ? `${job.title} · ${job.episodeCode}` : job.title);

  /* ------------------------------------------------------------- Cola */
  /* auto: lo pidió «Descargar en el dispositivo» (record.deviceSave); si no, «Guardar» en «Mis descargas» */
  function start(id, { format = 'mp4', auto = false } = {}) {
    if (!supported()) return null;
    const previous = jobs.get(id);
    if (previous && ['queued', 'running'].includes(previous.status)) return previous;
    if (previous) forget(previous);
    const job = { id, format, auto, status: 'queued', progress: 0, eta: null, title: '', episodeCode: '' };
    jobs.set(id, job);
    queue.push(id);
    emit(id, job);
    next();
    return job;
  }

  /* Cancelar: el worker borra su archivo a medias; en la cola, se quita sin más */
  function cancel(id) {
    const job = jobs.get(id);
    if (!job) return;
    if (job.status === 'running' && job.worker) {
      job.canceling = true;
      job.worker.postMessage({ type: 'cancel' });
      const worker = job.worker;
      setTimeout(() => worker.terminate(), CANCEL_GRACE_MS);
      return;
    }
    if (job.status === 'queued') {
      queue.splice(queue.indexOf(id), 1);
      drop(job);
    }
  }

  function drop(job) {
    if (jobs.get(job.id) !== job) return;
    forget(job);
    jobs.delete(job.id);
    emit(job.id, null);
  }

  function forget(job) {
    clearTimeout(job.forgetTimer);
    if (job.url) URL.revokeObjectURL(job.url);
    job.url = null;
  }

  async function next() {
    if (running || !queue.length) return;
    const job = jobs.get(queue.shift());
    if (!job || job.status !== 'queued') return next();
    running = job;
    try {
      if (job.auto && navigator.locks) await navigator.locks.request(DEVICE_LOCK + job.id, { ifAvailable: true }, lock => (lock ? run(job) : drop(job)));
      else await run(job);
    } catch (err) {
      fail(job, 'failed');
    } finally {
      running = null;
      releaseWakeLock();
      next();
    }
  }

  async function run(job) {
    const record = await CF.downloadCore?.records.get(job.id).catch(() => null);
    /* De «Descargar en el dispositivo»: solo si nadie lo hizo ya (otra pestaña, o esta antes) */
    if (job.auto && record?.deviceSave?.status !== 'pending') return drop(job);
    if (!record || record.status !== 'completed') return fail(job, 'missing');
    Object.assign(job, { title: record.title || '', episodeCode: record.episodeCode || '', status: 'running', startedAt: Date.now() });
    emit(job.id, job);
    keepAwake();
    if (job.auto) CF.ui?.toast(t('Guardando «:title» en tu dispositivo. Puedes seguir navegando.', { title: nameOf(job) }), 'ph-file-arrow-down', downloadsLink());
    let data;
    try {
      data = await convert(job, record);
    } catch (code) {
      if (code === 'canceled' || job.canceling) {
        if (job.auto) await markDevice(job.id, { status: 'canceled' });
        return drop(job);
      }
      return fail(job, typeof code === 'string' ? code : 'failed');
    }
    return finish(job, data);
  }

  function convert(job, record) {
    const settings = config();
    return new Promise((resolve, reject) => {
      const worker = new Worker(settings.scripts.worker, { type: 'module' });
      job.worker = worker;
      worker.onmessage = ({ data }) => {
        if (data.type === 'progress') {
          job.progress = data.progress || 0;
          job.eta = data.eta ?? null;
          emit(job.id, job);
        } else if (data.type === 'done') resolve(data);
        else if (data.type === 'error') reject(data.code || 'failed');
      };
      worker.onerror = () => reject('failed');
      worker.postMessage({
        type: 'export',
        id: record.id,
        format: job.format,
        urls: settings.scripts,
        output: record.output,
        record: { title: record.title, subtitle: record.subtitle, episodeCode: record.episodeCode, episodeTitle: record.episodeTitle },
        subtitles: record.output?.subtitles || [],
        watermark: settings.watermark,
        metadata: settings.metadata,
        subtitleMark: settings.subtitleMark
      });
    }).finally(() => {
      job.worker?.terminate();
      job.worker = null;
    });
  }

  /* --------------------------------------------------------- Terminado */
  async function finish(job, data) {
    let stored;
    try {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(EXPORT_DIR);
      stored = await (await dir.getFileHandle(data.name)).getFile();
    } catch (err) {
      return fail(job, 'failed');
    }
    /* Con su nombre de verdad («Título (2024).mp4»), sin copiarlo */
    job.file = new File([stored], data.fileName, { type: data.mime });
    job.url = URL.createObjectURL(job.file);
    Object.assign(job, { status: 'done', progress: 1, eta: null, fileName: data.fileName, size: data.size, doneAt: Date.now() });
    /* Pasado el rato, fuera también de OPFS: con la navegación SPA no se recarga para barrerlo */
    job.forgetTimer = setTimeout(() => { drop(job); removeFile(data.name); }, KEEP_MS);
    /* Con su panel abierto lo guarda quien mira (y en iPhone, «Compartir»); si no, se guarda solo */
    const delivered = job.auto || viewing !== job.id;
    if (delivered) save(job);
    emit(job.id, job);
    if (!job.auto) {
      if (delivered) CF.ui?.toast(t('Se guardó «:name» en tu dispositivo.', { name: job.fileName }), 'ph-check-circle');
      return;
    }
    const record = await CF.downloadCore?.records.get(job.id).catch(() => null);
    if (record?.deviceSave?.removeAfter) {
      await CF.downloads?.remove(job.id);
      CF.ui?.toast(t('Se guardó «:name» en tu dispositivo y se borró de las descargas del navegador.', { name: job.fileName }), 'ph-check-circle');
    } else {
      await markDevice(job.id, { status: 'done' });
      CF.ui?.toast(t('Se guardó «:name» en tu dispositivo.', { name: job.fileName }), 'ph-check-circle');
    }
  }

  async function fail(job, code) {
    Object.assign(job, { status: 'failed', code, retry: !FINAL_ERRORS.includes(code), eta: null });
    emit(job.id, job);
    if (job.auto) await markDevice(job.id, { status: 'failed', code });
    if (job.auto || viewing !== job.id) CF.ui?.toast(errorText(code), 'ph-warning-circle', downloadsLink());
  }

  /* Una descarga del navegador desde el archivo de OPFS */
  function save(job) {
    if (!job?.url) return;
    const link = document.createElement('a');
    link.href = job.url;
    link.download = job.fileName;
    link.hidden = true;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  async function removeFile(name) {
    try {
      await (await (await navigator.storage.getDirectory()).getDirectoryHandle(EXPORT_DIR)).removeEntry(name);
    } catch (err) { /* ya no estaba */ }
  }

  async function markDevice(id, change) {
    await CF.downloads?.update?.(id, record => (record.deviceSave ? { ...record, deviceSave: { ...record.deviceSave, ...change } } : null));
  }

  /* ------------------------------------------------------- Pantalla */
  /* La pantalla no se apaga mientras se prepara: un teléfono que se bloquea congela la pestaña */
  async function keepAwake() {
    if (wakeLock || !running || document.visibilityState !== 'visible') return;
    try {
      const lock = await navigator.wakeLock?.request('screen');
      if (!lock) return;
      /* El navegador la suelta al ocultar la pestaña: al volver se pide otra */
      lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
      if (running) wakeLock = lock;
      else lock.release();
    } catch (err) { /* sin permiso o sin la API */ }
  }

  function releaseWakeLock() {
    wakeLock?.release().catch(() => {});
    wakeLock = null;
  }

  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });

  /* ---------------------------------------- Descargar en el dispositivo */
  const wantsDevice = record => record?.status === 'completed' && !record.blocked && record.deviceSave?.status === 'pending' && !!CF.downloads?.visible(record);
  const startDevice = record => { if (wantsDevice(record)) start(record.id, { format: record.deviceSave.format || 'mp4', auto: true }); };

  /* Al terminar una descarga (en esta pestaña o en otra), y al cargar lo que terminó con la pestaña cerrada.
     Eliminada mientras se guarda (o en la cola), se cancela */
  window.addEventListener('cf:downloads', event => {
    const { id, record } = event.detail || {};
    if (record) startDevice(record);
    else if (['queued', 'running'].includes(jobs.get(id)?.status)) cancel(id);
  });

  /* Lo que quedó de otra vez (lo terminado hace rato, o lo que cortó una recarga) */
  async function sweep() {
    try {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(EXPORT_DIR);
      for await (const [name, handle] of dir.entries()) {
        const file = handle.kind === 'file' ? await handle.getFile() : null;
        if (!file || Date.now() - file.lastModified > KEEP_MS) await dir.removeEntry(name, { recursive: true }).catch(() => {});
      }
    } catch (err) { /* nunca se guardó nada */ }
  }

  function boot() {
    if (!supported()) return;
    sweep();
    CF.downloads?.list().then(all => all.forEach(startDevice)).catch(() => {});
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();

  CF.exports = {
    supported,
    config,
    start,
    cancel,
    save,
    errorText,
    job: id => jobs.get(id) || null,
    /* El panel de «Mis descargas» que lo está mostrando: al terminar, lo guarda quien mira */
    view: id => { viewing = id || null; }
  };
})();
