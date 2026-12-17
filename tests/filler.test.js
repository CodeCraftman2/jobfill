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
  respond = null,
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
        if (respond) { const r = await respond(m); if (r !== undefined) return r; }
        if (m.type === 'GEMINI' && gemini) return { ok: true, result: gemini(m) };
        return { ok: true, result: null };
      },
    },
  };
  if (prepare) prepare(window);
  for (const f of ['lib/matcher.js', 'content/adapters.js', 'content/filler.js']) window.eval(read(f));
  listener({ type: 'FILL', profile, row, headers, settings, resume, learned, rowIndex: 0, total: 5 });
  await waitFor(() => sent.some((m) => m.type === 'FILL_RESULT'));
  return { window, doc: window.document, sent, listener, last: () => sent.filter((m) => m.type === 'FILL_RESULT').pop() };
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
  await waitFor(() => box.textContent === ''); // the prompt goes once the background confirms the save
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

test('memory: related saved answers go into the AI prompt, and AI answers are offered (never auto-saved)', async () => {
  let seen;
  const learned = [
    { label: 'Years of experience with React', answer: '2 years building React apps at Acme' },
    { label: 'Favourite colour', answer: 'Blue' },
  ];
  const { doc, sent } = await loadAndFill({
    html: EXPERIENCE_FORM,
    settings: { ...PLAN_ON, learnAuto: true },
    learned,
    gemini: (m) => { seen = m; return JSON.stringify({ answers: { 0: '1', 1: 'Yes', 2: '1-2 years' } }); },
  });
  assert.match(seen.prompt, /ANSWERS THE CANDIDATE GAVE BEFORE/);
  assert.ok(seen.prompt.includes('2 years building React apps at Acme'));
  assert.ok(!seen.prompt.includes('Favourite colour'), 'unrelated short answers are left out');
  assert.equal(sent.some((m) => m.type === 'LEARN'), false, 'AI answers wait for review even with auto-save on');
  const box = doc.getElementById('jobfill-panel').shadowRoot.getElementById('learn').textContent;
  assert.match(box, /Remember for next time\?/);
  assert.match(box, /\(AI\)/);
});

// ---- pause, toolbar, and reliable saving ----

const panel = (doc) => doc.getElementById('jobfill-panel').shadowRoot;

