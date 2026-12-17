// Dashboard: uploads, queue table, export, settings.
// Queue mutations go through the background worker so they never race with queue state changes.
const $ = (id) => document.getElementById(id);
const { validateProfile } = JobFillSchema;
const { STATUSES, rowsFromAoa, aoaFromQueue, exportName } = JobFillJobs;

const MAX_RESUME_BYTES = 2 * 1024 * 1024;
const SETTING_DEFAULTS = { autoFillOnOpen: true, overwrite: false, sameTab: false, geminiEnabled: false, geminiKey: '', geminiModel: 'gemini-3.8-flash', aiProvider: 'gemini', kimiKey: '', kimiModel: 'kimi-k2-turbo-preview', kimiBaseUrl: 'https://api.moonshot.ai/v1', kimiRpm: 3,
  ollamaModel: 'qwen3.5:4b', ollamaBaseUrl: 'http://localhost:11434/v1', customBaseUrl: '', customKey: '', customModel: '', customRpm: 60, learnPrompt: true, learnAuto: false, fuzzyResume: true, geminiResume: false, geminiPlan: false,
  syncEnabled: true, syncUrl: 'http://127.0.0.1:47321' };

const send = (type, extra) => chrome.runtime.sendMessage({ type, ...extra });

function showErrors(listId, errors) {
  const ul = $(listId);
  ul.replaceChildren(...errors.map((e) => Object.assign(document.createElement('li'), { textContent: e })));
}

function setStatus(id, text, ok) {
  const el = $(id);
  el.textContent = text;
  el.classList.toggle('ok', !!ok);
}

// ---- profile ---------------------------------------------------------------

async function onProfile(file) {
  showErrors('profileErrors', []);
  if (!file) return;
  let profile;
  try {
    profile = JSON.parse(await file.text());
  } catch (err) {
    setStatus('profileStatus', 'Not loaded.');
    return showErrors('profileErrors', ['Invalid JSON: ' + err.message]);
  }
  const errors = validateProfile(profile);
  if (errors.length) {
    setStatus('profileStatus', 'Not loaded.');
    return showErrors('profileErrors', errors);
  }
  await chrome.storage.local.set({ profile });
  renderProfile(profile);
}

function renderGreeting(profile) {
  const p = (profile && profile.personal) || {};
  const first = p.firstName || String(p.fullName || '').split(' ')[0];
  const hour = new Date().getHours();
  const part = hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening';
  $('greeting').textContent = first ? `Good ${part}, ${first}` : 'Overview';
}

function renderProfile(profile) {
  renderGreeting(profile);
  if (!profile) return setStatus('profileStatus', 'No profile loaded.');
  const name = profile.personal.fullName || profile.personal.firstName || profile.personal.email;
  setStatus('profileStatus', `Loaded: ${name} · ${(profile.rules || []).length} rules`, true);
}

// ---- resumes and mapping ---------------------------------------------------

const { withLegacy, pickResume } = JobFillResumes;
let resumeState = { resumes: [], rules: [], defaultId: null };
let fuzzyOn = true; // mirrors the fuzzyResume setting for the Resume column preview

function toBase64(buffer) {
  let bin = '';
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const kb = (r) => Math.round((r.base64.length * 3) / 4 / 1024);

async function saveResumes() {
  const { resumes, rules, defaultId } = resumeState;
  await chrome.storage.local.set({ resumes, resumeRules: rules, defaultResumeId: defaultId });
  await chrome.storage.local.remove('resume'); // legacy single-resume key
}

async function onResumes(files) {
  const problems = [];
  for (const file of files) {
    if (file.size > MAX_RESUME_BYTES) { problems.push(`${file.name}: larger than 2 MB, skipped.`); continue; }
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      problems.push(`${file.name}: only PDF resumes are supported.`);
      continue;
    }
    resumeState.resumes.push({
      id: crypto.randomUUID(),
      label: file.name.replace(/\.pdf$/i, ''),
      name: file.name,
      type: 'application/pdf',
      base64: toBase64(await file.arrayBuffer()),
    });
  }
  if (!resumeState.defaultId && resumeState.resumes.length) resumeState.defaultId = resumeState.resumes[0].id;
  await saveResumes();
  if (problems.length) setStatus('resumeStatus', problems.join(' '));
}

function tableRow(...children) {
  const tr = document.createElement('tr');
  for (const child of children) {
    const td = document.createElement('td');
    td.append(child);
    tr.append(td);
  }
  return tr;
}

