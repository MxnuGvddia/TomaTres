/* ==========================================================================
   CineFlix · Leer una descarga sin el service worker (CF.offline)
   Lo normal es que el service worker sirva /offline/<id>/… desde OPFS. Cuando
   no puede (Safari sin OPFS en el service worker, o una página abierta con una
   recarga forzada), el reproductor local lee OPFS él mismo: hls.js con un
   loader para /offline/…, y el MP4, los subtítulos y el póster como blob:.
   La prueba cf.downloads.compat = 'safari' fuerza este camino.
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  const core = CF.downloadCore;
  const paths = CF.offlineCore;
  if (!core || !paths) return;

  const blobs = new Set();

  /* ¿El service worker sirve esta descarga? Se pide su primer byte */
  async function available(record) {
    if (core.compat().directRead || !navigator.serviceWorker?.controller) return false;
    const path = record.output?.kind === 'mp4' ? 'video.mp4' : 'index.m3u8';
    try {
      const res = await fetch(core.offlineUrl(record.id, path), { headers: { Range: 'bytes=0-0' }, cache: 'no-store' });
      res.body?.cancel().catch(() => {});
      return (res.status === 200 || res.status === 206) && !/text\/html/.test(res.headers.get('content-type') || '');
    } catch (e) {
      return false;
    }
  }

  /* El archivo de una URL /offline/<id>/<ruta>, leído de OPFS */
  async function readFile(url) {
    const target = paths.offlinePath(new URL(url, location.href).pathname);
    if (!target) throw new Error('no es una descarga');
    let dir = await core.folder(target.id);
    for (const part of target.parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
    return (await dir.getFileHandle(target.parts[target.parts.length - 1])).getFile();
  }

  /* Un blob: de un archivo de la descarga (se sueltan todos al salir del reproductor: revokeAll) */
  async function blobUrl(id, path) {
    const url = URL.createObjectURL(await readFile(core.offlineUrl(id, path)));
    blobs.add(url);
    return url;
  }

  function revokeAll() {
    blobs.forEach(url => URL.revokeObjectURL(url));
    blobs.clear();
  }

  /* El loader de hls.js: lo de /offline/… sale de OPFS; lo demás, con el de siempre */
  function loaderClass(Hls) {
    const Default = Hls.DefaultConfig.loader;
    return class OfflineLoader {
      constructor(config) {
        this.inner = new Default(config);
        this.stats = this.inner.stats;
        this.context = null;
        this.aborted = false;
      }

      load(context, config, callbacks) {
        const pathname = new URL(context.url, location.href).pathname;
        if (!pathname.startsWith('/offline/')) return this.inner.load(context, config, callbacks);
        this.context = context;
        const stats = this.stats;
        stats.loading.start = performance.now();
        readFile(context.url).then(async file => {
          if (this.aborted) return;
          const data = context.responseType === 'arraybuffer' ? await file.arrayBuffer() : await file.text();
          if (this.aborted) return;
          const now = performance.now();
          stats.loading.first = Math.max(stats.loading.start, now);
          stats.loading.end = now;
          stats.loaded = stats.total = file.size;
          callbacks.onSuccess({ url: context.url, data }, stats, context, null);
        }).catch(err => {
          if (!this.aborted) callbacks.onError({ code: 404, text: String(err?.message || err) }, context, null, stats);
        });
      }

      abort() { this.aborted = true; this.inner.abort?.(); }
      destroy() { this.aborted = true; this.inner.destroy?.(); }
      getCacheAge() { return null; }
      getResponseHeader() { return null; }
    };
  }

  CF.offline = { available, readFile, blobUrl, revokeAll, loaderClass };
})();
