/* ==========================================================================
   CineFlix · Lo que se sirve sin conexión (CFOfflineCore)
   Funciones puras que comparten el service worker (sw.js), la página y las
   pruebas (node --test tests/js): qué es una URL /offline/<id>/…, el rango de
   bytes que pide el <video>, el tipo de cada archivo, qué páginas se guardan
   para abrirlas sin conexión («Mis descargas» y su reproductor) y qué recursos
   del sitio enlazan.
   ========================================================================== */
(function (root) {
  'use strict';

  /* /offline/movie-603/v/000001 → { id: 'movie-603', path: 'v/000001', parts: ['v', '000001'] }.
     null si no es una descarga o el camino intenta salir de su carpeta */
  function offlinePath(pathname) {
    const match = /^\/offline\/([a-z0-9-]+)\/(.+)$/.exec(String(pathname || ''));
    if (!match) return null;
    const parts = match[2].split('/');
    if (parts.some(part => !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part) || part === '..')) return null;
    return { id: match[1], path: parts.join('/'), parts };
  }

  /* Range: bytes=0-, bytes=100-199 o bytes=-500 (los últimos 500) → { start, end }, ambos incluidos.
     null sin cabecera o si no se entiende (varios rangos): se responde el archivo entero.
     false si no se puede atender (416) */
  function parseRange(header, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
    if (!match || (match[1] === '' && match[2] === '')) return null;
    let start;
    let end;
    if (match[1] === '') {
      const length = Number(match[2]);
      if (!length || !size) return false;
      start = Math.max(0, size - length);
      end = size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
    }
    if (start >= size || start > end) return false;
    return { start, end };
  }

  const TYPES = {
    m3u8: 'application/vnd.apple.mpegurl',
    vtt: 'text/vtt; charset=utf-8',
    mp4: 'video/mp4',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp'
  };

  /* Tipo de un archivo de la descarga: por su extensión; los segmentos (v/, a/, sin extensión)
     por lo que vio el worker al bajarlos (record.output.mimes), las init (m/) son MP4 y las claves (k/), bytes */
  function contentType(path, mimes = {}) {
    const extension = /\.([a-z0-9]+)$/i.exec(String(path))?.[1]?.toLowerCase();
    if (extension && TYPES[extension]) return TYPES[extension];
    const folder = String(path).split('/')[0];
    if (folder === 'm') return 'video/mp4';
    if ((folder === 'v' || folder === 'a') && mimes?.[folder]) return mimes[folder];
    return 'application/octet-stream';
  }

  /* Las páginas que se guardan para abrirlas sin conexión, sin la query: «Mis descargas» y su reproductor,
     con el prefijo del idioma (/en/descargas/ver). null si es otra página */
  const SHELL = /^(\/[a-z]{2})?\/descargas(\/ver)?\/?$/;
  function shellKey(url) {
    let pathname;
    try { pathname = new URL(url, 'http://localhost').pathname; } catch (e) { return null; }
    const match = SHELL.exec(pathname);
    return match ? `${match[1] || ''}/descargas${match[2] || ''}` : null;
  }

  /* «Mis descargas» en el idioma de otra página: /en/peliculas → /en/descargas, /peliculas → /descargas */
  function downloadsShellFor(pathname) {
    const prefix = /^\/[a-z]{2}(?=\/|$)/.exec(String(pathname || ''))?.[0] || '';
    return `${prefix}/descargas`;
  }

  /* Recursos del sitio que se sirven desde la copia guardada si la hay: CSS, JS, fuentes, imágenes y el JS de Livewire */
  const ASSET = /^\/(?:assets\/|storage\/|livewire-[0-9a-f]+\/)/;
  const isAsset = pathname => ASSET.test(String(pathname || ''));

  /* Lo que enlaza una página guardada (src y href del mismo origen que son recursos), más la lista de
     <script type="application/json" id="cf-offline-assets"> (fuentes que pide el CSS y hls.js, que se carga al reproducir) */
  function assetUrls(html, origin) {
    const found = new Set();
    const add = raw => {
      try {
        const url = new URL(String(raw).replace(/&amp;/g, '&'), origin);
        if (url.origin === origin && isAsset(url.pathname)) found.add(url.href);
      } catch (e) { /* no es una URL */ }
    };
    for (const match of String(html || '').matchAll(/\s(?:src|href)="([^"]+)"/g)) add(match[1]);
    const list = /<script[^>]*\bid="cf-offline-assets"[^>]*>([\s\S]*?)<\/script>/.exec(String(html || ''));
    if (list) {
      try { [].concat(JSON.parse(list[1])).forEach(add); } catch (e) { /* lista rota: se queda con lo enlazado */ }
    }
    return [...found];
  }

  /* La copia guardada de una página, marcada para que sepa que se abrió sin red */
  const markOffline = html => String(html).replace(/<body\b/i, '<body data-offline-shell');

  /* Cuándo se guardaron por última vez las páginas sin conexión, y con qué service worker ("<su URL>|<ms>",
     en localStorage): otra versión cuenta como nunca, para que la nueva vuelva a guardarlas */
  const warmMark = (worker, at) => `${worker}|${at}`;
  function warmedAt(stored, worker) {
    const value = String(stored || '');
    const split = value.lastIndexOf('|');
    if (split < 0 || value.slice(0, split) !== worker) return 0;
    return Number(value.slice(split + 1)) || 0;
  }

  const api = { offlinePath, parseRange, contentType, shellKey, downloadsShellFor, isAsset, assetUrls, markOffline, warmMark, warmedAt };

  root.CFOfflineCore = api;
  if (root.CF) root.CF.offlineCore = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
