/* JobFill matcher: label normalisation, rule matching, option picking.
 * Plain script (not a module) so it can be injected as a content script and
 * required from node tests. Exposes globalThis.JobFillMatcher. */
(function (root) {
  'use strict';

  // Sheet columns the extension owns; never treated as per-row field overrides.
  // Sheet columns that describe the job or track progress, never answers to form fields.
  // To override a field for one job, name a column after the field (e.g. expected_ctc).
  const RESERVED_COLUMNS = [
    'link', 'company', 'role', 'status', 'orig status', 'applied on', 'applied_on', 'notes', 'resume',
    'work mode', 'location', 'shift', 'pay', 'salary', 'experience asked', 'follow up by', 'follow up', 'sr no', 's no',
  ];

  // Built-in synonyms: keyword -> dotted path into profile. A leading "=" means
  // the whole normalised label must equal the keyword.
  const SYNONYMS = [
    { keys: ['first name', 'given name', 'forename'], path: 'personal.firstName' },
    { keys: ['last name', 'surname', 'family name'], path: 'personal.lastName' },
    { keys: ['full name', 'your name', 'candidate name', 'applicant name', '=name'], path: 'personal.fullName' },
    { keys: ['email', 'e mail', 'email address'], path: 'personal.email' },
    { keys: ['phone', 'mobile', 'contact number', 'telephone', 'cell'], path: 'personal.phone' },
    { keys: ['current city', 'current location', 'city', 'town'], path: 'personal.city' },
    { keys: ['state', 'province'], path: 'personal.state' },
    { keys: ['country'], path: 'personal.country' },
    { keys: ['preferred name', 'nickname', 'what should we call you', 'what recruiters should call you'], path: 'personal.preferredName' },
    { keys: ['headline', 'one line about you'], path: 'personal.headline' },
    { keys: ['linkedin'], path: 'personal.linkedin' },
    { keys: ['github'], path: 'personal.github' },
    { keys: ['portfolio', 'website', 'personal site', 'personal website'], path: 'personal.portfolio' },
    { keys: ['degree', 'qualification'], path: 'education.degree' },
    { keys: ['branch', 'specialization', 'specialisation', 'major', 'field of study', 'stream'], path: 'education.branch' },
    { keys: ['college', 'university', 'institute', 'school'], path: 'education.college' },
    { keys: ['graduation year', 'year of passing', 'passing year', 'year of graduation', 'passout year', 'pass out year', 'batch'], path: 'education.graduationYear' },
    { keys: ['years of experience', 'years of work experience', 'total experience', 'experience in years', 'work experience years'], path: 'job.experienceYears' },
    { keys: ['fresher'], path: 'job.fresher' },
    { keys: ['previous company', 'previous employer', 'last company', 'last employer', 'most recent company', 'most recent employer'], path: 'experience.0.company' },
    { keys: ['previous job title', 'previous title', 'previous designation', 'last designation', 'most recent job title', 'most recent title'], path: 'experience.0.title' },
    { keys: ['authorized to work', 'authorised to work', 'work authorization', 'work authorisation', 'legally authorized', 'eligible to work', 'right to work', 'work rights'], path: 'job.workAuthorization' },
    { keys: ['sponsorship', 'visa sponsorship'], path: 'job.requiresSponsorship' },
    { keys: ['citizenship', 'nationality'], path: 'personal.nationality' },
    { keys: ['current job title', 'current title', 'current designation', 'current role'], path: 'job.currentTitle' },
    { keys: ['current company', 'current employer', 'current organization', 'current organisation'], path: 'job.currentCompany' },
    { keys: ['skills', 'key skills', 'technical skills', 'tech stack'], path: 'job.skills' },
    { keys: ['current ctc', 'current salary', 'current compensation'], path: 'job.currentCTC' },
    { keys: ['expected ctc', 'expected salary', 'salary expectation', 'expected compensation'], path: 'job.expectedCTC' },
    { keys: ['notice period', 'notice', 'joining', 'availability', 'start date', 'when can you join'], path: 'job.noticePeriod' },
    { keys: ['preferred location', 'desired location', 'work location'], path: 'job.preferredLocation' },
    { keys: ['relocate', 'relocation'], path: 'job.willingToRelocate' },
    { keys: ['night shift', 'rotational shift'], path: 'job.nightShift' },
    { keys: ['work mode', 'work arrangement', 'work preference'], path: 'job.workMode' },
    { keys: ['cover letter', 'about yourself', 'about you', 'tell us about', 'introduce yourself', 'summary'], path: 'answers.aboutMe' },
    { keys: ['why this role', 'why do you want', 'why are you interested', 'why should we hire'], path: 'answers.whyThisRole' },
  ];

  /** lowercase, split camelCase and separators, strip punctuation and "*". */
  function normalise(text) {
    return String(text == null ? '' : text)
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/[_\-.]+/g, ' ')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** Word-bounded containment ("phone" does not match "microphone"); a plural "s" is tolerated. */
  function containsKeyword(haystack, keyword) {
    if (!haystack || !keyword) return false;
    if (keyword[0] === '=') return haystack === keyword.slice(1);
    const padded = ' ' + haystack + ' ';
    return padded.includes(' ' + keyword + ' ') || padded.includes(' ' + keyword + 's ');
  }

  /** Normalised strings a field can be matched on, label first. */
  function haystacks(field) {
    return [field.labelText, field.ariaLabel, field.placeholder, field.name, field.id]
      .map(normalise)
      .filter(Boolean);
  }

  /** Longest keyword from `keywords` found in any of the field's strings, else 0. */
  function bestKeywordLength(field, keywords) {
    const hs = haystacks(field);
    let best = 0;
    for (const raw of keywords) {
      const kw = raw[0] === '=' ? '=' + normalise(raw.slice(1)) : normalise(raw);
      const len = kw.replace(/^=/, '').length;
      if (len > best && hs.some((h) => containsKeyword(h, kw))) best = len;
    }
    return best;
  }

  function getPath(obj, path) {
    return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  }

  function isBlank(v) {
    return v == null || String(v).trim() === '';
  }

  /** Tier 1: sheet column whose header appears in the field text. */
  function matchRow(field, row, headers) {
    let best = null;
    for (const header of headers || []) {
      const key = normalise(header);
      if (!key || RESERVED_COLUMNS.includes(key) || RESERVED_COLUMNS.includes(header.toLowerCase())) continue;
      const value = row && row[header];
      if (isBlank(value)) continue;
      const len = bestKeywordLength(field, [header]);
      if (len && (!best || len > best.len)) best = { len, value: String(value), source: 'row:' + header };
    }
    return best;
  }

  /** Tier 2: profile.rules[], longest keyword wins. */
  function matchRules(field, rules) {
    let best = null;
    for (const rule of rules || []) {
      if (isBlank(rule.value)) continue;
      const len = bestKeywordLength(field, rule.match || []);
      if (len && (!best || len > best.len)) best = { len, value: String(rule.value), source: 'rule' };
    }
    return best;
  }

  // Words that carry no meaning when comparing two questions.
  const STOP = new Set(['what', 'is', 'your', 'the', 'a', 'an', 'of', 'for', 'you', 'are', 'do', 'does', 'please',
    'enter', 'provide', 'select', 'choose', 'to', 'and', 'or', 'in', 'per', 'on', 'be', 'will', 'would', 'can']);
  const sigTokens = (s) => normalise(s).split(' ').filter((t) => t && !STOP.has(t));

  /**
   * Answers the user taught the extension: [{ label, answer }]. A learned answer applies when the
   * field's question is the same, contains the learned question, or shares at least 75% of its
   * meaningful words (so "Desired salary per month" matches "What is your desired salary per month?").
   */
  function matchLearned(field, learned) {
    const texts = [field.labelText, field.ariaLabel, field.placeholder].map(normalise).filter(Boolean);
    let best = null;
    for (const entry of learned || []) {
      if (isBlank(entry.answer)) continue;
      const key = normalise(entry.label);
      if (!key) continue;
      const kt = sigTokens(key);
      for (const text of texts) {
        let score = 0;
        if (text === key) score = 1;
        else if (kt.length >= 2 && containsKeyword(text, key)) score = 0.9;
        else {
          const tt = sigTokens(text);
          const shared = kt.filter((t) => tt.includes(t)).length;
          const union = new Set([...kt, ...tt]).size;
          if (kt.length >= 2 && tt.length >= 2 && shared / union >= 0.75) score = (shared / union) * 0.8;
        }
        if (score && (!best || score > best.score)) best = { score, value: String(entry.answer), source: 'learned' };
      }
    }
    return best;
  }

  /** Tier 3: built-in synonym map into profile sections. */
  function matchSynonyms(field, profile) {
    let best = null;
    for (const syn of SYNONYMS) {
      const value = getPath(profile || {}, syn.path);
      if (isBlank(value)) continue;
      const len = bestKeywordLength(field, syn.keys);
      if (len && (!best || len > best.len)) best = { len, value: String(value), source: 'profile:' + syn.path };
    }
    return best;
  }

  /** Resolve a value for a field. Returns { value, source } or null (tier 4/5 handled by caller). */
  function resolve(field, ctx) {
    const hit =
      matchRow(field, ctx.row, ctx.headers) ||
      matchLearned(field, ctx.learned) ||
      matchRules(field, ctx.profile && ctx.profile.rules) ||
      matchSynonyms(field, ctx.profile);
    return hit ? { value: hit.value, source: hit.source } : null;
  }

  /** "Select...", "Choose one", "-- --" and empty entries are prompts, not answers. */
  function isPlaceholderOption(opt) {
    const t = normalise(opt.text);
    return !t || /^(please )?(select|choose|pick)\b/.test(t);
  }

  function tokens(s) {
    return normalise(s).split(' ').filter((t) => t.length > 1);
  }

  const NUM = /^\d+(\.\d+)?$/;
  const num = (x) => parseFloat(x);

  /** Numeric span an option stands for: [lo, hi, loInclusive, hiInclusive], or null if it is not numeric. */
  function optionRange(text) {
    const t = String(text).toLowerCase();
    let m;
    if (/\b(fresher|no experience|none|nil|zero|not applicable)\b/.test(t)) return [0, 0, true, true];
    if ((m = t.match(/(less than|under|below|<)\s*(\d+(?:\.\d+)?)/))) return [0, num(m[2]), true, false];
    if ((m = t.match(/(up to|upto)\s*(\d+(?:\.\d+)?)/))) return [0, num(m[2]), true, true];
    if ((m = t.match(/(\d+(?:\.\d+)?)\s*(\+|plus)/))) return [num(m[1]), Infinity, true, true];
    if ((m = t.match(/(at least)\s*(\d+(?:\.\d+)?)/))) return [num(m[2]), Infinity, true, true];
    if ((m = t.match(/(more than|over|above|>)\s*(\d+(?:\.\d+)?)/))) return [num(m[2]), Infinity, false, true];
    if ((m = t.match(/(\d+(?:\.\d+)?)\s*(?:-|\u2013|\u2014|to)\s*(\d+(?:\.\d+)?)/))) return [num(m[1]), num(m[2]), true, true];
    if ((m = t.match(/^\s*(\d+(?:\.\d+)?)\b/))) return [num(m[1]), num(m[1]), true, true];
    return null;
  }

  /** For a numeric value (e.g. 0 years): the option whose range contains it, narrowest first. Never a substring match ("10" must not match 0). */
  function numericOption(value, cands) {
    const n = num(value);
    let best = null;
    let bestSpan = Infinity;
    for (const o of cands) {
      const r = optionRange(o.text);
      if (!r) continue;
      const [lo, hi, loIn, hiIn] = r;
      if (n < lo || (n === lo && !loIn) || n > hi || (n === hi && !hiIn)) continue;
      const span = hi - lo;
      if (!best || span < bestSpan) { best = o; bestSpan = span; } // open-ended ranges have an infinite span
    }
    return best;
  }

  /** Pick the option whose text best matches value: exact > startsWith > contains > token overlap. Numbers match ranges. */
  function bestOption(value, options) {
    const v = normalise(value);
    if (!v) return null;
    const cands = options.filter((o) => !isPlaceholderOption(o));
    const texts = cands.map((o) => normalise(o.text));
    // A number, or a number with a unit ("5 years", from "5+ years"): compare as a number, never as text.
    const numeric = v.match(/^(\d+(?:\.\d+)?)(?: (?:years?|yrs?|months?|days?))?$/);
    if (numeric) {
      const exact = texts.findIndex((t) => t === v || t === numeric[1]);
      return exact !== -1 ? cands[exact] : numericOption(numeric[1], cands);
    }
    const stages = [
      (t) => t === v,
      (t) => t.startsWith(v),
      (t) => t.includes(v),
      (t) => t.length >= 3 && v.includes(t),
    ];
    for (const test of stages) {
      const i = texts.findIndex(test);
      if (i !== -1) return cands[i];
    }
    const vt = tokens(v);
    let bestI = -1;
    let bestScore = 0;
    texts.forEach((t, i) => {
      const ot = tokens(t);
      if (!ot.length || !vt.length) return;
      const shared = ot.filter((x) => vt.includes(x)).length;
      const score = shared / Math.max(ot.length, vt.length);
      if (score > bestScore) { bestScore = score; bestI = i; }
    });
    return bestScore >= 0.5 ? cands[bestI] : null;
  }

  /** Yes/no style value -> boolean, or null when it is not a yes/no. */
  function truthy(value) {
    const v = normalise(value);
    if (/^(yes|y|true|1|agree|i agree|accept|checked)$/.test(v)) return true;
    if (/^(no|n|false|0|disagree|decline|unchecked)$/.test(v)) return false;
    return null;
  }

  /**
   * The saved answers most related to these questions, for an AI prompt: the AI reuses the
   * candidate's own facts and wording. Ranked by shared meaningful words; when fewer than `minStyle`
   * are related, the newest longer answers are added as examples of how the candidate writes.
   * Returns [{ question, answer }].
   */
  function relatedLearned(questions, learned, { limit = 12, minStyle = 3, maxChars = 400 } = {}) {
    const qTokens = (questions || []).map((q) => new Set(sigTokens(q))).filter((s) => s.size);
    const entries = (learned || []).filter((e) => e && !isBlank(e.answer) && normalise(e.label));
    const scored = [];
    entries.forEach((e, i) => {
      const kt = sigTokens(e.label);
      let score = 0;
      for (const qt of qTokens) {
        const shared = kt.filter((t) => qt.has(t)).length;
        if (shared) score = Math.max(score, shared / new Set([...kt, ...qt]).size);
      }
      if (score >= 0.2) scored.push({ e, score, i });
    });
    scored.sort((a, b) => b.score - a.score || b.i - a.i); // ties: newest first
    const picked = scored.slice(0, limit).map((s) => s.e);
    if (picked.length < minStyle) {
      for (let i = entries.length - 1; i >= 0 && picked.length < minStyle; i--) {
        const e = entries[i];
        if (!picked.includes(e) && String(e.answer).split(/\s+/).length >= 8) picked.push(e);
      }
    }
    return picked.map((e) => ({ question: String(e.label).slice(0, 200), answer: String(e.answer).slice(0, maxChars) }));
  }

  const api = { RESERVED_COLUMNS, SYNONYMS, normalise, containsKeyword, resolve, matchLearned, relatedLearned, bestOption, truthy, getPath };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.JobFillMatcher = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