function renderResumes(data) {
  resumeState = {
    resumes: withLegacy(data),
    rules: data.resumeRules || [],
    defaultId: data.defaultResumeId || null,
  };
  const { resumes, rules } = resumeState;
  setStatus('resumeStatus', resumes.length ? `${resumes.length} resume(s) loaded` : 'No resumes loaded.', resumes.length > 0);

  $('noResumes').hidden = resumes.length > 0;
  $('resumeTable').hidden = !resumes.length;
  $('resumeTable').tBodies[0].replaceChildren(...resumes.map((r) => {
    const label = Object.assign(document.createElement('input'), { type: 'text', value: r.label });
    label.onchange = () => { r.label = label.value.trim() || r.name; saveResumes(); };
    const def = Object.assign(document.createElement('input'), { type: 'radio', name: 'defaultResume', checked: r.id === resumeState.defaultId });
    def.onchange = () => { resumeState.defaultId = r.id; saveResumes(); };
    const del = Object.assign(document.createElement('button'), { textContent: 'Delete' });
    del.onclick = () => {
      resumeState.resumes = resumes.filter((x) => x.id !== r.id);
      resumeState.rules = rules.filter((x) => x.resumeId !== r.id);
      if (resumeState.defaultId === r.id) resumeState.defaultId = resumeState.resumes[0] ? resumeState.resumes[0].id : null;
      saveResumes();
    };
    return tableRow(label, r.name, kb(r) + ' KB', def, del);
  }));

  renderCategories();
}

// ---- resume categories -----------------------------------------------------
// Each "category" is one mapping rule: { category (name), keywords (titles), resumeId }.

function renderCategories() {
  const { resumes, rules } = resumeState;
  const list = $('categoryList');
  $('addCategory').disabled = !resumes.length;
  $('loadDefaults').disabled = !resumes.length;

  if (!resumes.length) {
    list.replaceChildren(Object.assign(document.createElement('p'), { className: 'hint', textContent: 'Add a resume first, then create categories here.' }));
    return;
  }
  if (!rules.length) {
    list.replaceChildren(Object.assign(document.createElement('p'), { className: 'hint', textContent: 'No categories yet. Click "Load default categories" for a ready-made set (Technical, Sales, BPO, Design…), or "+ Add category" to make your own.' }));
    return;
  }
  list.replaceChildren(...rules.map((rule, i) => categoryCard(rule, i)));
}

function categoryCard(rule, i) {
  const { resumes } = resumeState;
  const card = document.createElement('div');
  card.className = 'catcard';

  const head = document.createElement('div');
  head.className = 'cathead';

  const name = Object.assign(document.createElement('input'), { type: 'text', className: 'catname', value: rule.category || '', placeholder: 'Category name, e.g. Technical' });
  name.onchange = () => { rule.category = name.value.trim(); saveResumes(); };

  const useWrap = document.createElement('label');
  useWrap.className = 'catuse';
  useWrap.append('Use resume: ');
  const sel = document.createElement('select');
  for (const r of resumes) sel.add(new Option(r.label, r.id, false, r.id === rule.resumeId));
  sel.onchange = () => { rule.resumeId = sel.value; saveResumes(); };
  useWrap.append(sel);

  const del = Object.assign(document.createElement('button'), { textContent: 'Delete', className: 'catdel' });
  del.onclick = () => { resumeState.rules.splice(i, 1); saveResumes(); };

  head.append(name, useWrap, del);

  const titles = Object.assign(document.createElement('textarea'), {
    className: 'cattitles', rows: 2, value: rule.keywords || '',
    placeholder: 'Job titles for this category, comma-separated — e.g. Software Engineer, Backend Developer, QA Engineer',
  });
  titles.onchange = () => { rule.keywords = titles.value; saveResumes(); };

  card.append(head, titles);
  return card;
}

// ---- jobs ------------------------------------------------------------------

