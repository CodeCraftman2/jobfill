// Popup: queue controls. All state lives in chrome.storage.local; the background does the work.
const $ = (id) => document.getElementById(id);

async function send(type, extra) {
  const res = await chrome.runtime.sendMessage({ type, ...extra });
  $('msg').textContent = res && !res.ok ? res.error : '';
}

async function render() {
  const { queue } = await chrome.storage.local.get('queue');
  const rows = (queue && queue.rows) || [];
  if (!rows.length) {
    $('where').textContent = 'No queue loaded';
    $('counts').textContent = 'Open the dashboard to upload your profile and job list.';
    return;
  }
  const cur = rows[queue.currentIndex];
  $('where').textContent = cur
    ? `Row ${queue.currentIndex + 1} of ${rows.length} · ${[cur.company, cur.role].filter(Boolean).join(' · ') || cur.link}`
    : `${rows.length} rows · ${queue.running ? 'running' : 'idle'}`;
  const count = (s) => rows.filter((r) => (r.status || 'Pending') === s).length;
  $('counts').textContent =
    `Applied ${count('Applied')} · Pending ${count('Pending')} · Skipped ${count('Skipped')} · Failed ${count('Failed')}` +
    (queue.running ? ' · running' : ' · paused');
}

$('start').onclick = () => send('START');
$('pause').onclick = () => send('PAUSE');
$('next').onclick = () => send('NEXT', { notes: '' });
$('skip').onclick = () => send('SKIP', { reason: 'Skipped by user' });
$('fail').onclick = () => send('FAIL', { reason: $('reason').value.trim() || 'Marked failed by user' });
$('dash').onclick = () => chrome.runtime.openOptionsPage();

chrome.storage.onChanged.addListener((changes) => changes.queue && render());
render();
