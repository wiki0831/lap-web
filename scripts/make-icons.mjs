// Renders public/icon.svg to the PNG icons iOS and the web manifest need.
// Uses headless Chrome; run with `npm run icons` after editing the SVG.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CHROME =
  process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const publicDir = resolve(import.meta.dirname, '../public');

// iOS and maskable icons are cropped by the OS, so render full-bleed (no rounded corners).
const svg = readFileSync(join(publicDir, 'icon.svg'), 'utf8').replace(/ rx="\d+"/, '');
const work = mkdtempSync(join(tmpdir(), 'icons-'));

for (const [name, size] of [
  ['apple-touch-icon.png', 180],
  ['icon-192.png', 192],
  ['icon-512.png', 512],
]) {
  const html = join(work, `${size}.html`);
  writeFileSync(
    html,
    `<html><body style="margin:0"><div style="width:${size}px;height:${size}px">${svg.replace(
      '<svg ',
      `<svg width="${size}" height="${size}" `,
    )}</div></body></html>`,
  );
  execFileSync(CHROME, [
    '--headless',
    '--disable-gpu',
    '--hide-scrollbars',
    `--window-size=${size},${size}`,
    `--screenshot=${join(publicDir, name)}`,
    `file://${html}`,
  ], { stdio: 'ignore' });
  console.log(`wrote public/${name}`);
}
