// Runs the real background.js (service worker) against an in-memory chrome stub and a fake Gemini.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const store = {};
const calls = { executeScript: [], sendMessage: [], fetch: [] };
let onUpdated;
let onMessage;
let onInstalled;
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
  runtime: {
    onMessage: { addListener: (fn) => { onMessage = fn; } },
    onInstalled: { addListener: (fn) => { onInstalled = fn; } },
  },
  tabs: {
    onUpdated: { addListener: (fn) => { onUpdated = fn; } },
    onRemoved: { addListener() {} },
    sendMessage: async (id, msg, opts) => { calls.sendMessage.push({ id, msg, opts }); },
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

test('background: the plan call asks Gemini for JSON, and LEARN keeps one entry per question', async () => {
  seed({ settings: { geminiEnabled: true, geminiKey: 'KEY', geminiPlan: true } });
  geminiReply = '{"answers":{}}';
  const res = await send({ type: 'GEMINI', prompt: 'p', json: true });
  assert.equal(res.ok, true);
  assert.deepEqual(JSON.parse(calls.fetch[0].init.body).generationConfig, { responseMimeType: 'application/json' });

  await send({ type: 'LEARN', items: [{ label: 'Desired salary per month', value: '30000' }] });
  const res2 = await send({ type: 'LEARN', items: [{ label: 'desired salary (per month)', value: '35000' }, { label: 'Bank account number', value: '' }] });
  assert.equal(store.learned.length, 1); // same question, blank ignored
  assert.equal(store.learned[0].answer, '30000', 'a different answer is not saved over the old one');
  assert.equal(res2.result.saved, 0);
  assert.deepEqual(res2.result.conflicts.map((c) => [c.oldAnswer, c.newAnswer]), [['30000', '35000']]);
});

test('background: a different answer becomes a conflict the user resolves', async () => {
  seed();
  await sendFrom(4, { type: 'LEARN', items: [{ label: 'Notice period', value: '30 days' }] });
  calls.sendMessage.length = 0;
  let res = await sendFrom(4, { type: 'LEARN', items: [{ label: 'notice period?', value: 'Immediate' }, { label: 'City', value: 'Pune' }] });
  assert.equal(res.result.saved, 1);
  assert.equal(store.learnConflicts.length, 1);
  assert.equal(store.learned.find((l) => l.label === 'Notice period').answer, '30 days');
  await settle();
  const told = calls.sendMessage.find((c) => c.msg.type === 'LEARN_CONFLICTS');
  assert.equal(told.id, 4);
  assert.equal(told.msg.items[0].newAnswer, 'Immediate');
  assert.deepEqual(calls.sendMessage.find((c) => c.msg.type === 'LEARNED').msg.items, [{ label: 'City', value: 'Pune' }], 'only stored answers are applied');

  // Saving again replaces the open conflict rather than adding a second one.
  await send({ type: 'LEARN', items: [{ label: 'Notice period', value: '15 days' }] });
  assert.deepEqual(store.learnConflicts.map((c) => c.newAnswer), ['15 days']);

  res = await send({ type: 'LEARN_RESOLVE', id: store.learnConflicts[0].id, choice: 'new' });
  assert.equal(res.ok, true);
  assert.equal(store.learned.find((l) => l.label === 'Notice period').answer, '15 days');
  assert.deepEqual(store.learnConflicts, []);
  res = await send({ type: 'LEARN_RESOLVE', label: 'Notice period', choice: 'new' });
  assert.equal(res.ok, false, 'already resolved');

  await send({ type: 'LEARN', items: [{ label: 'City', value: 'Delhi' }] });
  await send({ type: 'LEARN_RESOLVE', label: 'city', choice: 'old' });
  assert.equal(store.learned.find((l) => l.label === 'City').answer, 'Pune');
  await send({ type: 'LEARN', items: [{ label: 'City', value: 'Delhi' }] });
  res = await send({ type: 'LEARN_RESOLVE', label: 'city', choice: 'custom', answer: '' });
  assert.equal(res.ok, false, 'a custom choice needs an answer');
  await send({ type: 'LEARN_RESOLVE', label: 'city', choice: 'custom', answer: 'Mumbai' });
  assert.equal(store.learned.find((l) => l.label === 'City').answer, 'Mumbai');
  // A save that agrees with the stored answer clears a stale conflict.
  await send({ type: 'LEARN', items: [{ label: 'City', value: 'Goa' }] });
  await send({ type: 'LEARN', items: [{ label: 'City', value: 'mumbai' }] });
  assert.deepEqual(store.learnConflicts, []);
});

test('background: the memory page lists each session’s saves once per question', async () => {
  seed();
  await send({ type: 'LEARN', items: [{ label: 'Notice period', value: '30 days' }, { label: 'City', value: 'Pune' }] });
  await send({ type: 'LEARN', items: [{ label: 'notice period', value: '30 days' }] });
  await send({ type: 'LEARN', items: [{ label: 'City', value: 'Delhi' }] });
  await send({ type: 'LEARN_RESOLVE', label: 'City', choice: 'new' });
  await settle();
  const sessions = store.memorySessions;
  assert.equal(sessions.length, 1);
  assert.deepEqual(sessions[0].entries.map((e) => [e.label, e.answer, e.status, e.previous]), [
    ['notice period', '30 days', 'new', undefined], // re-saving the same answer keeps it 'new'
    ['City', 'Delhi', 'updated', 'Pune'],
  ]);
  await send({ type: 'MEMORY_DELETE_SESSION', id: sessions[0].id });
  assert.deepEqual(store.memorySessions, []);
  assert.equal(store.learned.length, 2, 'deleting the log keeps the saved answers');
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

// ---- Kimi (Moonshot) provider and its request queue ----------------------------

const kimiOk = (text) => ({ ok: true, json: async () => ({ choices: [{ message: { content: text } }] }) });

test('background: Kimi is called OpenAI-style with a bearer key, JSON mode and no PDF', async () => {
  seed({ settings: { geminiEnabled: true, aiProvider: 'kimi', kimiKey: 'SK-KIMI', kimiModel: 'kimi-test', kimiRpm: 600 } });
  const realFetch = globalThis.fetch;
  const seen = [];
  try {
    globalThis.fetch = async (url, init) => { seen.push({ url, init }); return kimiOk(' {"answers":{}} '); };
    const res = await send({ type: 'GEMINI', prompt: 'p', json: true, resume: { base64: 'QUJD', type: 'application/pdf' } });
    assert.equal(res.ok, true);
    assert.equal(res.result, '{"answers":{}}');
    assert.equal(seen[0].url, 'https://api.moonshot.ai/v1/chat/completions');
    assert.equal(seen[0].init.headers.Authorization, 'Bearer SK-KIMI');
    const body = JSON.parse(seen[0].init.body);
    assert.equal(body.model, 'kimi-test');
    assert.deepEqual(body.messages, [{ role: 'user', content: 'p' }]);
    assert.deepEqual(body.response_format, { type: 'json_object' });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('background: with Kimi selected, pages learn a key exists but never see it', async () => {
  seed({ settings: { geminiEnabled: true, aiProvider: 'kimi', kimiKey: 'SK-KIMI' } });
  onUpdated(1, { status: 'complete' });
  await settle();
  assert.equal(filled().settings.kimiKey, undefined);
  assert.equal(filled().settings.geminiHasKey, true);
});

test('background: the Kimi queue runs one request at a time, spaced by the RPM', async () => {
  seed({ settings: { geminiEnabled: true, aiProvider: 'kimi', kimiKey: 'K', kimiRpm: 120 } }); // 500 ms + margin
  const realFetch = globalThis.fetch;
  const starts = [];
  let inFlight = 0;
  let maxInFlight = 0;
  try {
    globalThis.fetch = async () => {
      starts.push(Date.now());
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((r) => setTimeout(r, 50));
      inFlight--;
      return kimiOk('ok');
    };
    const results = await Promise.all([1, 2, 3].map(() => send({ type: 'GEMINI', prompt: 'p' })));
    assert.ok(results.every((r) => r.ok && r.result === 'ok'));
    assert.equal(maxInFlight, 1);
    assert.ok(starts[1] - starts[0] >= 700, `gap was ${starts[1] - starts[0]} ms`);
    assert.ok(starts[2] - starts[1] >= 700, `gap was ${starts[2] - starts[1]} ms`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('background: Kimi retries a rate-limit 429 but not an out-of-balance 429', async () => {
  seed({ settings: { geminiEnabled: true, aiProvider: 'kimi', kimiKey: 'K', kimiRpm: 600 } });
  const realFetch = globalThis.fetch;
  let n = 0;
  try {
    globalThis.fetch = async () => (++n === 1
      ? { ok: false, status: 429, headers: { get: () => null }, json: async () => ({ error: { type: 'rate_limit_reached_error', message: 'max RPM 3' } }) }
      : kimiOk('second try'));
    let res = await send({ type: 'GEMINI', prompt: 'p' });
    assert.equal(res.result, 'second try');
    assert.equal(n, 2);

    n = 0;
    globalThis.fetch = async () => { n++; return { ok: false, status: 429, json: async () => ({ error: { type: 'exceeded_current_quota_error', message: 'Your account balance is insufficient' } }) }; };
    res = await send({ type: 'TEST_AI', provider: 'kimi', key: 'K' });
    assert.equal(res.ok, false);
    assert.match(res.error, /Kimi HTTP 429: the account is out of balance/);
    assert.equal(n, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('background: TEST_AI uses the typed Kimi settings and explains a bad key', async () => {
  seed({ settings: { geminiEnabled: false } });
  const realFetch = globalThis.fetch;
  const seen = [];
  try {
    globalThis.fetch = async (url, init) => { seen.push({ url, init }); return kimiOk('A good fit.'); };
    let res = await send({ type: 'TEST_AI', provider: 'kimi', key: 'TYPED', model: 'kimi-x', baseUrl: 'https://api.moonshot.cn/v1/', rpm: 600 });
    assert.equal(res.ok, true);
    assert.equal(res.result.provider, 'kimi');
    assert.equal(res.result.model, 'kimi-x');
    assert.equal(seen[0].url, 'https://api.moonshot.cn/v1/chat/completions');
    globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'Invalid Authentication' } }) });
    res = await send({ type: 'TEST_AI', provider: 'kimi', key: 'BAD', rpm: 600 });
    assert.match(res.error, /Kimi HTTP 401: the API key is not valid/);
    res = await send({ type: 'TEST_AI', provider: 'kimi', key: '' });
    assert.match(res.error, /Enter a Kimi API key/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('background: Ollama needs no key, sends no auth header, and explains origin and missing-model errors', async () => {
  seed({ settings: { geminiEnabled: true, aiProvider: 'ollama' } });
  onUpdated(1, { status: 'complete' });
  await settle();
  assert.equal(filled().settings.geminiHasKey, true, 'a local model counts as set up');
  const realFetch = globalThis.fetch;
  const seen = [];
  try {
    const ollamaOk = (content) => ({ ok: true, status: 200, json: async () => ({ message: { role: 'assistant', content } }) });
    globalThis.fetch = async (url, init) => { seen.push({ url, init }); return ollamaOk('<think>hmm</think>Local answer'); };
    let res = await send({ type: 'GEMINI', prompt: 'p' });
    assert.equal(res.result, 'Local answer', 'inline thinking is stripped');
    assert.equal(seen[0].url, 'http://localhost:11434/api/chat', 'the native API, not /v1');
    assert.equal(seen[0].init.headers.Authorization, undefined);
    let body = JSON.parse(seen[0].init.body);
    assert.equal(body.model, 'qwen3.5:4b');
    assert.equal(body.stream, false);
    assert.equal(body.think, false, 'thinking is switched off');
    assert.equal(body.options.num_ctx, 4096);
    assert.equal(body.format, undefined);
    res = await send({ type: 'GEMINI', prompt: 'p', json: true });
    assert.equal(JSON.parse(seen[1].init.body).format, 'json');

    // A model with no thinking mode rejects the flag; the request is repeated without it.
    seen.length = 0;
    globalThis.fetch = async (url, init) => {
      seen.push({ url, init });
      if (seen.length === 1) {
        const r = { ok: false, status: 400, json: async () => ({ error: '"gemma3:4b" does not support thinking' }) };
        return { ...r, clone: () => r };
      }
      return ollamaOk('Plain answer');
    };
    res = await send({ type: 'TEST_AI', provider: 'ollama', model: 'gemma3:4b' });
    assert.equal(seen.length, 2);
    body = JSON.parse(seen[1].init.body);
    assert.equal(body.think, undefined);

    // An earlier saved default moves to the current one.
    seed({ settings: { geminiEnabled: true, aiProvider: 'ollama', ollamaModel: 'gemma3:4b' } });
    seen.length = 0;
    globalThis.fetch = async (url, init) => { seen.push({ url, init }); return ollamaOk('x'); };
    await send({ type: 'GEMINI', prompt: 'p' });
    assert.equal(JSON.parse(seen[0].init.body).model, 'qwen3.5:4b');
    globalThis.fetch = async () => ({ ok: false, status: 403, json: async () => { throw new Error('empty'); } });
    res = await send({ type: 'TEST_AI', provider: 'ollama' });
    assert.match(res.error, /OLLAMA_ORIGINS=chrome-extension:\/\/\*/);
    globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({ error: 'model "qwen9" not found, try pulling it first' }) });
    res = await send({ type: 'TEST_AI', provider: 'ollama', model: 'qwen9' });
    assert.match(res.error, /ollama pull qwen9/);
    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    res = await send({ type: 'TEST_AI', provider: 'ollama' });
    assert.match(res.error, /Start the Ollama app/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('background: a custom OpenAI-compatible provider needs a base URL and model; its key is never sent to pages', async () => {
  seed({ settings: { geminiEnabled: true, aiProvider: 'custom', customKey: 'SK-C' } });
  onUpdated(1, { status: 'complete' });
  await settle();
  assert.equal(filled().settings.geminiHasKey, false, 'no base URL or model yet');
  assert.equal(filled().settings.customKey, undefined);
  let res = await send({ type: 'TEST_AI', provider: 'custom' });
  assert.match(res.error, /Enter the Custom AI base URL and model/);
  const realFetch = globalThis.fetch;
  const seen = [];
  try {
    globalThis.fetch = async (url, init) => { seen.push({ url, init }); return kimiOk('ok'); };
    res = await send({ type: 'TEST_AI', provider: 'custom', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' });
    assert.equal(res.ok, true);
    assert.equal(seen[0].url, 'https://api.deepseek.com/v1/chat/completions');
    assert.equal(seen[0].init.headers.Authorization, 'Bearer SK-C', 'falls back to the saved key');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('background: finished applications and saved answers go to JobAI, and wait in an outbox while it is closed', async () => {
  seed({ role: 'Lead Generation Executive', settings: { syncEnabled: true } });
  store.queue.running = false;
  const realFetch = globalThis.fetch;
  const posts = [];
  try {
    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); }; // JobAI closed
    await send({ type: 'NEXT', notes: '' });
    await send({ type: 'LEARN', items: [{ label: 'Expected salary', value: '25000' }, { label: 'blank', value: '' }] });
    await settle();
    assert.equal(store.syncOutbox.applications.length, 1);
    assert.deepEqual(store.syncOutbox.answers.map((a) => [a.question, a.answer]), [['Expected salary', '25000']]);
    const app = store.syncOutbox.applications[0];
    assert.equal(app.title, 'Lead Generation Executive');
    assert.equal(app.status, 'Applied');
    assert.match(app.appliedOn, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(app.applied_on, undefined);

    globalThis.fetch = async (url, init) => {
      posts.push({ url, init });
      return { ok: true, status: 200, json: async () => (String(url).endsWith('/v1/health') ? { ok: true, kbDir: 'X:/kb' } : { ok: true }) };
    };
    const res = await send({ type: 'TEST_SYNC' });
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.result, { kbDir: 'X:/kb', sent: 3 }, 'profile, application, answer');
    assert.deepEqual(posts.map((p) => p.url), ['http://127.0.0.1:47321/v1/health', 'http://127.0.0.1:47321/v1/profile', 'http://127.0.0.1:47321/v1/applications', 'http://127.0.0.1:47321/v1/answers']);
    assert.equal(JSON.parse(posts[1].init.body).profile.personal.firstName, 'A');
    assert.equal(JSON.parse(posts[2].init.body).items[0].title, 'Lead Generation Executive');
    assert.deepEqual(store.syncOutbox, { applications: [], answers: [] });

    // An unchanged profile is not sent again (JobAI still has it); an edited one is.
    posts.length = 0;
    await send({ type: 'TEST_SYNC' });
    assert.deepEqual(posts.map((p) => p.url), ['http://127.0.0.1:47321/v1/health', 'http://127.0.0.1:47321/v1/health']);
    store.profile.personal.firstName = 'B';
    posts.length = 0;
    await send({ type: 'TEST_SYNC' });
    assert.equal(posts[1].url, 'http://127.0.0.1:47321/v1/profile');
    assert.equal(JSON.parse(posts[1].init.body).profile.personal.firstName, 'B');

    // JobAI lost it (reinstalled, other knowledge folder): the unchanged profile goes again.
    globalThis.fetch = async (url, init) => {
      posts.push({ url, init });
      return { ok: true, status: 200, json: async () => (String(url).endsWith('/v1/health') ? { ok: true, kbDir: 'X:/kb', hasProfile: false } : { ok: true }) };
    };
    posts.length = 0;
    const again = await send({ type: 'TEST_SYNC' });
    assert.equal(again.result.sent, 1);
    assert.deepEqual(posts.map((p) => p.url).slice(-1), ['http://127.0.0.1:47321/v1/profile']);

    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    const down = await send({ type: 'TEST_SYNC' });
    assert.match(down.error, /JobAI is not running at http:\/\/127\.0\.0\.1:47321/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('background: nothing is sent to JobAI when sharing is off', async () => {
  seed({ settings: { syncEnabled: false } });
  store.queue.running = false;
  await send({ type: 'LEARN', items: [{ label: 'Notice period', value: 'Immediate' }] });
  await settle();
  assert.equal(calls.fetch.some((c) => String(c.url).includes('47321')), false);
  assert.equal(store.syncOutbox.answers.length, 1, 'kept, in case sharing is turned on later');
});

// ---- per-tab pause and unsaved offers; dashboard edits under the lock ----

const sendFrom = (tabId, msg) => new Promise((resolve) => onMessage(msg, { tab: { id: tabId } }, resolve));

test('background: Pause is kept per tab and passed to every frame of that tab only', async () => {
  seed();
  let res = await sendFrom(7, { type: 'SET_PAUSED', paused: true });
  assert.equal(res.ok, true);
  await settle();
  assert.deepEqual(calls.sendMessage.map((c) => [c.id, c.msg.type, c.msg.paused, c.opts]), [[7, 'PAUSED', true, undefined]]);
  assert.equal((await sendFrom(7, { type: 'TAB_STATE' })).result.paused, true);
  assert.equal((await sendFrom(8, { type: 'TAB_STATE' })).result.paused, false, 'other tabs are not paused');
  await sendFrom(7, { type: 'SET_PAUSED', paused: false });
  assert.equal((await sendFrom(7, { type: 'TAB_STATE' })).result.paused, false);
});

test('background: unsaved offers are kept per tab, cleaned, and cleared when saved', async () => {
  seed();
  await sendFrom(9, { type: 'LEARN_PENDING', items: [
    { label: 'Notice period', value: '30 days' },
    { label: 'Why us?', value: 'Mission', source: 'ai', extra: 'dropped' },
    { label: '', value: 'no question' },
  ] });
  let state = (await sendFrom(9, { type: 'TAB_STATE' })).result;
  assert.deepEqual(state.pending, [{ label: 'Notice period', value: '30 days' }, { label: 'Why us?', value: 'Mission', source: 'ai' }]);

  calls.sendMessage.length = 0;
  const res = await sendFrom(9, { type: 'LEARN', items: [{ label: 'notice period', value: '30 days' }] });
  assert.deepEqual(res, { ok: true, result: { saved: 1, conflicts: [] } });
  await settle();
  state = (await sendFrom(9, { type: 'TAB_STATE' })).result;
  assert.deepEqual(state.pending.map((p) => p.label), ['Why us?'], 'the saved one is no longer pending');
  const told = calls.sendMessage.find((c) => c.msg.type === 'LEARNED');
  assert.equal(told.id, 9);
  assert.deepEqual(told.msg.items, [{ label: 'notice period', value: '30 days' }]);
});

test('background: a save still succeeds when sharing with JobAI cannot be queued', async () => {
  seed();
  const realGet = chrome.storage.local.get;
  chrome.storage.local.get = async (keys) => {
    if (keys === 'syncOutbox') throw new Error('quota');
    return realGet(keys);
  };
  try {
    const res = await send({ type: 'LEARN', items: [{ label: 'Expected salary', value: '25000' }] });
    assert.equal(res.ok, true);
    assert.equal(store.learned[0].answer, '25000');
  } finally {
    chrome.storage.local.get = realGet;
  }
});

test('background: dashboard edits and deletes go through the lock and keep one entry per question', async () => {
  seed();
  await send({ type: 'LEARN', items: [{ label: 'Notice period', value: '30 days' }, { label: 'Expected salary', value: '25000' }] });
  let res = await send({ type: 'LEARN_UPDATE', key: 'notice period', answer: 'Immediate' });
  assert.equal(res.ok, true);
  assert.equal(store.learned.find((l) => l.label === 'Notice period').answer, 'Immediate');
  // Renaming a question onto another saved one keeps just the edited entry.
  await send({ type: 'LEARN_UPDATE', key: 'Notice period', label: 'Expected salary' });
  assert.deepEqual(store.learned.map((l) => [l.label, l.answer]), [['Expected salary', 'Immediate']]);
  res = await send({ type: 'LEARN_UPDATE', key: 'gone', answer: 'x' });
  assert.equal(res.ok, false);
  await send({ type: 'LEARN_DELETE', label: 'expected salary' });
  assert.deepEqual(store.learned, []);
});

test('background: a fresh install picks Ollama when it runs here, and leaves a chosen provider alone', async () => {
  const realFetch = globalThis.fetch;
  const tags = (status, models) => async (url) => {
    calls.fetch.push({ url });
    return { ok: status === 200, status, json: async () => ({ models }) };
  };
  const install = async () => { onInstalled({ reason: 'install' }); await settle(); };
  try {
    seed();
    delete store.settings;
    globalThis.fetch = tags(200, [{ name: 'nomic-embed-text', size: 9e9 }, { name: 'qwen3.5:2b-q4_K_M', size: 2e9 }, { name: 'qwen3.5:4b', size: 3e9 }]);
    await install();
    assert.equal(calls.fetch[0].url, 'http://localhost:11434/api/tags');
    assert.equal(store.settings.aiProvider, 'ollama');
    assert.equal(store.settings.ollamaModel, 'qwen3.5:4b', 'the default model when installed');
    assert.equal(store.settings.geminiEnabled, true);

    seed();
    delete store.settings;
    globalThis.fetch = tags(200, [{ name: 'llama3.2:1b', size: 1e9 }, { name: 'mistral:7b', size: 4e9 }]);
    await install();
    assert.equal(store.settings.ollamaModel, 'mistral:7b', 'else the largest chat model');

    seed();
    delete store.settings;
    globalThis.fetch = tags(403, []);
    await install();
    assert.equal(store.settings.aiProvider, 'ollama', 'running but not yet allowing the extension');
    assert.equal(store.settings.ollamaModel, undefined);

    seed({ settings: { aiProvider: 'gemini', geminiKey: 'k' } });
    await install();
    assert.equal(store.settings.aiProvider, 'gemini', 'a chosen provider is kept');

    seed();
    delete store.settings;
    globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
    await install();
    assert.equal(store.settings, undefined, 'no Ollama: nothing changes');

    seed();
    delete store.settings;
    globalThis.fetch = tags(200, [{ name: 'qwen3.5:4b', size: 3e9 }]);
    onInstalled({ reason: 'update' });
    await settle();
    assert.equal(store.settings, undefined, 'updates never change settings');
  } finally {
    globalThis.fetch = realFetch;
  }
});
