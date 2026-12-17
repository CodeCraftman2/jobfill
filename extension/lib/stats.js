// Shared numbers for the side panel and dashboard overview: counts by status, today's and this
// week's applications, and a 7-day series. Plain script: attaches to globalThis, and exports for Node tests.
(function (root) {
  // Days are UTC dates, the same way the extension stores applied_on (toISOString().slice(0, 10)).
  const DAY = 86400000;
  const isoDay = (d) => d.toISOString().slice(0, 10);
  const daysAgo = (now, n) => new Date(Date.parse(isoDay(now)) - n * DAY);

  /** rows: queue rows; now: Date (for tests). */
  function compute(rows, now = new Date()) {
    const list = Array.isArray(rows) ? rows : [];
    const by = (s) => list.filter((r) => (r.status || 'Pending') === s).length;
    const applied = by('Applied');
    const failed = by('Failed') + by('Skipped');
    const pending = by('Pending') + by('Opened');
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = daysAgo(now, i);
      days.push({ day: isoDay(d), label: d.toLocaleDateString(undefined, { weekday: 'short', timeZone: 'UTC' }), count: 0 });
    }
    const index = new Map(days.map((d, i) => [d.day, i]));
    for (const r of list) {
      if (r.status !== 'Applied' || !r.applied_on) continue;
      const i = index.get(String(r.applied_on).slice(0, 10));
      if (i != null) days[i].count++;
    }
    const week = days.reduce((n, d) => n + d.count, 0);
    // Previous 7 days, for the "vs last week" change on the KPI card.
    const startPrev = isoDay(daysAgo(now, 13));
    const endPrev = days[0].day;
    const lastWeek = list.filter((r) => r.status === 'Applied' && r.applied_on && r.applied_on >= startPrev && r.applied_on < endPrev).length;
    const finished = applied + failed;
    return {
      total: list.length, applied, failed, pending,
      today: days[6].count, week, lastWeek, days,
      successRate: finished ? Math.round((100 * applied) / finished) : null,
      progress: list.length ? Math.round((100 * finished) / list.length) : 0,
    };
  }

  /** A short "+3 vs last week" style change; null when there is nothing to compare. */
  function change(now, before) {
    if (!before && !now) return null;
    if (!before) return { text: `+${now} new`, up: true };
    const pct = Math.round(((now - before) / before) * 100);
    return { text: `${pct >= 0 ? '+' : ''}${pct}% vs last week`, up: pct >= 0 };
  }

  const api = { compute, change, isoDay };
  root.JobFillStats = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
