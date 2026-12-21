/* ==========================================================================
   CineFlix · Estado del perfil y llamadas al backend (CF.http, CF.library, CF.recent)
   Mi lista, recordatorios, personas seguidas y progreso viven en la base de
   datos, por perfil. Los invitados también tienen Mi lista y Continuar viendo:
   el servidor los guarda para su navegador (cookie). El estado inicial llega en
   window.CF_STATE, que el servidor vuelve a emitir en cada navegación (wire:navigate).
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  const t = (text, params) => window.CF.t(text, params);
  const routes = () => window.CF_ROUTES || {};
  const state = () => window.CF_STATE || {};
  const token = () => document.querySelector('meta[name="csrf-token"]')?.content || '';

  const sets = { list: new Set(), reminders: new Set(), follows: new Set() };

  function reload() {
    const s = state();
    sets.list = new Set(s.list || []);
    sets.reminders = new Set(s.reminders || []);
    sets.follows = new Set((s.follows || []).map(String));
  }
  reload();

  class HttpError extends Error {
    constructor(status, payload) {
      super(payload?.message || `HTTP ${status}`);
      this.status = status;
      this.payload = payload;
    }
  }

  /* El reproductor de /embed en otro sitio no tiene la sesión (el navegador no manda sus cookies dentro
     del iframe): su token firmado la sustituye en cada petición (App\Services\Embed\EmbedSession) */
  const embedHeaders = () => (window.CF_EMBED?.token ? { 'X-Embed-Token': window.CF_EMBED.token } : {});
  CF.embedHeaders = embedHeaders;

  /* Si el servidor la frena con Turnstile (Mi lista de un invitado nuevo, recordatorios, Party,
     subtítulos…), CF.turnstile.guard consigue un token y la repite; nunca al salir de la página (keepalive) */
  async function request(method, url, data, options = {}) {
    const send = extra => fetch(url, {
      method,
      credentials: 'same-origin',
      keepalive: !!options.keepalive,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-CSRF-TOKEN': token(),
        'X-Requested-With': 'XMLHttpRequest',
        ...embedHeaders(),
        ...extra
      },
      body: data ? JSON.stringify(data) : undefined
    });
    const res = await (CF.turnstile && !options.keepalive ? CF.turnstile.guard(send) : send({}));
    const payload = await res.json().catch(() => null);
    if (res.status === 409 && payload?.redirect) {
      CF.navigate(`${payload.redirect}?next=${encodeURIComponent(location.pathname + location.search)}`);
    }
    if (!res.ok) throw new HttpError(res.status, payload);
    return payload;
  }

  const emit = (type, detail = {}) => window.dispatchEvent(new CustomEvent('cf:store', { detail: { type, ...detail } }));
  const splitKey = key => { const [media_type, id] = String(key).split(':'); return { media_type, tmdb_id: Number(id) }; };
  const here = () => encodeURIComponent(location.pathname + location.search);

  /* Recordatorios y personas seguidas necesitan cuenta: a los invitados se les invita a entrar */
  function requireAccount(message) {
    if (state().authenticated) return true;
    CF.ui?.toast(message, 'ph-sign-in', { label: t('Iniciar sesión'), href: `${routes().login}?next=${here()}` });
    return false;
  }

  function fail(err) {
    if (err?.status === 401) return requireAccount(t('Inicia sesión para continuar'));
    CF.ui?.toast(err?.payload?.message || t('No pudimos completar la acción. Inténtalo de nuevo.'), 'ph-warning-circle');
    return null;
  }

  async function toggle(set, url, key, payload, type) {
    try {
      const res = await request('POST', url, payload);
      res.on ? sets[set].add(key) : sets[set].delete(key);
      emit(type, { id: key, on: res.on });
      return res;
    } catch (err) {
      return fail(err);
    }
  }

  CF.http = {
    request,
    get: url => fetch(url, { credentials: 'same-origin', headers: { 'X-Requested-With': 'XMLHttpRequest' } }),
    json: async url => {
      const res = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      const payload = await res.json().catch(() => null);
      if (!res.ok) throw new HttpError(res.status, payload);
      return payload;
    },
    token
  };

  CF.library = {
    reload,
    get state() { return state(); },
    hasList: key => sets.list.has(key),
    hasReminder: key => sets.reminders.has(key),
    follows: id => sets.follows.has(String(id)),

    toggleList(key) {
      return toggle('list', routes().toggleList, key, splitKey(key), 'list');
    },
    toggleReminder(key) {
      if (!requireAccount(t('Inicia sesión para activar recordatorios'))) return Promise.resolve(null);
      return toggle('reminders', routes().toggleReminder, key, splitKey(key), 'reminder');
    },
    toggleFollow(id) {
      if (!requireAccount(t('Inicia sesión para seguir a tus personas favoritas'))) return Promise.resolve(null);
      return toggle('follows', routes().toggleFollow, String(id), { person_id: Number(id) }, 'follow');
    },
    async dismissProgress(key) {
      try {
        await request('DELETE', routes().progress, splitKey(key));
        emit('progress', { id: key, removed: true });
        return true;
      } catch (err) {
        return fail(err);
      }
    },
    /* «Marcar como visto» de un episodio ("1399:1:2"): cuenta para Continuar viendo y el siguiente episodio */
    async setEpisodeWatched(key, watched) {
      const [tmdbId, season, episode] = String(key).split(':').map(Number);
      try {
        const res = await request(watched ? 'POST' : 'DELETE', routes().episodeWatched, { tmdb_id: tmdbId, season, episode });
        emit('watched', { id: key, watched: res.watched });
        return res;
      } catch (err) {
        return fail(err);
      }
    }
  };

  /* Búsquedas recientes: preferencia local de este navegador */
  const RECENT_KEY = 'cf.recent';
  const readRecent = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch (e) { return []; } };
  const writeRecent = list => { try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch (e) { /* almacenamiento no disponible */ } };

  CF.recent = {
    all: readRecent,
    add(q) {
      q = String(q || '').trim();
      if (q.length < 2) return;
      writeRecent([q, ...readRecent().filter(x => x.toLowerCase() !== q.toLowerCase())].slice(0, 8));
    },
    remove(q) { writeRecent(readRecent().filter(x => x !== q)); },
    clear() { writeRecent([]); }
  };

  /* Navegación SPA (Livewire) con respaldo a una carga normal. Un enlace a otro idioma
     (p. ej. una tarjeta vieja de Aladdín) recarga la página: cambian <html lang>, los textos y Aladdín */
  CF.navigate = url => {
    if (CF.localeOf && CF.localeOf(url) !== CF.locale) return location.assign(url);
    return window.Livewire?.navigate ? window.Livewire.navigate(url) : (location.href = url);
  };
})();
