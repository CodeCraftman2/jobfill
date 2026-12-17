// Real-Chrome end-to-end run: loads extension/ unpacked into Chrome for Testing, drives the
// dashboard, runs the 5-row queue against the local test form, and checks statuses and export.
// Usage: npm run e2e   (Chrome for Testing is cached in .cache/chrome by `npm run e2e:install`)
import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const extPath = join(root, 'extension');
const samples = join(extPath, 'samples');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const base = join(root, '.cache', 'chrome', 'chrome');
  const [ver] = (await readdir(base)).sort().reverse();
  const platform = (await readdir(join(base, ver)))[0];
  return join(base, ver, platform, process.platform === 'win32' ? 'chrome.exe' : 'chrome');
}

const server = createServer(async (req, res) => {
  const name = new URL(req.url, 'http://x').pathname.slice(1) || 'test-form.html';
  try {
    const body = await readFile(join(samples, name));
    res.writeHead(200, { 'Content-Type': extname(name) === '.html' ? 'text/html' : 'text/plain' }).end(body);
  } catch {
    res.writeHead(404).end();
  }
}).listen(8765, '127.0.0.1');

const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name]); console.log('FAIL', name, '\n  ', e.message); throw e; }
};

const browser = await puppeteer.launch({
  executablePath: await findChrome(),
  headless: true,
  pipe: true,
  enableExtensions: [extPath],
  args: ['--no-first-run', '--no-default-browser-check'],
});

