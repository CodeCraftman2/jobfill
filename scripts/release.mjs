// Build the release file: dist/jobfill-<version>.zip containing the extension/ folder's contents
// (manifest.json at the zip root), ready for the Chrome Web Store or "Load unpacked" after unzipping.
// Usage: npm run release
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = path.join(root, 'extension');
const manifest = JSON.parse(readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
const dist = path.join(root, 'dist');
const out = path.join(dist, `jobfill-${manifest.version}.zip`);

mkdirSync(dist, { recursive: true });
if (existsSync(out)) rmSync(out);

// bsdtar (built into Windows 10+, macOS and most Linux) writes a zip with forward-slash paths,
// which the Chrome Web Store requires. Test pages in samples/ are left out of the release.
const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
const SKIP = new Set(['samples', '.DS_Store', 'Thumbs.db']);
const entries = readdirSync(ext).filter((name) => !SKIP.has(name)); // named one by one: no "./" prefix in the zip
execFileSync(tar, ['-a', '-c', '-f', out, '--exclude', '.DS_Store', '--exclude', 'Thumbs.db', '-C', ext, ...entries], { stdio: 'inherit' });

const kb = Math.round(statSync(out).size / 1024);
console.log(`Built ${path.relative(root, out)} (${kb} KB, version ${manifest.version})`);
