/* Jobs sheet helpers: spreadsheet rows <-> queue rows. Pure functions, no SheetJS dependency
 * (hyperlinkMap takes the XLSX object as an argument).
 * Plain script; exposes globalThis.JobFillJobs and module.exports for node tests. */
(function (root) {
  'use strict';

  const STATUSES = ['Pending', 'Opened', 'Applied', 'Skipped', 'Failed'];
  const OWNED_COLUMNS = ['status', 'applied_on', 'notes'];
  const HEADER_SEARCH_ROWS = 50;

  // Header spellings (lowercase, spaces for underscores) -> the canonical column name the extension uses.
  const ALIASES = {
    link: ['link', 'job link', 'apply link', 'application link', 'job url', 'apply url', 'application url', 'url'],
    company: ['company', 'company name'],
    role: ['role'],
    status: ['status'],
    applied_on: ['applied on', 'date applied'],
    notes: ['notes', 'note'],
    resume: ['resume'],
  };
  const CANON = {};
  for (const [name, list] of Object.entries(ALIASES)) for (const a of list) CANON[a] = name;

  // Sheet statuses that mean "already dealt with": never reopen these.
  const DONE_STATUSES = ['applied', 'task submitted', 'interview', 'interview phase', 'offer'];
  // Sheet statuses meaning "not going to apply": imported as Skipped so they are never opened.
  const SKIP_STATUSES = ['not a fit', 'closed', 'rejected', 'withdrawn', 'on hold', 'not interested', 'expired'];

  const stripQuotes = (s) => String(s == null ? '' : s).trim().replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, '');
  const keyOf = (s) => stripQuotes(s).toLowerCase().replace(/[\s_]+/g, ' ').trim();

  const URL_LIKE = /^(https?:\/\/\S+|www\.\S+|[\w-]+(\.[\w-]+)+(\/\S*)?)$/i;
  const asUrl = (s) => {
    const v = String(s || '').trim();
    return URL_LIKE.test(v) ? v : '';
  };

  /** Map "row,col" (indices into the aoa) -> hyperlink target, for cells whose text is not the URL itself. */
  function hyperlinkMap(XLSX, sheet) {
    const range = XLSX.utils.decode_range(sheet['!ref'] || 'A1');
    const map = {};
    for (const addr of Object.keys(sheet)) {
      if (addr[0] === '!') continue;
      const target = sheet[addr] && sheet[addr].l && sheet[addr].l.Target;
      if (!target || !/^https?:\/\//i.test(target)) continue;
      const { r, c } = XLSX.utils.decode_cell(addr);
      map[`${r - range.s.r},${c - range.s.c}`] = target;
    }
    return map;
  }

  function statusFrom(value) {
    const key = keyOf(value);
    if (!key) return { status: 'Pending', original: '' };
    const ours = STATUSES.find((s) => s.toLowerCase() === key);
    if (ours) return { status: ours, original: '' };
    if (DONE_STATUSES.includes(key)) return { status: 'Applied', original: String(value).trim() };
    if (SKIP_STATUSES.includes(key)) return { status: 'Skipped', original: String(value).trim() };
    return { status: 'Pending', original: String(value).trim() }; // e.g. "To apply", "Stretch"
  }

  /**
   * Turn spreadsheet rows into queue rows. The header row is found automatically (the first row in
   * the top 50 with a link-like column), so title/summary blocks above the table are fine. The link is
   * taken from the cell's hyperlink when there is one (`hyperlinks`, see hyperlinkMap), else its text.
   * Throws a user-readable Error when nothing usable is found.
   * Returns { headers, rows, skipped, headerRow } (headerRow is 1-based).
   */
  function rowsFromAoa(aoa, hyperlinks = {}) {
    if (!aoa || !aoa.length) throw new Error('The sheet is empty.');
    const hdr = aoa.slice(0, HEADER_SEARCH_ROWS).findIndex((r) => r.some((c) => CANON[keyOf(c)] === 'link'));
    if (hdr === -1) {
      throw new Error('No link column found in the first 50 rows. Name it "link", "job link", "apply link" or "url" (any case).');
    }

    const used = new Set();
    const cols = [];
    aoa[hdr].forEach((h, i) => {
      const clean = stripQuotes(h);
      if (!clean) return;
      let name = CANON[keyOf(h)] || clean;
      if (used.has(name)) name = clean; // a second link-like column keeps its own name
      if (used.has(name)) return;
      used.add(name);
      cols.push({ i, name });
    });

    const rows = [];
    let skipped = 0;
    let sawOriginalStatus = false;
    aoa.slice(hdr + 1).forEach((line, offset) => {
      if (!line.some((c) => String(c == null ? '' : c).trim() !== '')) return; // blank row
      const row = {};
      for (const { i, name } of cols) row[name] = line[i] == null ? '' : String(line[i]).trim();
      const linkCol = cols.find((c) => c.name === 'link');
      const url = asUrl(hyperlinks[`${hdr + 1 + offset},${linkCol.i}`]) || asUrl(row.link);
      if (!url) { skipped++; return; }
      row.link = url;
      const { status, original } = statusFrom(row.status);
      row.status = status;
      if (original) { row.orig_status = original; sawOriginalStatus = true; }
      rows.push(row);
    });
    if (!rows.length) throw new Error('No rows with a usable job link were found.');

    const headers = cols.map((c) => c.name);
    for (const col of OWNED_COLUMNS) if (!headers.includes(col)) headers.push(col);
    if (sawOriginalStatus && !headers.includes('orig_status')) headers.push('orig_status');
    for (const row of rows) for (const h of headers) if (row[h] === undefined) row[h] = '';
    return { headers, rows, skipped, headerRow: hdr + 1 };
  }

  function aoaFromQueue(headers, rows) {
    return [headers, ...rows.map((r) => headers.map((h) => (r[h] == null ? '' : r[h])))];
  }

  function exportName(date = new Date()) {
    return 'jobs-updated-' + date.toISOString().slice(0, 10);
  }

  const api = { STATUSES, rowsFromAoa, hyperlinkMap, statusFrom, aoaFromQueue, exportName };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.JobFillJobs = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
