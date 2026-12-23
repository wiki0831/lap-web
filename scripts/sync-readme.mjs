// Copies the start-screen steps from index.html into README.md, so the steps
// live in one place. index.html is the source; the README block between the
// usage markers is generated.
//   node scripts/sync-readme.mjs          rewrite README.md
//   node scripts/sync-readme.mjs --check  exit 1 if README.md is out of date
import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const html = readFileSync(new URL('index.html', root), 'utf8');
const readmeUrl = new URL('README.md', root);
const readme = readFileSync(readmeUrl, 'utf8');

const list = html.match(/<section id="empty"[\s\S]*?<ol[^>]*>([\s\S]*?)<\/ol>/)?.[1];
if (!list) throw new Error('No <ol> in the #empty section of index.html');

const decode = (s) =>
  s
    .replace(/<strong>([\s\S]*?)<\/strong>\s*/g, '**$1** — ')
    .replace(/<\/span>/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

const steps = [...list.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m, i) => `${i + 1}. ${decode(m[1])}`);

const block = /(<!-- usage:start[^>]*-->\n)[\s\S]*?(<!-- usage:end -->)/;
if (!block.test(readme)) throw new Error('README.md has no usage:start / usage:end markers');
const next = readme.replace(block, `$1${steps.join('\n')}\n$2`);

if (process.argv.includes('--check')) {
  if (next !== readme) {
    console.error('README.md usage steps are out of date with index.html. Run: npm run readme');
    process.exit(1);
  }
} else if (next !== readme) {
  writeFileSync(readmeUrl, next);
  console.log('README.md usage steps updated from index.html');
}
