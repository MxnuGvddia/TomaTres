/* ==========================================================================
   CineFlix · Cloudflare Turnstile (CF.turnstile)
   - Comprueba que es una persona quien inicia sesión, crea una cuenta, busca
     fuentes, habla con Aladdín… (App\Enums\TurnstileAction). window.CF_TURNSTILE
     (partials/scripts) trae la clave pública y dónde se pide; sin él no se pide nada.
   - Los formularios y el reproductor montan su widget (mount). Lo demás manda su
     petición sin token y, si el servidor la frena (403 con X-Turnstile-Action),
     guard() consigue uno con un widget de paso y la repite.
   - El script de Cloudflare se carga una vez por pestaña y cada widget se monta
     a mano (render=explicit): con wire:navigate la página no se recarga, así
     que cada página lo monta en su init y lo quita al salir (remove()).
   - Un token vale una sola vez: token() entrega uno sin usar y, si ya se dio
     el anterior, reinicia el widget para conseguir otro.
   ========================================================================== */
(function () {
  const t = (text, params) => window.CF.t(text, params);
  const SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  /* Sin token ni desafío a la vista en este tiempo, se da por fallido (la red, un bloqueador) */
  const WAIT_MS = 30000;

  const settings = () => window.CF_TURNSTILE || null;
  const enabled = action => !!settings()?.siteKey && (settings().actions || []).includes(action);
  /* Los idiomas del sitio, como los nombra Turnstile */
  const language = () => ({ pt: 'pt-br' })[CF.locale] || CF.locale || 'auto';
  const failure = code => Object.assign(new Error(`Turnstile: ${code}`), { code: String(code) });

  /* Un widget en container para la acción dada. onInteractive(true/false): Cloudflare pide (o deja de
     pedir) un clic; el widget solo se ve entonces (appearance: interaction-only). hideWhenDone: con el
     token, container se oculta (hidden) hasta el próximo desafío. Tras el clic, Cloudflare deja a la vista
     su «¡Operación exitosa!»: en el reproductor se quedaba encima del video (nov/2026) */
  function mount(container, { action, onInteractive = () => {}, hideWhenDone = false } = {}) {
    let id = null;
    let fresh = null;       /* el token que aún no se entregó */
    let used = false;       /* ya se entregó uno: el siguiente necesita otro desafío */
    let failed = false;     /* el último desafío falló: el siguiente token() lo reintenta */
    let interactive = false;
    let removed = false;
    let rendering = null;
    const waiters = new Set();

    const rejectAll = err => { waiters.forEach(waiter => waiter.reject(err)); waiters.clear(); };
    const take = () => { const token = fresh; fresh = null; used = true; return token; };
    /* A la vista para un desafío; oculto con su token (hideWhenDone) */
    const show = visible => { if (hideWhenDone && container) container.hidden = !visible; };
    const restart = () => {
      used = false;
      failed = false;
      show(true);
      try { window.turnstile.reset(id); } catch (err) { rejectAll(failure('reset')); }
    };

    const render = () => (rendering ??= CF.util.loadScript(SCRIPT).then(() => {
      if (removed) return;
      if (!window.turnstile || !container?.isConnected) throw failure('script');
      id = window.turnstile.render(container, {
        sitekey: settings().siteKey,
        action,
        theme: 'dark',
        size: 'flexible',
        appearance: 'interaction-only',
        language: language(),
        /* Un token caducado (a los 300 s) no se renueva solo: lo hace el próximo token(), y así nunca sale un
           desafío mientras se ve el video */
        'refresh-expired': 'never',
        callback: token => {
          fresh = token;
          failed = false;
          show(false);
          const [waiter] = waiters;
          if (!waiter) return;
          waiters.delete(waiter);
          waiter.resolve(take());
          if (waiters.size) restart();
        },
        'expired-callback': () => { fresh = null; used = true; },
        'error-callback': code => { fresh = null; failed = true; rejectAll(failure(code || 'error')); return true; },
        'unsupported-callback': () => { failed = true; rejectAll(failure('unsupported')); },
        'before-interactive-callback': () => { interactive = true; container.classList.add('is-interactive'); onInteractive(true); },
        'after-interactive-callback': () => { interactive = false; container.classList.remove('is-interactive'); onInteractive(false); }
      });
    }).catch(err => {
      /* Sin el script (red, bloqueador): el próximo token() vuelve a intentarlo */
      rendering = null;
      rejectAll(err?.code ? err : failure('script'));
    }));

    /* Un token sin usar: el que ya hay o el del próximo desafío */
    function token() {
      if (removed) return Promise.reject(failure('removed'));
      if (fresh) return Promise.resolve(take());
      return new Promise((resolve, reject) => {
        const waiter = {
          resolve: value => { clearTimeout(waiter.timer); resolve(value); },
          reject: err => { clearTimeout(waiter.timer); reject(err); }
        };
        /* Mientras Cloudflare pide un clic se espera a la persona, sin plazo */
        const expire = () => {
          if (!waiters.has(waiter)) return;
          if (interactive) { waiter.timer = setTimeout(expire, WAIT_MS); return; }
          waiters.delete(waiter);
          /* El próximo token() empieza otro desafío en lugar de esperar a este */
          failed = true;
          waiter.reject(failure('timeout'));
        };
        waiter.timer = setTimeout(expire, WAIT_MS);
        waiters.add(waiter);
        if (id === null) render();
        else if (used || failed) restart();
      });
    }

    /* Quitar el widget (al salir de la página): sus esperas fallan con «removed» */
    function remove() {
      if (removed) return;
      removed = true;
      fresh = null;
      rejectAll(failure('removed'));
      if (id !== null) { try { window.turnstile.remove(id); } catch (err) { /* ya no estaba */ } }
      id = null;
      container?.classList.remove('is-interactive');
    }

    show(true);
    render();
    return { token, ready: () => !!fresh, remove };
  }

  /* ------------------------------------------- Cuando el servidor lo pide */
  const HEADER = 'X-Turnstile-Token';
  /* La respuesta pide Turnstile: un 403 con la acción en X-Turnstile-Action (App\Http\Middleware\VerifyTurnstile) */
  const askedFor = res => (res?.status === 403 ? res.headers.get('X-Turnstile-Action') : null);

  /* Un token para action con un widget de paso al pie de la página: solo se ve, con su aviso, si Cloudflare
     pide un clic. Se quita al terminar y al navegar a otra página */
  async function solve(action) {
    const dock = document.createElement('div');
    dock.className = 'turnstile-dock';
    dock.setAttribute('role', 'dialog');
    dock.setAttribute('aria-live', 'polite');
    const text = document.createElement('p');
    text.className = 'turnstile-dock__text';
    text.textContent = t('Confirma que eres una persona para continuar.');
    const box = document.createElement('div');
    dock.append(text, box);
    document.body.appendChild(dock);
    const human = mount(box, { action, onInteractive: on => dock.classList.toggle('is-open', on) });
    const leave = () => human.remove();
    document.addEventListener('livewire:navigating', leave, { once: true });
    try {
      return await human.token();
    } finally {
      document.removeEventListener('livewire:navigating', leave);
      human.remove();
      dock.remove();
    }
  }

  /* Una petición que el servidor puede frenar con Turnstile: send(cabeceras) la hace. Si llega el 403, se
     consigue un token de esa acción y se repite una vez con él; con el permiso que deja, lo que venga
     después pasa sin otro. Las que llegan mientras otra de la misma acción lo consigue esperan a esa y
     prueban antes sin token. Si no hay token (sin red, un bloqueador), devuelve el 403 tal cual.
     onVerifying(true/false): mientras se consigue el token (para decir «Verificando que no eres un robot…»,
     como el diálogo de descarga) */
  const solving = {};
  async function guard(send, { onVerifying = () => {} } = {}) {
    const res = await send({});
    const action = askedFor(res);
    if (!action || !settings()?.siteKey) return res;
    onVerifying(true);
    try {
      if (solving[action]) {
        await solving[action].catch(() => {});
        const again = await send({});
        if (!askedFor(again)) return again;
      }
      const attempt = solve(action).then(token => { onVerifying(false); return send({ [HEADER]: token }); });
      solving[action] = attempt;
      try {
        return await attempt;
      } catch (err) {
        if (err?.code !== 'removed') console.warn('[turnstile] sin token para', action, err?.code || err);
        return res;
      } finally {
        if (solving[action] === attempt) delete solving[action];
      }
    } finally {
      onVerifying(false);
    }
  }

  window.CF = window.CF || {};
  CF.turnstile = { enabled, mount, guard, HEADER };
})();
