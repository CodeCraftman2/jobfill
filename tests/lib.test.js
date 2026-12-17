const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../extension/lib/matcher.js');
const { validateProfile } = require('../extension/lib/profile-schema.js');
const J = require('../extension/lib/jobs.js');
const R = require('../extension/lib/resumes.js');
const profile = require('../extension/samples/profile.json');

const f = (labelText, extra = {}) => ({ labelText, name: '', id: '', placeholder: '', ariaLabel: '', ...extra });

test('normalise strips punctuation, stars and camelCase', () => {
  assert.equal(M.normalise('  First   Name *: '), 'first name');
  assert.equal(M.normalise('firstName'), 'first name');
  assert.equal(M.normalise('e-mail_address'), 'e mail address');
});

test('keyword match is word-bounded', () => {
  assert.equal(M.containsKeyword('microphone', 'phone'), false);
  assert.equal(M.containsKeyword('mobile phone number', 'phone'), true);
  assert.equal(M.containsKeyword('company name', '=name'), false);
  assert.equal(M.containsKeyword('name', '=name'), true);
});

test('synonyms resolve profile values', () => {
  const ctx = { profile, row: {}, headers: [] };
  assert.equal(M.resolve(f('First name *'), ctx).value, 'Yagya');
  assert.equal(M.resolve(f('Surname'), ctx).value, 'Saini');
  assert.equal(M.resolve(f('Email address'), ctx).value, 'moneyyst399@gmail.com');
  assert.equal(M.resolve(f('Name'), ctx).value, 'Yagya Saini');
  assert.equal(M.resolve(f('Company name'), ctx), null);
  assert.equal(M.resolve(f('Mobile number'), ctx), null); // phone is blank in the sample profile
});

test('priority: row override > rules > synonyms; longest keyword wins', () => {
  const ctx = { profile, row: { expected_ctc: '350000' }, headers: ['link', 'expected_ctc'] };
  assert.deepEqual(M.resolve(f('Expected CTC'), ctx), { value: '350000', source: 'row:expected_ctc' });
  const noRow = { profile, row: {}, headers: [] };
  assert.equal(M.resolve(f('Expected CTC'), noRow).source, 'rule');
  // "current ctc" must not be confused with "expected ctc"
  assert.equal(M.resolve(f('Current CTC'), noRow).value, '180000');
  const custom = { profile: { ...profile, rules: [{ match: ['city'], value: 'Pune' }] }, row: {}, headers: [] };
  assert.equal(M.resolve(f('Current city'), custom).value, 'Pune'); // rules beat synonyms
});

test('reserved sheet columns are never used as overrides', () => {
  const ctx = { profile: {}, row: { notes: 'hello', status: 'Pending' }, headers: ['notes', 'status'] };
  assert.equal(M.resolve(f('Notes'), ctx), null);
});

test('bestOption: exact > startsWith > contains > reverse contains > token overlap, never random', () => {
  const opts = ['Select...', 'Immediate', '15 days', '30 days'].map((text) => ({ text }));
  assert.equal(M.bestOption('immediate', opts).text, 'Immediate');
  assert.equal(M.bestOption('15', opts).text, '15 days');
  assert.equal(M.bestOption('Immediate joiner', opts).text, 'Immediate');
  assert.equal(M.bestOption('banana', opts), null);
  assert.equal(M.bestOption('select', opts), null); // placeholder is never an answer
  const yn = [{ text: 'Yes' }, { text: 'No' }];
  assert.equal(M.bestOption('Yes', yn).text, 'Yes');
  assert.equal(M.bestOption('Remote or On-site (Delhi)', [{ text: 'Remote' }, { text: 'On-site' }]).text, 'Remote');
});

test('truthy', () => {
  assert.equal(M.truthy('Yes'), true);
  assert.equal(M.truthy('no'), false);
  assert.equal(M.truthy('Delhi'), null);
});

test('profile schema', () => {
  assert.deepEqual(validateProfile(profile), []);
  assert.ok(validateProfile(null).length);
  assert.ok(validateProfile({}).some((e) => e.includes('personal')));
  assert.ok(validateProfile({ personal: { email: 'a' }, rules: [{ match: [], value: 1 }] }).length);
  assert.ok(validateProfile({ personal: { email: 'a', x: {} } }).some((e) => e.includes('personal.x')));
});

