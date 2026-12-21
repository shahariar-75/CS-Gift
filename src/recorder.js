import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { launchBrowser } from './browser.js';
import { openMostLoginProfile } from './mostlogin.js';
import { INJECT } from './recorder-session.js';
import { resolveDataPath } from './paths.js';
import { stamp, ensureDir } from './util.js';
import { saveSecrets } from './vault.js';

const ACTION_TYPES = new Set(['click', 'fill', 'select', 'check', 'uncheck', 'press', 'upload']);
const SSN_VALUE = /^(?:\d{3}-\d{2}-\d{4}|\d{9})$/;

/**
 * Opens the URL in a browser window with a Start/Stop toolbar.
 * Resolves with the path of the saved recording.json.
 */
export async function record({ url, name = 'site', outDir = resolveDataPath('recordings'), headless = false, profileId, onReady } = {}) {
  const dir = path.resolve(outDir, `${name}-${stamp()}`);
  const shotsDir = path.join(dir, 'shots');
  ensureDir(shotsDir);

  const { browser, context } = await launchBrowser({ headless, bypassCSP: true, profileId, data: profileId ? { ixProfileId: profileId } : undefined });
  const state = { recording: false, saved: false, dormant: false, startedAt: 0, steps: [], network: [] };
  const pending = [];
  const secrets = {};
  const reqMap = new WeakMap();
  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));

  const t = () => (state.startedAt ? Date.now() - state.startedAt : 0);
  const actionCount = () => state.steps.filter((s) => ACTION_TYPES.has(s.type)).length;
  const uiState = () => ({ recording: state.recording, saved: state.saved, dormant: state.dormant, count: actionCount() });
  const broadcast = () => {
    for (const p of context.pages()) {
      p.evaluate((s) => window.__sfbotSetState && window.__sfbotSetState(s), uiState()).catch(() => {});
    }
  };

  const save = async () => {
    await Promise.allSettled(pending);
    const page = context.pages()[0];
    const out = {
      version: 1,
      name,
      startUrl: url,
      recordedAt: new Date().toISOString(),
      durationMs: t(),
      userAgent: page ? await page.evaluate(() => navigator.userAgent).catch(() => null) : null,
      steps: state.steps,
      network: state.network,
    };
    const file = path.join(dir, 'recording.json');
    fs.writeFileSync(file, JSON.stringify(out, null, 2));
    return file;
  };

  let savedFile = null;
  const finish = async () => {
    if (savedFile) return;
    state.recording = false;
    state.saved = true;
    savedFile = await save();
    broadcast();
    resolveDone(savedFile);
  };

  await context.exposeBinding('__sfbot', async (source, msg) => {
    const page = source.page;
    switch (msg && msg.type) {
      case 'state':
        return uiState();
      case 'start':
        if (!state.recording && !state.saved) {
          state.recording = true;
          state.startedAt = Date.now();
          state.steps.push({ id: 0, type: 'goto', url: page.url(), t: 0 });
          console.log(`● Recording started on ${page.url()}`);
        }
        broadcast();
        return uiState();
      case 'stop':
        console.log(`■ Recording stopped (${actionCount()} actions)`);
        state.finalUrl = page.url();
        await page.screenshot({ path: path.join(shotsDir, 'final.png'), fullPage: true }).catch(() => {});
        state.steps.push({ id: state.steps.length, type: 'end', url: page.url(), t: t(), screenshot: path.join('shots', 'final.png') });
        await finish();
        return uiState();
      case 'event': {
        if (!state.recording) return uiState();
        const isMain = source.frame === page.mainFrame();
        const pieces = [];
        if (Array.isArray(msg.step?.captured)) pieces.push(...msg.step.captured);
        if (msg.step?.type !== 'batch') {
          const { captured, ...rest } = msg.step;
          pieces.push(rest);
        }
        for (const piece of pieces) {
          const step = {
            id: state.steps.length,
            ...piece,
            t: t(),
            pageUrl: page.url(),
            pageIndex: context.pages().indexOf(page),
            frameUrl: isMain ? null : source.frame.url(),
          };
          const forceSecret = (step.type === 'fill' || step.type === 'select') && step.value != null && SSN_VALUE.test(String(step.value));
          if (forceSecret && step.target) step.target.sensitive = true;
          if (step.target?.sensitive && (step.type === 'fill' || step.type === 'select') && step.value != null) {
            secrets[step.id] = step.value;
            step.value = null;
            if (step.type === 'select') step.label = null;
            step.secret = true;
          }
          const shot = path.join('shots', `${String(step.id).padStart(4, '0')}-${step.type}.png`);
          step.screenshot = shot;
          pending.push(page.screenshot({ path: path.join(dir, shot) }).catch(() => (step.screenshot = null)));
          state.steps.push(step);
          const what = step.type === 'fill' ? `${step.target?.desc || ''} = ${step.value === null ? '••••' : JSON.stringify(step.value)}` : step.target?.desc || '';
          console.log(`  ${String(step.id).padStart(3)} ${step.type.padEnd(7)} ${what}`);
        }
        broadcast();
        return uiState();
      }
      default:
        return null;
    }
  });
  await context.addInitScript({ content: INJECT });

  const attach = (page) => {
    page.on('framenavigated', (frame) => {
      if (!state.recording || frame !== page.mainFrame()) return;
      const last = state.steps[state.steps.length - 1];
      if (last && (last.type === 'navigated' || last.type === 'goto') && last.url === frame.url()) return;
      state.steps.push({ id: state.steps.length, type: 'navigated', url: frame.url(), t: t(), pageIndex: context.pages().indexOf(page) });
    });
    page.on('request', (req) => {
      if (!state.recording || !['xhr', 'fetch', 'document'].includes(req.resourceType())) return;
      const entry = { t: t(), method: req.method(), type: req.resourceType(), url: req.url(), status: null };
      reqMap.set(req, entry);
      state.network.push(entry);
    });
    page.on('response', (res) => {
      const entry = reqMap.get(res.request());
      if (entry) entry.status = res.status();
    });
    page.on('close', () => {
      if (context.pages().length === 0) finish();
    });
  };
  context.on('page', (p) => {
    attach(p);
    if (state.recording) state.steps.push({ id: state.steps.length, type: 'popup', url: p.url(), t: t() });
  });
  browser.on('disconnected', () => finish());

  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  attach(page);
  console.log('Browser open. Click "● Start recording" in the bottom-right toolbar, complete the flow, then "■ Stop & save".');
  if (onReady) onReady(page, context);

  const file = await done;
  await new Promise((r) => setTimeout(r, 1500));
  await browser.close().catch(() => {});
  console.log(`Saved recording → ${file}`);
  const n = Object.keys(secrets).length;
  if (n) {
    const sf = path.join(dir, 'recording.secrets.enc');
    console.log(`\nCaptured ${n} sensitive value(s). Choose a passphrase to encrypt them.`);
    await saveSecrets(sf, secrets, { confirm: true });
    console.log(`Saved encrypted sensitive values → ${sf}`);
  }
  return file;
}

