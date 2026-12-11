// LinkedIn Easy Apply, Naukri's question drawer and Unstop forms, through the ambient
// "autofill on open" path, with the real content scripts running inside jsdom.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const EXT = path.join(__dirname, '..', 'extension');
const read = (p) => fs.readFileSync(path.join(EXT, p), 'utf8');
const profile = JSON.parse(read('samples/profile.json'));
profile.personal.phone = '9876543210';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(50);
  }
  throw new Error('timed out waiting for condition');
}

/** Open `html` at `url` as a normal browsing tab (no sheet queue): the content script decides by itself. */
function open(html, url) {
  const dom = new JSDOM(html, { url, runScripts: 'dangerously', pretendToBeVisual: true });
  const { window } = dom;
  const sent = [];
  window.chrome = {
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async (m) => {
        sent.push(m);
        if (m.type === 'IS_QUEUE_TAB') return { ok: true, result: { queue: false } };
        return { ok: true, result: null };
      },
    },
    storage: { local: { get: async () => ({ profile, settings: {}, learned: [] }) } },
  };
  for (const f of ['lib/matcher.js', 'content/adapters.js', 'content/filler.js']) window.eval(read(f));
  return { window, doc: window.document, sent };
}

const panelUp = (doc) => !!doc.getElementById('jobfill-panel');

test('adapters: hosts are recognised and doubled labels collapse', () => {
  const w = new JSDOM('', { runScripts: 'outside-only' }).window;
  w.eval(read('content/adapters.js'));
  const A = w.JobFillAdapters;
  assert.equal(A.detect('https://www.linkedin.com/jobs/view/123/').name, 'linkedin');
  assert.equal(A.detect('https://www.naukri.com/job-listings-sde-acme-1').name, 'naukri');
  assert.equal(A.detect('https://unstop.com/jobs/frontend-intern-acme-1').name, 'unstop');
  assert.equal(A.detect('https://notlinkedin.com.example.org/').name, 'generic');
  assert.equal(A.dedupe('Mobile phone number Mobile phone number'), 'Mobile phone number');
  assert.equal(A.dedupe('Expected CTCExpected CTC'), 'Expected CTC');
  assert.equal(A.dedupe('Yes Yes no'), 'Yes Yes no');
});

const LINKEDIN_PAGE = `<!doctype html><html><body>
  <header><input id="search" placeholder="Search by title, skill, or company"><input id="loc" aria-label="City, state, or zip code"></header>
  <h1>Business Development Associate</h1>
  <button id="easy">Easy Apply</button>
  <div id="interop-outlet"></div>
</body></html>`;

const EASY_APPLY = `
  <div role="dialog" data-test-modal-id="easy-apply-modal" aria-labelledby="t">
    <h2 id="t">Apply to Acme</h2>
    <div class="jobs-easy-apply-content"><form>
      <div class="fb-dash-form-element" data-test-single-line-text-form-component>
        <label for="ph"><span aria-hidden="true">Mobile phone number</span><span class="visually-hidden">Mobile phone number</span></label>
        <input id="ph" type="text">
      </div>
      <div class="fb-dash-form-element" data-test-single-line-text-form-component>
        <label for="yrs"><span aria-hidden="true">How many years of work experience do you have?</span><span class="visually-hidden">How many years of work experience do you have?</span></label>
        <input id="yrs" type="text">
      </div>
      <fieldset data-test-form-builder-radio-button-form-component>
        <legend><span aria-hidden="true">Are you comfortable working night shift?</span><span class="visually-hidden">Are you comfortable working night shift?</span></legend>
        <input type="radio" id="ns-y" name="ns" value="Yes"><label for="ns-y">Yes</label>
        <input type="radio" id="ns-n" name="ns" value="No"><label for="ns-n">No</label>
      </fieldset>
      <button type="button" aria-label="Continue to next step">Next</button>
    </form></div>
  </div>`;