async function onJobs(file) {
  showErrors('jobsErrors', []);
  if (!file) return;
  try {
    const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]]; // first sheet only
    const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
    const { headers, rows, skipped, noTitle, headerRow, mode, tables } = rowsFromAoa(aoa, JobFillJobs.hyperlinkMap(XLSX, sheet));
    await send('SET_QUEUE', { headers, rows });
    const done = rows.filter((r) => r.status === 'Applied').length;
    const where = mode === 'scan'
      ? `scanned ${tables} table${tables === 1 ? '' : 's'} by hyperlink — no named link column needed`
      : `header found on row ${headerRow}`;
    const notes = [
      where,
      done && `${done} already Applied (will not be reopened)`,
      skipped && `${skipped} duplicate link${skipped === 1 ? '' : 's'} skipped`,
      noTitle && `${noTitle} link${noTitle === 1 ? '' : 's'} with no job title skipped (e.g. "view all" / "apply to all")`,
    ];
    showErrors('jobsErrors', notes.filter(Boolean));
  } catch (err) {
    setStatus('jobsStatus', 'Not loaded.');
    showErrors('jobsErrors', [err.message]);
  }
}

function renderQueue(queue) {
  const rows = (queue && queue.rows) || [];
  $('empty').hidden = rows.length > 0;
  $('queueTable').hidden = rows.length === 0;
  setStatus('jobsStatus', rows.length ? `${rows.length} jobs loaded` : 'No jobs loaded.', rows.length > 0);
  renderStats(rows);

  const body = $('queueTable').tBodies[0];
  body.replaceChildren(...rows.map((row, i) => buildRow(row, i, queue.currentIndex === i)));
}

// ---- overview: KPI cards, weekly chart, recent applications ---------------------

const el = (tag, text, cls) => {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text; // sheet text is never parsed as HTML
  if (cls) e.className = cls;
  return e;
};
const jobTitle = (r) => String(r.role || r.title || '').trim() || 'Job';
function jobCompany(r) {
  const c = String(r.company || '').trim();
  if (c) return c;
  try { return new URL(/^[a-z]+:/i.test(r.link) ? r.link : 'https://' + r.link).hostname.replace(/^www\./, ''); } catch { return 'Unknown company'; }
}
/** Company initial on a colour picked from the name, like a product thumbnail. */
function thumb(name) {
  const t = el('span', (String(name).match(/[a-z0-9]/i) || ['?'])[0].toUpperCase(), 'thumb');
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) % 360;
  t.style.background = `hsl(${h} 62% 48%)`;
  return t;
}

function renderStats(rows) {
  const st = JobFillStats.compute(rows);
  $('statTotal').textContent = st.total;
  $('statPending').textContent = st.pending;
  $('statApplied').textContent = st.applied;
  $('statSkipped').textContent = st.failed;
  $('kProgress').textContent = st.total ? `${st.progress}% finished` : 'load a sheet to start';
  $('kToday').textContent = `${st.today} applied today`;
  $('kRate').textContent = st.successRate == null ? 'no finished jobs yet' : `${st.successRate}% success rate`;
  const ch = JobFillStats.change(st.week, st.lastWeek);
  $('kTrend').textContent = ch ? ch.text : `${st.week} this week`;
  $('kTrend').className = 'k-sub' + (ch ? (ch.up ? ' up' : ' down') : '');
  $('weekTotal').textContent = `${st.week} applied in 7 days`;

  const max = Math.max(1, ...st.days.map((d) => d.count));
  const barSpace = Math.max(60, ($('weekChart').clientHeight || 200) - 50); // room left for the value and day labels
  $('weekChart').replaceChildren(...st.days.map((d, i) => {
    const w = el('div', null, 'col-wrap' + (d.count ? '' : ' zero') + (i === 6 ? ' today' : ''));
    const col = el('div', null, 'col');
    col.style.height = `${Math.round((d.count / max) * barSpace)}px`;
    w.title = `${d.day}: ${d.count} applied`;
    w.append(el('span', d.count ? String(d.count) : '', 'v'), col, el('span', d.label, 'd'));
    return w;
  }));
  $('weekChart').setAttribute('aria-label', 'Applications per day this week: ' + st.days.map((d) => `${d.label} ${d.count}`).join(', '));

  const recent = rows.map((r, i) => ({ r, i }))
    .filter(({ r }) => r.status && r.status !== 'Pending')
    .sort((a, b) => (a.r.status === 'Opened' ? -1 : 0) - (b.r.status === 'Opened' ? -1 : 0) ||
      String(b.r.applied_on || '').localeCompare(String(a.r.applied_on || '')) || b.i - a.i)
    .slice(0, 6);
  $('recentList').replaceChildren(...recent.map(({ r }) => {
    const li = el('li');
    const info = el('div', null, 'info');
    info.append(el('div', jobTitle(r), 'role'), el('div', jobCompany(r), 'co'));
    const right = el('div', null, 'right');
    right.append(el('span', r.status === 'Opened' ? 'Open now' : r.status, 'pill ' + r.status));
    if (r.applied_on) right.append(el('span', r.applied_on, 'date'));
    li.append(thumb(jobCompany(r)), info, right);
    return li;
  }));
  $('recentEmpty').hidden = recent.length > 0;
}

