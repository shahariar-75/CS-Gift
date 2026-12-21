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
  '#login-form input[type="email"]',
  '#login-form input[name="username"]',
  '[data-mod-name="loginform"] input[type="email"]',
  '[data-mod-name="loginform"] input[name="username"]',
  'form[action*="login" i] input[name="username"]',
  'form[action*="login" i] input[type="email"]',
];

const PASSWORD_FIELDS = [
  '#login-password',
  '#login-form input[type="password"]',
  '[data-mod-name="loginform"] input[type="password"]',
  'form[action*="login" i] input[name="password"]',
  'form[action*="login" i] input[type="password"]',
];

const VERIFY_SUBJECT = /please verify your email/i;
const VERIFY_LINK = /verify\s*(?:your\s*|my\s*)?email(?:\s*address)?|confirm\s*(?:your\s*)?email/i;

const MAIL_SIGNUP_OR_WRONG_URL_RE =
  /(?:^https?:\/\/signup\.mail\.com\b)|\/(?:sign-?up|register|registration|create-?account|mail\/create-email-account|premium-?mail)\b/i;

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

function isCoreMailClientFrame(frame) {
  let fUrl = '';
  let fName = '';
  try {
    fUrl = frame.url?.() || '';
    fName = frame.name?.() || '';
  } catch {
    return false;
  }
  if (/ad|banner|sky|promo|oas|gpt|google|safeframe|doubleclick|taboola|outbrain/i.test(`${fName} ${fUrl}`)) {
    return false;
  }
  if (/^https?:\/\/(?:3c-[a-z0-9-]*|webmail[a-z0-9-]*|navigator[a-z0-9-]*)\.mail\.com\b/i.test(fUrl)) {
    return true;
  }
  /* Only treat a chrome-error child frame as a core mail frame if its frame name explicitly identifies the 3c mail client */
  if (/^(chrome-error|edge-error):/i.test(fUrl) && /^(?:3c|mail|webmail|app|thirdPartyFrame_mail)/i.test(fName)) {
    return true;
  }
  return false;
}

