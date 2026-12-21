/* ==========================================================================
   CineFlix · Reporte y feedback (CF.feedback)
   - El botón del menú del perfil y el del pie ([data-feedback]) abren el modal
     (partials/feedback); el del reproductor lo abre con CF.feedback.open() y
     le pasa lo que se ve: título, episodio, servidor, segundo, audio…
   - Tres pasos: la categoría, una de sus opciones («Otros» al final) y el
     texto. Con «Otros» (la categoría, que va directo al texto, o la opción)
     el texto es obligatorio; si no, opcional. Una opción con consejo
     (data-tip: «No da imagen» sugiere otro navegador) lo enseña sobre el texto.
   - «Sugerencias» es un enlace a su página (wire:navigate): la navegación
     cierra el modal (core/ui.js).
   - Se envía con CF.http.request: si Cloudflare Turnstile lo frena, consigue
     un token y lo repite. Llega a Sistema → Feedback.
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  const t = (text, params) => window.CF.t(text, params);
  const OTHER = 'other';

  /* Lo que se envía con el reporte: de dónde viene y, desde el reproductor, lo que se ve */
  let origin = { source: 'site', about: null, summary: '' };
  let picked = { category: null, option: null };
  let history = [];
  let sending = false;

  const sheet = () => document.getElementById('feedbackSheet');
  const $ = (selector, root = sheet()) => root?.querySelector(selector) || null;
  const $$ = (selector, root = sheet()) => Array.from(root?.querySelectorAll(selector) || []);
  const needsText = () => picked.category === OTHER || picked.option === OTHER;
  const categoryLabel = code => $(`[data-feedback-category="${code}"] span`)?.textContent.trim() || '';
  const optionLabel = (category, option) => $(`[data-feedback-options="${category}"] [data-feedback-option="${option}"] span`)?.textContent.trim() || '';
  const optionTip = (category, option) => $(`[data-feedback-options="${category}"] [data-feedback-option="${option}"]`)?.dataset.tip || '';

  function show(step, { remember = true } = {}) {
    const root = sheet();
    if (!root) return;
    const current = root.dataset.step;
    if (remember && current && current !== step) history.push(current);
    root.dataset.step = step;

    $$('[data-feedback-step]').forEach(section => {
      const options = section.dataset.feedbackOptions;
      section.hidden = section.dataset.feedbackStep !== step || (options !== undefined && options !== picked.category);
    });

    const heading = $('[data-feedback-heading]');
    if (heading) heading.textContent = step === 'categories' || step === 'done' || !picked.category ? heading.dataset.default : categoryLabel(picked.category);
    $$('[data-feedback-back]').forEach(button => { button.hidden = step === 'categories' || step === 'done'; });
    $('[data-feedback-foot]').hidden = step !== 'details';
    $('[data-feedback-done-foot]').hidden = step !== 'done';
    $('[data-feedback-about]').hidden = !origin.summary || step === 'done';

    if (step === 'details') prepareDetails();

    /* El foco, en lo primero del paso (lectores de pantalla y teclado) */
    const visible = $$('[data-feedback-step]').find(section => !section.hidden);
    const first = step === 'details' ? $('#feedbackDetails') : step === 'done' ? $('[data-feedback-done-foot] button') : visible?.querySelector('button');
    setTimeout(() => first?.focus({ preventScroll: true }), 30);
    const body = $('.sheet__body');
    if (body) body.scrollTop = 0;
  }

  function prepareDetails() {
    const required = needsText();
    const field = $('#feedbackDetails');
    const label = $('[data-feedback-label]');
    $('[data-feedback-picked]').textContent = picked.category === OTHER
      ? categoryLabel(OTHER)
      : `${categoryLabel(picked.category)} · ${optionLabel(picked.category, picked.option)}`;
    const tip = $('[data-feedback-tip]');
    const advice = optionTip(picked.category, picked.option);
    if (tip) {
      tip.querySelector('span').textContent = advice;
      tip.hidden = !advice;
    }
    label.textContent = required ? label.dataset.required : label.dataset.optional;
    field.required = required;
    field.placeholder = required ? field.dataset.requiredPlaceholder : field.dataset.optionalPlaceholder;
    error('');
    count();
  }

  function count() {
    const field = $('#feedbackDetails');
    const counter = $('[data-feedback-count]');
    if (field && counter) counter.textContent = `${field.value.length} / ${field.maxLength}`;
  }

  function error(message) {
    const box = $('[data-feedback-error]');
    if (!box) return;
    box.textContent = message;
    box.hidden = !message;
  }

  function reset() {
    picked = { category: null, option: null };
    history = [];
    sending = false;
    const root = sheet();
    if (!root) return;
    delete root.dataset.step;
    const field = $('#feedbackDetails');
    if (field) field.value = '';
    busy(false);
    const about = $('[data-feedback-about] span');
    if (about) about.textContent = origin.summary;
  }

  function busy(on) {
    const button = $('[data-feedback-submit]');
    if (!button) return;
    button.disabled = on;
    button.classList.toggle('is-loading', on);
  }

  /* source: 'site' o 'player'; about: lo que se ve (StoreFeedbackRequest); summary: el texto que lo resume */
  function open({ source = 'site', about = null, summary = '' } = {}) {
    if (!sheet()) return;
    origin = { source, about, summary };
    reset();
    show('categories', { remember: false });
    CF.ui.sheet.open('feedbackSheet');
  }

  function back() {
    const previous = history.pop();
    if (!previous) return;
    if (previous === 'categories') picked = { category: null, option: null };
    else if (previous === 'options') picked.option = null;
    show(previous, { remember: false });
  }

  async function send() {
    if (sending) return;
    const field = $('#feedbackDetails');
    const details = field.value.trim();
    const min = Number(field.dataset.min) || 0;
    if (needsText() && details.length < min) {
      error(details ? t('Escribe al menos :min caracteres.', { min }) : t('Cuéntanos qué pasa para que podamos revisarlo.'));
      field.focus();
      return;
    }

    sending = true;
    busy(true);
    error('');
    try {
      await CF.http.request('POST', window.CF_ROUTES.feedback, {
        category: picked.category,
        option: picked.category === OTHER ? OTHER : picked.option,
        details: details || null,
        source: origin.source,
        page: location.pathname + location.search,
        ...(origin.about || {})
      });
      show('done');
    } catch (err) {
      const errors = err?.payload?.errors;
      error((errors && Object.values(errors)[0]?.[0]) || err?.payload?.message || t('No pudimos enviar tu reporte. Inténtalo de nuevo.'));
    } finally {
      sending = false;
      busy(false);
    }
  }

  document.addEventListener('click', e => {
    const trigger = e.target.closest('[data-feedback]');
    if (trigger) {
      e.preventDefault();
      open();
      return;
    }

    const root = sheet();
    if (!root || !root.contains(e.target)) return;
    const category = e.target.closest('[data-feedback-category]');
    const option = e.target.closest('[data-feedback-option]');
    if (category) {
      picked = { category: category.dataset.feedbackCategory, option: null };
      if (picked.category === OTHER) picked.option = OTHER;
      show(picked.category === OTHER ? 'details' : 'options');
    } else if (option) {
      picked.option = option.dataset.feedbackOption;
      show('details');
    } else if (e.target.closest('[data-feedback-back]')) {
      back();
    }
  });

  /* En la captura: antes que la navegación SPA de los formularios GET (core/ui.js), que si no lo tomaría por una búsqueda */
  document.addEventListener('submit', e => {
    if (!e.target.matches?.('[data-feedback-form]')) return;
    e.preventDefault();
    send();
  }, true);

  document.addEventListener('input', e => {
    if (e.target.id !== 'feedbackDetails') return;
    count();
    if (e.target.value.trim()) error('');
  });

  CF.feedback = { open };
})();