function buildRow(row, i, isCurrent) {
  const tr = document.createElement('tr');
  tr.dataset.status = row.status || 'Pending';
  if (isCurrent) tr.className = 'cur';
  const cell = (child, cls) => {
    const td = document.createElement('td');
    if (cls) td.className = cls;
    td.append(child);
    tr.append(td);
  };
  cell(String(i + 1));
  const job = el('div', null, 'jobcell');
  const info = el('div');
  info.append(el('div', row.role || '', 'role'), el('div', row.company || '', 'co'));
  job.append(thumb(jobCompany(row)), info);
  cell(job, 'job');
  const a = Object.assign(document.createElement('a'), { textContent: row.link, href: row.link, target: '_blank', rel: 'noopener' });
  cell(a, 'link');
  const { resume, reason } = pickResume(row, { ...resumeState, fuzzy: fuzzyOn });
  cell(resume ? `${resume.label} (${reason})` : reason ? `none (${reason})` : '-');

  const sel = document.createElement('select');
  sel.className = 'status-sel ' + (row.status || 'Pending');
  sel.setAttribute('aria-label', `Status of row ${i + 1}`);
  for (const s of STATUSES) sel.add(new Option(s, s, false, s === (row.status || 'Pending')));
  sel.onchange = () => send('UPDATE_ROW', { index: i, patch: patchForStatus(sel.value) });
  cell(sel);

  cell(row.applied_on || '');
  const notes = Object.assign(document.createElement('input'), { type: 'text', value: row.notes || '' });
  notes.onchange = () => send('UPDATE_ROW', { index: i, patch: { notes: notes.value } });
  cell(notes);
  return tr;
}

function patchForStatus(status) {
  return { status, applied_on: status === 'Applied' ? new Date().toISOString().slice(0, 10) : '' };
}

async function exportAs(ext) {
  const { queue } = await chrome.storage.local.get('queue');
  if (!queue || !queue.rows.length) return;
  const ws = XLSX.utils.aoa_to_sheet(aoaFromQueue(queue.headers, queue.rows));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'jobs');
  XLSX.writeFile(wb, `${exportName()}.${ext}`, { bookType: ext });
}

// ---- saved (learned) answers -------------------------------------------------

let learnedList = [];

function renderLearned(list) {
  learnedList = list || [];
  $('learnedEmpty').hidden = learnedList.length > 0;
  $('learnedTable').hidden = learnedList.length === 0;
  // Edits go through the background (one change at a time, together with answers saved from pages),
  // which writes storage; the onChanged listener below then redraws this table.
  const change = async (type, extra, input) => {
    showErrors('learnedErrors', []);
    const res = await send(type, extra).catch((err) => ({ ok: false, error: err.message }));
    if (res && res.ok === false) {
      if (input) input.title = 'Not saved: ' + res.error;
      showErrors('learnedErrors', ['Could not change the saved answer: ' + res.error]);
    }
  };
  $('learnedTable').tBodies[0].replaceChildren(...learnedList.map((entry) => {
    const q = Object.assign(document.createElement('input'), { type: 'text', value: entry.label });
    q.onchange = () => { if (q.value.trim()) change('LEARN_UPDATE', { key: entry.label, label: q.value.trim() }, q); else q.value = entry.label; };
    const a = Object.assign(document.createElement('input'), { type: 'text', value: entry.answer });
    a.onchange = () => change('LEARN_UPDATE', { key: entry.label, answer: a.value.trim() }, a);
    const del = Object.assign(document.createElement('button'), { textContent: 'Delete' });
    del.onclick = () => change('LEARN_DELETE', { label: entry.label });
    return tableRow(q, a, entry.saved || '', del);
  }));
}

// ---- settings --------------------------------------------------------------