test('linkedin: waits for Easy Apply inside the shadow root, fills it, never the search bar', async () => {
  const { window, doc } = open(LINKEDIN_PAGE, 'https://www.linkedin.com/jobs/view/123/');
  const shadow = doc.getElementById('interop-outlet').attachShadow({ mode: 'open' });
  await sleep(900);
  assert.equal(panelUp(doc), false, 'nothing to fill before the dialog opens');

  // The user clicks Easy Apply: LinkedIn renders the dialog inside #interop-outlet's shadow root.
  shadow.innerHTML = EASY_APPLY;
  doc.getElementById('easy').setAttribute('aria-expanded', 'true');
  doc.body.appendChild(doc.createElement('div')); // LinkedIn always touches the light DOM too

  await waitFor(() => shadow.getElementById('ph').value === '9876543210', 5000);
  assert.equal(shadow.getElementById('yrs').value, '0');
  assert.equal(shadow.getElementById('ns-y').checked, true);
  assert.equal(doc.getElementById('search').value, '');
  assert.equal(doc.getElementById('loc').value, '', 'the location search box is not the city field');
  assert.ok(panelUp(doc));

  // Next step: LinkedIn swaps the form body; the new question is filled too.
  const form = shadow.querySelector('form');
  form.innerHTML = `<div class="fb-dash-form-element" data-test-single-line-text-form-component>
      <label for="ctc"><span aria-hidden="true">Expected CTC</span><span class="visually-hidden">Expected CTC</span></label>
      <input id="ctc" type="text"></div>`;
  await waitFor(() => shadow.getElementById('ctc').value === '300000', 5000);
  window.close();
});

const NAUKRI_PAGE = `<!doctype html><html><body>
  <div class="nI-gNb-header"><header><input placeholder="Enter skills / designations / companies"><input placeholder="Enter location"></header></div>
  <h1>Inside Sales Executive</h1>
  <button id="apply-button">Apply</button>
</body></html>`;

const DRAWER = `
  <div class="chatbot_DrawerContentWrapper">
    <ul class="chatbot_MessageContainer">
      <li class="botItem"><div class="botMsg"><span>Hi Yagya, thank you for showing interest.</span></div></li>
      <li class="botItem"><div class="botMsg"><span>What is your current CTC?</span></div></li>
    </ul>
    <div class="chatbot_InputContainer"><div class="textArea" id="userInput__1InputBox" contenteditable="true" data-placeholder="Type message here..."></div></div>
    <div class="sendMsg">Save</div>
  </div>`;

test('naukri: fills each chat question in turn, reusing the same input box', async () => {
  const { window, doc } = open(NAUKRI_PAGE, 'https://www.naukri.com/job-listings-inside-sales-acme-1');
  await sleep(900);
  assert.equal(panelUp(doc), false);
  doc.body.insertAdjacentHTML('beforeend', DRAWER);
  const box = () => doc.getElementById('userInput__1InputBox');
  await waitFor(() => box().textContent === '180000', 5000);
  assert.equal(doc.querySelector('header input').value, '');

  // The user clicks Save: Naukri clears the box and asks the next question.
  box().textContent = '';
  doc.querySelector('.chatbot_MessageContainer').insertAdjacentHTML('beforeend',
    '<li class="botItem"><div class="botMsg"><span>What is your notice period?</span></div></li>');
  await waitFor(() => box().textContent === 'Immediate', 5000);

  // Radio-chip questions are answered with the matching option.
  box().textContent = '';
  doc.querySelector('.chatbot_MessageContainer').insertAdjacentHTML('beforeend',
    `<li class="botItem"><div class="botMsg"><span>Are you okay with night shift?</span></div></li>
     <li><div class="ssrc__radio-btn-container"><input type="radio" id="r1" name="q3" value="Yes"><label for="r1">Yes</label>
     <input type="radio" id="r2" name="q3" value="No"><label for="r2">No</label></div></li>`);
  await waitFor(() => doc.getElementById('r1').checked, 5000);
  window.close();
});

test('unstop: recognised as a job site and labels are read from the field wrapper', async () => {
  const html = `<!doctype html><html><body>
    <header><input placeholder="Search Opportunities"></header>
    <h1>Frontend Developer Intern</h1>
    <form>
      <div class="form-group"><div class="label">Mobile</div><input type="tel"></div>
      <div class="form-group"><div class="label">Course Specialization</div><input type="text" id="spec"></div>
    </form></body></html>`;
  const { window, doc } = open(html, 'https://unstop.com/jobs/frontend-developer-intern-acme-123');
  await waitFor(() => doc.getElementById('spec').value === 'Computer Science Engineering', 5000);
  assert.equal(doc.querySelector('input[type="tel"]').value, '9876543210');
  assert.equal(doc.querySelector('header input').value, '');
  window.close();
});
