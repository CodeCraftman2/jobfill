// Side panel (opens when the toolbar icon is clicked): a summary of the dashboard plus the queue
// controls. "View more" opens the full dashboard. State lives in chrome.storage.local.
const $ = (id) => document.getElementById(id);
const S = globalThis.JobFillStats;

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text; // sheet and profile text is never parsed as HTML
  if (cls) e.className = cls;
  return e;
}

async function send(type, extra) {
  let res;
  try { res = await chrome.runtime.sendMessage({ type, ...extra }); } catch (err) { res = { ok: false, error: err.message }; }
  $('msg').textContent = res && res.ok === false ? res.error : '';
  return res;
}

/** Open (or focus) the dashboard tab, optionally at a section. */
async function openDashboard(hash = '') {
  const base = chrome.runtime.getURL('dashboard/dashboard.html');
  const url = base + (hash ? '#' + hash : '');
  const [tab] = await chrome.tabs.query({ url: base + '*' });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true, ...(hash ? { url } : {}) });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

function thumbFor(name) {
  const text = String(name || '?').trim();
  const t = el('span', (text.match(/[a-z0-9]/i) || ['?'])[0].toUpperCase(), 'thumb');
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) % 360;
  t.style.background = `hsl(${h} 62% 48%)`;
  return t;
}

const title = (r) => String(r.role || r.title || '').trim() || 'Job';
const company = (r) => String(r.company || '').trim() || hostOf(r.link) || 'Unknown company';
function hostOf(link) {
  try { return new URL(/^[a-z]+:/i.test(link) ? link : 'https://' + link).hostname.replace(/^www\./, ''); } catch { return ''; }
}
const shortDate = (iso) => {
  if (!iso) return '';
  const d = new Date(iso + 'T00:00:00');
  return isNaN(d) ? iso : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};

// ---- render ----------------------------------------------------------------

function renderProfile(profile) {
  const p = (profile && profile.personal) || {};
  const name = p.fullName || [p.firstName, p.lastName].filter(Boolean).join(' ');
  $('hello').textContent = name ? `Hi, ${p.firstName || name.split(' ')[0]}` : 'Welcome';
  $('avatar').textContent = name ? name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase() : '?';
  $('profileLine').textContent = profile
    ? [p.headline || (profile.job && profile.job.currentTitle), p.email].filter(Boolean).join(' · ') || 'Profile loaded'
    : 'No profile yet — add your details in the dashboard.';
}

function renderKpis(st, learned, conflicts) {
  $('kToday').textContent = st.today;
  $('kWeek').textContent = `${st.week} this week`;
  $('kApplied').textContent = st.applied;
  $('kRate').textContent = st.successRate == null ? 'no finished jobs yet' : `${st.successRate}% success rate`;
  $('kPending').textContent = st.pending;
  $('kTotal').textContent = `of ${st.total} job${st.total === 1 ? '' : 's'}`;
  $('kAnswers').textContent = learned.length;
  $('kConflicts').textContent = conflicts.length ? `${conflicts.length} to decide` : 'no conflicts';
  $('kConflicts').className = 'k-sub' + (conflicts.length ? ' warn' : '');

  const ch = S.change(st.week, st.lastWeek);
  $('trend').textContent = ch ? ch.text : '';
  $('trend').className = 'trend' + (ch ? (ch.up ? ' up' : ' down') : '');

  const max = Math.max(1, ...st.days.map((d) => d.count));
  $('chart').replaceChildren(...st.days.map((d, i) => {
    const b = el('div', null, 'bar' + (d.count ? '' : ' zero') + (i === 6 ? ' today' : ''));
    const col = el('div', null, 'col');
    col.style.height = `${Math.round((d.count / max) * 64)}px`;
    b.title = `${d.day}: ${d.count} applied`;
    b.append(el('span', d.count ? String(d.count) : '', 'v'), col, el('span', d.label, 'd'));
    return b;
  }));
  $('chart').setAttribute('aria-label', 'Applications per day this week: ' + st.days.map((d) => `${d.label} ${d.count}`).join(', '));
}

