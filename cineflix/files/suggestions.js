/* ==========================================================================
   CineFlix · Sugerencias (lista, hoja de ruta y cada sugerencia)
   - 👍 y 👎 ([data-suggestion-vote]): votan cuentas e invitados; pulsar el voto
     que ya tiene lo quita. Se ve al momento y se corrige con lo que diga el
     servidor; la misma sugerencia se pone al día en toda la página.
   - Proponer ([data-suggestion-form]): mientras se escribe el título salen las
     parecidas, para votarlas en vez de repetirlas. Al enviarla se abre su página
     (en revisión hasta que se publique).
   - Comentar ([data-comment-form]): el comentario aparece al final de la lista.
   Proponer y comentar van con CF.http.request: si Cloudflare Turnstile los
   frena, consigue un token y los repite.
   ========================================================================== */
CF.page(['suggestions', 'suggestion', 'suggestions-roadmap'], {
  init(ctx) {
    const t = (text, params) => window.CF.t(text, params);
    const { $, $$, esc, debounce } = CF.util;
    const main = $('#main');
    if (!main) return;
    const number = n => new Intl.NumberFormat(document.documentElement.lang || undefined).format(n);

    /* ---------- Votos ---------- */
    const paint = (box, { vote, upvotes, downvotes }) => {
      box.dataset.vote = String(vote);
      $$('[data-vote-value]', box).forEach(button => {
        const on = Number(button.dataset.voteValue) === vote;
        button.classList.toggle('is-active', on);
        button.setAttribute('aria-pressed', String(on));
        const icon = $('i', button);
        if (icon) {
          icon.classList.toggle('ph-fill', on);
          icon.classList.toggle('ph-bold', !on);
        }
      });
      if (upvotes !== undefined) $('[data-vote-count="up"]', box).textContent = number(upvotes);
      if (downvotes !== undefined) $('[data-vote-count="down"]', box).textContent = number(downvotes);
    };
    const counts = box => ({
      vote: Number(box.dataset.vote || 0),
      upvotes: Number($('[data-vote-count="up"]', box).textContent.replace(/\D/g, '')),
      downvotes: Number($('[data-vote-count="down"]', box).textContent.replace(/\D/g, ''))
    });
    const boxesOf = id => $$(`[data-suggestion-vote="${id}"]`);

    async function vote(box, value) {
      const id = box.dataset.suggestionVote;
      if (box.hasAttribute('data-vote-closed') || box.getAttribute('aria-busy') === 'true') return;
      const before = counts(box);
      const next = before.vote === value ? 0 : value;
      /* Lo que se ve ya, antes de que conteste */
      const guess = {
        vote: next,
        upvotes: before.upvotes - (before.vote === 1 ? 1 : 0) + (next === 1 ? 1 : 0),
        downvotes: before.downvotes - (before.vote === -1 ? 1 : 0) + (next === -1 ? 1 : 0)
      };
      boxesOf(id).forEach(other => { other.setAttribute('aria-busy', 'true'); paint(other, guess); });
      try {
        const res = await CF.http.request('POST', box.dataset.voteUrl, { value: next });
        boxesOf(id).forEach(other => paint(other, res));
        if (next !== 0 && before.vote === 0) CF.ui.toast(t('¡Gracias por votar!'), next === 1 ? 'ph-thumbs-up' : 'ph-thumbs-down');
      } catch (err) {
        boxesOf(id).forEach(other => paint(other, before));
        CF.ui.toast(err?.status === 429
          ? t('Votaste muchas veces seguidas. Espera un momento.')
          : (err?.payload?.message || t('No pudimos guardar tu voto. Inténtalo de nuevo.')), 'ph-warning-circle');
      } finally {
        boxesOf(id).forEach(other => other.removeAttribute('aria-busy'));
      }
    }

    ctx.on(main, 'click', e => {
      const button = e.target.closest('[data-vote-value]');
      const box = button?.closest('[data-suggestion-vote]');
      if (!box || button.disabled) return;
      e.preventDefault();
      vote(box, Number(button.dataset.voteValue));
    });

    /* ---------- Traducir (Google Translate, al idioma de la página) ----------
       Cambia el texto de los [data-translate-field] de su [data-translatable] y lo devuelve al
       original con otro clic. Lo traducido se recuerda en la página: volver a traducir no pide nada */
    const translated = new WeakMap();
    const fieldsOf = box => $$('[data-translate-field]', box);
    const putText = (el, text) => {
      const limit = Number(el.dataset.translateLimit || 0);
      const shown = limit && text.length > limit ? `${text.slice(0, limit).trimEnd()}…` : text;
      el.innerHTML = esc(shown).replace(/\n/g, '<br>');
    };
    const showTranslation = (box, button, result) => {
      fieldsOf(box).forEach(el => {
        if (!('original' in el.dataset)) el.dataset.original = el.innerHTML;
        const text = result.fields[el.dataset.translateField];
        if (typeof text === 'string') putText(el, text);
        el.lang = document.documentElement.lang;
      });
      /* De dónde viene, solo al pasar el ratón: una nota visible ocupaba demasiado */
      button.title = result.note;
      $('[data-translate-label]', button).textContent = t('Ver original');
      box.dataset.translated = '1';
    };
    const showOriginal = (box, button) => {
      fieldsOf(box).forEach(el => {
        if ('original' in el.dataset) el.innerHTML = el.dataset.original;
        el.removeAttribute('lang');
      });
      button.removeAttribute('title');
      $('[data-translate-label]', button).textContent = t('Traducir');
      delete box.dataset.translated;
    };

    ctx.on(main, 'click', async e => {
      const button = e.target.closest('[data-translate-url]');
      const box = button?.closest('[data-translatable]');
      if (!box || button.getAttribute('aria-busy') === 'true') return;
      e.preventDefault();
      if (box.dataset.translated) return showOriginal(box, button);
      if (translated.has(box)) return showTranslation(box, button, translated.get(box));
      button.setAttribute('aria-busy', 'true');
      try {
        const result = await CF.http.json(button.dataset.translateUrl);
        if (result.same) {
          CF.ui.toast(t('Ya está en tu idioma.'), 'ph-translate');
          return;
        }
        translated.set(box, result);
        showTranslation(box, button, result);
      } catch (err) {
        CF.ui.toast(err?.payload?.message || t('No pudimos traducirlo ahora. Inténtalo de nuevo más tarde.'), 'ph-warning-circle');
      } finally {
        button.removeAttribute('aria-busy');
      }
    });

    /* ---------- Formularios (proponer y comentar) ---------- */
    const counter = form => {
      const field = $('[data-count-field]', form);
      const out = $('[data-count]', form);
      if (field && out) out.textContent = `${field.value.length} / ${field.maxLength}`;
    };
    const showError = (form, message) => {
      const box = $('[data-form-error]', form);
      if (!box) return;
      box.textContent = message || '';
      box.hidden = !message;
    };
    const busy = (form, on) => {
      const button = $('[data-form-submit]', form);
      if (!button) return;
      button.disabled = on;
      button.classList.toggle('is-loading', on);
    };
    /* El primer error de validación, o el mensaje del servidor */
    const errorOf = err => {
      if (err?.status === 401) return t('Inicia sesión para continuar');
      if (err?.status === 429) return t('Enviaste muchas cosas seguidas. Inténtalo de nuevo más tarde.');
      const errors = err?.payload?.errors;
      if (errors) return Object.values(errors).flat()[0];
      return err?.payload?.message || t('No pudimos completar la acción. Inténtalo de nuevo.');
    };
    /* Antes de enviar, lo que el navegador ya sabe que falta (sin sus globos: novalidate) */
    const invalid = form => $$('input[required], textarea[required]', form).find(field => {
      const length = field.value.trim().length;
      return length === 0 || (field.minLength > 0 && length < field.minLength);
    });

    $$('[data-suggestion-form], [data-comment-form]').forEach(form => {
      counter(form);
      ctx.on(form, 'input', e => {
        if (e.target.matches('[data-count-field]')) counter(form);
        showError(form, '');
      });
    });

    /* Proponer */
    const proposal = $('[data-suggestion-form]');
    if (proposal) {
      ctx.on(proposal, 'submit', async e => {
        e.preventDefault();
        const missing = invalid(proposal);
        if (missing) {
          showError(proposal, missing.name === 'title'
            ? t('El título debe tener al menos :min caracteres.', { min: missing.minLength })
            : t('Escribe al menos :min caracteres.', { min: missing.minLength }));
          missing.focus();
          return;
        }
        busy(proposal, true);
        try {
          const res = await CF.http.request('POST', proposal.action, {
            title: proposal.elements.title.value,
            body: proposal.elements.body.value
          });
          CF.ui.toast(res.message, 'ph-check-circle');
          CF.navigate(res.url);
        } catch (err) {
          busy(proposal, false);
          showError(proposal, errorOf(err));
        }
      }, true);

      /* Las parecidas mientras se escribe el título */
      const list = $('[data-similar-list]', proposal);
      const panel = $('[data-similar]', proposal);
      const template = $('#sugSimilarItem');
      let asked = '';
      let controller = null;
      const render = items => {
        list.replaceChildren(...items.map(item => {
          const row = template.content.firstElementChild.cloneNode(true);
          const box = $('[data-suggestion-vote]', row);
          box.dataset.suggestionVote = item.id;
          box.dataset.voteUrl = item.voteUrl;
          if (!item.votable) {
            box.setAttribute('data-vote-closed', '');
            $$('button', box).forEach(button => { button.disabled = true; });
          }
          paint(box, { vote: item.vote, upvotes: item.upvotes, downvotes: item.downvotes });
          const link = $('[data-similar-link]', row);
          link.href = item.url;
          link.textContent = item.title;
          $('[data-similar-status]', row).textContent = item.status;
          return row;
        }));
        panel.hidden = items.length === 0;
      };
      const lookUp = debounce(async () => {
        const q = proposal.elements.title.value.trim();
        if (q === asked) return;
        asked = q;
        controller?.abort();
        if (q.length < 4) { render([]); return; }
        controller = new AbortController();
        try {
          const url = new URL(proposal.dataset.similarUrl, location.href);
          url.searchParams.set('q', q);
          const res = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: controller.signal });
          if (!res.ok) return;
          const payload = await res.json();
          if (proposal.elements.title.value.trim() === q) render(payload.suggestions || []);
        } catch (err) { /* sin conexión o cancelada: se queda como estaba */ }
      }, 350);
      ctx.on(proposal.elements.title, 'input', lookUp);
      ctx.cleanup(() => controller?.abort());
    }

    /* Comentar */
    const commentForm = $('[data-comment-form]');
    if (commentForm) {
      ctx.on(commentForm, 'submit', async e => {
        e.preventDefault();
        const field = commentForm.elements.body;
        if (invalid(commentForm)) {
          showError(commentForm, t('Escribe tu comentario.'));
          field.focus();
          return;
        }
        busy(commentForm, true);
        try {
          const res = await CF.http.request('POST', commentForm.action, { body: field.value });
          const list = $('[data-comments]');
          list.insertAdjacentHTML('beforeend', res.html);
          const total = $$('.sug-comment', list).length;
          const count = $('[data-comments-count]');
          if (count) count.textContent = number(total);
          const empty = $('[data-comments-empty]');
          if (empty) empty.hidden = true;
          field.value = '';
          counter(commentForm);
          CF.ui.toast(res.message, 'ph-chat-circle-text');
          list.lastElementChild?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        } catch (err) {
          showError(commentForm, errorOf(err));
        } finally {
          busy(commentForm, false);
        }
      }, true);
    }
  }
});