test('jobs: rowsFromAoa requires link column, adds owned columns, keeps statuses', () => {
  assert.throws(() => J.rowsFromAoa([['company'], ['x']]), /link/i);
  assert.throws(() => J.rowsFromAoa([]), /empty/);
  const { headers, rows } = J.rowsFromAoa([
    ['Link', 'company', 'expected_ctc', 'status'],
    ['https://a', 'A', '1', 'applied'],
    ['', 'blank', '', ''],
    ['https://b', 'B', '', ''],
  ]);
  assert.deepEqual(headers, ['link', 'company', 'expected_ctc', 'status', 'applied_on', 'notes']); // canonical names
  assert.equal(rows.length, 2);
  assert.equal(rows[0].status, 'Applied');
  assert.equal(rows[0].link, 'https://a');
  assert.equal(rows[1].status, 'Pending');
});

test('jobs: aoaFromQueue round trip and export name', () => {
  const { headers, rows } = J.rowsFromAoa([['link', 'company'], ['https://a', 'A']]);
  const aoa = J.aoaFromQueue(headers, rows);
  assert.deepEqual(aoa[0], ['link', 'company', 'status', 'applied_on', 'notes']);
  assert.deepEqual(aoa[1], ['https://a', 'A', 'Pending', '', '']);
  assert.match(J.exportName(new Date('2026-10-31T10:00:00Z')), /^jobs-updated-2026-10-31$/);
});

const dev = { id: 'd', label: 'Yagya_Saini_Resume', name: 'Yagya_Saini_Resume.pdf' };
const sales = { id: 's', label: 'Sales', name: 'Sales_CV.pdf' };
const cfg = {
  resumes: [dev, sales],
  rules: [
    { keywords: 'sales, business development', resumeId: 's' },
    { keywords: 'developer, software engineer', resumeId: 'd' },
  ],
  defaultId: 'd',
};

test('resumes: role keywords pick the mapped resume, first matching rule wins', () => {
  assert.equal(R.pickResume({ role: 'Sales Executive' }, cfg).resume.id, 's');
  assert.equal(R.pickResume({ role: 'Senior Software Engineer' }, cfg).resume.id, 'd');
  assert.equal(R.pickResume({ role: 'Business Development Associate' }, cfg).resume.id, 's');
  assert.equal(R.pickResume({ role: 'Sales Engineer' }, cfg).resume.id, 's'); // rule order = priority
  assert.equal(R.pickResume({ title: 'Backend Developer' }, cfg).resume.id, 'd'); // title column works too
});

test('resumes: sheet column overrides, then default, then ambiguity is flagged', () => {
  assert.equal(R.pickResume({ role: 'Sales', resume: 'Yagya_Saini_Resume' }, cfg).reason, 'sheet column');
  assert.equal(R.pickResume({ role: 'Sales', resume: 'Sales_CV.pdf' }, cfg).resume.id, 's');
  assert.deepEqual(R.pickResume({ role: 'Chef' }, cfg), { resume: dev, reason: 'default' });
  const noDefault = { ...cfg, defaultId: null };
  assert.deepEqual(R.pickResume({ role: 'Chef' }, noDefault), { resume: null, reason: 'no rule matched' });
  assert.equal(R.pickResume({ role: 'Chef' }, { resumes: [sales], rules: [] }).reason, 'only resume');
  assert.deepEqual(R.pickResume({ role: 'x' }, { resumes: [] }), { resume: null, reason: '' });
});

test('resumes: falls back to the link path when there is no role, and does not match substrings', () => {
  const byLink = R.pickResume({ link: 'https://jobs.example.com/openings/sales-executive-delhi' }, cfg);
  assert.equal(byLink.resume.id, 's');
  // "salesforce" must not trigger the "sales" rule
  assert.equal(R.pickResume({ role: 'Salesforce Developer' }, cfg).resume.id, 'd');
  assert.equal(R.withLegacy({ resume: { name: 'old.pdf', base64: 'x' } })[0].id, 'legacy');
});

