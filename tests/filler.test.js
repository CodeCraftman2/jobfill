// Runs the real content scripts inside jsdom against samples/test-form.html.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const EXT = path.join(__dirname, '..', 'extension');
const read = (p) => fs.readFileSync(path.join(EXT, p), 'utf8');
const profile = JSON.parse(read('samples/profile.json'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(50);
  }
  throw new Error('timed out waiting for condition');
}

/** Load a page, inject the content scripts the way background.js does, and send FILL. */
async function loadAndFill({
  html = read('samples/test-form.html'),
  url = 'http://localhost:8765/test-form.html',
  row = {},
  headers = [],
  settings = {},
  resume = null,
  learned = [],
  gemini = null,
  prepare,
} = {}) {
  const dom = new JSDOM(html, { url, runScripts: 'dangerously', pretendToBeVisual: true });
  const { window } = dom;
  const sent = [];
  let listener;
  window.chrome = {
    runtime: {
      onMessage: { addListener: (fn) => { listener = fn; } },
      sendMessage: async (m) => {
        sent.push(m);
        if (m.type === 'GEMINI' && gemini) return { ok: true, result: gemini(m) };
        return { ok: true, result: null };
      },
    },
  };
  if (prepare) prepare(window);
  for (const f of ['lib/matcher.js', 'content/adapters.js', 'content/filler.js']) window.eval(read(f));
  listener({ type: 'FILL', profile, row, headers, settings, resume, learned, rowIndex: 0, total: 5 });
  await waitFor(() => sent.some((m) => m.type === 'FILL_RESULT'));
  return { window, doc: window.document, sent, last: () => sent.filter((m) => m.type === 'FILL_RESULT').pop() };
}

test('test-form.html fills every matchable field', async () => {
  const { window: w, doc, last } = await loadAndFill({
    row: { company: 'Local Test Co', expected_ctc: '350000' },
    headers: ['link', 'company', 'expected_ctc'],
  });
  const $ = (id) => doc.getElementById(id);
  assert.equal($('fn').value, 'Yagya');
  assert.equal($('ln').value, 'Saini');
  assert.equal($('em').value, 'moneyyst399@gmail.com');
  assert.equal($('notice').value, 'Immediate');
  assert.equal(doc.querySelector('input[name=night]:checked').nextSibling.textContent.trim(), 'Yes');
  assert.equal(doc.querySelector('input[name=mode][value=remote]').checked, true);
  assert.match($('about').value, /internships/);
  // per-row override wins, and the React-style controlled input registered it in its state
  assert.equal($('ctc').value, '350000');
  assert.equal(w.reactState.ctc, '350000');
  // consent checkbox is left for the human
  assert.equal($('agree').checked, false);
  // never submits
  assert.equal(w.__submitted, undefined);

  const r = last();
  assert.ok(r.needsAttention.some((l) => /mobile number/i.test(l)), 'blank phone flagged');
  assert.ok(r.needsAttention.some((l) => /resume.*upload manually/i.test(l)), 'resume flagged when none stored');
  assert.ok(r.needsAttention.some((l) => /agree/i.test(l)), 'consent flagged');
  assert.ok(r.filled >= 8, 'filled count ' + r.filled);
  assert.equal($('fn').getAttribute('data-jobfill'), 'ok');
  assert.equal($('ph').getAttribute('data-jobfill'), 'attn');
});

test('multi-step: a field revealed later is filled by the observer pass', async () => {
  const { doc, sent } = await loadAndFill();
  await waitFor(() => doc.getElementById('exp').value === '0', 8000);
  assert.ok(sent.filter((m) => m.type === 'FILL_RESULT').length >= 2);
});

test('existing values are kept unless overwrite is on', async () => {
  const keep = await loadAndFill({ prepare: (w) => { w.document.getElementById('fn').value = 'Keep'; } });
  assert.equal(keep.doc.getElementById('fn').value, 'Keep');
  const over = await loadAndFill({ settings: { overwrite: true }, prepare: (w) => { w.document.getElementById('fn').value = 'Old'; } });
  assert.equal(over.doc.getElementById('fn').value, 'Yagya');
});

