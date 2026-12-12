/* JobFill site adapters. Each adapter may provide:
 *   labelFor(el)  -> better label text for a field, or ''
 *   preFill(api)  -> async hook run before the generic pass (api: { fillResume })
 *   roots(doc)    -> the DOM roots to fill inside (default [doc]); [] means "no form open yet".
 *                    A root may be an open shadow root, which document-level queries cannot see.
 *   skip(el)      -> true for controls that are never part of an application (site search bars)
 *   reuseInputs   -> the site clears and reuses one input for each question (chat-style flows)
 *   refillMax     -> how many observer refills to allow (default 20); long multi-step flows need more
 * Exposes globalThis.JobFillAdapters.detect(url, doc).
 * No adapter ever clicks Apply/Next/Submit: the human drives every step. */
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

  // LinkedIn, Naukri and Unstop render each label twice (one copy for screen readers) or wrap it
  // in extra spans; "Phone Phone" -> "Phone".
  function dedupe(t) {
    const s = String(t || '').replace(/\s+/g, ' ').trim();
    if (s.length > 1 && s.length % 2 === 0 && s.slice(0, s.length / 2) === s.slice(s.length / 2)) return s.slice(0, s.length / 2);
    const half = s.length / 2;
    if (s.length > 1 && s.length % 2 === 1 && s[Math.floor(half)] === ' ' && s.slice(0, Math.floor(half)) === s.slice(Math.ceil(half))) {
      return s.slice(0, Math.floor(half));
    }
    return s;
  }
  // Site search boxes ("Search jobs", "Enter location") look like answerable fields; never fill them.
  const isSearchBox = (el) => !!el.closest('header, nav, [role="search"], form[action*="search" i]') ||
    /search/i.test([el.getAttribute('type'), el.getAttribute('role') === 'searchbox' ? 'search' : '', el.id, el.name, el.getAttribute('placeholder'), el.getAttribute('aria-label')].join(' '));

  const linkedin = {
    name: 'linkedin',
    refillMax: 300,
    // Fill only inside the Easy Apply dialog. Newer LinkedIn builds render it inside the open
    // shadow root of #interop-outlet; older ones put it straight in the page.
    roots(doc) {
      const out = [];
      const isEasyApply = (d) => d.matches('[data-test-modal-id="easy-apply-modal"], .jobs-easy-apply-modal') ||
        !!d.querySelector('.jobs-easy-apply-content, .jobs-easy-apply-form-section__grouping, .jobs-easy-apply-form-element') ||
        /^apply to /i.test(text(d.querySelector('h2, h3')));
      const pick = (root) => {
        for (const d of root.querySelectorAll('[data-test-modal-id="easy-apply-modal"], .jobs-easy-apply-modal, [role="dialog"]')) {
          if (isEasyApply(d) && !out.some((o) => o.contains(d))) out.push(d);
        }
      };
      pick(doc);
      const outlet = doc.getElementById('interop-outlet');
      if (outlet && outlet.shadowRoot) pick(outlet.shadowRoot);
      return out;
    },
    watchRoots(doc) {
      const outlet = doc.getElementById('interop-outlet');
      return outlet && outlet.shadowRoot ? [outlet.shadowRoot] : [];
    },
    // Labels and legends carry the question twice: <span aria-hidden>Q</span><span class=visually-hidden>Q</span>.
    labelFor(el) {
      const fs = el.closest('fieldset');
      const legend = fs && fs.querySelector('legend');
      if (legend) return dedupe(text(legend.querySelector('[aria-hidden="true"]') || legend.querySelector('span') || legend));
      const holder = el.closest('.fb-dash-form-element, [data-test-single-line-text-form-component], [data-test-text-entity-list-form-component], [data-test-multiline-text-form-component], .jobs-easy-apply-form-element');
      const label = holder && holder.querySelector('label');
      if (label && !label.contains(el)) return dedupe(text(label.querySelector('[aria-hidden="true"]') || label));
      if (el.labels && el.labels[0]) return dedupe(text(el.labels[0]));
      return '';
    },
    skip: isSearchBox,
  };

  // Naukri asks its screening questions in a chat drawer: one bot message per question, then a
  // contenteditable box (or radio/checkbox chips) that is cleared and reused for the next question.
  const NAUKRI_DRAWER = '.chatbot_DrawerContentWrapper, [class*="chatbot_Drawer"], [class*="chatbot_MessageContainer"], .chatbot_Drawer';
  const naukri = {
    name: 'naukri',
    refillMax: 300,
    reuseInputs: true,
    roots(doc) {
      const drawer = doc.querySelector(NAUKRI_DRAWER);
      return drawer ? [drawer] : [doc];
    },
    labelFor(el) {
      const drawer = el.closest(NAUKRI_DRAWER);
      if (!drawer) return '';
      const bot = drawer.querySelectorAll('.botMsg, [class*="botMsg"], li.botItem, [class*="botItem"]');
      for (let i = bot.length - 1; i >= 0; i--) {
        const t = dedupe(text(bot[i]));
        if (t) return t;
      }
      return '';
    },
    skip: isSearchBox,
  };

  // Unstop (Angular): plain inputs and selects, labels sit beside the control in a field wrapper.
  const unstop = {
    name: 'unstop',
    refillMax: 100,
    labelFor(el) {
      const holder = el.closest('.form-group, .form-field, .field, .input-group, [class*="form_field"], [class*="formField"], mat-form-field');
      if (!holder) return '';
      const label = holder.querySelector('label, mat-label, .label, [class*="label"]');
      return label && !label.contains(el) ? dedupe(text(label)) : '';
    },
    skip: isSearchBox,
  };

  function detect(url) {
    const u = String(url || '');
    if (/docs\.google\.com\/forms|forms\.gle/.test(u)) return googleForms;
    if (/greenhouse\.io|gh_jid=/.test(u)) return greenhouse;
    if (/jobs\.lever\.co|lever\.co/.test(u)) return lever;
    if (/myworkdayjobs\.com|workday\.com/.test(u)) return workday;
    if (/(^|\/\/|\.)linkedin\.com\//.test(u)) return linkedin;
    if (/(^|\/\/|\.)naukri\.com\//.test(u)) return naukri;
    if (/(^|\/\/|\.)unstop\.com\//.test(u)) return unstop;
    return generic;
  }

  root.JobFillAdapters = { detect, dedupe };
})(typeof globalThis !== 'undefined' ? globalThis : this);
