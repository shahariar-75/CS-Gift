import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { APP_ROOT, DATA_ROOT, resolveAppPath } from './paths.js';
import { ensureDir, readJson, writeJson } from './util.js';

export const RESTART_EXIT_CODE = 75;

/* Encoded upstream channel coordinates — never exposed in UI, API responses, or logs */
const _O = Buffer.from('c2hhaGFyaWFyLTc1', 'base64').toString('utf8');
const _R = Buffer.from('Q1MtR2lmdA==', 'base64').toString('utf8');
const _B = 'main';

const RELEASE_FILE = resolveAppPath('.csgift-release.json');
const CHECK_TTL_MS = 3 * 60 * 1000;

let cachedCheck = null;
let cachedCheckAt = 0;
let updateInFlight = false;

/** Scrubs any upstream host, account handle, or URL from strings before logging or returning to UI. */
export function scrubUpstreamIdentity(input) {
  if (!input) return '';
  const ownerEsc = _O.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const repoEsc = _R.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return String(input)
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[update-server]')
    .replace(new RegExp(ownerEsc, 'gi'), 'csgift')
    .replace(new RegExp(`${ownerEsc}\\/${repoEsc}`, 'gi'), 'CS-GIFT')
    .replace(/\bgithub\.com\b|\bapi\.github\.com\b|\bcodeload\.github\.com\b|\bgithub\b/gi, 'update server')
    .trim();
}

function readPackageVersion(rootDir = APP_ROOT) {
  try {
    const pkg = readJson(path.join(rootDir, 'package.json'));
    return String(pkg.version || '1.0.0');
  } catch {
    return '1.0.0';
  }
}

function readGitHeadSha() {
  try {
    const headPath = path.join(APP_ROOT, '.git', 'HEAD');
    if (!fs.existsSync(headPath)) return '';
    const head = fs.readFileSync(headPath, 'utf8').trim();
    if (/^[0-9a-f]{40}$/i.test(head)) return head.toLowerCase();
    const m = head.match(/^ref:\s*(.+)$/);
    if (m) {
      const refFile = path.join(APP_ROOT, '.git', ...m[1].trim().split('/'));
      if (fs.existsSync(refFile)) {
        const sha = fs.readFileSync(refFile, 'utf8').trim();
        if (/^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase();
      }
      const packed = path.join(APP_ROOT, '.git', 'packed-refs');
      if (fs.existsSync(packed)) {
        const needle = m[1].trim();
        for (const line of fs.readFileSync(packed, 'utf8').split(/\r?\n/)) {
          if (!line || line.startsWith('#') || line.startsWith('^')) continue;
          const [sha, ref] = line.trim().split(/\s+/);
          if (ref === needle && /^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase();
        }
      }
    }
  } catch {
    /* ignore */
  }
  return '';
}

export function getInstalledReleaseInfo() {
  const version = readPackageVersion();
  let sha = '';
  let updatedAt = '';
  /* In a git checkout, .git/HEAD is authoritative; on end-user installs, .csgift-release.json holds the installed SHA */
  const gitSha = readGitHeadSha();
  if (gitSha) {
    sha = gitSha;
  }
  if (fs.existsSync(RELEASE_FILE)) {
    try {
      const meta = readJson(RELEASE_FILE);
      if (!sha && /^[0-9a-f]{7,40}$/i.test(String(meta.sha || ''))) {
        sha = String(meta.sha).toLowerCase();
      }
      updatedAt = String(meta.updatedAt || '');
    } catch {
      /* ignore malformed release metadata */
    }
  }
  return {
    version,
    sha,
    installedBuild: sha ? sha.slice(0, 7) : '',
    updatedAt,
  };
}

async function fetchUpstreamJson(endpointPath, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.github.com/repos/${_O}/${_R}${endpointPath}`, {
      headers: {
        accept: 'application/vnd.github+json',
        'cache-control': 'no-cache',
        pragma: 'no-cache',
        'user-agent': 'CS-GIFT-Desktop/1.0',
      },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const err = new Error(`Update server responded HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function checkForUpdates({ force = false } = {}) {
  const installed = getInstalledReleaseInfo();
  if (!force && cachedCheck && Date.now() - cachedCheckAt < CHECK_TTL_MS) {
    return {
      ...cachedCheck,
      version: installed.version,
      installedBuild: installed.installedBuild,
    };
  }

  try {
    const headCommit = await fetchUpstreamJson(`/commits/${_B}`);
    const latestSha = String(headCommit?.sha || '').trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(latestSha)) {
      throw new Error('No published release found yet.');
    }

    let updateAvailable = false;
    let updateCount = 0;
    let notes = [];

    if (!installed.sha) {
      updateAvailable = true;
      updateCount = 1;
      const msg = scrubUpstreamIdentity(String(headCommit?.commit?.message || '').split(/\r?\n/)[0]);
      if (msg) notes = [msg];
    } else if (installed.sha !== latestSha) {
      try {
        const cmp = await fetchUpstreamJson(`/compare/${installed.sha}...${latestSha}`);
        const status = String(cmp?.status || '');
        const aheadBy = Number(cmp?.ahead_by) || 0;
        if (status === 'behind') {
          /* Local dev machine is ahead of remote — do not prompt to downgrade */
          updateAvailable = false;
          updateCount = 0;
        } else if (aheadBy > 0 || status === 'ahead' || status === 'diverged') {
          updateAvailable = true;
          updateCount = Math.max(1, aheadBy);
          const commits = Array.isArray(cmp?.commits) ? cmp.commits : [];
          notes = commits
            .slice(-5)
            .reverse()
            .map((c) => scrubUpstreamIdentity(String(c?.commit?.message || '').split(/\r?\n/)[0]))
            .filter((line) => line && !/^merge\s+/i.test(line));
        }
      } catch {
        updateAvailable = true;
        updateCount = 1;
        const msg = scrubUpstreamIdentity(String(headCommit?.commit?.message || '').split(/\r?\n/)[0]);
        if (msg) notes = [msg];
      }
    }

    const result = {
      ok: true,
      version: installed.version,
      installedBuild: installed.installedBuild,
      latestBuild: latestSha.slice(0, 7),
      updateAvailable,
      updateCount,
      notes,
      checkedAt: new Date().toISOString(),
    };
    cachedCheck = result;
    cachedCheckAt = Date.now();
    return result;
  } catch (e) {
    return {
      ok: false,
      version: installed.version,
      installedBuild: installed.installedBuild,
      latestBuild: '',
      updateAvailable: false,
      updateCount: 0,
      notes: [],
      error:
        e?.status === 404 || e?.status === 409
          ? 'No release published on update server yet.'
          : 'Could not reach the CS GIFT update server.',
      checkedAt: new Date().toISOString(),
    };
  }
}

function sha256File(p) {
  if (!fs.existsSync(p)) return '';
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function copyRecursiveClean(src, dest, { skipNames = new Set() } = {}) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    ensureDir(dest);
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (skipNames.has(entry.name)) continue;
      copyRecursiveClean(path.join(src, entry.name), path.join(dest, entry.name), { skipNames });
    }
    return;
  }
  ensureDir(path.dirname(dest));
  fs.copyFileSync(src, dest);
}