/** Load the content scripts into a page without sending FILL; `reply` answers the page's messages. */
function loadBare(html, url, reply = () => null) {
  const dom = new JSDOM(html, { url, runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window;
  const sent = [];
  let listener;
  w.chrome = { runtime: {
    onMessage: { addListener: (fn) => { listener = fn; } },
    sendMessage: async (m) => { sent.push(m); return { ok: true, result: await reply(m) }; },
  } };
  for (const f of ['lib/matcher.js', 'content/adapters.js', 'content/filler.js']) w.eval(read(f));
  return { w, doc: w.document, sent, send: (m) => listener(m) };
}

test('toolbar: Fill, Pause and the queue buttons sit above the scrolling body and stay when minimised', async () => {
  const { doc } = await loadAndFill();
  const root = panel(doc);
  const tools = root.getElementById('tools');
  for (const id of ['scan', 'pause', 'toggle', 'applied', 'skip', 'fail']) assert.ok(tools.contains(root.getElementById(id)), id);
  assert.equal(root.getElementById('body').contains(tools), false);
  root.getElementById('min').click();
  assert.ok(root.getElementById('box').classList.contains('min'), 'minimise hides the body only');
});

test('pause: shared with the background, stops the page watcher, and Resume never overwrites', async () => {
  const { doc, sent } = await loadAndFill();
  const root = panel(doc);
  root.getElementById('pause').click();
  assert.ok(sent.some((m) => m.type === 'SET_PAUSED' && m.paused === true), 'pause is shared with the background');
  assert.match(root.getElementById('pause').textContent, /Resume/);
  assert.match(root.getElementById('live').textContent, /Paused/);

  // While paused, the step the page reveals later (#exp, see test-form.html) is not filled.
  const fills = () => sent.filter((m) => m.type === 'FILL_RESULT').length;
  const before = fills();
  doc.getElementById('fn').value = 'Typed while paused';
  await sleep(2500);
  assert.equal(fills(), before, 'no fills while paused');

  root.getElementById('pause').click(); // Resume
  assert.ok(sent.some((m) => m.type === 'SET_PAUSED' && m.paused === false));
  await waitFor(() => fills() > before);
  assert.equal(doc.getElementById('fn').value, 'Typed while paused', 'Resume never overwrites what you typed');
  assert.doesNotMatch(root.getElementById('live').textContent, /Paused/);
});

test('pause: stops a pass that is waiting on the AI, and its late answer is dropped', async () => {
  let answer;
  const html = '<body><label for="q">Describe the most unusual hobby you picked up recently</label><textarea id="q"></textarea></body>';
  const { doc, sent, send } = loadBare(html, 'https://jobs.example/apply', (m) => (m.type === 'GEMINI'
    ? new Promise((r) => { answer = () => r('Late AI answer'); }) : null));
  send({ type: 'FILL', profile, row: {}, headers: [], settings: { geminiEnabled: true, geminiHasKey: true }, resume: null, learned: [], rowIndex: 0, total: 1 });
  await waitFor(() => sent.some((m) => m.type === 'GEMINI'));
  panel(doc).getElementById('pause').click();
  answer();
  await sleep(300);
  assert.equal(doc.getElementById('q').value, '', 'the late AI answer is not typed in');
  assert.match(panel(doc).getElementById('live').textContent, /Paused/);
});

test('pause: a tab paused on an earlier page does not fill this one until Resume', async () => {
  const { doc, send } = loadBare(read('samples/test-form.html'), 'http://localhost:8765/test-form.html',
    (m) => (m.type === 'TAB_STATE' ? { paused: true, pending: [] } : null));
  send({ type: 'FILL', profile, row: {}, headers: [], settings: {}, resume: null, learned: [], rowIndex: 0, total: 5 });
  await sleep(600);
  assert.equal(doc.getElementById('fn').value, '', 'nothing filled while the tab is paused');
  assert.match(panel(doc).getElementById('live').textContent, /Paused/);
  send({ type: 'PAUSED', paused: false }); // Resume pressed here or in another frame of the tab
  await waitFor(() => doc.getElementById('fn').value === 'Yagya');
});

test('saving: a failed save keeps the offer and says why; a later save clears it', async () => {
  let fail = true;
  const { doc, sent } = await loadAndFill({
    respond: (m) => (m.type === 'LEARN' && fail ? { ok: false, error: 'storage is full' } : undefined),
  });
  const box = learnBox(doc);
  userTypes(doc, doc.getElementById('dsal'), '30000');
  [...box.querySelectorAll('button')].find((b) => b.textContent === 'Save').click();
  await waitFor(() => /storage is full/.test(panel(doc).getElementById('lstatus').textContent));
  assert.match(box.textContent, /Desired salary per month/, 'the offer stays after a failed save');
  fail = false;
  [...box.querySelectorAll('button')].find((b) => b.textContent === 'Save').click();
  await waitFor(() => box.textContent === '');
  assert.match(panel(doc).getElementById('lstatus').textContent, /Saved/);
  assert.equal(sent.filter((m) => m.type === 'LEARN').length, 2);
});

test('saving: a reloaded extension is reported instead of failing silently', async () => {
  const { doc } = await loadAndFill({
    respond: (m) => { if (m.type === 'LEARN') throw new Error('Extension context invalidated.'); return undefined; },
  });
  userTypes(doc, doc.getElementById('dsal'), '30000');
  [...learnBox(doc).querySelectorAll('button')].find((b) => b.textContent === 'Save').click();
  await waitFor(() => /Reload this page/.test(panel(doc).getElementById('lstatus').textContent));
  assert.match(learnBox(doc).textContent, /30000/);
});

test('saving: unanswered offers are kept for the tab, restored on the next page, and LEARNED clears them', async () => {
  const { doc, sent, listener } = await loadAndFill();
  userTypes(doc, doc.getElementById('dsal'), '30000');
  const pending = sent.filter((m) => m.type === 'LEARN_PENDING').pop();
  assert.deepEqual(JSON.parse(JSON.stringify(pending.items)), [{ label: 'Desired salary per month', value: '30000' }]);

  // The next page of the same tab gets them back from TAB_STATE, before anything is filled.
  const next = loadBare('<body><p>Thanks for applying</p></body>', 'http://localhost:8765/done',
    (m) => (m.type === 'TAB_STATE' ? { paused: false, pending: pending.items } : null));
  await waitFor(() => next.doc.getElementById('jobfill-panel'));
  assert.match(panel(next.doc).getElementById('learn').textContent, /Desired salary per month/);

  // Saved from another frame of this tab: the offer goes here too.
  listener({ type: 'LEARNED', items: [{ label: 'Desired salary per month', value: '30000' }] });
  assert.equal(learnBox(doc).textContent, '');
});

test('embedded forms: offers and results from a frame show a panel even when the top page filled nothing', async () => {
  const { doc, sent, send } = loadBare('<body><p>Careers at Acme</p></body>', 'https://acme.example/careers');
  send({ type: 'FRAME_RESULT', frame: 'f1', filled: 3, total: 4, needsAttention: ['Desired salary'], ai: [] });
  send({ type: 'LEARN_SUGGEST', label: 'Desired salary', value: '30000' });
  const root = panel(doc);
  assert.match(root.getElementById('empty').textContent, /Desired salary/);
  assert.match(root.getElementById('learn').textContent, /30000/);
  assert.equal(sent.some((m) => m.type === 'FILL_RESULT'), false, 'no queue row to write to');
  [...root.getElementById('learn').querySelectorAll('button')].find((b) => b.textContent === 'Save').click();
  await waitFor(() => root.getElementById('learn').textContent === '');
  assert.ok(sent.some((m) => m.type === 'LEARN'));
});

// ---- fields you change are yours ----

test('your edits: a field you cleared is not refilled when the page changes', async () => {
  const { doc, sent } = await loadAndFill();
  const fn = doc.getElementById('fn');
  assert.equal(fn.value, 'Yagya');
  userTypes(doc, fn, ''); // you delete what JobFill typed
  const before = sent.filter((m) => m.type === 'FILL_RESULT').length;
  doc.getElementById('app').append(doc.createElement('div')); // the page re-renders: the watcher runs again
  await waitFor(() => sent.filter((m) => m.type === 'FILL_RESULT').length > before, 8000);
  await sleep(300);
  assert.equal(fn.value, '', 'what you cleared stays cleared');
  assert.equal(doc.getElementById('ln').value, 'Saini', 'other fields are still filled');
});

test('your edits: Scan & Fill with overwrite on never replaces what you typed', async () => {
  const { doc, sent } = await loadAndFill({ settings: { overwrite: true } });
  const fn = doc.getElementById('fn');
  userTypes(doc, fn, 'Mine');
  const ln = doc.getElementById('ln');
  ln.value = 'Prefilled by the site'; // not your edit: overwrite still applies to it
  const before = sent.filter((m) => m.type === 'FILL_RESULT').length;
  panel(doc).getElementById('scan').click();
  await waitFor(() => sent.filter((m) => m.type === 'FILL_RESULT').length > before);
  assert.equal(fn.value, 'Mine');
  assert.equal(ln.value, 'Saini');
});

test('your edits: an AI suggestion that arrives after you typed is dropped', async () => {
  let answer;
  const { doc, send } = loadBare(EXPERIENCE_FORM, 'https://jobs.example/apply', (m) => (m.type === 'GEMINI'
    ? new Promise((r) => { answer = () => r(JSON.stringify({ answers: { 0: '1', 1: 'Yes', 2: '1-2 years' } })); }) : null));
  send({ type: 'FILL', profile, row: {}, headers: [], settings: PLAN_ON, resume: null, learned: [], rowIndex: 0, total: 1 });
  await waitFor(() => typeof answer === 'function');
  userTypes(doc, doc.getElementById('exp'), '4');
  answer();
  await waitFor(() => doc.getElementById('prior').value === 'Yes');
  assert.equal(doc.getElementById('exp').value, '4', 'your answer stays');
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

test('conflicts: a save that differs from a saved answer asks which to keep, and the choice is sent', async () => {
  const { doc, sent } = await loadAndFill({
    respond: (m) => {
      if (m.type === 'LEARN') {
        return { ok: true, result: { saved: 0, conflicts: [{ id: 'c1', label: m.items[0].label, oldAnswer: '25000', newAnswer: m.items[0].value }] } };
      }
      if (m.type === 'LEARN_RESOLVE') return { ok: true, result: { label: 'Desired salary per month', answer: '30000' } };
      return undefined;
    },
  });
  const box = learnBox(doc);
  userTypes(doc, doc.getElementById('dsal'), '30000');
  [...box.querySelectorAll('button')].find((b) => b.textContent === 'Save').click();
  await waitFor(() => /differs from what you saved/.test(box.textContent));
  assert.match(box.textContent, /saved: 25000/);
  assert.match(box.textContent, /new: 30000/);
  assert.doesNotMatch(box.textContent, /Remember for next time/, 'the offer became a conflict');
  [...box.querySelectorAll('button')].find((b) => b.textContent === 'Use new').click();
  await waitFor(() => box.textContent === '');
  const resolve = sent.find((m) => m.type === 'LEARN_RESOLVE');
  assert.equal(resolve.id, 'c1');
  assert.equal(resolve.choice, 'new');
  assert.match(panel(doc).getElementById('lstatus').textContent, /Updated/);
});
