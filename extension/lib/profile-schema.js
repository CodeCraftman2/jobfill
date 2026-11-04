/* Simple profile.json schema check. Returns an array of human-readable errors (empty = valid).
 * Plain script; exposes globalThis.JobFillSchema and module.exports for node tests. */
(function (root) {
  'use strict';

  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

  function validateProfile(p) {
    const errors = [];
    if (!isObj(p)) return ['Profile must be a JSON object.'];

    if (!isObj(p.personal)) errors.push('"personal" is required and must be an object.');
    else if (!p.personal.email && !p.personal.fullName && !p.personal.firstName) {
      errors.push('"personal" needs at least one of email, fullName or firstName.');
    }

    for (const section of ['education', 'job', 'answers']) {
      if (p[section] !== undefined && !isObj(p[section])) errors.push(`"${section}" must be an object.`);
    }
    for (const section of ['personal', 'education', 'job', 'answers']) {
      if (!isObj(p[section])) continue;
      for (const [k, v] of Object.entries(p[section])) {
        if (v !== null && typeof v === 'object') errors.push(`"${section}.${k}" must be a string or number.`);
      }
    }

    if (p.rules !== undefined) {
      if (!Array.isArray(p.rules)) errors.push('"rules" must be an array.');
      else p.rules.forEach((r, i) => {
        if (!isObj(r)) return errors.push(`rules[${i}] must be an object.`);
        if (!Array.isArray(r.match) || !r.match.length || r.match.some((m) => typeof m !== 'string' || !m.trim())) {
          errors.push(`rules[${i}].match must be a non-empty array of strings.`);
        }
        if (r.value === undefined || r.value === null || typeof r.value === 'object') {
          errors.push(`rules[${i}].value must be a string or number.`);
        }
      });
    }
    return errors;
  }

  const api = { validateProfile };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.JobFillSchema = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
