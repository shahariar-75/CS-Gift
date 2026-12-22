import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { readJson, writeJson, ensureDir, sleep } from './util.js';
import { buildFlowFiles } from './build-flow.js';
import {
  listSheets,
  getSheet,
  createSheet,
  saveSheet,
  deleteSheet,
  rowToData,
  setRow,
  appendObject,
  ensureSheets,
  generatePassword,
  generatePasswordFromName,
  normalizeSignupData,
  validateSignupRow,
  rowReuseBlockReason,
  findRunnableRow,
  findRecoverableRow,
  noRunnableRowReason,
  cleanDuplicateSsnRows,
  markIneligibleStateRows,
  markDuplicateIdentityRows,
  markUnsupportedCardRows,
  listOpenCards,
  listCoolingCards,
  isWorkingCardWait5mEnabled,
  setWorkingCardWait5mEnabled,
  claimNextAccountRow,
  replaceOrClearDeadSignupEmail,
  hasBookedOpenCardsOutside,
  getBookingSnapshot,
  clearWorkerBookings,
  clearAllBookings,
  summarizeOpenRowPool,
  extractReferralUrl,
  findCardNumberForAccount,
  findMailboxPasswordForEmail,
  formatSuccessCountdownText,
  inferSheetCategory,
  listPaidAccountsForInbox,
  rememberMailboxCredential,
  resolveCardsSheetId,
  setActiveCardsSheet,
  setCardOutcomeListener,
  SUCCESS_SHEET_ID,
  CARDS_SHEET_ID,
} from './sheetstore.js';
import { getClaudeConfigStatus, isClaudeHelperEnabled, setClaudeHelperEnabled } from './ai-helper.js';
import {
  extractProxyShareAppKey,
  getApiKeysMaskedStatus,
  loadDotEnv,
  mailboxCredentials,
  resolveProxyShareSubAccountFromAppKey,
  updateEnvApiKeys,
} from './firstmail.js';
import {
  checkImapMailboxLive,
  getDirectImapLabel,
  inspectImapInboxMessages,
  isDirectImapAddress,
} from './rambler.js';
import { APP_ROOT, DATA_ROOT, listAvailableFlows, resolveDataPath, resolveFlowFile } from './paths.js';
import {
  getProxyProvider,
  getProxyProviderStatus,
  isManagedStickyProxy,
  normalizeProxyProvider,
  setProxyProvider,
} from './proxy.js';
import {
  RESTART_EXIT_CODE,
  applyUpdate,
  checkForUpdates,
  getInstalledReleaseInfo,
  isUpdateInFlight,
} from './updater.js';
import { run } from './runner.js';
import { DEFAULT_FAILED_PAYMENT_TRIALS, DEFAULT_PLAN_CARD_TRIALS, normalizeTrialLimit } from './checkout.js';
import { deleteAutomationProfile } from './browser.js';
import { getMostLoginKeyStatus, resetMostLoginCache } from './mostlogin.js';

loadDotEnv();
if (String(process.env.SFBOT_BROWSER || '').toLowerCase() === 'chrome') {
  delete process.env.SFBOT_BROWSER;
  console.warn('sfbot: SFBOT_BROWSER=chrome is ignored. Use ixBrowser or MostLogin.');
}

const require = createRequire(import.meta.url);
const STATE_FILE = resolveDataPath('.dashboard-state.json');

const VENDOR = {
  '/vendor/jspreadsheet.js': { file: 'jspreadsheet-ce/dist/index.js', type: 'text/javascript' },
  '/vendor/jspreadsheet.css': { file: 'jspreadsheet-ce/dist/jspreadsheet.css', type: 'text/css' },
  '/vendor/jsuites.js': { file: 'jsuites/dist/jsuites.js', type: 'text/javascript' },
  '/vendor/jsuites.css': { file: 'jsuites/dist/jsuites.css', type: 'text/css' },
};

let job = null;
let jobLog = '';
let lastReport = null;

function loadState() {
  try {
    return readJson(STATE_FILE);
  } catch {
    return {};
  }
}
function saveState(st) {
  writeJson(STATE_FILE, st);
}

function normalizeRunCardFingerprint(rawCard) {
  const digits = String(rawCard || '').replace(/\D/g, '');
  if (digits.length < 4) return '';
  return crypto.createHash('sha256').update(digits).digest('hex').slice(0, 16);
}

function collectAllCardTimingEntries() {
  const entries = [];
  const seenIds = new Set();
  const candidateIds = [];
  try {
    const activeId = resolveCardsSheetId();
    if (activeId) candidateIds.push(activeId);
  } catch {
    /* optional */
  }
  try {
    for (const meta of listSheets()) {
      if (meta && meta.id && (meta.category === 'cards' || inferSheetCategory(meta, meta.id) === 'cards')) {
        candidateIds.push(meta.id);
      }
    }
  } catch {
    /* optional */
  }
  for (const id of candidateIds) {
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    try {
      const sh = getSheet(id);
      if (sh && sh.cardTiming && typeof sh.cardTiming === 'object') {
        for (const [digits, info] of Object.entries(sh.cardTiming)) {
          entries.push([digits, info]);
        }
      }
    } catch {
      /* ignore unreadable sheet */
    }
  }
  return entries;
}