const SETTING_FIELDS = ['autoFillOnOpen', 'overwrite', 'sameTab', 'learnPrompt', 'learnAuto', 'fuzzyResume', 'geminiEnabled', 'geminiResume', 'geminiPlan',
  'aiProvider', 'geminiKey', 'geminiModel', 'kimiKey', 'kimiModel', 'kimiBaseUrl', 'kimiRpm',
  'ollamaModel', 'ollamaBaseUrl', 'customBaseUrl', 'customKey', 'customModel', 'customRpm', 'syncEnabled', 'syncUrl'];
const PROVIDER_NAMES = { gemini: 'Gemini', kimi: 'Kimi', ollama: 'Ollama', custom: 'the custom API' };

/** Show only the selected provider's key/model fields. */
function showProvider() {
  const provider = $('aiProvider').value;
  for (const el of document.querySelectorAll('[data-provider]')) el.hidden = el.dataset.provider !== provider;
}

function renderSettings(settings) {
  const s = { ...SETTING_DEFAULTS, ...(settings || {}) };
  if (String(s.geminiModel).trim() === 'gemini-2.0-flash') s.geminiModel = SETTING_DEFAULTS.geminiModel; // retired by Google
  if (String(s.ollamaModel).trim() === 'gemma3:4b') s.ollamaModel = SETTING_DEFAULTS.ollamaModel; // earlier default
  fuzzyOn = s.fuzzyResume !== false;
  for (const key of SETTING_FIELDS) {
    const el = $(key);
    if (el.type === 'checkbox') el.checked = s[key];
    else el.value = s[key];
  }
  showProvider();
}

async function saveSettings() {
  const settings = {};
  for (const key of SETTING_FIELDS) {
    const el = $(key);
    settings[key] = el.type === 'checkbox' ? el.checked : el.value.trim();
  }
  for (const key of ['geminiModel', 'kimiModel', 'kimiBaseUrl', 'ollamaModel', 'ollamaBaseUrl', 'syncUrl']) settings[key] = settings[key] || SETTING_DEFAULTS[key];
  for (const key of ['kimiRpm', 'customRpm']) settings[key] = Math.max(1, Math.round(Number(settings[key]))) || SETTING_DEFAULTS[key];
  await chrome.storage.local.set({ settings });
  showProvider();
}

// ---- wiring ----------------------------------------------------------------

// show the chosen file name on the styled upload button
function fileLabel(inputId, text) {
  const span = $(inputId).parentElement.querySelector('span');
  if (span) span.textContent = text;
}

$('profileFile').onchange = (e) => { const f = e.target.files[0]; if (f) fileLabel('profileFile', f.name); onProfile(f); };
$('resumeFiles').onchange = (e) => {
  const files = [...e.target.files];
  if (files.length) fileLabel('resumeFiles', files.length === 1 ? files[0].name : `${files.length} resumes`);
  onResumes(files); e.target.value = '';
};
$('loadDefaults').onclick = async () => {
  const added = JobFillStarterCategories.buildStarterCategories(resumeState.resumes, resumeState.rules, resumeState.defaultId);
  resumeState.rules.push(...added);
  await saveResumes();
  setStatus('starterStatus', added.length ? `Added ${added.length} categories. Check the resume on each, and edit the titles to fit you.` : 'Those default categories are already in your list.', true);
};
$('addCategory').onclick = () => {
  resumeState.rules.push({ category: '', keywords: '', resumeId: resumeState.defaultId || resumeState.resumes[0].id });
  saveResumes();
};
$('jobsFile').onchange = (e) => { const f = e.target.files[0]; if (f) fileLabel('jobsFile', f.name); onJobs(f); };
$('testGemini').onclick = async () => {
  const btn = $('testGemini');
  btn.disabled = true;
  const provider = $('aiProvider').value;
  const wait = { kimi: ' (on a low rate limit this can wait up to a minute for a free slot)', ollama: ' (the first answer can take a minute while the model loads)' }[provider] || '';
  setStatus('geminiTestStatus', `Asking ${PROVIDER_NAMES[provider]} a sample question…${wait}`, false);
  // the provider's fields as typed, saved or not: <provider>Key / Model / BaseUrl / Rpm
  const typed = { provider };
  for (const field of ['Key', 'Model', 'BaseUrl', 'Rpm']) {
    const el = document.getElementById(provider + field);
    if (el) typed[field[0].toLowerCase() + field.slice(1)] = field === 'Rpm' ? Number(el.value) : el.value.trim();
  }
  try {
    const res = await send('TEST_AI', typed);
    if (!res || !res.ok) throw new Error((res && res.error) || 'No reply from the extension.');
    const { model, question, answer, ms } = res.result;
    setStatus('geminiTestStatus', `Works with ${model} (${(ms / 1000).toFixed(1)} s). Q: "${question}" A: ${answer}`, true);
  } catch (err) {
    setStatus('geminiTestStatus', `Test failed: ${err.message || err}`, false);
  } finally {
    btn.disabled = false;
  }
};
$('testSync').onclick = async () => {
  const btn = $('testSync');
  btn.disabled = true;
  setStatus('syncStatus', 'Contacting JobAI…', false);
  try {
    const res = await send('TEST_SYNC', { url: $('syncUrl').value.trim() });
    if (!res || !res.ok) throw new Error((res && res.error) || 'No reply from the extension.');
    const { kbDir, sent } = res.result;
    setStatus('syncStatus', `Connected. JobAI keeps your history in ${kbDir}.${sent ? ` Sent ${sent} queued item(s).` : ''}`, true);
  } catch (err) {
    setStatus('syncStatus', `Not connected: ${err.message || err}`, false);
  } finally {
    btn.disabled = false;
  }
};
$('start').onclick = () => send('START');
$('pause').onclick = () => send('PAUSE');
$('exportXlsx').onclick = () => exportAs('xlsx');
$('exportCsv').onclick = () => exportAs('csv');
for (const key of SETTING_FIELDS) $(key).onchange = saveSettings;
$('clearAll').onclick = async () => {
  if (!confirm('Delete your profile, resume, job queue and settings from this browser?')) return;
  await chrome.storage.local.clear();
};

