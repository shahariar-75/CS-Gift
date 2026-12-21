import fs from 'node:fs';

let lastStampBase = '';
let stampCounter = 0;
let writeSeq = 0;

export function stamp() {
  const base = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  if (base === lastStampBase) {
    stampCounter += 1;
    return `${base}-${stampCounter}`;
  }
  lastStampBase = base;
  stampCounter = 0;
  return base;
}

export const ensureDir = (d) => fs.mkdirSync(d, { recursive: true });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const rand = (min, max) => Math.floor(min + Math.random() * (max - min + 1));
export const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));

export function writeJson(f, v) {
  const payload = JSON.stringify(v, null, 2);
  const tmp = `${f}.tmp-${process.pid}-${++writeSeq}`;
  try {
    fs.writeFileSync(tmp, payload);
    fs.renameSync(tmp, f);
  } catch {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    fs.writeFileSync(f, payload);
  }
}

export function camel(s) {
  const words = String(s || 'field')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .toLowerCase()
    .split(' ')
    .filter(Boolean)
    .slice(0, 5);
  if (!words.length) return 'field';
  const out = words[0] + words.slice(1).map((w) => w[0].toUpperCase() + w.slice(1)).join('');
  return /^\d/.test(out) ? 'f' + out : out;
}