function seedRunPaidStatsFromSuccessSheet() {
  const emptyEntry = () => ({
    paid: 0,
    uniqueCards: 0,
    paidCards: 0,
    failedCards: 0,
    allCardHashes: [],
    paidCardHashes: [],
    startedAt: '',
    hasRun: false,
  });
  try {
    const sa = getSheet(SUCCESS_SHEET_ID);
    const cols = sa.columns || [];
    const crIdx = cols.indexOf('createdAt');
    const cardIdx = cols.indexOf('cardNumber');
    if (crIdx < 0 || !Array.isArray(sa.rows) || !sa.rows.length) {
      return { schemaVersion: 2, current: emptyEntry(), last: emptyEntry() };
    }

    const items = [];
    for (const r of sa.rows) {
      if (!Array.isArray(r)) continue;
      const iso = String(r[crIdx] || '').trim();
      const ms = iso ? new Date(iso).getTime() : NaN;
      if (Number.isNaN(ms)) continue;
      const fp = cardIdx >= 0 ? normalizeRunCardFingerprint(r[cardIdx]) : '';
      items.push({ ms, iso, fp });
    }
    if (!items.length) {
      return { schemaVersion: 2, current: emptyEntry(), last: emptyEntry() };
    }
    items.sort((a, b) => a.ms - b.ms);

    /* Group consecutive paid accounts separated by > 75 minutes into distinct historical run sessions */
    const sessions = [];
    const SESSION_GAP_MS = 75 * 60 * 1000;
    for (const item of items) {
      const prev = sessions[sessions.length - 1];
      if (!prev || item.ms - prev.lastMs > SESSION_GAP_MS) {
        const paidSet = new Set(item.fp ? [item.fp] : []);
        sessions.push({
          paid: 1,
          paidSet,
          allSet: new Set(paidSet),
          startedAt: item.iso,
          startMs: item.ms,
          lastMs: item.ms,
        });
      } else {
        prev.paid += 1;
        if (item.fp) {
          prev.paidSet.add(item.fp);
          prev.allSet.add(item.fp);
        }
        prev.lastMs = item.ms;
      }
    }

    /* Include failed/tried cards recorded in Payment Cards `cardTiming` during each session window */
    const timingEntries = collectAllCardTimingEntries();
    if (timingEntries.length) {
      for (let idx = 0; idx < sessions.length; idx++) {
        const sess = sessions[idx];
        const winStart = sess.startMs - 25 * 60 * 1000;
        const nextSess = sessions[idx + 1];
        const winEnd = nextSess ? nextSess.startMs - 5 * 60 * 1000 : sess.lastMs + 6 * 60 * 60 * 1000;
        for (const [digits, info] of timingEntries) {
          const triedAt = Number(info?.lastTriedAt) || 0;
          if (triedAt >= winStart && triedAt <= winEnd) {
            const fp = normalizeRunCardFingerprint(digits);
            if (fp) {
              sess.allSet.add(fp);
              if (/^(works?|paid)$/i.test(String(info?.lastOutcome || '').trim())) {
                sess.paidSet.add(fp);
              }
            }
          }
        }
      }
    }

    const toStored = (sess) => {
      if (!sess) return emptyEntry();
      const paidCardHashes = [...sess.paidSet];
      const allCardHashes = [...sess.allSet];
      const paidCards = paidCardHashes.length;
      const uniqueCards = allCardHashes.length;
      const failedCards = Math.max(0, uniqueCards - paidCards);
      return {
        paid: sess.paid,
        uniqueCards,
        paidCards,
        failedCards,
        allCardHashes,
        paidCardHashes,
        startedAt: sess.startedAt,
        hasRun: true,
      };
    };

    return {
      schemaVersion: 2,
      current: toStored(sessions[sessions.length - 1]),
      last: toStored(sessions.length >= 2 ? sessions[sessions.length - 2] : null),
    };
  } catch {
    return { schemaVersion: 2, current: emptyEntry(), last: emptyEntry() };
  }
}

function normalizeStoredRunBucket(raw) {
  const b = raw && typeof raw === 'object' ? raw : {};
  const isLegacyV1 =
    b.paidCards === undefined &&
    b.failedCards === undefined &&
    !Array.isArray(b.paidCardHashes) &&
    !Array.isArray(b.allCardHashes);

  const paidHashes = Array.isArray(b.paidCardHashes)
    ? [...new Set(b.paidCardHashes.filter(Boolean))]
    : Array.isArray(b.cardHashes)
      ? [...new Set(b.cardHashes.filter(Boolean))]
      : [];
  const paidSet = new Set(paidHashes);
  const allSet = new Set([
    ...(Array.isArray(b.allCardHashes) ? b.allCardHashes.filter(Boolean) : []),
    ...paidHashes,
  ]);
  const allHashes = [...allSet];

  /* In legacy v1, `uniqueCards` only counted successful paid cards (failed cards were not tracked yet) */
  const paidCards = isLegacyV1
    ? Math.max(paidHashes.length, Math.max(0, Number(b.uniqueCards) || 0))
    : Math.max(paidHashes.length, Math.max(0, Number(b.paidCards) || 0));

  const failedFromHashes = allHashes.filter((h) => !paidSet.has(h)).length;
  const storedFailed =
    !isLegacyV1 && b.failedCards !== undefined && !Number.isNaN(Number(b.failedCards))
      ? Math.max(0, Number(b.failedCards))
      : !isLegacyV1
        ? Math.max(0, (Number(b.uniqueCards) || 0) - paidCards)
        : 0;
  const failedCards = Math.max(failedFromHashes, storedFailed);
  const uniqueCards = Math.max(allHashes.length, paidCards + failedCards, isLegacyV1 ? paidCards : Math.max(0, Number(b.uniqueCards) || 0));

  return {
    paid: Math.max(0, Number(b.paid) || 0),
    uniqueCards,
    paidCards,
    failedCards,
    allCardHashes: allHashes,
    paidCardHashes: paidHashes,
    startedAt: String(b.startedAt || ''),
    hasRun: Boolean(b.hasRun),
  };
}

function hydrateRunBucketFromSheetsWindow(rawBucket, winStartMs, winEndMs = Infinity) {
  const base = normalizeStoredRunBucket(rawBucket);
  if (!Number.isFinite(winStartMs) || winStartMs <= 0) {
    return base;
  }
  const upperMs = Number.isFinite(winEndMs) && winEndMs > winStartMs ? winEndMs : Infinity;
  const paidSet = new Set(base.paidCardHashes || []);
  const allSet = new Set([...(base.allCardHashes || []), ...paidSet]);
  let windowPaidAccounts = 0;

  try {
    const sa = getSheet(SUCCESS_SHEET_ID);
    const cols = sa.columns || [];
    const crIdx = cols.indexOf('createdAt');
    const cardIdx = cols.indexOf('cardNumber');
    const outIdx = cols.indexOf('outcome');
    if (crIdx >= 0 && Array.isArray(sa.rows)) {
      for (const r of sa.rows) {
        if (!Array.isArray(r)) continue;
        const ms = Date.parse(String(r[crIdx] || '').trim());
        if (!Number.isFinite(ms) || ms < winStartMs || ms >= upperMs) continue;
        const outcome = outIdx >= 0 ? String(r[outIdx] || '') : 'paid';
        if (/\bnot[\s-]+paid\b/i.test(outcome)) continue;
        windowPaidAccounts += 1;
        if (cardIdx >= 0) {
          const fp = normalizeRunCardFingerprint(r[cardIdx]);
          if (fp) {
            paidSet.add(fp);
            allSet.add(fp);
          }
        }
      }
    }
  } catch {
    /* optional successful-accounts */
  }

  for (const [digits, info] of collectAllCardTimingEntries()) {
    const triedAt = Number(info?.lastTriedAt) || 0;
    if (triedAt >= winStartMs && triedAt < upperMs) {
      const fp = normalizeRunCardFingerprint(digits);
      if (fp) {
        allSet.add(fp);
        if (/^(works?|paid)$/i.test(String(info?.lastOutcome || '').trim())) {
          paidSet.add(fp);
        }
      }
    }
  }

  const paidCardHashes = [...paidSet];
  const allCardHashes = [...allSet];
  const paidCards = Math.max(base.paidCards, paidCardHashes.length);
  const failedFromHashes = allCardHashes.filter((h) => !paidSet.has(h)).length;
  const failedCards = Math.max(base.failedCards, failedFromHashes);
  const uniqueCards = Math.max(allCardHashes.length, paidCards + failedCards);
  const paid = Math.max(base.paid, windowPaidAccounts);

  return {
    paid,
    uniqueCards,
    paidCards,
    failedCards,
    allCardHashes,
    paidCardHashes,
    startedAt: base.startedAt,
    hasRun: Boolean(base.hasRun || paid > 0 || uniqueCards > 0 || base.startedAt),
  };
}

