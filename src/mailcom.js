/**
 * After Credit Strong approves an account, sign in to mail.com in the same
 * browser profile and click the "Verify Email" button in the newest message.
 * IMAP is off for free mail.com mailboxes, so the web inbox is the way in.
 */

import { activateTabIfHidden } from './browser.js';
import { isCreditStrongLoginOrExpired, openAuthenticatedCreditStrongPage } from './checkout.js';
import { hoverLocator, pauseAfterLoad, typeLikeHuman } from './human.js';
import { rand, sleep } from './util.js';

const EMAIL_FIELDS = [
  '#login-email',
  '[data-mod-name="loginform"] input[type="email"]',
  '[data-mod-name="loginform"] input[name="username"]',
  'input[name="username"]',
  'input[type="email"]',
  'input[autocomplete="username"]',
];

const PASSWORD_FIELDS = [
  '#login-password',
  '[data-mod-name="loginform"] input[type="password"]',
  'input[name="password"]',
  'input[type="password"]',
  'input[autocomplete="current-password"]',
];

const VERIFY_SUBJECT = /please verify your email/i;
const VERIFY_LINK = /verify email/i;

const NETWORK_OR_GATEWAY_ERROR_RE =
  /this site can['’]t be reached|took too long to respond|unexpectedly closed the connection|refused to connect|connection was reset|no internet|problem loading page|unable to connect|err_connection_[a-z0-9_]+|err_timed_out|err_name_not_resolved|err_empty_response|err_network_[a-z0-9_]+|err_proxy_[a-z0-9_]+|err_tunnel_[a-z0-9_]+|err_ssl_[a-z0-9_]+|err_http2_[a-z0-9_]+|dns_probe_[a-z0-9_]+|502 bad gateway|503 service unavailable|504 gateway time-?out|service temporarily unavailable/i;

const MAIL_TEMP_LOGIN_ERROR_URL_RE =
  /\/logout(?:\b|\/|\?)|[?&]ls=(?:te|er|to|se|lo)\b|premiumlogin|password\.mail\.com|homepage\.html/i;

const MAIL_TEMP_LOGIN_ERROR_TEXT_RE =
  /please\s+try\s+again[\s!.:-]*a\s+temporary\s+error\s+has\s+occurred|a\s+temporary\s+error\s+has\s+occurred/i;

const trackedPageUrls = new WeakMap();
const trackedPagesInit = new WeakSet();

function trackPageNavigations(page) {
  if (!page || trackedPagesInit.has(page)) return;
  trackedPagesInit.add(page);
  try {
    const initial = page.url?.() || '';
    if (/^https?:\/\//i.test(initial)) trackedPageUrls.set(page, initial);
  } catch {
    /* ignore */
  }
  page.on('request', (req) => {
    try {
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        const u = req.url() || '';
        if (/^https?:\/\//i.test(u)) {
          trackedPageUrls.set(page, u);
        }
      }
    } catch {
      /* ignore detached frame */
    }
  });
  page.on('framenavigated', (frame) => {
    try {
      if (frame === page.mainFrame()) {
        const u = frame.url() || '';
        if (/^https?:\/\//i.test(u)) {
          trackedPageUrls.set(page, u);
        }
      }
    } catch {
      /* ignore */
    }
  });
}

function getLastTrackedHttpUrl(page) {
  return trackedPageUrls.get(page) || '';
}

async function sleepWithStop(ms, shouldStop) {
  const end = Date.now() + Math.max(0, Number(ms) || 0);
  while (Date.now() < end) {
    checkStop(shouldStop);
    await sleep(Math.min(350, Math.max(40, end - Date.now())));
  }
  checkStop(shouldStop);
}

/**
 * Inspects a frame or page to detect Chromium "This site can't be reached" / 502-504 error screens.
 */
async function inspectFrameNetworkError(root) {
  let url = '';
  try {
    url = root.url?.() || '';
  } catch {
    return { hasError: true, reason: 'detached frame' };
  }
  if (/^(chrome-error|edge-error):/i.test(url)) {
    return { hasError: true, reason: "This site can't be reached" };
  }
  const info = await root
    .evaluate(() => {
      const hasChromeErrDom = Boolean(
        document.querySelector('#main-frame-error, #sub-frame-error, .neterror, #error-information-popup-container')
      );
      const bodyClass = document.body?.className || '';
      const txt = (document.body?.innerText || document.documentElement?.innerText || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 1800);
      return {
        hasChromeErrDom: hasChromeErrDom || /\bneterror\b/i.test(bodyClass),
        title: document.title || '',
        txt,
      };
    })
    .catch(() => null);

  if (!info) return { hasError: false, reason: '' };
  if (info.hasChromeErrDom) {
    return { hasError: true, reason: "This site can't be reached" };
  }
  const combined = `${info.title}\n${info.txt}`;
  if (NETWORK_OR_GATEWAY_ERROR_RE.test(combined)) {
    const m = combined.match(NETWORK_OR_GATEWAY_ERROR_RE);
    return { hasError: true, reason: m ? m[0] : "This site can't be reached" };
  }
  return { hasError: false, reason: '' };
}

/**
 * Checks whether a mail.com page (homepage or webmail inbox) is unreachable or loaded broken/incompletely.
 * Returns `{ ok: true }` when healthy, or `{ ok: false, kind: 'unreachable' | 'broken', reason }`.
 */
export async function diagnoseMailPage(page, mode = 'home') {
  trackPageNavigations(page);
  let url = '';
  try {
    url = page.url() || '';
  } catch {
    return { ok: false, kind: 'unreachable', reason: 'tab closed or unreachable' };
  }

  if (!url || url === 'about:blank') {
    return { ok: false, kind: 'unreachable', reason: 'blank page' };
  }

  const mainErr = await inspectFrameNetworkError(page);
  if (mainErr.hasError) {
    return { ok: false, kind: 'unreachable', reason: mainErr.reason };
  }

  /* Check visible child mail.com iframes for "This site can't be reached" / sub-frame errors */
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    let fUrl = '';
    try {
      fUrl = frame.url() || '';
    } catch {
      continue;
    }
    if (!fUrl || fUrl === 'about:blank') continue;
    const isRelevantMailFrame =
      /^(chrome-error|edge-error):/i.test(fUrl) || /(?:^|\.)mail\.com\b/i.test(fUrl);
    if (!isRelevantMailFrame) continue;
    const frameErr = await inspectFrameNetworkError(frame);
    if (frameErr.hasError) {
      return { ok: false, kind: 'unreachable', reason: `mail.com frame error (${frameErr.reason})` };
    }
  }

  const effectiveMode = isMailClientUrl(url) ? 'inbox' : mode;

  if (effectiveMode === 'home') {
    if (!/mail\.com/i.test(url)) {
      return { ok: false, kind: 'unreachable', reason: `not on mail.com (${url})` };
    }
    const homeHealth = await page
      .evaluate(() => {
        const ready = document.readyState === 'interactive' || document.readyState === 'complete';
        const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
        const styleCount = document.styleSheets ? document.styleSheets.length : 0;
        const linkStyles = document.querySelectorAll('link[rel="stylesheet"], style').length;
        const isVis = (el) => {
          if (!(el instanceof HTMLElement)) return false;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
          const r = el.getBoundingClientRect();
          return r.width > 8 && r.height > 8;
        };
        const loginSelectors = [
          '#login-button',
          '#login-email',
          '#login-password',
          '[data-mod-name="loginform"]',
          'a.button-login',
          'button.button-login',
          'input[name="username"]',
          'input[type="email"]',
        ];
        let hasLoginControl = loginSelectors.some((s) => {
          const el = document.querySelector(s);
          return el && isVis(el);
        });
        if (!hasLoginControl) {
          for (const el of document.querySelectorAll('a, button, [role="button"], input')) {
            if (!isVis(el)) continue;
            const t = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
            if (/^(log\s*in|sign\s*in|email\s+address)$/i.test(t)) {
              hasLoginControl = true;
              break;
            }
          }
        }
        /* Detect completely unstyled broken HTML when stylesheet tags exist in <head> but 0 loaded & default serif font rendered */
        const bodyFont = document.body ? getComputedStyle(document.body).fontFamily || '' : '';
        const stylesBroken = linkStyles > 0 && styleCount === 0 && /times/i.test(bodyFont);
        return {
          ready,
          textLen: bodyText.length,
          styleCount,
          stylesBroken,
          hasLoginControl,
          hasTemporaryError:
            /an error (has )?occurred|page could not be loaded|temporarily unavailable|bad gateway/i.test(bodyText) &&
            !hasLoginControl,
        };
      })
      .catch(() => null);

    if (!homeHealth || !homeHealth.ready) {
      return { ok: false, kind: 'broken', reason: 'document not ready' };
    }
    if (homeHealth.hasTemporaryError) {
      return { ok: false, kind: 'broken', reason: 'mail.com showed an error page' };
    }
    if (homeHealth.stylesBroken) {
      return { ok: false, kind: 'broken', reason: 'mail.com stylesheets failed to load' };
    }
    if (homeHealth.textLen < 25 || !homeHealth.hasLoginControl) {
      return { ok: false, kind: 'broken', reason: 'mail.com homepage contents/login controls did not load properly' };
    }
    return { ok: true, kind: 'ok', reason: '' };
  }

  /* effectiveMode === 'inbox' */
  const roots = [page, ...page.frames().filter((f) => f !== page.mainFrame())];
  let sawInboxUi = false;
  let sawBrokenStyles = false;
  let totalTextLen = 0;

  for (const root of roots) {
    let rUrl = '';
    try {
      rUrl = root.url?.() || '';
    } catch {
      continue;
    }
    if (rUrl && !/mail\.com/i.test(rUrl)) continue;
    const frameState = await root
      .evaluate(() => {
        const txt = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
        const styleCount = document.styleSheets ? document.styleSheets.length : 0;
        const linkStyles = document.querySelectorAll('link[rel="stylesheet"], style').length;
        const bodyFont = document.body ? getComputedStyle(document.body).fontFamily || '' : '';
        const stylesBroken = linkStyles > 0 && styleCount === 0 && /times/i.test(bodyFont);
        const isVis = (el) => {
          if (!(el instanceof HTMLElement)) return false;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
          const r = el.getBoundingClientRect();
          return r.width > 6 && r.height > 6;
        };
        let hasMailUi = false;
        if (/please verify your email|no email selected|0 emails|inbox is empty|folder is empty/i.test(txt)) {
          hasMailUi = true;
        }
        if (!hasMailUi) {
          for (const el of document.querySelectorAll('a, button, [role="treeitem"], [role="row"], [role="listitem"], tr, li')) {
            if (!isVis(el)) continue;
            const label = `${el.innerText || el.textContent || ''} ${el.getAttribute('title') || ''} ${el.getAttribute('aria-label') || ''}`
              .replace(/\s+/g, ' ')
              .trim();
            if (/\b(inbox|compose|e-?mail|spam|junk|trash|sent|refresh|verify your email)\b/i.test(label)) {
              hasMailUi = true;
              break;
            }
          }
        }
        return {
          textLen: txt.length,
          stylesBroken,
          hasMailUi,
          connectionLost: /connection lost|temporary error|unable to load (mail|messages)/i.test(txt) && !hasMailUi,
        };
      })
      .catch(() => null);

    if (!frameState) continue;
    totalTextLen += frameState.textLen;
    if (frameState.stylesBroken) sawBrokenStyles = true;
    if (frameState.connectionLost) {
      return { ok: false, kind: 'broken', reason: 'mail.com webmail connection lost / temporary error' };
    }
    if (frameState.hasMailUi && !frameState.stylesBroken) {
      sawInboxUi = true;
    }
  }

  if (sawInboxUi) {
    return { ok: true, kind: 'ok', reason: '' };
  }
  if (sawBrokenStyles) {
    return { ok: false, kind: 'broken', reason: 'mail.com inbox stylesheets did not load properly' };
  }
  return {
    ok: false,
    kind: 'broken',
    reason: totalTextLen < 20 ? 'mail.com inbox rendered blank' : 'mail.com inbox contents did not finish loading properly',
  };
}

