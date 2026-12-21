import fs from 'node:fs';
import path from 'node:path';
import { resolveDataPath } from './paths.js';
import { stamp, ensureDir } from './util.js';
import { saveSecrets } from './vault.js';

export const INJECT = fs.readFileSync(new URL('./inject/recorder-page.js', import.meta.url), 'utf8');
const ACTION_TYPES = new Set(['click', 'fill', 'select', 'check', 'uncheck', 'press', 'upload']);
const SSN_VALUE = /^(?:\d{3}-\d{2}-\d{4}|\d{9})$/;

/** Wire recorder toolbar + event capture onto an existing Playwright context. */
export async function attachRecorderSession(context, { name = 'site', outDir = resolveDataPath('recordings'), closeOnSave = true, saveSecretsOnStop = true } = {}) {
  const dir = path.resolve(outDir, `${name}-${stamp()}`);
  const shotsDir = path.join(dir, 'shots');
  ensureDir(shotsDir);

  const state = { recording: false, saved: false, dormant: true, startedAt: 0, steps: [], network: [] };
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
      startUrl: page?.url() || null,
      recordedAt: new Date().toISOString(),
      durationMs: t(),
      userAgent: page ? await page.evaluate(() => navigator.userAgent).catch(() => null) : null,
      steps: state.steps,
      network: state.network,
      extendedFrom: 'bot-run',
    };
    const file = path.join(dir, 'recording.json');
    fs.writeFileSync(file, JSON.stringify(out, null, 2));
    return file;
  };

  let savedFile = null;
  const finish = async () => {
    if (savedFile) return savedFile;
    state.recording = false;
    state.saved = true;
    state.dormant = true;
    savedFile = await save();
    broadcast();
    resolveDone(savedFile);
    return savedFile;
  };

  const wirePage = (page) => {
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
  };

  for (const p of context.pages()) wirePage(p);
  context.on('page', (p) => {
    wirePage(p);
    if (state.recording) state.steps.push({ id: state.steps.length, type: 'popup', url: p.url(), t: t() });
  });

  let bindingReady = false;
  const ensureBinding = async () => {
    if (bindingReady) return;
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
          }
          broadcast();
          return uiState();
        case 'stop': {
          state.finalUrl = page.url();
          await page.screenshot({ path: path.join(shotsDir, 'final.png'), fullPage: true }).catch(() => {});
          state.steps.push({
            id: state.steps.length,
            type: 'end',
            url: page.url(),
            t: t(),
            screenshot: path.join('shots', 'final.png'),
          });
          const file = await finish();
          if (saveSecretsOnStop && Object.keys(secrets).length) {
            const sf = path.join(dir, 'recording.secrets.enc');
            await saveSecrets(sf, secrets, { confirm: !process.env.SFBOT_KEY });
          }
          if (closeOnSave) {
            /* caller closes browser */
          }
          return { ...uiState(), savedFile: file };
        }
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
          }
          broadcast();
          return uiState();
        }
        default:
          return null;
      }
    });
    bindingReady = true;
  };

  await context.addInitScript({ content: INJECT });
  await ensureBinding();

  /** Show toolbar on current page; optional auto-start recording. */
  async function activateRecording(page, { autoStart = false, message } = {}) {
    state.dormant = false;
    await page.evaluate(
      (opts) => {
        if (window.__sfbotSetState) window.__sfbotSetState({ recording: false, saved: false, dormant: false, count: 0 });
        const bar = document.querySelector('sfbot-toolbar')?.shadowRoot?.querySelector('.label');
        if (bar && opts.message) bar.dataset.hint = opts.message;
      },
      { message: message || '' }
    ).catch(() => {});
    broadcast();
    if (autoStart) {
      await page.evaluate(() => window.__sfbot && window.__sfbot({ type: 'start' })).catch(() => {});
      state.recording = true;
      state.startedAt = Date.now();
      state.steps.push({ id: 0, type: 'goto', url: page.url(), t: 0 });
      broadcast();
    }
  }

  async function waitForSave() {
    return done;
  }

  return { dir, activateRecording, waitForSave, uiState, broadcast, finish };
}