test('starter rules: every pasted title maps to the intended resume, with or without seniority words', () => {
  const S = require('../extension/lib/starter-rules.js');
  const resumes = [
    { id: 'd', label: 'Yagya_Saini_Resume', name: 'Yagya_Saini_Resume.pdf' },
    { id: 's', label: 'Sales_Resume', name: 'Sales_Resume.pdf' },
  ];
  const rules = S.buildStarterRules(resumes, [], 'd');
  assert.equal(rules.length, S.GROUPS.length);
  const titles = S.GROUPS.filter((g) => !g.generic).flatMap((g) => g.titles.map((t) => [t, g.kind === 'sales' ? 's' : 'd']));
  assert.equal(titles.length, 57); // every title from the pasted list
  for (const [title, want] of titles) {
    for (const role of [title, 'Senior ' + title + ' (Remote)']) {
      const got = R.pickResume({ role }, { resumes, rules, defaultId: 'd' });
      assert.equal(got.resume.id, want, `${role} -> ${got.resume.label} (${got.reason})`);
    }
  }
  // no duplicates when clicked twice, and user rules stay first
  assert.equal(S.buildStarterRules(resumes, rules, 'd').length, 0);
  // with only one resume everything falls back to it
  assert.ok(S.buildStarterRules([resumes[0]], [], 'd').every((r) => r.resumeId === 'd'));
});

test('synonyms: headline, preferred name, current title/company, skills; notice-in-days beats generic notice', { skip: !require('node:fs').existsSync(__dirname + '/../my-profile.json') }, () => {
  const mine = require('../my-profile.json');
  const ctx = { profile: mine, row: {}, headers: [] };
  assert.equal(M.resolve(f('What recruiters should call you'), ctx).value, 'Yagya');
  assert.equal(M.resolve(f('Headline'), ctx).value, 'Full-Stack Developer');
  assert.equal(M.resolve(f('Current job title'), ctx).value, 'Fresher');
  assert.equal(M.resolve(f('Current company'), ctx).value, 'Fresher');
  assert.match(M.resolve(f('Key skills'), ctx).value, /^Java, Spring Boot/);
  assert.equal(M.resolve(f('Phone'), ctx).value, '+91 9773331399');
  assert.equal(M.resolve(f('Notice period (days)'), ctx).value, '0');
  assert.equal(M.resolve(f('Notice period'), ctx).value, 'Immediate');
  assert.deepEqual(validateProfile(mine), []);
});

test('synonyms: work history, work authorization, sponsorship, nationality', () => {
  const ctx = { profile, row: {}, headers: [] };
  assert.equal(M.resolve(f('Most recent employer'), ctx).value, 'Massless Innovation Pvt. Ltd. (Karkhana Hub)');
  assert.equal(M.resolve(f('Previous job title'), ctx).value, 'Full Stack Developer Intern');
  assert.equal(M.resolve(f('Are you legally authorized to work in India?'), ctx).value, 'Yes');
  assert.equal(M.resolve(f('Will you now or in the future require visa sponsorship?'), ctx).value, 'No');
  assert.equal(M.resolve(f('Nationality'), ctx).value, 'Indian');
  assert.deepEqual(validateProfile(profile), []);
});

test('jobs: tracker-style sheet (title block, quoted header, hyperlink cells, foreign statuses)', () => {
  const aoa = [
    ['My Tracker', '', '', '', ''],
    ['Summary', '', '', '', ''],
    ['', '', '', '', ''],
    ['#', 'Company', 'Role', 'Status', '"link"', 'Applied on', 'Location'],
    ['1', 'Prova', 'Lead Generation Executive', 'Task submitted', 'Open job page', '2026-10-19', 'Gurugram'],
    ['2', 'Fresh Prints', 'Customer Service Associate', 'To apply', 'Open job page', '', 'India'],
    ['3', 'NoLink Inc', 'Ghost', 'To apply', 'Open job page', '', ''],
    ['4', 'Typed', 'Typed URL', 'Stretch', 'https://x.example.com/job/1', '', ''],
    ['', '', '', '', '', '', ''],
  ];
  const links = { '4,4': 'https://boards.greenhouse.io/a/jobs/1', '5,4': 'https://jobs.lever.co/b/2' };
  const { headers, rows, skipped, headerRow } = J.rowsFromAoa(aoa, links);
  assert.equal(headerRow, 4);
  assert.equal(skipped, 1); // "NoLink Inc": text is not a URL and there is no hyperlink
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.link), ['https://boards.greenhouse.io/a/jobs/1', 'https://jobs.lever.co/b/2', 'https://x.example.com/job/1']);
  assert.deepEqual(rows.map((r) => r.status), ['Applied', 'Pending', 'Pending']); // "Task submitted" is never reopened
  assert.equal(rows[1].orig_status, 'To apply'); // the user's own label is kept
  assert.equal(rows[0].company, 'Prova'); // capitalised headers become the canonical keys
  assert.equal(rows[0].applied_on, '2026-10-19');
  assert.ok(headers.includes('orig_status') && headers.includes('notes') && !headers.includes('"link"'));
});

