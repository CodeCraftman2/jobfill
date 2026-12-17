// JobFill service worker: queue state machine and tab management.
// Stateless between wake-ups: every handler reads state from chrome.storage.local.

import './lib/matcher.js'; // side-effect imports: plain scripts that attach to globalThis
import './lib/resumes.js';

const DEBUG = false;
const log = (...args) => DEBUG && console.log('[JobFill]', ...args);

const CONTENT_FILES = ['lib/matcher.js', 'content/adapters.js', 'content/filler.js'];
// Full set (incl. resumes.js) injected on demand when "Scan & fill this page" runs on a tab the
// declared content script somehow isn't on.
const FORCE_FILES = ['lib/matcher.js', 'content/adapters.js', 'lib/resumes.js', 'content/filler.js'];
const DEFAULT_SETTINGS = {
  overwrite: false,
  sameTab: false,
  geminiEnabled: false,
  geminiKey: '',
  geminiModel: 'gemini-3.8-flash',
  aiProvider: 'gemini', // 'gemini' or 'kimi' (Moonshot AI); the geminiEnabled/Resume/Plan switches apply to either
  kimiKey: '',
  kimiModel: 'kimi-k2-turbo-preview',
  kimiBaseUrl: 'https://api.moonshot.ai/v1', // https://api.moonshot.cn/v1 for keys made on the China platform
  kimiRpm: 3, // requests per minute the key allows (Moonshot free tier: 3, one at a time)
  ollamaBaseUrl: 'http://localhost:11434/v1', // a model running on this PC (free, private, no rate limit)
  ollamaModel: 'qwen3.5:4b', // fits a 4 GB GPU; good at JSON with thinking off
  customBaseUrl: '', // any OpenAI-compatible API: DeepSeek, Groq, OpenRouter, LM Studio...
  customKey: '',
  customModel: '',
  customRpm: 60,
  learnPrompt: true, // offer to remember answers the user types
  learnAuto: false, // save them without asking
  fuzzyResume: true, // match similar job titles to a resume (offline)
  geminiResume: false, // let Gemini pick a resume when nothing else matches
  geminiPlan: false, // let Gemini suggest answers for fields the extension could not fill
  syncEnabled: true, // send finished applications and saved answers to the JobAI app on this PC
  syncUrl: 'http://127.0.0.1:47321',
  autoFillOnOpen: true, // fill any job application form the moment you open it, like a password manager
};
const MAX_LEARNED = 2000; // about 1 MB at most; the extension has unlimitedStorage
const EMPTY_QUEUE = { headers: [], rows: [], currentIndex: -1, activeTabId: null, running: false };

// ---- storage helpers -------------------------------------------------------

// Serialise read-modify-write cycles so concurrent messages cannot clobber each other.
let chain = Promise.resolve();
function withLock(fn) {
  const run = chain.then(() => fn());
  chain = run.catch(() => {});
  return run;
}

async function getQueue() {
  const { queue } = await chrome.storage.local.get('queue');
  return { ...EMPTY_QUEUE, ...(queue || {}) };
}

const saveQueue = (queue) => chrome.storage.local.set({ queue });

// Models Google has shut down; a saved one is swapped for the current default.
const RETIRED_MODELS = ['gemini-2.0-flash'];
// Earlier Ollama defaults, saved by the dashboard before anyone chose a model; moved to the current one.
const OLD_OLLAMA_DEFAULTS = ['gemma3:4b'];

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  if (RETIRED_MODELS.includes(String(merged.geminiModel).trim())) merged.geminiModel = DEFAULT_SETTINGS.geminiModel;
  if (OLD_OLLAMA_DEFAULTS.includes(String(merged.ollamaModel).trim())) merged.ollamaModel = DEFAULT_SETTINGS.ollamaModel;
  return merged;
}

const today = () => new Date().toISOString().slice(0, 10);

function withScheme(link) {
  const url = String(link || '').trim();
  return /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : 'https://' + url;
}

function appendNote(row, note) {
  if (!note) return;
  row.notes = row.notes ? row.notes + ' | ' + note : note;
}

// ---- queue transitions -----------------------------------------------------

/** Index of the row to work on: resume an Opened current row, else the next Pending. */
function pickNextIndex(queue) {
  const cur = queue.rows[queue.currentIndex];
  if (cur && cur.status === 'Opened') return queue.currentIndex;
  return queue.rows.findIndex((r) => r.status === 'Pending' || !r.status);
}

async function tabExists(tabId) {
  if (tabId == null) return false;
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch {
    return false;
  }
}

/** Open the next row in the queue, or stop when none are left. */
async function openNext(queue) {
  const idx = pickNextIndex(queue);
  if (idx === -1) {
    queue.running = false;
    queue.currentIndex = -1;
    await saveQueue(queue);
    return queue;
  }
  const settings = await getSettings();
  const row = queue.rows[idx];
  row.status = 'Opened';
  queue.currentIndex = idx;
  const url = withScheme(row.link);

  if (settings.sameTab && (await tabExists(queue.activeTabId))) {
    await saveQueue(queue); // persist before navigation so onUpdated sees the Opened row
    await chrome.tabs.update(queue.activeTabId, { url, active: true });
  } else {
    await saveQueue(queue);
    const tab = await chrome.tabs.create({ url, active: true });
    queue.activeTabId = tab.id;
    await saveQueue(queue);
  }
  return queue;
}

/** Close out the current row with a final status, then advance if the queue is running. */
async function finishCurrent(status, note) {
  const queue = await getQueue();
  const row = queue.rows[queue.currentIndex];
  if (row) {
    row.status = status;
    if (status === 'Applied') row.applied_on = today();
    appendNote(row, note);
  }
  await saveQueue(queue);
  if (row) await queueSync('applications', [syncApplication(row)]);
  if (queue.running) await openNext(queue);
}

// ---- resume choice via Gemini (optional, opt-in) -----------------------------

