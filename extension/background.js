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
  geminiModel: 'gemini-2.0-flash',
  learnPrompt: true, // offer to remember answers the user types
  learnAuto: false, // save them without asking
  fuzzyResume: true, // match similar job titles to a resume (offline)
  geminiResume: false, // let Gemini pick a resume when nothing else matches
  geminiPlan: false, // let Gemini suggest answers for fields the extension could not fill
  autoFillOnOpen: true, // fill any job application form the moment you open it, like a password manager
};
const MAX_LEARNED = 500;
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

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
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
  const reply = await askGemini(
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
    const publicSettings = { ...settings, geminiKey: undefined, geminiHasKey: !!settings.geminiKey };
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

chrome.tabs.onRemoved.addListener((tabId) => {
  withLock(async () => {
    const queue = await getQueue();
    if (queue.activeTabId === tabId) {
      queue.activeTabId = null;
      await saveQueue(queue);
    }
  }).catch((e) => log(e));
});

// ---- Gemini (optional, user's own key) -------------------------------------

/** `resume` ({ base64, type }) is attached as a PDF part so answers can draw on the resume itself. */
async function askGemini(prompt, json = false, resume = null) {
  const settings = await getSettings();
  if (!settings.geminiEnabled || !settings.geminiKey) return null;
  const parts = [{ text: prompt }];
  if (resume && resume.base64 && /pdf/i.test(resume.type || '')) {
    parts.push({ inlineData: { mimeType: 'application/pdf', data: resume.base64 } });
  }
  return callGemini(settings.geminiKey, settings.geminiModel, parts, json);
}

/** One generateContent call. Throws a readable error (bad key, unknown model, quota) on failure. */
async function callGemini(key, model, parts, json = false) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ parts }],
      ...(json ? { generationConfig: { responseMimeType: 'application/json' } } : {}),
    }),
    signal: AbortSignal.timeout(20000),
  });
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

/** Settings → "Test API key": ask one sample application question with the key/model typed in the
 *  dashboard (saved or not), using a small slice of the profile. Ignores the "use Gemini" switches. */
async function testGemini(msg) {
  const settings = await getSettings();
  const key = String(msg.key || settings.geminiKey || '').trim();
  const model = String(msg.model || settings.geminiModel || 'gemini-2.0-flash').trim();
  if (!key) throw new Error('Enter a Gemini API key first.');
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
  const answer = await callGemini(key, model, [{ text: prompt }]);
  if (!answer) throw new Error('Gemini replied, but with an empty answer.');
  return { model, question, answer, ms: Date.now() - started };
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
  GEMINI: (msg) => askGemini(msg.prompt, !!msg.json, msg.resume),
  TEST_GEMINI: (msg) => testGemini(msg),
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
  async LEARN(msg) {
    // Upsert by normalised question so the same question keeps one (latest) answer.
    const { learned = [] } = await chrome.storage.local.get('learned');
    for (const item of msg.items || []) {
      const label = String(item.label || '').trim();
      const answer = String(item.value == null ? '' : item.value).trim();
      const key = JobFillMatcher.normalise(label);
      if (!key || !answer) continue;
      const entry = { label, answer, saved: today() };
      const i = learned.findIndex((l) => JobFillMatcher.normalise(l.label) === key);
      if (i === -1) learned.push(entry);
      else learned[i] = entry;
    }
    await chrome.storage.local.set({ learned: learned.slice(-MAX_LEARNED) });
  },
  async LEARN_SUGGEST(msg, sender) {
    // Sub-frames offer suggestions to the top frame, which owns the panel.
    await chrome.tabs.sendMessage(sender.tab.id, msg, { frameId: 0 });
  },
};

const UNLOCKED = new Set(['GEMINI', 'TEST_GEMINI', 'FRAME_RESULT', 'LEARN_SUGGEST']);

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
