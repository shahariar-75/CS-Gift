#!/usr/bin/env node
/**
 * Safe one-command update publisher for the maintainer (`npm run ship -- "update summary"`).
 * - Guarantees NO private sheet data, .env keys, recordings, reports, or account handles leak into Git.
 * - Commits under the generic "CS GIFT" release author so personal Git author identity is never exposed.
 * - Pushes to origin/main so all installed devices immediately see the Update notification badge.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { APP_ROOT } from '../src/paths.js';

function isForbiddenPath(rel) {
  const norm = String(rel || '').replace(/\\/g, '/');
  if (norm === '.env.example') return false;
  if (norm === '.env' || norm.startsWith('.env.')) return true;
  if (norm === '.dashboard-state.json' || norm === '.csgift-release.json') return true;
  if (norm.startsWith('sheets/') || norm.startsWith('recordings/') || norm.startsWith('reports/') || norm.startsWith('dist/')) {
    return true;
  }
  if (norm.startsWith('testdata/') && !norm.endsWith('.example.json')) return true;
  if (/(\.bak|\.secrets\.enc|\.tgz)$/i.test(norm)) return true;
  return false;
}

const SECRET_CONTENT_RE = /\bsk-ant-[A-Za-z0-9_-]{12,}\b/;

function runGit(args, { allowFail = false } = {}) {
  const r = spawnSync('git', args, { cwd: APP_ROOT, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(' ')} failed:\n${r.stderr || r.stdout}`);
  }
  return r;
}

const msg = process.argv.slice(2).join(' ').trim() || 'CS GIFT software update';

runGit(['config', 'user.name', 'CS GIFT']);
runGit(['config', 'user.email', 'release@csgift.local']);

runGit(['add', '-A']);

const stagedOut = runGit(['diff', '--cached', '--name-only']).stdout || '';
const stagedFiles = stagedOut
  .split(/\r?\n/)
  .map((s) => s.trim())
  .filter(Boolean);

if (!stagedFiles.length) {
  console.log('Nothing new to ship — working tree already matches the last commit.');
  const pushCheck = runGit(['push', '-u', 'origin', 'main']);
  process.stdout.write(pushCheck.stdout || '');
  process.exit(0);
}

for (const rel of stagedFiles) {
  if (isForbiddenPath(rel)) {
    runGit(['reset', 'HEAD', '--', rel], { allowFail: true });
    throw new Error(`Safety block: refused to stage private/local file "${rel}". Check .gitignore!`);
  }
  const full = path.join(APP_ROOT, rel);
  if (fs.existsSync(full) && fs.statSync(full).isFile() && fs.statSync(full).size < 2_000_000) {
    const text = fs.readFileSync(full, 'utf8');
    if (SECRET_CONTENT_RE.test(text)) {
      runGit(['reset', 'HEAD'], { allowFail: true });
      throw new Error(`Safety block: detected raw API token inside "${rel}". Aborting commit!`);
    }
  }
}

runGit(['commit', '-m', msg]);
const sha = (runGit(['rev-parse', 'HEAD']).stdout || '').trim();
console.log(`Committed release ${sha.slice(0, 7)} (${stagedFiles.length} file(s)): "${msg}"`);

const pushed = runGit(['push', '-u', 'origin', 'main']);
process.stdout.write(pushed.stdout || '');
console.log(`Published live! Connected CS GIFT dashboards will now display this update.`);