/** Ask Gemini which resume fits a job title nothing else matched. Cached per title. Returns a resume or null. */
async function geminiChooseResume(row, resumes, rules) {
  const hint = JobFillResumes.hintText(row);
  if (!hint) return null;
  const { resumeChoices = {} } = await chrome.storage.local.get('resumeChoices');
  const cached = resumes.find((r) => r.id === resumeChoices[hint]);
  if (cached) return cached;

  const options = resumes
    .map((r) => `- ${r.label}: ${rules.filter((x) => x.resumeId === r.id).map((x) => x.keywords).join('; ').slice(0, 300) || 'general roles'}`)
    .join('\n');
  const reply = await askAi(
    'Pick the best resume for this job. Reply with exactly one resume name from the list, or NONE.\n' +
      `Job title: ${hint}\nResumes (name: roles it is used for):\n${options}`
  );
  const wanted = JobFillMatcher.normalise(String(reply || '').replace(/^[\s"'-]+|[\s"']+$/g, ''));
  const pick = resumes.find((r) => JobFillMatcher.normalise(r.label) === wanted);
  if (pick) await chrome.storage.local.set({ resumeChoices: { ...resumeChoices, [hint]: pick.id } });
  return pick || null;
}

// ---- filling ---------------------------------------------------------------

async function injectAndFill(tabId) {
  const queue = await getQueue();
  const row = queue.rows[queue.currentIndex];
  if (!row || row.status !== 'Opened' || queue.activeTabId !== tabId) return;

  const data = await chrome.storage.local.get(['profile', 'resume', 'resumes', 'resumeRules', 'defaultResumeId', 'learned']);
  const settings = await getSettings();
  const { profile } = data;
  const resumes = JobFillResumes.withLegacy(data);
  const rules = data.resumeRules || [];
  let { resume, reason } = JobFillResumes.pickResume(row, {
    resumes,
    rules,
    defaultId: data.defaultResumeId,
    fuzzy: settings.fuzzyResume,
  });
  if (settings.geminiResume && resumes.length > 1 && (reason === 'default' || reason === 'no rule matched')) {
    try {
      const chosen = await geminiChooseResume(row, resumes, rules);
      if (chosen) ({ resume, reason } = { resume: chosen, reason: 'Gemini' });
    } catch (err) {
      log('gemini resume failed', err); // fall back to the default
    }
  }
  const resumeNote = resume ? `Resume: ${resume.label} (${reason})` : reason ? `Resume: none (${reason})` : '';
  if (resumeNote && !(row.notes || '').includes(resumeNote)) {
    row.notes = (row.notes || '').split(' | ').filter((n) => n && !n.startsWith('Resume: ')).concat(resumeNote).join(' | ');
    await saveQueue(queue);
  }
  if (!profile) {
    appendNote(row, 'No profile loaded');
    await saveQueue(queue);
    return;
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: CONTENT_FILES,
    });
    const publicSettings = { ...settings, geminiKey: undefined, kimiKey: undefined, customKey: undefined, geminiHasKey: hasAiKey(settings) };
    await chrome.tabs.sendMessage(tabId, {
      type: 'FILL',
      profile,
      row,
      headers: queue.headers,
      settings: publicSettings,
      resume,
      learned: data.learned || [],
      rowIndex: queue.currentIndex,
      total: queue.rows.length,
    });
  } catch (err) {
    log('inject failed', err);
    appendNote(row, 'Could not inject: ' + (err && err.message ? err.message : err));
    await saveQueue(queue);
  }
}

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'complete') withLock(() => injectAndFill(tabId)).catch((e) => log(e));
});

// ---- first install: use Ollama when it is running on this PC ------------------------
// JobAI's installer allows the extension in Ollama (OLLAMA_ORIGINS). A fresh install that finds
// Ollama picks it as the AI, with the default model if installed, else the largest chat model.
// A 403 means Ollama runs but was started before that setting: it is still picked, and its error
// message in the dashboard says to restart Ollama.