let failed = false;
try {
  // ---- find the extension id from its service worker ----
  const sw = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().includes('background.js'), { timeout: 15000 });
  if (process.env.E2E_DEBUG) (await sw.worker()).on('console', (m) => console.log('SW>', m.text()));
  const id = new URL(sw.url()).host;
  const ext = (p) => `chrome-extension://${id}/${p}`;
  const dash = await browser.newPage();
  await dash.goto(ext('dashboard/dashboard.html'));
  const queue = () => dash.evaluate(async () => (await chrome.storage.local.get('queue')).queue);

  await step('dashboard loads profile.json and rejects an invalid one', async () => {
    const bad = join(root, '.cache', 'bad-profile.json');
    (await import('node:fs')).writeFileSync(bad, '{"rules":"nope"}');
    await (await dash.$('#profileFile')).uploadFile(bad);
    await dash.waitForFunction(() => document.querySelectorAll('#profileErrors li').length > 0);
    await (await dash.$('#profileFile')).uploadFile(join(samples, 'profile.json'));
    await dash.waitForFunction(() => /Loaded: Yagya Saini/.test(document.getElementById('profileStatus').textContent));
  });

  await step('dashboard loads jobs.csv into a 5-row table', async () => {
    await (await dash.$('#jobsFile')).uploadFile(join(samples, 'jobs.csv'));
    await dash.waitForFunction(() => document.querySelectorAll('#queueTable tbody tr').length === 5);
  });

  await step('two resumes are stored (non-PDF rejected) and role rules map to them', async () => {
    const fs = await import('node:fs');
    const dev = join(root, '.cache', 'Yagya_Saini_Resume.pdf');
    const sales = join(root, '.cache', 'Sales_Resume.pdf');
    const txt = join(root, '.cache', 'resume.txt');
    fs.writeFileSync(dev, '%PDF-1.4 developer resume %%EOF');
    fs.writeFileSync(sales, '%PDF-1.4 sales resume %%EOF');
    fs.writeFileSync(txt, 'not a pdf');
    await (await dash.$('#resumeFiles')).uploadFile(txt);
    await dash.waitForFunction(() => /only PDF/i.test(document.getElementById('resumeStatus').textContent));
    await (await dash.$('#resumeFiles')).uploadFile(dev, sales);
    await dash.waitForFunction(() => /2 resume\(s\) loaded/.test(document.getElementById('resumeStatus').textContent));

    const idOf = (label) => dash.evaluate(async (l) => (await chrome.storage.local.get('resumes')).resumes.find((r) => r.label === l).id, label);
    const addRule = async (n, keywords, label) => {
      await dash.click('#addRule');
      await dash.waitForSelector(`#ruleTable tbody tr:nth-child(${n}) input`);
      await dash.type(`#ruleTable tbody tr:nth-child(${n}) input`, keywords);
      await dash.click('h1'); // blur -> change event
      await dash.waitForFunction(async (i, k) => (await chrome.storage.local.get('resumeRules')).resumeRules[i].keywords === k, {}, n - 1, keywords);
      await dash.select(`#ruleTable tbody tr:nth-child(${n}) select`, await idOf(label));
      await dash.waitForFunction(async (i, id) => (await chrome.storage.local.get('resumeRules')).resumeRules[i].resumeId === id, {}, n - 1, await idOf(label));
    };
    await addRule(1, 'engineer, developer, web', 'Yagya_Saini_Resume');
    await addRule(2, 'sales, support', 'Sales_Resume');
    // the queue table previews which resume each job will use
    await dash.waitForFunction(() => {
      const cell = (i) => document.querySelectorAll('#queueTable tbody tr')[i].children[3].textContent;
      return /Yagya_Saini_Resume \(rule "engineer"\)/.test(cell(0)) && /Sales_Resume \(rule "support"\)/.test(cell(2)) && /Yagya_Saini_Resume \(similar \(tech\)\)/.test(cell(1)) && /default/.test(cell(3));
    });
  });

  let page1;
  await step('START opens row 1 and the form is auto-filled, nothing submitted', async () => {
    const newTarget = browser.waitForTarget((t) => t.url().includes('test-form.html'), { timeout: 15000 });
    await dash.click('#start');
    page1 = await (await newTarget).page();
    await page1.waitForSelector('#jobfill-panel', { timeout: 15000 });
    await page1.waitForFunction(() => document.getElementById('fn').value === 'Yagya', { timeout: 10000 });
    const v = await page1.evaluate(() => ({
      email: document.getElementById('em').value,
      notice: document.getElementById('notice').value,
      night: document.querySelector('input[name=night]:checked')?.value,
      ctc: document.getElementById('ctc').value,
      react: window.reactState.ctc,
      agree: document.getElementById('agree').checked,
      submitted: window.__submitted,
      panel: document.getElementById('jobfill-panel').shadowRoot.getElementById('stat').textContent,
    }));
    assert.equal(v.email, 'moneyyst399@gmail.com');
    assert.equal(v.notice, 'Immediate');
    assert.equal(v.night, 'y');
    assert.equal(v.ctc, '350000'); // per-row override from jobs.csv
    assert.equal(v.react, '350000'); // React-style tracker saw it
    assert.equal(v.agree, false);
    assert.equal(v.submitted, undefined);
    const file = await page1.evaluate(() => {
      const f = document.getElementById('cv').files;
      return { n: f.length, name: f[0]?.name, type: f[0]?.type };
    });
    assert.deepEqual(file, { n: 1, name: 'Yagya_Saini_Resume.pdf', type: 'application/pdf' }); // real DataTransfer attach
    assert.match(v.panel, /Filled \d+ \/ \d+ fields/);
  });

  await step('multi-step field revealed later is filled', async () => {
    await page1.waitForFunction(() => document.getElementById('exp').value === '0', { timeout: 10000 });
  });

  await step('learning: a typed answer is offered, saved on request, and shown in the dashboard', async () => {
    await page1.bringToFront();
    await page1.type('#dsal', '30000');
    await page1.click('h1'); // blur -> change event from a real (trusted) edit
    await page1.waitForFunction(() => document.getElementById('jobfill-panel').shadowRoot.querySelector('#learn .item'), { polling: 300, timeout: 10000 })
      .catch(async (e) => {
        const info = await page1.evaluate(() => ({ dsal: document.getElementById('dsal').value, learn: document.getElementById('jobfill-panel').shadowRoot.getElementById('learn').textContent, stat: document.getElementById('jobfill-panel').shadowRoot.getElementById('stat').textContent }));
        throw new Error('panel never offered the answer: ' + JSON.stringify(info));
      });
    await page1.evaluate(() => [...document.getElementById('jobfill-panel').shadowRoot.querySelectorAll('#learn button')].find((b) => b.textContent === 'Save').click());
    await dash.waitForFunction(async () => (await chrome.storage.local.get('learned')).learned?.some((l) => l.answer === '30000'), { polling: 300, timeout: 10000 })
      .catch(async (e) => { throw new Error('LEARN not stored: learned=' + JSON.stringify(await dash.evaluate(async () => (await chrome.storage.local.get('learned')).learned))); });
    await dash.waitForFunction(() => [...document.querySelectorAll('#learnedTable input')].some((i) => /Desired salary per month/.test(i.value)) && [...document.querySelectorAll('#learnedTable input')].some((i) => i.value === '30000'), { polling: 300, timeout: 10000 });
  });

  await step('panel "Mark Applied & Next" marks row 1 Applied and opens row 2', async () => {
    const next = browser.waitForTarget((t) => t.url().includes('row=2'), { timeout: 15000 });
    await page1.evaluate(() => document.getElementById('jobfill-panel').shadowRoot.getElementById('next').click());
    const page2 = await (await next).page();
    await page2.waitForSelector('#jobfill-panel', { timeout: 15000 });
    // the answer learned on row 1 is filled on row 2
    await page2.waitForFunction(() => document.getElementById('dsal').value === '30000', { polling: 300, timeout: 10000 });
    const q = await queue();
    assert.equal(q.rows[0].status, 'Applied');
    assert.match(q.rows[0].applied_on, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(q.rows[1].status, 'Opened');
    assert.match(q.rows[0].notes, /^Filled \d+\/\d+/);
  });

  await step('service worker restart mid-queue: SKIP still advances to row 3', async () => {
    const cdp = await dash.createCDPSession();
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    await sleep(500);
    const next = browser.waitForTarget((t) => t.url().includes('row=3'), { timeout: 15000 });
    await dash.evaluate(() => chrome.runtime.sendMessage({ type: 'SKIP', reason: 'e2e skip' }));
    await next;
    const q = await queue();
    assert.equal(q.rows[1].status, 'Skipped');
    assert.equal(q.rows[2].status, 'Opened');
    // let row 3's page finish loading and filling before the next step acts on it
    await dash.waitForFunction(async () => /Resume:/.test((await chrome.storage.local.get('queue')).queue.rows[2].notes), { timeout: 15000, polling: 300 })
      .catch(async (e) => { throw new Error(e.message + ' queue=' + JSON.stringify(await queue())); });
  });

  await step('FAIL records the reason; PAUSE stops after the current row', async () => {
    await dash.evaluate(() => chrome.runtime.sendMessage({ type: 'PAUSE' }));
    await dash.evaluate(() => chrome.runtime.sendMessage({ type: 'FAIL', reason: 'e2e fail' }));
    await sleep(800);
    const q = await queue();
    assert.equal(q.rows[2].status, 'Failed');
    assert.match(q.rows[2].notes, /e2e fail/);
    assert.match(q.rows[2].notes, /Resume: Sales_Resume \(rule "support"\)/); // Support Analyst got the sales resume
    assert.equal(q.rows[3].status, 'Pending'); // paused: row 4 was not opened
    assert.equal(q.running, false);
  });

  await step('resume: START continues at row 4; Applied rows are never reopened', async () => {
    const next = browser.waitForTarget((t) => t.url().includes('row=4'), { timeout: 15000 });
    await dash.evaluate(() => chrome.runtime.sendMessage({ type: 'START' }));
    await next;
    const q = await queue();
    assert.equal(q.rows[0].status, 'Applied');
    assert.equal(q.rows[3].status, 'Opened');
  });

  await step('dashboard table reflects statuses and edits to status are saved', async () => {
    await dash.bringToFront();
    await dash.waitForFunction(() => document.querySelectorAll('#queueTable tbody select')[0]?.value === 'Applied');
    await dash.select('#queueTable tbody tr:nth-child(5) select', 'Skipped');
    await dash.waitForFunction(async () => (await chrome.storage.local.get('queue')).queue.rows[4].status === 'Skipped');
  });

  await step('export builds a sheet with the final statuses', async () => {
    const out = await dash.evaluate(async () => {
      const { queue } = await chrome.storage.local.get('queue');
      const ws = XLSX.utils.aoa_to_sheet(JobFillJobs.aoaFromQueue(queue.headers, queue.rows));
      return XLSX.utils.sheet_to_csv(ws);
    });
    const lines = out.trim().split('\n');
    assert.equal(lines.length, 6);
    assert.match(lines[1], /Applied/);
    assert.match(lines[2], /Skipped/);
    assert.match(lines[3], /Failed/);
  });

  const tracker = join(root, 'Yagya_Job_Tracker.xlsx');
  if ((await import('node:fs')).existsSync(tracker)) {
    await step('real tracker workbook: header on row 8, hyperlinks become links, statuses mapped', async () => {
      await dash.bringToFront();
      await (await dash.$('#jobsFile')).uploadFile(tracker);
      await dash.waitForFunction(async () => (await chrome.storage.local.get('queue')).queue.rows.length > 50, { polling: 300, timeout: 15000 });
      const q = await queue();
      assert.ok(q.rows.every((r) => /^https?:\/\//.test(r.link)), 'all links are real URLs');
      assert.ok(q.rows.every((r) => r.link !== 'Open job page'));
      assert.ok(q.rows.some((r) => r.status === 'Applied') && q.rows.some((r) => r.status === 'Skipped') && q.rows.some((r) => r.status === 'Pending'));
      assert.ok(q.headers.includes('link') && q.headers.includes('orig_status'));
      await dash.waitForFunction(() => /header found on row 8/.test(document.getElementById('jobsErrors').textContent), { polling: 300 });
    });
  }
} catch {
  failed = true;
} finally {
  await browser.close();
  server.close();
}
console.log(`\n${results.filter((r) => r[0] === 'PASS').length} passed, ${failed ? 'FAILED' : 'all ok'}`);
process.exit(failed ? 1 : 0);