/**
 * Reloads a mail.com (or verification) tab once after an interruptible time gap,
 * handling both normal HTTP URLs and Chromium `chrome-error://` screens cleanly.
 */
async function reloadPageAfterGap(
  page,
  { fallbackUrl = 'https://www.mail.com/', gapMs = 3000, attempt = 1, maxAttempts = 4, reason = '', shouldStop, log } = {}
) {
  trackPageNavigations(page);
  const waitSec = (gapMs / 1000).toFixed(1);
  if (log) {
    log(
      `mail.com page issue (${reason || "site can't be reached / incomplete load"}) — waiting ${waitSec}s and reloading (${attempt}/${maxAttempts})…`
    );
  }
  await sleepWithStop(gapMs, shouldStop);

  let curUrl = '';
  try {
    curUrl = page.url() || '';
  } catch {
    curUrl = '';
  }
  const trackedUrl = getLastTrackedHttpUrl(page);
  const targetUrl = /^https?:\/\//i.test(curUrl)
    ? curUrl
    : /^https?:\/\//i.test(trackedUrl)
      ? trackedUrl
      : fallbackUrl;

  try {
    if (/^https?:\/\//i.test(curUrl)) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
    } else {
      /* On chrome-error://chromewebdata/ or about:blank, try reload first if Chromium has a pending entry, else goto targetUrl */
      let reloaded = false;
      if (/^(chrome-error|edge-error):/i.test(curUrl) && attempt === 1) {
        reloaded = await page
          .reload({ waitUntil: 'domcontentloaded', timeout: 40000 })
          .then(() => true)
          .catch(() => false);
      }
      const afterReloadUrl = (() => {
        try {
          return page.url() || '';
        } catch {
          return '';
        }
      })();
      if (!reloaded || !/^https?:\/\//i.test(afterReloadUrl)) {
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      }
    }
  } catch (err) {
    if (err.code === 'STOPPED' || shouldStop?.()) throw stoppedError();
    /* Navigation timed out or hit another transient network error — caller will re-diagnose and retry next gap */
  }

  /* Give slow connections up to 7s for subresources (CSS/JS bundles & child iframes) to settle */
  await page.waitForLoadState('load', { timeout: 7000 }).catch(() => {});
  await sleepWithStop(rand(650, 1200), shouldStop);
}

export function isMailComAddress(email) {
  const host = String(email || '').split('@').pop().trim().toLowerCase();
  return host === 'mail.com';
}

function stoppedError() {
  const err = new Error('Stopped by user.');
  err.code = 'STOPPED';
  return err;
}

function checkStop(shouldStop) {
  if (shouldStop?.()) throw stoppedError();
}

async function firstVisible(page, selectors) {
  const roots = [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];
  for (const root of roots) {
    for (const sel of selectors) {
      const loc = root.locator(sel).first();
      if (await loc.isVisible().catch(() => false)) return loc;
    }
  }
  return null;
}

async function realClick(page, loc) {
  await loc.scrollIntoViewIfNeeded().catch(() => {});
  const pos = await hoverLocator(page, loc);
  await sleep(rand(250, 700));
  if (pos) {
    await loc.click({ position: pos, timeout: 8000 }).catch(async () => {
      await loc.click({ force: true, timeout: 5000 });
    });
    return;
  }
  await loc.click({ timeout: 8000 });
}