async function detectOllama(baseUrl = DEFAULT_SETTINGS.ollamaBaseUrl) {
  const root = String(baseUrl).replace(/\/v1\/?$/, '').replace(/\/+$/, '');
  try {
    const res = await fetch(`${root}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (res.status === 403) return { found: true, model: null };
    if (!res.ok) return { found: false };
    const models = ((await res.json()).models || []).filter((m) => m && m.name && !/embed/i.test(m.name));
    if (models.some((m) => m.name === DEFAULT_SETTINGS.ollamaModel)) return { found: true, model: DEFAULT_SETTINGS.ollamaModel };
    models.sort((a, b) => (b.size || 0) - (a.size || 0));
    return { found: true, model: models.length ? models[0].name : null };
  } catch {
    return { found: false };
  }
}

async function firstRunSetup() {
  const { settings } = await chrome.storage.local.get('settings');
  if (settings && settings.aiProvider) return null; // already chosen in the dashboard
  const ollama = await detectOllama();
  if (!ollama.found) return null;
  const next = { ...(settings || {}), aiProvider: 'ollama', geminiEnabled: true, ...(ollama.model ? { ollamaModel: ollama.model } : {}) };
  await chrome.storage.local.set({ settings: next });
  log('first run: using Ollama', ollama.model || '(default model)');
  return next;
}

// Clicking the toolbar icon opens the side panel (dashboard summary + queue controls).
function openPanelOnClick() {
  if (!chrome.sidePanel || !chrome.sidePanel.setPanelBehavior) return;
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((e) => log('side panel', e));
}
openPanelOnClick();

if (chrome.runtime.onInstalled) {
  chrome.runtime.onInstalled.addListener(({ reason } = {}) => {
    if (reason === 'install') withLock(firstRunSetup).catch((e) => log('first run', e));
  });
}

// ---- per-tab state: Pause, and "Remember?" offers not answered yet --------------
// Kept in session storage (cleared when the browser closes) so they survive moving to the next page
// or form step in the same tab. Falls back to memory where session storage is missing.

const memoryTabState = new Map();
const tabKey = (tabId) => `tab:${tabId}`;
let tabChain = Promise.resolve();

async function readTabState(tabId) {
  const fallback = { paused: false, pending: [] };
  if (chrome.storage.session) {
    const got = await chrome.storage.session.get(tabKey(tabId));
    return { ...fallback, ...(got[tabKey(tabId)] || {}) };
  }
  return { ...fallback, ...(memoryTabState.get(tabId) || {}) };
}

/** Read-modify-write one tab's state, one change at a time. */
function updateTabState(tabId, change) {
  const run = tabChain.then(async () => {
    const next = change(await readTabState(tabId));
    const empty = !next.paused && !next.pending.length;
    if (chrome.storage.session) {
      if (empty) await chrome.storage.session.remove(tabKey(tabId));
      else await chrome.storage.session.set({ [tabKey(tabId)]: next });
    } else if (empty) memoryTabState.delete(tabId);
    else memoryTabState.set(tabId, next);
    return next;
  });
  tabChain = run.catch(() => {});
  return run;
}

/** Offers as the content script shows them: question, answer and (for AI answers) the source. */
function cleanPending(items) {
  return (Array.isArray(items) ? items : []).slice(0, 50).map((i) => ({
    label: str(i && i.label).slice(0, 200),
    value: str(i && i.value).slice(0, 1000),
    ...(i && i.source === 'ai' ? { source: 'ai' } : {}),
  })).filter((i) => i.label && i.value);
}

/** Tell every frame of a tab; a tab without our content script (or already closed) is ignored. */
async function tellTab(tabId, msg) {
  if (tabId == null) return;
  try { await chrome.tabs.sendMessage(tabId, msg); } catch { /* no receiver */ }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  updateTabState(tabId, () => ({ paused: false, pending: [] })).catch(() => {});
  withLock(async () => {
    const queue = await getQueue();
    if (queue.activeTabId === tabId) {
      queue.activeTabId = null;
      await saveQueue(queue);
    }
  }).catch((e) => log(e));
});

// ---- memory page: what was saved in each browser session, and open conflicts -------------
// A session lasts until the browser closes (its id lives in session storage). Each session keeps
// one line per question (the latest save wins), so the Memory page lists every answer saved that
// session exactly once. Conflicts (a different answer to a question already saved) wait in
// `learnConflicts` until the user picks which answer to keep.

const MAX_SESSIONS = 60;
const MAX_SESSION_ENTRIES = 500;
const MAX_CONFLICTS = 200;
let memorySessionId = null; // fallback where session storage is missing

async function currentSessionId() {
  if (chrome.storage.session) {
    const got = await chrome.storage.session.get('memorySessionId');
    if (got.memorySessionId) return got.memorySessionId;
  } else if (memorySessionId) return memorySessionId;
  const id = 's' + Date.now().toString(36);
  if (chrome.storage.session) await chrome.storage.session.set({ memorySessionId: id });
  else memorySessionId = id;
  return id;
}

let memoryChain = Promise.resolve();
/** Add saves to this session's memory, unique by question. Entries: { label, answer, status, url?, source?, previous? }. */
function recordMemory(entries) {
  const list = (entries || []).filter((e) => e && JobFillMatcher.normalise(e.label) && str(e.answer));
  if (!list.length) return Promise.resolve();
  const run = memoryChain.then(async () => {
    const id = await currentSessionId();
    const { memorySessions = [] } = await chrome.storage.local.get('memorySessions');
    let session = memorySessions.find((s) => s.id === id);
    if (!session) {
      session = { id, started: new Date().toISOString(), entries: [] };
      memorySessions.push(session);
    }
    const at = new Date().toISOString();
    for (const e of list) {
      const key = JobFillMatcher.normalise(e.label);
      const i = session.entries.findIndex((x) => JobFillMatcher.normalise(x.label) === key);
      const prev = i === -1 ? null : session.entries[i];
      // Re-saving the same answer later in the session does not demote a 'new' or 'updated' line to 'same'.
      const status = prev && e.status === 'same' && JobFillMatcher.normalise(prev.answer) === JobFillMatcher.normalise(e.answer) ? prev.status : e.status;
      const entry = {
        label: str(e.label).slice(0, 200), answer: str(e.answer).slice(0, 1000), status, at,
        ...(e.url ? { url: str(e.url).slice(0, 500) } : prev && prev.url ? { url: prev.url } : {}),
        ...(e.source ? { source: e.source } : {}),
        ...(e.previous ? { previous: str(e.previous).slice(0, 1000) } : {}),
      };
      if (i === -1) session.entries.push(entry);
      else session.entries[i] = entry;
    }
    session.entries = session.entries.slice(-MAX_SESSION_ENTRIES);
    session.updated = at;
    await chrome.storage.local.set({ memorySessions: memorySessions.slice(-MAX_SESSIONS) });
  });
  memoryChain = run.catch(() => {});
  return run;
}

/** Show the number of conflicts waiting for a decision on the toolbar icon. */
function updateConflictBadge(count) {
  if (!chrome.action || !chrome.action.setBadgeText) return;
  try {
    chrome.action.setBadgeText({ text: count ? String(Math.min(count, 99)) : '' });
    if (count) chrome.action.setBadgeBackgroundColor({ color: '#f0a830' });
  } catch { /* badge is cosmetic */ }
}

async function refreshConflictBadge() {
  const { learnConflicts = [] } = await chrome.storage.local.get('learnConflicts');
  updateConflictBadge(learnConflicts.length);
}

// ---- AI providers (optional, user's own key) ------------------------------
// Gemini (Google) or Kimi (Moonshot AI). The geminiEnabled / geminiResume / geminiPlan settings keep
// their names for stored-data compatibility but switch the selected provider on and off.

const str = (v) => String(v == null ? '' : v).trim();

/** Providers that speak the OpenAI-style /chat/completions API. Settings are stored flat as
 *  <prefix>Key / <prefix>Model / <prefix>BaseUrl / <prefix>Rpm. A local model is slow on CPU, so it
 *  gets a long timeout and queue wait; it still runs one request at a time. */
const CHAT_PROVIDERS = {
  kimi: { name: 'Kimi', needsKey: true, timeoutMs: 60000, maxWaitMs: 120000 },
  ollama: { name: 'Ollama', needsKey: false, timeoutMs: 300000, maxWaitMs: 900000, rpm: 1000 },
  custom: { name: 'Custom AI', needsKey: false, timeoutMs: 120000, maxWaitMs: 180000 },
};

/** Provider, key and model to use: the saved settings, optionally overridden (Test button, unsaved fields). */
function aiConfig(settings, over = {}) {
  const provider = str(over.provider || settings.aiProvider);
  const chat = CHAT_PROVIDERS[provider];
  if (chat) {
    const pick = (field) => str(over[field[0].toLowerCase() + field.slice(1)] || settings[provider + field] || DEFAULT_SETTINGS[provider + field]);
    return {
      ...chat, provider, chat: true,
      key: pick('Key'),
      model: pick('Model'),
      baseUrl: pick('BaseUrl').replace(/\/+$/, ''),
      rpm: chat.rpm || Number(over.rpm || settings[provider + 'Rpm']) || DEFAULT_SETTINGS[provider + 'Rpm'] || 60,
    };
  }
  return {
    provider: 'gemini', name: 'Gemini', needsKey: true,
    key: str(over.key || settings.geminiKey),
    model: str(over.model || settings.geminiModel || DEFAULT_SETTINGS.geminiModel),
  };
}

/** The selected provider is configured: a key where one is needed, and a model and URL for the rest. */
const aiReady = (cfg) => (cfg.needsKey ? !!cfg.key : !!(cfg.model && cfg.baseUrl));
const hasAiKey = (settings) => aiReady(aiConfig(settings));

/** `resume` ({ base64, type }) is attached as a PDF part for Gemini; Kimi gets the text prompt only. */
async function askAi(prompt, json = false, resume = null) {
  const settings = await getSettings();
  const cfg = aiConfig(settings);
  if (!settings.geminiEnabled || !aiReady(cfg)) return null;
  return callAi(cfg, prompt, json, resume);
}

function callAi(cfg, prompt, json = false, resume = null) {
  if (cfg.chat) return throttle(cfg.name, cfg.rpm, cfg.maxWaitMs, () => callChat(cfg, prompt, json));
  const parts = [{ text: prompt }];
  if (resume && resume.base64 && /pdf/i.test(resume.type || '')) {
    parts.push({ inlineData: { mimeType: 'application/pdf', data: resume.base64 } });
  }
  return callGemini(cfg.key, cfg.model, parts, json);
}

// ---- sharing with the JobAI desktop app (optional, local only) ------------------
// Your profile, finished applications and saved answers go to JobAI's sync service on this PC
// (in JobAI: src/services/sync.server.js), so its interview answers know your
// history. Items wait in an outbox while JobAI is closed and are sent on the next event.

const SYNC_KINDS = ['applications', 'answers'];
const SYNC_OUTBOX_MAX = 1000;
let syncing = null;

const syncBase = (settings, url) => str(url || settings.syncUrl || DEFAULT_SETTINGS.syncUrl).replace(/\/+$/, '');

/** One application as JobAI stores it: plain values only, named the same for every sheet. */
function syncApplication(row) {
  const out = {};
  for (const [k, v] of Object.entries(row || {})) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  const title = str(row.role || row.title) || JobFillResumes.hintText(row);
  if (title) out.title = title;
  if (row.applied_on) out.appliedOn = row.applied_on;
  delete out.applied_on;
  return out;
}

async function queueSync(kind, items) {
  if (!items.length) return;
  const { syncOutbox = {} } = await chrome.storage.local.get('syncOutbox');
  syncOutbox[kind] = [...(syncOutbox[kind] || []), ...items].slice(-SYNC_OUTBOX_MAX);
  await chrome.storage.local.set({ syncOutbox });
  flushSync().catch((err) => log('sync failed', err));
}

/** Send what is queued; resolves to the number of items sent. One flush at a time. */
function flushSync(url) {
  if (syncing) return syncing;
  syncing = (async () => {
    const settings = await getSettings();
    if (!settings.syncEnabled && !url) return 0;
    let sent = 0;
    // The profile goes whenever it differs from the copy JobAI last received,
    // or when JobAI says it has none (reinstalled, or using another knowledge
    // folder), so a profile sent once is never lost for good.
    const { profile, syncProfileSent = '' } = await chrome.storage.local.get(['profile', 'syncProfileSent']);
    const profileJson = profile ? JSON.stringify(profile) : '';
    let sendProfile = !!profileJson && profileJson !== syncProfileSent;
    if (profileJson && !sendProfile) {
      const health = await fetch(`${syncBase(settings, url)}/v1/health`, { signal: AbortSignal.timeout(5000) })
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null);
      sendProfile = !!health && health.hasProfile === false;
    }
    if (sendProfile) {
      const res = await fetch(`${syncBase(settings, url)}/v1/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`JobAI answered ${res.status}`);
      await chrome.storage.local.set({ syncProfileSent: profileJson });
      sent++;
    }
    for (const kind of SYNC_KINDS) {
      const { syncOutbox = {} } = await chrome.storage.local.get('syncOutbox');
      const items = syncOutbox[kind] || [];
      if (!items.length) continue;
      const res = await fetch(`${syncBase(settings, url)}/v1/${kind}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`JobAI answered ${res.status}`);
      // Drop only what was sent; more may have been queued meanwhile.
      const now = (await chrome.storage.local.get('syncOutbox')).syncOutbox || {};
      now[kind] = (now[kind] || []).slice(items.length);
      await chrome.storage.local.set({ syncOutbox: now });
      sent += items.length;
    }
    return sent;
  })().finally(() => { syncing = null; });
  return syncing;
}

async function testSync(msg) {
  const settings = await getSettings();
  const base = syncBase(settings, msg.url);
  let health;
  try {
    const res = await fetch(`${base}/v1/health`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`JobAI answered ${res.status}`);
    health = await res.json();
  } catch (err) {
    throw new Error(err && /answered/.test(err.message) ? err.message : `JobAI is not running at ${base}. Start the JobAI app and try again.`);
  }
  const sent = await flushSync(msg.url);
  return { kbDir: health.kbDir, sent };
}

// ---- request queue for rate-limited providers --------------------------------
// Runs one request at a time per provider and spaces their starts 60/rpm seconds apart, so a
// low-tier key (e.g. 3 requests a minute, concurrency 1) is not refused mid-form. A 429 that
// means "slow down" is retried after Retry-After; a request that would wait longer than
// maxWaitMs is dropped (the field simply stays amber) rather than stalling the fill.

const AI_MAX_RETRIES = 2;
const limiters = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function throttle(name, rpm, maxWaitMs, task) {
  const l = limiters[name] || (limiters[name] = { chain: Promise.resolve(), nextAt: 0 });
  const gap = Math.ceil(60000 / Math.max(1, rpm)) + 250; // small margin over the provider's window
  const queuedAt = Date.now();
  const tooLate = (ms) => Date.now() + ms - queuedAt > maxWaitMs;
  const run = l.chain.then(async () => {
    const wait = Math.max(0, l.nextAt - Date.now());
    if (tooLate(wait)) {
      throw new Error(`${name} is busy (rate limit: ${rpm} requests a minute); skipped this question.`);
    }
    if (wait) await sleep(wait);
    for (let attempt = 0; ; attempt++) {
      l.nextAt = Date.now() + gap;
      try {
        return await task();
      } catch (err) {
        if (err.retryAfterMs == null || attempt >= AI_MAX_RETRIES) throw err;
        const backoff = Math.max(err.retryAfterMs, gap);
        if (tooLate(backoff)) throw err;
        log(`${name} rate-limited; retrying in ${backoff} ms`);
        await sleep(backoff);
      }
    }
  });
  l.chain = run.catch(() => {});
  return run;
}

/** One OpenAI-style chat completion (Kimi, Ollama, or a custom endpoint). Throws a readable error on
 *  failure; a retryable 429 carries `retryAfterMs` for the queue. */
async function callChat(cfg, prompt, json = false) {
  const ollama = cfg.provider === 'ollama';
  let res;
  try {
    res = ollama ? await ollamaFetch(cfg, prompt, json, true) : await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {}) },
      body: JSON.stringify({
        model: cfg.model,
        messages: [{ role: 'user', content: prompt }],
        ...(json ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    // A model without a thinking mode rejects the `think` flag; ask again without it.
    if (ollama && res.status === 400) {
      const body = await res.clone().json().catch(() => ({}));
      if (/think/i.test(str(body.error))) res = await ollamaFetch(cfg, prompt, json, false);
    }
  } catch (err) {
    if (err && err.name === 'TimeoutError') {
      throw new Error(`${cfg.name} did not answer within ${cfg.timeoutMs / 1000} seconds` +
        (cfg.provider === 'ollama' ? '; try a smaller model.' : '; try again.'));
    }
    throw new Error(cfg.provider === 'ollama'
      ? `Could not reach Ollama at ${cfg.baseUrl}. Start the Ollama app (or run "ollama serve") and try again.`
      : `Could not reach ${cfg.name} (no response from ${cfg.baseUrl}). Check your internet connection, VPN or proxy, and the API base URL.`);
  }
  if (!res.ok) throw await chatError(res, cfg);
  const data = await res.json();
  // Reasoning models served locally may inline their thinking; keep only the answer.
  const text = str(ollama ? data.message?.content : data.choices?.[0]?.message?.content).replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  return text || null;
}

/** Ollama's own /api/chat (the saved URL may end in /v1, its OpenAI-style path). Unlike /v1 it can
 *  switch thinking off, which is slow on a laptop GPU and spills text into JSON answers, and cap the
 *  context so a small model stays inside a 4 GB card. `format: 'json'` constrains the output itself. */
const OLLAMA_CONTEXT = 4096;
function ollamaFetch(cfg, prompt, json, thinkOff) {
  return fetch(`${cfg.baseUrl.replace(/\/v1$/i, '')}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: cfg.model,
      messages: [{ role: 'user', content: prompt }],
      stream: false,
      ...(thinkOff ? { think: false } : {}),
      ...(json ? { format: 'json' } : {}),
      options: { num_ctx: OLLAMA_CONTEXT },
    }),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
}

