/* ==========================================================================
   CineFlix · Idioma de la página (CF.t, CF.locale)
   Los textos del JS se escriben en español y se traducen con CF.t('Texto').
   En los demás idiomas, el diccionario llega antes en window.CF_I18N
   (public/assets/js/i18n/<idioma>.js, lo genera php artisan translations:sync).
   Placeholders como en Laravel (:nombre) y plurales «uno|varios» con count.
   El idioma elegido en el selector queda para todo el dominio (cookie): las
   páginas sin prefijo mandan a él (RedirectToPreferredLocale).
   ========================================================================== */
(function () {
  const CF = (window.CF = window.CF || {});
  /* App\Services\Localization\Localization::COOKIE, un año */
  const COOKIE = 'cf_lang';
  const COOKIE_SECONDS = 365 * 24 * 60 * 60;

  /* Idiomas del sitio, el predeterminado primero (los da el servidor en window.CF_LOCALES) */
  const locales = () => window.CF_LOCALES || ['es'];

  /* Idioma de la página: «pt-BR» en <html lang> es «pt» en la URL */
  const lang = document.documentElement.lang || 'es';
  const locale = lang.split('-')[0].toLowerCase();
  const plurals = new Intl.PluralRules(lang);

  /* Idioma de una URL de este sitio por el prefijo de su path */
  const localeOf = url => {
    try {
      const segment = new URL(url, location.href).pathname.split('/')[1] || '';
      return locales().includes(segment) ? segment : locales()[0];
    } catch (e) {
      return locale;
    }
  };

  /* «{0} Ninguno|{1} Uno|[2,*] Varios» o «uno|varios» (como trans_choice) */
  function choose(text, count) {
    const forms = text.split('|');
    for (const form of forms) {
      const exact = form.match(/^\s*\{(\d+)\}\s*/);
      if (exact && Number(exact[1]) === count) return form.slice(exact[0].length);
      const range = form.match(/^\s*\[(\d+|\*),\s*(\d+|\*)\]\s*/);
      if (range && (range[1] === '*' || count >= Number(range[1])) && (range[2] === '*' || count <= Number(range[2]))) return form.slice(range[0].length);
    }
    const plain = forms.filter(form => !/^\s*[{[]/.test(form));
    if (plain.length < 2) return plain[0] ?? forms[0];
    return plain[plurals.select(count) === 'one' ? 0 : 1];
  }

  function t(text, params = {}) {
    let line = (window.CF_I18N && window.CF_I18N[text]) || text;
    if (typeof params.count === 'number' && line.includes('|')) line = choose(line, params.count);
    Object.keys(params)
      .sort((a, b) => b.length - a.length)
      .forEach(key => { line = line.split(`:${key}`).join(String(params[key])); });
    return line;
  }

  CF.t = t;
  CF.lang = lang;
  CF.locale = locale;
  CF.localeOf = localeOf;

  /* Elegir idioma en el selector: se guarda antes de ir a la página en ese idioma,
     así el español (sin prefijo) ya no manda al que había */
  document.addEventListener('click', e => {
    const choice = e.target.closest('[data-lang-choice]');
    if (!choice || !locales().includes(choice.dataset.langChoice)) return;
    const secure = location.protocol === 'https:' ? '; secure' : '';
    document.cookie = `${COOKIE}=${choice.dataset.langChoice}; path=/; max-age=${COOKIE_SECONDS}; samesite=lax${secure}`;
  });
})();