async function dismissCookies(page) {
  const btn = page.getByRole('button', { name: /^(agree|accept|accept all|i agree|allow all|ok)$/i }).first();
  if (await btn.isVisible().catch(() => false)) {
    await btn.click({ timeout: 3000 }).catch(() => {});
    await sleep(rand(300, 700));
  }
}

/** The homepage login panel: label "Email address", not the top search box or the signup form. */
async function emailAddressField(page) {
  const labeled = page.getByRole('textbox', { name: /email address/i }).first();
  if (await labeled.isVisible().catch(() => false)) return labeled;
  const byLabel = page.getByLabel(/email address/i).first();
  if (await byLabel.isVisible().catch(() => false)) return byLabel;
  return firstVisible(page, EMAIL_FIELDS);
}

/** The password box in that same panel. */
async function passwordField(page) {
  const labeled = page.getByRole('textbox', { name: /^password$/i }).first();
  if (await labeled.isVisible().catch(() => false)) return labeled;
  const byLabel = page.getByLabel(/^password$/i).first();
  if (await byLabel.isVisible().catch(() => false)) return byLabel;
  return firstVisible(page, PASSWORD_FIELDS);
}

/** Top-right "Log in" next to Sign up. Clicking it opens the panel. */
async function headerLogin(page) {
  const opener = page.locator('#login-button, a.button-login, button.button-login').first();
  if (await opener.isVisible().catch(() => false)) return opener;
  const link = page.getByRole('link', { name: /^log in$/i }).first();
  if (await link.isVisible().catch(() => false)) return link;
  return null;
}

/** Green "Log in" in the same form as the password field. Never a header or page link. */
async function panelLoginButton(page) {
  const pass = await passwordField(page);
  const form = pass ? pass.locator('xpath=ancestor::form[1]') : null;
  const scopes = [form, page.locator('#login-form, [data-mod-name="loginform"]')].filter(Boolean);
  for (const scope of scopes) {
    const button = scope.locator('button.login-submit, button[type="submit"]').filter({ hasText: /^log in$/i }).first();
    if (await button.isVisible().catch(() => false)) return button;
  }
  return null;
}

async function clickPanelLogin(page) {
  const button = await panelLoginButton(page);
  if (!button) return;
  await realClick(page, button).catch((err) => {
    if (!clickWasInterrupted(err)) throw err;
  });
}

function clickWasInterrupted(err) {
  return /timeout|detached|not attached|intercepts pointer|another element|target closed|navigation/i.test(err?.message || '');
}

async function openMailHome(page, shouldStop, log, { forceReload = false } = {}) {
  trackPageNavigations(page);
  const HOME_URL = 'https://www.mail.com/';
  const maxAttempts = 5;
  const reloadGapsMs = [2800, 4200, 5800, 7500];

  let curUrl = '';
  try {
    curUrl = page.url() || '';
  } catch {
    curUrl = '';
  }

  /* Initial navigation (or forced reload when a prior round saw a broken/logout-error mail.com tab) */
  if (forceReload || !/mail\.com/i.test(curUrl) || MAIL_TEMP_LOGIN_ERROR_URL_RE.test(curUrl)) {
    try {
      if (
        forceReload &&
        /^https?:\/\/[^/]*mail\.com/i.test(curUrl) &&
        !MAIL_TEMP_LOGIN_ERROR_URL_RE.test(curUrl)
      ) {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 50000 });
      } else {
        await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 55000 });
      }
      await page.waitForLoadState('load', { timeout: 8000 }).catch(() => {});
    } catch (err) {
      if (err.code === 'STOPPED' || shouldStop?.()) throw stoppedError();
      /* Slow proxy / ERR_TIMED_OUT / ERR_CONNECTION_RESET falls through to the multi-reload recovery loop below */
    }
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    checkStop(shouldStop);

    /* Wait up to 10s on each attempt for mail.com's async login widget or inbox client to finish mounting */
    const settleUntil = Date.now() + 10000;
    let diag = { ok: false, kind: 'broken', reason: 'loading' };
    while (Date.now() < settleUntil) {
      checkStop(shouldStop);
      diag = await diagnoseMailPage(page, 'home');
      if (diag.ok) {
        if (attempt > 1) {
          log?.(`mail.com loaded properly after ${attempt - 1} reload(s).`);
        }
        return;
      }
      /* If Chromium already rendered "This site can't be reached" / 502-504, don't wait 10s — reload after gap right away */
      if (diag.kind === 'unreachable' && diag.reason !== 'blank page') {
        break;
      }
      await sleepWithStop(550, shouldStop);
    }

    if (diag.ok) return;
    if (attempt >= maxAttempts) break;

    const gapMs = reloadGapsMs[Math.min(attempt - 1, reloadGapsMs.length - 1)] + rand(0, 650);
    await reloadPageAfterGap(page, {
      fallbackUrl: HOME_URL,
      gapMs,
      attempt,
      maxAttempts: maxAttempts - 1,
      reason: diag.reason,
      shouldStop,
      log,
    });
  }

  const err = new Error('mail.com could not load cleanly after multiple reloads. Saving profile to retry.');
  err.code = 'MAIL_STILL_LOADING';
  throw err;
}

async function acquireMailLoginFields(page, shouldStop, log) {
  await pauseAfterLoad(page);
  await dismissCookies(page);
  await page
    .waitForSelector('#login-button, #login-email, [data-mod-name="loginform"], .button-login', { timeout: 12000 })
    .catch(() => {});

  let emailField = await emailAddressField(page);
  if (!emailField) {
    const open = await headerLogin(page);
    if (open) {
      await realClick(page, open).catch(() => {});
      await sleepWithStop(rand(500, 1100), shouldStop);
    }
    const deadline = Date.now() + 8500;
    while (!emailField && Date.now() < deadline) {
      checkStop(shouldStop);
      if (await findInboxPage(page.context(), page)) return { alreadyInbox: true, emailField: null, passField: null };
      emailField = await emailAddressField(page);
      if (!emailField) await sleepWithStop(380, shouldStop);
    }
  }
  if (!emailField) return { alreadyInbox: false, emailField: null, passField: null };

  let passField = await passwordField(page);
  if (!passField) {
    const deadline = Date.now() + 5500;
    while (!passField && Date.now() < deadline) {
      checkStop(shouldStop);
      passField = await passwordField(page);
      if (!passField) await sleepWithStop(350, shouldStop);
    }
  }
  return { alreadyInbox: false, emailField, passField };
}