async function chatError(res, cfg) {
  let detail = '';
  let type = '';
  try {
    const body = await res.json();
    const e = typeof body.error === 'string' ? { message: body.error } : body.error || {};
    ({ message: detail = '', type = '' } = e);
  } catch { /* body was not JSON */ }
  const noFunds = res.status === 429 && (/quota/i.test(type) || /balance|quota|recharge|credit/i.test(detail));
  const hints = {
    kimi: {
      401: 'the API key is not valid (keys from platform.moonshot.cn need base URL https://api.moonshot.cn/v1)',
      404: `the model "${cfg.model}" was not found (check the model list in your Moonshot console)`,
    },
    ollama: {
      403: 'Ollama refused the extension. Set the environment variable OLLAMA_ORIGINS=chrome-extension://* and restart Ollama',
      404: `the model "${cfg.model}" is not installed. Run: ollama pull ${cfg.model}`,
    },
  }[cfg.provider] || {};
  const why = hints[res.status] || {
    400: 'the request was rejected',
    401: 'the API key is not valid',
    403: 'this key is not allowed to use that model',
    404: `the model "${cfg.model}" was not found`,
    429: noFunds ? 'the account is out of balance or quota' : 'rate-limited; JobFill waited and retried but the limit held',
  }[res.status] || 'the server returned an error';
  const err = new Error(`${cfg.name} HTTP ${res.status}: ${why}${detail ? ` (${detail})` : ''}`);
  if (res.status === 429 && !noFunds) {
    const header = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
    err.retryAfterMs = header > 0 ? header * 1000 : 0;
  }
  return err;
}