/**
 * Call before context.newPage() during a bot run. When the run lands on an unknown screen,
 * invoke offer(page) to show the recorder toolbar and wait until the user stops & saves.
 */
export async function prepareExtendRecorder(context, { name = 'extend', outDir = 'recordings' } = {}) {
  const dir = path.resolve(outDir, `${name}-extend-${stamp()}`);
  const shotsDir = path.join(dir, 'shots');
  ensureDir(shotsDir);
  const state = { recording: false, saved: false, dormant: true, startedAt: 0, steps: [] };
  let resolveDone;
  let savedFile = null;
  const done = new Promise((r) => (resolveDone = r));
  const t = () => (state.startedAt ? Date.now() - state.startedAt : 0);
  const recordingFile = path.join(dir, 'recording.json');
  const persist = () => {
    try {
      fs.writeFileSync(
        recordingFile,
        JSON.stringify(
          {
            version: 1,
            name,
            recordedAt: new Date().toISOString(),
            steps: state.steps,
            extendedFrom: 'bot-run',
            partial: !state.saved,
          },
          null,
          2
        )
      );
    } catch {
      /* the next step will try again */
    }
  };
  const uiState = () => ({
    recording: state.recording,
    saved: state.saved,
    dormant: state.dormant,
    count: state.steps.filter((s) => ACTION_TYPES.has(s.type)).length,
  });
  const broadcast = () => {
    for (const p of context.pages()) {
      p.evaluate((s) => window.__sfbotSetState && window.__sfbotSetState(s), uiState()).catch(() => {});
    }
  };

  await context.addInitScript({ content: INJECT });
  await context
    .exposeBinding('__sfbot', async (source, msg) => {
      const page = source.page;
      if (msg?.type === 'state') return uiState();
      if (msg?.type === 'start' && !state.recording && !state.saved) {
        state.recording = true;
        state.startedAt = Date.now();
        state.dormant = false;
        state.steps.push({ id: 0, type: 'goto', url: page.url(), t: 0 });
        persist();
      }
      if (msg?.type === 'stop' && state.recording) {
        state.recording = false;
        state.saved = true;
        state.steps.push({ id: state.steps.length, type: 'end', url: page.url(), t: t() });
        savedFile = recordingFile;
        persist();
        resolveDone(savedFile);
      }
      if (msg?.type === 'event' && state.recording) {
        state.steps.push({ id: state.steps.length, ...msg.step, t: t(), pageUrl: page.url() });
        await page.screenshot({ path: path.join(shotsDir, `${String(state.steps.length - 1).padStart(4, '0')}-${msg.step.type}.png`) }).catch(() => {});
        persist();
      }
      broadcast();
      return uiState();
    })
    .catch(() => {});
  broadcast();

  return {
    async offer(page, note, { shouldStop } = {}) {
      if (shouldStop?.()) {
        const err = new Error('Stopped by user.');
        err.code = 'STOPPED';
        throw err;
      }
      const url = page.url();
      await page.evaluate((src) => {
        try {
          (0, eval)(src);
        } catch {
          /* toolbar script already present or blocked */
        }
      }, INJECT).catch(() => {});
      await page.evaluate(() => window.__sfbotSetState && window.__sfbotSetState({ recording: false, saved: false, dormant: false, count: 0 })).catch(() => {});
      if (!page.url().includes(new URL(url).pathname)) await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await page.evaluate(() => window.__sfbot && window.__sfbot({ type: 'start' })).catch(() => {});
      console.log(`\n📍 New screen detected. Recorder toolbar is active.\n   ${note || 'Record the next steps, then click "■ Stop & save" in the browser.'}\n`);
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn) => {
          if (settled) return;
          settled = true;
          clearInterval(timer);
          fn();
        };
        const timer = setInterval(() => {
          if (shouldStop?.()) {
            const err = new Error('Stopped by user.');
            err.code = 'STOPPED';
            finish(() => reject(err));
          }
        }, 300);
        done.then(
          (file) => finish(() => resolve(file)),
          (err) => finish(() => reject(err))
        );
      });
    },
  };
}

/** Attach the recorder to a browser that is already open. Does not close that browser. */
export async function recordOpenProfile({ profileId, name = 'creditstrong-home' } = {}) {
  const opened = await openMostLoginProfile(profileId);
  const browser = await chromium.connectOverCDP(opened.ws);
  const context = browser.contexts()[0];
  if (!context) throw new Error('The open browser has no page to record.');
  let page = null;
  for (const candidate of context.pages()) {
    try {
      if (/creditstrong\.com/i.test(candidate.url())) page = candidate;
    } catch {
      /* detached */
    }
  }
  page = page || context.pages().at(-1);
  if (!page) throw new Error('The open browser has no page to record.');
  await page.bringToFront().catch(() => {});
  const extend = await prepareExtendRecorder(context, { name });
  const file = await extend.offer(
    page,
    'Homepage is open. Record the next account steps, then click Stop & save.'
  );
  return file;
}