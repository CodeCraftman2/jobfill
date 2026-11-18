// Runs the real background.js (service worker) against an in-memory chrome stub and a fake Gemini.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const store = {};
const calls = { executeScript: [], sendMessage: [], fetch: [] };
let onUpdated;
let onMessage;
let geminiReply = 'Sales_Resume';

const pick = (keys) => {
  if (keys == null) return { ...store };
  const list = Array.isArray(keys) ? keys : [keys];
  return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, structuredClone(store[k])]));
};

globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => pick(keys),
      set: async (obj) => { for (const [k, v] of Object.entries(obj)) store[k] = structuredClone(v); },
      remove: async (k) => { delete store[k]; },
    },
    onChanged: { addListener() {} },
  },
  runtime: { onMessage: { addListener: (fn) => { onMessage = fn; } } },
  tabs: {
    onUpdated: { addListener: (fn) => { onUpdated = fn; } },
    onRemoved: { addListener() {} },
    sendMessage: async (id, msg) => { calls.sendMessage.push({ id, msg }); },
    get: async (id) => ({ id }),
  },
  scripting: { executeScript: async (opts) => { calls.executeScript.push(opts); } },
};
globalThis.fetch = async (url, init) => {
  calls.fetch.push({ url, init });
  return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: geminiReply }] } }] }) };
};

const send = (msg) => new Promise((resolve) => onMessage(msg, { tab: { id: 1 } }, resolve));
const settle = () => new Promise((r) => setTimeout(r, 150));

test.before(async () => {
  // background.js is an ES module; copy it (and its plain-script libs) to a temp dir so Node loads it as one.
  const fs = require('node:fs');
  const os = require('node:os');
  const ext = path.join(__dirname, '..', 'extension');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jobfill-bg-'));
  fs.mkdirSync(path.join(tmp, 'lib'));
  for (const f of ['matcher.js', 'resumes.js']) fs.copyFileSync(path.join(ext, 'lib', f), path.join(tmp, 'lib', f));
  fs.copyFileSync(path.join(ext, 'background.js'), path.join(tmp, 'background.mjs'));
  await import(pathToFileURL(path.join(tmp, 'background.mjs')).href);
});

function seed({ role = 'Launchpad Fellowship', settings = {} } = {}) {
  Object.keys(store).forEach((k) => delete store[k]);
  calls.executeScript.length = 0;
  calls.sendMessage.length = 0;
  calls.fetch.length = 0;
  Object.assign(store, {
    profile: { personal: { email: 'a@b.c', firstName: 'A' } },
    resumes: [
      { id: 'd', label: 'Yagya_Saini_Resume', name: 'd.pdf', type: 'application/pdf', base64: 'AAAA' },
      { id: 's', label: 'Sales_Resume', name: 's.pdf', type: 'application/pdf', base64: 'BBBB' },
    ],
    resumeRules: [{ keywords: 'developer', resumeId: 'd' }, { keywords: 'sales', resumeId: 's' }],
    defaultResumeId: 'd',
    settings,
    queue: {
      headers: ['link', 'role', 'status', 'applied_on', 'notes'],
      rows: [{ link: 'https://x.example/job', role, status: 'Opened', applied_on: '', notes: '' }],
      currentIndex: 0,
      activeTabId: 1,
      running: true,
    },
  });
}

const filled = () => calls.sendMessage.find((c) => c.msg.type === 'FILL').msg;

test('background: rule match picks the resume without any Gemini call', async () => {
  seed({ role: 'Senior Developer', settings: { geminiEnabled: true, geminiKey: 'KEY', geminiResume: true } });
  onUpdated(1, { status: 'complete' });
  await settle();
  assert.equal(filled().resume.id, 'd');
  assert.equal(calls.fetch.length, 0);
  assert.match(store.queue.rows[0].notes, /Resume: Yagya_Saini_Resume \(rule "developer"\)/);
});

test('background: with nothing matching, Gemini is not asked unless the user opted in', async () => {
  seed({ settings: { geminiEnabled: true, geminiKey: 'KEY' } }); // geminiResume off
  onUpdated(1, { status: 'complete' });
  await settle();
  assert.equal(calls.fetch.length, 0);
  assert.equal(filled().resume.id, 'd'); // the default
});