/** One generateContent call. Throws a readable error (bad key, unknown model, quota) on failure. */
async function callGemini(key, model, parts, json = false) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ parts }],
        ...(json ? { generationConfig: { responseMimeType: 'application/json' } } : {}),
      }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    if (err && err.name === 'TimeoutError') throw new Error('Gemini did not answer within 20 seconds; try again.');
    throw new Error('Could not reach Gemini (no response from generativelanguage.googleapis.com). ' +
      'Check your internet connection, VPN or proxy, and any ad/privacy blocker that may block Google APIs.');
  }
  if (!res.ok) throw new Error(await geminiErrorText(res, model));
  const data = await res.json();
  return (data.candidates?.[0]?.content?.parts?.[0]?.text || '').trim() || null;
}

async function geminiErrorText(res, model) {
  let detail = '';
  try { detail = ((await res.json()).error || {}).message || ''; } catch { /* body was not JSON */ }
  const why = {
    400: /api key/i.test(detail) ? 'the API key is not valid' : 'Google rejected the request',
    401: 'the API key is not valid',
    403: 'this key is not allowed to use the Gemini API',
    404: `the model "${model}" was not found`,
    429: 'the key is out of quota or rate-limited; try again later',
  }[res.status] || 'Gemini returned an error';
  return `Gemini HTTP ${res.status}: ${why}${detail ? ` (${detail})` : ''}`;
}