function ensureRunPaidStats() {
  const st = loadState();
  if (
    st.runPaidStats &&
    typeof st.runPaidStats === 'object' &&
    (st.runPaidStats.current || st.runPaidStats.last)
  ) {
    const rawCur = st.runPaidStats.current || {};
    const rawLast = st.runPaidStats.last || {};
    const curStartMs = rawCur.startedAt ? Date.parse(rawCur.startedAt) : NaN;
    const lastStartMs = rawLast.startedAt ? Date.parse(rawLast.startedAt) : NaN;
    const lastEndMs = Number.isFinite(curStartMs) && curStartMs > 0 ? curStartMs : Infinity;

    const current = hydrateRunBucketFromSheetsWindow(rawCur, curStartMs, Infinity);
    const last = hydrateRunBucketFromSheetsWindow(rawLast, lastStartMs, lastEndMs);
    const hydrated = { schemaVersion: 2, current, last };

    const changed =
      st.runPaidStats.schemaVersion !== 2 ||
      (Number(rawCur.uniqueCards) || 0) !== current.uniqueCards ||
      (Number(rawCur.paidCards) || 0) !== current.paidCards ||
      (Number(rawCur.failedCards) || 0) !== current.failedCards ||
      (Number(rawLast.uniqueCards) || 0) !== last.uniqueCards ||
      (Number(rawLast.paidCards) || 0) !== last.paidCards ||
      (Number(rawLast.failedCards) || 0) !== last.failedCards;

    if (changed) {
      saveState({ ...st, runPaidStats: hydrated });
    }
    return hydrated;
  }
  const seeded = seedRunPaidStatsFromSuccessSheet();
  saveState({ ...st, runPaidStats: seeded });
  return seeded;
}

function rolloverRunPaidStatsOnNewRun(startedAtIso) {
  const st = loadState();
  const prev = ensureRunPaidStats();
  const nextLast = prev.current.hasRun
    ? {
        paid: prev.current.paid,
        uniqueCards: prev.current.uniqueCards,
        paidCards: prev.current.paidCards,
        failedCards: prev.current.failedCards,
        allCardHashes: [...(prev.current.allCardHashes || [])],
        paidCardHashes: [...(prev.current.paidCardHashes || [])],
        startedAt: prev.current.startedAt || '',
        hasRun: true,
      }
    : prev.last;
  const nextCurrent = {
    paid: 0,
    uniqueCards: 0,
    paidCards: 0,
    failedCards: 0,
    allCardHashes: [],
    paidCardHashes: [],
    startedAt: startedAtIso || new Date().toISOString(),
    hasRun: true,
  };
  const updated = { schemaVersion: 2, current: nextCurrent, last: nextLast };
  saveState({ ...st, runPaidStats: updated });
  return updated;
}

function recordCurrentRunCardAttempt(rawCardNumber, isPaid = false) {
  const fp = normalizeRunCardFingerprint(rawCardNumber);
  if (!fp) return;
  const st = loadState();
  const stats = ensureRunPaidStats();
  const allSet = new Set(stats.current.allCardHashes || []);
  const paidSet = new Set(stats.current.paidCardHashes || []);
  allSet.add(fp);
  if (isPaid) paidSet.add(fp);

  const allCardHashes = [...allSet];
  const paidCardHashes = [...paidSet];
  const paidCards = paidCardHashes.length;
  const uniqueCards = allCardHashes.length;
  const failedCards = allCardHashes.filter((h) => !paidSet.has(h)).length;

  stats.current = {
    ...stats.current,
    uniqueCards,
    paidCards,
    failedCards,
    allCardHashes,
    paidCardHashes,
    startedAt: stats.current.startedAt || job?.startedAt || new Date().toISOString(),
    hasRun: true,
  };
  saveState({ ...st, runPaidStats: stats });
}

function recordCurrentRunPaidAccount(rawCardNumber) {
  const st = loadState();
  const stats = ensureRunPaidStats();
  const allSet = new Set(stats.current.allCardHashes || []);
  const paidSet = new Set(stats.current.paidCardHashes || []);
  const fp = normalizeRunCardFingerprint(rawCardNumber);
  if (fp) {
    allSet.add(fp);
    paidSet.add(fp);
  }
  const allCardHashes = [...allSet];
  const paidCardHashes = [...paidSet];
  const paidCards = paidCardHashes.length;
  const uniqueCards = allCardHashes.length;
  const failedCards = allCardHashes.filter((h) => !paidSet.has(h)).length;

  stats.current = {
    paid: (Number(stats.current.paid) || 0) + 1,
    uniqueCards,
    paidCards,
    failedCards,
    allCardHashes,
    paidCardHashes,
    startedAt: stats.current.startedAt || job?.startedAt || new Date().toISOString(),
    hasRun: true,
  };
  saveState({ ...st, runPaidStats: stats });
  return stats;
}

function getPublicRunPaidStats() {
  const stats = ensureRunPaidStats();
  return {
    current: {
      paid: stats.current.paid,
      uniqueCards: stats.current.uniqueCards,
      paidCards: stats.current.paidCards,
      failedCards: stats.current.failedCards,
      startedAt: stats.current.startedAt,
      hasRun: stats.current.hasRun,
      isRunning: Boolean(job && (job.kind === 'run-dry' || job.kind === 'run-submit')),
    },
    last: {
      paid: stats.last.paid,
      uniqueCards: stats.last.uniqueCards,
      paidCards: stats.last.paidCards,
      failedCards: stats.last.failedCards,
      startedAt: stats.last.startedAt,
      hasRun: stats.last.hasRun,
    },
  };
}

function listDirs(dir, baseDir = DATA_ROOT) {
  const p = path.join(baseDir, dir);
  if (!fs.existsSync(p)) return [];
  return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort().reverse();
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  let body = '';
  for await (const c of req) body += c;
  return body ? JSON.parse(body) : {};
}

const HTML = fs.readFileSync(new URL('./dashboard-ui.html', import.meta.url), 'utf8');

