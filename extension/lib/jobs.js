/* Jobs sheet helpers: spreadsheet rows <-> queue rows. Pure functions, no SheetJS dependency
 * (hyperlinkMap takes the XLSX object as an argument).
 *
 * Two ways a sheet is read:
 *   1. "columns" mode  - a clean table with a named link column (link / url / apply link ...).
 *      The header row is found automatically, title/summary blocks above it are fine.
 *   2. "scan" mode     - a messy sheet with NO named link column: several tables side by side,
 *      links hidden under "Apply Here" / "Apply Now" text, extra "View JD" columns, etc.
 *      Every cell that carries a job hyperlink becomes a row; its job title is read from the
 *      best text column to its left; duplicate links are dropped. This is what makes
 *      aggregator sheets (e.g. "Fast Moving Roles") usable.
 *
 * Plain script; exposes globalThis.JobFillJobs and module.exports for node tests. */
(function (root) {
  'use strict';

  const STATUSES = ['Pending', 'Opened', 'Applied', 'Skipped', 'Failed'];
  const OWNED_COLUMNS = ['status', 'applied_on', 'notes'];
  const HEADER_SEARCH_ROWS = 50;

  // Header spellings (lowercase, spaces for underscores) -> the canonical column name the extension uses.
  const ALIASES = {
    link: ['link', 'job link', 'apply link', 'application link', 'job url', 'apply url', 'application url', 'url'],
    company: ['company', 'company name', 'employer', 'client'],
    role: ['role', 'job title', 'title', 'position'],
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

  const cellText = (v) => String(v == null ? '' : v).trim();
  const isNumberCell = (v) => /^-?\d+(\.\d+)?$/.test(cellText(v));
  // Pay / salary looking cells: $20-$70/hour, Up to $65, ₹28k, 3-5 LPA, per hour ...
  const isPayCell = (v) => /[$₹€£]|\bupto\b|\bup to\b|\blpa\b|\bctc\b|\/\s*(hour|hr|month|mo|year|yr|annum)|per\s+(hour|month|year)/i.test(cellText(v));

  /** A short, human company label from a link host, e.g. jobs.micro1.ai -> "Micro1", sme.careers -> "Sme". */
  function hostLabel(url) {
    const m = String(url).match(/^https?:\/\/([^/]+)/i);
    if (!m) return '';
    let parts = m[1].toLowerCase().replace(/:\d+$/, '').split('.');
    // drop common leading sub-domains and the trailing TLD(s)
    while (parts.length > 2 && ['www', 'jobs', 'job', 'apply', 'refer', 'referral', 'experts', 'expert', 'agent', 'careers', 'career', 'app', 'stage', 'join'].includes(parts[0])) parts.shift();
    const core = parts.length > 1 ? parts[parts.length - 2] : parts[0];
    const name = core.replace(/^join/, '');
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : '';
  }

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

  // --- Mode 1: a clean table with a named link column -------------------------

  function rowsFromColumns(aoa, hyperlinks) {
    const hdr = aoa.slice(0, HEADER_SEARCH_ROWS).findIndex((r) => r.some((c) => CANON[keyOf(c)] === 'link'));
    if (hdr === -1) return null;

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
      if (!line.some((c) => cellText(c) !== '')) return; // blank row
      const row = {};
      for (const { i, name } of cols) row[name] = cellText(line[i]);
      const linkCol = cols.find((c) => c.name === 'link');
      const url = asUrl(hyperlinks[`${hdr + 1 + offset},${linkCol.i}`]) || asUrl(row.link);
      if (!url) { skipped++; return; }
      row.link = url;
      const { status, original } = statusFrom(row.status);
      row.status = status;
      if (original) { row.orig_status = original; sawOriginalStatus = true; }
      rows.push(row);
    });
    if (!rows.length) return null;

    const headers = cols.map((c) => c.name);
    for (const col of OWNED_COLUMNS) if (!headers.includes(col)) headers.push(col);
    if (sawOriginalStatus && !headers.includes('orig_status')) headers.push('orig_status');
    for (const row of rows) for (const h of headers) if (row[h] === undefined) row[h] = '';
    return { headers, rows, skipped, headerRow: hdr + 1, mode: 'columns' };
  }

  // --- Mode 2: scan every hyperlink in a messy, multi-table sheet --------------

  /** Per-column stats over the whole sheet, used to guess which column is a job title. */
  function columnStats(aoa, maxCol) {
    const stats = [];
    for (let c = 0; c < maxCol; c++) {
      let text = 0, textLen = 0, numeric = 0, pay = 0;
      for (let r = 0; r < aoa.length; r++) {
        const v = cellText(aoa[r] && aoa[r][c]);
        if (!v) continue;
        if (isNumberCell(v)) numeric++;
        else if (isPayCell(v)) pay++;
        else { text++; textLen += v.length; }
      }
      stats[c] = { text, avgLen: text ? textLen / text : 0, numeric, pay };
    }
    return stats;
  }

  /** The header word sitting just above the first link in a column, if any. */
  function columnHeader(aoa, col, firstLinkRow) {
    for (let r = firstLinkRow - 1; r >= 0 && r >= firstLinkRow - 8; r--) {
      const t = keyOf(aoa[r] && aoa[r][col]);
      if (t) return t;
    }
    return '';
  }

  function extractByHyperlinks(aoa, hyperlinks) {
    // group link cells by column
    const perCol = {};
    for (const k of Object.keys(hyperlinks)) {
      const url = asUrl(hyperlinks[k]);
      if (!url) continue;
      const [r, c] = k.split(',').map(Number);
      (perCol[c] || (perCol[c] = [])).push({ r, url });
    }
    const linkCols = Object.keys(perCol).map(Number).sort((a, b) => a - b);
    if (!linkCols.length) return null;

    const maxCol = aoa.reduce((m, r) => Math.max(m, r.length), 0);
    const stats = columnStats(aoa, maxCol);

    // classify each link column as an apply column or a secondary "view JD" column
    const linkInfo = {};
    for (const c of linkCols) {
      const firstRow = Math.min(...perCol[c].map((x) => x.r));
      const hdr = columnHeader(aoa, c, firstRow);
      const isJd = /\b(view|jd|description|details|posting|more info)\b/.test(hdr) && !/\bapply\b/.test(hdr);
      linkInfo[c] = { isJd, count: perCol[c].length };
    }
    let applyCols = linkCols.filter((c) => !linkInfo[c].isJd);
    if (!applyCols.length) { applyCols = linkCols.slice(); for (const c of linkCols) linkInfo[c].isJd = false; }
    const jdCols = linkCols.filter((c) => linkInfo[c].isJd);

    // for each apply column, work out its table block: a title column and an optional pay / JD column
    const blocks = applyCols.map((c, idx) => {
      const prevLink = [...linkCols].reverse().find((x) => x < c);
      const left = prevLink === undefined ? 0 : prevLink + 1;
      // the title column is the text column in the block with the most text cells
      // (longer average text breaks ties); number and pay columns are skipped
      let titleCol = -1, bestCount = 0, bestLen = 0;
      for (let col = c - 1; col >= left; col--) {
        if (perCol[col]) continue; // never use a link column as the title
        const s = stats[col];
        if (!s || s.text < 2) continue;
        if (s.numeric > s.text || s.pay > s.text) continue; // S.No or pay column
        if (s.text > bestCount || (s.text === bestCount && s.avgLen > bestLen)) {
          bestCount = s.text; bestLen = s.avgLen; titleCol = col;
        }
      }
      let payCol = -1;
      for (let col = c - 1; col >= left; col--) {
        const s = stats[col];
        if (s && s.pay >= 2 && s.pay >= s.text) { payCol = col; break; }
      }
      const nextApply = applyCols[idx + 1];
      const jdCol = jdCols.find((j) => j > c && (nextApply === undefined || j < nextApply));
      return { applyCol: c, titleCol, payCol, jdCol, count: linkInfo[c].count };
    });

    // emit one row per unique link, reading the title from the block to its left
    const seen = new Set();
    const rows = [];
    let skipped = 0, noTitle = 0, hasPay = false, hasJd = false;
    for (let r = 0; r < aoa.length; r++) {
      for (const b of blocks) {
        const url = asUrl(hyperlinks[`${r},${b.applyCol}`]);
        if (!url) continue;
        const dedup = url.replace(/\/+$/, '');
        if (seen.has(dedup)) { skipped++; continue; }
        seen.add(dedup);
        // title: the block's title column, else the nearest text cell to the left
        let role = b.titleCol >= 0 ? cellText(aoa[r][b.titleCol]) : '';
        if (!role) {
          for (let col = b.applyCol - 1; col >= 0; col--) {
            if (perCol[col]) break;
            const v = cellText(aoa[r] && aoa[r][col]);
            if (v && !isNumberCell(v) && !isPayCell(v)) { role = v; break; }
          }
        }
        // a link with no job title beside it is a header / "view all" / "apply to all" link, not a job
        if (!role) { noTitle++; continue; }
        const pay = b.payCol >= 0 ? cellText(aoa[r][b.payCol]) : '';
        const jd = b.jdCol >= 0 ? asUrl(hyperlinks[`${r},${b.jdCol}`]) : '';
        if (pay) hasPay = true;
        if (jd) hasJd = true;
        rows.push({ company: hostLabel(url), role, pay, link: url, jd_link: jd, status: 'Pending', applied_on: '', notes: '' });
      }
    }
    if (!rows.length) return null;

    const headers = ['company', 'role'];
    if (hasPay) headers.push('pay');
    headers.push('link');
    if (hasJd) headers.push('jd_link');
    headers.push('status', 'applied_on', 'notes');
    for (const row of rows) for (const h of headers) if (row[h] === undefined) row[h] = '';

    return { headers, rows, skipped, noTitle, headerRow: null, mode: 'scan', tables: blocks.length };
  }

  /**
   * Turn spreadsheet rows into queue rows. A clean table with a named link column is read directly
   * (title/summary blocks above it are fine); otherwise every job hyperlink in the sheet is scanned
   * out, even across several side-by-side tables. The link comes from a cell's hyperlink when there
   * is one, else its text. Throws a user-readable Error when nothing usable is found.
   * Returns { headers, rows, skipped, headerRow, mode }.
   */
  function rowsFromAoa(aoa, hyperlinks = {}) {
    if (!aoa || !aoa.length) throw new Error('The sheet is empty.');
    const byColumn = rowsFromColumns(aoa, hyperlinks);
    if (byColumn) return byColumn;
    const byScan = extractByHyperlinks(aoa, hyperlinks);
    if (byScan) return byScan;
    throw new Error('No job links found. Add a column named "link", "job link", "apply link" or "url" (any case), or make the apply cells real hyperlinks.');
  }

  function aoaFromQueue(headers, rows) {
    return [headers, ...rows.map((r) => headers.map((h) => (r[h] == null ? '' : r[h])))];
  }

  function exportName(date = new Date()) {
    return 'jobs-updated-' + date.toISOString().slice(0, 10);
  }

  const api = { STATUSES, rowsFromAoa, hyperlinkMap, statusFrom, aoaFromQueue, exportName, hostLabel };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.JobFillJobs = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