/** Settings → "Test API key": ask one sample application question with the provider/key/model typed
 *  in the dashboard (saved or not), using a small slice of the profile. Ignores the "use AI" switches. */
async function testAi(msg) {
  const settings = await getSettings();
  const cfg = aiConfig(settings, msg);
  if (!aiReady(cfg)) throw new Error(cfg.needsKey ? `Enter a ${cfg.name} API key first.` : `Enter the ${cfg.name} base URL and model first.`);
  const { profile } = await chrome.storage.local.get('profile');
  const p = profile || {};
  const brief = {
    name: p.personal?.fullName || p.personal?.firstName || '',
    headline: p.personal?.headline || '',
    skills: p.job?.skills || '',
    experience: (p.experience || []).slice(0, 3).map((e) => `${e.title} at ${e.company}`),
  };
  const question = 'Why are you a good fit for a Software Developer role?';
  const prompt = `You are filling a job application form for this candidate: ${JSON.stringify(brief)}.\n` +
    `Answer the form question "${question}" in at most 2 sentences, using only facts above.`;
  const started = Date.now();
  const answer = await callAi(cfg, prompt);
  if (!answer) throw new Error(`${cfg.name} replied, but with an empty answer.`);
  return { provider: cfg.provider, model: cfg.model, question, answer, ms: Date.now() - started };
}

// ---- message router --------------------------------------------------------