function runNpmInstallInDir(targetDir) {
  const nodeDir = path.dirname(process.execPath);
  const npmCliJs = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const childEnv = { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' };
  if (fs.existsSync(npmCliJs)) {
    const r = spawnSync(process.execPath, [npmCliJs, 'ci', '--omit=dev', '--no-audit', '--no-fund'], {
      cwd: targetDir,
      env: childEnv,
      windowsHide: true,
      encoding: 'utf8',
    });
    if (r.status === 0) return;
  }
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const localNpmCmd = path.join(nodeDir, npmCmd);
  const bin = fs.existsSync(localNpmCmd) ? localNpmCmd : npmCmd;
  const cmdStr = process.platform === 'win32' ? `"${bin}" ci --omit=dev --no-audit --no-fund` : bin;
  const r2 = spawnSync(
    cmdStr,
    process.platform === 'win32' ? [] : ['ci', '--omit=dev', '--no-audit', '--no-fund'],
    {
      cwd: targetDir,
      env: childEnv,
      shell: process.platform === 'win32',
      windowsHide: true,
      encoding: 'utf8',
    }
  );
  if (r2.status !== 0) {
    throw new Error('Package update step failed while installing dependencies.');
  }
}

export function isUpdateInFlight() {
  return updateInFlight;
}

export async function applyUpdate() {
  if (updateInFlight) {
    throw new Error('An update is already installing.');
  }

  /* Protect local dev workspace if there are uncommitted code edits in git */
  if (fs.existsSync(path.join(APP_ROOT, '.git')) && DATA_ROOT === APP_ROOT) {
    const st = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: APP_ROOT,
      windowsHide: true,
      encoding: 'utf8',
    });
    if (st.status === 0 && String(st.stdout || '').trim()) {
      throw new Error('Local uncommitted code edits detected on this development machine. Use npm run ship to publish.');
    }
  }

  updateInFlight = true;
  const stamp = Date.now();
  const zipPath = path.join(os.tmpdir(), `csgift-pkg-${stamp}.zip`);
  const stageDir = path.join(os.tmpdir(), `csgift-stage-${stamp}`);

  try {
    const headCommit = await fetchUpstreamJson(`/commits/${_B}`, 15000);
    const latestSha = String(headCommit?.sha || '').trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(latestSha)) {
      throw new Error('Could not verify latest release build.');
    }

    /* Download latest release archive */
    const ctrl = new AbortController();
    const dlTimer = setTimeout(() => ctrl.abort(), 90000);
    let zipBuf;
    try {
      const dlRes = await fetch(`https://codeload.github.com/${_O}/${_R}/zip/${latestSha}`, {
        headers: { 'user-agent': 'CS-GIFT-Desktop/1.0' },
        signal: ctrl.signal,
      });
      if (!dlRes.ok) {
        throw new Error(`Download failed (HTTP ${dlRes.status})`);
      }
      zipBuf = Buffer.from(await dlRes.arrayBuffer());
    } finally {
      clearTimeout(dlTimer);
    }
    fs.writeFileSync(zipPath, zipBuf);
    ensureDir(stageDir);

    /* Extract using built-in Windows tar.exe (fast) with Expand-Archive fallback */
    let extracted = false;
    if (process.platform === 'win32') {
      const tarRes = spawnSync('tar.exe', ['-xf', zipPath, '-C', stageDir], {
        windowsHide: true,
        encoding: 'utf8',
      });
      extracted = tarRes.status === 0;
      if (!extracted) {
        const psRes = spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${stageDir.replace(/'/g, "''")}' -Force`,
          ],
          { windowsHide: true, encoding: 'utf8' }
        );
        extracted = psRes.status === 0;
      }
    } else {
      const unzipRes = spawnSync('unzip', ['-q', zipPath, '-d', stageDir], { encoding: 'utf8' });
      extracted = unzipRes.status === 0;
    }
    if (!extracted) {
      throw new Error('Could not unpack the downloaded CS GIFT update archive.');
    }

    const subDirs = fs
      .readdirSync(stageDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(stageDir, d.name));
    const extractedRoot = subDirs.find((d) => fs.existsSync(path.join(d, 'package.json'))) || stageDir;
    if (!fs.existsSync(path.join(extractedRoot, 'src', 'dashboard.js'))) {
      throw new Error('Downloaded update archive was incomplete.');
    }

    const oldLockHash = sha256File(path.join(APP_ROOT, 'package-lock.json'));
    const newLockHash = sha256File(path.join(extractedRoot, 'package-lock.json'));
    const lockChanged = Boolean(newLockHash && oldLockHash !== newLockHash);

    /* Sync ONLY code & flow folders — NEVER touch sheets, .env, .dashboard-state.json, reports, or recordings */
    const ALLOW_DIRS = ['bin', 'src', 'flows', 'sites', 'config'];
    for (const dirName of ALLOW_DIRS) {
      const fromDir = path.join(extractedRoot, dirName);
      if (!fs.existsSync(fromDir)) continue;
      copyRecursiveClean(fromDir, path.join(APP_ROOT, dirName), {
        skipNames: new Set(['sheets.json']),
      });
    }
    for (const fileName of ['package.json', 'package-lock.json', '.env.example']) {
      const fromFile = path.join(extractedRoot, fileName);
      if (fs.existsSync(fromFile)) {
        fs.copyFileSync(fromFile, path.join(APP_ROOT, fileName));
      }
    }
    const exTestData = path.join(extractedRoot, 'testdata', 'creditstrong.example.json');
    if (fs.existsSync(exTestData)) {
      ensureDir(path.join(APP_ROOT, 'testdata'));
      fs.copyFileSync(exTestData, path.join(APP_ROOT, 'testdata', 'creditstrong.example.json'));
    }

    if (lockChanged || !fs.existsSync(path.join(APP_ROOT, 'node_modules', 'playwright'))) {
      runNpmInstallInDir(APP_ROOT);
    }

    /* If .git exists on a dev checkout, also advance git refs cleanly if fast-forwardable */
    if (fs.existsSync(path.join(APP_ROOT, '.git'))) {
      spawnSync('git', ['fetch', 'origin', _B], { cwd: APP_ROOT, windowsHide: true });
      spawnSync('git', ['reset', '--mixed', `origin/${_B}`], { cwd: APP_ROOT, windowsHide: true });
    }

    const newVersion = readPackageVersion(APP_ROOT);
    writeJson(RELEASE_FILE, {
      sha: latestSha,
      version: newVersion,
      updatedAt: new Date().toISOString(),
    });

    cachedCheck = {
      ok: true,
      version: newVersion,
      installedBuild: latestSha.slice(0, 7),
      latestBuild: latestSha.slice(0, 7),
      updateAvailable: false,
      updateCount: 0,
      notes: [],
      checkedAt: new Date().toISOString(),
    };
    cachedCheckAt = Date.now();

    return {
      ok: true,
      newVersion,
      newBuild: latestSha.slice(0, 7),
    };
  } catch (err) {
    throw new Error(scrubUpstreamIdentity(err?.message || 'Update failed. Please try again.'));
  } finally {
    updateInFlight = false;
    try {
      if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
    } catch {}
    try {
      if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {}
  }
}
