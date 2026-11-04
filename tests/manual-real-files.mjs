// Manual check: parse the two real workbooks with the bundled SheetJS + jobs.js.
// Run: node tests/manual-real-files.mjs  (files must sit in the repo root)
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const J = require('../extension/lib/jobs.js');

const sandbox = {};
vm.createContext(sandbox);
sandbox.self = sandbox.window = sandbox;
vm.runInContext(fs.readFileSync(new URL('../extension/lib/xlsx.full.min.js', import.meta.url), 'utf8'), sandbox);
const X = sandbox.XLSX;

for (const file of ['Yagya_Job_Tracker.xlsx', 'Fast Moving Roles.xlsx']) {
  const path = new URL('../' + file, import.meta.url);
  if (!fs.existsSync(path)) { console.log('SKIP (missing):', file); continue; }
  const wb = X.read(fs.readFileSync(path), { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const aoa = X.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
  const res = J.rowsFromAoa(aoa, J.hyperlinkMap(X, sheet));
  const bad = res.rows.filter((r) => !/^https?:\/\//.test(r.link)).length;
  const byCompany = {};
  for (const r of res.rows) byCompany[r.company || '(none)'] = (byCompany[r.company || '(none)'] || 0) + 1;
  console.log('\n===', file, '===');
  console.log('mode:', res.mode, '| tables:', res.tables ?? '-', '| headerRow:', res.headerRow);
  console.log('rows:', res.rows.length, '| skipped(dupes/no-link):', res.skipped, '| rows without http link:', bad);
  console.log('headers:', res.headers.join(', '));
  console.log('by company:', JSON.stringify(byCompany));
  console.log('samples:');
  for (const r of res.rows.slice(0, 4)) console.log('   ', JSON.stringify({ company: r.company, role: r.role, pay: r.pay, link: r.link.slice(0, 55) }));
}