const handlers = {
  async START() {
    const queue = await getQueue();
    queue.running = true;
    await openNext(queue);
  },
  async PAUSE() {
    const queue = await getQueue();
    queue.running = false;
    await saveQueue(queue);
  },
  // ‹ › navigation in the panel: open the previous/next row without changing its status.
  async GO(msg) {
    const queue = await getQueue();
    if (!queue.rows.length) return;
    const base = queue.currentIndex < 0 ? 0 : queue.currentIndex;
    const i = Math.max(0, Math.min(queue.rows.length - 1, base + (msg.delta || 0)));
    queue.currentIndex = i;
    const row = queue.rows[i];
    if (!row.status || row.status === 'Pending') row.status = 'Opened';
    const url = withScheme(row.link);
    const settings = await getSettings();
    if (settings.sameTab && (await tabExists(queue.activeTabId))) {
      await saveQueue(queue);
      await chrome.tabs.update(queue.activeTabId, { url, active: true });
    } else {
      await saveQueue(queue);
      const tab = await chrome.tabs.create({ url, active: true });
      queue.activeTabId = tab.id;
      await saveQueue(queue);
    }
  },
  NEXT: (msg) => finishCurrent('Applied', msg.notes),
  // Skipping a job means it was not applied to: record it as Failed so it shows up as "failed to apply".
  SKIP: (msg) => finishCurrent('Failed', msg.reason || 'Did not apply (skipped)'),
  FAIL: (msg) => finishCurrent('Failed', msg.reason),
  async REFILL() {
    const queue = await getQueue();
    if (queue.activeTabId != null) await chrome.tabs.sendMessage(queue.activeTabId, { type: 'REFILL' });
  },
  async SET_QUEUE(msg) {
    await saveQueue({ ...EMPTY_QUEUE, headers: msg.headers, rows: msg.rows });
  },
  async UPDATE_ROW(msg) {
    const queue = await getQueue();
    if (queue.rows[msg.index]) Object.assign(queue.rows[msg.index], msg.patch);
    await saveQueue(queue);
  },
  async FILL_RESULT(msg) {
    const queue = await getQueue();
    const row = queue.rows[queue.currentIndex];
    if (!row) return;
    const attn = msg.needsAttention.length ? ' · attention: ' + msg.needsAttention.slice(0, 8).join(', ') : '';
    // Replace an earlier fill summary but keep any failure/skip notes.
    const ai = msg.ai && msg.ai.length ? ' · AI-suggested: ' + msg.ai.slice(0, 8).join(', ') : '';
    const summary = `Filled ${msg.filled}/${msg.total}${attn}${ai}`;
    const kept = (row.notes || '').split(' | ').filter((n) => n && !n.startsWith('Filled '));
    row.notes = [summary, ...kept].join(' | ');
    await saveQueue(queue);
  },
  async FRAME_RESULT(msg, sender) {
    // Sub-frames report to the top frame, which owns the floating panel.
    await chrome.tabs.sendMessage(sender.tab.id, msg, { frameId: 0 });
  },
  GEMINI: (msg) => askAi(msg.prompt, !!msg.json, msg.resume), // name kept: content scripts send it
  TEST_AI: (msg) => testAi(msg),
  TEST_GEMINI: (msg) => testAi({ ...msg, provider: 'gemini' }),
  // The ambient (auto-fill-on-open) content script asks whether this tab is the one the queue is
  // driving. If it is, the auto script stands down and lets the queue fill it (no double-fill).
  // "Scan & fill this page" from the popup: fill the active tab on demand, whatever page it is.
  async SCAN_FILL_ACTIVE() {
    const { profile } = await chrome.storage.local.get('profile');
    if (!profile) throw new Error('No profile yet — open the dashboard and add your details first.');
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id == null) throw new Error('No active tab.');
    if (/^(chrome|edge|brave|about|chrome-extension|edge-extension|view-source|devtools):/i.test(tab.url || '') ||
        /^https:\/\/(chrome|microsoftedge)\.google\.com\/webstore/i.test(tab.url || '')) {
      throw new Error('This page can’t be filled (browser or extension page).');
    }
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'SCAN_FILL' });
    } catch {
      // content script not present (e.g. it loaded before the extension was reloaded): inject, then retry
      await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: FORCE_FILES });
      await chrome.tabs.sendMessage(tab.id, { type: 'SCAN_FILL' });
    }
    return { ok: true };
  },
  async IS_QUEUE_TAB(_msg, sender) {
    const queue = await getQueue();
    const row = queue.rows[queue.currentIndex];
    const isQueueTab = !!(sender && sender.tab && queue.activeTabId === sender.tab.id && row && row.status === 'Opened');
    return { queue: isQueueTab };
  },
  async LEARN(msg, sender) {
    // One answer per normalised question. A new question is stored; the same answer again just
    // refreshes its date; a *different* answer to a saved question is not stored but held as a
    // conflict for the user to decide (in the page panel or on the Memory page).
    const { learned = [], learnConflicts = [] } = await chrome.storage.local.get(['learned', 'learnConflicts']);
    const saved = [];
    const memory = [];
    const conflicts = [];
    const url = str(msg.url || (sender && sender.tab && sender.tab.url)).slice(0, 500);
    for (const item of msg.items || []) {
      const label = String(item.label || '').trim();
      const answer = String(item.value == null ? '' : item.value).trim();
      const key = JobFillMatcher.normalise(label);
      if (!key || !answer) continue;
      const entry = { label, answer, saved: today(), ...(item.source === 'ai' ? { source: 'ai' } : {}) };
      const i = learned.findIndex((l) => JobFillMatcher.normalise(l.label) === key);
      const old = i === -1 ? null : learned[i];
      if (old && JobFillMatcher.normalise(old.answer) !== JobFillMatcher.normalise(answer)) {
        const c = { id: `c${Date.now().toString(36)}${conflicts.length}`, label, savedLabel: old.label, oldAnswer: old.answer, newAnswer: answer, at: new Date().toISOString(), url, ...(item.source === 'ai' ? { source: 'ai' } : {}) };
        conflicts.push(c);
        continue;
      }
      if (i === -1) learned.push(entry);
      else learned[i] = { ...old, saved: entry.saved };
      saved.push({ label, value: answer });
      memory.push({ label, answer, status: old ? 'same' : 'new', url, ...(item.source === 'ai' ? { source: 'ai' } : {}) });
    }
    // Latest conflict per question; a save that now agrees with the stored answer clears a stale one.
    const touched = new Set([...saved, ...conflicts].map((x) => JobFillMatcher.normalise(x.label)));
    const nextConflicts = learnConflicts.filter((c) => !touched.has(JobFillMatcher.normalise(c.label))).concat(conflicts);
    await chrome.storage.local.set({ learned: learned.slice(-MAX_LEARNED), learnConflicts: nextConflicts.slice(-MAX_CONFLICTS) });
    await recordMemory(memory).catch((err) => log('could not record session memory', err));
    updateConflictBadge(nextConflicts.length);
    // The answers are stored; sharing them with JobAI is best effort and must not fail the save.
    try {
      await queueSync('answers', saved.map((i) => ({ question: i.label, answer: i.value, saved: today() })));
    } catch (err) {
      log('could not queue answers for JobAI', err);
    }
    const tabId = sender && sender.tab && sender.tab.id;
    if (tabId != null && touched.size) {
      await updateTabState(tabId, (s) => ({ ...s, pending: s.pending.filter((p) => !touched.has(JobFillMatcher.normalise(p.label))) })).catch(() => {});
      // Not awaited: the sender is waiting for this reply.
      if (saved.length) tellTab(tabId, { type: 'LEARNED', items: saved });
      if (conflicts.length) tellTab(tabId, { type: 'LEARN_CONFLICTS', items: conflicts });
    }
    return { saved: saved.length, conflicts };
  },
  // The user's answer to a conflict: keep the saved answer, take the new one, or type another.
  async LEARN_RESOLVE(msg, sender) {
    const { learned = [], learnConflicts = [] } = await chrome.storage.local.get(['learned', 'learnConflicts']);
    const c = learnConflicts.find((x) => x.id === msg.id) ||
      learnConflicts.find((x) => msg.label && JobFillMatcher.normalise(x.label) === JobFillMatcher.normalise(msg.label));
    if (!c) throw new Error('That conflict was already resolved.');
    const key = JobFillMatcher.normalise(c.label);
    const remaining = learnConflicts.filter((x) => x !== c);
    let answer = null;
    if (msg.choice === 'new') answer = c.newAnswer;
    else if (msg.choice === 'custom') answer = str(msg.answer);
    else if (msg.choice !== 'old') throw new Error('Choose old, new or custom.');
    if (msg.choice === 'custom' && !answer) throw new Error('Type the answer to keep.');
    if (answer != null) {
      const i = learned.findIndex((l) => JobFillMatcher.normalise(l.label) === key);
      const entry = { label: i === -1 ? c.label : learned[i].label, answer, saved: today(), ...(msg.choice === 'new' && c.source === 'ai' ? { source: 'ai' } : {}) };
      if (i === -1) learned.push(entry);
      else learned[i] = entry;
    }
    await chrome.storage.local.set({ learned: learned.slice(-MAX_LEARNED), learnConflicts: remaining });
    updateConflictBadge(remaining.length);
    const kept = answer == null ? c.oldAnswer : answer;
    await recordMemory([{ label: c.label, answer: kept, status: answer == null ? 'kept' : 'updated', previous: answer == null ? c.newAnswer : c.oldAnswer, url: c.url }])
      .catch((err) => log('could not record session memory', err));
    if (answer != null) {
      try { await queueSync('answers', [{ question: c.label, answer, saved: today() }]); } catch (err) { log('could not queue answers for JobAI', err); }
    }
    const tabId = sender && sender.tab && sender.tab.id;
    if (tabId != null) tellTab(tabId, { type: 'LEARNED', items: [{ label: c.label, value: kept }] });
    return { label: c.label, answer: kept };
  },
  async OPEN_MEMORY() {
    await chrome.tabs.create({ url: chrome.runtime.getURL('memory/memory.html'), active: true });
  },
  // Dashboard edits of saved answers go through here, under the same lock as LEARN, so an edit
  // can never overwrite an answer saved from a page at the same moment.
  async LEARN_UPDATE(msg) {
    const { learned = [] } = await chrome.storage.local.get('learned');
    const key = JobFillMatcher.normalise(msg.key);
    const i = learned.findIndex((l) => JobFillMatcher.normalise(l.label) === key);
    if (i === -1) throw new Error('That saved answer no longer exists.');
    const entry = { ...learned[i] };
    if (msg.label != null && str(msg.label)) entry.label = str(msg.label);
    if (msg.answer != null) entry.answer = str(msg.answer);
    learned[i] = entry;
    // Renaming a question onto another saved one keeps just the edited entry.
    const newKey = JobFillMatcher.normalise(entry.label);
    const kept = learned.filter((l, j) => j === i || JobFillMatcher.normalise(l.label) !== newKey);
    // Editing a question by hand settles any open conflict about it.
    const { learnConflicts = [] } = await chrome.storage.local.get('learnConflicts');
    const conflictsLeft = learnConflicts.filter((c) => ![key, newKey].includes(JobFillMatcher.normalise(c.label)));
    await chrome.storage.local.set({ learned: kept, learnConflicts: conflictsLeft });
    updateConflictBadge(conflictsLeft.length);
    await recordMemory([{ label: entry.label, answer: entry.answer, status: 'edited' }]).catch((err) => log(err));
    return entry;
  },
  async LEARN_DELETE(msg) {
    const { learned = [] } = await chrome.storage.local.get('learned');
    const key = JobFillMatcher.normalise(msg.label);
    await chrome.storage.local.set({ learned: learned.filter((l) => JobFillMatcher.normalise(l.label) !== key) });
  },
  async MEMORY_DELETE_SESSION(msg) {
    const { memorySessions = [] } = await chrome.storage.local.get('memorySessions');
    await chrome.storage.local.set({ memorySessions: memorySessions.filter((s) => s.id !== msg.id) });
  },
  TEST_SYNC: (msg) => testSync(msg),
  async LEARN_SUGGEST(msg, sender) {
    // Sub-frames offer suggestions to the top frame, which owns the panel.
    await chrome.tabs.sendMessage(sender.tab.id, msg, { frameId: 0 });
  },
  // The top frame's unanswered "Remember?" offers, kept for the next page or step of this tab.
  async LEARN_PENDING(msg, sender) {
    if (!sender || !sender.tab || sender.tab.id == null) return;
    await updateTabState(sender.tab.id, (s) => ({ ...s, pending: cleanPending(msg.items) }));
  },
  async TAB_STATE(_msg, sender) {
    if (!sender || !sender.tab || sender.tab.id == null) return { paused: false, pending: [] };
    return readTabState(sender.tab.id);
  },
  // Pause / Resume filling on one tab: remembered for the tab, and passed to all its frames.
  async SET_PAUSED(msg, sender) {
    if (!sender || !sender.tab || sender.tab.id == null) return;
    const paused = !!msg.paused;
    await updateTabState(sender.tab.id, (s) => ({ ...s, paused }));
    tellTab(sender.tab.id, { type: 'PAUSED', paused });
    return { paused };
  },
};

