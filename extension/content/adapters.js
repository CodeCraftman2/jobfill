/* JobFill site adapters. Each adapter may provide:
 *   labelFor(el)  -> better label text for a field, or ''
 *   preFill(api)  -> async hook run before the generic pass (api: { fillResume })
 * Exposes globalThis.JobFillAdapters.detect(url, doc). */
(function (root) {
  'use strict';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const text = (el) => (el && el.textContent ? el.textContent.replace(/\s+/g, ' ').trim() : '');

  const generic = { name: 'generic', labelFor: () => '' };

  const googleForms = {
    name: 'google-forms',
    // Question title lives in the list item's heading, not in a <label>.
    labelFor(el) {
      const item = el.closest('[role="listitem"]');
      return text(item && item.querySelector('[role="heading"]'));
    },
  };

  const greenhouse = {
    name: 'greenhouse',
    // Standard inputs, usually inside an iframe; allFrames injection covers it.
    labelFor: () => '',
  };

  const lever = {
    name: 'lever',
    labelFor: () => '',
    // Lever parses the resume and may overwrite fields, so upload first and let it settle.
    async preFill(api) {
      if (await api.fillResume()) await sleep(2000);
    },
  };

  const workday = {
    name: 'workday',
    // Workday labels are tied to data-automation-id rather than <label for>.
    labelFor(el) {
      const holder = el.closest('[data-automation-id]');
      const id = holder ? holder.getAttribute('data-automation-id') : '';
      const map = {
        legalNameSection_firstName: 'first name',
        legalNameSection_lastName: 'last name',
        email: 'email',
        'phone-number': 'phone',
        phoneNumber: 'phone',
        addressSection_city: 'city',
        addressSection_countryRegion: 'state',
        addressSection_postalCode: 'postal code',
        linkedinQuestion: 'linkedin',
      };
      return map[id] || '';
    },
  };

  function detect(url) {
    const u = String(url || '');
    if (/docs\.google\.com\/forms|forms\.gle/.test(u)) return googleForms;
    if (/greenhouse\.io|gh_jid=/.test(u)) return greenhouse;
    if (/jobs\.lever\.co|lever\.co/.test(u)) return lever;
    if (/myworkdayjobs\.com|workday\.com/.test(u)) return workday;
    return generic;
  }

  root.JobFillAdapters = { detect };
})(typeof globalThis !== 'undefined' ? globalThis : this);
