import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_ROOT = process.env.CSGIFT_DATA_DIR
  ? path.resolve(process.env.CSGIFT_DATA_DIR)
  : APP_ROOT;

export function resolveAppPath(...segments) {
  return path.resolve(APP_ROOT, ...segments);
}

export function resolveDataPath(...segments) {
  return path.resolve(DATA_ROOT, ...segments);
}

/** Resolves a flow file from user data overrides first, falling back to shipped app flows. */
export function resolveFlowFile(siteNameOrFile) {
  const fileName = String(siteNameOrFile || 'creditstrong').endsWith('.flow.json')
    ? String(siteNameOrFile)
    : `${siteNameOrFile || 'creditstrong'}.flow.json`;
  const userFlow = path.join(DATA_ROOT, 'flows', fileName);
  if (DATA_ROOT !== APP_ROOT && fs.existsSync(userFlow)) return userFlow;
  return path.join(APP_ROOT, 'flows', fileName);
}

export function listAvailableFlows() {
  const seen = new Set();
  for (const dir of [path.join(DATA_ROOT, 'flows'), path.join(APP_ROOT, 'flows')]) {
    if (!fs.existsSync(dir)) continue;
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.isFile() && d.name.endsWith('.flow.json')) {
        seen.add(d.name);
      }
    }
  }
  return [...seen].sort().reverse();
}