/**
 * Checks whether a mail.com page (homepage or webmail inbox) is unreachable or loaded broken/incompletely.
 * Never triggers false-positive reloads for blocked/failed ad iframes when the login controls or inbox UI are already on screen.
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

  const effectiveMode = isMailClientUrl(url) ? 'inbox' : mode;

  if (effectiveMode === 'home') {
    if (!/mail\.com/i.test(url)) {
      return { ok: false, kind: 'unreachable', reason: `not on mail.com (${url})` };
    }
    if (MAIL_SIGNUP_OR_WRONG_URL_RE.test(url)) {
      return { ok: false, kind: 'wrong-page', reason: 'landed on mail.com sign-up page instead of login' };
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
          '#login-form',
          '[data-mod-name="loginform"]',
          'a.button-login',
          'button.button-login',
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

  /* effectiveMode === 'inbox'
     Check whether inbox UI is ALREADY visible first — if Inbox / message list / email pane is on screen,
     NEVER report an error or reload because of third-party/ad sub-iframes! */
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
    /* Allow mail.com frames plus about:blank / about:srcdoc reading-pane frames; skip third-party ad domains */
    if (rUrl && !/^(?:about:|blob:)/i.test(rUrl) && !/mail\.com/i.test(rUrl)) continue;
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
        if (
          /please verify your email|verify email|noreply@creditstrong\.com|no email selected|0 emails|inbox is empty|folder is empty|compose email/i.test(
            txt
          )
        ) {
          hasMailUi = true;
        }
        if (!hasMailUi) {
          for (const el of document.querySelectorAll('a, button, [role="treeitem"], [role="row"], [role="listitem"], tr, li, nav')) {
            if (!isVis(el)) continue;
            const label = `${el.innerText || el.textContent || ''} ${el.getAttribute('title') || ''} ${el.getAttribute('aria-label') || ''}`
              .replace(/\s+/g, ' ')
              .trim();
            if (/\b(inbox|compose|unread|spam|junk|trash|sent|folders|verify your email)\b/i.test(label)) {
              hasMailUi = true;
              break;
            }
          }
        }
        return {
          textLen: txt.length,
          stylesBroken,
          hasMailUi,
          connectionLost: /connection lost|unable to load (mail|messages)/i.test(txt) && !hasMailUi,
        };
      })
      .catch(() => null);

    if (!frameState) continue;
    totalTextLen += frameState.textLen;
    if (frameState.stylesBroken) sawBrokenStyles = true;
    if (frameState.hasMailUi && !frameState.stylesBroken) {
      sawInboxUi = true;
      break;
    }
    if (frameState.connectionLost) {
      return { ok: false, kind: 'broken', reason: 'mail.com webmail connection lost' };
    }
  }

  if (sawInboxUi) {
    return { ok: true, kind: 'ok', reason: '' };
  }

  /* Only if NO inbox UI rendered at all, check if a core mail.com client iframe hit a network error */
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    if (!isCoreMailClientFrame(frame)) continue;
    const frameErr = await inspectFrameNetworkError(frame);
    if (frameErr.hasError) {
      return { ok: false, kind: 'unreachable', reason: `mail.com client frame error (${frameErr.reason})` };
    }
  }

  if (sawBrokenStyles) {
    return { ok: false, kind: 'broken', reason: 'mail.com inbox stylesheets did not load properly' };
  }
  return {
    ok: false,
    kind: 'broken',
    reason: totalTextLen < 20 ? 'mail.com inbox rendered blank' : 'mail.com inbox contents still loading',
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

async function isInputInsideLoginForm(loc) {
  return loc
    .evaluate((el) => {
      if (!(el instanceof HTMLElement)) return false;
      const form = el.closest('form, #login-form, [data-mod-name="loginform"]');
      if (!form) {
        return el.id === 'login-email' || el.id === 'login-password';
      }
      const meta = `${form.id || ''} ${form.className || ''} ${form.getAttribute('action') || ''} ${form.getAttribute('data-mod-name') || ''}`;
      if (/sign-?up|register|registration|create-?account|search/i.test(meta)) return false;
      if (/login|auth|signin/i.test(meta) || el.id === 'login-email' || el.id === 'login-password') return true;
      /* Accept generic form only if it actually pairs an email/username input with a password input */
      return Boolean(form.querySelector('input[type="password"]'));
    })
    .catch(() => false);
}

/** The homepage login panel: label "Email address" strictly inside the login form (never search or sign-up). */
async function emailAddressField(page) {
  const direct = await firstVisible(page, EMAIL_FIELDS);
  if (direct && (await isInputInsideLoginForm(direct))) return direct;

  const candidates = [
    page.locator('#login-form, [data-mod-name="loginform"]').getByRole('textbox', { name: /email address/i }).first(),
    page.getByRole('textbox', { name: /email address/i }).first(),
    page.getByLabel(/email address/i).first(),
    page.locator('form:has(input[type="password"]) input[name="username"], form:has(input[type="password"]) input[type="email"]').first(),
  ];
  for (const loc of candidates) {
    if ((await loc.isVisible().catch(() => false)) && (await isInputInsideLoginForm(loc))) {
      return loc;
    }
  }
  return null;
}

/** The password box in that same login panel (never a sign-up password field). */
async function passwordField(page) {
  const direct = await firstVisible(page, PASSWORD_FIELDS);
  if (direct && (await isInputInsideLoginForm(direct))) return direct;

  const candidates = [
    page.locator('#login-form, [data-mod-name="loginform"]').locator('input[type="password"]').first(),
    page.getByLabel(/^password$/i).first(),
    page.locator('input[type="password"]').first(),
  ];
  for (const loc of candidates) {
    if ((await loc.isVisible().catch(() => false)) && (await isInputInsideLoginForm(loc))) {
      return loc;
    }
  }
  return null;
}

/** Top-right "Log in" opener (explicitly excluding any "Sign up" button or link). */
async function headerLogin(page) {
  const selectors = ['#login-button', 'a.button-login', 'button.button-login', '[data-webdriver="login-button"]'];
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) return loc;
  }
  const candidates = page.locator('header a, header button, nav a, nav button, a, button').filter({
    hasText: /^\s*log\s*in\s*$/i,
  });
  const count = Math.min(await candidates.count().catch(() => 0), 8);
  for (let i = 0; i < count; i++) {
    const item = candidates.nth(i);
    if (!(await item.isVisible().catch(() => false))) continue;
    const safe = await item
      .evaluate((el) => {
        const meta = `${el.id || ''} ${el.className || ''} ${el.getAttribute('href') || ''}`;
        return !/sign-?up|register|create/i.test(meta);
      })
      .catch(() => false);
    if (safe) return item;
  }
  return null;
}