const UNLOCKED = new Set(['GEMINI', 'TEST_AI', 'TEST_SYNC', 'TEST_GEMINI', 'FRAME_RESULT', 'LEARN_SUGGEST', 'LEARN_PENDING', 'TAB_STATE', 'SET_PAUSED', 'OPEN_MEMORY']);

// ---- keyboard macros -------------------------------------------------------
// Hotkeys (customise at chrome://extensions/shortcuts): fill the page, or step the queue
// without opening the popup — like a keyboard macro for applying.
if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    const run = {
      scan_fill: () => handlers.SCAN_FILL_ACTIVE(),
      applied_next: () => withLock(() => finishCurrent('Applied', '')),
      skip_job: () => withLock(() => finishCurrent('Failed', 'Did not apply (skipped)')),
    }[command];
    if (run) run().catch((e) => log('command', command, e));
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = handlers[msg && msg.type];
  if (!handler) return false;
  // Network-bound and relay handlers must not hold the queue lock.
  const run = UNLOCKED.has(msg.type) ? () => handler(msg, sender) : () => withLock(() => handler(msg, sender));
  run()
    .then((result) => sendResponse({ ok: true, result }))
    .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
  return true; // async response
});

// Send anything queued while JobAI was closed, and a profile you just edited.
if (chrome.storage.onChanged) chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes.profile) flushSync().catch(() => {}); });
if (chrome.runtime.onStartup) chrome.runtime.onStartup.addListener(() => { flushSync().catch(() => {}); refreshConflictBadge().catch(() => {}); });
refreshConflictBadge().catch(() => {});