test('matcher: tracker columns (Location, Shift, Pay, Work mode) never override profile answers', () => {
  const row = { Location: 'Gurugram', Shift: 'UK hours', Pay: '28k', 'Work mode': 'Office', expected_ctc: '350000' };
  const headers = Object.keys(row);
  const ctx = { profile, row, headers };
  assert.equal(M.resolve(f('Current city'), ctx).value, 'New Delhi');
  assert.equal(M.resolve(f('Night shift'), ctx).value, 'Yes');
  assert.equal(M.resolve(f('Expected CTC'), ctx).value, '350000'); // a real override column still works
});

test('jobs: the real tracker workbook imports (skipped when the file is absent)', { skip: !require('node:fs').existsSync(__dirname + '/../Yagya_Job_Tracker.xlsx') }, () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const sandbox = {};
  vm.createContext(sandbox);
  sandbox.self = sandbox.window = sandbox;
  vm.runInContext(fs.readFileSync(__dirname + '/../extension/lib/xlsx.full.min.js', 'utf8'), sandbox);
  const X = sandbox.XLSX;
  const wb = X.read(fs.readFileSync(__dirname + '/../Yagya_Job_Tracker.xlsx'), { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const aoa = X.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
  const { rows, headerRow } = J.rowsFromAoa(aoa, J.hyperlinkMap(X, sheet));
  assert.equal(headerRow, 8);
  assert.ok(rows.length > 50);
  assert.ok(rows.every((r) => /^https?:\/\//.test(r.link)), 'every row has a real URL, not "Open job page"');
});

test('categories: default categories map to resumes by kind, fall back to default, and de-duplicate', () => {
  const C = require('../extension/lib/starter-categories.js');
  const resumes = [
    { id: 't', label: 'Tech_Resume', name: 'Tech_Resume.pdf' },
    { id: 's', label: 'Sales_Resume', name: 'Sales_Resume.pdf' },
  ];
  const cats = C.buildStarterCategories(resumes, [], 't');
  assert.equal(cats.length, C.CATEGORIES.length);
  const byName = Object.fromEntries(cats.map((c) => [c.category, c.resumeId]));
  assert.equal(byName['Technical / IT'], 't');
  assert.equal(byName['Sales & Business Development'], 's');
  assert.equal(byName['BPO / Customer Support'], 't'); // no BPO resume -> default
  assert.equal(byName['Design'], 't'); // no design resume -> default
  assert.ok(cats.every((c) => c.category && c.keywords && c.resumeId));
  // each category is a usable mapping rule (keywords + resumeId), matched by the normal picker
  assert.equal(R.pickResume({ role: 'Backend Developer' }, { resumes, rules: cats, defaultId: 't' }).resume.id, 't');
  assert.equal(R.pickResume({ role: 'Inside Sales Executive' }, { resumes, rules: cats, defaultId: 't' }).resume.id, 's');
  // clicking "load defaults" again adds nothing (names already present)
  assert.equal(C.buildStarterCategories(resumes, cats, 't').length, 0);
  // with one resume everything maps to it
  assert.ok(C.buildStarterCategories([resumes[0]], [], 't').every((c) => c.resumeId === 't'));
});

test('jobs: hostLabel turns a link host into a short company name', () => {
  assert.equal(J.hostLabel('https://jobs.micro1.ai/post/abc'), 'Micro1');
  assert.equal(J.hostLabel('https://sme.careers/apply?x=1'), 'Sme');
  assert.equal(J.hostLabel('https://experts.afterquery.com/apply/3d'), 'Afterquery');
  assert.equal(J.hostLabel('https://boards.greenhouse.io/acme/jobs/1'), 'Greenhouse');
  assert.equal(J.hostLabel('not a url'), '');
});

test('jobs: scan mode reads several side-by-side tables, no named link column', () => {
  // two tables: cols 0-4 (S.No, Title, Pay, Apply Now, View JD) and cols 6-8 (S.No, Title, Apply)
  const aoa = [
    ['', '', '', '', '', '', 'Micro1 (Remote)', '', ''],
    ['S.No', 'Job Title', 'Pay Rate', 'Apply Now', 'View JD', '', 'S.No', 'Job Title', 'Apply'],
    ['1', 'Accountant', '$65', 'Apply Here', 'View JD', '', '1', 'AI Trainer', 'Apply Here'],
    ['2', 'Biologist', '$40', 'Apply Here', 'View JD', '', '2', 'Writer', 'Apply Here'],
    ['3', 'Ghost', '', 'Apply Here', '', '', '', '', 'Apply Here'],
  ];
  const links = {
    '2,3': 'https://acme.com/a1', '3,3': 'https://acme.com/a2', '4,3': 'https://acme.com/a3',
    '2,4': 'https://acme.com/jd1', '3,4': 'https://acme.com/jd2',
    '2,8': 'https://beta.io/b1', '3,8': 'https://beta.io/b1', '4,8': 'https://beta.io/b3',
  };
  const res = J.rowsFromAoa(aoa, links);
  assert.equal(res.mode, 'scan');
  assert.equal(res.tables, 2);
  // rows come out in sheet order, both tables interleaved per row
  assert.deepEqual(res.rows.map((r) => r.role), ['Accountant', 'AI Trainer', 'Biologist', 'Ghost']);
  assert.deepEqual(res.rows.map((r) => r.link), ['https://acme.com/a1', 'https://beta.io/b1', 'https://acme.com/a2', 'https://acme.com/a3']);
  assert.equal(res.skipped, 1); // beta.io/b1 appears twice -> second dropped
  assert.equal(res.noTitle, 1); // beta.io/b3 has no job title beside it -> dropped
  assert.deepEqual(res.rows.map((r) => r.company), ['Acme', 'Beta', 'Acme', 'Acme']);
  assert.deepEqual(res.rows.map((r) => r.pay), ['$65', '', '$40', '']);
  assert.deepEqual(res.rows.map((r) => r.jd_link), ['https://acme.com/jd1', '', 'https://acme.com/jd2', '']);
  assert.deepEqual(res.headers, ['company', 'role', 'pay', 'link', 'jd_link', 'status', 'applied_on', 'notes']);
});

test('jobs: scan mode needs real hyperlinks; a titles-only sheet still throws', () => {
  assert.throws(() => J.rowsFromAoa([['S.No', 'Job Title', 'Apply'], ['1', 'Accountant', 'Apply Here']]), /link/i);
});

test('jobs: a named link column still wins over scanning (columns mode)', () => {
  // a hyperlink elsewhere (here on the title cell) must not pull us into scan mode
  const res = J.rowsFromAoa([['Job Title', 'link'], ['Accountant', 'https://acme.com/a1']], { '1,0': 'https://acme.com/profile' });
  assert.equal(res.mode, 'columns');
  assert.equal(res.rows[0].link, 'https://acme.com/a1'); // link column's text URL used
  assert.equal(res.rows[0].role, 'Accountant');
});

test('jobs: the real aggregator workbook imports (skipped when the file is absent)', { skip: !require('node:fs').existsSync(__dirname + '/../Fast Moving Roles.xlsx') }, () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const sandbox = {};
  vm.createContext(sandbox);
  sandbox.self = sandbox.window = sandbox;
  vm.runInContext(fs.readFileSync(__dirname + '/../extension/lib/xlsx.full.min.js', 'utf8'), sandbox);
  const X = sandbox.XLSX;
  const wb = X.read(fs.readFileSync(__dirname + '/../Fast Moving Roles.xlsx'), { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const aoa = X.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
  const res = J.rowsFromAoa(aoa, J.hyperlinkMap(X, sheet));
  assert.equal(res.mode, 'scan');
  assert.ok(res.rows.length > 1000, `got ${res.rows.length} rows`);
  assert.ok(res.rows.every((r) => /^https?:\/\//.test(r.link)), 'every row has a real URL');
  assert.ok(res.rows.every((r) => r.role.trim()), 'every row has a job title');
  const links = new Set(res.rows.map((r) => r.link));
  assert.equal(links.size, res.rows.length, 'links are de-duplicated');
});

test('starter rules: generic keywords catch titles outside the exact list, but never override it', () => {
  const S = require('../extension/lib/starter-rules.js');
  const resumes = [
    { id: 'd', label: 'Yagya_Saini_Resume', name: 'Yagya_Saini_Resume.pdf' },
    { id: 's', label: 'Sales_Resume', name: 'Sales_Resume.pdf' },
  ];
  const cfg = { resumes, rules: S.buildStarterRules(resumes, [], 'd'), defaultId: 'd' };
  const pick = (role) => R.pickResume({ role }, cfg).resume.id;
  for (const role of ['Tele Sales Executive', 'Talent Acquisition Intern', 'Executive Assistant (India)',
    'Growth Operations - Paytm Money', 'CST Associate - Email Support', 'Account Development Representative (SDR)']) {
    assert.equal(pick(role), 's', role);
  }
  for (const role of ['Technical Support I', 'Technical Specialist - Tier 1', 'Platform Engineer', 'Junior Programmer']) {
    assert.equal(pick(role), 'd', role);
  }
  assert.equal(pick('Information Security Compliance Intern'), 'd'); // nothing matches -> default
  assert.equal(pick('Technical Pre-Sales Engineer'), 'd'); // exact title group still wins over "sales"
});

test('learned answers: same or similar question matches, different meaning does not, and they beat profile rules', () => {
  const learned = [{ label: 'What is your desired salary per month?', answer: '30000' }];
  const ctx = { profile, row: {}, headers: [], learned };
  assert.equal(M.resolve(f('Desired salary per month'), ctx).value, '30000');
  assert.equal(M.resolve(f('Desired Salary (per month) *'), ctx).value, '30000');
  assert.equal(M.resolve(f('What is your desired salary per month?'), ctx).source, 'learned');
  assert.equal(M.resolve(f('Desired salary per year'), ctx), null); // annual is a different question
  assert.equal(M.resolve(f('Expected CTC'), ctx).source, 'rule'); // unrelated questions unaffected
  // an explicit answer the user taught beats a generic profile rule for the same question
  const override = { profile, row: {}, headers: [], learned: [{ label: 'Expected CTC', answer: '400000' }] };
  assert.equal(M.resolve(f('Expected CTC'), override).value, '400000');
  // row override from the sheet still wins over everything
  const withRow = { profile, row: { expected_ctc: '350000' }, headers: ['expected_ctc'], learned: override.learned };
  assert.equal(M.resolve(f('Expected CTC'), withRow).value, '350000');
  // a one-word question needs an exact match
  const one = { profile: {}, row: {}, headers: [], learned: [{ label: 'Pincode', answer: '110001' }] };
  assert.equal(M.resolve(f('Pincode'), one).value, '110001');
  assert.equal(M.resolve(f('Pincode of birth place'), one), null);
});

test('options: numbers match ranges, never substrings ("0" must not pick "10+ years")', () => {
  const o = (...t) => t.map((text) => ({ text }));
  assert.equal(M.bestOption('0', o('Select', 'Fresher', '1-2 years', '3-5 years', '10+ years')).text, 'Fresher');
  assert.equal(M.bestOption('0', o('Less than 1 year', '1-3 years')).text, 'Less than 1 year');
  assert.equal(M.bestOption('0', o('0-1 years', '2-4 years')).text, '0-1 years');
  assert.equal(M.bestOption('0', o('1-2 years', '10+ years')), null); // nothing honest to pick
  assert.equal(M.bestOption('0', o('Yes', 'No')), null);
  assert.equal(M.bestOption('0', o('0', '1', '2')).text, '0');
  assert.equal(M.bestOption('3', o('1-2 years', '3-5 years', '5+ years')).text, '3-5 years');
  assert.equal(M.bestOption('12', o('5-10 years', '10+ years')).text, '10+ years');
  assert.equal(M.bestOption('2', o('More than 2 years', '1-2 years')).text, '1-2 years'); // "more than 2" excludes 2
  assert.equal(M.bestOption('15', o('Immediate', '15 days', '30 days')).text, '15 days');
});

test('resumes (fuzzy): similar-meaning titles follow the matching resume; ties and unknowns fall back to the default', () => {
  const S = require('../extension/lib/starter-rules.js');
  const resumes = [
    { id: 'd', label: 'Yagya_Saini_Resume', name: 'Yagya_Saini_Resume.pdf' },
    { id: 's', label: 'Sales_Resume', name: 'Sales_Resume.pdf' },
  ];
  const cfg = { resumes, rules: S.buildStarterRules(resumes, [], 'd'), defaultId: 'd' };
  const hit = (role, extra = {}) => R.pickResume({ role }, { ...cfg, ...extra });
  assert.deepEqual([hit('Revenue Associate').resume.id, hit('Revenue Associate').reason], ['s', 'similar (sales)']);
  assert.equal(hit('Fulfilment Associate').resume.id, 's'); // operations work sits with the sales resume's rules
  assert.equal(hit('Cloud Architect').resume.id, 'd');
  assert.equal(hit('Associate - Motor Insurance').reason, 'default'); // no concept at all
  // two resumes that cover the work equally: a tie is never guessed
  const twinResumes = [{ id: 'a', label: 'Resume_A', name: 'a.pdf' }, { id: 'b', label: 'Resume_B', name: 'b.pdf' }];
  const twins = { resumes: twinResumes, rules: [{ keywords: 'sales', resumeId: 'a' }, { keywords: 'sales', resumeId: 'b' }], defaultId: 'a' };
  assert.equal(R.pickResume({ role: 'Revenue Associate' }, twins).reason, 'default');
  assert.equal(hit('Revenue Associate', { fuzzy: false }).reason, 'default'); // switch it off
  assert.equal(hit('Sales Executive').reason, 'rule "sales"'); // exact rules always come first
});

test('memory: relatedLearned ranks saved answers by shared words and pads with writing samples', () => {
  const learned = [
    { label: 'Why do you want to join us?', answer: 'I want to grow in a product team where I can own features end to end.' },
    { label: 'Expected salary per month', answer: '35000' },
    { label: 'Notice period', answer: '30 days' },
    { label: 'Why do you want to leave your current job?', answer: 'I am looking for broader scope and to learn modern backend systems at scale.' },
  ];
  const got = M.relatedLearned(['What is your expected monthly salary?'], learned);
  assert.equal(got[0].question, 'Expected salary per month');
  assert.ok(!got.some((g) => g.question === 'Notice period'), 'unrelated short answers are not padded in');
  assert.ok(got.length >= 3, 'longer answers are added as writing samples');
  assert.deepEqual(M.relatedLearned([], []), []);
  const long = M.relatedLearned(['Why join?'], [{ label: 'Why join us', answer: 'x'.repeat(1000) }]);
  assert.equal(long[0].answer.length, 400);
});

test('stats: counts by status, today, this week vs last week, and a 7-day series', () => {
  const S = require('../extension/lib/stats.js');
  const now = new Date(Date.UTC(2026, 11, 18, 9, 30));
  const rows = [
    { status: 'Applied', applied_on: '2026-12-18' },
    { status: 'Applied', applied_on: '2026-12-18' },
    { status: 'Applied', applied_on: '2026-12-13' },
    { status: 'Applied', applied_on: '2026-12-10' }, // last week
    { status: 'Applied', applied_on: '2026-11-01' }, // older
    { status: 'Failed' }, { status: 'Skipped' },
    { status: 'Opened' }, { status: 'Pending' }, {},
  ];
  const st = S.compute(rows, now);
  assert.deepEqual([st.total, st.applied, st.failed, st.pending], [10, 5, 2, 3]);
  assert.equal(st.today, 2);
  assert.equal(st.week, 3);
  assert.equal(st.lastWeek, 1);
  assert.equal(st.days.length, 7);
  assert.equal(st.days[6].day, '2026-12-18');
  assert.equal(st.days[1].count, 1); // 13 Dec
  assert.equal(st.successRate, 71);
  assert.equal(st.progress, 70);
  assert.deepEqual(S.change(3, 1), { text: '+200% vs last week', up: true });
  assert.deepEqual(S.change(2, 0), { text: '+2 new', up: true });
  assert.equal(S.change(0, 0), null);
  assert.equal(S.compute([], now).successRate, null);
});