/** Green "Log in" submit button inside the same login form as the password field — never Sign up or a header link. */
async function panelLoginButton(page) {
  const pass = await passwordField(page);
  const form = pass ? pass.locator('xpath=ancestor::form[1]') : null;
  const scopes = [form, page.locator('#login-form, [data-mod-name="loginform"]')].filter(Boolean);

  for (const scope of scopes) {
    const candidates = [
      scope.locator('button.login-submit, #login-submit, input.login-submit').first(),
      scope.locator('button[type="submit"], input[type="submit"]').filter({ hasText: /^\s*(log\s*in|sign\s*in)\s*$/i }).first(),
      scope.locator('button[type="submit"], input[type="submit"]').first(),
      scope.locator('button, [role="button"]').filter({ hasText: /^\s*(log\s*in|sign\s*in)\s*$/i }).first(),
    ];
    for (const btn of candidates) {
      if (!(await btn.isVisible().catch(() => false))) continue;
      const isSafeLoginSubmit = await btn
        .evaluate((el) => {
          const txt = (el.innerText || el.textContent || el.getAttribute('value') || '').replace(/\s+/g, ' ').trim();
          const meta = `${el.id || ''} ${el.className || ''} ${el.getAttribute('href') || ''}`;
          if (/sign\s*up|register|create|free\s+email/i.test(txt)) return false;
          if (/sign-?up|register|create/i.test(meta)) return false;
          return true;
        })
        .catch(() => false);
      if (isSafeLoginSubmit) return btn;
    }
  }
  return null;
}

/**
 * Clicks the green "Log in" submit button safely without `force: true` coordinate clicks
 * (which could hit a "Sign up" hero button underneath if the header dropdown shifts),
 * falling back to direct `form.requestSubmit(submitBtn)` on the login `<form>` itself.
 */