test('background: opted in, Gemini picks from the resume names, the answer is cached, and the key never reaches the page', async () => {
  seed({ settings: { geminiEnabled: true, geminiKey: 'SECRET-KEY', geminiResume: true } });
  geminiReply = '  "Sales_Resume"\n';
  onUpdated(1, { status: 'complete' });
  await settle();
  assert.equal(calls.fetch.length, 1);
  const body = JSON.parse(calls.fetch[0].init.body);
  const prompt = body.contents[0].parts[0].text;
  assert.match(prompt, /launchpad fellowship/i);
  assert.match(prompt, /Sales_Resume/);
  assert.equal(calls.fetch[0].init.headers['x-goog-api-key'], 'SECRET-KEY'); // header, not the URL
  assert.ok(!calls.fetch[0].url.includes('SECRET-KEY'));
  assert.equal(filled().resume.id, 's');
  assert.match(store.queue.rows[0].notes, /Resume: Sales_Resume \(Gemini\)/);
  assert.equal(filled().settings.geminiKey, undefined);
  assert.equal(filled().settings.geminiHasKey, true);
  assert.equal(JSON.stringify(calls.sendMessage).includes('SECRET-KEY'), false);

  // same title again: served from the cache, no second call
  seed({ settings: { geminiEnabled: true, geminiKey: 'SECRET-KEY', geminiResume: true } });
  store.resumeChoices = { 'launchpad fellowship': 's' };
  onUpdated(1, { status: 'complete' });
  await settle();
  assert.equal(calls.fetch.length, 0);
  assert.equal(filled().resume.id, 's');
});

test('background: a nonsense or failing Gemini reply falls back to the default resume', async () => {
  seed({ settings: { geminiEnabled: true, geminiKey: 'KEY', geminiResume: true } });
  geminiReply = 'The Moon Resume';
  onUpdated(1, { status: 'complete' });
  await settle();
  assert.equal(filled().resume.id, 'd');
  assert.equal(store.resumeChoices, undefined);
});

test('background: a PDF resume is attached to the Gemini request; other types are not', async () => {
  seed({ settings: { geminiEnabled: true, geminiKey: 'KEY' } });
  calls.fetch.length = 0;
  await send({ type: 'GEMINI', prompt: 'p', resume: { base64: 'QUJD', type: 'application/pdf' } });
  const parts = JSON.parse(calls.fetch[0].init.body).contents[0].parts;
  assert.equal(parts.length, 2);
  assert.deepEqual(parts[1], { inlineData: { mimeType: 'application/pdf', data: 'QUJD' } });
  await send({ type: 'GEMINI', prompt: 'p', resume: { base64: 'QUJD', type: 'application/msword' } });
  assert.equal(JSON.parse(calls.fetch[1].init.body).contents[0].parts.length, 1);
});

test('background: the plan call asks Gemini for JSON, and LEARN upserts by question', async () => {
  seed({ settings: { geminiEnabled: true, geminiKey: 'KEY', geminiPlan: true } });
  geminiReply = '{"answers":{}}';
  const res = await send({ type: 'GEMINI', prompt: 'p', json: true });
  assert.equal(res.ok, true);
  assert.deepEqual(JSON.parse(calls.fetch[0].init.body).generationConfig, { responseMimeType: 'application/json' });

  await send({ type: 'LEARN', items: [{ label: 'Desired salary per month', value: '30000' }] });
  await send({ type: 'LEARN', items: [{ label: 'desired salary (per month)', value: '35000' }, { label: 'Bank account number', value: '' }] });
  assert.equal(store.learned.length, 1); // same question, latest answer wins, blank ignored
  assert.equal(store.learned[0].answer, '35000');
});

test('background: TEST_GEMINI uses the typed key and model even when Gemini is switched off', async () => {
  seed({ settings: { geminiEnabled: false, geminiKey: '' } });
  geminiReply = 'Three internships in full-stack development.';
  const res = await send({ type: 'TEST_GEMINI', key: 'TYPED', model: 'gemini-test' });
  assert.equal(res.ok, true);
  assert.equal(res.result.answer, 'Three internships in full-stack development.');
  assert.equal(res.result.model, 'gemini-test');
  assert.match(calls.fetch[0].url, /models\/gemini-test:generateContent$/);
  assert.equal(calls.fetch[0].init.headers['x-goog-api-key'], 'TYPED');
});

test('background: TEST_GEMINI explains a bad key, an unknown model and a missing key', async () => {
  seed();
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'API key not valid. Please pass a valid API key.' } }) });
    let res = await send({ type: 'TEST_GEMINI', key: 'BAD', model: 'gemini-2.0-flash' });
    assert.equal(res.ok, false);
    assert.match(res.error, /HTTP 400: the API key is not valid/);
    globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => { throw new Error('not json'); } });
    res = await send({ type: 'TEST_GEMINI', key: 'K', model: 'gemini-nope' });
    assert.match(res.error, /model "gemini-nope" was not found/);
    res = await send({ type: 'TEST_GEMINI', key: '', model: '' });
    assert.match(res.error, /Enter a Gemini API key/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
