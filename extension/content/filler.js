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

  function byIds(ids) {
    return clean(
      String(ids || '')
        .split(/\s+/)
        .map((id) => cleanLabel(document.getElementById(id)))
        .join(' ')
    );
  }

  /** The label belonging to this one control (for radios: the option text). */
  function ownLabel(el) {
    if (el.labels && el.labels.length) return cleanLabel(el.labels[0]);
    const wrapping = el.closest('label');
    if (wrapping) return cleanLabel(wrapping);
    return byIds(el.getAttribute('aria-labelledby')) || clean(el.getAttribute('aria-label'));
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
      const g = byIds(grp.getAttribute('aria-labelledby')) || clean(grp.getAttribute('aria-label'));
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
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (tag === 'input' && SKIP_INPUT_TYPES.has(type)) continue;
      if (type !== 'file' && !isVisible(el)) continue;

      if (type === 'file') {
        fields.push(describe(el, { type: 'file', labelText: ownLabel(el) || groupLabel(el) }));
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
          labelText: ownLabel(el) || groupLabel(el),
          options: [...el.options].map((o) => ({ text: clean(o.textContent), value: o.value, el: o })),
        }));
      } else if (el.getAttribute('role') === 'listbox' || el.getAttribute('role') === 'combobox') {
        fields.push(describe(el, { type: 'combobox', labelText: ownLabel(el) || groupLabel(el) }));
      } else if (tag === 'textarea' || tag === 'input') {
        fields.push(describe(el, {
          type: tag === 'textarea' ? 'textarea' : 'text',
          labelText: ownLabel(el) || groupLabel(el) || clean(el.getAttribute('placeholder')),
        }));
      } else {
        fields.push(describe(el, { type: 'editable', labelText: ownLabel(el) || groupLabel(el) }));
      }
    }
    return fields;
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

  function fire(el, names) {
    for (const n of names) {
      const Ev = n === 'input' && window.InputEvent ? InputEvent : Event;
      el.dispatchEvent(new Ev(n, { bubbles: true, cancelable: n !== 'blur' }));
    }
  }

  /** Native value setter so React/Angular/Vue controlled inputs register the change. */
  function setNativeValue(el, value) {
    const win = el.ownerDocument.defaultView;
    const proto = el instanceof win.HTMLTextAreaElement ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    el.focus();
    setter.call(el, value);
    fire(el, ['input', 'change', 'blur']);
  }

  function fillText(f, value) {
    setNativeValue(f.element, value);
    return f.element.value !== ''; // e.g. a number input rejects non-numeric text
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
    if (el.matches('input')) setNativeValue(el, value);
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
    const file = collectFields(document).find(isResumeField);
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

  async function askGemini(f) {
    const s = ctx.settings;
    const wordy = f.labelText.trim().split(/\s+/).length >= 4;
    if (!s.geminiEnabled || !s.geminiHasKey || !['textarea', 'text'].includes(f.type) || f.labelText.length < 8 || (f.type === 'text' && !wordy)) return null;
    const prompt =
      'You are filling in a job application for the candidate described below. ' + OPEN_ENDED_RULES +
      'Answer the question in first person, plain text, at most 120 words, no preamble.\n\n' +
      'Candidate profile (JSON):\n' + JSON.stringify(ctx.profile) + '\n\n' +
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
      if (f.type === 'file') {
        if (!isResumeField(f)) return null; // other uploads are not counted
        if (hasValue(f) && !overwrite) return 'filled';
        return fillFile(f) ? 'filled' : 'attention';
      }
      if (f.type !== 'checkbox' && hasValue(f) && !overwrite) return 'filled';

      const hit = M.resolve(f, ctx);
      let value = hit && hit.value;
      if (value == null && !ctx.settings.geminiPlan) value = await askGemini(f); // the plan step covers it otherwise
      if (value == null) return 'attention';
      const applied = await FILLERS[f.type](f, value);
      if (!applied) {
        f.problem = f.options.length ? `"${value}" matches none of the options` : `"${value}" could not be entered`;
        return 'attention';
      }
      if (isInvalid(f)) {
        f.problem = `the page rejects "${value}": ${f.element.validationMessage}`;
        clearField(f); // never leave a value the form refuses
        return 'attention';
      }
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
      const value = String(raw).trim();
      if (!value) continue;
      if (f.options.length && !M.bestOption(value, f.options)) continue; // not an option on this form
      let ok = false;
      try { ok = await FILLERS[f.type](f, value); } catch { ok = false; }
      if (ok && isInvalid(f)) { clearField(f); ok = false; }
      if (!ok) continue;
      handled.add(f.element);
      highlight(f, 'ai');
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

  function buildPanel() {
    if (!IS_TOP || panelRoot) return;
    const host = document.createElement('div');
    host.id = 'jobfill-panel';
    host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;';
    panelRoot = host.attachShadow({ mode: 'open' });
    panelRoot.innerHTML = `
      <style>
        .box{font:13px/1.4 system-ui,sans-serif;background:#16181c;color:#f3f4f6;border:1px solid #2a2e35;border-radius:12px;
             padding:8px 12px 10px;box-shadow:0 10px 30px rgba(0,0,0,.45);width:270px;transition:opacity .1s}
        .hdr{display:flex;align-items:center;justify-content:space-between;gap:8px;cursor:move;user-select:none;margin:-2px -4px 6px;padding:3px 4px;border-radius:7px}
        .hdr:hover{background:#1d2024}
        .title{font-weight:700;display:flex;align-items:center;gap:5px}.title .d{color:#ff5a1f}
        .ctrls{display:flex;align-items:center;gap:7px}
        .opa{width:60px;height:4px;cursor:pointer;accent-color:#ff5a1f}
        .icon{background:#2a2e35;border:0;border-radius:6px;color:#f3f4f6;width:22px;height:20px;padding:0;cursor:pointer;font-size:14px;line-height:1}
        .icon:hover{background:#3a3f47}
        .sub{color:#9aa0aa;font-size:12px;margin-bottom:8px}
        .live{color:#a7f3d0;font-variant-numeric:tabular-nums;margin-bottom:4px;min-height:18px}
        .stat{margin-bottom:8px}.attn{color:#f0a830}
        .learn{border-top:1px solid #2a2e35;margin:0 0 8px;padding-top:6px}.learn:empty{display:none}
        .lhead{font-weight:600;margin-bottom:4px}.item{font-size:12px;margin:5px 0;overflow-wrap:anywhere}
        .item .q{color:#9aa0aa}.item button{padding:2px 7px;margin:3px 4px 0 0;font-size:12px}
        .btns{display:flex;flex-wrap:wrap;gap:6px}
        button{font:inherit;border:0;border-radius:7px;padding:5px 9px;cursor:pointer;background:#2a2e35;color:#fff}
        button.primary{background:#ff5a1f}button.warn{background:#b45309}button:hover{filter:brightness(1.12)}
        .box.min .body{display:none}.box.min{width:auto}
      </style>
      <div class="box" id="box">
        <div class="hdr" id="hdr">
          <span class="title"><span class="d">◆</span> JobFill</span>
          <span class="ctrls">
            <input id="opacity" class="opa" type="range" min="35" max="100" value="100" title="Transparency">
            <button id="min" class="icon" title="Minimise / expand">–</button>
          </span>
        </div>
        <div class="body" id="body">
          <div class="sub" id="where"></div>
          <div class="live" id="live"></div>
          <div class="stat" id="stat">Waiting…</div>
          <div class="learn" id="empty"></div>
          <div class="learn" id="learn"></div>
          <div class="btns">
            <button id="refill">Refill</button>
            <button id="next" class="primary">Mark Applied &amp; Next</button>
            <button id="skip">Skip</button>
            <button id="fail" class="warn">Mark Failed</button>
          </div>
        </div>
      </div>`;
    const send = (type, extra) => chrome.runtime.sendMessage({ type, ...extra });
    const done = (label) => { panelRoot.getElementById('stat').textContent = label; };
    panelRoot.getElementById('refill').onclick = () => send('REFILL');
    // Two-step: first click arms the button for 3s, second click confirms.
    const nextBtn = panelRoot.getElementById('next');
    let armTimer = null;
    const disarm = () => { clearTimeout(armTimer); armTimer = null; nextBtn.innerHTML = 'Mark Applied &amp; Next'; };
    nextBtn.onclick = () => {
      if (!armTimer) {
        nextBtn.textContent = 'Confirm: Applied?';
        armTimer = setTimeout(disarm, 3000);
        return;
      }
      disarm();
      send('NEXT', { notes: '' });
      done('Marked Applied ✓');
    };
    panelRoot.getElementById('skip').onclick = () => { send('SKIP', { reason: 'Skipped by user' }); done('Skipped'); };
    panelRoot.getElementById('fail').onclick = () => { send('FAIL', { reason: 'Marked failed by user' }); done('Marked Failed'); };
    // Ambient auto-fill has no sheet queue: hide the queue controls, keep a local "Fill again".
    if (ctx && ctx.auto) {
      for (const id of ['next', 'skip', 'fail']) { const b = panelRoot.getElementById(id); if (b) b.style.display = 'none'; }
      const r = panelRoot.getElementById('refill');
      r.textContent = 'Fill again';
      r.onclick = () => runPass();
    }
    document.documentElement.appendChild(host);
    makePanelMovable(host);
  }

  /** Make the panel draggable by its header, add a transparency slider and minimise, and remember them. */
  function makePanelMovable(host) {
    const box = panelRoot.getElementById('box');
    const hdr = panelRoot.getElementById('hdr');
    const slider = panelRoot.getElementById('opacity');
    const minBtn = panelRoot.getElementById('min');
    let prefs = {};
    const save = () => { try { chrome.storage.local.set({ panelPrefs: prefs }); } catch { /* ignore */ } };
    const clamp = (x, y) => [
      Math.max(4, Math.min(window.innerWidth - host.offsetWidth - 4, x)),
      Math.max(4, Math.min(window.innerHeight - host.offsetHeight - 4, y)),
    ];
    const place = (x, y) => {
      const [cx, cy] = clamp(x, y);
      host.style.left = cx + 'px'; host.style.top = cy + 'px';
      host.style.right = 'auto'; host.style.bottom = 'auto';
    };

    slider.addEventListener('input', () => { box.style.opacity = slider.value / 100; prefs.opacity = +slider.value; save(); });
    minBtn.addEventListener('click', () => { const on = box.classList.toggle('min'); minBtn.textContent = on ? '+' : '–'; prefs.min = on; save(); });

    let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
    const onMove = (e) => dragging && place(ox + (e.clientX - sx), oy + (e.clientY - sy));
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      prefs.left = parseInt(host.style.left, 10); prefs.top = parseInt(host.style.top, 10); save();
    };
    hdr.addEventListener('pointerdown', (e) => {
      if (e.target.closest('input,button')) return; // let the slider / buttons work
      const r = host.getBoundingClientRect();
      ox = r.left; oy = r.top; sx = e.clientX; sy = e.clientY;
      place(r.left, r.top);
      dragging = true;
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
      e.preventDefault();
    });

    // restore last position / transparency / minimised state
    try {
      chrome.storage.local.get('panelPrefs').then(({ panelPrefs }) => {
        prefs = panelPrefs || {};
        if (prefs.opacity) { slider.value = prefs.opacity; box.style.opacity = prefs.opacity / 100; }
        if (prefs.min) { box.classList.add('min'); minBtn.textContent = '+'; }
        if (prefs.left != null && prefs.top != null) place(prefs.left, prefs.top);
      }).catch(() => {});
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

  function renderLearn() {
    if (!panelRoot) return;
    const box = panelRoot.getElementById('learn');
    box.replaceChildren();
    const items = [...suggestions.entries()];
    if (!items.length) return;
    box.append(mk('div', 'Remember for next time?', 'lhead'));
    for (const [key, s] of items) {
      const row = mk('div', '', 'item');
      row.append(mk('span', s.label.slice(0, 80), 'q'), document.createTextNode(' → '), mk('b', s.value.slice(0, 80)), mk('br'));
      const save = mk('button', 'Save');
      save.onclick = () => saveLearned([s]);
      const no = mk('button', 'Not now');
      no.onclick = () => { suggestions.delete(key); renderLearn(); };
      row.append(save, no);
      box.append(row);
    }
    if (items.length > 1) {
      const all = mk('button', 'Save all');
      all.onclick = () => saveLearned(items.map(([, s]) => s));
      box.append(all);
    }
  }

  function saveLearned(items) {
    chrome.runtime.sendMessage({ type: 'LEARN', items });
    for (const { label, value } of items) {
      const key = M.normalise(label);
      suggestions.delete(key);
      ctx.learned = (ctx.learned || []).filter((l) => M.normalise(l.label) !== key).concat({ label, answer: value });
    }
    renderLearn();
  }

  function suggest(label, value) {
    if (ctx.settings.learnAuto) return saveLearned([{ label, value }]);
    if (IS_TOP) {
      suggestions.set(M.normalise(label), { label, value });
      renderLearn();
    } else {
      chrome.runtime.sendMessage({ type: 'LEARN_SUGGEST', label, value });
    }
  }

  /** A change the user made (not one of ours): offer to remember the question and answer. */
  function onUserChange(e) {
    if (passRunning || !ctx || ctx.settings.learnPrompt === false) return;
    const el = e.target;
    if (!(el instanceof Element) || !el.matches(CONTROL_SELECTOR)) return;
    const f = collectFields(document).find((d) => d.element === el || d.options.some((o) => o.el === el));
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
    }
    panelRoot.getElementById('live').textContent = text;
  }

  /** phase: 'examining' | 'filling' | 'ready'. The spinner only animates while working. */
  function setPhase(phase) {
    if (!IS_TOP) return; // only the top frame has a panel
    if (phase === 'examining') Object.assign(live, { startedAt: Date.now(), done: 0, total: 0, attention: 0 });
    live.phase = phase;
    if (phase === 'ready') {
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
    if (!panelRoot || !ctx) return;
    const agg = aggregate();
    const where = [ctx.row.company, ctx.row.role].filter(Boolean).join(' · ');
    panelRoot.getElementById('where').textContent = ctx.auto
      ? (where || 'Autofilled this page')
      : `Row ${ctx.rowIndex + 1} of ${ctx.total}` + (where ? ' · ' + where : '');
    panelRoot.getElementById('stat').innerHTML =
      `Filled ${agg.filled} / ${agg.total} fields · <span class="attn">${agg.needsAttention.length} need attention</span>`;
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
      if (!(ctx && ctx.auto)) chrome.runtime.sendMessage({ type: 'FILL_RESULT', ...aggregate() });
    } else if (result.total > 0) {
      chrome.runtime.sendMessage({ type: 'FRAME_RESULT', frame: FRAME_ID, ...result });
    }
  }

  // ---- fill pass -----------------------------------------------------------

  /** One full detect → match → fill → highlight pass. `fromObserver` never overwrites. */
  async function runPass({ fromObserver = false } = {}) {
    if (!ctx || passRunning) return;
    passRunning = true;
    try {
      ensureStyle();
      buildPanel();
      if (!prefillDone && adapter.preFill) {
        prefillDone = true;
        await adapter.preFill({ fillResume });
      }
      const overwrite = !fromObserver && !!ctx.settings.overwrite;
      const result = { filled: 0, total: 0, needsAttention: [], ai: [] };
      const unresolved = [];
      setPhase('examining');
      const fields = collectFields(document);
      live.total = fields.filter((f) => f.type !== 'file' || isResumeField(f)).length;
      setPhase('filling');
      for (const f of fields) {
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
      if (unresolved.length && planEnabled()) await planUnresolved(unresolved, result);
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
      setPhase('ready');
    }
  }

  // ---- SPA / multi-step watcher -------------------------------------------

  function startObserver() {
    if (observer || !document.body) return;
    observer = new MutationObserver((mutations) => {
      const relevant = mutations.some((m) => m.type === 'attributes' ||
        [...m.addedNodes].some((n) => n.nodeType === 1 && n.id !== 'jobfill-panel' && n.id !== 'jobfill-style'));
      if (!relevant || observerTimer || refillCount >= REFILL_MAX) return;
      const wait = Math.max(REFILL_MIN_GAP_MS - (Date.now() - lastPassAt), 300);
      observerTimer = setTimeout(async () => {
        observerTimer = null;
        refillCount++;
        await runPass({ fromObserver: true });
      }, wait);
    });
    // Steps are revealed either by inserting nodes or by toggling style/class/hidden.
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
  }

  // ---- messaging -----------------------------------------------------------

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'FILL') {
      ctx = msg;
      adapter = globalThis.JobFillAdapters ? globalThis.JobFillAdapters.detect(location.href) : adapter;
      prefillDone = false;
      refillCount = 0;
      planCalls = 0;
      runPass().then(startObserver);
    } else if (msg.type === 'REFILL') {
      runPass();
    } else if (msg.type === 'LEARN_SUGGEST' && IS_TOP) {
      suggestions.set(M.normalise(msg.label), { label: msg.label, value: msg.value });
      renderLearn();
    } else if (msg.type === 'FRAME_RESULT' && IS_TOP) {
      frameResults.set(msg.frame, { filled: msg.filled, total: msg.total, needsAttention: msg.needsAttention, ai: msg.ai || [] });
      renderPanel();
      if (!(ctx && ctx.auto)) chrome.runtime.sendMessage({ type: 'FILL_RESULT', ...aggregate() });
    } else if (msg.type === 'SCAN_FILL') {
      // "Scan & fill this page" from the popup: fill now, whatever the page looks like.
      autoInit(true).catch(() => {});
    }
  });

  // ---- ambient auto-fill: fill a job application the moment the page opens ----
  // Runs from the declared content script on every page. It fills from your stored profile just
  // like a password manager, without needing the sheet queue. It stays silent unless the page
  // looks like a real application form, and stands down on the tab the sheet queue is driving.

  const ATS = /greenhouse|lever\.co|myworkday|workday|ashbyhq|icims|workable|smartrecruiters|bamboohr|jobvite|recruitee|zohorecruit|teamtailor|breezy|docs\.google\.com\/forms|naukri|indeed|linkedin\.com\/jobs|wellfound|internshala|freshteam|darwinbox|keka|phenom|successfactors|taleo/i;
  const AUTO_DEFAULTS = { overwrite: false, learnPrompt: true, learnAuto: false, fuzzyResume: true, geminiEnabled: false, geminiPlan: false, autoFillOnOpen: true };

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
      const answerable = collectFields(document)
        .filter((f) => ['text', 'textarea', 'select', 'radio', 'combobox', 'checkboxgroup'].includes(f.type) && M.resolve(f, probe)).length;
      const isAts = ATS.test(location.href);
      if (!isAts && answerable < 3) return; // generic page: need a few answerable fields
      if (isAts && answerable < 1) return; // ATS page before its form has loaded: the observer will catch it later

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
      settings: { ...settings, geminiKey: undefined, geminiHasKey: !!(data.settings && data.settings.geminiKey) },
      resume,
      learned: data.learned || [],
      rowIndex: 0,
      total: 1,
      auto: true,
    };
    prefillDone = false;
    refillCount = 0;
    planCalls = 0;
    runPass().then(startObserver);
  }

  // Give the page a moment to settle, then try (top frame and each sub-frame independently).
  setTimeout(() => { autoInit().catch(() => {}); }, 400);
})();