async function init() {
  const data = await chrome.storage.local.get(['profile', 'resume', 'resumes', 'resumeRules', 'defaultResumeId', 'queue', 'settings', 'learned']);
  renderProfile(data.profile);
  renderResumes(data);
  renderQueue(data.queue);
  renderSettings(data.settings);
  renderLearned(data.learned);
}

function renderConflictNote(list) {
  const n = (list || []).length;
  $('navConflicts').hidden = !n;
  $('navConflicts').textContent = n;
  $('conflictNote').textContent = n ? `${n} saved answer${n === 1 ? ' differs' : 's differ'} from what you typed — choose on the Memory page.` : '';
  $('conflictNote').style.color = n ? 'var(--amber)' : '';
}
$('openMemory').onclick = () => send('OPEN_MEMORY');
$('navMemory').onclick = () => send('OPEN_MEMORY');
$('topStart').onclick = () => send('START');
// Side panel: opened from here for this window (needs the click as a user gesture).
$('openPanel').onclick = async () => {
  try {
    const win = await chrome.windows.getCurrent();
    await chrome.sidePanel.open({ windowId: win.id });
  } catch (err) {
    $('openPanel').title = 'Click the JobFill icon in the toolbar instead (' + err.message + ')';
  }
};

// Sidebar: highlight the section in view.
const navLinks = [...document.querySelectorAll('#nav a')];
const sections = navLinks.map((a) => document.getElementById(a.hash.slice(1))).filter(Boolean);
function markNav() {
  let current = sections[0];
  for (const sec of sections) if (sec.getBoundingClientRect().top <= 120) current = sec;
  for (const a of navLinks) a.classList.toggle('on', a.hash === '#' + current.id);
}
addEventListener('scroll', markNav, { passive: true });
addEventListener('hashchange', markNav);
markNav();
chrome.storage.local.get('learnConflicts').then((d) => renderConflictNote(d.learnConflicts));

chrome.storage.onChanged.addListener((changes) => {
  if (changes.learnConflicts) renderConflictNote(changes.learnConflicts.newValue);
  if (changes.queue) renderQueue(changes.queue.newValue);
  if (changes.profile) renderProfile(changes.profile.newValue);
  if (changes.resume || changes.resumes || changes.resumeRules || changes.defaultResumeId) {
    chrome.storage.local.get(['resume', 'resumes', 'resumeRules', 'defaultResumeId', 'queue']).then((d) => {
      renderResumes(d);
      renderQueue(d.queue); // refresh the per-row resume preview
    });
  }
  if (changes.settings) {
    renderSettings(changes.settings.newValue);
    chrome.storage.local.get('queue').then((d) => renderQueue(d.queue)); // fuzzy toggle changes the Resume column
  }
  if (changes.learned) renderLearned(changes.learned.newValue);
});

init();