function renderQueue(queue, st) {
  const rows = (queue && queue.rows) || [];
  const running = !!(queue && queue.running);
  const cur = rows[queue ? queue.currentIndex : -1];

  $('runPill').textContent = running ? 'Running' : rows.length ? 'Paused' : 'Idle';
  $('runPill').className = 'pill ' + (running ? 'Opened' : rows.length ? 'Pending' : '');
  $('toggle').textContent = running ? '❚❚ Pause' : '▶ Start';
  $('toggle').classList.toggle('primary', !running);
  for (const id of ['toggle', 'next', 'skip', 'fail']) $(id).disabled = !rows.length;

  const box = $('current');
  box.replaceChildren();
  if (!rows.length) {
    box.className = 'current empty';
    box.textContent = 'No job sheet loaded. Load one in the dashboard to apply through a list.';
  } else if (cur) {
    box.className = 'current';
    const info = el('div');
    info.append(el('div', title(cur), 'role'), el('div', `${company(cur)} · row ${queue.currentIndex + 1} of ${rows.length}`, 'co'));
    box.append(thumbFor(company(cur)), info);
  } else {
    box.className = 'current empty';
    box.textContent = st.pending ? `${st.pending} job${st.pending === 1 ? '' : 's'} waiting. Press Start to open the next one.` : 'All done — every job in the sheet is finished.';
  }
  $('progOk').style.width = st.total ? `${(100 * st.applied) / st.total}%` : '0';
  $('progBad').style.width = st.total ? `${(100 * st.failed) / st.total}%` : '0';
  $('progText').textContent = st.total ? `${st.progress}% done · ${st.applied} applied · ${st.failed} failed` : '0% done';

  // Recent "orders": the job open now, then finished ones, newest first.
  const recent = rows
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => r.status && r.status !== 'Pending')
    .sort((a, b) => (a.r.status === 'Opened' ? -1 : 0) - (b.r.status === 'Opened' ? -1 : 0) ||
      String(b.r.applied_on || '').localeCompare(String(a.r.applied_on || '')) || b.i - a.i)
    .slice(0, 5);
  $('recent').replaceChildren(...recent.map(({ r }) => {
    const li = el('li');
    const info = el('div', null, 'info');
    info.append(el('div', title(r), 'role'), el('div', company(r), 'co'));
    const right = el('div', null, 'right');
    right.append(el('span', r.status === 'Opened' ? 'Open now' : r.status, 'pill ' + r.status));
    if (r.applied_on) right.append(el('span', shortDate(r.applied_on), 'date'));
    li.append(thumbFor(company(r)), info, right);
    if (r.link) { li.title = r.link; }
    return li;
  }));
  $('recentEmpty').hidden = recent.length > 0;
}

function renderMemory(sessions, conflicts) {
  const card = $('memoryCard');
  card.classList.toggle('warn', conflicts.length > 0);
  const last = sessions[sessions.length - 1];
  $('memoryLine').textContent = conflicts.length
    ? `${conflicts.length} saved answer${conflicts.length === 1 ? ' differs' : 's differ'} from what you typed — choose which to keep.`
    : last ? `${sessions.length} session${sessions.length === 1 ? '' : 's'} · ${last.entries.length} saved in the latest.` : 'Answers you save are listed per session.';
}

async function render() {
  const d = await chrome.storage.local.get(['queue', 'profile', 'learned', 'learnConflicts', 'memorySessions']);
  const rows = (d.queue && d.queue.rows) || [];
  const st = S.compute(rows);
  renderProfile(d.profile);
  renderKpis(st, d.learned || [], d.learnConflicts || []);
  renderQueue(d.queue, st);
  renderMemory(d.memorySessions || [], d.learnConflicts || []);
}

// ---- actions ---------------------------------------------------------------

$('scanfill').onclick = async () => {
  $('scanmsg').className = 'note';
  $('scanmsg').textContent = 'Scanning this page…';
  const res = await chrome.runtime.sendMessage({ type: 'SCAN_FILL_ACTIVE' }).catch((err) => ({ ok: false, error: err.message }));
  if (res && res.ok) {
    $('scanmsg').textContent = 'Filling — green = filled, amber = needs a look. You click Submit.';
  } else {
    $('scanmsg').className = 'note err';
    $('scanmsg').textContent = (res && res.error) || 'Could not run on this page.';
  }
};
$('toggle').onclick = async () => {
  const { queue } = await chrome.storage.local.get('queue');
  await send(queue && queue.running ? 'PAUSE' : 'START');
};
$('next').onclick = () => send('NEXT', { notes: '' });
$('skip').onclick = () => send('SKIP', { reason: 'Did not apply (skipped)' });
$('fail').onclick = () => { send('FAIL', { reason: $('reason').value.trim() || 'Marked failed by user' }); $('reason').value = ''; };
$('viewMore').onclick = () => openDashboard();
$('viewMore2').onclick = () => openDashboard();
$('allJobs').onclick = () => openDashboard('queue');
$('openMemory').onclick = () => chrome.runtime.sendMessage({ type: 'OPEN_MEMORY' });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.queue || changes.profile || changes.learned || changes.learnConflicts || changes.memorySessions) render();
});
render();