async function signIn(page, email, password, shouldStop, log, { forceReload = false } = {}) {
  checkStop(shouldStop);
  trackPageNavigations(page);
  await openMailHome(page, shouldStop, log, { forceReload });

  const alreadySignedIn = await findInboxPage(page.context(), page);
  if (alreadySignedIn) {
    await ensureHealthyInboxPage(alreadySignedIn, shouldStop, log);
    await activateTabIfHidden(alreadySignedIn);
    await alreadySignedIn.keyboard.press('Escape').catch(() => {});
    return alreadySignedIn;
  }

  /* If mail.com's header HTML loaded without JS bundles (so clicking Log in fails to open #login-email/#login-password),
     reload multiple times with gaps until the interactive login panel works properly. */
  let fields = await acquireMailLoginFields(page, shouldStop, log);
  const formReloadGaps = [3000, 4600, 6200];
  for (let r = 0; r < formReloadGaps.length && !fields.alreadyInbox && (!fields.emailField || !fields.passField); r++) {
    checkStop(shouldStop);
    await reloadPageAfterGap(page, {
      fallbackUrl: 'https://www.mail.com/',
      gapMs: formReloadGaps[r] + rand(0, 500),
      attempt: r + 1,
      maxAttempts: formReloadGaps.length,
      reason: !fields.emailField
        ? 'login form did not open (incomplete mail.com scripts)'
        : 'password box missing on broken login panel',
      shouldStop,
      log,
    });
    fields = await acquireMailLoginFields(page, shouldStop, log);
  }

  if (fields.alreadyInbox) {
    const inboxNow = (await findInboxPage(page.context(), page)) || page;
    await ensureHealthyInboxPage(inboxNow, shouldStop, log);
    return inboxNow;
  }
  if (!fields.emailField) throw new Error('mail.com login form did not appear after reloading.');
  if (!fields.passField) throw new Error('mail.com did not show the password field after reloading.');

  await realClick(page, fields.emailField);
  await fields.emailField.fill('').catch(() => {});
  await typeLikeHuman(fields.emailField, email, { exact: true });

  await realClick(page, fields.passField);
  await fields.passField.fill('').catch(() => {});
  await typeLikeHuman(fields.passField, password, { exact: true });

  let deadline = Date.now() + 65000;
  let submitted = false;
  let lastSubmitAt = 0;
  let postLoginReloads = 0;
  const maxPostLoginReloads = 3;
  let tempLoginRetries = 0;
  const maxTempLoginRetries = 3;

  const reloadAndRefillLogin = async (reasonLabel) => {
    tempLoginRetries += 1;
    const gapMs = 2200 + tempLoginRetries * 1000 + rand(0, 450);
    log?.(
      `mail.com login showed "${reasonLabel}" — waiting ${(gapMs / 1000).toFixed(1)}s, reloading mail.com, and logging in again (${tempLoginRetries}/${maxTempLoginRetries})…`
    );
    await sleepWithStop(gapMs, shouldStop);
    try {
      const nowUrl = page.url() || '';
      /* Always load clean https://www.mail.com/ (and reload if already on root) so /logout?ls=te is cleared and a fresh form token loads */
      if (/^https?:\/\/(www\.)?mail\.com\/?$/i.test(nowUrl)) {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
      } else {
        await page.goto('https://www.mail.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
      }
      await page.waitForLoadState('load', { timeout: 7000 }).catch(() => {});
    } catch (navErr) {
      if (navErr.code === 'STOPPED' || shouldStop?.()) throw stoppedError();
    }
    await openMailHome(page, shouldStop, log, { forceReload: false });
    const nextFields = await acquireMailLoginFields(page, shouldStop, log);
    if (nextFields.alreadyInbox) return 'inbox';
    if (!nextFields.emailField || !nextFields.passField) return 'missing-fields';

    fields = nextFields;
    await realClick(page, fields.emailField);
    await fields.emailField.fill('').catch(() => {});
    await typeLikeHuman(fields.emailField, email, { exact: true });

    await realClick(page, fields.passField);
    await fields.passField.fill('').catch(() => {});
    await typeLikeHuman(fields.passField, password, { exact: true });

    submitted = false;
    lastSubmitAt = 0;
    deadline = Math.max(deadline, Date.now() + 45000);
    return 'ready';
  };

  while (Date.now() < deadline) {
    checkStop(shouldStop);
    for (const candidate of page.context().pages()) {
      trackPageNavigations(candidate);
    }

    const already = await findInboxPage(page.context(), page);
    if (already) {
      await ensureHealthyInboxPage(already, shouldStop, log);
      await activateTabIfHidden(already);
      await already.keyboard.press('Escape').catch(() => {});
      return already;
    }

    /* Check if the post-login redirect hit "This site can't be reached" / 502-504 on slow internet */
    const netErr = await inspectFrameNetworkError(page);
    if (netErr.hasError && postLoginReloads < maxPostLoginReloads) {
      postLoginReloads += 1;
      const tracked = getLastTrackedHttpUrl(page);
      const fallback = isMailClientUrl(tracked) ? tracked : 'https://www.mail.com/';
      await reloadPageAfterGap(page, {
        fallbackUrl: fallback,
        gapMs: 2800 + postLoginReloads * 1400,
        attempt: postLoginReloads,
        maxAttempts: maxPostLoginReloads,
        reason: netErr.reason,
        shouldStop,
        log,
      });
      continue;
    }

    const challenge = await page
      .locator('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="captcha"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (challenge) {
      throw new Error('mail.com is showing a human check. Finish it in this browser, then click Verify Email.');
    }

    const landed = page.url() || '';
    const stillOnForm = await emailAddressField(page);
    const body = await page.locator('body').innerText({ timeout: 1500 }).catch(() => '');
    if (stillOnForm && /incorrect|invalid password|wrong password|authentication failed|login failed/i.test(body)) {
      throw new Error('mail.com rejected the mailbox password. The mail.com tab is left open.');
    }

    /* Detect mail.com/logout?ls=te ("PLEASE TRY AGAIN! A temporary error has occurred." / "Go to login") or bounced login pages */
    const hitTempLoginError =
      MAIL_TEMP_LOGIN_ERROR_URL_RE.test(landed) || MAIL_TEMP_LOGIN_ERROR_TEXT_RE.test(body);
    const silentHomepageBounce =
      submitted &&
      lastSubmitAt > 0 &&
      Date.now() - lastSubmitAt > 8500 &&
      !stillOnForm &&
      /^https?:\/\/(www\.)?mail\.com\/?(?:[?#]|$)/i.test(landed) &&
      Boolean(await headerLogin(page));

    if ((hitTempLoginError || silentHomepageBounce) && tempLoginRetries < maxTempLoginRetries) {
      const state = await reloadAndRefillLogin(
        MAIL_TEMP_LOGIN_ERROR_TEXT_RE.test(body)
          ? 'PLEASE TRY AGAIN! A temporary error has occurred'
          : hitTempLoginError
            ? `temporary login redirect (${landed.split('?')[0]})`
            : 'returned to logged-out mail.com homepage'
      );
      if (state === 'inbox') {
        const inboxNow = (await findInboxPage(page.context(), page)) || page;
        await ensureHealthyInboxPage(inboxNow, shouldStop, log);
        await activateTabIfHidden(inboxNow);
        return inboxNow;
      }
      if (state === 'missing-fields') {
        break;
      }
      continue;
    }

    if (!submitted || stillOnForm) {
      if (!submitted) console.log('Clicking Log in on mail.com.');
      /* Re-fill if a reload cleared the form fields */
      if (submitted && stillOnForm) {
        const curEmailVal = await stillOnForm.inputValue().catch(() => '');
        if (!curEmailVal) {
          await typeLikeHuman(stillOnForm, email, { exact: true });
          const pf = await passwordField(page);
          if (pf) await typeLikeHuman(pf, password, { exact: true });
        }
      }
      await clickPanelLogin(page);
      const pfStillVisible = await passwordField(page);
      if (pfStillVisible) {
        await pfStillVisible.press('Enter', { timeout: 1800 }).catch(() => {});
      }
      submitted = true;
      lastSubmitAt = Date.now();
    }
    if (MAIL_TEMP_LOGIN_ERROR_URL_RE.test(landed) && tempLoginRetries >= maxTempLoginRetries) {
      throw new Error('mail.com kept showing a temporary login error after reloading. Returning to retry.');
    }
    await sleepWithStop(900, shouldStop);
  }
  const inbox = await findInboxPage(page.context(), page);
  if (inbox) {
    await ensureHealthyInboxPage(inbox, shouldStop, log);
    await activateTabIfHidden(inbox);
    await inbox.keyboard.press('Escape').catch(() => {});
    return inbox;
  }
  throw new Error('mail.com inbox did not open. The mail.com tab is left open.');
}

function isMailClientUrl(url) {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!(host === 'mail.com' || host.endsWith('.mail.com'))) return false;
  return /^(navigator|3c-|webmailer|webmail)/i.test(host);
}

async function findInboxPage(context, loginPage) {
  const pages = mailPages(context, loginPage);
  for (const candidate of pages) {
    if (!candidate) continue;
    trackPageNavigations(candidate);
    let url = '';
    try {
      url = candidate.url();
    } catch {
      continue;
    }
    if (isMailClientUrl(url)) return candidate;
    /* Recognize an inbox tab that hit chrome-error://chromewebdata/ while loading navigator/3c-*.mail.com */
    if (/^(chrome-error|edge-error):/i.test(url) && isMailClientUrl(getLastTrackedHttpUrl(candidate))) {
      return candidate;
    }
  }
  return null;
}

/**
 * Ensures the mail.com webmail inbox (navigator-*.mail.com + inner 3c-*.mail.com iframe)
 * did not hit "This site can't be reached" or a half-loaded broken layout.
 * Reloads multiple times with progressive gaps until the inbox UI renders cleanly.
 */
async function ensureHealthyInboxPage(inbox, shouldStop, log) {
  if (!inbox) return false;
  trackPageNavigations(inbox);
  const maxAttempts = 4;
  const reloadGapsMs = [3000, 4500, 6200];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    checkStop(shouldStop);
    const settleUntil = Date.now() + 12500;
    let diag = { ok: false, kind: 'broken', reason: 'loading inbox' };

    while (Date.now() < settleUntil) {
      checkStop(shouldStop);
      diag = await diagnoseMailPage(inbox, 'inbox');
      if (diag.ok) {
        if (attempt > 1) {
          log?.(`mail.com inbox recovered after ${attempt - 1} reload(s).`);
        }
        return true;
      }
      if (diag.kind === 'unreachable') {
        break;
      }
      await sleepWithStop(600, shouldStop);
    }

    if (diag.ok) return true;
    if (attempt >= maxAttempts) break;

    const tracked = getLastTrackedHttpUrl(inbox);
    const fallbackUrl = isMailClientUrl(tracked) ? tracked : 'https://www.mail.com/';
    const gapMs = reloadGapsMs[Math.min(attempt - 1, reloadGapsMs.length - 1)] + rand(0, 650);
    await reloadPageAfterGap(inbox, {
      fallbackUrl,
      gapMs,
      attempt,
      maxAttempts: maxAttempts - 1,
      reason: diag.reason,
      shouldStop,
      log,
    });
    await dismissCookies(inbox).catch(() => {});
    await inbox.keyboard.press('Escape').catch(() => {});
  }
  return false;
}

async function findSubject(page) {
  const roots = [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];
  for (const root of roots) {
    /* Prefer the topmost (newest) row in mail.com's inbox list over any open reading-pane header */
    const row = root
      .locator('tr, li, [role="row"], [role="option"], [role="listitem"]')
      .filter({ hasText: VERIFY_SUBJECT })
      .first();
    if (await row.isVisible().catch(() => false)) return row;
    const titled = root.locator('[title*="verify your email" i], [aria-label*="verify your email" i]').first();
    if (await titled.isVisible().catch(() => false)) return titled;
    const text = root.getByText(VERIFY_SUBJECT).first();
    if (await text.isVisible().catch(() => false)) return text;
  }
  return null;
}

async function findVerifyLink(page) {
  const roots = [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];
  for (const root of roots) {
    const link = root.getByRole('link', { name: VERIFY_LINK }).first();
    if (await link.isVisible().catch(() => false)) return link;
    const anchor = root.locator('a', { hasText: VERIFY_LINK }).first();
    if (await anchor.isVisible().catch(() => false)) return anchor;
    const href = root.locator('a[href*="creditstrong.com"], a[href*="confirm/email"]').first();
    if (await href.isVisible().catch(() => false)) return href;
  }
  return null;
}

async function noEmailSelectedVisible(page) {
  const roots = [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];
  for (const root of roots) {
    const empty = root.getByText(/no email selected|please click on an email/i).first();
    if (await empty.isVisible().catch(() => false)) return true;
  }
  return false;
}

async function domClickVerificationSubject(page) {
  for (const frame of page.frames()) {
    const clicked = await frame
      .evaluate(() => {
        const hits = [];
        const visit = (root) => {
          const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
          for (const el of nodes) {
            const label = `${el.getAttribute?.('title') || ''} ${el.getAttribute?.('aria-label') || ''}`;
            const own = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if (/please verify your email/i.test(label) || (/please verify your email/i.test(own) && own.length < 220)) {
              hits.push(el);
            }
            if (el.shadowRoot) visit(el.shadowRoot);
          }
        };
        visit(document);
        const scored = hits
          .map((el) => {
            const row = el.closest?.('li, tr, [role="listitem"], [role="row"], [role="option"]') || null;
            const box = (row || el).getBoundingClientRect?.() || { top: 99999, left: 99999, width: 0, height: 0 };
            return { el, row, top: box.top, left: box.left, visible: box.width > 8 && box.height > 8 };
          })
          .filter((item) => item.visible);
        /* Prefer rows in the inbox list (left pane, topmost = newest message) */
        scored.sort((a, b) => {
          const aIsRow = a.row ? 0 : 1;
          const bIsRow = b.row ? 0 : 1;
          if (aIsRow !== bIsRow) return aIsRow - bIsRow;
          if (Math.abs(a.top - b.top) > 6) return a.top - b.top;
          return a.left - b.left;
        });
        const best = scored[0];
        const target = best?.el || hits[0];
        if (!target) return false;
        const row =
          best?.row || target.closest?.('li, tr, [role="listitem"], [role="row"], [role="option"], a') || target;
        for (const el of [target, row]) {
          el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
          el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
          el.click?.();
        }
        return true;
      })
      .catch(() => false);
    if (clicked) return true;
  }
  return false;
}

/** Click the Credit Strong row inside mail.com's message list (targeting left side away from right-hand popups). */
async function clickVerificationSubject(page) {
  await page.keyboard.press('Escape').catch(() => {});
  const subject = await findSubject(page);
  if (subject) {
    await subject.scrollIntoViewIfNeeded().catch(() => {});
    const box = await subject.boundingBox().catch(() => null);
    if (box && box.width > 20 && box.height > 8) {
      const safePos = {
        x: Math.min(Math.max(16, box.width * 0.28), 140),
        y: Math.max(4, box.height * 0.5),
      };
      await subject.click({ position: safePos, timeout: 6000 }).catch(async (err) => {
        if (!clickWasInterrupted(err)) throw err;
        await subject.click({ force: true, timeout: 4000 }).catch(() => {});
      });
    } else {
      await realClick(page, subject).catch((err) => {
        if (!clickWasInterrupted(err)) throw err;
      });
    }
    await sleep(650);
    if (await noEmailSelectedVisible(page)) {
      await domClickVerificationSubject(page);
    }
    return true;
  }
  return domClickVerificationSubject(page);
}

function mailPages(context, loginPage) {
  const pages = [];
  for (const candidate of context.pages()) {
    try {
      trackPageNavigations(candidate);
      const u = candidate.url() || '';
      const tracked = getLastTrackedHttpUrl(candidate);
      if (/mail\.com/i.test(u) || (/^(chrome-error|edge-error):/i.test(u) && /mail\.com/i.test(tracked))) {
        pages.push(candidate);
      }
    } catch {
      /* detached */
    }
  }
  if (loginPage && !pages.includes(loginPage)) pages.unshift(loginPage);
  return pages;
}

async function clickInboxFolder(page) {
  const roots = [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];
  for (const root of roots) {
    if (!isMailClientUrl(root.url?.() || page.url())) continue;
    const folder = root
      .getByRole('link', { name: /^inbox$/i })
      .or(root.getByRole('treeitem', { name: /^inbox$/i }))
      .or(root.getByText(/^inbox$/i))
      .first();
    if (await folder.isVisible().catch(() => false)) {
      await realClick(page, folder);
      await sleep(rand(600, 1200));
      return;
    }
  }
}

async function refreshMailInbox(page) {
  const roots = [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];
  for (const root of roots) {
    if (!isMailClientUrl(root.url?.() || page.url())) continue;
    const refreshBtn = root
      .locator(
        'button[title*="refresh" i], a[title*="refresh" i], [role="button"][title*="refresh" i], [aria-label*="refresh" i], button[title*="check" i], a[title*="check" i], [data-webdriver*="refresh" i]'
      )
      .first();
    if (await refreshBtn.isVisible().catch(() => false)) {
      await realClick(page, refreshBtn).catch(() => {});
      await sleep(rand(600, 1100));
      break;
    }
  }
  await clickInboxFolder(page);
}

async function openVerificationMessage(context, loginPage, shouldStop, { excludeHrefs = null, log = null } = {}) {
  const hasExclusions = excludeHrefs instanceof Set && excludeHrefs.size > 0;
  const deadline = Date.now() + 105_000;
  let lookedInSpam = false;
  let passes = 0;
  let brokenMessageBodyStrikes = 0;
  let inboxReloadCount = 0;
  const maxInboxReloads = 3;

  while (Date.now() < deadline) {
    checkStop(shouldStop);
    const inbox = (await findInboxPage(context, loginPage)) || loginPage;
    await activateTabIfHidden(inbox);

    /* If mail.com inbox or its inner iframe broke / hit "This site can't be reached" mid-session, reload with gaps */
    const health = await diagnoseMailPage(inbox, 'inbox');
    if (!health.ok && inboxReloadCount < maxInboxReloads) {
      inboxReloadCount += 1;
      const tracked = getLastTrackedHttpUrl(inbox);
      await reloadPageAfterGap(inbox, {
        fallbackUrl: isMailClientUrl(tracked) ? tracked : 'https://www.mail.com/',
        gapMs: 2800 + inboxReloadCount * 1400,
        attempt: inboxReloadCount,
        maxAttempts: maxInboxReloads,
        reason: health.reason,
        shouldStop,
        log,
      });
      await ensureHealthyInboxPage(inbox, shouldStop, log);
    }

    if (hasExclusions || passes % 3 === 0) {
      await refreshMailInbox(inbox);
    }
    passes += 1;
    for (const candidate of mailPages(context, inbox)) {
      if (!(await clickVerificationSubject(candidate))) continue;
      await activateTabIfHidden(candidate);
      const linkDeadline = Date.now() + (hasExclusions ? 7500 : 13500);
      let reclicked = false;
      let sawExcludedOnly = false;
      while (Date.now() < linkDeadline) {
        checkStop(shouldStop);
        const link = await findVerifyLink(candidate);
        if (link) {
          const href = (await link.evaluate((el) => el.href || '').catch(() => '')).trim();
          if (!hasExclusions || !href || !excludeHrefs.has(href)) {
            return candidate;
          }
          /* Current open message still has an already-expired link; refresh inbox for the newer email */
          sawExcludedOnly = true;
          break;
        }
        /* Check if a reading-pane child iframe failed with "This site can't be reached" */
        const paneDiag = await diagnoseMailPage(candidate, 'inbox');
        if (paneDiag.kind === 'unreachable') {
          break;
        }
        if (!reclicked && (await noEmailSelectedVisible(candidate))) {
          reclicked = true;
          await clickVerificationSubject(candidate);
        }
        const roots = [candidate, ...candidate.frames().filter((frame) => frame !== candidate.mainFrame())];
        for (const root of roots) {
          const images = root.getByRole('button', { name: /load external images|display images|show images/i }).first();
          if (await images.isVisible().catch(() => false)) {
            await realClick(candidate, images).catch(() => {});
            break;
          }
        }
        await sleepWithStop(650, shouldStop);
      }

      /* Subject was clicked, not excluded, yet reading pane body never loaded the Verify Email button -> reload broken inbox page */
      if (!sawExcludedOnly && inboxReloadCount < maxInboxReloads) {
        brokenMessageBodyStrikes += 1;
        const paneDiag = await diagnoseMailPage(candidate, 'inbox');
        if (paneDiag.kind === 'unreachable' || brokenMessageBodyStrikes >= 2) {
          brokenMessageBodyStrikes = 0;
          inboxReloadCount += 1;
          const tracked = getLastTrackedHttpUrl(candidate);
          await reloadPageAfterGap(candidate, {
            fallbackUrl: isMailClientUrl(tracked) ? tracked : 'https://www.mail.com/',
            gapMs: 3000 + inboxReloadCount * 1500,
            attempt: inboxReloadCount,
            maxAttempts: maxInboxReloads,
            reason: paneDiag.ok ? 'email message body did not render properly' : paneDiag.reason,
            shouldStop,
            log,
          });
          await ensureHealthyInboxPage(candidate, shouldStop, log);
        }
      }
    }
    if (!lookedInSpam && Date.now() > deadline - 50000) {
      lookedInSpam = true;
      const spam = inbox.getByRole('link', { name: /spam|junk/i }).or(inbox.getByText(/^spam$|^junk$/i)).first();
      if (await spam.isVisible().catch(() => false)) await realClick(inbox, spam).catch(() => {});
    }
    await sleepWithStop(hasExclusions ? 2400 : 1600, shouldStop);
  }
  throw new Error('The Credit Strong "Please verify your email" message is not in the inbox yet. mail.com is left open.');
}

export async function isCreditStrongEmailGateOnPage(page) {
  if (!page) return false;
  const url = page.url() || '';
  if (/confirm\/email|verify[-_]?email/i.test(url)) {
    const t = await page.locator('body').innerText({ timeout: 1000 }).catch(() => '');
    if (/successfully\s+verified|already\s+verified/i.test(t)) return false;
    return true;
  }
  const modalDetected = await page
    .evaluate(() => {
      const isVis = (el) => {
        if (!(el instanceof Element)) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 20 && r.height > 20;
      };
      const dialogs = document.querySelectorAll(
        '[role="dialog"], .p-dialog, .modal, ngb-modal-window, app-verify-email, [class*="modal"], [class*="dialog"]'
      );
      for (const d of dialogs) {
        if (!isVis(d)) continue;
        const txt = (d.innerText || d.textContent || '').replace(/\s+/g, ' ').trim();
        if (
          /please\s+verify\s+your\s+email|we\s+need\s+to\s+verify\s+your\s+email|send\s+another\s+link|email\s+verification\s+link\s+has\s+been\s+sent/i.test(
            txt
          )
        ) {
          return true;
        }
      }
      return false;
    })
    .catch(() => false);
  if (modalDetected) return true;

  const text = await page.locator('body').innerText({ timeout: 1000 }).catch(() => '');
  return /please\s+verify\s+your\s+email(\s+address|\s+before|\s+to\s+continue)?|we\s+need\s+to\s+verify\s+your\s+email\s+address|an\s+email\s+verification\s+link\s+has\s+been\s+sent\s+to|please\s+click\s+on\s+the\s+link\s+in\s+the\s+message\s+to\s+verify|send\s+another\s+link|resend\s+verification\s+(?:email|link)|request\s+a\s+new\s+verification\s+link/i.test(
    text
  );
}

function extractDirectCreditStrongVerifyUrl(href) {
  const s = String(href || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (/creditstrong\.com$/i.test(u.hostname)) return u.href;
    const redir = u.searchParams.get('redirectUrl') || u.searchParams.get('url') || '';
    if (redir) {
      const inner = new URL(redir);
      if (/creditstrong\.com$/i.test(inner.hostname)) return inner.href;
    }
  } catch {
    /* ignore invalid URL */
  }
  return '';
}

async function verificationOutcome(context, { ignoreTabs = null } = {}) {
  for (const candidate of context.pages()) {
    trackPageNavigations(candidate);
    const text = await candidate.locator('body').innerText({ timeout: 800 }).catch(() => '');
    if (/successfully\s+verified|email\s+(?:has\s+been|is)\s+verified|already\s+verified/i.test(text)) {
      return { state: 'verified', tab: candidate };
    }
    if (
      /link\s+we\s+sent\s+you\s+has\s+expired|verification\s+link\s+(?:has\s+)?expired|link\s+has\s+expired|request\s+a\s+new\s+verification\s+link/i.test(
        text
      )
    ) {
      return { state: 'expired', tab: candidate };
    }
    if (/we'll be right back|temporarily down for maintenance/i.test(text)) {
      return { state: 'maintenance', tab: candidate };
    }
    if (!(ignoreTabs instanceof Set && ignoreTabs.has(candidate))) {
      const netErr = await inspectFrameNetworkError(candidate);
      if (netErr.hasError) {
        return { state: 'unreachable', tab: candidate, reason: netErr.reason };
      }
    }
  }
  return { state: '', tab: null };
}

async function returnToApplication(context, creditPage, shouldStop) {
  const deadline = Date.now() + 45000;
  let confirmed = false;
  while (Date.now() < deadline && !confirmed) {
    checkStop(shouldStop);
    for (const candidate of context.pages()) {
      const text = await candidate.locator('body').innerText({ timeout: 800 }).catch(() => '');
      if (/successfully\s+verified|email\s+(?:has\s+been|is)\s+verified|already\s+verified/i.test(text)) {
        confirmed = true;
        break;
      }
    }
    if (!confirmed) await sleep(500);
  }
  if (!confirmed) return false;
  for (const candidate of [...context.pages()]) {
    if (candidate === creditPage) continue;
    let url = '';
    try {
      url = candidate.url();
    } catch {
      continue;
    }
    const text = await candidate.locator('body').innerText({ timeout: 800 }).catch(() => '');
    if (
      /mail\.com|confirm\/email/i.test(url) ||
      /successfully\s+verified|email\s+(?:has\s+been|is)\s+verified|already\s+verified/i.test(text)
    ) {
      await candidate.close().catch(() => {});
    }
  }
  await activateTabIfHidden(creditPage);
  return true;
}

async function clickVerifyEmail(context, page, shouldStop) {
  checkStop(shouldStop);
  const link = await findVerifyLink(page);
  if (!link) throw new Error('The Verify Email button was not in the message. mail.com is left open.');
  const href = (await link.evaluate((el) => el.href || '').catch(() => '')).trim();
  const beforeUrl = page.url();
  const beforeCount = context.pages().length;
  await realClick(page, link).catch((err) => {
    if (!clickWasInterrupted(err)) throw err;
  });
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    checkStop(shouldStop);
    if (context.pages().length > beforeCount) return href;
    if (page.url() !== beforeUrl) return href;
    await sleep(400);
  }
  if (href && /^https?:/i.test(href)) {
    const tab = await context.newPage();
    await tab.goto(href, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await activateTabIfHidden(tab);
    return href;
  }
  throw new Error('Verify Email was clicked but the link did not open. mail.com is left open.');
}

/** Click "Send another link" / resend control on the Credit Strong verify-email popup when visible. */
export async function nudgeVerificationSend(page, log = null) {
  if (!page) return false;
  const text = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '');
  if (!/verif\w*\s+(your\s+)?email|email\s+verif|verification\s+link|send\s+another\s+link/i.test(text)) return false;
  const resendRe =
    /send\s+another\s+link|resend\s*(verification|email|link)|send\s*(new\s*)?verification|request\s*(a\s*)?new\s*verification/i;
  const btn = page
    .getByRole('button', { name: resendRe })
    .or(page.getByRole('link', { name: resendRe }))
    .or(page.locator('button, a, [role="button"], .p-button, .btn').filter({ hasText: resendRe }))
    .first();
  if (await btn.isVisible().catch(() => false)) {
    await realClick(page, btn).catch(async () => {
      await btn.click({ force: true, timeout: 4000 }).catch(() => {});
    });
    log?.('Clicked "Send another link" on the verify-email popup.');
    await sleep(rand(1200, 2000));
    return true;
  }
  return false;
}