export function startDashboard({ port = 3847, host = '0.0.0.0' } = {}) {
  ensureDir(resolveDataPath('flows'));
  ensureDir(resolveDataPath('testdata'));
  ensureDir(resolveDataPath('recordings'));
  ensureDir(resolveDataPath('sheets'));
  ensureSheets();
  /* Default is false (disabled) unless explicitly enabled in saved state */
  setWorkingCardWait5mEnabled(loadState().workingCardWait5m === true);
  /* Claude AI rescue helper is enabled by default unless explicitly turned off */
  setClaudeHelperEnabled(loadState().claudeHelperEnabled !== false);
  /* Restore active auto-proxy provider (LokiProxy or ProxyShare) */
  const savedProv = normalizeProxyProvider(loadState().proxyProvider || process.env.SFBOT_PROXY_PROVIDER);
  if (savedProv) setProxyProvider(savedProv);
  /* Track every card used (both working/paid and failed/declined) during an active bot run */
  setCardOutcomeListener(({ cardDigits, isPaid }) => {
    if (!job || (job.kind !== 'run-dry' && job.kind !== 'run-submit')) return;
    recordCurrentRunCardAttempt(cardDigits, Boolean(isPaid));
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type',
      });
      return res.end();
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const liveHtml = fs.readFileSync(new URL('./dashboard-ui.html', import.meta.url), 'utf8');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      return res.end(liveHtml);
    }
    if (VENDOR[url.pathname]) {
      const v = VENDOR[url.pathname];
      try {
        const buf = fs.readFileSync(require.resolve(v.file));
        res.writeHead(200, { 'content-type': v.type, 'cache-control': 'max-age=86400' });
        return res.end(buf);
      } catch {
        res.writeHead(404);
        return res.end('vendor asset missing — run npm install');
      }
    }
    if (url.pathname === '/api/status') {
      return json(res, 200, {
        browserBackend: 'ixbrowser-or-mostlogin',
        job: job
          ? {
              kind: job.kind,
              startedAt: job.startedAt,
              workers: job.workers || 1,
              activeWorkers: job.activeWorkers || 0,
              workerStates: job.workerStates || {},
            }
          : null,
        bookings: getBookingSnapshot(),
        claude: getClaudeConfigStatus(),
        proxy: getProxyProviderStatus(),
        apiKeys: getApiKeysMaskedStatus(getMostLoginKeyStatus()),
        release: getInstalledReleaseInfo(),
        updating: isUpdateInFlight(),
        runPaidStats: getPublicRunPaidStats(),
        log: jobLog.slice(-12000),
        lastReport,
        state: loadState(),
        flows: listAvailableFlows(),
        recordings: listDirs('recordings'),
        reports: listDirs('reports'),
        sheets: listSheets(),
      });
    }
    if (url.pathname === '/api/update/check' && req.method === 'GET') {
      const force = url.searchParams.get('force') === '1';
      const status = await checkForUpdates({ force });
      return json(res, 200, status);
    }
    if (url.pathname === '/api/update/apply' && req.method === 'POST') {
      if (job) {
        return json(res, 409, { error: 'Please stop active workers before installing an update.' });
      }
      if (isUpdateInFlight()) {
        return json(res, 409, { error: 'An update is already installing.' });
      }
      try {
        const result = await applyUpdate();
        json(res, 200, { ...result, restarting: true });
        setTimeout(() => {
          const finishRestart = () => {
            if (process.env.CSGIFT_SUPERVISED === '1') {
              process.exit(RESTART_EXIT_CODE);
            } else {
              try {
                const child = spawn(process.execPath, process.argv.slice(1), {
                  cwd: APP_ROOT,
                  env: process.env,
                  detached: true,
                  stdio: 'ignore',
                  windowsHide: true,
                });
                child.unref();
              } catch {
                /* supervisor or manual restart fallback */
              }
              process.exit(0);
            }
          };
          try {
            server.close(() => finishRestart());
            setTimeout(finishRestart, 900);
          } catch {
            finishRestart();
          }
        }, 350);
        return;
      } catch (e) {
        return json(res, 500, { error: e.message || 'Update failed.' });
      }
    }
    if (url.pathname === '/api/keys' && req.method === 'GET') {
      return json(res, 200, {
        apiKeys: getApiKeysMaskedStatus(getMostLoginKeyStatus({ forceRefresh: true })),
        claude: getClaudeConfigStatus(),
        proxy: getProxyProviderStatus(),
      });
    }
    if (url.pathname === '/api/keys' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        const payload = {};
        if (body.claudeKey !== undefined) payload.claudeKey = body.claudeKey;
        if (body.proxyProvider !== undefined) {
          const nextProv = setProxyProvider(body.proxyProvider);
          payload.proxyProvider = nextProv;
          saveState({ ...loadState(), proxyProvider: nextProv });
        }
        if (body.lokiUser !== undefined) payload.lokiUser = body.lokiUser;
        if (body.lokiPass !== undefined) payload.lokiPass = body.lokiPass;
        if (body.proxyShareUser !== undefined || body.proxySharePass !== undefined) {
          const appKey = extractProxyShareAppKey(body.proxyShareUser);
          if (appKey) {
            const resolved = await resolveProxyShareSubAccountFromAppKey(appKey);
            payload.proxyShareUser = resolved.proxyShareUser;
            payload.proxySharePass = resolved.proxySharePass;
          } else {
            if (body.proxyShareUser !== undefined) payload.proxyShareUser = body.proxyShareUser;
            if (body.proxySharePass !== undefined) payload.proxySharePass = body.proxySharePass;
          }
        }
        if (body.mostLoginUrl !== undefined) payload.mostLoginUrl = body.mostLoginUrl;
        if (body.mostLoginKey !== undefined) payload.mostLoginKey = body.mostLoginKey;
        resetMostLoginCache();
        const mlInfo = getMostLoginKeyStatus({ forceRefresh: true });
        const apiKeys = updateEnvApiKeys(payload, mlInfo);
        resetMostLoginCache();
        return json(res, 200, {
          ok: true,
          apiKeys,
          claude: getClaudeConfigStatus(),
          proxy: getProxyProviderStatus(),
        });
      } catch (e) {
        return json(res, 400, { error: e.message || 'Could not save API keys.' });
      }
    }
    if (url.pathname === '/api/sheets' && req.method === 'GET') {
      return json(res, 200, { sheets: listSheets() });
    }
    if (url.pathname === '/api/sheets/get' && req.method === 'GET') {
      try {
        return json(res, 200, getSheet(url.searchParams.get('id')));
      } catch (e) {
        return json(res, 404, { error: e.message });
      }
    }
    if (url.pathname === '/api/sheets/create' && req.method === 'POST') {
      const body = await readBody(req);
      if (job && String(body?.category || '').toLowerCase() === 'cards') {
        return json(res, 409, { error: 'Stop active workers before switching to a new Payment Cards sheet.' });
      }
      return json(res, 200, createSheet(body));
    }
    if (url.pathname === '/api/sheets/activate-cards' && req.method === 'POST') {
      if (job) {
        return json(res, 409, { error: 'Stop active workers before switching the active Payment Cards sheet.' });
      }
      const body = await readBody(req);
      try {
        return json(res, 200, setActiveCardsSheet(body.id));
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }
    if (url.pathname === '/api/sheets/save' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        return json(res, 200, saveSheet(body.id, body));
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }
    if (url.pathname === '/api/sheets/delete' && req.method === 'POST') {
      const body = await readBody(req);
      return json(res, 200, deleteSheet(body.id));
    }
    if (url.pathname === '/api/run' && req.method === 'POST') {
      if (job) return json(res, 409, { error: 'A job is already running' });
      const opts = await readBody(req);
      const site = opts.site || 'creditstrong';
      const flowPath = resolveFlowFile(site);
      const dataPath = resolveDataPath('testdata', `${site}.json`);
      if (!fs.existsSync(flowPath)) return json(res, 400, { error: `Missing flow: flows/${site}.flow.json — click Build flow first` });
      const startIndex = Number(opts.rowIndex) || 0;
      const targetSheet = opts.sheetId
        ? (() => {
            try {
              return getSheet(opts.sheetId);
            } catch {
              return null;
            }
          })()
        : null;
      if (!targetSheet || inferSheetCategory(targetSheet, opts.sheetId) !== 'accounts') {
        return json(res, 400, {
          error: 'Select an accounts signup sheet and row first (Payment Cards and Successful Accounts sheets cannot be run as signup targets).',
        });
      }
      if (!findRecoverableRow(opts.sheetId, [], startIndex) && !findRunnableRow(opts.sheetId, startIndex)) {
        markDuplicateIdentityRows(opts.sheetId);
        return json(res, 400, { error: noRunnableRowReason(opts.sheetId, startIndex) });
      }
      const browser = opts.browser === 'mostlogin' ? 'mostlogin' : 'ixbrowser';
      const browserName = browser === 'mostlogin' ? 'MostLogin' : 'ixBrowser';
      const planCardTrials = normalizeTrialLimit(opts.planCardTrials, DEFAULT_PLAN_CARD_TRIALS);
      const failedPaymentTrials = normalizeTrialLimit(opts.failedPaymentTrials, DEFAULT_FAILED_PAYMENT_TRIALS);
      const workerCount = Math.max(1, Math.min(15, Math.floor(Number(opts.concurrentWorkers) || 1)));
      if (opts.workingCardWait5m !== undefined) {
        const wait5m = Boolean(opts.workingCardWait5m);
        setWorkingCardWait5mEnabled(wait5m);
        saveState({ ...loadState(), workingCardWait5m: wait5m });
      }
      if (opts.claudeHelperEnabled !== undefined) {
        const aiOn = Boolean(opts.claudeHelperEnabled);
        setClaudeHelperEnabled(aiOn);
        saveState({ ...loadState(), claudeHelperEnabled: aiOn });
      }
      if (opts.proxyProvider !== undefined) {
        const nextProv = setProxyProvider(opts.proxyProvider);
        updateEnvApiKeys({ proxyProvider: nextProv });
        saveState({ ...loadState(), proxyProvider: nextProv });
      }
      job = {
        kind: opts.submit ? 'run-submit' : 'run-dry',
        startedAt: new Date().toISOString(),
        stopRequested: false,
        workers: workerCount,
        activeWorkers: 0,
        workerStates: {},
        interrupts: new Map(),
      };
      rolloverRunPaidStatsOnNewRun(job.startedAt);
      jobLog = '';
      const appendJobLog = (text) => {
        jobLog += text;
        if (jobLog.length > 200_000) jobLog = jobLog.slice(-120_000);
        try {
          process.stdout.write(text);
        } catch {
          /* ignore stdout pipe error */
        }
      };
      runJob(async () => {
        clearAllBookings();
        const workerSummary = workerCount > 1 ? `${workerCount} concurrent workers` : '1 worker';
        const claudeCfg = getClaudeConfigStatus();
        const claudeNote = claudeCfg.configured && claudeCfg.enabled ? 'ON' : 'OFF';
        const proxyLabel = getProxyProvider() === 'proxyshare' ? 'ProxyShare' : 'LokiProxy';
        appendJobLog(
          `Running ${site} (${opts.submit ? 'submit' : 'dry run'}) with ${browserName} (${workerSummary}). Starting at row ${startIndex + 1} and continuing through every open row. Card trials: up to ${planCardTrials} on plan page, up to ${failedPaymentTrials} after failed payment. Auto-proxy: ${proxyLabel}. Claude AI rescue: ${claudeNote}.\n`
        );
        const dedup = cleanDuplicateSsnRows(opts.sheetId);
        if (dedup.totalCleanedSsns > 0) {
          const parts = [];
          if (dedup.removedSsnRows > 0) parts.push(`${dedup.removedSsnRows} duplicate SSN(s)`);
          if (dedup.removedPoBoxRows > 0) parts.push(`${dedup.removedPoBoxRows} PO Box SSN(s)`);
          appendJobLog(
            `Cleaned ${parts.join(' and ')} from sheet while keeping all ${dedup.unusedEmailsKept} unused email(s) intact.\n`
          );
        }
        if (dedup.filledPhones > 0) {
          appendJobLog(`Auto-filled ${dedup.filledPhones} missing phone number(s) from sheet phone prefixes.\n`);
        }
        for (const blocked of markIneligibleStateRows(opts.sheetId)) {
          if (blocked.profileId) await deleteAutomationProfile(blocked.profileId, browser);
          appendJobLog(
            blocked.emailPreserved
              ? `Removed ineligible ${blocked.state} SSN info (${blocked.name}) and preserved its unused email.\n`
              : `Row ${blocked.rowIndex + 1} (${blocked.name}) is in ${blocked.state}. Credit Strong does not accept Wisconsin or Vermont.\n`
          );
        }
        for (const dup of markDuplicateIdentityRows(opts.sheetId)) {
          const refNote = dup.earlierRow > 0 ? `earlier row ${dup.earlierRow} (${dup.earlierStatus})` : 'Successful accounts';
          appendJobLog(`Row ${dup.rowIndex + 1} (${dup.name}) matches ${refNote}. Marked ${dup.label}.\n`);
        }
        for (const badCard of markUnsupportedCardRows()) {
          appendJobLog(
            `Card row ${badCard.rowIndex + 1} (ending ${badCard.last4}) skipped and marked "${badCard.reason}" (Credit Strong debit form requires 16-digit card + 3-digit CVV).\n`
          );
        }

        const pool = summarizeOpenRowPool(opts.sheetId, startIndex);
        appendJobLog(
          `Queue check: ${pool.recoverable} saved approved profile(s) to resume + ${pool.runnableNew} open new row(s) ready (${pool.recoverable + pool.runnableNew} claimable across ${workerCount} worker(s)).\n`
        );
        if (pool.duplicateIdentity > 0 || pool.incompleteFields > 0) {
          const notes = [];
          if (pool.duplicateIdentity > 0) {
            notes.push(`${pool.duplicateIdentity} open-looking row(s) skipped because SSN/email was already used earlier`);
          }
          if (pool.incompleteFields > 0) {
            notes.push(`${pool.incompleteFields} row(s) waiting for person info (e.g. email-only rows)`);
          }
          appendJobLog(`Sheet note: ${notes.join('; ')}.\n`);
        }

        const deferredVerify = new Set();
        const deferredNeedsCard = new Set();
        let lastPoolCooldownLogKey = '';
        let stopAllWorkers = false;
        let totalRan = 0;
        let busyWorkers = 0;
        let nextAllowedLaunchAt = 0;

        const formatPoolCooldown = (ms) => {
          const sec = Math.max(1, Math.ceil(Number(ms || 0) / 1000));
          const m = Math.floor(sec / 60);
          const s = sec % 60;
          return m > 0 ? `${m}m ${s}s` : `${s}s`;
        };

        const waitLaunchSlot = async () => {
          const now = Date.now();
          const slot = Math.max(now, nextAllowedLaunchAt);
          nextAllowedLaunchAt = slot + 300;
          const waitMs = slot - now;
          if (waitMs > 0) {
            const staggerEnd = Date.now() + waitMs;
            while (Date.now() < staggerEnd) {
              if (job?.stopRequested || stopAllWorkers) return false;
              await sleep(100);
            }
          }
          return !(job?.stopRequested || stopAllWorkers);
        };

        const runWorker = async (workerNum) => {
          const workerId = `W${workerNum}`;
          const prefix = workerCount > 1 ? `[${workerId}] ` : '';
          const wlog = (line) => appendJobLog(`${prefix}${line}\n`);

          /* Claim the initial row synchronously before any await unless all remaining cards are cooling down */
          const onlyCoolingAtStart =
            !!opts.submit && listOpenCards().length === 0 && listCoolingCards().length > 0;
          let pendingClaim = onlyCoolingAtStart
            ? null
            : claimNextAccountRow(opts.sheetId, {
                workerId,
                startIndex,
                skipRecoverIndexes: [...deferredVerify],
              });
          if (pendingClaim) {
            busyWorkers += 1;
            if (job) {
              job.activeWorkers = busyWorkers;
              job.workerStates[workerId] = { row: pendingClaim.rowIndex + 1, status: 'starting' };
            }
          } else if (job) {
            job.workerStates[workerId] = { row: null, status: 'standby' };
          }

          try {
            while (!job?.stopRequested && !stopAllWorkers) {
              let currentClaim = pendingClaim;
              pendingClaim = null;

              if (!currentClaim) {
                /* If all immediately open cards are temporarily cooling down (5m/20m gap), wait with browsers closed before opening new rows */
                if (
                  opts.submit &&
                  listOpenCards().length === 0 &&
                  !hasBookedOpenCardsOutside() &&
                  listCoolingCards().length > 0
                ) {
                  const soonest = listCoolingCards()[0];
                  if (soonest) {
                    const logKey = `${soonest.rowIndex}:${soonest.cooldownUntil}`;
                    if (lastPoolCooldownLogKey !== logKey) {
                      lastPoolCooldownLogKey = logKey;
                      const gapDesc =
                        soonest.cooldownReason === '5m-after-work' ? '5-min working-card cooldown' : '20-min retry cooldown';
                      wlog(
                        `Waiting ${formatPoolCooldown(soonest.cooldownMsRemaining)} for card ending ${soonest.cardNumber.slice(-4)} (${gapDesc}) before opening next account…`
                      );
                    }
                    if (job) {
                      job.workerStates[workerId] = { row: null, status: 'cooldown-wait' };
                    }
                    const waitSliceEnd = Date.now() + Math.min(1000, soonest.cooldownMsRemaining + 100);
                    while (Date.now() < waitSliceEnd && !job?.stopRequested && !stopAllWorkers) {
                      await sleep(250);
                    }
                    if (listOpenCards().length > 0 && deferredNeedsCard.size > 0) {
                      for (const idx of deferredNeedsCard) deferredVerify.delete(idx);
                      deferredNeedsCard.clear();
                    }
                    continue;
                  }
                }

                if (listOpenCards().length > 0 && deferredNeedsCard.size > 0) {
                  for (const idx of deferredNeedsCard) deferredVerify.delete(idx);
                  deferredNeedsCard.clear();
                }

                currentClaim = claimNextAccountRow(opts.sheetId, {
                  workerId,
                  startIndex,
                  skipRecoverIndexes: [...deferredVerify],
                });
                if (currentClaim) {
                  busyWorkers += 1;
                  if (job) {
                    job.activeWorkers = busyWorkers;
                    job.workerStates[workerId] = { row: currentClaim.rowIndex + 1, status: 'starting' };
                  }
                }
              }

              if (!currentClaim) {
                /* Exit only when no sibling worker is still running; otherwise stay in the pool for newly added/autosaved rows */
                if (busyWorkers === 0) break;
                if (job) {
                  job.workerStates[workerId] = { row: null, status: 'standby' };
                }
                const pollEnd = Date.now() + 1000;
                while (Date.now() < pollEnd && !job?.stopRequested && !stopAllWorkers && busyWorkers > 0) {
                  await sleep(250);
                }
                continue;
              }

              const { rowIndex, data: sheetData, isRecover } = currentClaim;

              try {
                /* Pre-run IMAP live check (~1-3s) before launching browser / proxy / submitting SSN on new signups */
                if (!isRecover) {
                  let emailLiveOk = true;
                  for (;;) {
                    if (job?.stopRequested || stopAllWorkers) {
                      emailLiveOk = false;
                      break;
                    }
                    const mailCreds = mailboxCredentials(sheetData);
                    if (!isDirectImapAddress(mailCreds.email)) break;

                    const providerLabel = getDirectImapLabel(mailCreds.email);
                    if (job) {
                      job.workerStates[workerId] = { row: rowIndex + 1, status: 'checking-email' };
                    }
                    wlog(`Checking ${providerLabel} live status for <${mailCreds.email}> before launching browser…`);
                    const live = await checkImapMailboxLive({
                      email: mailCreds.email,
                      password: mailCreds.password,
                    });
                    if (live.ok) {
                      sheetData._imapLiveVerified = true;
                      wlog(`${providerLabel} live check OK for <${mailCreds.email}>.`);
                      break;
                    }

                    if (!live.permanent) {
                      wlog(
                        `${providerLabel} check timed out for <${mailCreds.email}> (${live.reason}). Skipping row ${rowIndex + 1} for this pass without removing email.`
                      );
                      deferredVerify.add(rowIndex);
                      emailLiveOk = false;
                      break;
                    }

                    const swap = replaceOrClearDeadSignupEmail(opts.sheetId, rowIndex, {
                      workerId,
                      expectedSsn: sheetData.ssn,
                    });
                    if (swap.swapped) {
                      for (const k of Object.keys(sheetData)) delete sheetData[k];
                      Object.assign(sheetData, swap.normalizedData);
                      const nextMail = mailboxCredentials(sheetData).email;
                      wlog(
                        `Email <${mailCreds.email}> failed ${providerLabel} check (${live.reason}). Replaced with free email <${nextMail}> from bottom row ${swap.spareRowIndex + 1} and continuing…`
                      );
                      continue;
                    }

                    wlog(
                      `Email <${mailCreds.email}> failed ${providerLabel} check (${live.reason}) and no free email is left at the bottom. Removed the bad email from row ${rowIndex + 1} (SSN kept intact) and moving on.`
                    );
                    emailLiveOk = false;
                    break;
                  }

                  if (!emailLiveOk) {
                    continue;
                  }
                }

                if (!(await waitLaunchSlot())) {
                  break;
                }
                if (job) {
                  job.workerStates[workerId] = { row: rowIndex + 1, status: 'running' };
                }
                if (isRecover) {
                  wlog(`Row ${rowIndex + 1} is already approved. Opening that profile to finish the email or the card.`);
                } else {
                  wlog(`Booked row ${rowIndex + 1} for ${sheetData.firstName || ''} ${sheetData.lastName || ''}.`.trim());
                }

                if (!String(sheetData.password || '').trim()) {
                  sheetData.password = generatePasswordFromName(sheetData.firstName, sheetData.lastName);
                  if (sheetData.password.length < 10) sheetData.password = generatePassword();
                  setRow(opts.sheetId, rowIndex, { password: sheetData.password });
                }

                const activeCreds = mailboxCredentials(sheetData);
                if (activeCreds.email && activeCreds.password) {
                  rememberMailboxCredential(activeCreds.email, activeCreds.password);
                }
                wlog(`Row ${rowIndex + 1}: ${sheetData.firstName || ''} ${sheetData.lastName || ''} <${sheetData.email || 'missing email'}>`);
                if (sheetData.proxy && !isManagedStickyProxy(sheetData.proxy)) {
                  wlog(`Proxy: ${String(sheetData.proxy).split(':').slice(0, 2).join(':')} (from sheet).`);
                }

                let summary;
                try {
                  summary = await run({
                    flowPath,
                    dataPath: fs.existsSync(dataPath) ? dataPath : undefined,
                    submit: !!opts.submit,
                    extendOnUnknown: false,
                    data: sheetData,
                    sheetContext: { sheetId: opts.sheetId, rowIndex },
                    browser,
                    planCardTrials,
                    failedPaymentTrials,
                    workerId,
                    unattended: true,
                    shouldStop: () => !!job?.stopRequested,
                    onInterrupt: (fn) => {
                      if (job?.interrupts instanceof Map) job.interrupts.set(workerId, fn);
                    },
                    onLog: (line) => {
                      wlog(line);
                    },
                  });
                } catch (err) {
                  wlog(`Row ${rowIndex + 1} closed or errored (${err.message}). Moving immediately to the next open account.`);
                  deferredVerify.add(rowIndex);
                  totalRan += 1;
                  continue;
                }

                totalRan += 1;
                lastReport = summary;

                if (summary.outcome === 'stopped') {
                  wlog('Stopped. Remaining open rows were not started.');
                  stopAllWorkers = true;
                  break;
                }
                if (summary.outcome === 'email-removed') {
                  continue;
                }
                if (summary.outcome === 'payment-failed') {
                  wlog(`Row ${rowIndex + 1} payment failed. Closed its browser and continuing independently.`);
                  deferredVerify.add(rowIndex);
                  continue;
                }
                if (summary.outcome === 'not-paid') {
                  wlog(
                    `Row ${rowIndex + 1} approved, but all card trials failed (${summary.outcomeLabel || 'card trials exhausted'}). Removed ${browserName} profile.`
                  );
                  if (isRecover) deferredVerify.add(rowIndex);
                  if (
                    summary.noCardsLeft &&
                    listOpenCards().length === 0 &&
                    !hasBookedOpenCardsOutside() &&
                    listCoolingCards().length === 0
                  ) {
                    wlog('No usable cards remaining in Payment cards sheet. Stopping before starting new rows.');
                    stopAllWorkers = true;
                    break;
                  }
                  continue;
                }

                if (summary.outcome === 'needs-payment') {
                  deferredVerify.add(rowIndex);
                  if (!summary.noCardsLeft && listCoolingCards().length > 0) {
                    deferredNeedsCard.add(rowIndex);
                  }
                  wlog(
                    `Row ${rowIndex + 1} approved with card trials remaining (${summary.outcomeLabel || 'needs payment'}). Kept ${browserName} profile saved.`
                  );
                  if (
                    summary.noCardsLeft &&
                    listOpenCards().length === 0 &&
                    !hasBookedOpenCardsOutside() &&
                    listCoolingCards().length === 0
                  ) {
                    wlog('No usable cards remaining in Payment cards sheet. Stopping before starting new rows.');
                    stopAllWorkers = true;
                    break;
                  }
                  continue;
                }

                wlog(`Row ${rowIndex + 1} done. Outcome: ${summary.outcome} @ ${summary.finalUrl || ''}`);
                if (summary.outcome === 'failure') {
                  wlog(`Marked row ${rowIndex + 1} as not approved and deleted the ${browserName} profile.`);
                }
                if (summary.outcome === 'pending') {
                  wlog(`Row ${rowIndex + 1} was left pending. The screen was not a known rejection, so it was not marked not approved.`);
                }
                if (isRecover) deferredVerify.add(rowIndex);
                if (summary.outcome === 'needs-verify') {
                  deferredVerify.add(rowIndex);
                  wlog(`Row ${rowIndex + 1} is approved, but the email is not verified yet. Kept ${browserName} profile so the next run opens that mailbox again.`);
                  continue;
                }
                if (summary.paid === true && summary.outcome === 'paid') {
                  const savedReferralLink = extractReferralUrl(summary.referralLink || '');
                  const savedReferredBy = extractReferralUrl(summary.referredBy || sheetData.referredBy || '');
                  const fullPersonName = `${sheetData.firstName || ''} ${sheetData.lastName || ''}`.replace(/\s+/g, ' ').trim();
                  const savedCardNumber =
                    String(summary.cardNumber || '').trim() ||
                    findCardNumberForAccount({
                      email: summary.signupEmail || sheetData.email || '',
                      name: fullPersonName,
                    });
                  const createdAtIso = new Date().toISOString();
                  recordCurrentRunPaidAccount(savedCardNumber);
                  appendObject(SUCCESS_SHEET_ID, {
                    countdown: formatSuccessCountdownText(createdAtIso),
                    createdAt: createdAtIso,
                    email: summary.signupEmail || sheetData.email || '',
                    firstName: sheetData.firstName || '',
                    lastName: sheetData.lastName || '',
                    phone: sheetData.phone || '',
                    ssn: summary.ssn || sheetData.ssn || '',
                    ficoScore: summary.ficoScore || '',
                    password: sheetData.password || '',
                    cardNumber: savedCardNumber,
                    referralLink: savedReferralLink,
                    referredBy: savedReferredBy,
                    finalUrl: summary.finalUrl || '',
                    outcome: summary.outcomeLabel || 'Paid. Revolv plan active.',
                  });
                  wlog(
                    savedReferralLink
                      ? `Saved paid account and its referral link on Successful accounts sheet, and kept its ${browserName} profile.`
                      : `Saved paid account on Successful accounts sheet (referral link was not shown on Credit Strong yet) and kept its ${browserName} profile.`
                  );
                }
              } finally {
                job?.interrupts?.delete?.(workerId);
                clearWorkerBookings(workerId);
                currentClaim.release();
                busyWorkers = Math.max(0, busyWorkers - 1);
                if (job) {
                  job.activeWorkers = busyWorkers;
                }
              }
            }
          } finally {
            if (pendingClaim) {
              pendingClaim.release();
              busyWorkers = Math.max(0, busyWorkers - 1);
            }
            clearWorkerBookings(workerId);
            job?.interrupts?.delete?.(workerId);
            if (job) {
              job.activeWorkers = busyWorkers;
              delete job.workerStates[workerId];
            }
          }
        };

        try {
          await Promise.all(Array.from({ length: workerCount }, (_, i) => runWorker(i + 1)));
          if (job?.stopRequested) {
            appendJobLog('Stopped by user.\n');
          } else if (!stopAllWorkers) {
            appendJobLog(totalRan ? 'All open rows are done.\n' : 'No open signup row.\n');
          }
        } finally {
          clearAllBookings();
        }
      });
      return json(res, 202, { ok: true });
    }
    if (url.pathname === '/api/record' && req.method === 'POST') {
      if (job) return json(res, 409, { error: 'A job is already running' });
      const { url: startUrl, name } = await readBody(req);
      job = { kind: 'record', startedAt: new Date().toISOString() };
      jobLog = '';
      runJob(async () => {
        const { record } = await import('./recorder.js');
        const f = await record({ url: startUrl || 'https://www.creditstrong.com/', name: name || 'creditstrong' });
        jobLog += `Recording saved: ${f}\n`;
      });
      return json(res, 202, { ok: true });
    }
    if (url.pathname === '/api/build' && req.method === 'POST') {
      if (job) return json(res, 409, { error: 'A job is already running' });
      const { recording, name, force } = await readBody(req);
      const recPath = resolveDataPath(recording || '');
      if (!fs.existsSync(recPath)) return json(res, 400, { error: 'Recording not found' });
      job = { kind: 'build', startedAt: new Date().toISOString() };
      jobLog = '';
      runJob(async () => {
        const { flowFile, dataFile } = await buildFlowFiles(recPath, {
          name: name || 'creditstrong',
          flowsDir: resolveDataPath('flows'),
          dataDir: resolveDataPath('testdata'),
          force: !!force,
        });
        jobLog += `Flow: ${flowFile}\nData: ${dataFile}\n`;
      });
      return json(res, 202, { ok: true });
    }
    if (url.pathname === '/api/stop' && req.method === 'POST') {
      if (job) {
        job.stopRequested = true;
        if (job.child) job.child.kill('SIGTERM');
        const activeCount = job.interrupts instanceof Map ? job.interrupts.size : job.interrupt ? 1 : 0;
        jobLog +=
          activeCount > 1
            ? `\nStop requested. Closing all ${activeCount} active worker browsers and stopping.\n`
            : '\nStop requested. Closing the current row, then stopping.\n';
        if (job.interrupts instanceof Map) {
          const fns = [...job.interrupts.values()];
          Promise.allSettled(fns.map((fn) => Promise.resolve(fn())));
        } else if (job.interrupt) {
          Promise.resolve(job.interrupt()).catch(() => {});
        }
      }
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/state' && req.method === 'POST') {
      const prev = loadState();
      const incoming = await readBody(req);
      const next = { ...prev, ...incoming };
      saveState(next);
      if (incoming && incoming.workingCardWait5m !== undefined) {
        const wasOn = isWorkingCardWait5mEnabled();
        const nowOn = setWorkingCardWait5mEnabled(Boolean(incoming.workingCardWait5m));
        if (job && wasOn !== nowOn) {
          jobLog += `Working-card 5-min wait toggled ${nowOn ? 'ON (5-minute cooldown active after works)' : 'OFF (instant working-card reuse)'}.\n`;
        }
      }
      if (incoming && incoming.claudeHelperEnabled !== undefined) {
        const wasAi = isClaudeHelperEnabled();
        const nowAi = setClaudeHelperEnabled(Boolean(incoming.claudeHelperEnabled));
        if (job && wasAi !== nowAi) {
          jobLog += `Claude AI rescue helper toggled ${nowAi ? 'ON' : 'OFF'}.\n`;
        }
      }
      if (incoming && incoming.proxyProvider !== undefined) {
        const prevProv = getProxyProvider();
        const nextProv = setProxyProvider(incoming.proxyProvider);
        updateEnvApiKeys({ proxyProvider: nextProv });
        next.proxyProvider = nextProv;
        saveState(next);
        if (job && prevProv !== nextProv) {
          jobLog += `Auto-proxy provider switched to ${nextProv === 'proxyshare' ? 'ProxyShare' : 'LokiProxy'} (applies to next browser profile).\n`;
        }
      }
      return json(res, 200, {
        ok: true,
        workingCardWait5m: isWorkingCardWait5mEnabled(),
        claude: getClaudeConfigStatus(),
        proxy: getProxyProviderStatus(),
      });
    }
    if (url.pathname === '/api/inbox/accounts' && req.method === 'GET') {
      const paid = listPaidAccountsForInbox().filter((a) => isDirectImapAddress(a.email));
      return json(res, 200, { ok: true, accounts: paid });
    }
    if (url.pathname === '/api/inbox/messages' && req.method === 'POST') {
      const body = await readBody(req);
      const rawInput = String(body?.email || '').trim();
      if (!rawInput) {
        return json(res, 400, { ok: false, error: 'Enter an email address or login:password:IMAP_password line.' });
      }
      const parsed = mailboxCredentials({ email: rawInput });
      const cleanEmail = String(parsed.email || '').trim();
      if (!cleanEmail || !cleanEmail.includes('@')) {
        return json(res, 400, { ok: false, error: 'Invalid email address format.' });
      }
      if (!isDirectImapAddress(cleanEmail)) {
        return json(res, 400, {
          ok: false,
          error: `Direct IMAP reader supports AOL, Yahoo, Outlook/Hotmail (OAuth2), GMX, and Rambler (${cleanEmail} uses webmail).`,
        });
      }
      const resolvedSecret = String(parsed.password || findMailboxPasswordForEmail(cleanEmail) || '').trim();
      if (!resolvedSecret) {
        return json(res, 400, {
          ok: false,
          error: `No saved IMAP password/token found for ${cleanEmail}. Paste the full email:password:IMAP_password line once and CS GIFT will remember it.`,
        });
      }
      rememberMailboxCredential(cleanEmail, resolvedSecret);
      try {
        const inbox = await inspectImapInboxMessages({
          email: cleanEmail,
          password: resolvedSecret,
          maxPerFolder: Math.min(30, Math.max(5, Number(body?.limit) || 15)),
        });
        return json(res, 200, { ok: true, ...inbox });
      } catch (err) {
        return json(res, 400, {
          ok: false,
          error: err?.message || 'Could not connect to IMAP mailbox.',
        });
      }
    }
    res.writeHead(404);
    res.end('Not found');
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(
        `\n  Port ${port} is already in use — another sfbot dashboard is still running.\n` +
          `  Stop it first (close that terminal or run: taskkill /F /PID <pid> after netstat -ano | findstr :${port})\n` +
          `  Or start on another port: node bin/sfbot.js dashboard --port ${port + 1}\n`
      );
      process.exit(1);
    }
    throw err;
  });

  server.listen(port, host, () => {
    console.log(`\n  sfbot dashboard → http://localhost:${port}`);
    console.log(`  Browser: ixBrowser or MostLogin — pick one in the dashboard. Failed signups delete that profile.\n`);
    console.log(`  On your phone (same Wi‑Fi): http://<this-PC-ip>:${port}\n`);
  });
  return server;
}

function runJob(fn) {
  (async () => {
    try {
      await fn();
    } catch (e) {
      jobLog += `\nError: ${e.message}\n`;
    } finally {
      clearAllBookings();
      job = null;
    }
  })();
}
