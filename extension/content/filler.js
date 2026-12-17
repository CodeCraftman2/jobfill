/* JobFill content script: detect fields, match values, fill, highlight, show panel.
 * Injected into every frame of the queue tab. Never clicks submit/apply buttons. */
(function () {
  'use strict';
  if (window.__jobfillInstalled) return;
  window.__jobfillInstalled = true;

  const DEBUG = false;
  const log = (...a) => DEBUG && console.log('[JobFill]', ...a);
  const M = globalThis.JobFillMatcher;
  const IS_TOP = window === window.top;
  const FRAME_ID = Math.random().toString(36).slice(2);

  const REFILL_MIN_GAP_MS = 1500;
  const REFILL_MAX = 20;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let ctx = null; // { profile, row, headers, settings, resume, rowIndex, total }
  let adapter = { name: 'generic', labelFor: () => '' };
  let passRunning = false;
  let lastResult = null;
  let prefillDone = false;
  let refillCount = 0;
  let lastPassAt = 0;
  let observer = null;
  let observerTimer = null;
  const handled = new WeakSet(); // fields we already filled; observer passes leave them alone
  const frameResults = new Map(); // frameId -> { filled, total, needsAttention }
  const suggestions = new Map(); // normalised question -> { label, value }: answers offered for saving
  const conflicts = new Map(); // normalised question -> conflict from the background: a different answer is already saved
  // Pause in the panel stops filling on this tab, in every frame, until Resume. The background keeps
  // it (and unsaved "Remember?" offers) per tab, so both survive moving to the next page or step.
  let paused = false;
  // Never offer to remember anything that looks like a secret or an identity/payment number.
  const SENSITIVE = /password|passcode|\botp\b|one.?time|\bcvv\b|\bcvc\b|card number|credit|debit|\bssn\b|social security|aadhaar|aadhar|\bpan\b|passport|\bbank\b|account number|\bifsc\b|\biban\b|routing|secret|token|api key|private key|\bpin\b|captcha/i;

  // ---- DOM helpers ---------------------------------------------------------

  const CONTROL_SELECTOR = [
    'input', 'textarea', 'select', '[contenteditable=""]', '[contenteditable="true"]',
    '[role="radio"]', '[role="checkbox"]', '[role="listbox"]', '[role="combobox"]',
  ].join(',');
  const SKIP_INPUT_TYPES = new Set(['hidden', 'submit', 'button', 'image', 'reset', 'password', 'range', 'color']);

  function isVisible(el) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.hidden) return false;
      const cs = window.getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    }
    return true;
  }

  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  /** Text of a label-like element, excluding any controls nested inside it. */
  function cleanLabel(node) {
    if (!node) return '';
    const copy = node.cloneNode(true);
    copy.querySelectorAll('input,select,textarea,option,script,style').forEach((n) => n.remove());
    return clean(copy.textContent);
  }

  /** Text of the elements named by an id list, looked up in el's own document or shadow root. */
  function byIds(ids, el) {
    const root = el && el.getRootNode ? el.getRootNode() : document;
    const find = (id) => (root.getElementById ? root.getElementById(id) : null) || document.getElementById(id);
    return clean(
      String(ids || '')
        .split(/\s+/)
        .filter(Boolean)
        .map((id) => cleanLabel(find(id)))
        .join(' ')
    );
  }

  /** The label belonging to this one control (for radios: the option text). */
  function ownLabel(el) {
    if (el.labels && el.labels.length) return cleanLabel(el.labels[0]);
    const wrapping = el.closest('label');
    if (wrapping) return cleanLabel(wrapping);
    return byIds(el.getAttribute('aria-labelledby'), el) || clean(el.getAttribute('aria-label'));
  }

  /** The question text shared by a group of controls (legend, heading, preceding text). */
  function groupLabel(el) {
    const fromAdapter = adapter.labelFor(el);
    if (fromAdapter) return fromAdapter;

    const fieldset = el.closest('fieldset');
    const legend = fieldset && fieldset.querySelector('legend');
    if (legend) return cleanLabel(legend);

    const grp = el.closest('[role="radiogroup"],[role="group"],[role="listbox"]');
    if (grp) {
      const g = byIds(grp.getAttribute('aria-labelledby'), grp) || clean(grp.getAttribute('aria-label'));
      if (g) return g;
    }
    // Walk up at most three levels looking for short text that precedes this control.
    let node = el;
    for (let i = 0; i < 3 && node && node !== document.body; i++) {
      for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
        if (sib.matches(CONTROL_SELECTOR) || sib.querySelector(CONTROL_SELECTOR)) break;
        const t = cleanLabel(sib);
        if (t && t.length <= 120) return t;
      }
      node = node.parentElement;
    }
    return '';
  }

  /** Label for a single control: the site adapter's reading wins, then the page's own label. */
  function fieldLabel(el) {
    return adapter.labelFor(el) || ownLabel(el) || groupLabel(el);
  }

  function optionText(el) {
    return (
      ownLabel(el) ||
      clean(el.getAttribute('data-value')) ||
      (el.matches('input') ? clean(el.value) : cleanLabel(el))
    );
  }

  // ---- field detection -----------------------------------------------------

  function describe(el, extra) {
    return {
      element: el,
      labelText: '',
      name: el.getAttribute('name') || '',
      id: el.id || '',
      placeholder: el.getAttribute('placeholder') || '',
      ariaLabel: clean(el.getAttribute('aria-label')),
      options: [],
      required: el.required === true || el.getAttribute('aria-required') === 'true',
      ...extra,
    };
  }

  /** Build field descriptors for everything fillable under `root`. */
  function collectFields(root) {
    const fields = [];
    const seenGroups = new Set();
    const panel = document.getElementById('jobfill-panel');

    for (const el of root.querySelectorAll(CONTROL_SELECTOR)) {
      if (panel && panel.contains(el)) continue;
      if (el.disabled || el.readOnly) continue;
      if (adapter.skip && adapter.skip(el)) continue;
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (tag === 'input' && SKIP_INPUT_TYPES.has(type)) continue;
      if (type !== 'file' && !isVisible(el)) continue;

      if (type === 'file') {
        fields.push(describe(el, { type: 'file', labelText: fieldLabel(el) }));
      } else if (type === 'radio' || el.getAttribute('role') === 'radio') {
        const key = type === 'radio' && el.name ? 'n:' + (el.form ? 'f' : '') + el.name : null;
        const container = el.closest('[role="radiogroup"],fieldset,[role="listitem"]') || el.parentElement;
        const groupKey = key || container;
        if (seenGroups.has(groupKey)) continue;
        seenGroups.add(groupKey);
        const members = type === 'radio' && el.name
          ? [...root.querySelectorAll('input[type="radio"]')].filter((r) => r.name === el.name && r.form === el.form)
          : [...container.querySelectorAll('[role="radio"]')];
        fields.push(describe(el, {
          type: 'radio',
          labelText: groupLabel(el),
          options: members.map((m) => ({ text: optionText(m), el: m })),
        }));
      } else if (type === 'checkbox' || el.getAttribute('role') === 'checkbox') {
        const named = type === 'checkbox' && el.name
          ? [...root.querySelectorAll('input[type="checkbox"]')].filter((c) => c.name === el.name && c.form === el.form)
          : [];
        if (named.length > 1) {
          const key = 'c:' + el.name;
          if (seenGroups.has(key)) continue;
          seenGroups.add(key);
          fields.push(describe(el, {
            type: 'checkboxgroup',
            labelText: groupLabel(el),
            options: named.map((m) => ({ text: optionText(m), el: m })),
          }));
        } else {
          fields.push(describe(el, { type: 'checkbox', labelText: ownLabel(el) || groupLabel(el) }));
        }
      } else if (tag === 'select') {
        fields.push(describe(el, {
          type: 'select',
          labelText: fieldLabel(el),
          options: [...el.options].map((o) => ({ text: clean(o.textContent), value: o.value, el: o })),
        }));
      } else if (el.getAttribute('role') === 'listbox' || el.getAttribute('role') === 'combobox') {
        fields.push(describe(el, { type: 'combobox', labelText: fieldLabel(el) }));
      } else if (tag === 'textarea' || tag === 'input') {
        fields.push(describe(el, {
          type: tag === 'textarea' ? 'textarea' : 'text',
          labelText: fieldLabel(el) || clean(el.getAttribute('placeholder')),
        }));
      } else {
        fields.push(describe(el, { type: 'editable', labelText: fieldLabel(el) }));
      }
    }
    return fields;
  }

  /** Where this site's application form lives: the adapter's roots (a dialog, a shadow root) or the page. */
  function formRoots() {
    try { return adapter.roots ? adapter.roots(document) : [document]; } catch { return [document]; }
  }

  /** Every fillable field on the page, inside the adapter's roots only. */
  function scanFields() {
    const out = [];
    for (const r of formRoots()) out.push(...collectFields(r));
    return out;
  }

  // ---- value state and filling --------------------------------------------

  function hasValue(f) {
    const el = f.element;
    switch (f.type) {
      case 'text': case 'textarea': return el.value.trim() !== '';
      case 'select': {
        const sel = el.options[el.selectedIndex];
        return !!sel && !!sel.value && !/^(please )?(select|choose|pick)\b/i.test(clean(sel.textContent));
      }
      case 'radio': return f.options.some((o) => o.el.checked || o.el.getAttribute('aria-checked') === 'true');
      case 'checkbox': return false; // decided by the value, see fillCheckbox
      case 'checkboxgroup': return f.options.some((o) => o.el.checked);
      case 'file': return !!(el.files && el.files.length);
      case 'combobox': return el.matches('input') && el.value.trim() !== '';
      case 'editable': return clean(el.textContent) !== '';
      default: return false;
    }
  }

  // ---- fields the user changed --------------------------------------------
  // Anything you type, pick, tick or clear yourself is never filled again on this page: not by the
  // watcher that refills new form steps, not by Scan & Fill (even with "overwrite" on), not by the AI.
  // Your own input events are trusted; the ones JobFill dispatches while writing a value are not.
  // Untrusted events at any other time (a page's own scripts) also count: that only ever errs on
  // leaving a field alone. Waiting for the AI is not writing, so what you type meanwhile is yours.
  const userEdited = new WeakSet();

  let writing = 0; // > 0 while JobFill itself is putting a value into a field

  /** Run fn as one of JobFill's own writes (sync or async); its events are not yours. */
  function ours(fn) {
    writing++;
    let out;
    try { out = fn(); } catch (err) { writing--; throw err; }
    if (out && typeof out.then === 'function') return out.finally(() => { writing--; });
    writing--;
    return out;
  }

  function markUserEdit(e) {
    if (!e.isTrusted && writing > 0) return; // our own fill
    const t = e.target;
    if (!(t instanceof Element) || t.closest('#jobfill-panel')) return;
    const el = t.closest(CONTROL_SELECTOR) || t;
    userEdited.add(el);
    // Choosing from a custom dropdown: the combobox that opened this list is yours too.
    const list = el.closest('[role="listbox"]');
    if (list) {
      userEdited.add(list);
      if (list.id && window.CSS && CSS.escape) document.querySelectorAll(`[aria-controls="${CSS.escape(list.id)}"],[aria-owns="${CSS.escape(list.id)}"]`).forEach((c) => userEdited.add(c));
    }
  }
  document.addEventListener('input', markUserEdit, true);
  document.addEventListener('change', markUserEdit, true);
  // Custom radios/checkboxes/options (Google Forms and similar) change on click, without input events.
  document.addEventListener('click', (e) => {
    if (e.isTrusted && e.target instanceof Element && e.target.closest('[role="radio"],[role="checkbox"],[role="option"]')) markUserEdit(e);
  }, true);

  function userOwns(f) {
    return userEdited.has(f.element) || f.options.some((o) => userEdited.has(o.el));
  }

  function fire(el, names) {
    for (const n of names) {
      const Ev = n === 'input' && window.InputEvent ? InputEvent : Event;
      el.dispatchEvent(new Ev(n, { bubbles: true, cancelable: n !== 'blur' }));
    }
  }

  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const pad2 = (n) => String(n).padStart(2, '0');

  /** Year and month from "2025-10", "2025-10-01", "Oct 2025", "October, 2025" or "10/2025"; else null. */
  function yearMonth(text) {
    let m = text.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/);
    if (m) return { y: m[1], m: +m[2], d: m[3] ? +m[3] : 1 };
    m = text.match(/^([a-z]{3,9})\.?,?\s+(\d{4})$/i);
    if (m && MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) >= 0) {
      return { y: m[2], m: MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1, d: 1 };
    }
    m = text.match(/^(\d{1,2})[/.-](\d{4})$/);
    if (m) return { y: m[2], m: +m[1], d: 1 };
    return null;
  }

  /** The value in the format a typed <input> accepts, or null when it cannot be expressed
   *  (Chrome refuses e.g. "Immediate" in a number box or "2026" in a month box). */
  function valueForInput(el, value) {
    const text = clean(value);
    const type = el.matches('input') ? (el.getAttribute('type') || 'text').toLowerCase() : 'text';
    switch (type) {
      case 'number': {
        const m = text.replace(/,/g, '').match(/-?\d+(\.\d+)?/);
        return m && /^\D*-?[\d,]+(\.\d+)?\D*$/.test(text) ? m[0] : null; // one number, not "2-3 years"
      }
      case 'month': {
        const ym = yearMonth(text);
        return ym && ym.m >= 1 && ym.m <= 12 ? `${ym.y}-${pad2(ym.m)}` : null;
      }
      case 'date': {
        const ym = yearMonth(text);
        return ym && ym.m >= 1 && ym.m <= 12 && ym.d >= 1 && ym.d <= 31 ? `${ym.y}-${pad2(ym.m)}-${pad2(ym.d)}` : null;
      }
      case 'week': return /^\d{4}-W\d{2}$/.test(text) ? text : null;
      case 'time': return /^\d{2}:\d{2}(:\d{2})?$/.test(text) ? text : null;
      case 'datetime-local': return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text) ? text : null;
      default: return String(value);
    }
  }

  /** Native value setter so React/Angular/Vue controlled inputs register the change. */
  function setNativeValue(el, value) {
    const win = el.ownerDocument.defaultView;
    const proto = el instanceof win.HTMLTextAreaElement ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    el.focus();
    try {
      setter.call(el, value);
    } catch (err) {
      log('could not set value', el, err); // e.g. a control that only accepts '' programmatically
      return false;
    }
    fire(el, ['input', 'change', 'blur']);
    return true;
  }

  function fillText(f, value) {
    const v = valueForInput(f.element, value);
    if (v == null) return false; // left empty and flagged, instead of a value the box refuses
    return setNativeValue(f.element, v) && f.element.value !== '';
  }

  function fillSelect(f, value) {
    const opt = M.bestOption(value, f.options);
    if (!opt) return false;
    f.element.value = opt.value;
    opt.el.selected = true;
    fire(f.element, ['input', 'change']);
    return true;
  }

  function fillRadio(f, value) {
    const opt = M.bestOption(value, f.options);
    if (!opt) return false;
    opt.el.click();
    return true;
  }

  function fillCheckbox(f, value) {
    const want = M.truthy(value);
    if (want === null) return false;
    const el = f.element;
    const on = el.matches('input') ? el.checked : el.getAttribute('aria-checked') === 'true';
    if (on !== want) el.click();
    return true;
  }

  function fillCheckboxGroup(f, value) {
    let any = false;
    for (const part of String(value).split(/[,;]/)) {
      const opt = M.bestOption(part, f.options);
      if (opt) {
        if (!opt.el.checked) opt.el.click();
        any = true;
      }
    }
    return any;
  }

  function visibleOptions() {
    return [...document.querySelectorAll('[role="option"]')]
      .filter(isVisible)
      .map((el) => ({ text: clean(el.textContent) || clean(el.getAttribute('data-value')), el }));
  }

  /** ARIA listbox/combobox: open it, click the best matching option. */
  async function fillCombobox(f, value) {
    const el = f.element;
    if (el.matches('input')) setNativeValue(el, valueForInput(el, value) ?? '');
    else el.click();
    await sleep(250);
    const opt = M.bestOption(value, visibleOptions());
    if (opt) {
      opt.el.click();
      return true;
    }
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return false;
  }

  function fillEditable(f, value) {
    const el = f.element;
    el.focus();
    try { document.execCommand && document.execCommand('insertText', false, value); } catch { /* fall through */ }
    if (clean(el.textContent) !== clean(value)) el.textContent = value;
    fire(el, ['input', 'change', 'blur']);
    return true;
  }

  /** Rebuild the stored base64 resume and attach it to a file input. */
  function fillFile(f) {
    const r = ctx && ctx.resume;
    if (!r || !r.base64) return false;
    try {
      const bin = atob(r.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], r.name || 'resume.pdf', { type: r.type || 'application/pdf' }));
      f.element.files = dt.files;
      fire(f.element, ['input', 'change']);
      return f.element.files.length === 1;
    } catch (err) {
      log('file attach failed', err);
      return false;
    }
  }

  const RESUME_LABEL = /resume|\bcv\b|curriculum/i;
  const isResumeField = (f) => f.type === 'file' && RESUME_LABEL.test([f.labelText, f.name, f.id, f.ariaLabel].join(' '));

  /** Used by adapters (Lever) to upload the resume before the generic pass. */
  async function fillResume() {
    const file = scanFields().find(isResumeField);
    if (!file || hasValue(file)) return false;
    const ok = fillFile(file);
    if (ok) handled.add(file.element);
    return ok;
  }

  /** The selected resume, when it is a PDF Gemini can read; sent with open-ended questions. */
  function resumeForGemini() {
    const r = ctx && ctx.resume;
    return r && r.base64 && /pdf/i.test(r.type || r.name || '') ? { base64: r.base64, type: 'application/pdf' } : undefined;
  }

  const OPEN_ENDED_RULES =
    'Use the candidate profile and the attached resume (when present) as the source of facts. ' +
    'For questions about motivation or why they are changing jobs, write a truthful, positive, professional answer ' +
    'based on the career path in the resume (e.g. growth, broader scope, learning). ' +
    'Never invent employers, dates, numbers or achievements. ';

  /** The candidate's own saved answers related to these questions (JobFill's memory), as a prompt section. */
  function pastAnswers(questions) {
    const past = M.relatedLearned(questions, ctx.learned);
    return past.length
      ? 'ANSWERS THE CANDIDATE GAVE BEFORE (their own facts and wording; reuse them, and prefer them over the profile if they conflict):\n' +
        JSON.stringify(past) + '\n\n'
      : '';
  }

  async function askGemini(f) {
    const s = ctx.settings;
    const wordy = f.labelText.trim().split(/\s+/).length >= 4;
    if (!s.geminiEnabled || !s.geminiHasKey || !['textarea', 'text'].includes(f.type) || f.labelText.length < 8 || (f.type === 'text' && !wordy)) return null;
    const prompt =
      'You are filling in a job application for the candidate described below. ' + OPEN_ENDED_RULES +
      'Answer the question in first person, plain text, at most 120 words, no preamble.\n\n' +
      'Candidate profile (JSON):\n' + JSON.stringify(ctx.profile) + '\n\n' +
      pastAnswers([f.labelText]) +
      'Job: ' + [ctx.row.company, ctx.row.role].filter(Boolean).join(' - ') + '\n\n' +
      'Question: ' + f.labelText;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GEMINI', prompt, resume: resumeForGemini() });
      if (res && !res.ok) log('gemini failed', res.error);
      return res && res.ok ? res.result : null;
    } catch (err) {
      log('gemini failed', err);
      return null;
    }
  }

  /** A value the page's own validation rejects (e.g. min=1 on a number input given 0). */
  function isInvalid(f) {
    const el = f.element;
    return ['text', 'textarea', 'select'].includes(f.type) && typeof el.checkValidity === 'function' && !el.checkValidity();
  }

  function clearField(f) {
    if (f.type === 'select') {
      f.element.selectedIndex = 0;
      fire(f.element, ['input', 'change']);
    } else if (f.type === 'text' || f.type === 'textarea') {
      setNativeValue(f.element, '');
    }
  }

  const FILLERS = {
    text: fillText, textarea: fillText, select: fillSelect, radio: fillRadio,
    checkbox: fillCheckbox, checkboxgroup: fillCheckboxGroup, combobox: fillCombobox, editable: fillEditable,
  };

  /** Fill one field. Returns 'filled' | 'attention'. Never throws. */
  async function processField(f, overwrite) {
    try {
      // A field you changed on this page is yours: never refilled, overwritten, or sent to the AI.
      if (userOwns(f)) return hasValue(f) ? 'filled' : null;
      if (f.type === 'file') {
        if (!isResumeField(f)) return null; // other uploads are not counted
        if (hasValue(f) && !overwrite) return 'filled';
        return ours(() => fillFile(f)) ? 'filled' : 'attention';
      }
      if (f.type !== 'checkbox' && hasValue(f) && !overwrite) return 'filled';

      const hit = M.resolve(f, ctx);
      let value = hit && hit.value;
      let fromAi = false;
      if (value == null && !ctx.settings.geminiPlan) { // the plan step covers it otherwise
        value = await askGemini(f);
        if (paused) return null; // paused while the AI was thinking: leave the field alone
        fromAi = value != null;
      }
      if (value == null) return 'attention';
      if (userOwns(f)) return hasValue(f) ? 'filled' : null; // you typed here while the AI was thinking
      const applied = await ours(() => FILLERS[f.type](f, value));
      if (!applied) {
        f.problem = f.options.length ? `"${value}" matches none of the options` : `"${value}" could not be entered`;
        return 'attention';
      }
      if (isInvalid(f)) {
        f.problem = `the page rejects "${value}": ${f.element.validationMessage}`;
        ours(() => clearField(f)); // never leave a value the form refuses
        return 'attention';
      }
      if (fromAi) offerAiAnswer(f);
      return 'filled';
    } catch (err) {
      log('field failed', f.labelText, err);
      return 'attention';
    }
  }

  // ---- plan: ask Gemini about the fields we could not resolve ----------------

  const MAX_PLAN_FIELDS = 40;
  const MAX_PLAN_CALLS = 3;
  const PLANNABLE = ['text', 'textarea', 'select', 'radio', 'checkboxgroup', 'combobox'];
  const planned = new WeakSet();
  let planCalls = 0;

  const planEnabled = () => {
    const s = ctx.settings;
    return !!(s.geminiEnabled && s.geminiHasKey && s.geminiPlan) && planCalls < MAX_PLAN_CALLS;
  };

  function constraintsOf(el) {
    if (!el.getAttribute || !el.matches('input,textarea,select')) return undefined;
    const c = {};
    for (const a of ['type', 'min', 'max', 'step', 'maxlength', 'pattern']) {
      const v = el.getAttribute(a);
      if (v) c[a] = v;
    }
    if (el.required) c.required = true;
    return Object.keys(c).length ? c : undefined;
  }

  /** Compact, text-only description of the unresolved fields: this is all Gemini sees of the form. */
  function snapshotOf(fields) {
    return fields.map((f, id) => ({
      id,
      label: clean(f.labelText).slice(0, 150),
      type: f.type,
      required: f.required || undefined,
      options: f.options.length
        ? f.options.map((o) => clean(o.text)).filter((t) => t && !/^(please )?(select|choose|pick)\b/i.test(t)).slice(0, 30).map((t) => t.slice(0, 80))
        : undefined,
      constraints: constraintsOf(f.element),
      problem: f.problem,
    }));
  }

  function planPrompt(fields) {
    return (
      'You are helping fill a job application form. Decide the answer for each field below using ONLY facts in the candidate profile.\n' +
      'Rules:\n' +
      '- Reply with JSON only: {"answers": {"<id>": "<value>"}}.\n' +
      '- For a field with options, the value must be exactly one of the listed options.\n' +
      '- Respect the constraints (min, max, maxlength, pattern, type). A "problem" says why an earlier value failed.\n' +
      '- If the profile does not support an honest answer, leave that id out. Never invent facts.\n' +
      '- Free-text answers: first person, plain text, at most 120 words.\n' +
      '- ' + OPEN_ENDED_RULES + '\n\n' +
      'FIELDS:\n' + JSON.stringify(snapshotOf(fields)) + '\n\n' +
      'CANDIDATE PROFILE:\n' + JSON.stringify(ctx.profile) + '\n\n' +
      pastAnswers(fields.map((f) => f.labelText)) +
      'JOB: ' + [ctx.row.company, ctx.row.role].filter(Boolean).join(' - ')
    );
  }

  function parsePlan(text) {
    try {
      const json = JSON.parse(String(text).replace(/^```(?:json)?\s*|\s*```$/g, ''));
      return json && typeof json.answers === 'object' && json.answers ? json.answers : {};
    } catch {
      return {};
    }
  }

  /** Apply Gemini's suggestions. Each must be a real option (when there are options) and pass the page's validation. */
  async function applyPlan(fields, answers, result) {
    for (const [id, raw] of Object.entries(answers)) {
      const f = fields[Number(id)];
      if (!f || raw == null || typeof raw === 'object') continue;
      if (userOwns(f)) continue; // you changed it while the AI was thinking
      const value = String(raw).trim();
      if (!value) continue;
      if (f.options.length && !M.bestOption(value, f.options)) continue; // not an option on this form
      let ok = false;
      try { ok = await ours(() => FILLERS[f.type](f, value)); } catch { ok = false; }
      if (ok && isInvalid(f)) { ours(() => clearField(f)); ok = false; }
      if (!ok) continue;
      handled.add(f.element);
      highlight(f, 'ai');
      offerAiAnswer(f);
      const at = result.needsAttention.indexOf(f.attnText);
      if (at !== -1) result.needsAttention.splice(at, 1);
      result.filled++;
      result.ai.push(clean(f.labelText).slice(0, 40) || f.type);
    }
  }

  async function planUnresolved(fields, result) {
    const batch = fields.filter((f) => !planned.has(f.element)).slice(0, MAX_PLAN_FIELDS);
    if (!batch.length || !planEnabled()) return;
    planCalls++;
    batch.forEach((f) => planned.add(f.element));
    live.planning = batch.length;
    setPhase('planning');
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GEMINI', prompt: planPrompt(batch), json: true, resume: resumeForGemini() });
      if (paused) { batch.forEach((f) => planned.delete(f.element)); return; } // ask again after Resume
      if (res && res.ok && res.result) await applyPlan(batch, parsePlan(res.result), result);
    } catch (err) {
      log('plan failed', err); // fields simply stay amber
    }
  }

  // ---- highlight -----------------------------------------------------------

  function ensureStyle() {
    if (document.getElementById('jobfill-style')) return;
    const style = document.createElement('style');
    style.id = 'jobfill-style';
    style.textContent =
      '[data-jobfill="ok"]{outline:2px solid #22c55e !important;outline-offset:1px}' +
      '[data-jobfill="attn"]{outline:2px solid #f59e0b !important;outline-offset:1px}' +
      '[data-jobfill="ai"]{outline:2px solid #3b82f6 !important;outline-offset:1px}';
    (document.head || document.documentElement).appendChild(style);
  }

  function highlight(f, state) {
    let target = f.type === 'radio' || f.type === 'checkboxgroup' ? f.options[0] && f.options[0].el.parentElement : f.element;
    if (target && !isVisible(target) && target.parentElement) target = target.parentElement;
    if (target) target.setAttribute('data-jobfill', state);
  }

  // ---- floating panel (top frame only) -------------------------------------

  let panelRoot = null;

  const CORNERS = ['tr', 'tl', 'bl', 'br'];
  const CORNER_LABEL = { tr: 'Top-Right', tl: 'Top-Left', bl: 'Bottom-Left', br: 'Bottom-Right' };

  function buildPanel() {
    if (!IS_TOP || panelRoot) return;
    const host = document.createElement('div');
    host.id = 'jobfill-panel';
    host.style.cssText = 'position:fixed;right:14px;top:14px;z-index:2147483647;';
    panelRoot = host.attachShadow({ mode: 'open' });
    panelRoot.innerHTML = `
      <style>
        .box{font:13px/1.35 system-ui,sans-serif;background:#16181c;color:#f3f4f6;border:1px solid #2a2e35;border-radius:12px;
             padding:8px;box-shadow:0 12px 32px rgba(0,0,0,.5);width:272px;transition:opacity .1s}
        .bar{display:flex;align-items:center;gap:6px;cursor:move;user-select:none;margin-bottom:7px}
        .bar .brand{font:700 12px system-ui;color:#ff5a1f;letter-spacing:.02em}
        .bar .sp{flex:1}
        .mini{background:#1d2024;border:1px solid #2a2e35;border-radius:7px;color:#cfd3da;font:600 11px system-ui;
              padding:3px 7px;cursor:pointer;display:inline-flex;align-items:center;gap:4px}
        .mini:hover{background:#24272d;color:#fff}
        .opa{width:50px;height:4px;cursor:pointer;accent-color:#ff5a1f}
        .tools{display:flex;flex-wrap:wrap;align-items:center;gap:5px}
        .scan{background:#ff5a1f;border:0;border-radius:8px;color:#fff;font:700 13px system-ui;padding:7px 10px;cursor:pointer;flex:1 1 auto}
        .scan:hover{background:#ff7a4d}
        .qacts{display:inline-flex;gap:5px}
        .act{flex:0 0 auto;background:#2a2e35;border:1px solid #3a3f47;border-radius:8px;color:#f3f4f6;cursor:pointer;
             padding:6px 8px;display:inline-flex;align-items:center;gap:5px;font:600 12px system-ui}
        .act:hover{filter:brightness(1.15)}
        .act .ico{font-size:13px;line-height:1}
        .act.ok{border-color:#1f6f3e;color:#4ade80}.act.bad{border-color:#7f1d1d;color:#ff8a8a}
        .act.pz.on{border-color:#a16207;color:#fcd34d;background:#2b2412}
        .box.icons .act.sm .lbl{display:none}
        .body{margin-top:7px;max-height:min(60vh,420px);overflow:auto;overscroll-behavior:contain}
        .box.min .body{display:none}
        .nav{display:flex;align-items:center;gap:6px;background:#1d2024;border:1px solid #23262c;border-radius:8px;padding:5px 8px;margin-bottom:7px}
        .nav .where{flex:1;font-weight:600;overflow-wrap:anywhere;font-size:12px}
        .arr{background:#2a2e35;border:0;border-radius:6px;color:#fff;width:22px;height:20px;cursor:pointer;font-size:13px;line-height:1;padding:0}
        .arr:hover{background:#3a3f47}
        .live{color:#a7f3d0;font-variant-numeric:tabular-nums;margin:0 0 7px 2px;min-height:15px;font-size:11.5px}
        .live:empty{display:none}
        .live.paused{color:#fcd34d}
        .chips{display:flex;gap:5px;margin-bottom:7px}.chips:empty{display:none}
        .chip{flex:1;display:inline-flex;align-items:center;gap:5px;justify-content:center;background:#1d2024;border:1px solid #23262c;
              border-radius:7px;padding:4px 6px;font-size:11px;color:#9aa0aa}
        .chip b{color:#f3f4f6;font-weight:700}
        .dot{width:6px;height:6px;border-radius:50%}
        .dot.ok{background:#22c55e}.dot.amber{background:#f0a830}.dot.bad{background:#ef4444}
        .failrow{display:flex;margin-bottom:7px}
        .reason{flex:1;min-width:0;background:#1d2024;border:1px solid #2a2e35;border-radius:7px;color:#f3f4f6;font:inherit;font-size:11.5px;padding:5px 7px}
        .reason::placeholder{color:#6b7280}
        .lstatus{font-size:11.5px;margin:0 0 6px 2px}.lstatus:empty{display:none}
        .lstatus.ok{color:#4ade80}.lstatus.err{color:#ff8a8a}
        .learn{border-top:1px solid #2a2e35;margin:6px 0 0;padding-top:6px}.learn:empty{display:none}
        .lhead{font-weight:600;margin-bottom:4px}.item{font-size:11.5px;margin:5px 0;overflow-wrap:anywhere}
        .item .q{color:#9aa0aa}.item button,.learn>button{padding:2px 7px;margin:3px 4px 0 0;font-size:11.5px;background:#2a2e35;border:0;border-radius:6px;color:#fff;cursor:pointer}
        .item button:disabled,.learn>button:disabled{opacity:.5;cursor:default}
        .lhead.conf{color:#f0a830}.item.conf{border-left:2px solid #f0a830;padding-left:6px}
      </style>
      <div class="box icons" id="box">
        <div class="bar" id="bar">
          <span class="brand">JobFill</span>
          <span class="sp"></span>
          <input id="opacity" class="opa" type="range" min="35" max="100" value="100" title="Transparency">
          <button id="iconsBtn" class="mini" title="Show button labels">Icons</button>
          <button id="posBtn" class="mini" title="Move to another corner">⌖</button>
          <button id="min" class="mini" title="Minimise (the buttons stay)">–</button>
        </div>
        <div class="tools" id="tools">
          <button id="scan" class="scan" title="Fill this page (Alt+Shift+F)">⚡ Scan &amp; Fill</button>
          <button id="pause" class="act pz" title="Pause filling on this tab"><span class="ico">⏸</span><span class="lbl">Pause</span></button>
          <span class="qacts" id="acts">
            <button id="toggle" class="act sm" title="Run the queue"><span class="ico">▶</span><span class="lbl">Run queue</span></button>
            <button id="applied" class="act sm ok" title="Mark Applied &amp; open next (Alt+Shift+A)"><span class="ico">✓</span><span class="lbl">Applied</span></button>
            <button id="skip" class="act sm" title="Skip — couldn’t apply (Alt+Shift+S)"><span class="ico">⊘</span><span class="lbl">Skip</span></button>
            <button id="fail" class="act sm bad" title="Mark failed (reason below)"><span class="ico">!</span><span class="lbl">Fail</span></button>
          </span>
        </div>
        <div class="body" id="body">
          <div class="nav" id="navrow">
            <span class="where" id="where"></span>
            <button id="prev" class="arr" title="Previous job">‹</button>
            <button id="next2" class="arr" title="Next job">›</button>
          </div>
          <div class="live" id="live"></div>
          <div class="chips" id="chips"></div>
          <div class="failrow" id="failrow"><input id="reason" class="reason" placeholder="fail reason (optional)"></div>
          <div class="lstatus" id="lstatus"></div>
          <div class="learn" id="learn"></div>
          <div class="learn" id="empty"></div>
        </div>
      </div>`;
    const send = (type, extra) => chrome.runtime.sendMessage({ type, ...extra });
    panelRoot.getElementById('scan').onclick = () => autoInit(true).catch(() => {});
    panelRoot.getElementById('pause').onclick = () => setPaused(!paused, { share: true });
    panelRoot.getElementById('prev').onclick = () => send('GO', { delta: -1 });
    panelRoot.getElementById('next2').onclick = () => send('GO', { delta: 1 });
    panelRoot.getElementById('toggle').onclick = async () => {
      let running = false;
      try { const { queue } = await chrome.storage.local.get('queue'); running = !!(queue && queue.running); } catch { /* ignore */ }
      send(running ? 'PAUSE' : 'START');
    };
    panelRoot.getElementById('applied').onclick = () => send('NEXT', { notes: '' });
    panelRoot.getElementById('skip').onclick = () => send('SKIP', { reason: 'Did not apply (skipped)' });
    panelRoot.getElementById('fail').onclick = () => send('FAIL', { reason: panelRoot.getElementById('reason').value.trim() || 'Marked failed' });

    document.documentElement.appendChild(host);
    applyMode();
    updatePauseButton();
    initPanelChrome(host);
  }

  /** Queue tab: nav, counts and queue buttons. A page you opened yourself (or one where only an
   *  embedded form was filled) has no queue row, so those are hidden. */
  function applyMode() {
    if (!panelRoot) return;
    const queue = !!(ctx && !ctx.auto);
    for (const id of ['navrow', 'chips', 'acts', 'failrow']) {
      const el = panelRoot.getElementById(id);
      if (el) el.style.display = queue ? '' : 'none';
    }
    panelRoot.getElementById('scan').textContent = queue ? '⚡ Scan & Fill' : '⚡ Fill again';
    if (queue) updatePanelState();
  }

  function updatePauseButton() {
    if (!panelRoot) return;
    const b = panelRoot.getElementById('pause');
    b.classList.toggle('on', paused);
    b.querySelector('.ico').textContent = paused ? '▶' : '⏸';
    b.querySelector('.lbl').textContent = paused ? 'Resume' : 'Pause';
    b.title = paused ? 'Resume filling on this tab' : 'Pause filling on this tab';
  }

  function chipEl(kind, label, n) {
    const c = document.createElement('span');
    c.className = 'chip';
    const d = document.createElement('span');
    d.className = 'dot ' + kind;
    const b = document.createElement('b');
    b.textContent = n;
    c.append(d, document.createTextNode(label + ' '), b);
    return c;
  }

  /** Keep the queue-driven bits of the panel (counts, Run/Stop queue) in sync with storage. */
  async function updatePanelState() {
    if (!panelRoot || !ctx || ctx.auto) return;
    let queue;
    try { ({ queue } = await chrome.storage.local.get('queue')); } catch { return; }
    const rows = (queue && queue.rows) || [];
    const tg = panelRoot.getElementById('toggle');
    if (tg) {
      const running = !!(queue && queue.running);
      tg.querySelector('.ico').textContent = running ? '⏹' : '▶';
      tg.querySelector('.lbl').textContent = running ? 'Stop queue' : 'Run queue';
      tg.title = running ? 'Stop the queue after this job (this page keeps its answers)' : 'Run the queue';
    }
    const chips = panelRoot.getElementById('chips');
    if (chips) {
      if (!rows.length) { chips.replaceChildren(); return; }
      const c = (s) => rows.filter((r) => (r.status || 'Pending') === s).length;
      chips.replaceChildren(
        chipEl('ok', 'App', c('Applied')),
        chipEl('amber', 'Pend', c('Pending') + c('Opened')),
        chipEl('bad', 'Fail', c('Failed')),
      );
    }
  }

  /** Dragging, transparency, minimise, corner-snapping, icon/label toggle — all remembered.
   *  The panel is kept on screen as it grows: a corner panel re-snaps (so a bottom one grows
   *  upward), a dragged one is pulled back inside the window. */
  function initPanelChrome(host) {
    const box = panelRoot.getElementById('box');
    const bar = panelRoot.getElementById('bar');
    const slider = panelRoot.getElementById('opacity');
    const minBtn = panelRoot.getElementById('min');
    const posBtn = panelRoot.getElementById('posBtn');
    const iconsBtn = panelRoot.getElementById('iconsBtn');
    let prefs = {};
    let ready = false;
    const save = () => { try { chrome.storage.local.set({ panelPrefs: prefs }); } catch { /* ignore */ } };

    const snapCorner = (corner) => {
      const w = host.offsetWidth, h = host.offsetHeight, m = 14;
      const x = /l$/.test(corner) ? m : window.innerWidth - w - m;
      const y = /^t/.test(corner) ? m : window.innerHeight - h - m;
      host.style.left = Math.max(4, x) + 'px'; host.style.top = Math.max(4, y) + 'px'; host.style.right = 'auto'; host.style.bottom = 'auto';
      posBtn.title = 'Move to another corner (now ' + CORNER_LABEL[corner] + ')';
    };
    const clampXY = (x, y) => [
      Math.max(4, Math.min(window.innerWidth - host.offsetWidth - 4, x)),
      Math.max(4, Math.min(window.innerHeight - host.offsetHeight - 4, y)),
    ];
    const place = (x, y) => {
      const [cx, cy] = clampXY(x, y);
      host.style.left = cx + 'px'; host.style.top = cy + 'px'; host.style.right = 'auto'; host.style.bottom = 'auto';
    };
    const keepOnScreen = () => {
      if (!ready || dragging) return;
      if (prefs.corner || prefs.left == null) snapCorner(prefs.corner || 'tr');
      else place(parseInt(host.style.left, 10) || 0, parseInt(host.style.top, 10) || 0);
    };

    slider.addEventListener('input', () => { box.style.opacity = slider.value / 100; prefs.opacity = +slider.value; save(); });
    minBtn.addEventListener('click', () => { const on = box.classList.toggle('min'); minBtn.textContent = on ? '+' : '–'; prefs.min = on; save(); });
    iconsBtn.addEventListener('click', () => {
      const on = box.classList.toggle('icons');
      iconsBtn.textContent = on ? 'Icons' : 'Labels';
      iconsBtn.title = on ? 'Show button labels' : 'Show icons only';
      prefs.icons = on; save();
    });
    posBtn.addEventListener('click', () => {
      const cur = CORNERS.indexOf(prefs.corner || 'tr');
      prefs.corner = CORNERS[(cur + 1) % CORNERS.length];
      delete prefs.left; delete prefs.top; // corner overrides a dragged position
      snapCorner(prefs.corner); save();
    });

    let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
    const onMove = (e) => dragging && place(ox + (e.clientX - sx), oy + (e.clientY - sy));
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      prefs.left = parseInt(host.style.left, 10); prefs.top = parseInt(host.style.top, 10); prefs.corner = null; save();
    };
    bar.addEventListener('pointerdown', (e) => {
      if (e.target.closest('input,button')) return;
      const r = host.getBoundingClientRect();
      ox = r.left; oy = r.top; sx = e.clientX; sy = e.clientY;
      place(r.left, r.top);
      dragging = true;
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
      e.preventDefault();
    });

    try { if (typeof ResizeObserver === 'function') new ResizeObserver(keepOnScreen).observe(box); } catch { /* ignore */ }
    window.addEventListener('resize', keepOnScreen);

    const apply = () => {
      if (prefs.opacity) { slider.value = prefs.opacity; box.style.opacity = prefs.opacity / 100; }
      if (prefs.min) { box.classList.add('min'); minBtn.textContent = '+'; }
      if (prefs.icons === false) { box.classList.remove('icons'); iconsBtn.textContent = 'Labels'; }
      if (prefs.left != null && prefs.top != null) place(prefs.left, prefs.top);
      else snapCorner(prefs.corner || 'tr');
      ready = true;
    };
    try {
      chrome.storage.local.get('panelPrefs')
        .then(({ panelPrefs }) => { prefs = panelPrefs || {}; apply(); })
        .catch(() => apply());
    } catch { apply(); }

    try {
      if (chrome.storage.onChanged) chrome.storage.onChanged.addListener((ch) => { if (ch.queue) updatePanelState(); });
    } catch { /* ignore */ }
  }

  // ---- learning: offer to remember answers the user types -------------------

  function currentValue(f) {
    if (f.type === 'text' || f.type === 'textarea') return f.element.value.trim();
    if (f.type === 'select') {
      const opt = f.element.options[f.element.selectedIndex];
      const text = opt ? clean(opt.textContent) : '';
      return opt && opt.value && !/^(please )?(select|choose|pick)\b/i.test(text) ? text : '';
    }
    if (f.type === 'radio') {
      const on = f.options.find((o) => o.el.checked);
      return on ? on.text : '';
    }
    return '';
  }

  function mk(tag, text, cls) {
    const el = document.createElement(tag);
    if (text) el.textContent = text; // page-derived text is never parsed as HTML
    if (cls) el.className = cls;
    return el;
  }

  let saving = false;

  /** Draw the "Remember for next time?" offers (top frame only) and keep a copy with the background,
   *  so offers you have not answered yet come back on the next page or form step of this tab. */
  function renderLearn({ share = true } = {}) {
    if (!IS_TOP) return;
    if (share) msgBg({ type: 'LEARN_PENDING', items: [...suggestions.values()] });
    if (!suggestions.size && !conflicts.size) { if (!panelRoot) return; }
    else buildPanel(); // a form inside a frame can offer answers even when this frame filled nothing
    const box = panelRoot.getElementById('learn');
    box.replaceChildren();
    renderConflicts(box);
    const items = [...suggestions.entries()];
    if (!items.length) return;
    box.append(mk('div', 'Remember for next time?', 'lhead'));
    for (const [key, s] of items) {
      const row = mk('div', '', 'item');
      row.append(mk('span', s.label.slice(0, 80), 'q'), document.createTextNode(s.source === 'ai' ? ' → (AI) ' : ' → '), mk('b', s.value.slice(0, 80)), mk('br'));
      const save = mk('button', 'Save');
      save.disabled = saving;
      save.onclick = () => saveLearned([s]);
      const no = mk('button', 'Not now');
      no.disabled = saving;
      no.onclick = () => { suggestions.delete(key); renderLearn(); };
      row.append(save, no);
      box.append(row);
    }
    if (items.length > 1) {
      const all = mk('button', 'Save all');
      all.disabled = saving;
      all.onclick = () => saveLearned(items.map(([, s]) => s));
      box.append(all);
    }
  }

  /** "You already saved a different answer" — ask which one to keep. */
  function renderConflicts(box) {
    if (!conflicts.size) return;
    box.append(mk('div', conflicts.size > 1 ? `${conflicts.size} answers differ from what you saved` : 'This answer differs from what you saved', 'lhead conf'));
    for (const [key, c] of conflicts) {
      const row = mk('div', '', 'item conf');
      row.append(mk('span', c.label.slice(0, 80), 'q'), mk('br'),
        document.createTextNode('saved: '), mk('b', c.oldAnswer.slice(0, 80)), mk('br'),
        document.createTextNode(c.source === 'ai' ? 'new (AI): ' : 'new: '), mk('b', c.newAnswer.slice(0, 80)), mk('br'));
      const keepOld = mk('button', 'Keep saved');
      const useNew = mk('button', 'Use new');
      for (const [btn, choice] of [[keepOld, 'old'], [useNew, 'new']]) {
        btn.disabled = saving;
        btn.onclick = () => resolveConflict(key, c, choice);
      }
      row.append(keepOld, useNew);
      box.append(row);
    }
    const all = mk('button', 'Review in Memory page');
    all.onclick = () => msgBg({ type: 'OPEN_MEMORY' });
    box.append(all);
  }

  async function resolveConflict(key, c, choice) {
    saving = true;
    renderLearn({ share: false });
    const res = await msgBg({ type: 'LEARN_RESOLVE', id: c.id, label: c.label, choice });
    saving = false;
    conflicts.delete(key); // resolved, or already resolved elsewhere (e.g. on the Memory page)
    renderLearn({ share: false });
    if (res && res.ok) learnStatus(choice === 'new' ? 'Updated ✓' : 'Kept the saved answer ✓', 'ok');
    else learnStatus((res && res.error) || 'Could not save the choice', 'err');
  }

  function addConflicts(items) {
    for (const c of items || []) {
      if (c && c.label && c.id) conflicts.set(M.normalise(c.label), c);
    }
  }

  let statusTimer = null;
  function learnStatus(text, kind) {
    if (!panelRoot) return;
    const el = panelRoot.getElementById('lstatus');
    clearTimeout(statusTimer);
    el.textContent = text;
    el.className = 'lstatus ' + (kind || '');
    if (kind === 'ok') statusTimer = setTimeout(() => { el.textContent = ''; }, 2500);
  }

  /** Remember answers in this frame (the background tells the other frames, see LEARNED). */
  function rememberLocally(items) {
    for (const { label, value } of items) {
      const key = M.normalise(label);
      suggestions.delete(key);
      if (ctx) ctx.learned = (ctx.learned || []).filter((l) => M.normalise(l.label) !== key).concat({ label, answer: value });
    }
  }

  /** Save answers, and only clear the offer once the background confirms they are stored. A failed
   *  save keeps the offer on screen with the reason, so nothing is lost silently. */
  async function saveLearned(items) {
    const payload = items.map(({ label, value, source }) => (source ? { label, value, source } : { label, value }));
    saving = true;
    renderLearn({ share: false });
    let res;
    try {
      res = await chrome.runtime.sendMessage({ type: 'LEARN', items: payload });
    } catch (err) {
      const msg = String((err && err.message) || err);
      res = { ok: false, error: /context invalidated/i.test(msg) ? 'JobFill was reloaded. Reload this page to save answers here.' : msg };
    }
    saving = false;
    if (res && res.ok === false) {
      if (!IS_TOP) { // the top frame owns the panel: offer them there instead
        for (const s of items) msgBg({ type: 'LEARN_SUGGEST', ...s });
        return false;
      }
      for (const s of items) suggestions.set(M.normalise(s.label), s);
      renderLearn();
      learnStatus('Could not save: ' + (res.error || 'unknown error'), 'err');
      return false;
    }
    // Answers that clash with a saved one are not stored yet: the user picks one (see renderConflicts).
    const clashed = (res && res.result && res.result.conflicts) || [];
    const clashKeys = new Set(clashed.map((c) => M.normalise(c.label)));
    const stored = items.filter((s) => !clashKeys.has(M.normalise(s.label)));
    rememberLocally(stored);
    for (const s of items) suggestions.delete(M.normalise(s.label));
    if (IS_TOP) addConflicts(clashed); // sub-frames: the background shows them in the top frame
    renderLearn();
    if (clashed.length) learnStatus(stored.length ? `Saved ${stored.length} ✓ · ${clashed.length} differ from a saved answer` : 'You saved a different answer before — pick one below', 'err');
    else learnStatus(items.length > 1 ? `Saved ${items.length} answers ✓` : 'Saved ✓', 'ok');
    return true;
  }

  /** `source` 'ai' marks an AI-written answer: it is offered for review, never saved without asking. */
  function suggest(label, value, source) {
    if (ctx.settings.learnAuto && source !== 'ai') return void saveLearned([{ label, value }]);
    if (IS_TOP) {
      suggestions.set(M.normalise(label), { label, value, source });
      renderLearn();
    } else {
      chrome.runtime.sendMessage({ type: 'LEARN_SUGGEST', label, value, source });
    }
  }

  /** After the AI fills a field, offer to remember its answer, so JobFill's memory grows from AI
   *  answers you keep too. Editing the field afterwards replaces the offer with your version. */
  function offerAiAnswer(f) {
    if (!ctx || ctx.settings.learnPrompt === false || !['text', 'textarea', 'select', 'radio'].includes(f.type)) return;
    const label = clean(f.labelText);
    const value = currentValue(f);
    if (!M.normalise(label) || label.length < 3 || label.length > 200 || !value || value.length > 1000) return;
    if (SENSITIVE.test([label, f.name, f.id, f.placeholder].join(' '))) return;
    suggest(label, value, 'ai');
  }

  /** A change the user made (not one of ours): offer to remember the question and answer. */
  function onUserChange(e) {
    if (passRunning || !ctx || ctx.settings.learnPrompt === false) return;
    const el = (e.composedPath && e.composedPath()[0]) || e.target; // real control, even inside a shadow root
    if (!(el instanceof Element) || !el.matches(CONTROL_SELECTOR)) return;
    const f = scanFields().find((d) => d.element === el || d.options.some((o) => o.el === el));
    if (!f || !['text', 'textarea', 'select', 'radio'].includes(f.type)) return;

    const label = clean(f.labelText);
    const value = currentValue(f);
    const key = M.normalise(label);
    if (!key || label.length < 3 || label.length > 200 || !value || value.length > 1000) return;
    if (SENSITIVE.test([label, f.name, f.id, f.placeholder].join(' '))) return;

    const known = M.resolve(f, ctx);
    if (known && M.normalise(known.value) === M.normalise(value)) {
      suggestions.delete(key); // we already know this answer
      return renderLearn();
    }
    suggest(label, value);
  }
  document.addEventListener('change', onUserChange, true);

  // ---- live status line, e.g. "✢ Filling… (4s · 8/14 fields)" ---------------

  const SPINNER = ['✢', '✳', '✶', '✻', '✽'];
  const live = { phase: 'idle', startedAt: 0, done: 0, total: 0, attention: 0, ai: 0, planning: 0, tick: 0, timer: null };

  function formatElapsed(ms) {
    const s = Math.floor(ms / 1000);
    return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60) + 's';
  }

  function renderLive() {
    if (!panelRoot) return;
    const t = formatElapsed(Date.now() - live.startedAt);
    const spin = SPINNER[live.tick % SPINNER.length];
    let text = '';
    if (live.phase === 'examining') text = `${spin} Examining form… (${t})`;
    else if (live.phase === 'filling') text = `${spin} Filling… (${t} · ${live.done}/${live.total} fields)`;
    else if (live.phase === 'planning') text = `${spin} Asking Gemini about ${live.planning} field(s)… (${t})`;
    else if (live.phase === 'ready') {
      const ai = live.ai ? ` · ${live.ai} AI-suggested (blue)` : '';
      text = `✓ Ready for you to review (${t} · ${live.done}/${live.total} filled · ${live.attention} need attention${ai})`;
    } else if (live.phase === 'paused') {
      text = live.total ? `⏸ Paused (${live.done}/${live.total} fields done) · Resume to fill the rest` : '⏸ Paused · nothing is filled on this tab until you Resume';
    }
    const el = panelRoot.getElementById('live');
    el.textContent = text;
    el.classList.toggle('paused', live.phase === 'paused');
  }

  /** phase: 'examining' | 'filling' | 'planning' | 'ready' | 'paused'. The spinner only animates while working. */
  function setPhase(phase) {
    if (!IS_TOP) return; // only the top frame has a panel
    if (phase === 'examining') Object.assign(live, { startedAt: Date.now(), done: 0, total: 0, attention: 0 });
    live.phase = phase;
    if (phase === 'ready' || phase === 'paused') {
      clearInterval(live.timer);
      live.timer = null;
    } else if (!live.timer) {
      live.timer = setInterval(() => { live.tick++; renderLive(); }, 120);
    }
    renderLive();
  }

  function aggregate() {
    const all = [...frameResults.values()];
    return {
      filled: all.reduce((n, r) => n + r.filled, 0),
      total: all.reduce((n, r) => n + r.total, 0),
      needsAttention: all.flatMap((r) => r.needsAttention),
      ai: all.flatMap((r) => r.ai || []),
    };
  }

  function renderPanel() {
    if (!panelRoot) return;
    const agg = aggregate();
    if (ctx) {
      const where = [ctx.row.company, ctx.row.role].filter(Boolean).join(' · ');
      panelRoot.getElementById('where').textContent = ctx.auto
        ? (where || 'Autofilled this page')
        : `#${ctx.rowIndex + 1}/${ctx.total}` + (where ? ' · ' + where : '');
    }
    const empty = panelRoot.getElementById('empty');
    empty.replaceChildren();
    if (agg.needsAttention.length) {
      empty.append(mk('div', `Left empty (${agg.needsAttention.length})`, 'lhead'));
      for (const label of agg.needsAttention.slice(0, 8)) empty.append(mk('div', label.slice(0, 80), 'item'));
      if (agg.needsAttention.length > 8) empty.append(mk('div', `+${agg.needsAttention.length - 8} more`, 'item q'));
    }
  }

  /** Record this frame's result; the top frame renders and reports the total. */
  function report(result) {
    if (IS_TOP) {
      frameResults.set(FRAME_ID, result);
      renderPanel();
      // FILL_RESULT writes the queue row's notes; ambient auto-fill has no queue row, so skip it.
      if (ctx && !ctx.auto) chrome.runtime.sendMessage({ type: 'FILL_RESULT', ...aggregate() });
    } else if (result.total > 0) {
      chrome.runtime.sendMessage({ type: 'FRAME_RESULT', frame: FRAME_ID, ...result });
    }
  }

  // ---- fill pass -----------------------------------------------------------

  /** One full detect → match → fill → highlight pass. `fromObserver` never overwrites. */
  async function runPass({ fromObserver = false } = {}) {
    if (!ctx || passRunning) return;
    passRunning = true;
    let stopped = false;
    try {
      await tabStateReady; // a tab paused on the previous page stays paused here
      buildPanel();
      applyMode();
      if (paused) { stopped = true; return; }
      ensureStyle();
      if (!prefillDone && adapter.preFill) {
        prefillDone = true;
        await ours(() => adapter.preFill({ fillResume }));
      }
      const overwrite = !fromObserver && !!ctx.settings.overwrite;
      const result = { filled: 0, total: 0, needsAttention: [], ai: [] };
      const unresolved = [];
      setPhase('examining');
      const fields = scanFields();
      live.total = fields.filter((f) => f.type !== 'file' || isResumeField(f)).length;
      setPhase('filling');
      for (const f of fields) {
        if (paused) { stopped = true; break; } // Pause: stop between fields; Resume runs a fresh pass
        // Chat-style flows (Naukri) clear the same box for the next question: fill it again then.
        const reused = adapter.reuseInputs && handled.has(f.element) && !hasValue(f);
        if (reused) handled.delete(f.element);
        if (fromObserver && handled.has(f.element)) {
          result.total++; result.filled++;
          live.done = result.total;
          continue;
        }
        const outcome = await processField(f, overwrite);
        if (outcome === null) continue;
        result.total++;
        live.done = result.total;
        if (outcome === 'filled') {
          result.filled++;
          handled.add(f.element);
          highlight(f, 'ok');
        } else {
          const label = clean(f.labelText).slice(0, 40) || f.name || f.id || f.type;
          f.attnText = isResumeField(f) ? label + ' (upload manually)' : label;
          result.needsAttention.push(f.attnText);
          highlight(f, 'attn');
          if (PLANNABLE.includes(f.type)) unresolved.push(f);
        }
        live.done = result.total;
      }
      if (!stopped && unresolved.length && planEnabled()) await planUnresolved(unresolved, result);
      if (paused) stopped = true;
      lastPassAt = Date.now();
      lastResult = result;
      report(result);
    } catch (err) {
      log('pass failed', err); // a failure here must never break the page
    } finally {
      passRunning = false;
      if (lastResult) {
        Object.assign(live, { done: lastResult.filled, total: lastResult.total, attention: lastResult.needsAttention.length, ai: lastResult.ai.length });
      }
      setPhase(stopped || paused ? 'paused' : 'ready');
    }
  }

  /** Pause or resume filling on this tab. `share` tells the background, which keeps the state for
   *  this tab and passes it to every frame (an embedded form pauses with the page around it). */
  function setPaused(on, { share = false } = {}) {
    on = !!on;
    if (share) msgBg({ type: 'SET_PAUSED', paused: on });
    if (paused === on) return;
    paused = on;
    updatePauseButton();
    if (on) {
      clearTimeout(observerTimer);
      observerTimer = null;
      if (!passRunning && panelRoot) setPhase('paused'); // a running pass stops at the next field
    } else if (ctx) {
      runPass({ fromObserver: true }); // fills only what is still empty: anything typed meanwhile stays
    } else if (panelRoot) {
      setPhase('ready');
    }
  }

  // ---- SPA / multi-step watcher -------------------------------------------

  const OBSERVE_OPTS = { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] };

  /** Mutations inside a shadow root (LinkedIn's Easy Apply) never reach document.body's observer. */
  function observeShadowRoots(obs) {
    let extra = [];
    try { extra = adapter.watchRoots ? adapter.watchRoots(document) : []; } catch { /* ignore */ }
    for (const r of [...formRoots(), ...extra]) {
      const sr = r.nodeType === 11 ? r : r.getRootNode && r.getRootNode();
      if (!obs.jfRoots) obs.jfRoots = new WeakSet();
      if (sr && sr !== document && sr.host && !obs.jfRoots.has(sr)) {
        obs.jfRoots.add(sr);
        obs.observe(sr, OBSERVE_OPTS);
      }
    }
  }

  function startObserver() {
    if (observer || !document.body) return;
    observer = new MutationObserver((mutations) => {
      const relevant = mutations.some((m) => m.type === 'attributes' ||
        [...m.addedNodes].some((n) => n.nodeType === 1 && n.id !== 'jobfill-panel' && n.id !== 'jobfill-style'));
      if (!relevant || paused || observerTimer || refillCount >= (adapter.refillMax || REFILL_MAX)) return;
      observeShadowRoots(observer);
      if (!formRoots().length) return; // e.g. LinkedIn with the Easy Apply dialog closed: nothing to refill
      const wait = Math.max(REFILL_MIN_GAP_MS - (Date.now() - lastPassAt), 300);
      observerTimer = setTimeout(async () => {
        observerTimer = null;
        if (paused) return;
        refillCount++;
        await runPass({ fromObserver: true });
      }, wait);
    });
    // Steps are revealed either by inserting nodes or by toggling style/class/hidden.
    observer.observe(document.body, OBSERVE_OPTS);
    observeShadowRoots(observer);
  }

  // ---- messaging -----------------------------------------------------------

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'FILL') {
      stopWaiting();
      ctx = msg;
      adapter = globalThis.JobFillAdapters ? globalThis.JobFillAdapters.detect(location.href) : adapter;
      prefillDone = false;
      refillCount = 0;
      planCalls = 0;
      runPass().then(startObserver);
    } else if (msg.type === 'REFILL') {
      runPass();
    } else if (msg.type === 'LEARN_SUGGEST' && IS_TOP) {
      suggestions.set(M.normalise(msg.label), { label: msg.label, value: msg.value, source: msg.source });
      renderLearn();
    } else if (msg.type === 'LEARNED') {
      // Saved from any frame of this tab: every frame fills with it from now on.
      rememberLocally((msg.items || []).map((i) => ({ label: String(i.label || ''), value: String(i.value == null ? '' : i.value) })));
      if (IS_TOP) renderLearn();
    } else if (msg.type === 'LEARN_CONFLICTS' && IS_TOP) {
      addConflicts(msg.items);
      renderLearn({ share: false });
    } else if (msg.type === 'PAUSED') {
      setPaused(msg.paused);
    } else if (msg.type === 'FRAME_RESULT' && IS_TOP) {
      frameResults.set(msg.frame, { filled: msg.filled, total: msg.total, needsAttention: msg.needsAttention, ai: msg.ai || [] });
      buildPanel(); // an embedded form was filled even if this frame had nothing to fill
      renderPanel();
      if (ctx && !ctx.auto) chrome.runtime.sendMessage({ type: 'FILL_RESULT', ...aggregate() });
    } else if (msg.type === 'SCAN_FILL') {
      // "Scan & fill this page" from the popup: fill now, whatever the page looks like.
      autoInit(true).catch(() => {});
    }
  });

  // ---- ambient auto-fill: fill a job application the moment the page opens ----
  // Runs from the declared content script on every page. It fills from your stored profile just
  // like a password manager, without needing the sheet queue. It stays silent unless the page
  // looks like a real application form, and stands down on the tab the sheet queue is driving.

  const ATS = /greenhouse|lever\.co|myworkday|workday|ashbyhq|icims|workable|smartrecruiters|bamboohr|jobvite|recruitee|zohorecruit|teamtailor|breezy|docs\.google\.com\/forms|naukri|unstop\.com|indeed|linkedin\.com\/jobs|wellfound|internshala|freshteam|darwinbox|keka|phenom|successfactors|taleo/i;
  const AUTO_DEFAULTS = { overwrite: false, learnPrompt: true, learnAuto: false, fuzzyResume: true, geminiEnabled: false, geminiPlan: false, autoFillOnOpen: true };
  // Mirrors background.js aiReady(): the selected provider is set up (keys themselves never reach pages).
  const hasAiKey = (s) => {
    const has = (v) => !!String(v || '').trim();
    if (s.aiProvider === 'ollama') return true; // local; base URL and model have defaults
    if (s.aiProvider === 'custom') return has(s.customBaseUrl) && has(s.customModel);
    return has(s.aiProvider === 'kimi' ? s.kimiKey : s.geminiKey);
  };

  const pageRole = () => {
    const h = document.querySelector('h1');
    return clean((h && h.textContent) || document.title || '').slice(0, 140);
  };
  const pageCompany = () => {
    try { return location.hostname.replace(/^www\./, '').split('.')[0]; } catch { return ''; }
  };

  async function msgBg(m) {
    try { return await chrome.runtime.sendMessage(m); } catch { return null; }
  }

  async function autoInit(force) {
    if (ctx) { if (force) runPass(); return; } // already active: just refill when forced
    let data;
    try { data = await chrome.storage.local.get(['profile', 'settings', 'resumes', 'resume', 'resumeRules', 'defaultResumeId', 'learned']); }
    catch { return; }
    if (!data.profile) return; // nothing to fill from yet
    const settings = { ...AUTO_DEFAULTS, ...(data.settings || {}) };
    if (!force && settings.autoFillOnOpen === false) return;

    adapter = globalThis.JobFillAdapters ? globalThis.JobFillAdapters.detect(location.href) : adapter;

    // On open, only act on something that looks like a job application (enough fields we can answer,
    // or a known ATS/job host). When the user clicks "Scan & fill" (force), skip the gate entirely.
    if (!force) {
      const probe = { profile: data.profile, row: {}, headers: [], learned: data.learned || [] };
      const answerable = scanFields()
        .filter((f) => ['text', 'textarea', 'select', 'radio', 'combobox', 'checkboxgroup', 'editable'].includes(f.type) && M.resolve(f, probe)).length;
      const isAts = ATS.test(location.href) || adapter.name !== 'generic'; // site adapters scope to the real form
      if (!isAts && answerable < 3) return; // generic page: need a few answerable fields
      if (isAts && answerable < 1) { waitForForm(); return; } // job site before its form opens (Easy Apply, Naukri questions)

      const q = await msgBg({ type: 'IS_QUEUE_TAB' });
      if (q && q.ok && q.result && q.result.queue) return; // the sheet queue is driving this tab
      if (ctx) return; // a FILL arrived while we were asking
    }

    const resumes = globalThis.JobFillResumes ? globalThis.JobFillResumes.withLegacy(data) : [];
    const row = { role: pageRole(), company: pageCompany(), link: location.href };
    let resume = null;
    if (resumes.length && globalThis.JobFillResumes) {
      const pick = globalThis.JobFillResumes.pickResume(row, { resumes, rules: data.resumeRules || [], defaultId: data.defaultResumeId, fuzzy: settings.fuzzyResume });
      resume = (pick && pick.resume) || null;
    }
    ctx = {
      profile: data.profile,
      row,
      headers: [],
      settings: { ...settings, geminiKey: undefined, kimiKey: undefined, customKey: undefined, geminiHasKey: hasAiKey(data.settings || {}) },
      resume,
      learned: data.learned || [],
      rowIndex: 0,
      total: 1,
      auto: true,
    };
    stopWaiting();
    prefillDone = false;
    refillCount = 0;
    planCalls = 0;
    runPass().then(startObserver);
  }

  // This tab's pause and unsaved "Remember?" offers, kept by the background across pages and steps.
  const tabStateReady = Promise.race([
    msgBg({ type: 'TAB_STATE' }).then((res) => {
      const state = res && res.ok && res.result;
      if (!state) return;
      if (state.paused) setPaused(true);
      if (IS_TOP && Array.isArray(state.pending) && state.pending.length) {
        for (const s of state.pending) {
          if (s && s.label && s.value && !suggestions.has(M.normalise(s.label))) suggestions.set(M.normalise(s.label), s);
        }
        renderLearn({ share: false });
      }
    }).catch(() => {}),
    sleep(1500), // never hold a fill up for long if the background is slow to answer
  ]);

  // On a job site whose form opens later (LinkedIn's Easy Apply dialog, Naukri's question drawer,
  // an Unstop registration modal), keep checking quietly as the page changes and fill once it appears.
  const WAIT_GAP_MS = 1000;
  const WAIT_MAX_CHECKS = 600;
  let waitObserver = null;
  let waitTimer = null;
  let waitChecks = 0;

  function stopWaiting() {
    if (waitObserver) waitObserver.disconnect();
    waitObserver = null;
    if (waitTimer) clearTimeout(waitTimer);
    waitTimer = null;
  }

  function waitForForm() {
    if (waitObserver || ctx || !document.body || waitChecks >= WAIT_MAX_CHECKS) return;
    const check = () => {
      if (waitTimer) return;
      waitTimer = setTimeout(() => {
        waitTimer = null;
        if (ctx || ++waitChecks > WAIT_MAX_CHECKS) { stopWaiting(); return; }
        observeShadowRoots(waitObserver);
        autoInit().catch(() => {});
      }, WAIT_GAP_MS);
    };
    waitObserver = new MutationObserver(check);
    waitObserver.observe(document.body, { childList: true, subtree: true });
    observeShadowRoots(waitObserver);
  }

  // Give the page a moment to settle, then try (top frame and each sub-frame independently).
  setTimeout(() => { autoInit().catch(() => {}); }, 400);
})();
