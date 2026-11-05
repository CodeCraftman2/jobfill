/* Profile editor: a slide-in panel to edit profile.json by hand, like a settings page.
 * Reads/writes chrome.storage.local `profile`; dashboard.js re-renders the status on change.
 * Self-contained; needs lib/profile-schema.js (JobFillSchema) loaded first. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const { validateProfile } = window.JobFillSchema || { validateProfile: () => [] };

  const COUNTRIES = ['Argentina', 'Australia', 'Austria', 'Bangladesh', 'Belgium', 'Brazil', 'Canada', 'Chile',
    'China', 'Colombia', 'Czechia', 'Denmark', 'Egypt', 'Finland', 'France', 'Germany', 'Hong Kong', 'India',
    'Indonesia', 'Ireland', 'Israel', 'Italy', 'Japan', 'Kenya', 'Malaysia', 'Mexico', 'Nepal', 'Netherlands',
    'New Zealand', 'Nigeria', 'Norway', 'Pakistan', 'Philippines', 'Poland', 'Portugal', 'Qatar', 'Romania',
    'Saudi Arabia', 'Singapore', 'South Africa', 'South Korea', 'Spain', 'Sri Lanka', 'Sweden', 'Switzerland',
    'Thailand', 'United Arab Emirates', 'United Kingdom', 'United States', 'Vietnam'];

  // path helpers on a plain object
  const get = (o, path) => path.split('.').reduce((v, k) => (v == null ? v : v[k]), o);
  function set(o, path, val) {
    const keys = path.split('.');
    let node = o;
    for (let i = 0; i < keys.length - 1; i++) node = (node[keys[i]] = node[keys[i]] || {});
    node[keys[keys.length - 1]] = val;
  }

  function make(tag, props = {}, kids = []) {
    const n = document.createElement(tag);
    Object.assign(n, props);
    for (const k of [].concat(kids)) if (k != null) n.append(k);
    return n;
  }

  let draft = {};          // working copy of the profile
  let skills = [];         // array of skill strings
  let overlay, drawer;

  // ---- field builders ------------------------------------------------------

  function field(label, path, { type = 'text', placeholder = '', hint = '', options = null } = {}) {
    const wrap = make('label', { className: 'pe-field' });
    wrap.append(make('span', { className: 'pe-label', textContent: label }));
    let input;
    if (options) {
      input = make('select');
      input.append(make('option', { value: '', textContent: placeholder || 'Choose…' }));
      for (const o of options) input.append(make('option', { value: o, textContent: o, selected: String(get(draft, path) || '') === o }));
    } else if (type === 'textarea') {
      input = make('textarea', { placeholder, rows: 3, value: get(draft, path) == null ? '' : get(draft, path) });
    } else {
      input = make('input', { type, placeholder, value: get(draft, path) == null ? '' : get(draft, path) });
    }
    input.onchange = () => set(draft, path, input.value);
    wrap.append(input);
    if (hint) wrap.append(make('span', { className: 'pe-hint', textContent: hint }));
    return wrap;
  }

  function section(title, desc, ...rows) {
    const s = make('div', { className: 'pe-section' });
    s.append(make('h3', { textContent: title }));
    if (desc) s.append(make('p', { className: 'pe-desc', textContent: desc }));
    for (const r of rows) s.append(r);
    return s;
  }

  function row(...fields) {
    const r = make('div', { className: 'pe-row' });
    for (const f of fields) r.append(f);
    return r;
  }

  // ---- skills chips --------------------------------------------------------

  function skillsBlock() {
    const box = make('div', { className: 'pe-chips' });
    const input = make('input', { type: 'text', placeholder: 'Type a skill, press Enter' });
    function render() {
      box.querySelectorAll('.pe-chip').forEach((c) => c.remove());
      skills.forEach((sk, i) => {
        const chip = make('span', { className: 'pe-chip' }, [sk]);
        const x = make('button', { type: 'button', className: 'pe-chipx', textContent: '×' });
        x.onclick = () => { skills.splice(i, 1); render(); };
        chip.append(x);
        box.insertBefore(chip, input);
      });
    }
    const add = () => {
      const parts = input.value.split(',').map((s) => s.trim()).filter(Boolean);
      for (const p of parts) if (!skills.some((s) => s.toLowerCase() === p.toLowerCase())) skills.push(p);
      input.value = ''; render();
    };
    input.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); } };
    input.onblur = add;
    box.append(input);
    render();
    const wrap = make('div', { className: 'pe-field' });
    wrap.append(make('span', { className: 'pe-label', textContent: 'Skills' }), box,
      make('span', { className: 'pe-hint', textContent: 'Press Enter or comma after each. Forms and resume matching read these.' }));
    return wrap;
  }

  // ---- work history --------------------------------------------------------

  function historyBlock() {
    const list = make('div', { className: 'pe-history' });
    function render() {
      list.replaceChildren();
      (draft.experience || []).forEach((job, i) => {
        const card = make('div', { className: 'pe-hcard' });
        const mk = (ph, key, cls) => {
          const inp = make('input', { type: 'text', placeholder: ph, value: job[key] || '', className: cls || '' });
          inp.onchange = () => { job[key] = inp.value; };
          return inp;
        };
        const typeSel = make('select');
        for (const t of ['internship', 'full-time', 'part-time', 'contract', 'freelance']) typeSel.append(make('option', { value: t, textContent: t, selected: job.type === t }));
        typeSel.onchange = () => { job.type = typeSel.value; };
        const del = make('button', { type: 'button', className: 'pe-del', textContent: 'Remove' });
        del.onclick = () => { draft.experience.splice(i, 1); render(); };
        card.append(mk('Job title', 'title', 'pe-wide'), mk('Company', 'company', 'pe-wide'),
          make('div', { className: 'pe-row' }, [mk('Start, e.g. Oct 2025', 'start'), mk('End, e.g. Mar 2026', 'end'), typeSel, del]));
        list.append(card);
      });
    }
    const add = make('button', { type: 'button', className: 'pe-add', textContent: '+ Add role' });
    add.onclick = () => { draft.experience = draft.experience || []; draft.experience.push({ title: '', company: '', start: '', end: '', type: 'internship' }); render(); };
    render();
    const wrap = make('div', {});
    wrap.append(list, add);
    return wrap;
  }

  // ---- open / save ---------------------------------------------------------

  function build() {
    overlay = make('div', { className: 'pe-overlay', id: 'peOverlay' });
    drawer = make('aside', { className: 'pe-drawer', id: 'peDrawer' });
    overlay.onclick = (e) => { if (e.target === overlay) close(); };
    overlay.append(drawer);
    document.body.append(overlay);
  }

  function render() {
    drawer.replaceChildren();
    const head = make('div', { className: 'pe-head' });
    head.append(make('h2', { textContent: 'Your details' }));
    const x = make('button', { type: 'button', className: 'pe-close', textContent: '×', title: 'Close' });
    x.onclick = close;
    head.append(x);
    drawer.append(head);
    drawer.append(make('p', { className: 'pe-sub', textContent: 'What JobFill puts on application forms. Keep it true and current — nothing here is ever made up.' }));

    const body = make('div', { className: 'pe-body' });
    body.append(
      section('Basics', 'Your name and how employers reach you.',
        field('Full name', 'personal.fullName'),
        row(field('Preferred name', 'personal.preferredName', { placeholder: 'Optional' }), field('Headline', 'personal.headline', { placeholder: 'One line about you (optional)' })),
        row(field('Email on applications', 'personal.email', { type: 'email', hint: 'Can differ from your sign-in email.' }), field('Phone', 'personal.phone', { type: 'tel' }))),
      section('Where you live', 'Your country sets currency, phone format and which jobs count as local.',
        row(field('Country', 'personal.country', { options: COUNTRIES, placeholder: 'Choose a country' }), field('Nationality', 'personal.nationality')),
        row(field('City', 'personal.city'), field('State or province', 'personal.state', { placeholder: 'Optional' }))),
      section('Links', 'Forms that ask for a profile link get these.',
        field('LinkedIn', 'personal.linkedin'),
        row(field('GitHub', 'personal.github', { placeholder: 'Optional' }), field('Portfolio or website', 'personal.portfolio', { placeholder: 'Optional' }))),
      section('Work', 'Where you are now and what you bring.',
        row(field('Current job title', 'job.currentTitle', { placeholder: 'Fresher if none' }), field('Current company', 'job.currentCompany', { placeholder: 'Fresher if none' })),
        row(field('Years of experience', 'job.experienceYears', { type: 'number' }), field('Notice period', 'job.noticePeriod', { placeholder: 'Immediate / 30 days' })),
        skillsBlock()),
      section('Where you will work & pay', 'Answers forms expect; pay stays in your own currency.',
        row(field('Work mode', 'job.workMode', { options: ['Remote', 'Hybrid', 'On-site', 'Remote or On-site', 'Any'], placeholder: 'Choose' }), field('Night / rotational shifts', 'job.nightShift', { options: ['Yes', 'No'], placeholder: 'Choose' })),
        row(field('Preferred location', 'job.preferredLocation'), field('Willing to relocate to', 'job.willingToRelocate', { placeholder: 'Cities, or Anywhere' })),
        row(field('Expected CTC (per year)', 'job.expectedCTC'), field('Current CTC (per year)', 'job.currentCTC')),
        row(field('Authorised to work in your country', 'job.workAuthorization', { options: ['Yes', 'No'], placeholder: 'Choose' }), field('Needs visa sponsorship', 'job.requiresSponsorship', { options: ['No', 'Yes'], placeholder: 'Choose' }))),
      section('Work history', 'Most recent first. Feeds "previous / most recent company and title".', historyBlock()),
      section('Education', 'Your highest or most relevant qualification.',
        field('College / University', 'education.college'),
        row(field('Degree', 'education.degree', { placeholder: 'B.Tech' }), field('Branch / Major', 'education.branch')),
        row(field('Start year', 'education.startYear', { type: 'number', placeholder: '2022' }), field('Graduation year', 'education.graduationYear', { type: 'number', placeholder: '2026' }))),
      section('Standard answers', 'Used for open-ended questions.',
        field('About you', 'answers.aboutMe', { type: 'textarea' }),
        field('Why this role', 'answers.whyThisRole', { type: 'textarea' })),
    );
    drawer.append(body);

    const foot = make('div', { className: 'pe-foot' });
    const errs = make('div', { className: 'pe-errs', id: 'peErrs' });
    const save = make('button', { type: 'button', className: 'primary', textContent: 'Save details' });
    save.onclick = onSave;
    const cancel = make('button', { type: 'button', textContent: 'Close' });
    cancel.onclick = close;
    foot.append(errs, make('div', { className: 'pe-footbtns' }, [save, cancel]));
    drawer.append(foot);
  }

  async function open() {
    if (!drawer) build();
    const { profile } = await chrome.storage.local.get('profile');
    draft = profile ? JSON.parse(JSON.stringify(profile)) : {};
    skills = String((draft.job && draft.job.skills) || '').split(',').map((s) => s.trim()).filter(Boolean);
    render();
    overlay.classList.add('pe-show');
    document.body.style.overflow = 'hidden';
  }

  function close() {
    overlay.classList.remove('pe-show');
    document.body.style.overflow = '';
  }

  async function onSave() {
    // derive first/last from full name; fold skills back in
    const p = JSON.parse(JSON.stringify(draft));
    p.personal = p.personal || {};
    const fn = String(p.personal.fullName || '').trim().split(/\s+/);
    p.personal.firstName = fn[0] || '';
    p.personal.lastName = fn.slice(1).join(' ');
    p.job = p.job || {};
    p.job.skills = skills.join(', ');
    p.job.fresher = /fresher|^$/i.test(String(p.job.currentTitle || '')) && Number(p.job.experienceYears || 0) === 0 ? 'Yes' : (p.job.fresher || 'No');
    (p.experience || (p.experience = [])).forEach((j) => { ['title', 'company', 'start', 'end', 'type'].forEach((k) => { if (j[k] == null) j[k] = ''; }); });

    const errors = validateProfile(p);
    const box = $('peErrs');
    if (errors.length) { box.textContent = errors.join('  •  '); box.classList.add('show'); return; }
    await chrome.storage.local.set({ profile: p });
    box.classList.remove('show');
    close();
  }

  // ---- wiring --------------------------------------------------------------

  function download() {
    chrome.storage.local.get('profile').then(({ profile }) => {
      if (!profile) return;
      const blob = new Blob([JSON.stringify(profile, null, 2)], { type: 'application/json' });
      const a = make('a', { href: URL.createObjectURL(blob), download: 'profile.json' });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
  }

  window.addEventListener('DOMContentLoaded', () => {
    const edit = $('editProfile');
    if (edit) edit.onclick = open;
    const dl = $('downloadProfile');
    if (dl) dl.onclick = download;
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && overlay && overlay.classList.contains('pe-show')) close(); });
  });
})();
