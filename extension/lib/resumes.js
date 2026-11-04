/* Resume selection: map a job row to one of the user's stored resumes.
 * Plain script (also imported as a side-effect module by background.js and required by node tests).
 * Exposes globalThis.JobFillResumes. Needs lib/matcher.js loaded first. */
(function (root) {
  'use strict';
  const M = root.JobFillMatcher || (typeof require !== 'undefined' ? require('./matcher.js') : null);

  // Sheet columns whose text says what kind of job this is.
  const HINT_COLUMNS = ['role', 'title', 'job title', 'position', 'category', 'designation'];

  /** Stored resumes, folding in the legacy single `resume` key from version 0.1. */
  function withLegacy(data) {
    if (data.resumes && data.resumes.length) return data.resumes;
    if (data.resume) return [{ ...data.resume, id: 'legacy', label: data.resume.name }];
    return [];
  }

  function splitKeywords(text) {
    return String(text || '').split(/[,;\n]/).map((k) => M.normalise(k)).filter(Boolean);
  }

  /** Text describing the job: hint columns, else the words in the link's path. */
  function hintText(row) {
    const parts = Object.keys(row || {})
      .filter((k) => HINT_COLUMNS.includes(M.normalise(k)))
      .map((k) => row[k]);
    let text = M.normalise(parts.join(' '));
    if (!text && row && row.link) {
      try { text = M.normalise(decodeURIComponent(new URL(row.link).pathname)); } catch { /* not a URL */ }
    }
    return text;
  }

  // Groups of job words that mean roughly the same kind of work.
  const CONCEPTS = {
    sales: ['sales', 'selling', 'revenue', 'account executive', 'account manager', 'business development', 'bd', 'bdr', 'bde',
      'sdr', 'growth', 'partnerships', 'outreach', 'prospecting', 'lead generation', 'lead gen', 'leads', 'closing',
      'commercial', 'inside sales', 'telesales', 'tele sales', 'pre sales', 'presales', 'quota', 'pipeline'],
    support: ['support', 'service', 'helpdesk', 'help desk', 'customer', 'client', 'care', 'success', 'onboarding', 'chat',
      'ticket', 'ticketing', 'csr', 'cst', 'concierge', 'guest'],
    recruiting: ['recruiter', 'recruiting', 'recruitment', 'talent', 'hr', 'human resources', 'hiring', 'sourcing',
      'people ops', 'staffing'],
    operations: ['operations', 'ops', 'coordinator', 'administrator', 'administration', 'admin', 'assistant',
      'executive assistant', 'back office', 'fulfilment', 'fulfillment', 'logistics', 'order management',
      'project support', 'project coordinator', 'virtual assistant'],
    marketing: ['marketing', 'seo', 'social media', 'content', 'brand', 'digital', 'campaign', 'performance marketing',
      'community', 'copywriter'],
    research: ['research', 'data mining', 'enrichment', 'market intelligence', 'prospect research'],
    tech: ['developer', 'engineer', 'engineering', 'software', 'programmer', 'devops', 'sdet', 'qa', 'tester', 'testing',
      'backend', 'frontend', 'full stack', 'fullstack', 'java', 'python', 'react', 'node', 'android', 'ios', 'web', 'sql',
      'database', 'cloud', 'aws', 'linux', 'network', 'sysadmin', 'system administrator', 'it', 'technical', 'technology',
      'tech', 'data analyst', 'data engineer', 'machine learning'],
  };

  function conceptsOf(text) {
    const t = M.normalise(text);
    const out = new Set();
    for (const [concept, terms] of Object.entries(CONCEPTS)) {
      if (terms.some((term) => M.containsKeyword(t, M.normalise(term)))) out.add(concept);
    }
    return out;
  }

  /** How many of a resume's rule keywords (and its name) touch each kind of work. */
  function coverage(resume, rules) {
    const count = {};
    const bump = (text) => conceptsOf(text).forEach((c) => { count[c] = (count[c] || 0) + 1; });
    bump(resume.label);
    for (const rule of rules.filter((r) => r.resumeId === resume.id)) splitKeywords(rule.keywords).forEach(bump);
    return count;
  }

  /**
   * Offline "similar meaning" match: the resume whose name and rules cover the job's kind of work
   * most. A stray keyword does not count for much; returns { resume, concept } only when exactly
   * one resume is the clear best fit.
   */
  function fuzzyPick(hint, resumes, rules) {
    const wanted = conceptsOf(hint);
    if (!wanted.size) return null;
    let best = null;
    let bestScore = 0;
    let tie = false;
    for (const resume of resumes) {
      const cover = coverage(resume, rules);
      const score = [...wanted].reduce((n, c) => n + (cover[c] || 0), 0);
      if (score > bestScore) {
        best = { resume, concept: [...wanted].sort((x, y) => (cover[y] || 0) - (cover[x] || 0))[0] };
        bestScore = score;
        tie = false;
      } else if (score === bestScore && score > 0) tie = true;
    }
    return best && !tie ? best : null;
  }

  function findByName(resumes, name) {
    const n = M.normalise(name);
    return (
      resumes.find((r) => M.normalise(r.label) === n) ||
      resumes.find((r) => M.normalise(r.name) === n) ||
      resumes.find((r) => M.normalise(String(r.name).replace(/\.pdf$/i, '')) === n)
    );
  }

  /**
   * Choose a resume for a row. Order: the row's own `resume` column, then the mapping
   * rules top to bottom, then a similar-meaning match (fuzzy), then the default resume, then the only resume if there is just one.
   * Returns { resume, reason }; resume is null when nothing applies (the form is flagged amber).
   */
  function pickResume(row, { resumes = [], rules = [], defaultId = null, fuzzy = true } = {}) {
    if (!resumes.length) return { resume: null, reason: '' };

    const col = Object.keys(row || {}).find((k) => k.toLowerCase() === 'resume');
    if (col && String(row[col]).trim()) {
      const named = findByName(resumes, row[col]);
      if (named) return { resume: named, reason: 'sheet column' };
    }

    const hint = hintText(row);
    for (const rule of rules) {
      const resume = resumes.find((r) => r.id === rule.resumeId);
      if (!resume) continue;
      const hit = splitKeywords(rule.keywords).find((k) => M.containsKeyword(hint, k));
      if (hit) return { resume, reason: 'rule "' + hit + '"' };
    }

    if (fuzzy !== false && resumes.length > 1) {
      const similar = fuzzyPick(hint, resumes, rules);
      if (similar) return { resume: similar.resume, reason: `similar (${similar.concept})` };
    }

    const def = resumes.find((r) => r.id === defaultId);
    if (def) return { resume: def, reason: 'default' };
    if (resumes.length === 1) return { resume: resumes[0], reason: 'only resume' };
    return { resume: null, reason: 'no rule matched' };
  }

  const api = { HINT_COLUMNS, withLegacy, splitKeywords, hintText, fuzzyPick, pickResume };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.JobFillResumes = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
