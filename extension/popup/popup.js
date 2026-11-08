// Popup: "Scan & fill this page" plus the optional sheet queue. State lives in chrome.storage.local.
const $ = (id) => document.getElementById(id);

async function send(type, extra) {
  const res = await chrome.runtime.sendMessage({ type, ...extra });
  $('msg').textContent = res && !res.ok ? res.error : '';
  return res;
}

// ---- scan & fill the page the user is on -----------------------------------

$('scanfill').onclick = async () => {
  $('scanmsg').style.color = '#6b7280';
  $('scanmsg').textContent = 'Scanning this page…';
  const res = await chrome.runtime.sendMessage({ type: 'SCAN_FILL_ACTIVE' });
  if (res && res.ok) {
    $('scanmsg').textContent = 'Filling — check the page (green = filled, amber = needs a look). You click Submit.';
  } else {
    $('scanmsg').style.color = '#b91c1c';
    $('scanmsg').textContent = (res && res.error) || 'Could not run on this page.';
  }
};

// ---- sheet queue -----------------------------------------------------------

function chip(kind, label, n) {
  const c = document.createElement('span');
  c.className = 'chip';
  const d = document.createElement('span');
  d.className = 'dot ' + kind;
  const b = document.createElement('b');
  b.textContent = n;
  c.append(d, document.createTextNode(label + ' '), b);
  return c;
}

async function render() {
  const { queue } = await chrome.storage.local.get('queue');
  const rows = (queue && queue.rows) || [];
  const running = !!(queue && queue.running);
  $('toggle').textContent = running ? 'Pause' : 'Start';
  $('toggle').classList.toggle('primary', !running);

  const chips = $('chips');
  chips.replaceChildren();
  if (!rows.length) {
    $('where').textContent = 'No job sheet loaded';
    $('progwrap').hidden = true;
    chips.append(Object.assign(document.createElement('span'), { className: 'hint', textContent: 'Optional — load a CSV/Excel of links in the dashboard to apply through a list.' }));
    return;
  }
  const cur = rows[queue.currentIndex];
  $('where').textContent = cur
    ? `Row ${queue.currentIndex + 1} of ${rows.length} · ${[cur.company, cur.role].filter(Boolean).join(' · ') || cur.link}`
    : `${rows.length} rows · ${running ? 'running' : 'idle'}`;

  const count = (s) => rows.filter((r) => (r.status || 'Pending') === s).length;
  const applied = count('Applied'), failed = count('Failed'), pending = count('Pending') + count('Opened');
  $('progwrap').hidden = false;
  $('progApplied').style.width = (100 * applied / rows.length) + '%';
  $('progFailed').style.width = (100 * failed / rows.length) + '%';
  chips.append(
    chip('ok', 'Applied', applied),
    chip('amber', 'Pending', pending),
    chip('bad', 'Failed', failed),
  );
}

$('toggle').onclick = async () => {
  const { queue } = await chrome.storage.local.get('queue');
  await send(queue && queue.running ? 'PAUSE' : 'START');
  render();
};
$('next').onclick = () => send('NEXT', { notes: '' });
$('skip').onclick = () => send('SKIP', { reason: 'Did not apply (skipped)' });
$('fail').onclick = () => send('FAIL', { reason: $('reason').value.trim() || 'Marked failed by user' });
$('dash').onclick = () => chrome.runtime.openOptionsPage();

chrome.storage.onChanged.addListener((changes) => changes.queue && render());
render();
