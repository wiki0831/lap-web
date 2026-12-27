// Writes public/THIRD_PARTY_LICENSES.txt: the licenses of the packages bundled into the
// site (production dependencies, plus the Workbox runtime of the service worker), whose
// notices the minified bundles no longer carry. Runs before every build.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('../', import.meta.url).pathname;
const read = (path) => readFileSync(path, 'utf8').trim();

const dirs = execFileSync('npm', ['ls', '--omit=dev', '--all', '--parseable'], { cwd: root, encoding: 'utf8' })
  .split('\n')
  .slice(1) // lap-web itself
  .filter(Boolean)
  .concat(readdirSync(join(root, 'node_modules')).filter((n) => /^workbox-(?!build)/.test(n)).map((n) => join(root, 'node_modules', n)));

// Packages without a license file: their notice, and the license text.
const MISSING = {
  lerc: `Copyright 2015-2021 Esri.\n\n${read(join(root, 'node_modules/pdfjs-dist/LICENSE'))}`,
  'murmurhash-js': `Copyright (c) 2011 Gary Court.\n\n${read(join(root, 'LICENSE')).replace(/^.*?Permission/s, 'Permission')}`,
};

const entries = new Map();
for (const dir of dirs) {
  if (!existsSync(join(dir, 'package.json'))) continue;
  const { name, version, license } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (name.startsWith('@napi-rs/')) continue; // pdf.js's Node-only canvas
  const files = readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice)(\.(md|txt))?$/i.test(f));
  const text = files.map((f) => read(join(dir, f))).join('\n\n') || MISSING[name] || `License: ${license}`;
  entries.set(`${name}@${version}`, `${name}@${version} (${license})\n\n${text}`);
}

const body = [...entries.keys()].sort().map((k) => entries.get(k)).join(`\n\n${'-'.repeat(78)}\n\n`);
writeFileSync(join(root, 'public/THIRD_PARTY_LICENSES.txt'), `Open-source packages included in LAP, with their licenses.\n\n${body}\n`);
console.log(`licenses: ${entries.size} packages → public/THIRD_PARTY_LICENSES.txt`);