/**
 * Open mail.com beside the Credit Strong tab, sign in, and click Verify Email.
 * If the Verify Email link says "It looks like the link we sent you has expired", either waits for the
 * freshly requested link (when knownUnverifiedGate=true) or clicks Login -> signs into Credit Strong to check/resend.
 */
export async function verifyCreditStrongEmail(
  context,
  { email, password, accountPassword = '', creditPage, knownUnverifiedGate = false, onLog, shouldStop } = {}
) {
  const log = (line) => {
    console.log(line);
    onLog?.(line);
  };
  let unverifiedGateKnown = Boolean(knownUnverifiedGate);
  const expiredHrefs = new Set();
  const existingInbox = await findInboxPage(context, null);
  const page = existingInbox || (await context.newPage());
  await activateTabIfHidden(page);
  try {
    let verified = false;
    for (let round = 1; round <= 4 && !verified; round++) {
      checkStop(shouldStop);
      let signedIn = await findInboxPage(context, page);
      if (signedIn) {
        const inboxHealthy = await ensureHealthyInboxPage(signedIn, shouldStop, log);
        if (!inboxHealthy) {
          signedIn = null;
        }
      }
      if (!signedIn) {
        log(round === 1 ? `Opening mail.com for ${email}` : `Reloading mail.com and retrying sign-in (round ${round}/4)…`);
        try {
          signedIn = await signIn(page, email, password, shouldStop, log, { forceReload: round > 1 });
        } catch (err) {
          if (err.code === 'STOPPED' || err.code === 'MAIL_STILL_LOADING' || shouldStop?.()) throw err;
          signedIn = await findInboxPage(context, page);
          if (!signedIn) {
            log(`${err.message || 'mail.com login did not finish.'} Waiting briefly and reloading mail.com…`);
            await sleepWithStop(3200, shouldStop);
            continue;
          }
          await ensureHealthyInboxPage(signedIn, shouldStop, log);
          log('The inbox opened after the login click. Opening the verification email.');
        }
      } else if (round === 1) {
        log('mail.com inbox is already open. Opening the verification email.');
      }
      await activateTabIfHidden(signedIn);
      let inbox;
      try {
        log('Signed in to mail.com. Staying here until the verification email is opened.');
        inbox = await openVerificationMessage(context, signedIn, shouldStop, { excludeHrefs: expiredHrefs, log });
      } catch (err) {
        if (err.code === 'STOPPED' || shouldStop?.()) throw err;
        log(`${err.message || 'The verification email is not open yet.'} Reloading inbox and trying again.`);
        const tracked = getLastTrackedHttpUrl(signedIn);
        await reloadPageAfterGap(signedIn, {
          fallbackUrl: isMailClientUrl(tracked) ? tracked : 'https://www.mail.com/',
          gapMs: 3200,
          attempt: round,
          maxAttempts: 4,
          reason: 'verification email not visible yet',
          shouldStop,
          log,
        });
        continue;
      }
      for (let attempt = 1; attempt <= 3 && !verified; attempt++) {
        checkStop(shouldStop);
        log(attempt === 1 ? 'Clicking Verify Email in this browser.' : 'Clicking Verify Email again.');
        const preClickTabs = new Set([creditPage, inbox].filter(Boolean));
        let clickedHref = '';
        try {
          clickedHref = await clickVerifyEmail(context, inbox, shouldStop);
        } catch (err) {
          if (err.code === 'STOPPED' || shouldStop?.()) throw err;
          log(`${err.message || 'Verify Email was not clicked.'} Opening the message again.`);
          inbox = await openVerificationMessage(context, inbox, shouldStop, { excludeHrefs: expiredHrefs, log }).catch(
            () => inbox
          );
          continue;
        }
        let until = Date.now() + 22000;
        let verifyTabReloads = 0;
        let outcome = { state: '', tab: null };
        while (Date.now() < until) {
          checkStop(shouldStop);
          outcome = await verificationOutcome(context, { ignoreTabs: preClickTabs });
          if (outcome.state === 'unreachable' && outcome.tab && verifyTabReloads < 3) {
            verifyTabReloads += 1;
            const directVerifyUrl = extractDirectCreditStrongVerifyUrl(clickedHref);
            const fallbackVerifyUrl =
              verifyTabReloads >= 2 && directVerifyUrl ? directVerifyUrl : clickedHref || directVerifyUrl;
            await reloadPageAfterGap(outcome.tab, {
              fallbackUrl: fallbackVerifyUrl || 'https://apply.creditstrong.com/Consumer/home',
              gapMs: 2500 + verifyTabReloads * 1200,
              attempt: verifyTabReloads,
              maxAttempts: 3,
              reason: outcome.reason || "verification link couldn't be reached",
              shouldStop,
              log,
            });
            until = Math.max(until, Date.now() + 14000);
            outcome = { state: '', tab: null };
            continue;
          }
          if (outcome.state) break;
          await sleepWithStop(500, shouldStop);
        }
        if (outcome.state === 'verified') {
          verified = true;
          break;
        }

        if (outcome.state === 'expired') {
          if (clickedHref) expiredHrefs.add(clickedHref);
          const expiredTab = outcome.tab || creditPage || page;

          /* If we already saw "Please verify your email address" on Credit Strong and clicked "Send another link",
             don't re-login on the expired tab — close it and wait in mail.com for the newly sent email! */
          if (unverifiedGateKnown) {
            log('That older email link was expired. Refreshing mail.com inbox for the newly sent verification link…');
            if (expiredTab && expiredTab !== creditPage && expiredTab !== inbox) {
              await expiredTab.close().catch(() => {});
            }
            if (creditPage && (await isCreditStrongEmailGateOnPage(creditPage))) {
              await activateTabIfHidden(creditPage);
              await nudgeVerificationSend(creditPage, log);
            }
            await sleep(4000);
            await activateTabIfHidden(inbox);
            await refreshMailInbox(inbox);
            break;
          }

          log(
            'Verification link shows expired ("It looks like the link we sent you has expired"). Clicking Login to sign in to Credit Strong…'
          );
          await activateTabIfHidden(expiredTab);
          const loginBtn = expiredTab
            .getByRole('button', { name: /^log\s*in$/i })
            .or(expiredTab.getByRole('link', { name: /^log\s*in$/i }))
            .or(expiredTab.locator('button, a, [role="button"]').filter({ hasText: /^\s*log\s*in\s*$/i }))
            .first();
          if (await loginBtn.isVisible().catch(() => false)) {
            await realClick(expiredTab, loginBtn).catch(() => {});
            await sleep(1200);
          }

          if (accountPassword) {
            const shellReady = await openAuthenticatedCreditStrongPage(
              expiredTab,
              'https://apply.creditstrong.com/Consumer/home',
              {
                email,
                password: accountPassword,
                shouldStop,
                log,
                timeoutMs: 32000,
              }
            );
            /* Wait briefly so any async modal ("Please verify your email address") finishes rendering */
            await sleep(1800);

            const signedInOk =
              shellReady &&
              !(await isCreditStrongLoginOrExpired(expiredTab)) &&
              /apply\.creditstrong\.com/i.test(expiredTab.url() || '') &&
              !(await isCreditStrongEmailGateOnPage(expiredTab));

            if (signedInOk) {
              const destUrl = expiredTab.url();
              if (creditPage && creditPage !== expiredTab) {
                await creditPage.goto(destUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
                await expiredTab.close().catch(() => {});
              }
              for (const candidate of [...context.pages()]) {
                if (candidate === (creditPage || expiredTab)) continue;
                const cUrl = (() => {
                  try {
                    return candidate.url();
                  } catch {
                    return '';
                  }
                })();
                if (/mail\.com|confirm\/email/i.test(cUrl)) {
                  await candidate.close().catch(() => {});
                }
              }
              if (creditPage) await activateTabIfHidden(creditPage);
              log('Signed in to Credit Strong — email was already verified earlier! Continuing directly to account checkout.');
              return true;
            }

            /* Signed in, and Credit Strong is showing "Please verify your email address" */
            unverifiedGateKnown = true;
            const nudged = await nudgeVerificationSend(expiredTab, log);
            if (expiredTab !== creditPage && expiredTab !== inbox) {
              await expiredTab.close().catch(() => {});
            }
            if (nudged) {
              log('Requested a new verification link from Credit Strong. Waiting briefly for the new email in mail.com…');
              await sleep(6000);
            }
            await activateTabIfHidden(inbox);
            await refreshMailInbox(inbox);
            break;
          }
        }

        if (outcome.state === 'maintenance') {
          log('The verification page showed maintenance instead of verified. Waiting 15 seconds, then clicking Verify Email again.');
          await sleepWithStop(15000, shouldStop);
        } else {
          log('The verification page did not finish loading properly. Waiting 4 seconds and clicking Verify Email again.');
          await sleepWithStop(4000, shouldStop);
        }
        for (const candidate of [...context.pages()]) {
          if (candidate === creditPage || candidate === inbox) continue;
          const text = await candidate.locator('body').innerText({ timeout: 800 }).catch(() => '');
          const netErr = await inspectFrameNetworkError(candidate);
          if (
            netErr.hasError ||
            !text.trim() ||
            /we'll be right back|temporarily down for maintenance/i.test(text)
          ) {
            await candidate.close().catch(() => {});
          }
        }
        if (!/mail\.com/i.test(inbox.url())) await inbox.goBack({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
        await activateTabIfHidden(inbox);
        if (!(await findVerifyLink(inbox))) {
          inbox = await openVerificationMessage(context, inbox, shouldStop, { excludeHrefs: expiredHrefs, log }).catch(
            () => inbox
          );
        }
      }
    }
    if (!verified) {
      log('The verification email is still not confirmed. This profile stays saved so the next run can open the mailbox again.');
      return false;
    }
    const back = await returnToApplication(context, creditPage || page, shouldStop);
    if (!back) {
      log('Verify Email was clicked, but the confirmation is not on screen yet. Staying off the Credit Strong tab.');
      return false;
    }
    log('Email confirmed. Closed mail.com and returned to the Credit Strong tab.');
    if (creditPage) await activateTabIfHidden(creditPage);
    return true;
  } catch (err) {
    if (err.code === 'MAIL_STILL_LOADING') throw err;
    if (err.code === 'STOPPED' || shouldStop?.()) {
      const stop = new Error('Stopped by user.');
      stop.code = 'STOPPED';
      throw stop;
    }
    log(err.message || 'mail.com verification did not finish.');
    return false;
  }
}