async function submitMailLoginForm(page, passLoc = null) {
  const button = await panelLoginButton(page);
  if (button) {
    const clickedCleanly = await button
      .click({ timeout: 4500 })
      .then(() => true)
      .catch(async (err) => {
        if (clickWasInterrupted(err) && /navigation|target closed|detached/i.test(err?.message || '')) {
          return true;
        }
        return false;
      });
    if (clickedCleanly) return true;

    const domSubmittedFromBtn = await button
      .evaluate((btn) => {
        const form = btn.form || btn.closest('form');
        if (form && typeof form.requestSubmit === 'function') {
          form.requestSubmit(btn instanceof HTMLElement ? btn : undefined);
          return true;
        }
        btn.click();
        return true;
      })
      .catch(() => false);
    if (domSubmittedFromBtn) return true;
  }

  const pf = passLoc || (await passwordField(page));
  if (pf) {
    const domSubmittedFromForm = await pf
      .evaluate((input) => {
        const form = input.closest('form');
        if (!form) return false;
        const meta = `${form.id || ''} ${form.className || ''} ${form.getAttribute('action') || ''}`;
        if (/sign-?up|register|create/i.test(meta)) return false;
        const submitBtn = form.querySelector(
          'button.login-submit, #login-submit, button[type="submit"], input[type="submit"]'
        );
        if (typeof form.requestSubmit === 'function') {
          if (submitBtn) form.requestSubmit(submitBtn);
          else form.requestSubmit();
          return true;
        }
        if (submitBtn && typeof submitBtn.click === 'function') {
          submitBtn.click();
          return true;
        }
        form.submit();
        return true;
      })
      .catch(() => false);
    if (domSubmittedFromForm) return true;

    await pf.press('Enter', { timeout: 1800 }).catch(() => {});
    return true;
  }
  return false;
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

  /* Initial navigation (or forced reload when a prior round saw a broken/logout-error/signup mail.com tab) */
  if (
    forceReload ||
    !/mail\.com/i.test(curUrl) ||
    MAIL_TEMP_LOGIN_ERROR_URL_RE.test(curUrl) ||
    MAIL_SIGNUP_OR_WRONG_URL_RE.test(curUrl)
  ) {
    try {
      if (
        forceReload &&
        /^https?:\/\/[^/]*mail\.com/i.test(curUrl) &&
        !MAIL_TEMP_LOGIN_ERROR_URL_RE.test(curUrl) &&
        !MAIL_SIGNUP_OR_WRONG_URL_RE.test(curUrl)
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

    /* Wait up to 13s on each attempt so slow proxies finish mounting mail.com's login header without needless reloads */
    const settleUntil = Date.now() + 13000;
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
      if (diag.kind === 'wrong-page') {
        await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        continue;
      }
      /* Only break early if the main page itself rendered "This site can't be reached" / 502-504 */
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
    .waitForSelector('#login-button, #login-email, #login-form, [data-mod-name="loginform"], .button-login', {
      timeout: 12000,
    })
    .catch(() => {});

  if (await findInboxPage(page.context(), page)) {
    return { alreadyInbox: true, emailField: null, passField: null };
  }

  let emailField = await emailAddressField(page);
  if (!emailField) {
    const open = await headerLogin(page);
    if (open) {
      /* Click header "Log in" directly without force:true coordinate clicks so we never hit "Sign up" beside it */
      await open.click({ timeout: 5000 }).catch(async () => {
        await open.evaluate((el) => el.click()).catch(() => {});
      });
      await sleepWithStop(rand(450, 900), shouldStop);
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

async function fillLoginCredentialsCleanly(page, fields, email, password) {
  await fields.emailField.click({ timeout: 5000 }).catch(async () => {
    await fields.emailField.focus().catch(() => {});
  });
  await fields.emailField.fill('').catch(() => {});
  await typeLikeHuman(fields.emailField, email, { exact: true });

  await fields.passField.click({ timeout: 5000 }).catch(async () => {
    await fields.passField.focus().catch(() => {});
  });
  await fields.passField.fill('').catch(() => {});
  await typeLikeHuman(fields.passField, password, { exact: true });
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

  await fillLoginCredentialsCleanly(page, fields, email, password);

  let deadline = Date.now() + 70000;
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
    await fillLoginCredentialsCleanly(page, fields, email, password);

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

    /* Check if the post-login redirect hit "This site can't be reached" / 502-504 on the main frame */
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

    /* Recover if an accidental link/redirect sent the tab to mail.com's Sign-up page, /logout?ls=te, or logged-out bounce */
    const hitWrongSignupPage = MAIL_SIGNUP_OR_WRONG_URL_RE.test(landed);
    const hitTempLoginError =
      MAIL_TEMP_LOGIN_ERROR_URL_RE.test(landed) || MAIL_TEMP_LOGIN_ERROR_TEXT_RE.test(body);
    const silentHomepageBounce =
      submitted &&
      lastSubmitAt > 0 &&
      Date.now() - lastSubmitAt > 13000 &&
      !stillOnForm &&
      /^https?:\/\/(www\.)?mail\.com\/?(?:[?#]|$)/i.test(landed) &&
      Boolean(await headerLogin(page));

    if ((hitWrongSignupPage || hitTempLoginError || silentHomepageBounce) && tempLoginRetries < maxTempLoginRetries) {
      const state = await reloadAndRefillLogin(
        hitWrongSignupPage
          ? 'redirected away from login page'
          : MAIL_TEMP_LOGIN_ERROR_TEXT_RE.test(body)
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

    /* Submit the green Log in button once, and wait at least 8s for navigation before ever clicking again */
    const readyForInitialSubmit = !submitted;
    const formStillIdleAfterWait = Boolean(stillOnForm) && submitted && Date.now() - lastSubmitAt > 8000;
    if (readyForInitialSubmit || formStillIdleAfterWait) {
      if (!submitted) console.log('Clicking Log in on mail.com.');
      if (formStillIdleAfterWait && stillOnForm) {
        const curEmailVal = await stillOnForm.inputValue().catch(() => '');
        const pfNow = await passwordField(page);
        const curPassVal = pfNow ? await pfNow.inputValue().catch(() => '') : '';
        if (!curEmailVal || !curPassVal) {
          await fillLoginCredentialsCleanly(
            page,
            { emailField: stillOnForm, passField: pfNow || fields.passField },
            email,
            password
          );
        }
      }
      const pfForSubmit = await passwordField(page);
      await submitMailLoginForm(page, pfForSubmit);
      submitted = true;
      lastSubmitAt = Date.now();
    }
    if (MAIL_TEMP_LOGIN_ERROR_URL_RE.test(landed) && tempLoginRetries >= maxTempLoginRetries) {
      throw new Error('mail.com kept showing a temporary login error after reloading. Returning to retry.');
    }
    await sleepWithStop(650, shouldStop);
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
  const reloadGapsMs = [3200, 4800, 6500];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    checkStop(shouldStop);
    /* Give slow proxies up to 18s for navigator-*.mail.com + 3c-*.mail.com SPA to mount before reloading */
    const settleUntil = Date.now() + 18000;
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
      await sleepWithStop(550, shouldStop);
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
  const rowSelector =
    'tr, li, [role="row"], [role="option"], [role="listitem"], [class*="mail-item" i], [class*="message-item" i], [class*="list-item" i], [data-mail-id], [data-message-id]';
  for (const root of roots) {
    const rows = root.locator(rowSelector).filter({ hasText: VERIFY_SUBJECT });
    const count = Math.min(await rows.count().catch(() => 0), 8);
    for (let i = 0; i < count; i++) {
      const candidate = rows.nth(i);
      if (!(await candidate.isVisible().catch(() => false))) continue;
      const box = await candidate.boundingBox().catch(() => null);
      /* Must be a single message row (not an entire message-list wrapper container) */
      if (box && box.height >= 20 && box.height <= 165 && box.width >= 100) {
        return candidate;
      }
    }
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
    const anchor = root.locator('a, [role="link"]', { hasText: VERIFY_LINK }).first();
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
            if (!(el instanceof HTMLElement)) continue;
            const label = `${el.getAttribute('title') || ''} ${el.getAttribute('aria-label') || ''}`;
            const own = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if (/please verify your email/i.test(label) || (/please verify your email/i.test(own) && own.length < 180)) {
              const rect = el.getBoundingClientRect();
              if (rect.width > 8 && rect.height > 6 && rect.height <= 145) {
                hits.push(el);
              }
            }
            if (el.shadowRoot) visit(el.shadowRoot);
          }
        };
        visit(document);

        const findSingleRowContainer = (el) => {
          let cur = el;
          let bestRow = null;
          while (cur && cur !== document.body && cur !== document.documentElement) {
            const r = cur.getBoundingClientRect();
            if (r.height > 165) break;
            if (
              r.height >= 26 &&
              r.width >= 140 &&
              (cur.matches?.(
                'li, tr, [role="listitem"], [role="row"], [role="option"], [class*="item" i], [class*="row" i], [tabindex]'
              ) ||
                getComputedStyle(cur).cursor === 'pointer')
            ) {
              bestRow = cur;
            }
            cur = cur.parentElement;
          }
          return bestRow;
        };

        const scored = hits
          .map((el) => {
            const row = findSingleRowContainer(el);
            const targetBox = (row || el).getBoundingClientRect();
            return {
              el,
              row,
              top: targetBox.top,
              left: targetBox.left,
              area: targetBox.width * targetBox.height,
              visible: targetBox.width > 10 && targetBox.height > 8 && targetBox.height <= 165,
            };
          })
          .filter((item) => item.visible);

        /* Prefer topmost single row in the message list (newest email) — never an outer wrapper */
        scored.sort((a, b) => {
          const aHasRow = a.row ? 0 : 1;
          const bHasRow = b.row ? 0 : 1;
          if (aHasRow !== bHasRow) return aHasRow - bHasRow;
          if (Math.abs(a.top - b.top) > 10) return a.top - b.top;
          return a.area - b.area;
        });

        const best = scored[0];
        if (!best) return false;
        const targets = [best.el, best.row].filter(Boolean);
        for (const el of targets) {
          const r = el.getBoundingClientRect();
          const clientX = r.left + Math.min(Math.max(24, r.width * 0.42), 200);
          const clientY = r.top + r.height * 0.5;
          const evtInit = { bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0 };
          if (typeof PointerEvent === 'function') {
            el.dispatchEvent(new PointerEvent('pointerdown', evtInit));
            el.dispatchEvent(new PointerEvent('pointerup', evtInit));
          }
          el.dispatchEvent(new MouseEvent('mousedown', evtInit));
          el.dispatchEvent(new MouseEvent('mouseup', evtInit));
          el.dispatchEvent(new MouseEvent('click', evtInit));
        }
        return true;
      })
      .catch(() => false);
    if (clicked) return true;
  }
  return false;
}

/** Click the Credit Strong row inside mail.com's message list (targeting subject text area, avoiding avatar/checkbox & star icon). */
async function clickVerificationSubject(page, { doubleClick = false } = {}) {
  const subject = await findSubject(page);
  if (subject) {
    await subject.scrollIntoViewIfNeeded().catch(() => {});
    const box = await subject.boundingBox().catch(() => null);
    if (box && box.width > 40 && box.height > 8 && box.height <= 165) {
      /* Aim at the subject/sender text column (avoiding far-left avatar/checkbox and far-right star button) */
      const safePos = {
        x: box.width > 160 ? Math.min(Math.max(62, box.width * 0.42), 210) : Math.max(12, box.width * 0.45),
        y: Math.max(4, box.height * 0.5),
      };
      if (doubleClick) {
        await subject.dblclick({ position: safePos, timeout: 5000 }).catch(() => {});
      } else {
        await subject.click({ position: safePos, timeout: 6000 }).catch(async (err) => {
          if (!clickWasInterrupted(err)) throw err;
          await domClickVerificationSubject(page);
        });
      }
    } else {
      await subject.click({ timeout: 6000 }).catch(async () => {
        await domClickVerificationSubject(page);
      });
    }
    await sleep(950);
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
      .getByRole('link', { name: /^inbox(?:\s+\d+)?$/i })
      .or(root.getByRole('treeitem', { name: /^inbox(?:\s+\d+)?$/i }))
      .first();
    if (await folder.isVisible().catch(() => false)) {
      await folder.click({ timeout: 4000 }).catch(() => {});
      await sleep(rand(450, 900));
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
        'button[title*="refresh" i], a[title*="refresh" i], [role="button"][title*="refresh" i], [aria-label*="refresh" i], [data-webdriver*="refresh" i]'
      )
      .first();
    if (await refreshBtn.isVisible().catch(() => false)) {
      await refreshBtn.click({ timeout: 4000 }).catch(() => {});
      await sleep(rand(500, 950));
      return;
    }
  }
  await clickInboxFolder(page);
}

async function openVerificationMessage(context, loginPage, shouldStop, { excludeHrefs = null, log = null } = {}) {
  const hasExclusions = excludeHrefs instanceof Set && excludeHrefs.size > 0;
  const deadline = Date.now() + 105_000;
  let lookedInSpam = false;
  let passes = 0;
  let inboxReloadCount = 0;
  const maxInboxReloads = 2;

  while (Date.now() < deadline) {
    checkStop(shouldStop);
    const inbox = (await findInboxPage(context, loginPage)) || loginPage;
    await activateTabIfHidden(inbox);

    /* Fast check first: if the Verify Email button is ALREADY loaded and visible in the reading pane, use it right away! */
    const existingLink = await findVerifyLink(inbox);
    if (existingLink) {
      const existingHref = (await existingLink.evaluate((el) => el.href || '').catch(() => '')).trim();
      if (!hasExclusions || !existingHref || !excludeHrefs.has(existingHref)) {
        return inbox;
      }
    }

    /* Only reload the browser tab if the MAIN page itself crashed to "This site can't be reached" / 502-504
       (never reload when the inbox UI / email list is already rendered on screen!) */
    const mainErr = await inspectFrameNetworkError(inbox);
    if (mainErr.hasError && inboxReloadCount < maxInboxReloads) {
      inboxReloadCount += 1;
      const tracked = getLastTrackedHttpUrl(inbox);
      await reloadPageAfterGap(inbox, {
        fallbackUrl: isMailClientUrl(tracked) ? tracked : 'https://www.mail.com/',
        gapMs: 2800 + inboxReloadCount * 1400,
        attempt: inboxReloadCount,
        maxAttempts: maxInboxReloads,
        reason: mainErr.reason,
        shouldStop,
        log,
      });
      await ensureHealthyInboxPage(inbox, shouldStop, log);
    }

    /* Do NOT hit the in-app Refresh button on pass 0 when an unexcluded verification email may already be sitting in the list */
    const subjectAlreadyVisible = !hasExclusions && Boolean(await findSubject(inbox));
    if (!subjectAlreadyVisible && (hasExclusions || (passes > 0 && passes % 3 === 0))) {
      await refreshMailInbox(inbox);
    }
    passes += 1;

    for (const candidate of mailPages(context, inbox)) {
      if (!(await clickVerificationSubject(candidate))) continue;
      await activateTabIfHidden(candidate);

      /* Wait patiently (up to 24s) for the right-hand reading pane to finish loading the email content — ZERO page reloads! */
      const clickStartedAt = Date.now();
      const linkDeadline = clickStartedAt + (hasExclusions ? 11000 : 24000);
      let reclicked = false;
      let doubleClicked = false;
      let sawExcludedOnly = false;

      while (Date.now() < linkDeadline) {
        checkStop(shouldStop);
        const link = await findVerifyLink(candidate);
        if (link) {
          const href = (await link.evaluate((el) => el.href || '').catch(() => '')).trim();
          if (!hasExclusions || !href || !excludeHrefs.has(href)) {
            return candidate;
          }
          sawExcludedOnly = true;
          break;
        }

        /* Only abort waiting early if the main tab itself crashed to a network error screen */
        const tabErr = await inspectFrameNetworkError(candidate);
        if (tabErr.hasError) {
          break;
        }

        const elapsed = Date.now() - clickStartedAt;
        if (!reclicked && elapsed > 2200 && (await noEmailSelectedVisible(candidate))) {
          reclicked = true;
          await clickVerificationSubject(candidate);
        } else if (!doubleClicked && elapsed > 5500 && (await noEmailSelectedVisible(candidate))) {
          doubleClicked = true;
          await clickVerificationSubject(candidate, { doubleClick: true });
        }

        const roots = [candidate, ...candidate.frames().filter((frame) => frame !== candidate.mainFrame())];
        for (const root of roots) {
          const images = root
            .getByRole('button', { name: /load external images|display images|show images|show content/i })
            .first();
          if (await images.isVisible().catch(() => false)) {
            await images.click({ timeout: 3500 }).catch(() => {});
            break;
          }
        }
        await sleepWithStop(500, shouldStop);
      }

      if (sawExcludedOnly) {
        /* Older link was expired; gently use mail.com's own refresh icon on the next pass (no full page reload) */
        continue;
      }
    }

    if (!lookedInSpam && Date.now() > deadline - 50000) {
      lookedInSpam = true;
      const spam = inbox.getByRole('link', { name: /spam|junk/i }).or(inbox.getByText(/^spam$|^junk$/i)).first();
      if (await spam.isVisible().catch(() => false)) await realClick(inbox, spam).catch(() => {});
    }
    await sleepWithStop(hasExclusions ? 2400 : 1800, shouldStop);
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
        const inboxDiag = await diagnoseMailPage(signedIn, 'inbox');
        if (inboxDiag.ok) {
          /* Inbox UI is loaded fine — use in-app folder refresh instead of reloading the whole webmail page */
          log(`${err.message || 'The verification email is not open yet.'} Refreshing inbox…`);
          await refreshMailInbox(signedIn).catch(() => {});
          await sleepWithStop(2200, shouldStop);
        } else {
          log(`${err.message || 'The verification email is not open yet.'} Reloading broken inbox and trying again.`);
          const tracked = getLastTrackedHttpUrl(signedIn);
          await reloadPageAfterGap(signedIn, {
            fallbackUrl: isMailClientUrl(tracked) ? tracked : 'https://www.mail.com/',
            gapMs: 3200,
            attempt: round,
            maxAttempts: 4,
            reason: inboxDiag.reason || 'inbox did not render cleanly',
            shouldStop,
            log,
          });
        }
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
