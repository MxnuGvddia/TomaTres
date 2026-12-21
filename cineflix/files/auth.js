/* ==========================================================================
   CineFlix · Acceso (login / registro) y selector de perfiles
   ========================================================================== */

/* Cloudflare Turnstile en un formulario: un widget con la acción dada (use) en box; cambiar de acción monta
   otro y se quita al salir de la página. Su token va en el campo oculto que el widget escribe en el
   formulario. submit(e) frena el envío mientras no hay token y lo envía en cuanto llega (una sola espera) */
function humanForm(ctx, form, box) {
  const t = (text, params) => window.CF.t(text, params);
  let human = null, action = null, waiting = false;
  const errorEl = () => form.querySelector('.auth__turnstile-error');
  ctx.cleanup(() => { human?.remove(); human = null; });
  return {
    use(next) {
      if (!box || action === next) return;
      human?.remove();
      human = null;
      action = next;
      if (CF.turnstile?.enabled(next)) human = CF.turnstile.mount(box, { action: next });
    },
    submit(e) {
      if (!human || human.ready()) return;
      e.preventDefault();
      if (waiting) return;
      waiting = true;
      if (errorEl()) errorEl().textContent = '';
      human.token().then(() => form.submit()).catch(err => {
        waiting = false;
        form.querySelector('[type="submit"]')?.classList.remove('is-loading');
        if (errorEl() && err?.code !== 'removed') errorEl().textContent = t('No pudimos completar la verificación de seguridad. Inténtalo de nuevo.');
      });
    }
  };
}

/* ======================= LOGIN / REGISTRO ======================= */
CF.page('login', {
  init(ctx) {
    const t = (text, params) => window.CF.t(text, params);
    const { $, $$, reduced } = CF.util;
    const ui = CF.ui;

    /* Recuperar la contraseña (la misma página «login»): cada envío manda un correo, con Turnstile */
    const forgot = $('#forgotForm');
    if (forgot) {
      const human = humanForm(ctx, forgot, $('#authTurnstile'));
      human.use('password');
      ctx.on(forgot, 'submit', e => { forgot.querySelector('[type="submit"]')?.classList.add('is-loading'); human.submit(e); });
      return;
    }

    const form = $('#authForm');
    const seg = $('#authSeg');
    if (!form || !seg) return;

    /* La X vuelve a la última página del sitio visitada en esta pestaña */
    const back = CF.returnPoint?.();
    if (back) $('#authClose')?.setAttribute('href', back);

    /* Cloudflare Turnstile con la acción del modo («login» o «register») */
    const human = humanForm(ctx, form, $('#authTurnstile'));

    const setMode = mode => {
      const reg = mode === 'register';
      $$('button', seg).forEach(b => { const on = b.dataset.mode === mode; b.classList.toggle('is-active', on); b.setAttribute('aria-selected', on); });
      ui.indicator(seg, 'button.is-active', '.seg__ind');
      form.action = $(`[data-mode="${mode}"]`, seg).dataset.action;
      $('#modeInput').value = mode;
      $('#nameField').hidden = !reg;
      $('#loginRow').hidden = reg;
      $('#authTitle').textContent = reg ? t('Crea tu cuenta') : t('Bienvenido de nuevo');
      $('#authSub').textContent = reg ? t('Únete gratis y arma tu lista de películas y series.') : t('Inicia sesión para seguir viendo tus historias favoritas.');
      $('#submitLabel').textContent = reg ? t('Crear cuenta') : t('Iniciar sesión');
      $('#pass').autocomplete = reg ? 'new-password' : 'current-password';
      $('#pass').placeholder = reg ? t('Mínimo 8 caracteres, con letras y números') : t('Tu contraseña');
      seg.dataset.mode = mode;
      human.use(mode);
    };
    ctx.on(seg, 'click', e => { const b = e.target.closest('[data-mode]'); if (b) setMode(b.dataset.mode); });
    setMode(seg.dataset.mode || 'login');
    ctx.on(window, 'resize', () => ui.indicator(seg, 'button.is-active', '.seg__ind'));

    ctx.on($('#togglePass'), 'click', e => {
      const inp = $('#pass');
      const show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      e.currentTarget.innerHTML = `<i class="ph ${show ? 'ph-eye-slash' : 'ph-eye'}"></i>`;
      e.currentTarget.setAttribute('aria-label', show ? t('Ocultar contraseña') : t('Mostrar contraseña'));
    });

    /* Validación rápida en el navegador; la definitiva la hace el FormRequest */
    ctx.on(form, 'submit', e => {
      const email = $('#email'), pass = $('#pass'), name = $('#name');
      const reg = $('#modeInput').value === 'register';
      const okEmail = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.value.trim());
      const okPass = reg ? pass.value.length >= 8 : pass.value.length > 0;
      const okName = !reg || name.value.trim().length > 0;
      email.classList.toggle('is-invalid', !okEmail);
      pass.classList.toggle('is-invalid', !okPass);
      name.classList.toggle('is-invalid', !okName);
      $('#emailErr').textContent = okEmail ? '' : t('Ingresa un correo válido.');
      $('#passErr').textContent = okPass ? '' : (reg ? t('La contraseña debe tener al menos 8 caracteres.') : t('Escribe tu contraseña.'));
      if (!okEmail || !okPass || !okName) {
        e.preventDefault();
        if (window.gsap) gsap.fromTo('#authCard', { x: -8 }, { x: 0, duration: 0.5, ease: 'elastic.out(1, 0.3)' });
        return;
      }
      $('#submitBtn').classList.add('is-loading');
      human.submit(e);
    });
    $$('.input', form).forEach(i => ctx.on(i, 'input', () => i.classList.remove('is-invalid')));

    if (window.gsap && !reduced) {
      gsap.from('#authCard', { y: 40, opacity: 0, duration: 0.9, ease: 'power3.out' });
      gsap.from('#authCard > *', { y: 16, opacity: 0, duration: 0.6, stagger: 0.05, delay: 0.2, ease: 'power3.out' });
    }
  }
});

