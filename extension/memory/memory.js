// Memory page: answers saved in each browser session (one line per question) and conflicts
// waiting for the user's choice. All changes go through the background, which writes storage.
const $ = (id) => document.getElementById(id);

const STATUS = {
  new: ['New', 'new'],
  same: ['Already saved', 'same'],
  updated: ['Updated', 'updated'],
  kept: ['Kept saved', 'kept'],
  edited: ['Edited', 'edited'],
};

let state = { sessions: [], conflicts: [], current: null };

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text; // saved text is never parsed as HTML
  if (cls) e.className = cls;
  return e;
}

const when = (iso) => {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};
const host = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

async function send(type, extra) {
  try {
    return await chrome.runtime.sendMessage({ type, ...extra });
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

// ---- conflicts ---------------------------------------------------------------

async function resolve(c, choice, answer, card) {
  for (const b of card.querySelectorAll('button')) b.disabled = true;
  const res = await send('LEARN_RESOLVE', { id: c.id, label: c.label, choice, answer });
  $('conflictErrors').replaceChildren();
  if (!res || res.ok === false) {
    for (const b of card.querySelectorAll('button')) b.disabled = false;
    $('conflictErrors').append(el('li', 'Could not save your choice: ' + ((res && res.error) || 'unknown error')));
  }
  // On success the storage change redraws the page.
}

function conflictCard(c) {
  const card = el('div', null, 'conflict');
  card.append(el('div', c.label, 'q'));
  const site = host(c.url);
  card.append(el('div', [when(c.at), site && `on ${site}`, c.source === 'ai' && 'new answer written by the AI'].filter(Boolean).join(' · '), 'meta'));

  const choices = el('div', null, 'choices');
  const option = (label, answer, btnText, choice, primary) => {
    const box = el('div', null, 'choice');
    const b = el('button', btnText, primary ? 'primary' : '');
    b.type = 'button';
    b.onclick = () => resolve(c, choice, undefined, card);
    box.append(el('span', label, 'lbl'), el('div', answer, 'ans'), b);
    return box;
  };
  choices.append(
    option('Saved answer', c.oldAnswer, 'Keep saved', 'old', false),
    option('New answer', c.newAnswer, 'Use new', 'new', true),
  );
  card.append(choices);

  const custom = el('div', null, 'custom');
  const input = Object.assign(el('input'), { type: 'text', placeholder: 'Or type the answer to use…' });
  input.setAttribute('aria-label', 'Custom answer for: ' + c.label);
  const use = el('button', 'Use this');
  use.type = 'button';
  use.onclick = () => { if (input.value.trim()) resolve(c, 'custom', input.value.trim(), card); else input.focus(); };
  input.onkeydown = (e) => { if (e.key === 'Enter') use.click(); };
  custom.append(input, use);
  card.append(custom);
  return card;
}

function renderConflicts() {
  const list = [...state.conflicts].reverse(); // newest first
  $('conflictList').replaceChildren(...list.map(conflictCard));
  $('conflictEmpty').hidden = list.length > 0;
  $('conflictCard').classList.toggle('has', list.length > 0);
}

// ---- sessions -----------------------------------------------------------------

function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function downloadSession(s) {
  const rows = [['Question', 'Answer', 'Status', 'Previous', 'Site', 'Saved at']]
    .concat(s.entries.map((e) => [e.label, e.answer, (STATUS[e.status] || [e.status])[0], e.previous || '', e.url || '', e.at || '']));
  const blob = new Blob(['﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv' });
  const a = Object.assign(document.createElement('a'), {
    href: URL.createObjectURL(blob),
    download: `jobfill-memory-${(s.started || '').slice(0, 10) || s.id}.csv`,
  });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function sessionBlock(s, filter, open) {
  const entries = s.entries.filter((e) => !filter || (e.label + ' ' + e.answer).toLowerCase().includes(filter));
  if (filter && !entries.length) return null;

  const d = el('details', null, 'session');
  d.open = open || !!filter;
  const sum = el('summary');
  const started = when(s.started);
  const ended = s.updated && s.updated !== s.started ? new Date(s.updated).toLocaleTimeString(undefined, { timeStyle: 'short' }) : '';
  sum.append(el('span', ended ? `${started} – ${ended}` : started, 'when'));
  sum.append(el('span', `${s.entries.length} answer${s.entries.length === 1 ? '' : 's'}` + (filter ? ` · ${entries.length} match` : ''), 'count'));
  if (s.id === state.current) sum.append(el('span', 'this session', 'now'));
  const tools = el('span', null, 'tools');
  const dl = el('button', 'Download .csv');
  dl.type = 'button';
  dl.onclick = (e) => { e.preventDefault(); downloadSession(s); };
  const del = el('button', 'Delete log');
  del.type = 'button';
  del.title = 'Removes this session from the Memory page. Your saved answers stay.';
  del.onclick = async (e) => {
    e.preventDefault();
    if (confirm('Remove this session from the Memory page? Your saved answers are not deleted.')) await send('MEMORY_DELETE_SESSION', { id: s.id });
  };
  tools.append(dl, del);
  sum.append(tools);
  d.append(sum);

  const wrap = el('div', null, 'tablewrap');
  const table = el('table');
  const head = el('thead');
  const hr = el('tr');
  for (const h of ['Question', 'Answer', 'What happened', 'Site']) hr.append(el('th', h));
  head.append(hr);
  const body = el('tbody');
  for (const e of [...entries].reverse()) {
    const tr = el('tr');
    tr.append(el('td', e.label));
    const ans = el('td', e.answer, 'ans');
    if (e.previous) ans.append(el('div', (e.status === 'kept' ? 'rejected: ' : 'was: ') + e.previous, 'was'));
    tr.append(ans);
    const [label, cls] = STATUS[e.status] || [e.status || '', ''];
    const st = el('td');
    st.append(el('span', label + (e.source === 'ai' ? ' · AI' : ''), 'badge ' + cls));
    tr.append(st);
    const site = el('td', host(e.url), 'site');
    if (e.url) site.title = e.url;
    tr.append(site);
    body.append(tr);
  }
  table.append(head, body);
  wrap.append(table);
  d.append(wrap);
  return d;
}

function renderSessions() {
  const filter = $('search').value.trim().toLowerCase();
  const list = [...state.sessions].reverse(); // newest first
  const blocks = list.map((s, i) => sessionBlock(s, filter, i === 0)).filter(Boolean);
  $('sessionList').replaceChildren(...blocks);
  $('sessionEmpty').hidden = blocks.length > 0;
  $('sessionEmpty').textContent = filter && list.length
    ? 'No saved answer matches that search.'
    : 'Nothing saved yet. Save an answer from the JobFill panel on any job form and it shows up here.';
}

function renderStats() {
  const unique = new Set();
  for (const s of state.sessions) for (const e of s.entries) unique.add(e.label.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim());
  $('statSessions').textContent = state.sessions.length;
  $('statAnswers').textContent = unique.size;
  $('statConflicts').textContent = state.conflicts.length;
}

function render() {
  renderStats();
  renderConflicts();
  renderSessions();
}

async function load() {
  const data = await chrome.storage.local.get(['memorySessions', 'learnConflicts']);
  let current = null;
  try { current = (await chrome.storage.session.get('memorySessionId')).memorySessionId || null; } catch { /* not available */ }
  state = { sessions: data.memorySessions || [], conflicts: data.learnConflicts || [], current };
  render();
}

$('search').oninput = renderSessions;
$('openDash').onclick = () => chrome.runtime.openOptionsPage();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.memorySessions || changes.learnConflicts)) load();
});
load();