test('floating panel: nav label and buttons message the background', async () => {
  const { doc, sent } = await loadAndFill();
  const root = doc.getElementById('jobfill-panel').shadowRoot;
  assert.match(root.getElementById('where').textContent, /^#\d+\/\d+/); // e.g. "#1/5 · ..."
  root.getElementById('applied').click();
  root.getElementById('skip').click();
  root.getElementById('fail').click();
  root.getElementById('prev').click();
  root.getElementById('next2').click();
  const types = sent.map((m) => m.type);
  for (const t of ['NEXT', 'SKIP', 'FAIL', 'GO']) assert.ok(types.includes(t), t);
  // the ‹ › arrows carry a direction
  assert.deepEqual(sent.filter((m) => m.type === 'GO').map((m) => m.delta).sort(), [-1, 1]);
});

test('a throwing field does not stop the others (graceful failure)', async () => {
  const { doc } = await loadAndFill({
    prepare: (w) => {
      Object.defineProperty(w.document.getElementById('ln'), 'value', {
        get() { throw new Error('boom'); },
        set() { throw new Error('boom'); },
        configurable: true,
      });
    },
  });
  assert.equal(doc.getElementById('fn').value, 'Yagya');
  assert.equal(doc.getElementById('em').value, 'moneyyst399@gmail.com');
});

test('google forms style: heading label and ARIA radios are filled by click', async () => {
  const html = `<body>
    <div role="listitem"><div role="heading">Are you open to night shifts?</div>
      <div role="radiogroup"><div role="radio" aria-label="Yes" aria-checked="false" data-value="Yes"></div>
      <div role="radio" aria-label="No" aria-checked="false" data-value="No"></div></div></div>
    <div role="listitem"><div role="heading">Your email</div><input type="text"></div>
    <script>document.querySelectorAll('[role=radio]').forEach(r => r.addEventListener('click', () => {
      document.querySelectorAll('[role=radio]').forEach(x => x.setAttribute('aria-checked', String(x === r)));
    }));</script></body>`;
  const { doc } = await loadAndFill({ html, url: 'https://docs.google.com/forms/d/e/abc/viewform' });
  assert.equal(doc.querySelector('[role=radio][aria-label=Yes]').getAttribute('aria-checked'), 'true');
  assert.equal(doc.querySelector('input').value, 'moneyyst399@gmail.com');
});

test('live status line: spinner while working, summary when ready', async () => {
  let midText = '';
  const { doc } = await loadAndFill({
    prepare: (w) => {
      // Slow the first field down so the "Filling…" line can be observed mid-pass.
      const orig = w.HTMLInputElement.prototype.focus;
      let slowed = false;
      w.HTMLInputElement.prototype.focus = function () {
        if (!slowed) {
          slowed = true;
          const end = Date.now() + 300;
          while (Date.now() < end) { /* busy wait so the interval can tick between passes */ }
        }
        return orig.call(this);
      };
    },
  });
  const live = () => doc.getElementById('jobfill-panel').shadowRoot.getElementById('live').textContent;
  assert.match(live(), /^✓ Ready for you to review \(\d+s · \d+\/\d+ filled · \d+ need attention\)$/);
  midText = live();
  await sleep(400);
  assert.equal(live(), midText, 'spinner stops animating once ready');
});

const userTypes = (doc, el, value) => {
  el.value = value;
  el.dispatchEvent(new doc.defaultView.Event('change', { bubbles: true }));
};
const learnBox = (doc) => doc.getElementById('jobfill-panel').shadowRoot.getElementById('learn');

test('learning: a typed answer is offered in the panel and saved only when the user clicks Save', async () => {
  const { doc, sent } = await loadAndFill();
  assert.equal(doc.getElementById('dsal').value, ''); // the profile cannot answer this question
  userTypes(doc, doc.getElementById('dsal'), '30000');
  const box = learnBox(doc);
  assert.match(box.textContent, /Remember for next time\?/);
  assert.match(box.textContent, /Desired salary per month/);
  assert.match(box.textContent, /30000/);
  assert.equal(sent.some((m) => m.type === 'LEARN'), false, 'nothing is saved before the user agrees');
  [...box.querySelectorAll('button')].find((b) => b.textContent === 'Save').click();
  const learn = sent.find((m) => m.type === 'LEARN');
  assert.deepEqual(JSON.parse(JSON.stringify(learn.items)), [{ label: 'Desired salary per month', value: '30000' }]);
  assert.equal(box.textContent, '', 'prompt disappears after saving');
});

test('learning: "Not now" dismisses; corrections are offered; already-known answers and secrets are not', async () => {
  const { doc, sent } = await loadAndFill();
  const box = learnBox(doc);
  userTypes(doc, doc.getElementById('dsal'), '25000');
  [...box.querySelectorAll('button')].find((b) => b.textContent === 'Not now').click();
  assert.equal(box.textContent, '');
  userTypes(doc, doc.getElementById('fn'), 'Yagya'); // same as the profile: nothing to learn
  assert.equal(box.textContent, '');
  userTypes(doc, doc.getElementById('fn'), 'Yag'); // the user corrected what we filled
  assert.match(box.textContent, /First name/);
  // secrets and identity/payment numbers are never offered
  const input = doc.createElement('input');
  input.id = 'bank';
  input.type = 'text';
  const label = doc.createElement('label');
  label.htmlFor = 'bank';
  label.textContent = 'Bank account number';
  doc.getElementById('app').append(label, input);
  const before = box.textContent;
  userTypes(doc, input, '123456789012');
  assert.equal(box.textContent, before);
  assert.equal(sent.some((m) => m.type === 'LEARN'), false);
});

test('learning: a saved answer is filled on the next form, and settings can switch it off or auto-save', async () => {
  const learned = [{ label: 'What is your desired salary per month?', answer: '30000' }];
  const reuse = await loadAndFill({ learned });
  assert.equal(reuse.doc.getElementById('dsal').value, '30000');
  assert.equal(reuse.doc.getElementById('dsal').getAttribute('data-jobfill'), 'ok');

  const off = await loadAndFill({ settings: { learnPrompt: false } });
  userTypes(off.doc, off.doc.getElementById('dsal'), '30000');
  assert.equal(learnBox(off.doc).textContent, '');
  assert.equal(off.sent.some((m) => m.type === 'LEARN'), false);

  const auto = await loadAndFill({ settings: { learnAuto: true } });
  userTypes(auto.doc, auto.doc.getElementById('dsal'), '30000');
  assert.deepEqual(JSON.parse(JSON.stringify(auto.sent.find((m) => m.type === 'LEARN').items)), [{ label: 'Desired salary per month', value: '30000' }]);
});

test('learning: page-supplied question text is shown as text, never parsed as HTML', async () => {
  const { doc } = await loadAndFill();
  const input = doc.createElement('input');
  input.id = 'x';
  input.type = 'text';
  const label = doc.createElement('label');
  label.htmlFor = 'x';
  label.textContent = 'Pay <img src=x onerror="window.pwned=1"> expectation notes';
  doc.getElementById('app').append(label, input);
  userTypes(doc, input, 'ok');
  assert.equal(learnBox(doc).querySelector('img'), null);
  assert.equal(doc.defaultView.pwned, undefined);
});

// ---- snapshot + plan (Gemini suggests answers for fields the local pass could not resolve) ----
const EXPERIENCE_FORM = `<body><form id="app">
  <label for="fn">First name</label><input id="fn" type="text">
  <label for="exp">Years of experience</label><input id="exp" type="number" min="1" max="30">
  <label for="prior">Do you have prior experience in this field?</label>
  <select id="prior"><option value="">Select...</option><option>Yes</option><option>No</option></select>
  <label for="lvl">Total experience</label>
  <select id="lvl"><option value="">Select</option><option>1-2 years</option><option>10+ years</option></select>
</form></body>`;
const PLAN_ON = { geminiEnabled: true, geminiHasKey: true, geminiPlan: true };
const snapshotIn = (prompt) => JSON.parse(prompt.split('FIELDS:\n')[1].split('\n\nCANDIDATE PROFILE')[0]);

test('plan: the local pass never enters a value the form rejects, and never picks "10+ years" for 0', async () => {
  const { doc, last } = await loadAndFill({ html: EXPERIENCE_FORM }); // Gemini off
  assert.equal(doc.getElementById('fn').value, 'Yagya');
  assert.equal(doc.getElementById('exp').value, ''); // 0 violates min=1, so it was cleared
  assert.equal(doc.getElementById('lvl').value, ''); // no option means 0 years; "10+ years" is wrong
  assert.equal(doc.getElementById('prior').value, '');
  assert.equal(last().needsAttention.length, 3);
});

test('plan: unresolved fields go to Gemini as a text snapshot, answers are applied in blue', async () => {
  let seen;
  const { doc, sent, last } = await loadAndFill({
    html: EXPERIENCE_FORM,
    settings: PLAN_ON,
    gemini: (m) => {
      seen = m;
      return JSON.stringify({ answers: { 0: '1', 1: 'Yes', 2: '1-2 years' } });
    },
  });
  const snap = snapshotIn(seen.prompt);
  assert.equal(seen.json, true);
  assert.deepEqual(snap.map((f) => f.label), ['Years of experience', 'Do you have prior experience in this field?', 'Total experience']);
  assert.ok(!seen.prompt.includes('"First name"'), 'fields already filled locally are not in the snapshot');
  assert.deepEqual(snap[0].constraints, { type: 'number', min: '1', max: '30' });
  assert.match(snap[0].problem, /page rejects "0"/);
  assert.deepEqual(snap[2].options, ['1-2 years', '10+ years']);
  assert.match(snap[2].problem, /matches none of the options/);
  assert.equal(sent.filter((m) => m.type === 'GEMINI').length, 1, 'one call for the whole form');

  assert.equal(doc.getElementById('exp').value, '1');
  assert.equal(doc.getElementById('prior').value, 'Yes');
  assert.equal(doc.getElementById('lvl').value, '1-2 years');
  assert.equal(doc.getElementById('exp').getAttribute('data-jobfill'), 'ai');
  assert.equal(doc.getElementById('fn').getAttribute('data-jobfill'), 'ok');
  const r = last();
  assert.equal(r.needsAttention.length, 0);
  assert.equal(r.ai.length, 3);
  const live = doc.getElementById('jobfill-panel').shadowRoot.getElementById('live').textContent;
  assert.match(live, /3 AI-suggested \(blue\)/);
});

test('plan: suggestions that are not real options, break the form\'s rules, or are malformed are ignored', async () => {
  const bad = await loadAndFill({
    html: EXPERIENCE_FORM,
    settings: PLAN_ON,
    gemini: () => JSON.stringify({ answers: { 0: '0', 1: 'Maybe', 2: '5+ years', 7: 'x' } }),
  });
  assert.equal(bad.doc.getElementById('exp').value, ''); // 0 is below min
  assert.equal(bad.doc.getElementById('prior').value, '');
  assert.equal(bad.doc.getElementById('lvl').value, '');
  assert.equal(bad.last().ai.length, 0);
  const junk = await loadAndFill({ html: EXPERIENCE_FORM, settings: PLAN_ON, gemini: () => 'not json at all' });
  assert.equal(junk.last().needsAttention.length, 3);
  const fenced = await loadAndFill({ html: EXPERIENCE_FORM, settings: PLAN_ON, gemini: () => '```json\n{"answers":{"1":"No"}}\n```' });
  assert.equal(fenced.doc.getElementById('prior').value, 'No');
});

test('plan: off by default, and never runs without the key or the setting', async () => {
  for (const settings of [{}, { geminiEnabled: true, geminiHasKey: true }, { geminiPlan: true }, { geminiEnabled: true, geminiPlan: true }]) {
    const { sent } = await loadAndFill({ html: EXPERIENCE_FORM, settings, gemini: () => '{"answers":{}}' });
    assert.equal(sent.some((m) => m.type === 'GEMINI'), false, JSON.stringify(settings));
  }
});

test('typed inputs: values are converted to the format the box accepts, or left empty and flagged', async () => {
  const html = `<form>
    <label>Notice period (days) <input type="number" id="np"></label>
    <label>Expected CTC <input type="number" id="ctc"></label>
    <label>Graduation month <input type="month" id="gm"></label>
    <label>Available from <input type="date" id="af"></label>
    <label>Interview time <input type="time" id="it"></label>
  </form>`;
  const { doc, last } = await loadAndFill({
    html,
    row: { 'notice period (days)': 'Immediate', 'expected ctc': '3,00,000', 'graduation month': 'May 2026', 'available from': 'Jun 2026', 'interview time': 'afternoon' },
    headers: ['link', 'notice period (days)', 'expected ctc', 'graduation month', 'available from', 'interview time'],
  });
  const $ = (id) => doc.getElementById(id);
  assert.equal($('ctc').value, '300000');
  assert.equal($('gm').value, '2026-05');
  assert.equal($('af').value, '2026-06-01');
  assert.equal($('np').value, '', 'text that is not a number is not forced into a number box');
  assert.equal($('it').value, '');
  const attn = last().needsAttention.join(' | ');
  assert.match(attn, /notice period/i);
  assert.match(attn, /interview time/i);
});
