// Copies web/src/** to web/dist/, replacing brand placeholders with values from brand.config.json.
//   node web/build.mjs            (from pai-duay-gan/)
// Placeholders: {{BRAND_TH}} {{BRAND_EN}} {{LINE_ID}} {{LINE_URL}} {{WEBSITE}} {{BOOKING_PREFIX}}
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, rmSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, 'src');
const DIST = path.join(HERE, 'dist');
const TEXT = new Set(['.html', '.js', '.mjs', '.css', '.txt', '.json', '.svg', '.xml', '.webmanifest']);

export function loadBrand(file = path.join(HERE, '..', 'brand.config.json')) {
  const b = JSON.parse(readFileSync(file, 'utf8'));
  for (const k of ['brandTh', 'brandEn', 'lineId']) if (!b[k]) throw new Error(`brand.config.json: ${k} is required`);
  b.lineUrl ||= 'https://line.me/R/ti/p/' + encodeURIComponent(b.lineId);
  b.website ||= '';
  b.bookingPrefix ||= 'WJ';
  if (!/^[A-Z]{1,5}$/.test(b.bookingPrefix)) throw new Error('brand.config.json: bookingPrefix must be 1-5 capital letters');
  return b;
}

export function fill(text, b) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return text
    .replaceAll('{{BRAND_TH}}', esc(b.brandTh)).replaceAll('{{BRAND_EN}}', esc(b.brandEn))
    .replaceAll('{{LINE_ID}}', esc(b.lineId)).replaceAll('{{LINE_URL}}', esc(b.lineUrl))
    .replaceAll('{{WEBSITE}}', esc(b.website)).replaceAll('{{BOOKING_PREFIX}}', esc(b.bookingPrefix));
}

export function build({ src = SRC, dist = DIST, brand = loadBrand() } = {}) {
  rmSync(dist, { recursive: true, force: true });
  let n = 0;
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const from = path.join(dir, name);
      const to = path.join(dist, path.relative(src, from));
      if (statSync(from).isDirectory()) { walk(from); continue; }
      mkdirSync(path.dirname(to), { recursive: true });
      if (TEXT.has(path.extname(name).toLowerCase())) writeFileSync(to, fill(readFileSync(from, 'utf8'), brand));
      else copyFileSync(from, to);
      n++;
    }
  };
  walk(src);
  return n;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const n = build();
  const left = [];
  const scan = (dir) => { for (const f of readdirSync(dir)) { const p = path.join(dir, f); if (statSync(p).isDirectory()) scan(p); else if (TEXT.has(path.extname(f)) && /\{\{(BRAND_TH|BRAND_EN|LINE_ID|LINE_URL|WEBSITE|BOOKING_PREFIX)\}\}/.test(readFileSync(p, 'utf8'))) left.push(p); } };
  scan(DIST);
  if (left.length) { console.error('placeholders left in', left); process.exit(1); }
  console.log(`web/dist: ${n} files built`);
}
