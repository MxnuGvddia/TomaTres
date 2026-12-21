/* ==========================================================================
   CineFlix · Núcleo de las descargas sin conexión (CF.downloadCore)
   Lo que comparten la página (diálogo y gestor), el worker que descarga
   (importScripts) y las pruebas (node --test tests/js): leer las listas HLS,
   elegir variante y audio con los topes de calidad, reescribir las listas para
   que apunten a /offline/<id>/…, validar los bytes que llegan (como
   segment_type.js del scraper) y estimar lo que ocupará. Y el almacenamiento:
   IndexedDB guarda los datos de cada descarga y OPFS, sus archivos.
   ========================================================================== */
(function (root) {
  'use strict';

  /* ------------------------------------------------------------ Listas HLS */

  /* Atributos de una etiqueta: BANDWIDTH=1200000,CODECS="avc1.64,mp4a.40.2" */
  function attributes(text) {
    const out = {};
    const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    let match;
    while ((match = re.exec(text))) out[match[1]] = match[2].startsWith('"') ? match[2].slice(1, -1) : match[2];
    return out;
  }

  const resolve = (uri, base) => { try { return new URL(uri, base).href; } catch (e) { return uri; } };
  const lines = text => String(text || '').replace(/^﻿/, '').split(/\r?\n/).map(line => line.trim());

  class DownloadError extends Error {
    constructor(code, detail = '') {
      super(detail ? `${code}: ${detail}` : code);
      this.code = code;
    }
  }

  /* Altura del rótulo Np, como el reproductor (watch.js): un 1920x800 panorámico es 1080p */
  const QUALITY_STEPS = [2160, 1440, 1080, 720, 480, 360, 240];
  function effectiveHeight(width, height) {
    const h = Math.max(height || 0, Math.round((width || 0) * 9 / 16));
    return QUALITY_STEPS.find(step => h >= step) || h;
  }

  const isMaster = text => /#EXT-X-STREAM-INF/.test(String(text || ''));

  /* Master: variantes (las de solo audio no cuentan) y pistas (EXT-X-MEDIA), con las URI absolutas */
  function parseMaster(text, url) {
    const rows = lines(text);
    if (!rows[0]?.startsWith('#EXTM3U')) throw new DownloadError('not-m3u8');
    const variants = [];
    const media = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row.startsWith('#EXT-X-STREAM-INF:')) {
        const attrs = attributes(row.slice(18));
        let uri = null;
        for (let j = i + 1; j < rows.length; j++) {
          if (!rows[j] || (rows[j].startsWith('#') && !rows[j].startsWith('#EXT-X-STREAM-INF'))) continue;
          if (!rows[j].startsWith('#')) { uri = rows[j]; i = j; }
          break;
        }
        if (!uri) continue;
        const [width, height] = String(attrs.RESOLUTION || '').split('x').map(Number);
        const codecs = attrs.CODECS || '';
        if (codecs && !height && !/avc|hvc|hev|av01|vp0?9|vp8/i.test(codecs)) continue;
        variants.push({
          uri: resolve(uri, url),
          bandwidth: Number(attrs.BANDWIDTH) || 0,
          averageBandwidth: Number(attrs['AVERAGE-BANDWIDTH']) || 0,
          width: width || 0,
          height: height || 0,
          quality: effectiveHeight(width, height),
          codecs,
          audio: attrs.AUDIO || null,
          frameRate: attrs['FRAME-RATE'] || null
        });
      } else if (row.startsWith('#EXT-X-MEDIA:')) {
        const attrs = attributes(row.slice(13));
        media.push({
          type: attrs.TYPE,
          group: attrs['GROUP-ID'] || null,
          language: attrs.LANGUAGE || '',
          name: attrs.NAME || '',
          isDefault: attrs.DEFAULT === 'YES',
          channels: attrs.CHANNELS || null,
          uri: attrs.URI ? resolve(attrs.URI, url) : null
        });
      }
    }
    return { variants, media };
  }

  /* Lista de medios de un video completo (VOD): segmentos con su duración, clave
     (AES-128; SAMPLE-AES y las DRM no se pueden guardar), init (EXT-X-MAP), rango
     (EXT-X-BYTERANGE) y discontinuidades. Sin EXT-X-ENDLIST no es un video entero. */
  function parseMedia(text, url) {
    const rows = lines(text);
    if (!rows[0]?.startsWith('#EXTM3U')) throw new DownloadError('not-m3u8');
    const segments = [];
    const keys = [];
    const maps = [];
    const out = { version: 3, targetDuration: 0, mediaSequence: 0, independent: false, segments, keys, maps, duration: 0 };
    let key = -1;
    let map = -1;
    let duration = null;
    let range = null;
    let discontinuity = false;
    let ended = false;
    const lastEnd = {};
    const rangeOf = (spec, uri) => {
      const [length, offset] = String(spec).split('@').map(Number);
      const start = Number.isFinite(offset) ? offset : (lastEnd[uri] || 0);
      lastEnd[uri] = start + length;
      return { start, length };
    };
    for (const row of rows) {
      if (!row) continue;
      if (row.startsWith('#EXT-X-VERSION:')) out.version = Number(row.slice(15)) || 3;
      else if (row.startsWith('#EXT-X-TARGETDURATION:')) out.targetDuration = Number(row.slice(22)) || 0;
      else if (row.startsWith('#EXT-X-MEDIA-SEQUENCE:')) out.mediaSequence = Number(row.slice(22)) || 0;
      else if (row === '#EXT-X-INDEPENDENT-SEGMENTS') out.independent = true;
      else if (row.startsWith('#EXT-X-KEY:')) {
        const attrs = attributes(row.slice(11));
        const method = (attrs.METHOD || 'NONE').toUpperCase();
        if (method === 'NONE') { key = -1; continue; }
        if (method !== 'AES-128' || (attrs.KEYFORMAT && attrs.KEYFORMAT !== 'identity')) throw new DownloadError('unsupported-encryption', method);
        const uri = resolve(attrs.URI, url);
        const iv = attrs.IV || null;
        key = keys.findIndex(k => k.uri === uri && k.iv === iv);
        if (key < 0) key = keys.push({ uri, iv }) - 1;
      } else if (row.startsWith('#EXT-X-MAP:')) {
        const attrs = attributes(row.slice(11));
        const uri = resolve(attrs.URI, url);
        const byterange = attrs.BYTERANGE ? rangeOf(attrs.BYTERANGE, `map:${uri}`) : null;
        map = maps.findIndex(m => m.uri === uri && JSON.stringify(m.range) === JSON.stringify(byterange));
        if (map < 0) map = maps.push({ uri, range: byterange }) - 1;
      } else if (row.startsWith('#EXTINF:')) duration = parseFloat(row.slice(8)) || 0;
      else if (row.startsWith('#EXT-X-BYTERANGE:')) range = row.slice(17);
      else if (row === '#EXT-X-DISCONTINUITY') discontinuity = true;
      else if (row === '#EXT-X-ENDLIST') ended = true;
      else if (!row.startsWith('#')) {
        const uri = resolve(row, url);
        segments.push({ uri, duration: duration || 0, key, map, range: range ? rangeOf(range, uri) : null, discontinuity });
        out.duration += duration || 0;
        duration = null;
        range = null;
        discontinuity = false;
      }
    }
    if (!ended) throw new DownloadError('not-vod');
    if (!segments.length) throw new DownloadError('empty-playlist');
    return out;
  }

  /* --------------------------------------------------- Variante y audio */

  /* Códigos de 3 letras (LANGUAGE="eng") al de 2 del sitio */
  const SHORT = {
    spa: 'es', eng: 'en', ita: 'it', por: 'pt', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', jpn: 'ja', kor: 'ko', chi: 'zh', zho: 'zh', rus: 'ru', ara: 'ar',
    hin: 'hi', tur: 'tr', pol: 'pl', dut: 'nl', nld: 'nl', cze: 'cs', ces: 'cs', hun: 'hu', ind: 'id', tam: 'ta', tel: 'te', tha: 'th', ukr: 'uk',
    vie: 'vi', ben: 'bn', mal: 'ml', kan: 'kn', tgl: 'tl', swe: 'sv', dan: 'da', fin: 'fi', nor: 'no', gre: 'el', ell: 'el', rum: 'ro', ron: 'ro', heb: 'he',
  };
  /* "ES-419" → "es-419", "eng" → "en" */
  function normalizeLanguage(code) {
    const [base, ...rest] = String(code || '').toLowerCase().split(/[-_]/);
    return [SHORT[base] || base, ...rest].filter(Boolean).join('-');
  }
  const baseOf = code => normalizeLanguage(code).split('-')[0];

  /* La variante más alta que cabe en la calidad elegida (`prefer`) y en el tope de su vía
     (`cap`; 0 = sin tope). A igual calidad, la de más bitrate. null si ninguna cabe */
  function pickVariant(master, { cap = 0, prefer = 0 } = {}) {
    const limit = [cap, prefer].filter(n => n > 0).reduce((a, b) => Math.min(a, b), Infinity);
    const fits = master.variants.filter(v => limit === Infinity || (v.quality > 0 && v.quality <= limit) || (!v.quality && cap === 0));
    if (!fits.length) return null;
    return [...fits].sort((a, b) => (b.quality - a.quality) || ((b.averageBandwidth || b.bandwidth) - (a.averageBandwidth || a.bandwidth)))[0];
  }

  /* Calidades que se pueden descargar de un master con ese tope: [{quality, variant}] de mayor a menor */
  function qualities(master, cap = 0) {
    const out = [];
    for (const variant of master.variants) {
      if (!variant.quality || (cap > 0 && variant.quality > cap)) continue;
      const known = out.find(item => item.quality === variant.quality);
      if (!known) out.push({ quality: variant.quality, variant });
      else if ((variant.averageBandwidth || variant.bandwidth) > (known.variant.averageBandwidth || known.variant.bandwidth)) known.variant = variant;
    }
    return out.sort((a, b) => b.quality - a.quality);
  }

  /* La pista de audio (EXT-X-MEDIA TYPE=AUDIO del grupo de la variante) en ese idioma, o la
     predeterminada. null si el audio va dentro del video (sin pistas con URI) */
  function pickAudio(master, variant, language) {
    const renditions = master.media.filter(m => m.type === 'AUDIO' && m.group === variant.audio && m.uri);
    if (!variant.audio || !renditions.length) return null;
    const wanted = normalizeLanguage(language);
    return renditions.find(r => normalizeLanguage(r.language) === wanted)
      || renditions.find(r => baseOf(r.language) === baseOf(wanted))
      || renditions.find(r => r.isDefault)
      || renditions[0];
  }

  /* ----------------------------------------------- Listas reescritas */

  const pad = n => String(n).padStart(6, '0');
  /* Archivo de cada cosa dentro de la carpeta de la descarga (sin extensión: su tipo va en IndexedDB) */
  const files = {
    segment: (track, index) => `${track}/${pad(index + 1)}`,
    key: (track, index) => `k/${track}${index}`,
    map: (track, index) => `m/${track}${index}`
  };
  const offlineUrl = (id, path) => `/offline/${id}/${path}`;
  const extinf = seconds => (Math.round(seconds * 1e6) / 1e6).toString();

  /* La lista de medios para ver sin conexión: cada clave, init y segmento en /offline/<id>/…, cada
     rango en su propio archivo, y la secuencia de medios tal cual (el IV de AES-128, cuando la
     lista no lo trae, sale del número de cada segmento) */
  function rewriteMedia(media, id, track) {
    const out = ['#EXTM3U', `#EXT-X-VERSION:${Math.max(3, Math.min(media.version || 3, 7))}`, `#EXT-X-TARGETDURATION:${Math.max(1, Math.ceil(media.targetDuration || Math.max(...media.segments.map(s => s.duration))))}`, `#EXT-X-MEDIA-SEQUENCE:${media.mediaSequence || 0}`, '#EXT-X-PLAYLIST-TYPE:VOD'];
    if (media.independent) out.push('#EXT-X-INDEPENDENT-SEGMENTS');
    let key = -1;
    let map = -1;
    media.segments.forEach((segment, index) => {
      if (segment.discontinuity) out.push('#EXT-X-DISCONTINUITY');
      if (segment.key !== key) {
        key = segment.key;
        const info = media.keys[key];
        out.push(key < 0 ? '#EXT-X-KEY:METHOD=NONE' : `#EXT-X-KEY:METHOD=AES-128,URI="${offlineUrl(id, files.key(track, key))}"${info.iv ? `,IV=${info.iv}` : ''}`);
      }
      if (segment.map !== map && segment.map >= 0) {
        map = segment.map;
        out.push(`#EXT-X-MAP:URI="${offlineUrl(id, files.map(track, map))}"`);
      }
      out.push(`#EXTINF:${extinf(segment.duration)},`, offlineUrl(id, files.segment(track, index)));
    });
    out.push('#EXT-X-ENDLIST', '');
    return out.join('\n');
  }

  /* El master de entrada (index.m3u8): la variante elegida y, si el audio va aparte, su pista */
  function buildMaster(id, { variant, audio = null }) {
    const quote = value => String(value || '').replace(/"/g, "'");
    const out = ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-INDEPENDENT-SEGMENTS'];
    if (audio) out.push(`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="${quote(audio.name || audio.language || 'Audio')}"${audio.language ? `,LANGUAGE="${quote(audio.language)}"` : ''},DEFAULT=YES,AUTOSELECT=YES${audio.channels ? `,CHANNELS="${quote(audio.channels)}"` : ''},URI="${offlineUrl(id, 'audio.m3u8')}"`);
    const attrs = [`BANDWIDTH=${variant.bandwidth || variant.averageBandwidth || 1}`];
    if (variant.averageBandwidth) attrs.push(`AVERAGE-BANDWIDTH=${variant.averageBandwidth}`);
    if (variant.width && variant.height) attrs.push(`RESOLUTION=${variant.width}x${variant.height}`);
    if (variant.codecs) attrs.push(`CODECS="${quote(variant.codecs)}"`);
    if (variant.frameRate) attrs.push(`FRAME-RATE=${variant.frameRate}`);
    if (audio) attrs.push('AUDIO="audio"');
    out.push(`#EXT-X-STREAM-INF:${attrs.join(',')}`, offlineUrl(id, 'video.m3u8'), '');
    return out.join('\n');
  }

  /* Lo que hay que bajar de una descarga HLS: las claves, los init y los segmentos de cada pista, con su
     ruta en OPFS. Video y audio intercalados por tiempo: lo bajado se puede ver desde el principio.
     lists: [{ track: 'v' | 'a', media }] (parseMedia) */
  function hlsTasks(lists) {
    const tasks = [];
    for (const { track, media } of lists) {
      media.keys.forEach((key, index) => tasks.push({ kind: 'key', track, path: files.key(track, index), url: key.uri }));
      /* Un init al que le toca una clave va cifrado: solo se comprueba su tamaño */
      media.maps.forEach((map, index) => tasks.push({ kind: 'map', track, path: files.map(track, index), url: map.uri, range: map.range, encrypted: media.segments.some(s => s.map === index && s.key >= 0) }));
    }
    const segments = lists.flatMap(({ track, media }) => {
      let at = 0;
      return media.segments.map((segment, index) => {
        const item = { kind: 'segment', track, path: files.segment(track, index), url: segment.uri, range: segment.range, encrypted: segment.key >= 0, at, duration: segment.duration };
        at += segment.duration;
        return item;
      });
    }).sort((a, b) => a.at - b.at || (a.track === 'v' ? -1 : 1));
    return tasks.concat(segments);
  }

  /* --------------------------------------------- Lo que llega, validado */

  const MP4_BOXES = new Set(['ftyp', 'styp', 'moof', 'sidx', 'moov', 'mdat', 'emsg', 'prft', 'free']);
  const ascii = (bytes, from, to) => String.fromCharCode(...bytes.subarray(from, Math.min(to, bytes.length)));

  /* Tipo de un trozo de video por sus primeros bytes: MPEG-TS (0x47 cada 188), fMP4 (una caja
     ISO BMFF) o audio AAC (ADTS o con cabecera ID3). null si no es video (una página de error) */
  function sniff(bytes) {
    if (!bytes || bytes.length < 4) return null;
    if (bytes[0] === 0x47 && (bytes.length <= 188 || bytes[188] === 0x47)) return 'video/mp2t';
    if (bytes.length >= 8 && MP4_BOXES.has(ascii(bytes, 4, 8))) return 'video/mp4';
    if (ascii(bytes, 0, 3) === 'ID3') return 'audio/aac';
    if (bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) return 'audio/aac';
    return null;
  }

  const looksLikePage = bytes => /^\s*<(!doctype|html|\?xml|head|body|title)/i.test(ascii(bytes, 0, 64));

  /* Lo que se va a guardar, comprobado: 'segment' (cifrado, su tamaño es múltiplo de 16),
     'key' (16 bytes), 'map' (init: una caja MP4) o 'vtt'. Devuelve el tipo o lanza el error */
  function validate(kind, bytes, { encrypted = false } = {}) {
    if (!bytes || !bytes.length) throw new DownloadError('empty');
    if (kind === 'key') {
      if (bytes.length !== 16) throw new DownloadError('bad-key', `${bytes.length} bytes`);
      return 'application/octet-stream';
    }
    if (kind === 'vtt') {
      /* La marca BOM de UTF-8 (EF BB BF) puede ir delante */
      const start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
      if (ascii(bytes, start, start + 6) !== 'WEBVTT') throw new DownloadError('bad-subtitle');
      return 'text/vtt';
    }
    if (looksLikePage(bytes)) throw new DownloadError('page-instead-of-video');
    if (encrypted) {
      if (bytes.length % 16 !== 0) throw new DownloadError('bad-encrypted-size', String(bytes.length));
      return null;
    }
    const type = sniff(bytes);
    if (!type) throw new DownloadError('not-media');
    if (kind === 'map' && type !== 'video/mp4') throw new DownloadError('bad-init');
    return type;
  }

  /* ------------------------------------------------------- Estimaciones */

  /* Bitrate típico por altura, para las fuentes sin master (bits por segundo) */
  const TYPICAL_BPS = { 2160: 16e6, 1440: 9e6, 1080: 5e6, 720: 2.8e6, 480: 1.4e6, 360: 0.9e6, 240: 0.5e6 };
  /* Lo que ocupará una variante de esa duración (BANDWIDTH es el pico: se queda por encima) */
  function estimateBytes(variant, seconds) {
    const bps = variant?.averageBandwidth || variant?.bandwidth || TYPICAL_BPS[effectiveHeight(0, variant?.quality || variant?.height || 0)] || 2.5e6;
    return Math.round(bps * Math.max(0, seconds || 0) / 8);
  }

  /* ------------------------------------------------- Red compartida */

  /* La URL con esos parámetros (relativa si es del sitio) */
  function withParams(url, params, origin) {
    const out = new URL(url, origin);
    for (const [key, value] of Object.entries(params)) out.searchParams.set(key, value);
    return out.origin === origin ? out.pathname + out.search : out.href;
  }

  /* Lo último de una descarga, en el worker o en el service worker (cada uno con su red y su
     escritura): los subtítulos elegidos en s/<n>.vtt (uno que no llega no la tira) y el póster.
     io: { origin, bytes(url, { poster }) → Uint8Array, write(path, bytes), signal }. Devuelve los subtítulos guardados */
  async function fetchExtras(record, io) {
    const saved = [];
    const subtitles = [...(record.choice?.subtitles || []), ...await pendingReady(record, io)];
    for (const [index, subtitle] of subtitles.entries()) {
      const path = `s/${index}.vtt`;
      try {
        const url = String(subtitle.url).includes('/sp/sub/') ? withParams(subtitle.url, { download: 1 }, io.origin) : subtitle.url;
        const bytes = await io.bytes(url);
        validate('vtt', bytes);
        await io.write(path, bytes);
        saved.push({ file: path, language: subtitle.language, label: subtitle.label });
      } catch (err) {
        if (io.signal?.aborted) throw err;
      }
    }
    if (record.images?.poster) {
      try {
        await io.write('poster.jpg', await io.bytes(record.images.poster, { poster: true }));
      } catch (err) {
        if (io.signal?.aborted) throw err;
      }
    }
    return saved;
  }

  /* Los subtítulos que se pidieron a OpenSubtitles al empezar (choice.pendingSubtitles) y ya están en
     CineFlix (GET de record.subtitlesUrl). Si alguno sigue buscándose, se espera un poco; el que no
     llega se queda fuera, como uno que no se pudo bajar */
  const PENDING_TRIES = 4;
  const PENDING_WAIT_MS = 5000;
  async function pendingReady(record, io) {
    const languages = record.choice?.pendingSubtitles || [];
    if (!languages.length || !record.subtitlesUrl) return [];
    for (let attempt = 0; ; attempt++) {
      let status;
      try {
        status = JSON.parse(new TextDecoder().decode(await io.bytes(record.subtitlesUrl)));
      } catch (err) {
        if (io.signal?.aborted) throw err;
        return [];
      }
      const { ready, pending } = splitSubtitles(languages, status?.subtitles || []);
      const searching = pending.some(code => (status?.pending || []).some(other => baseOf(other) === baseOf(code)));
      if (!searching || attempt + 1 >= PENDING_TRIES) return ready;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, io.waitMs ?? PENDING_WAIT_MS);
        io.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(io.signal.reason); }, { once: true });
      });
    }
  }

  /* Cómo terminó una descarga, para el servidor (PATCH de su update_url) */
  const reportBody = (record, status) => ({
    status,
    bytes: record.output?.bytes ?? record.progress?.bytes ?? null,
    server: record.source?.server ?? null,
    height: record.output?.quality || record.source?.height || null,
    format: record.source?.format === 'mp4' ? 'mp4' : 'hls',
    direct_video: !!record.source?.direct
  });

  /* ------------------------------------------------- Episodios y lotes */

  /* Visto hasta aquí cuenta como terminado (config cineflix.playback.completed_threshold) */
  const COMPLETED = 0.92;

  /* «Descargar los siguientes N»: desde el episodio donde va el perfil (el que ve a medias o, si
     lo terminó, el siguiente) o desde el primero, saltando los ya descargados.
     items: [{ key, fraction, resume, downloaded }] en el orden de la temporada */
  function nextEpisodes(items, count = 3) {
    let start = items.findIndex(item => item.resume);
    if (start < 0) start = 0;
    else if ((items[start].fraction || 0) >= COMPLETED) start += 1;
    return items.slice(start).filter(item => !item.downloaded).slice(0, count);
  }

  /* El día del cupo (empieza a las 00:00 UTC, como en el servidor): "2026-11-12" */
  const utcDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);

  /* Un subtítulo por idioma elegido: el guardado en CineFlix o, si no hay, el de la fuente.
     stored: los del payload ({ language, language_name, label, url }); tracks: los de la fuente ({ lang, label, url }) */
  function subtitlesFor(languages, stored = [], tracks = []) {
    const wanted = [...new Set((languages || []).map(baseOf).filter(Boolean))];
    return wanted.map(language => {
      const own = stored.find(s => baseOf(s.language) === language);
      if (own) return { language: normalizeLanguage(own.language), label: own.language_name || own.label || language, url: own.url };
      const track = tracks.find(s => baseOf(s.lang) === language);
      return track ? { language: normalizeLanguage(track.lang), label: track.label || language, url: track.url } : null;
    }).filter(Boolean);
  }

  /* De los idiomas pedidos a OpenSubtitles, los que ya están guardados (ready, como subtitlesFor) y
     los que faltan (pending, con su código tal cual) */
  function splitSubtitles(languages, stored = []) {
    const ready = subtitlesFor(languages, stored);
    const pending = [...new Set(languages || [])].filter(code => code && !ready.some(subtitle => baseOf(subtitle.language) === baseOf(code)));
    return { ready, pending };
  }

  /* Los idiomas elegidos que no trae nada (ni CineFlix ni la fuente) y que OpenSubtitles puede buscar:
     su código en automatic ([{ code }] del payload, el que acepta el servidor) */
  function missingSubtitles(languages, found = [], automatic = []) {
    const have = new Set(found.map(subtitle => baseOf(subtitle.language)));
    const codes = [];
    for (const base of new Set((languages || []).map(baseOf).filter(Boolean))) {
      const own = automatic.find(language => baseOf(language.code) === base);
      if (!have.has(base) && own && !codes.includes(own.code)) codes.push(own.code);
    }
    return codes;
  }

  /* --------------------------------------------- Caducidad y quién la ve */

  /* Terminada y pasada su fecha: se bloquea (el archivo se queda) hasta renovarla */
  const expired = (record, now = Date.now()) => record?.status === 'completed' && !!record.expiresAt && now > record.expiresAt;

  /* ¿Toca renovarla? Terminada, de esta cuenta, a la que le queda menos de la mitad del plazo (o ya
     caducada, o bloqueada porque su título ya no estaba: puede volver), y como mucho una vez cada 12 h */
  const RENEW_EVERY_MS = 12 * 3600 * 1000;
  function needsRenewal(record, { account = null, now = Date.now() } = {}) {
    if (record?.status !== 'completed') return false;
    if (record.accountKey && account && record.accountKey !== account) return false;
    if (now - (record.renewedAt || 0) < RENEW_EVERY_MS) return false;
    const half = (record.expireDays || 30) * 864e5 / 2;
    return !!record.blocked || !record.expiresAt || record.expiresAt - now < half;
  }

  /* ¿La ve este perfil? Nada de otra cuenta (las que no la guardan, sí); un perfil infantil, las
     suyas y las aptas para niños (kidsAllowed, lo dice el servidor) */
  function visibleTo(record, { account = null, profileId = null, kids = false } = {}) {
    if (record?.accountKey && account && record.accountKey !== account) return false;
    return !kids || (record.profileId != null && record.profileId === profileId) || record.kidsAllowed === true;
  }

  /* "tv:1399:1:2" → { mediaType: 'tv', tmdbId: 1399, season: 1, episode: 2 } */
  function parseKey(key) {
    const [mediaType, tmdbId, season = 0, episode = 0] = String(key || '').split(':');
    return { mediaType, tmdbId: Number(tmdbId) || 0, season: Number(season) || 0, episode: Number(episode) || 0 };
  }

  /* ------------------------------------------------ Descargas inteligentes */

  /* Al pasar de COMPLETED en un episodio descargado (con la función encendida), el siguiente
     (record.nextEpisode, lo da el servidor: también el primero de la temporada siguiente) entra en
     la cola con el mismo audio, calidad e idiomas de subtítulos, y el visto queda marcado para
     borrarse cuando aquel esté listo. Un perfil infantil, solo si la serie es apta. Devuelve null
     (nada que hacer, o ya hecho) o { mark: el id del siguiente, next: su descarga, para enqueue() }.
     viewer: { account, profileId, kids } de quien la ve */
  function smartAction(record, { enabled = true, position = 0, duration = 0, viewer = {} } = {}) {
    const next = record?.nextEpisode;
    if (!enabled || record.kind !== 'episode' || record.status !== 'completed' || !next?.url) return null;
    if (!(duration > 0) || position / duration < COMPLETED) return null;
    if (viewer.kids && record.kidsAllowed !== true) return null;
    const { tmdbId } = parseKey(record.key);
    const key = `tv:${tmdbId}:${next.season}:${next.episode}`;
    const id = idFor(key);
    if (record.deleteWhenReady === id) return null;
    const subtitleLanguages = record.choice?.subtitleLanguages
      || [...new Set([...(record.choice?.subtitles || []).map(subtitle => subtitle.language), ...(record.choice?.pendingSubtitles || [])].filter(Boolean))];
    return {
      mark: id,
      next: {
        kind: 'episode',
        type: record.type,
        title: record.title,
        titleUrl: record.titleUrl,
        images: { ...(record.images || {}), still: null },
        profileId: viewer.profileId ?? null,
        accountKey: viewer.account ?? record.accountKey ?? null,
        kidsAllowed: !!record.kidsAllowed,
        expireDays: record.expireDays || 30,
        caps: record.caps,
        id,
        key,
        tmdbId,
        season: next.season,
        episode: next.episode,
        subtitle: '',
        episodeTitle: next.title || '',
        episodeCode: next.code || '',
        payloadUrl: next.url,
        choice: { audio: record.choice?.audio ?? null, quality: record.choice?.quality ?? null, server: record.choice?.server ?? null, subtitleLanguages },
        progress: { estimate: record.progress?.estimate || 0 },
        smart: true
      }
    };
  }

  /* Las vistas que ya se pueden borrar: marcadas por smartAction y con el siguiente terminado.
     busy: los ids que se están reproduciendo (nunca se borran mientras tanto) */
  function smartRemovals(records, busy = new Set()) {
    const ready = new Set(records.filter(record => record.status === 'completed').map(record => record.id));
    return records
      .filter(record => record.deleteWhenReady && ready.has(record.deleteWhenReady) && !busy.has(record.id))
      .map(record => record.id);
  }

  /* ------------------------------------------------------ Background Fetch */

  /* En Chrome y Edge, los segmentos de una lista HLS los baja el navegador (Background Fetch), también
     con la pestaña cerrada, en tandas de unos BG_BATCH_BYTES: pausar o eliminar pierde como mucho una
     tanda y la notificación es una sola. El service worker guarda cada tanda en OPFS */
  const BG_BATCH_BYTES = 150e6;

  /* Solo listas sin rangos (BYTERANGE: trozos de un mismo archivo) ni URL repetidas: cada respuesta se reconoce por su URL */
  function canBackgroundFetch(medias) {
    const urls = new Set();
    for (const media of medias) {
      for (const segment of media.segments) {
        if (segment.range || urls.has(segment.uri)) return false;
        urls.add(segment.uri);
      }
    }
    return urls.size > 0;
  }

  /* Bytes por segundo de cada pista, para cortar las tandas: los de la variante (o lo estimado para su
     duración) y unos 128 kbps de audio */
  function segmentRates(record) {
    const variant = record?.output?.variant || {};
    const duration = record?.output?.video?.duration || 0;
    const estimated = duration ? (record.progress?.estimate || 0) / duration : 0;
    return { v: (variant.averageBandwidth || variant.bandwidth || 0) / 8 || estimated || TYPICAL_BPS[720] / 8, a: 16000 };
  }

  /* Los segmentos en tandas de hasta `limit` bytes estimados (rates[pista] × duración); cada tanda, al menos uno */
  function bgBatches(tasks, rates, limit = BG_BATCH_BYTES) {
    const batches = [];
    let batch = [];
    let size = 0;
    for (const task of tasks) {
      const bytes = (task.duration || 0) * (rates?.[task.track] || 0);
      if (batch.length && size + bytes > limit) {
        batches.push(batch);
        batch = [];
        size = 0;
      }
      batch.push(task);
      size += bytes;
    }
    if (batch.length) batches.push(batch);
    return batches;
  }

  /* Lo que pesará una tanda, para el progreso mientras la baja el navegador */
  const bgEstimate = (batch, rates) => Math.round(batch.reduce((total, task) => total + (task.duration || 0) * (rates?.[task.track] || 0), 0));

  /* El id de la tanda n de una descarga: único (el de una tanda activa no se puede repetir) y se lee al revés */
  const bgId = (recordId, n, now = Date.now()) => `cf~${recordId}~${n}~${now.toString(36)}`;
  function parseBgId(value) {
    const match = /^cf~([a-z0-9-]+)~(\d+)~[a-z0-9]+$/.exec(String(value || ''));
    return match ? { id: match[1], n: Number(match[2]) } : null;
  }

  /* Lo que el service worker necesita para guardar cada respuesta de una tanda */
  const bgFiles = batch => batch.map(task => ({ url: task.url, path: task.path, track: task.track, encrypted: !!task.encrypted }));

  /* Los segmentos de una descarga que pide una tanda (por sus URL), para guardar cada respuesta en su sitio */
  function bgFilesFor(tasks, urls) {
    const wanted = new Set(urls || []);
    return bgFiles(tasks.filter(task => task.kind === 'segment' && wanted.has(task.url)));
  }

  /* Las tandas del navegador que son de esa descarga (por su id), aunque nadie las tenga apuntadas: la que pidió
     la página al cerrarse, con el worker ya muerto */
  const bgOrphans = (ids, recordId) => (ids || []).filter(id => parseBgId(id)?.id === recordId);

  /* El título de la notificación del navegador: «Bluey · T1:E2» */
  const bgTitle = record => [record.title, record.episodeCode].filter(Boolean).join(' · ');

  /* ------------------------------------------------------ Almacenamiento */

  const DB_NAME = 'cineflix-downloads';
  const DB_VERSION = 1;
  const STORE = 'downloads';
  const ROOT_DIR = 'downloads';

  /* "movie:550" → "movie-550" (el nombre de su carpeta y de /offline/<id>/) */
  const idFor = key => String(key).replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();

  let dbPromise = null;

  /* La base con su almacén. Si existe sin él (quedó vacía), se abre una versión más que lo crea */
  function connect(version) {
    return new Promise((resolveDb, reject) => {
      const request = version ? indexedDB.open(DB_NAME, version) : indexedDB.open(DB_NAME);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
      };
      request.onsuccess = () => resolveDb(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new DOMException('La base de descargas está abierta en otra pestaña con otra versión', 'InvalidStateError'));
    });
  }

  function openDb() {
    dbPromise ??= (async () => {
      /* Sin versión: la que tenga (o la 1, nueva, ya con su almacén) */
      let db = await connect(null);
      if (db.version < DB_VERSION || !db.objectStoreNames.contains(STORE)) {
        const next = Math.max(DB_VERSION, db.version + 1);
        db.close();
        db = await connect(next);
      }
      /* Otra pestaña la cambia, o el navegador la cierra (se borraron los datos del sitio): la próxima petición la abre de nuevo */
      db.onversionchange = () => { db.close(); dbPromise = null; };
      db.onclose = () => { dbPromise = null; };
      return db;
    })().catch(err => { dbPromise = null; throw err; });
    return dbPromise;
  }

  async function store(mode, fn, retry = true) {
    const db = await openDb();
    try {
      return await new Promise((resolveTx, reject) => {
        const tx = db.transaction(STORE, mode);
        const result = fn(tx.objectStore(STORE));
        /* Lo que pide una petición (get, getAll): su resultado, también cuando es undefined (no existe) */
        tx.oncomplete = () => resolveTx(typeof IDBRequest !== 'undefined' && result instanceof IDBRequest ? result.result : result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } catch (err) {
      /* Una conexión que se está cerrando o una base sin su almacén: se abre de nuevo una vez */
      if (!retry || !['InvalidStateError', 'NotFoundError'].includes(err?.name)) throw err;
      dbPromise = null;
      try { db.close(); } catch (e) { /* ya estaba cerrada */ }
      return store(mode, fn, false);
    }
  }

  const records = {
    get: id => store('readonly', s => s.get(id)),
    all: () => store('readonly', s => s.getAll()),
    put: record => store('readwrite', s => s.put({ ...record, updatedAt: Date.now() })),
    remove: id => store('readwrite', s => s.delete(id)),
    clear: () => store('readwrite', s => s.clear()),
    /* Leer y escribir en la misma transacción, para que nadie la cambie en medio (el service worker y el
       worker): change(record) devuelve la nueva o null. Resuelve con lo escrito */
    update: (id, change) => store('readwrite', s => {
      const out = { value: null };
      const request = s.get(id);
      request.onsuccess = () => {
        const next = request.result ? change(request.result) : null;
        if (next) {
          out.value = { ...next, updatedAt: Date.now() };
          s.put(out.value);
        }
      };
      return out;
    }).then(out => out.value)
  };

  async function folder(id, create = false) {
    const rootDir = await navigator.storage.getDirectory();
    const base = await rootDir.getDirectoryHandle(ROOT_DIR, { create });
    return base.getDirectoryHandle(id, { create });
  }

  /* Los archivos ya bajados de una descarga ("v/000001", "k/v0"…): cada uno está entero (createWritable no
     deja nada a medias y los .part que dejó el camino de Safari se borran). El temporal de un createWritable
     abierto (.crswap, del service worker que guarda una tanda) no cuenta, ni lo que desaparece al mirarlo */
  async function existingFiles(dir) {
    const have = new Set();
    for (const sub of ['v', 'a', 'k', 'm']) {
      let subdir;
      try { subdir = await dir.getDirectoryHandle(sub); } catch (err) { continue; }
      const leftovers = [];
      for await (const [name, handle] of subdir.entries()) {
        if (isPart(name)) leftovers.push(name);
        else if (handle.kind === 'file' && !/\.crswap$/.test(name) && (await handle.getFile().catch(() => null))?.size > 0) have.add(`${sub}/${name}`);
      }
      for (const name of leftovers) await subdir.removeEntry(name).catch(() => {});
    }
    return have;
  }

  /* Lo que ocupa una carpeta entera en el disco */
  async function folderSize(dir) {
    let total = 0;
    for await (const [, handle] of dir.entries()) total += handle.kind === 'file' ? (await handle.getFile()).size : await folderSize(handle);
    return total;
  }

  async function removeFolder(id) {
    try {
      const rootDir = await navigator.storage.getDirectory();
      const base = await rootDir.getDirectoryHandle(ROOT_DIR);
      await base.removeEntry(id, { recursive: true });
    } catch (e) { /* no existía */ }
  }

  /* Lo que el navegador necesita para descargar: OPFS, Worker, IndexedDB, Web Locks y BroadcastChannel; y,
     en la página, MediaSource o ManagedMediaSource para verlo (en iPhone, desde iOS 17.1) */
  const playsHls = () => typeof window === 'undefined' || typeof window.MediaSource !== 'undefined' || typeof window.ManagedMediaSource !== 'undefined';
  const supported = () => typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory && typeof Worker !== 'undefined'
    && typeof indexedDB !== 'undefined' && !!navigator.locks && typeof BroadcastChannel !== 'undefined' && playsHls();

  /* Un archivo a medias del camino de Safari (acceso síncrono y renombrado al terminar) */
  const isPart = name => /\.part$/.test(String(name || ''));

  /* Opciones de prueba, escondidas, en localStorage['cf.downloads.compat']: 'safari' fuerza en otro navegador lo que
     hace Safari sin createWritable ni OPFS en el service worker (escribir con acceso síncrono y leer OPFS desde la
     página); 'bg-small', tandas de Background Fetch de 8 MB, para ver varias con un episodio corto */
  function compatFrom(value) {
    if (value === 'safari') return { syncWrites: true, directRead: true };
    if (value === 'bg-small') return { bgBatchBytes: 8e6 };
    return {};
  }
  function compat() {
    try { return compatFrom(typeof localStorage !== 'undefined' ? localStorage.getItem('cf.downloads.compat') : null); } catch (e) { return {}; }
  }

  const api = {
    DownloadError, attributes, effectiveHeight, isMaster, parseMaster, parseMedia, normalizeLanguage, baseOf,
    pickVariant, qualities, pickAudio, files, offlineUrl, rewriteMedia, buildMaster, hlsTasks, sniff, validate, estimateBytes,
    withParams, fetchExtras, reportBody,
    BG_BATCH_BYTES, canBackgroundFetch, segmentRates, bgBatches, bgEstimate, bgId, parseBgId, bgFiles, bgFilesFor, bgOrphans, bgTitle, existingFiles, folderSize,
    COMPLETED, nextEpisodes, utcDay, subtitlesFor, splitSubtitles, missingSubtitles, parseKey, smartAction, smartRemovals, expired, needsRenewal, visibleTo,
    idFor, openDb, records, folder, removeFolder, supported, isPart, compat, compatFrom, CHANNEL: 'cineflix-downloads', LOCK: 'cineflix-downloads', SEARCH_LOCK: 'cineflix-source-search'
  };

  root.CFDownloadCore = api;
  if (root.CF) root.CF.downloadCore = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