/* ======================= PERFILES ======================= */
CF.page('profiles', {
  init(ctx) {
    const t = (text, params) => window.CF.t(text, params);
    const { $, $$, reduced } = CF.util;
    const ui = CF.ui;
    const pageEl = $('#profilesPage');
    const grid = $('#profilesGrid');
    const form = $('#profileForm');
    if (!pageEl || !grid || !form) return;
    let managing = pageEl.dataset.managing === '1';

    const renderManaging = () => {
      pageEl.classList.toggle('is-managing', managing);
      $('#profilesTitle').textContent = managing ? t('Administrar perfiles') : t('¿Quién está viendo?');
      $('#profilesSub').textContent = managing ? t('Toca un perfil para editarlo') : t('Elige tu perfil para continuar');
      $('#manageBtn span').textContent = managing ? t('Listo') : t('Administrar perfiles');
    };
    ctx.on($('#manageBtn'), 'click', () => { managing = !managing; renderManaging(); });

    /* Editor */
    let color = 'violet', icon = 'ph-planet';
    const preview = () => {
      const swatch = $(`#pfColors [data-color="${color}"]`);
      $('#pfPreview').style.setProperty('--av', swatch?.dataset.gradient || '');
      $('#pfPreview').innerHTML = `<i class="ph-fill ${icon}"></i>`;
      $('#pfColor').value = color;
      $('#pfIcon').value = icon;
      $$('#pfColors .swatch').forEach(s => s.classList.toggle('is-active', s.dataset.color === color));
      $$('#pfIcons button').forEach(b => b.classList.toggle('is-active', b.dataset.icon === icon));
    };
    ctx.on($('#pfColors'), 'click', e => { const s = e.target.closest('[data-color]'); if (s) { color = s.dataset.color; preview(); } });
    ctx.on($('#pfIcons'), 'click', e => { const b = e.target.closest('[data-icon]'); if (b) { icon = b.dataset.icon; preview(); } });

    const pick = list => list[Math.floor(Math.random() * list.length)];
    const openEditor = tile => {
      const d = tile?.dataset || {};
      const colors = $$('#pfColors [data-color]').map(s => s.dataset.color);
      const icons = $$('#pfIcons [data-icon]').map(b => b.dataset.icon);
      color = d.color || pick(colors);
      icon = d.icon || pick(icons);
      $('#sheetTitle').textContent = tile ? t('Editar perfil') : t('Agregar perfil');
      form.action = tile ? d.update : $('[data-add]').dataset.store;
      $('#pfMethod').value = tile ? 'PUT' : 'POST';
      $('#pfName').value = d.name || '';
      $('#pfKids').checked = d.kids === '1';
      $('#pfAutoplay').checked = tile ? d.autoplay === '1' : true;
      // A new profile starts with the subtitles of the language of the page
      $('#pfLanguage').value = tile ? (d.language || '') : ($('#pfLanguage').dataset.default || $('#pfLanguage option:nth-child(2)')?.value || '');
      const del = $('#pfDelete');
      del.hidden = !tile || !d.destroy;
      if (tile && d.destroy) $('#deleteProfileForm').action = d.destroy;
      preview();
      ui.sheet.open('profileSheet');
    };

    ctx.on(grid, 'click', e => {
      if (e.target.closest('[data-add]')) { e.preventDefault(); return openEditor(null); }
      const tile = e.target.closest('[data-profile]');
      if (!tile) return;
      if (managing) { e.preventDefault(); return openEditor(tile); }
      if (window.gsap && !reduced) {
        e.preventDefault();
        const others = $$('.profile-tile', grid).filter(x => x !== tile);
        const avatar = $('.avatar', tile);
        const scale = 1.25;
        /* Las demás tarjetas conservan su hueco: la elegida viaja al centro del área visible (sin la barra de scroll).
           El avatar crece hacia arriba para no tapar el nombre, y el conjunto se centra con ese crecimiento */
        const box = tile.getBoundingClientRect();
        const growth = (scale - 1) * avatar.offsetHeight;
        const { clientWidth, clientHeight } = document.documentElement;
        gsap.to(others, { opacity: 0, scale: 0.8, duration: 0.35, stagger: 0.03 });
        gsap.to('#profilesTitle, #profilesSub, .profiles-actions', { opacity: 0, y: -10, duration: 0.3 });
        gsap.to(tile, { x: `+=${clientWidth / 2 - (box.left + box.width / 2)}`, y: `+=${clientHeight / 2 - (box.top + box.height / 2) + growth / 2}`, color: '#fff', duration: 0.6, ease: 'power3.inOut', overwrite: 'auto' });
        /* Sin la transición de CSS, que frena la escala de GSAP */
        gsap.set(avatar, { transition: 'none', transformOrigin: '50% 100%' });
        gsap.to(avatar, { scale, y: 0, duration: 0.6, ease: 'power3.inOut', boxShadow: '0 0 0 4px #07060B, 0 0 0 7px #A855F7, 0 0 80px rgba(168,85,247,.7)' });
        ctx.timeout(() => tile.closest('form').submit(), 600);
      }
    });

    ctx.on($('#deleteProfileForm'), 'submit', e => {
      if (!confirm(t('¿Eliminar este perfil? Se perderán su lista y su progreso.'))) e.preventDefault();
    });
    ctx.on(form, 'submit', e => {
      if (!$('#pfName').value.trim()) { e.preventDefault(); $('#pfName').classList.add('is-invalid'); $('#pfName').focus(); }
    });

    renderManaging();
    if (window.gsap && !reduced) {
      gsap.from('#profilesTitle, #profilesSub', { y: 20, opacity: 0, duration: 0.8, stagger: 0.1, ease: 'power3.out' });
      gsap.from('.profile-tile', { y: 30, opacity: 0, scale: 0.85, duration: 0.7, stagger: 0.08, delay: 0.2, ease: 'back.out(1.6)' });
    }
  }
});
