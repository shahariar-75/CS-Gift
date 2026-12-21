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
const VERIFY_LINK =
  /verify\s*(?:your\s*|my\s*)?(?:email|account|address)?(?:\s*address|\s*now)?|confirm\s*(?:your\s*|my\s*)?(?:email|account|address)/i;

const MAIL_SIGNUP_OR_WRONG_URL_RE =
  /(?:^https?:\/\/signup\.mail\.com\b)|\/(?:sign-?up|register|registration|create-?account|mail\/create-email-account|premium-?mail)\b/i;

/**
 * True when a mail.com tab wandered onto a marketing/content subpage (such as
 * `mail.com/security/spam-filter`, `/features/...`, `/email/...`, `/cloud/...`, `/support/...`, `/blog/...`)
 * rather than the root `https://www.mail.com/` login portal or a `navigator/3c` webmail inbox.
 */
function isMailMarketingSubpage(url) {
  const s = String(url || '').trim();
  if (!s) return false;
  if (MAIL_SIGNUP_OR_WRONG_URL_RE.test(s)) return true;
  if (isMailClientUrl(s)) return false;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    if (!(host === 'mail.com' || host === 'www.mail.com')) return false;
    const p = (u.pathname || '/').replace(/\/+$/, '') || '/';
    if (p === '/' || p === '/int') return false;
    if (/^\/(?:login|logout)\b/i.test(p)) return false;
    return true;
  } catch {
    return false;
  }
}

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

function safePageUrl(target) {
  try {
    return target?.url?.() || '';
  } catch {
    return '';
  }
}

/**
 * Matches ad network domains, ad-serving frame names, and ad path tokens without
 * ever false-matching hexadecimal `sid=...` query strings (which frequently contain "ad").
 */
const AD_HOST_RE =
  /(?:^|\.)(?:dl-mail\.com|otta\.mail\.com|ads?\.mail\.com|adserver\.mail\.com|ads?\.gmx\.[a-z.]+|uimserv\.net|adition\.com|yieldlab\.net|stroeer\.de|googlesyndication\.com|doubleclick\.net|googleadservices\.com|googletagservices\.com|googletagmanager\.com|google-analytics\.com|criteo\.(?:com|net)|pubmatic\.com|rubiconproject\.com|openx\.net|adnxs\.com|taboola\.com|outbrain\.com|amazon-adsystem\.com|smartadserver\.com|moatads\.com|btloader\.com|2mdn\.net|casalemedia\.com|indexww\.com|3lift\.com|adsrvr\.org|bidswitch\.net|mathtag\.com|rlcdn\.com|demdex\.net|krxd\.net|scorecardresearch\.com|quantserve\.com|iasds01\.com)$/i;

const AD_TOKEN_RE =
  /(?:^|[^a-z0-9])(?:ads?|adslot|ad-slot|adserver|adition|adframe|adcontainer|ad-container|adsby|google_ads|safeframe|doubleclick|googlesyndication|uimserv|yieldlab|criteo|pubmatic|rubicon|taboola|outbrain|banner|skyscraper|leaderboard|sponsor|fif|utif)(?:[^a-z0-9]|$)/i;

const MAIL_CONTENT_FRAME_NAME_RE =
  /^(?:mail|3c|webmail|thirdPartyFrame_mail|detail|mail-detail|maildetail|mailbody|message|msgbody|body|preview|reader)/i;

/**
 * Tracks non-core child frames (such as `about:blank` ad slots hanging mid-navigation)
 * that timed out during `evalFrameFast`, skipping them briefly so subsequent polls take ~10ms.
 */
const hangingFrameSkipUntil = new WeakMap();

function isCoreWebmailHost(hostname) {
  return /^(?:(?:3c-[a-z0-9-]*|navigator[a-z0-9-]*|webmail[a-z0-9-]*|bap[a-z0-9.-]*)\.(?:mail\.com|gmx\.com|gmx\.net|ui-portal\.de))$/i.test(
    String(hostname || '')
  );
}

/**
 * True when a child `Frame` is an advertisement or third-party tracker iframe that
 * mail.com embeds above/beside the inbox list and on the homepage.
 * IMPORTANT: Never exclude `*.gmx.com` / `*.gmx.net` / `*.ui-portal.de` or other reading-pane
 * sandbox frames where mail.com renders the opened email HTML body!
 */
export function isLikelyAdFrame(frame) {
  if (!frame) return true;
  try {
    const page = frame.page?.();
    if (page && frame === page.mainFrame()) return false;
  } catch {
    return true;
  }

  let fUrl = '';
  let fName = '';
  try {
    fUrl = frame.url?.() || '';
    fName = frame.name?.() || '';
  } catch {
    return true;
  }

  if (fName && MAIL_CONTENT_FRAME_NAME_RE.test(fName)) {
    return false;
  }

  if (fName && AD_TOKEN_RE.test(fName)) {
    return true;
  }

  if (!fUrl || /^(?:about:|blob:|data:)/i.test(fUrl)) {
    return false;
  }

  if (/^(?:chrome-error|edge-error):/i.test(fUrl)) {
    /* Sub-frame network errors inside an already-open page are dead ad iframes unless explicitly named as a mail/detail frame */
    return !MAIL_CONTENT_FRAME_NAME_RE.test(fName);
  }

  try {
    const u = new URL(fUrl);
    const host = u.hostname.toLowerCase();
    const pathname = u.pathname || '/';

    if (AD_HOST_RE.test(host)) return true;

    /* Never classify core navigator / 3c / gmx mail client or mailbody paths as ad frames (even if query `sid` has hex "ad") */
    if (isCoreWebmailHost(host) && !AD_TOKEN_RE.test(pathname)) {
      return false;
    }
    if (/mailbody|mail-detail|message|mail\/client/i.test(pathname)) {
      return false;
    }

    if (AD_TOKEN_RE.test(pathname)) return true;
  } catch {
    return false;
  }

  return false;
}

/**
 * Returns all candidate frames on a mail.com page (main frame + non-ad child frames),
 * temporarily skipping any `about:blank` child frame that recently hung mid-navigation.
 */
function getNonAdMailFrames(page, { includeSkipped = false } = {}) {
  if (!page) return [];
  let main = null;
  let all = [];
  try {
    main = page.mainFrame();
    all = page.frames();
  } catch {
    return [];
  }
  const now = Date.now();
  const out = [];
  if (main) out.push(main);

  for (const f of all) {
    if (!f || f === main) continue;
    if (isLikelyAdFrame(f)) continue;
    if (!includeSkipped) {
      const skip = hangingFrameSkipUntil.get(f);
      const curUrl = safePageUrl(f);
      if (skip && skip.until > now && skip.url === curUrl) {
        continue;
      }
    }
    out.push(f);
  }
  return out;
}

/**
 * Evaluates `pageFunction` inside `frame` with a hard wall-clock timeout so a hanging
 * mid-navigation ad iframe (`about:blank` waiting on a dead proxy ad server) NEVER stalls the bot.
 */
async function evalFrameFast(frame, pageFunction, arg = undefined, timeoutMs = 1300) {
  if (!frame) return null;
  const targetFrame = typeof frame.mainFrame === 'function' ? frame.mainFrame() : frame;
  const startUrl = safePageUrl(targetFrame);
  let isMain = false;
  try {
    isMain = targetFrame === targetFrame.page?.()?.mainFrame?.();
  } catch {
    isMain = false;
  }

  let timer = null;
  const sentinel = Symbol('FRAME_EVAL_TIMEOUT');
  try {
    const res = await Promise.race([
      targetFrame.evaluate(pageFunction, arg).catch(() => null),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(sentinel), timeoutMs);
      }),
    ]);
    if (res === sentinel) {
      /* Cache non-core child frames (like `about:blank` ad slots stuck mid-navigation) for 8s so polling stays instant */
      let recordSkip = !isMain;
      if (recordSkip && startUrl) {
        try {
          if (isCoreWebmailHost(new URL(startUrl).hostname)) recordSkip = false;
        } catch {
          /* about:blank or relative */
        }
      }
      if (recordSkip) {
        hangingFrameSkipUntil.set(targetFrame, { url: startUrl, until: Date.now() + 2500 });
      }
      return null;
    }
    hangingFrameSkipUntil.delete(targetFrame);
    return res;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Runs `worker(frame)` across `frames` concurrently and resolves immediately as soon
 * as ANY frame returns a truthy result — without waiting for slower or hanging ad frames!
 */
async function raceFramesFirstTruthy(frames, worker) {
  if (!Array.isArray(frames) || frames.length === 0) return null;
  return new Promise((resolve) => {
    let pending = frames.length;
    let settled = false;
    for (const frame of frames) {
      Promise.resolve()
        .then(() => worker(frame))
        .then((val) => {
          if (!settled && val) {
            settled = true;
            resolve(val);
            return;
          }
          pending -= 1;
          if (!settled && pending <= 0) {
            settled = true;
            resolve(null);
          }
        })
        .catch(() => {
          pending -= 1;
          if (!settled && pending <= 0) {
            settled = true;
            resolve(null);
          }
        });
    }
  });
}

/**
 * Converts frame-local `(relX, relY)` viewport coordinates into top-level `page` viewport
 * coordinates by walking `frame.frameElement()` up to `page.mainFrame()`.
 */
async function framePointToPagePoint(page, targetFrame, relX, relY) {
  if (!page || !targetFrame || !Number.isFinite(relX) || !Number.isFinite(relY)) return null;
  let x = relX;
  let y = relY;
  let cur = targetFrame;
  let guard = 0;

  while (cur && cur !== page.mainFrame() && guard < 8) {
    guard += 1;
    let timer = null;
    const frameOffset = await Promise.race([
      (async () => {
        const elHandle = await cur.frameElement();
        if (!elHandle) return null;
        try {
          return await elHandle.evaluate((el) => {
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return {
              x: r.left + (el.clientLeft || 0) + (parseFloat(cs.paddingLeft) || 0),
              y: r.top + (el.clientTop || 0) + (parseFloat(cs.paddingTop) || 0),
              width: r.width,
              height: r.height,
            };
          });
        } finally {
          await elHandle.dispose().catch(() => {});
        }
      })().catch(() => null),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), 1100);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!frameOffset || frameOffset.width <= 0 || frameOffset.height <= 0) return null;
    x += frameOffset.x;
    y += frameOffset.y;
    cur = cur.parentFrame();
  }

  if (cur !== page.mainFrame()) return null;
  const vp = page.viewportSize?.() || { width: 1400, height: 900 };
  if (x < 2 || y < 2 || x > vp.width + 200 || y > vp.height + 200) return null;
  return { x, y };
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
  const info = await evalFrameFast(
    root,
    () => {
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
    },
    undefined,
    1400
  );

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
  if (!frame || isLikelyAdFrame(frame)) return false;
  let fUrl = '';
  let fName = '';
  try {
    fUrl = frame.url?.() || '';
    fName = frame.name?.() || '';
  } catch {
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
    if (MAIL_SIGNUP_OR_WRONG_URL_RE.test(url) || isMailMarketingSubpage(url)) {
      const hasInlineLoginInput = await page
        .locator('#login-email, #login-form input[name="username"], [data-mod-name="loginform"] input[type="password"]')
        .first()
        .isVisible()
        .catch(() => false);
      if (!hasInlineLoginInput) {
        return { ok: false, kind: 'wrong-page', reason: `landed on mail.com subpage (${url}) instead of login page` };
      }
    }
    const homeHealth = await evalFrameFast(
      page,
      () => {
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
            if (/^(log\s*in|sign\s*in|email\s+address|to\s+inbox|go\s+to\s+inbox)$/i.test(t)) {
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
      },
      undefined,
      1800
    );

    if (!homeHealth || !homeHealth.ready) {
      return { ok: false, kind: 'broken', reason: 'document not ready' };
    }
    if (homeHealth.hasTemporaryError) {
      return { ok: false, kind: 'broken', reason: 'mail.com showed an error page' };
    }
    if (homeHealth.stylesBroken) {
      return { ok: false, kind: 'broken', reason: 'mail.com stylesheets failed to load' };
    }
    if (!homeHealth.hasLoginControl) {
      return { ok: false, kind: 'broken', reason: 'mail.com homepage contents/login controls did not load properly' };
    }
    return { ok: true, kind: 'ok', reason: '' };
  }

  /* effectiveMode === 'inbox'
     Evaluate all non-ad frames IN PARALLEL with a short per-frame timeout and shadow-DOM piercing.
     The instant ANY frame renders the inbox UI or email list, return ok=true immediately without
     waiting on hanging ad iframes above/beside the email list! */
  const candidateFrames = getNonAdMailFrames(page);

  const inspectInboxFrame = (frame) =>
    evalFrameFast(
      frame,
      () => {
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

        let hasMailUi =
          /please verify your email|verify email|noreply@creditstrong\.com|no email selected|please click on an email|0 emails|inbox is empty|folder is empty|compose email|search options/i.test(
            txt
          );

        const landmarkSel =
          'input[placeholder*="find" i], input[placeholder*="search" i], [data-webdriver*="mail" i], [data-webdriver*="folder" i], [data-webdriver*="inbox" i], [class*="mail-list" i], [class*="messagelist" i]';
        if (!hasMailUi) {
          for (const lm of document.querySelectorAll(landmarkSel)) {
            if (isVis(lm)) {
              hasMailUi = true;
              break;
            }
          }
        }

        if (!hasMailUi) {
          const checkRoot = (root) => {
            const nodes = root.querySelectorAll
              ? root.querySelectorAll(
                  'a, button, [role="treeitem"], [role="row"], [role="listitem"], [role="option"], [role="button"], tr, li, nav, span'
                )
              : [];
            for (const el of nodes) {
              if (!isVis(el)) continue;
              const label = `${el.innerText || el.textContent || ''} ${el.getAttribute('title') || ''} ${el.getAttribute('aria-label') || ''}`
                .replace(/\s+/g, ' ')
                .trim();
              if (
                label.length <= 180 &&
                /\b(inbox|compose|unread|favorites|spam|junk|trash|sent|drafts|folders|verify your email)\b/i.test(label)
              ) {
                return true;
              }
            }
            const allEls = root.querySelectorAll ? root.querySelectorAll('*') : [];
            for (const host of allEls) {
              if (host.shadowRoot && checkRoot(host.shadowRoot)) return true;
            }
            return false;
          };
          hasMailUi = checkRoot(document);
        }

        return {
          textLen: txt.length,
          stylesBroken,
          hasMailUi,
          healthyUi: Boolean(hasMailUi && !stylesBroken),
          connectionLost: /connection lost|unable to load (mail|messages)/i.test(txt) && !hasMailUi,
        };
      },
      undefined,
      1250
    );

  /* Fast path: resolves in ~10ms as soon as 3c-*.mail.com has inbox UI, even if an ad frame hangs forever */
  const healthyHit = await raceFramesFirstTruthy(candidateFrames, async (frame) => {
    const st = await inspectInboxFrame(frame);
    return st && st.healthyUi ? st : null;
  });
  if (healthyHit) {
    return { ok: true, kind: 'ok', reason: '' };
  }

  /* Slow path only when NO frame showed inbox UI yet: gather non-blocking states to diagnose why */
  const states = (await Promise.all(candidateFrames.map((f) => inspectInboxFrame(f)))).filter(Boolean);
  let sawBrokenStyles = false;
  let totalTextLen = 0;
  for (const frameState of states) {
    totalTextLen += frameState.textLen;
    if (frameState.stylesBroken) sawBrokenStyles = true;
    if (frameState.connectionLost) {
      return { ok: false, kind: 'broken', reason: 'mail.com webmail connection lost' };
    }
  }

  /* Only if NO inbox UI rendered at all, check if a core mail.com client iframe hit a network error */
  const coreFrames = page.frames().filter((f) => f !== page.mainFrame() && isCoreMailClientFrame(f));
  const coreErrors = await Promise.all(coreFrames.map((f) => inspectFrameNetworkError(f)));
  for (const frameErr of coreErrors) {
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
  {
    fallbackUrl = 'https://www.mail.com/',
    preferFallbackUrl = false,
    pageLabel = 'mail.com',
    gapMs = 3000,
    attempt = 1,
    maxAttempts = 4,
    reason = '',
    shouldStop,
    log,
  } = {}
) {
  trackPageNavigations(page);
  const waitSec = (gapMs / 1000).toFixed(1);
  if (log) {
    log(
      `${pageLabel} page issue (${reason || "site can't be reached / incomplete load"}) — waiting ${waitSec}s and reloading (${attempt}/${maxAttempts})…`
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
  const targetUrl =
    preferFallbackUrl && /^https?:\/\//i.test(fallbackUrl)
      ? fallbackUrl
      : /^https?:\/\//i.test(curUrl)
        ? curUrl
        : /^https?:\/\//i.test(trackedUrl)
          ? trackedUrl
          : fallbackUrl;

  try {
    if (preferFallbackUrl && /^https?:\/\//i.test(fallbackUrl)) {
      await page.goto(fallbackUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    } else if (/^https?:\/\//i.test(curUrl)) {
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

  /* Do not wait for window 'load' — hanging ad iframes on mail.com block 'load' indefinitely */
  await page.waitForLoadState('domcontentloaded', { timeout: 3500 }).catch(() => {});
  await sleepWithStop(rand(450, 900), shouldStop);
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
  const frames = getNonAdMailFrames(page);
  const hit = await raceFramesFirstTruthy(frames, async (frame) => {
    const matchedSel = await evalFrameFast(
      frame,
      (sels) => {
        const isVis = (el) => {
          if (!(el instanceof HTMLElement)) return false;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
          const r = el.getBoundingClientRect();
          return r.width > 6 && r.height > 6;
        };
        for (const sel of sels) {
          const el = document.querySelector(sel);
          if (el && isVis(el)) return sel;
        }
        return '';
      },
      selectors,
      1000
    );
    return matchedSel ? { frame, sel: matchedSel } : null;
  });
  if (!hit) return null;
  const loc = hit.frame.locator(hit.sel).first();
  if (await loc.isVisible().catch(() => false)) return loc;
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

function getConsentCandidateFrames(page) {
  if (!page) return [];
  let main = null;
  let all = [];
  try {
    main = page.mainFrame();
    all = page.frames();
  } catch {
    return [];
  }
  const now = Date.now();
  const out = [];
  if (main) out.push(main);

  for (const f of all) {
    if (!f || f === main) continue;
    const fUrl = safePageUrl(f);
    let fName = '';
    try {
      fName = f.name?.() || '';
    } catch {
      continue;
    }
    const isConsentFrameHint =
      /permission|consent|privacy|plus\.mail\.com|plus\.gmx|onetrust|sourcepoint|cmp/i.test(`${fName} ${fUrl}`);
    if (!isConsentFrameHint && isLikelyAdFrame(f)) continue;

    const skip = hangingFrameSkipUntil.get(f);
    if (!isConsentFrameHint && skip && skip.until > now && skip.url === fUrl) {
      continue;
    }
    out.push(f);
  }
  return out;
}

async function hasVisiblePermissionOverlayShell(page) {
  return Boolean(
    await evalFrameFast(
      page,
      () => {
        const sel =
          'iframe.permission-core-iframe, iframe#thirdPartyFrame_permission, iframe[name="permission"], [id*="permission" i][class*="layer" i], [class*="permission-layer" i]';
        for (const el of document.querySelectorAll(sel)) {
          if (!(el instanceof HTMLElement)) continue;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) continue;
          const r = el.getBoundingClientRect();
          if (r.width >= 240 && r.height >= 180) return true;
        }
        return false;
      },
      undefined,
      700
    )
  );
}

async function locateMailConsentAgreeButton(page) {
  const frames = getConsentCandidateFrames(page);
  const markerId = `consent_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

  return raceFramesFirstTruthy(frames, async (frame) => {
    const res = await evalFrameFast(
      frame,
      ({ tagMarker }) => {
        const isVis = (el) => {
          if (!(el instanceof HTMLElement)) return false;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
          const r = el.getBoundingClientRect();
          return r.width >= 36 && r.height >= 16;
        };

        const clearMarkers = (root) => {
          const old = root.querySelectorAll ? root.querySelectorAll('[data-csgift-privacy-agree]') : [];
          for (const node of old) node.removeAttribute('data-csgift-privacy-agree');
          const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
          for (const host of all) {
            if (host.shadowRoot) clearMarkers(host.shadowRoot);
          }
        };

        const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
        const hasPrivacyContext =
          /we\s+care\s+about\s+your\s+privacy|partners?\s+store\s+and\s+access\s+personal\s+data|tracking\s+technologies|partners?\s+process\s+data|cookie|consent|privacy\s+policy/i.test(
            bodyText
          );

        const explicitSelectors = [
          'button#save-all-pur',
          '#save-all-pur',
          '#onetrust-accept-btn-handler',
          'button.save-all-pur',
          'button[data-testid*="uc-accept-all" i]',
        ];

        let chosen = null;
        let chosenLabel = '';

        const searchRoot = (root) => {
          for (const sel of explicitSelectors) {
            const direct = root.querySelector ? root.querySelector(sel) : null;
            if (direct instanceof HTMLElement && isVis(direct)) {
              const lbl = (direct.innerText || direct.textContent || direct.getAttribute('value') || 'Agree and continue')
                .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
                .replace(/\s+/g, ' ')
                .trim();
              if (!/edit\s+settings|manage|reject|decline/i.test(lbl)) {
                chosen = direct;
                chosenLabel = lbl || 'Agree and continue';
                return true;
              }
            }
          }

          const nodes = root.querySelectorAll
            ? root.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"]')
            : [];
          for (const el of nodes) {
            if (!(el instanceof HTMLElement) || !isVis(el)) continue;
            const label = (
              el.innerText ||
              el.textContent ||
              el.getAttribute('value') ||
              el.getAttribute('aria-label') ||
              ''
            )
              .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
              .replace(/\s+/g, ' ')
              .trim();
            if (!label || label.length > 70) continue;
            if (/edit\s+settings|manage|customize|reject|decline|upgrade|sign\s*up|download|more\s+options/i.test(label)) {
              continue;
            }

            const exactConsentCta =
              /^(?:agree\s*(?:and|&)\s*continue|accept\s*(?:and|&)\s*continue|accept\s+all(?:\s*(?:and|&)\s*continue|\s+cookies)?|agree\s+to\s+all|allow\s+all(?:\s+cookies)?|i\s+agree)$/i.test(
                label
              );
            const contextualShortCta = hasPrivacyContext && /^(?:agree|accept)$/i.test(label);

            if (exactConsentCta || contextualShortCta) {
              chosen = el;
              chosenLabel = label;
              return true;
            }
          }

          const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
          for (const host of all) {
            if (host.shadowRoot && searchRoot(host.shadowRoot)) return true;
          }
          return false;
        };

        searchRoot(document);
        if (!chosen) return null;

        clearMarkers(document);
        chosen.setAttribute('data-csgift-privacy-agree', tagMarker);
        chosen.scrollIntoView?.({ block: 'center', inline: 'nearest' });
        const r = chosen.getBoundingClientRect();
        return {
          markerId: tagMarker,
          label: chosenLabel,
          relX: r.left + r.width * 0.5,
          relY: r.top + r.height * 0.5,
        };
      },
      { tagMarker: markerId },
      900
    );
    return res ? { frame, ...res } : null;
  });
}

/**
 * Detects and clicks mail.com's blue "Agree and continue" ("We Care About Your Privacy!") popup
 * across main frame, Shadow DOM, and nested permission iframes (`iframe.permission-core-iframe` -> `plus.mail.com/lt`).
 */
export async function dismissCookies(page, log = null) {
  if (!page) return false;
  let hit = await locateMailConsentAgreeButton(page);

  /* If the outer permission overlay iframe just mounted over the inbox while its inner button is still rendering, wait up to 2.5s */
  if (!hit && (await hasVisiblePermissionOverlayShell(page))) {
    const waitUntil = Date.now() + 2500;
    while (!hit && Date.now() < waitUntil) {
      await sleep(240);
      hit = await locateMailConsentAgreeButton(page);
    }
  }
  if (!hit) return false;

  const loc = hit.frame.locator(`[data-csgift-privacy-agree="${hit.markerId}"]`).first();
  let clicked = false;

  if (await loc.isVisible().catch(() => false)) {
    await loc.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    clicked = await loc
      .click({ timeout: 3500 })
      .then(() => true)
      .catch(async () => {
        return loc
          .click({ force: true, timeout: 2500 })
          .then(() => true)
          .catch(() => false);
      });
  }

  if (!clicked) {
    const pagePt = await framePointToPagePoint(page, hit.frame, hit.relX, hit.relY);
    if (pagePt) {
      await page.mouse.click(pagePt.x, pagePt.y, { delay: 40 }).catch(() => {});
      clicked = true;
    }
  }

  /* Fallback DOM click if the button is still visible after 350ms */
  await sleep(350);
  if (await loc.isVisible().catch(() => false)) {
    await evalFrameFast(
      hit.frame,
      (mId) => {
        const btn = document.querySelector(`[data-csgift-privacy-agree="${mId}"]`);
        if (btn instanceof HTMLElement) btn.click();
      },
      hit.markerId,
      800
    );
  }

  log?.(`Clicked "${hit.label || 'Agree and continue'}" on mail.com privacy popup.`);
  await sleep(rand(320, 620));
  return true;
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

/**
 * If a saved browser profile already has an active mail.com login cookie on `www.mail.com`,
 * mail.com renders a "To Inbox" / "Inbox" shortcut instead of requiring email+password again.
 */
async function tryEnterExistingMailSession(page, shouldStop) {
  const existingTab = await findInboxPage(page.context(), page);
  if (existingTab) return existingTab;

  const toInboxBtn = page
    .locator(
      'a[href*="navigator"][href*="mail.com"], a[data-webdriver*="inbox" i], button[data-webdriver*="inbox" i], a.button-inbox, button.button-inbox'
    )
    .or(page.getByRole('link', { name: /^\s*(?:to\s+inbox|go\s+to\s+inbox|open\s+inbox)\s*$/i }))
    .or(page.getByRole('button', { name: /^\s*(?:to\s+inbox|go\s+to\s+inbox|open\s+inbox)\s*$/i }))
    .first();

  if (await toInboxBtn.isVisible().catch(() => false)) {
    await toInboxBtn.click({ timeout: 4500 }).catch(() => {});
    const waitUntil = Date.now() + 8000;
    while (Date.now() < waitUntil) {
      checkStop(shouldStop);
      const found = await findInboxPage(page.context(), page);
      if (found) return found;
      await sleepWithStop(400, shouldStop);
    }
  }
  return null;
}

/**
 * Recovers immediately if mail.com wandered onto a marketing subpage (like `mail.com/security/spam-filter`):
 * clicks the top-right "Log in" button first, and if that doesn't open the login form/page, navigates
 * straight to `https://www.mail.com/`.
 */
async function recoverFromMailSubpageToLogin(page, shouldStop, log) {
  let curUrl = '';
  try {
    curUrl = page.url() || '';
  } catch {
    curUrl = '';
  }
  if (!MAIL_SIGNUP_OR_WRONG_URL_RE.test(curUrl) && !isMailMarketingSubpage(curUrl)) {
    return false;
  }
  log?.(`mail.com opened subpage (${curUrl.split('?')[0]}) — clicking top-right Log in to return to login page…`);
  const topLogin = await headerLogin(page);
  if (topLogin) {
    await topLogin.click({ timeout: 4000 }).catch(async () => {
      await topLogin.evaluate((el) => el.click()).catch(() => {});
    });
    const waitLogin = Date.now() + 3800;
    while (Date.now() < waitLogin) {
      checkStop(shouldStop);
      if (await findInboxPage(page.context(), page)) return true;
      if (await emailAddressField(page)) return true;
      const nowUrl = page.url() || '';
      if (!isMailMarketingSubpage(nowUrl) && !MAIL_SIGNUP_OR_WRONG_URL_RE.test(nowUrl) && nowUrl !== curUrl) {
        break;
      }
      await sleepWithStop(350, shouldStop);
    }
  }
  const afterUrl = page.url() || '';
  if (
    !(await emailAddressField(page)) &&
    !(await findInboxPage(page.context(), page)) &&
    (isMailMarketingSubpage(afterUrl) || MAIL_SIGNUP_OR_WRONG_URL_RE.test(afterUrl) || !/^https?:\/\/(www\.)?mail\.com\/?$/i.test(afterUrl))
  ) {
    await page.goto('https://www.mail.com/', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    await sleepWithStop(450, shouldStop);
  }
  return true;
}

async function openMailHome(page, shouldStop, log, { forceReload = false } = {}) {
  trackPageNavigations(page);
  const HOME_URL = 'https://www.mail.com/';
  const maxAttempts = 5;
  const reloadGapsMs = [2800, 4200, 5800, 7500];

  /* If an inbox tab is already signed in anywhere in this browser profile, never force a homepage visit */
  if (!forceReload && (await findInboxPage(page.context(), page))) {
    return;
  }

  let curUrl = '';
  try {
    curUrl = page.url() || '';
  } catch {
    curUrl = '';
  }

  if (!forceReload && (MAIL_SIGNUP_OR_WRONG_URL_RE.test(curUrl) || isMailMarketingSubpage(curUrl))) {
    await recoverFromMailSubpageToLogin(page, shouldStop, log);
    curUrl = page.url() || '';
  }

  /* Initial navigation (or forced reload when a prior round saw a broken/logout-error/subpage mail.com tab) */
  if (
    forceReload ||
    !/mail\.com/i.test(curUrl) ||
    MAIL_TEMP_LOGIN_ERROR_URL_RE.test(curUrl) ||
    MAIL_SIGNUP_OR_WRONG_URL_RE.test(curUrl) ||
    isMailMarketingSubpage(curUrl)
  ) {
    try {
      if (
        forceReload &&
        /^https?:\/\/[^/]*mail\.com/i.test(curUrl) &&
        !MAIL_TEMP_LOGIN_ERROR_URL_RE.test(curUrl) &&
        !MAIL_SIGNUP_OR_WRONG_URL_RE.test(curUrl) &&
        !isMailMarketingSubpage(curUrl)
      ) {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 50000 });
      } else {
        await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 55000 });
      }
      await sleepWithStop(350, shouldStop);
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
      if (await findInboxPage(page.context(), page)) return;
      await dismissCookies(page, log).catch(() => {});
      diag = await diagnoseMailPage(page, 'home');
      if (diag.ok) {
        if (attempt > 1) {
          log?.(`mail.com loaded properly after ${attempt - 1} reload(s).`);
        }
        return;
      }
      if (diag.kind === 'wrong-page') {
        await recoverFromMailSubpageToLogin(page, shouldStop, log);
        if (await findInboxPage(page.context(), page)) return;
        if (await emailAddressField(page)) return;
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
  await dismissCookies(page, log);

  if (MAIL_SIGNUP_OR_WRONG_URL_RE.test(page.url() || '') || isMailMarketingSubpage(page.url() || '')) {
    await recoverFromMailSubpageToLogin(page, shouldStop, log);
  }

  const reusedInbox = await tryEnterExistingMailSession(page, shouldStop);
  if (reusedInbox) {
    return { alreadyInbox: true, emailField: null, passField: null };
  }

  await page
    .waitForSelector('#login-button, #login-email, #login-form, [data-mod-name="loginform"], .button-login', {
      timeout: 12000,
    })
    .catch(() => {});

  if (await tryEnterExistingMailSession(page, shouldStop)) {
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
    const deadline = Date.now() + 7500;
    while (!emailField && Date.now() < deadline) {
      checkStop(shouldStop);
      if (await findInboxPage(page.context(), page)) return { alreadyInbox: true, emailField: null, passField: null };
      await dismissCookies(page, log).catch(() => {});
      /* If clicking header controls navigated to a marketing subpage like /security/spam-filter, recover right away */
      if (isMailMarketingSubpage(page.url() || '') || MAIL_SIGNUP_OR_WRONG_URL_RE.test(page.url() || '')) {
        await recoverFromMailSubpageToLogin(page, shouldStop, log);
      }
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

  const alreadySignedIn = await tryEnterExistingMailSession(page, shouldStop);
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
      await sleepWithStop(400, shouldStop);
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

    /* Recover if an accidental link/redirect sent the tab to a mail.com subpage (e.g. /security/spam-filter), Sign-up page, /logout?ls=te, or logged-out bounce */
    const hitWrongSignupPage = MAIL_SIGNUP_OR_WRONG_URL_RE.test(landed) || (!stillOnForm && isMailMarketingSubpage(landed));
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
    /* Give slow proxies up to 22s for navigator-*.mail.com + 3c-*.mail.com SPA to mount before ever reloading */
    const settleUntil = Date.now() + 22000;
    let diag = { ok: false, kind: 'broken', reason: 'loading inbox' };

    while (Date.now() < settleUntil) {
      checkStop(shouldStop);
      await dismissCookies(inbox, log).catch(() => {});
      diag = await diagnoseMailPage(inbox, 'inbox');
      if (diag.ok) {
        await dismissCookies(inbox, log).catch(() => {});
        if (attempt > 1) {
          log?.(`mail.com inbox recovered after ${attempt - 1} reload(s).`);
        }
        return true;
      }
      if (diag.kind === 'unreachable') {
        break;
      }
      await sleepWithStop(450, shouldStop);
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

/**
 * Unwraps mail.com / GMX `deref-mail.com` & `deref-gmx.com/r/?to=...` wrappers so we can
 * both deduplicate expired links accurately and bypass broken dereferrer proxy hops.
 */
export function unwrapVerificationHref(href) {
  const s = String(href || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (/creditstrong\.com$/i.test(u.hostname)) return u.href;
    const isMailDeref =
      /(?:^|\.)deref-(?:mail|gmx|web)\.[a-z.]+$/i.test(u.hostname) ||
      (/(?:mail\.com|gmx\.[a-z.]+)$/i.test(u.hostname) && /(?:dereferrer|redirect|^\/r\/)/i.test(u.pathname));
    const redir =
      u.searchParams.get('to') ||
      u.searchParams.get('redirectUrl') ||
      u.searchParams.get('url') ||
      u.searchParams.get('target') ||
      u.searchParams.get('u') ||
      '';
    if (redir) {
      const inner = new URL(redir);
      if (/^https?:$/i.test(inner.protocol) && (isMailDeref || /creditstrong\.com$/i.test(inner.hostname))) {
        return inner.href;
      }
    }
  } catch {
    /* ignore invalid URL */
  }
  return '';
}

function isHrefExcluded(href, excludeHrefs) {
  if (!(excludeHrefs instanceof Set) || excludeHrefs.size === 0 || !href) return false;
  if (excludeHrefs.has(href)) return true;
  const unwrapped = unwrapVerificationHref(href);
  return Boolean(unwrapped && excludeHrefs.has(unwrapped));
}

/**
 * Parallel, shadow-DOM-piercing, ad-blind scan across all non-ad frames for the
 * Credit Strong "Please verify your email" row in mail.com's message list.
 */
async function locateVerificationSubjectInFrames(
  page,
  { rowOrdinal = 0, dispatchDomClick = false, doubleClick = false } = {}
) {
  const frames = getNonAdMailFrames(page);
  return raceFramesFirstTruthy(frames, async (frame) => {
    const res = await evalFrameFast(
      frame,
      ({ ordinal, fireDom, dbl }) => {
        const adRe =
          /(?:^|[^a-z0-9])(?:ads?|adslot|ad-slot|adcontainer|ad-container|list-mail-ad|mail-ad|adsby|adition|banner|sponsor|promoted|advertisement|skyscraper)(?:[^a-z0-9]|$)/i;
        const isVis = (el) => {
          if (!(el instanceof HTMLElement)) return false;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
          const r = el.getBoundingClientRect();
          return r.width > 8 && r.height >= 6;
        };
        const parentAcrossShadow = (node) => {
          if (!node) return null;
          if (node.parentElement) return node.parentElement;
          const root = node.getRootNode?.();
          return root && root.host instanceof HTMLElement ? root.host : null;
        };
        const isAdNode = (node) => {
          let cur = node;
          let depth = 0;
          while (cur && depth < 14) {
            depth += 1;
            if (cur instanceof HTMLElement) {
              const tag = cur.tagName;
              if (tag === 'IFRAME' || tag === 'INS') return true;
              const meta = `${cur.id || ''} ${typeof cur.className === 'string' ? cur.className : ''} ${cur.getAttribute('data-testid') || ''} ${cur.getAttribute('data-webdriver') || ''} ${cur.getAttribute('aria-label') || ''}`;
              if (adRe.test(meta)) return true;
              if (
                cur.hasAttribute('data-ad') ||
                cur.hasAttribute('data-ad-slot') ||
                cur.hasAttribute('data-google-query-id')
              ) {
                return true;
              }
            }
            cur = parentAcrossShadow(cur);
          }
          return false;
        };

        const hits = [];
        const visit = (root) => {
          const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
          for (const el of nodes) {
            if (!(el instanceof HTMLElement)) continue;
            if (el.shadowRoot) visit(el.shadowRoot);
            if (!isVis(el) || isAdNode(el)) continue;
            const rect = el.getBoundingClientRect();
            if (rect.height > 165) continue;
            const label = `${el.getAttribute('title') || ''} ${el.getAttribute('aria-label') || ''}`
              .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
              .trim();
            const own = (el.innerText || el.textContent || '')
              .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
              .replace(/\s+/g, ' ')
              .trim();
            const combined = `${label} ${own}`.trim();
            if (!combined || combined.length > 260) continue;
            const matchesVerifySubject =
              /please\s+verify\s+your\s+email/i.test(combined) ||
              (/noreply@creditstrong\.com|credit\s*strong/i.test(combined) &&
                /verify\s+your\s+email|confirm\s+your\s+email/i.test(combined));
            if (matchesVerifySubject) {
              hits.push(el);
            }
          }
        };
        visit(document);
        if (!hits.length) return null;

        const findSingleRowContainer = (el) => {
          let cur = el;
          let bestRow = null;
          let depth = 0;
          while (cur && cur !== document.body && cur !== document.documentElement && depth < 12) {
            depth += 1;
            if (isAdNode(cur)) return null;
            const r = cur.getBoundingClientRect();
            if (r.height > 165) break;
            if (
              r.height >= 24 &&
              r.width >= 110 &&
              (cur.matches?.(
                'li, tr, [role="listitem"], [role="row"], [role="option"], [class*="mail-item" i], [class*="message-item" i], [class*="list-item" i], [class*="item" i], [class*="row" i], [data-mail-id], [data-message-id], [tabindex]'
              ) ||
                getComputedStyle(cur).cursor === 'pointer')
            ) {
              bestRow = cur;
            }
            cur = parentAcrossShadow(cur);
          }
          return bestRow;
        };

        /* Deduplicate hits belonging to the same message row */
        const byRow = new Map();
        for (const el of hits) {
          const row = findSingleRowContainer(el);
          const anchor = row || el;
          const box = anchor.getBoundingClientRect();
          if (box.width <= 16 || box.height < 8 || box.height > 165) continue;
          const existing = byRow.get(anchor);
          const elRect = el.getBoundingClientRect();
          const elArea = elRect.width * elRect.height;
          if (!existing || (el !== anchor && elRect.width >= 40 && elArea < existing.subjectArea)) {
            byRow.set(anchor, {
              anchor,
              row,
              subjectEl: el,
              subjectArea: elArea,
              top: box.top,
              area: box.width * box.height,
            });
          }
        }

        const rows = [...byRow.values()];
        if (!rows.length) return null;

        /* Sort strictly top-to-bottom so row 0 is ALWAYS the topmost (newest, e.g. 08:50 AM) Credit Strong email */
        rows.sort((a, b) => {
          const aHasRow = a.row ? 0 : 1;
          const bHasRow = b.row ? 0 : 1;
          if (aHasRow !== bHasRow) return aHasRow - bHasRow;
          if (Math.abs(a.top - b.top) > 8) return a.top - b.top;
          return a.area - b.area;
        });

        const chosen = rows[Math.min(Math.max(0, ordinal), rows.length - 1)];
        if (!chosen) return null;

        chosen.anchor.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        const rowRect = chosen.anchor.getBoundingClientRect();
        const subjRect = chosen.subjectEl.getBoundingClientRect();

        /* Aim directly at the subject text column, avoiding left avatar/checkbox, right star icon, and any ad above */
        let relX;
        let relY;
        if (
          chosen.subjectEl !== chosen.anchor &&
          subjRect.width >= 36 &&
          subjRect.height >= 8 &&
          subjRect.height <= 80 &&
          subjRect.top >= rowRect.top - 2 &&
          subjRect.bottom <= rowRect.bottom + 2
        ) {
          relX = subjRect.left + Math.min(Math.max(18, subjRect.width * 0.42), 165);
          relY = subjRect.top + subjRect.height * 0.5;
        } else {
          relX =
            rowRect.left +
            (rowRect.width > 160
              ? Math.min(Math.max(68, rowRect.width * 0.42), Math.max(72, rowRect.width - 56))
              : rowRect.width * 0.48);
          relY = rowRect.top + rowRect.height * 0.52;
        }

        if (fireDom) {
          const targets =
            chosen.subjectEl && chosen.subjectEl !== chosen.anchor
              ? [chosen.subjectEl, chosen.anchor]
              : [chosen.anchor];
          for (const t of targets) {
            const evtInit = {
              bubbles: true,
              cancelable: true,
              composed: true,
              view: window,
              clientX: relX,
              clientY: relY,
              button: 0,
              detail: dbl ? 2 : 1,
            };
            if (typeof PointerEvent === 'function') {
              t.dispatchEvent(new PointerEvent('pointerdown', evtInit));
              t.dispatchEvent(new PointerEvent('pointerup', evtInit));
            }
            t.dispatchEvent(new MouseEvent('mousedown', evtInit));
            t.dispatchEvent(new MouseEvent('mouseup', evtInit));
            t.dispatchEvent(new MouseEvent('click', evtInit));
            if (dbl) {
              t.dispatchEvent(new MouseEvent('dblclick', evtInit));
            }
          }
        }

        return {
          relX,
          relY,
          totalRows: rows.length,
        };
      },
      { ordinal: rowOrdinal, fireDom: dispatchDomClick, dbl: doubleClick },
      1300
    );
    return res ? { frame, ...res } : null;
  });
}

async function hasVerificationSubject(page) {
  return Boolean(await locateVerificationSubjectInFrames(page));
}

/**
 * Parallel, shadow-DOM-piercing scan across all non-ad frames (including `*.gmx.com`,
 * `mailbody`, `about:srcdoc`, and `about:blank` reading-pane iframes) for the green "Verify Email" button.
 */
async function locateVerifyLinkInFrames(page, { excludeHrefs = null, dispatchDomClick = false } = {}) {
  const excludedList = excludeHrefs instanceof Set ? [...excludeHrefs] : [];
  /* Always includeSkipped=true here so a newly loaded reading-pane iframe is never missed;
     raceFramesFirstTruthy resolves in ~10ms as soon as the reading-pane frame answers! */
  const frames = getNonAdMailFrames(page, { includeSkipped: true });
  const markerId = `vbtn_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

  /* First look for an actionable (non-excluded) external Verify Email link across all frames in parallel */
  const validHit = await raceFramesFirstTruthy(frames, async (frame) => {
    const res = await evalFrameFast(
      frame,
      ({ verifyLinkReSrc, excludedArr, fireDom, tagMarker }) => {
        const verifyLinkRe = new RegExp(verifyLinkReSrc, 'i');
        const excludedSet = new Set(excludedArr || []);

        const unwrap = (rawHref) => {
          const s = String(rawHref || '').trim();
          if (!s) return '';
          try {
            const u = new URL(s, document.baseURI || location.href);
            if (/creditstrong\.com$/i.test(u.hostname)) return u.href;
            const isDeref =
              /(?:^|\.)deref-(?:mail|gmx|web)\.[a-z.]+$/i.test(u.hostname) ||
              (/(?:mail\.com|gmx\.[a-z.]+)$/i.test(u.hostname) && /(?:dereferrer|redirect|^\/r\/)/i.test(u.pathname));
            const redir =
              u.searchParams.get('to') ||
              u.searchParams.get('redirectUrl') ||
              u.searchParams.get('url') ||
              u.searchParams.get('target') ||
              u.searchParams.get('u') ||
              '';
            if (redir) {
              const inner = new URL(redir);
              if (/^https?:$/i.test(inner.protocol) && (isDeref || /creditstrong\.com$/i.test(inner.hostname))) {
                return inner.href;
              }
            }
          } catch {
            /* ignore */
          }
          return '';
        };

        const isInternalWebmailHref = (rawHref, unwrappedHref) => {
          if (unwrappedHref) return false;
          try {
            const u = new URL(rawHref, document.baseURI || location.href);
            if (!/^https?:$/i.test(u.protocol)) return true;
            const h = u.hostname.toLowerCase();
            /* Reject internal mail.com / gmx.com webmail UI links (such as inbox list subject anchors!) */
            if (/(?:^|\.)(?:mail\.com|gmx\.com|gmx\.net|gmx\.de|ui-portal\.de)$/i.test(h)) {
              if (!/(?:dereferrer|redirect|^\/r\/)/i.test(u.pathname)) return true;
            }
            return false;
          } catch {
            return true;
          }
        };

        const isVis = (el) => {
          if (!(el instanceof HTMLElement)) return false;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
          const r = el.getBoundingClientRect();
          return r.width > 12 && r.height > 8;
        };

        const isGreenishButton = (el) => {
          const checkBg = (node) => {
            if (!(node instanceof HTMLElement)) return false;
            const bg = getComputedStyle(node).backgroundColor || '';
            const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
            if (!m) return false;
            const r = Number(m[1]);
            const g = Number(m[2]);
            const b = Number(m[3]);
            return g >= 110 && g > r + 20 && g > b + 20;
          };
          return checkBg(el) || checkBg(el.parentElement);
        };

        const candidates = [];
        const visit = (root) => {
          /* Only inspect real external links (`a[href]`, `area[href]`, `[role="link"]`), never inbox UI buttons */
          const nodes = root.querySelectorAll ? root.querySelectorAll('a[href], area[href], [role="link"]') : [];
          for (const el of nodes) {
            if (!(el instanceof HTMLElement)) continue;
            if (!isVis(el)) continue;
            const rawHref = (
              el instanceof HTMLAnchorElement || el instanceof HTMLAreaElement
                ? el.href || ''
                : el.getAttribute('href') || ''
            ).trim();
            if (!rawHref || !/^https?:\/\//i.test(rawHref)) continue;

            const unwrapped = unwrap(rawHref);
            if (isInternalWebmailHref(rawHref, unwrapped)) continue;

            const effectiveHref = unwrapped || rawHref;
            const imgAlts = [...el.querySelectorAll('img[alt]')]
              .map((img) => img.getAttribute('alt') || '')
              .join(' ');
            const label = `${el.innerText || el.textContent || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${imgAlts}`
              .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
              .replace(/\s+/g, ' ')
              .trim();

            if (
              /unsubscribe|privacy\s+policy|terms\s+of|contact\s+us|manage\s+preferences|change\s+email|view\s+in\s+browser/i.test(
                label
              )
            ) {
              continue;
            }

            /* Button/CTA label should be concise (not an entire email body container) */
            const textMatch = label.length <= 95 && verifyLinkRe.test(label);
            const hrefMatch =
              /confirm\/email|verify[-_]?email/i.test(effectiveHref) ||
              (/creditstrong\.com/i.test(effectiveHref) && /confirm|verify|token|email/i.test(effectiveHref));

            if (!textMatch && !hrefMatch) continue;

            const excluded =
              (rawHref && excludedSet.has(rawHref)) || (unwrapped && excludedSet.has(unwrapped));
            const green = isGreenishButton(el);
            let priority = 3;
            if (textMatch && green) priority = 0;
            else if (textMatch && hrefMatch) priority = 1;
            else if (textMatch) priority = 2;

            candidates.push({
              el,
              href: rawHref,
              unwrappedHref: unwrapped,
              excluded,
              inShadow: el.getRootNode?.() !== document,
              priority,
            });
          }
          const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
          for (const host of all) {
            if (host.shadowRoot) visit(host.shadowRoot);
          }
        };
        visit(document);

        if (!candidates.length) return null;
        candidates.sort((a, b) => {
          if (a.excluded !== b.excluded) return a.excluded ? 1 : -1;
          return a.priority - b.priority;
        });

        const best = candidates[0];
        if (best.excluded) {
          return { excludedOnly: true, href: best.href, unwrappedHref: best.unwrappedHref };
        }

        const clearMarkers = (root) => {
          const marked = root.querySelectorAll ? root.querySelectorAll('[data-csgift-verify-target]') : [];
          for (const old of marked) old.removeAttribute('data-csgift-verify-target');
          const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
          for (const host of all) {
            if (host.shadowRoot) clearMarkers(host.shadowRoot);
          }
        };
        clearMarkers(document);
        if (tagMarker) {
          best.el.setAttribute('data-csgift-verify-target', tagMarker);
        }

        best.el.scrollIntoView?.({ block: 'center', inline: 'nearest' });
        const r = best.el.getBoundingClientRect();
        const relX = r.left + r.width * 0.5;
        const relY = r.top + r.height * 0.5;

        if (fireDom) {
          best.el.click();
        }

        return {
          excludedOnly: false,
          href: best.href,
          rawHref: best.href,
          unwrappedHref: best.unwrappedHref,
          markerId: tagMarker || '',
          relX,
          relY,
        };
      },
      {
        verifyLinkReSrc: VERIFY_LINK.source,
        excludedArr: excludedList,
        fireDom: dispatchDomClick,
        tagMarker: markerId,
      },
      1400
    );
    if (!res || res.excludedOnly) return null;
    return { frame, ...res };
  });

  if (validHit) return validHit;

  /* If exclusions exist and no non-excluded link matched, check quickly whether an excluded link is open */
  if (excludedList.length > 0) {
    const excludedHit = await raceFramesFirstTruthy(frames, async (frame) => {
      const res = await evalFrameFast(
        frame,
        ({ verifyLinkReSrc, excludedArr }) => {
          const verifyLinkRe = new RegExp(verifyLinkReSrc, 'i');
          const excludedSet = new Set(excludedArr || []);
          for (const el of document.querySelectorAll('a[href]')) {
            const raw = el.href || '';
            const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if ((verifyLinkRe.test(txt) || /confirm\/email|creditstrong\.com/i.test(raw)) && excludedSet.has(raw)) {
              return { excludedOnly: true, href: raw };
            }
          }
          return null;
        },
        { verifyLinkReSrc: VERIFY_LINK.source, excludedArr: excludedList },
        900
      );
      return res ? { frame, ...res } : null;
    });
    if (excludedHit) return excludedHit;
  }

  return null;
}

async function noEmailSelectedVisible(page) {
  const frames = getNonAdMailFrames(page);
  const found = await raceFramesFirstTruthy(frames, async (frame) =>
    evalFrameFast(
      frame,
      () => {
        const isVis = (el) => {
          if (!(el instanceof HTMLElement)) return false;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
          const r = el.getBoundingClientRect();
          return r.width > 12 && r.height > 8;
        };
        const check = (root) => {
          const txt = (root === document ? document.body?.innerText || '' : '').replace(/\s+/g, ' ');
          if (root === document && !/no email selected|please click on an email/i.test(txt)) {
            /* Still check shadow roots in case web components wrap the empty state */
          }
          const nodes = root.querySelectorAll ? root.querySelectorAll('div, p, span, h1, h2, h3, h4, section') : [];
          for (const el of nodes) {
            if (!isVis(el)) continue;
            const own = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if (own.length <= 140 && /no email selected|please click on an email/i.test(own)) {
              return true;
            }
          }
          const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
          for (const host of all) {
            if (host.shadowRoot && check(host.shadowRoot)) return true;
          }
          return false;
        };
        return check(document);
      },
      undefined,
      1050
    )
  );
  return Boolean(found);
}

/**
 * Click the Credit Strong row inside mail.com's message list (targeting subject text area,
 * completely ignoring any ad slot above the message list, avatar/checkbox on the left, and star on the right).
 */
async function clickVerificationSubject(page, { doubleClick = false, rowOrdinal = 0 } = {}) {
  const hit = await locateVerificationSubjectInFrames(page, {
    rowOrdinal,
    dispatchDomClick: false,
    doubleClick,
  });
  if (!hit) return null;

  let clickedViaMouse = false;
  const pagePt = await framePointToPagePoint(page, hit.frame, hit.relX, hit.relY);
  if (pagePt) {
    if (doubleClick) {
      await page.mouse.dblclick(pagePt.x, pagePt.y, { delay: 55 }).catch(() => {});
    } else {
      await page.mouse.click(pagePt.x, pagePt.y, { delay: 45 }).catch(() => {});
    }
    clickedViaMouse = true;
  }

  if (!clickedViaMouse) {
    await locateVerificationSubjectInFrames(page, {
      rowOrdinal,
      dispatchDomClick: true,
      doubleClick,
    });
    return hit;
  }

  await sleep(680);
  if (await noEmailSelectedVisible(page)) {
    await locateVerificationSubjectInFrames(page, {
      rowOrdinal,
      dispatchDomClick: true,
      doubleClick,
    });
  }
  return hit;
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

async function clickMailControlInFrames(page, matcherFn, arg = undefined) {
  const pageUrl = safePageUrl(page);
  const frames = getNonAdMailFrames(page).filter((f) => isMailClientUrl(safePageUrl(f) || pageUrl));
  const hit = await raceFramesFirstTruthy(frames, async (frame) => {
    const pt = await evalFrameFast(frame, matcherFn, arg, 1100);
    return pt ? { frame, ...pt } : null;
  });
  if (!hit) return false;
  const pagePt = await framePointToPagePoint(page, hit.frame, hit.relX, hit.relY);
  if (pagePt) {
    await page.mouse.click(pagePt.x, pagePt.y, { delay: 40 }).catch(() => {});
  }
  await sleep(rand(420, 820));
  return true;
}

async function clickInboxFolder(page) {
  await clickMailControlInFrames(page, () => {
    const isVis = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
      const r = el.getBoundingClientRect();
      return r.width > 12 && r.height > 10 && r.height < 90;
    };
    const search = (root) => {
      const nodes = root.querySelectorAll
        ? root.querySelectorAll('a, button, [role="treeitem"], [role="link"], [role="button"], li')
        : [];
      for (const el of nodes) {
        if (!isVis(el)) continue;
        const txt = `${el.innerText || el.textContent || ''} ${el.getAttribute('title') || ''} ${el.getAttribute('aria-label') || ''}`
          .replace(/\s+/g, ' ')
          .trim();
        if (/^inbox(?:\s+\d+)?(?:\s+unread.*)?$/i.test(txt)) {
          el.scrollIntoView?.({ block: 'nearest' });
          const r = el.getBoundingClientRect();
          el.click();
          return { relX: r.left + r.width * 0.45, relY: r.top + r.height * 0.5 };
        }
      }
      const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
      for (const host of all) {
        if (host.shadowRoot) {
          const hit = search(host.shadowRoot);
          if (hit) return hit;
        }
      }
      return null;
    };
    return search(document);
  });
}

async function refreshMailInbox(page) {
  const clickedRefresh = await clickMailControlInFrames(page, () => {
    const isVis = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
      const r = el.getBoundingClientRect();
      return r.width > 8 && r.height > 8 && r.height < 90;
    };
    const sel =
      'button[title*="refresh" i], a[title*="refresh" i], [role="button"][title*="refresh" i], [aria-label*="refresh" i], [data-webdriver*="refresh" i], [class*="refresh" i]';
    const search = (root) => {
      const nodes = root.querySelectorAll ? root.querySelectorAll(sel) : [];
      for (const el of nodes) {
        if (!isVis(el)) continue;
        const r = el.getBoundingClientRect();
        el.click();
        return { relX: r.left + r.width * 0.5, relY: r.top + r.height * 0.5 };
      }
      const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
      for (const host of all) {
        if (host.shadowRoot) {
          const hit = search(host.shadowRoot);
          if (hit) return hit;
        }
      }
      return null;
    };
    return search(document);
  });
  if (!clickedRefresh) {
    await clickInboxFolder(page);
  }
}

async function clickLoadExternalImagesIfPresent(page) {
  const frames = getNonAdMailFrames(page);
  await raceFramesFirstTruthy(frames, async (frame) =>
    evalFrameFast(
      frame,
      () => {
        const isVis = (el) => {
          if (!(el instanceof HTMLElement)) return false;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') return false;
          const r = el.getBoundingClientRect();
          return r.width > 16 && r.height > 10;
        };
        const search = (root) => {
          const nodes = root.querySelectorAll ? root.querySelectorAll('button, a, [role="button"]') : [];
          for (const el of nodes) {
            if (!isVis(el)) continue;
            const txt = (el.innerText || el.textContent || el.getAttribute('aria-label') || '')
              .replace(/\s+/g, ' ')
              .trim();
            if (/^(?:load\s+external\s+images|display\s+images|show\s+images|show\s+content)$/i.test(txt)) {
              el.click();
              return true;
            }
          }
          const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
          for (const host of all) {
            if (host.shadowRoot && search(host.shadowRoot)) return true;
          }
          return false;
        };
        return search(document);
      },
      undefined,
      900
    )
  );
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
    await dismissCookies(inbox, log).catch(() => {});

    /* Fast parallel check first: if a valid Verify Email button is ALREADY visible in the reading pane, use it immediately! */
    const existingLink = await locateVerifyLinkInFrames(inbox, { excludeHrefs });
    if (existingLink && !existingLink.excludedOnly) {
      return inbox;
    }

    /* Only reload the browser tab if the MAIN page itself crashed to "This site can't be reached" / 502-504
       (NEVER reload because of broken/hanging ad iframes or when the inbox UI / email list is rendered!) */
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

    /* Do NOT hit the in-app Refresh button on pass 0 when an unexcluded verification email is already visible in the list */
    const subjectAlreadyVisible = !hasExclusions && (await hasVerificationSubject(inbox));
    if (!subjectAlreadyVisible && (hasExclusions || (passes > 0 && passes % 3 === 0))) {
      await refreshMailInbox(inbox);
    }
    passes += 1;

    for (const candidate of mailPages(context, inbox)) {
      let rowOrdinal = 0;
      let maxOrdinalsToTry = 1;

      while (rowOrdinal < maxOrdinalsToTry) {
        await dismissCookies(candidate, log).catch(() => {});
        const clickedRow = await clickVerificationSubject(candidate, { rowOrdinal });
        if (!clickedRow) break;
        if (hasExclusions && clickedRow.totalRows > 1) {
          maxOrdinalsToTry = Math.min(clickedRow.totalRows, 2);
        }
        await activateTabIfHidden(candidate);

        /* Wait patiently (up to 24s) for the right-hand reading pane to finish loading the email content — ZERO page reloads! */
        const clickStartedAt = Date.now();
        const linkDeadline = clickStartedAt + (hasExclusions ? 11000 : 24000);
        let reclicked = false;
        let doubleClicked = false;
        let triedExternalImages = false;
        let sawExcludedOnly = false;

        while (Date.now() < linkDeadline) {
          checkStop(shouldStop);
          const dismissedLatePopup = await dismissCookies(candidate, log).catch(() => false);
          if (dismissedLatePopup && (await noEmailSelectedVisible(candidate))) {
            await clickVerificationSubject(candidate, { rowOrdinal });
          }
          const linkHit = await locateVerifyLinkInFrames(candidate, { excludeHrefs });
          if (linkHit && !linkHit.excludedOnly) {
            return candidate;
          }
          if (linkHit && linkHit.excludedOnly) {
            sawExcludedOnly = true;
            break;
          }

          /* Only abort waiting early if the main tab itself crashed to a network error screen */
          const tabErr = await inspectFrameNetworkError(candidate);
          if (tabErr.hasError) {
            break;
          }

          const elapsed = Date.now() - clickStartedAt;
          if (!reclicked && elapsed > 2000 && (await noEmailSelectedVisible(candidate))) {
            reclicked = true;
            await clickVerificationSubject(candidate, { rowOrdinal });
          } else if (!doubleClicked && elapsed > 4800 && (await noEmailSelectedVisible(candidate))) {
            doubleClicked = true;
            await clickVerificationSubject(candidate, { doubleClick: true, rowOrdinal });
          }

          if (!triedExternalImages && elapsed > 2400) {
            triedExternalImages = true;
            await clickLoadExternalImagesIfPresent(candidate);
          }

          await sleepWithStop(450, shouldStop);
        }

        if (sawExcludedOnly && rowOrdinal + 1 < maxOrdinalsToTry) {
          rowOrdinal += 1;
          continue;
        }
        break;
      }
    }

    /* Only check Spam/Junk folder when actually inside the navigator/3c webmail client (NEVER on www.mail.com!) */
    if (!lookedInSpam && Date.now() > deadline - 50000 && isMailClientUrl(safePageUrl(inbox))) {
      lookedInSpam = true;
      await clickMailControlInFrames(inbox, () => {
        const nodes = document.querySelectorAll('a, button, [role="treeitem"], [role="link"], li');
        for (const el of nodes) {
          if (!(el instanceof HTMLElement)) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 10 || r.height <= 10 || r.height > 90) continue;
          const txt = `${el.innerText || el.textContent || ''} ${el.getAttribute('title') || ''}`
            .replace(/\s+/g, ' ')
            .trim();
          if (/^(?:spam|junk)(?:\s+\d+)?$/i.test(txt)) {
            el.click();
            return { relX: r.left + r.width * 0.45, relY: r.top + r.height * 0.5 };
          }
        }
        return null;
      });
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

async function verificationOutcome(context, { preClickTabUrls = null } = {}) {
  for (const candidate of context.pages()) {
    trackPageNavigations(candidate);
    const cUrl = safePageUrl(candidate);
    if (!cUrl || cUrl === 'about:blank' || /^(?:chrome|devtools|about):/i.test(cUrl)) continue;
    if (/mail\.com/i.test(cUrl) && !/creditstrong\.com/i.test(cUrl)) continue;

    const isNewOrNavigatedVerifyTab =
      !(preClickTabUrls instanceof Map) || !preClickTabUrls.has(candidate) || preClickTabUrls.get(candidate) !== cUrl;

    const text =
      (await evalFrameFast(candidate, () => document.body?.innerText || '', undefined, 900)) || '';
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
    if (isNewOrNavigatedVerifyTab) {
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
      const cUrl = safePageUrl(candidate);
      if (/mail\.com/i.test(cUrl) && !/creditstrong\.com/i.test(cUrl)) continue;
      const text =
        (await evalFrameFast(candidate, () => document.body?.innerText || '', undefined, 900)) || '';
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
    const url = safePageUrl(candidate);
    if (!url) continue;
    if (/mail\.com|confirm\/email/i.test(url)) {
      await candidate.close().catch(() => {});
      continue;
    }
    const text =
      (await evalFrameFast(candidate, () => document.body?.innerText || '', undefined, 800)) || '';
    if (/successfully\s+verified|email\s+(?:has\s+been|is)\s+verified|already\s+verified/i.test(text)) {
      await candidate.close().catch(() => {});
    }
  }
  await activateTabIfHidden(creditPage);
  return true;
}

async function clickVerifyEmail(context, page, shouldStop, { excludeHrefs = null, log = null } = {}) {
  checkStop(shouldStop);
  await dismissCookies(page, log).catch(() => {});
  const hit = await locateVerifyLinkInFrames(page, { excludeHrefs, dispatchDomClick: false });
  if (!hit || hit.excludedOnly) {
    throw new Error('The Verify Email button was not in the message. mail.com is left open.');
  }
  const href = String(hit.href || '').trim();
  const directUrl = unwrapVerificationHref(href) || String(hit.unwrappedHref || '').trim() || href;
  const beforeUrl = safePageUrl(page);
  const beforeCount = context.pages().length;

  /* Click using Playwright's native Locator on `hit.frame` (which scrolls BOTH the 1148px email-body iframe
     AND 3c-lxa.mail.com's outer scrollable reading pane across cross-origin iframe boundaries!) */
  let clickedViaLocator = false;
  const candidateLocators = [
    hit.markerId ? hit.frame.locator(`[data-csgift-verify-target="${hit.markerId}"]`).first() : null,
    hit.frame.getByRole('link', { name: VERIFY_LINK }).first(),
    hit.frame.locator('a[href], [role="link"]').filter({ hasText: VERIFY_LINK }).first(),
  ].filter(Boolean);

  for (const loc of candidateLocators) {
    const visible = await loc.isVisible().catch(() => false);
    if (!visible) continue;
    await loc.scrollIntoViewIfNeeded({ timeout: 3500 }).catch(() => {});
    await realClick(page, loc)
      .then(() => {
        clickedViaLocator = true;
      })
      .catch(async (err) => {
        if (clickWasInterrupted(err) && /navigation|target closed/i.test(err?.message || '')) {
          clickedViaLocator = true;
          return;
        }
        await loc
          .click({ force: true, timeout: 3500 })
          .then(() => {
            clickedViaLocator = true;
          })
          .catch(() => {});
      });
    if (clickedViaLocator) break;
  }

  if (!clickedViaLocator) {
    const pagePt = await framePointToPagePoint(page, hit.frame, hit.relX, hit.relY);
    if (pagePt) {
      await page.mouse.move(pagePt.x, pagePt.y, { steps: rand(4, 9) }).catch(() => {});
      await sleep(rand(90, 220));
      await page.mouse.click(pagePt.x, pagePt.y, { delay: 45 }).catch(() => {});
    } else {
      await locateVerifyLinkInFrames(page, { excludeHrefs, dispatchDomClick: true });
    }
  }

  let firedDomFallback = false;
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    checkStop(shouldStop);
    if (context.pages().length > beforeCount) return href || directUrl;
    if (safePageUrl(page) !== beforeUrl) return href || directUrl;
    if (!firedDomFallback && Date.now() > deadline - 3300) {
      firedDomFallback = true;
      await locateVerifyLinkInFrames(page, { excludeHrefs, dispatchDomClick: true });
    }
    await sleep(300);
  }

  if (directUrl && /^https?:/i.test(directUrl)) {
    const tab = await context.newPage();
    await tab.goto(directUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await activateTabIfHidden(tab);
    return href || directUrl;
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
    if (typeof onLog === 'function') onLog(line);
    else console.log(line);
  };
  let unverifiedGateKnown = Boolean(knownUnverifiedGate);
  const expiredHrefs = new Set();
  const existingInbox = await findInboxPage(context, null);
  const page = existingInbox || (await context.newPage());
  await activateTabIfHidden(page);
  try {
    let verified = false;
    let lastSignInFailed = false;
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
        log(round === 1 ? `Opening mail.com for ${email}` : `Reconnecting to mail.com (round ${round}/4)…`);
        try {
          signedIn = await signIn(page, email, password, shouldStop, log, { forceReload: lastSignInFailed });
          lastSignInFailed = false;
        } catch (err) {
          lastSignInFailed = true;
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
        const preClickTabUrls = new Map(context.pages().map((p) => [p, safePageUrl(p)]));
        let clickedHref = '';
        try {
          clickedHref = await clickVerifyEmail(context, inbox, shouldStop, { excludeHrefs: expiredHrefs, log });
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
          outcome = await verificationOutcome(context, { preClickTabUrls });
          if (outcome.state === 'unreachable' && outcome.tab && verifyTabReloads < 3) {
            verifyTabReloads += 1;
            const directVerifyUrl = unwrapVerificationHref(clickedHref);
            /* Bypass deref-mail.com immediately on the very first failure if redirectUrl can be unwrapped */
            const fallbackVerifyUrl = directVerifyUrl || clickedHref;
            await reloadPageAfterGap(outcome.tab, {
              fallbackUrl: fallbackVerifyUrl || 'https://apply.creditstrong.com/Consumer/home',
              preferFallbackUrl: Boolean(directVerifyUrl),
              pageLabel: 'verification link',
              gapMs: 2200 + verifyTabReloads * 1100,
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
          if (clickedHref) {
            expiredHrefs.add(clickedHref);
            const unwrappedExpired = unwrapVerificationHref(clickedHref);
            if (unwrappedExpired) expiredHrefs.add(unwrappedExpired);
          }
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
                mailboxPassword: password,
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
        if (!/mail\.com/i.test(safePageUrl(inbox))) {
          await inbox.goBack({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
        }
        await activateTabIfHidden(inbox);
        const existingValid = await locateVerifyLinkInFrames(inbox, { excludeHrefs: expiredHrefs });
        if (!existingValid || existingValid.excludedOnly) {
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

const OTP_EMAIL_ROW_RE =
  /credit\s*strong|creditstrong|verify\s+it\s+is\s+you|verification\s+code|security\s+code|one[- ]?time|passcode|login\s+code|authentication\s+code|unrecognized\s+device/i;

const LINK_ONLY_WELCOME_SUBJECT_RE = /please\s+verify\s+your\s+email/i;

export function extractCreditStrongOtpFromText(rawText, excludeCodes = null) {
  const excluded = excludeCodes instanceof Set ? excludeCodes : new Set();
  if (!rawText) return '';

  /* Strip common false-positive numeric patterns (state+ZIP, masked phone, dates, times, copyright years) */
  const cleaned = String(rawText)
    .replace(/\b[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/g, ' ')
    .replace(/\*{2,}[-.\s]*\d{4}\b/g, ' ')
    .replace(/(?:©|copyright)\s*20\d{2}\b/gi, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)?\b/gi, ' ')
    .replace(/\b\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}\b/g, ' ');

  const acceptCandidate = (val) => {
    const c = String(val || '').trim();
    if (!/^\d{4,8}$/.test(c)) return '';
    if (c.length === 4 && /^20[23]\d$/.test(c)) return '';
    if (excluded.has(c)) return '';
    return c;
  };

  /* 1. Explicit labeled code patterns ("verification code: 482910", "code is 482910", "482910 is your verification code") */
  const explicitPatterns = [
    /(?:verification|security|one[- ]?time|authentication|login|access|temporary|confirmation)\s+(?:code|passcode|otp|pin)(?:\s+is)?[\s:–-]*(\d{4,8})\b/gi,
    /\b(?:code|passcode|otp)(?:\s+is|:)[\s:–-]*(\d{4,8})\b/gi,
    /\b(\d{4,8})\s+is\s+your\s+(?:credit\s*strong\s+)?(?:verification|security|one[- ]?time|authentication|login)?\s*(?:code|passcode|otp)\b/gi,
  ];
  for (const re of explicitPatterns) {
    for (const m of cleaned.matchAll(re)) {
      const hit = acceptCandidate(m[1]);
      if (hit) return hit;
    }
  }

  /* Only check standalone-line / bare 6-digit tokens if the text actually looks like a code/device-verification message */
  const hasCodeContext =
    /\b(?:code|passcode|otp|verify\s+it\s+is\s+you|device\s+isn['’]?t\s+recognized|unrecognized\s+device|enter\s+this|expires?\s+in\s+\d+\s*min)/i.test(
      cleaned
    );
  if (!hasCodeContext) return '';

  /* 2. Prominent standalone numeric line (e.g. centered 6-digit code block in HTML email) */
  for (const re of [/^\s*(\d{6,8})\s*$/gm, /^\s*(\d{4,5})\s*$/gm]) {
    for (const m of cleaned.matchAll(re)) {
      const hit = acceptCandidate(m[1]);
      if (hit) return hit;
    }
  }

  /* 3. Bare 6-digit code inside a code-context email */
  for (const m of cleaned.matchAll(/\b(\d{6})\b/g)) {
    const hit = acceptCandidate(m[1]);
    if (hit) return hit;
  }

  return '';
}

async function clickNewestOtpSubjectRow(page) {
  const frames = getNonAdMailFrames(page);
  const hit = await raceFramesFirstTruthy(frames, async (frame) => {
    const fUrl = safePageUrl(frame);
    if (fUrl && !/^(?:about:|blob:)/i.test(fUrl) && !/mail\.com/i.test(fUrl)) return null;

    const pt = await evalFrameFast(
      frame,
      ({ rowReSrc, linkWelcomeSrc }) => {
        const rowRe = new RegExp(rowReSrc, 'i');
        const linkWelcomeRe = new RegExp(linkWelcomeSrc, 'i');
        const adRe =
          /(?:^|[^a-z0-9])(?:ads?|adslot|ad-slot|adcontainer|ad-container|list-mail-ad|mail-ad|adsby|adition|banner|sponsor|promoted|advertisement|skyscraper)(?:[^a-z0-9]|$)/i;
        const parentAcrossShadow = (node) => {
          if (!node) return null;
          if (node.parentElement) return node.parentElement;
          const root = node.getRootNode?.();
          return root && root.host instanceof HTMLElement ? root.host : null;
        };
        const isAdNode = (node) => {
          let cur = node;
          let depth = 0;
          while (cur && depth < 14) {
            depth += 1;
            if (cur instanceof HTMLElement) {
              if (cur.tagName === 'IFRAME' || cur.tagName === 'INS') return true;
              const meta = `${cur.id || ''} ${typeof cur.className === 'string' ? cur.className : ''} ${cur.getAttribute('aria-label') || ''}`;
              if (adRe.test(meta)) return true;
            }
            cur = parentAcrossShadow(cur);
          }
          return false;
        };

        const hits = [];
        const visit = (root) => {
          const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
          for (const el of nodes) {
            if (!(el instanceof HTMLElement)) continue;
            if (el.shadowRoot) visit(el.shadowRoot);
            if (isAdNode(el)) continue;
            const label = `${el.getAttribute('title') || ''} ${el.getAttribute('aria-label') || ''}`;
            const own = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!own && !label) continue;
            const combined = `${label} ${own}`.trim();
            if (combined.length <= 260 && rowRe.test(combined)) {
              const rect = el.getBoundingClientRect();
              if (rect.width > 12 && rect.height >= 8 && rect.height <= 155) {
                hits.push({ el, combined });
              }
            }
          }
        };
        visit(document);

        const findRow = (el) => {
          let cur = el;
          let best = null;
          while (cur && cur !== document.body && cur !== document.documentElement) {
            if (isAdNode(cur)) return null;
            const r = cur.getBoundingClientRect();
            if (r.height > 165) break;
            if (
              r.height >= 24 &&
              r.width >= 110 &&
              (cur.matches?.(
                'li, tr, [role="listitem"], [role="row"], [role="option"], [class*="item" i], [class*="row" i], [tabindex]'
              ) ||
                getComputedStyle(cur).cursor === 'pointer')
            ) {
              best = cur;
            }
            cur = parentAcrossShadow(cur);
          }
          return best;
        };

        const scored = hits
          .map(({ el, combined }) => {
            const row = findRow(el);
            const rowText = ((row || el).innerText || combined || '').replace(/\s+/g, ' ').trim();
            const box = (row || el).getBoundingClientRect();
            const isLinkOnlyWelcome =
              linkWelcomeRe.test(rowText) && !/\b(?:code|passcode|otp|device|verify\s+it\s+is\s+you)\b/i.test(rowText);
            return {
              el,
              row,
              rowText,
              isLinkOnlyWelcome,
              top: box.top,
              area: box.width * box.height,
              visible: box.width > 16 && box.height >= 10 && box.height <= 165,
            };
          })
          .filter((x) => x.visible && !x.isLinkOnlyWelcome);

        scored.sort((a, b) => {
          const aRow = a.row ? 0 : 1;
          const bRow = b.row ? 0 : 1;
          if (aRow !== bRow) return aRow - bRow;
          if (Math.abs(a.top - b.top) > 10) return a.top - b.top;
          return a.area - b.area;
        });

        const best = scored[0];
        if (!best) return null;
        const anchor = best.row || best.el;
        anchor.scrollIntoView?.({ block: 'nearest' });
        const r = anchor.getBoundingClientRect();
        const clientX = r.left + Math.min(Math.max(58, r.width * 0.42), 210);
        const clientY = r.top + r.height * 0.5;
        const targets = [best.el, best.row].filter(Boolean);
        for (const el of targets) {
          const evtInit = {
            bubbles: true,
            cancelable: true,
            composed: true,
            view: window,
            clientX,
            clientY,
            button: 0,
          };
          if (typeof PointerEvent === 'function') {
            el.dispatchEvent(new PointerEvent('pointerdown', evtInit));
            el.dispatchEvent(new PointerEvent('pointerup', evtInit));
          }
          el.dispatchEvent(new MouseEvent('mousedown', evtInit));
          el.dispatchEvent(new MouseEvent('mouseup', evtInit));
          el.dispatchEvent(new MouseEvent('click', evtInit));
        }
        return { relX: clientX, relY: clientY };
      },
      { rowReSrc: OTP_EMAIL_ROW_RE.source, linkWelcomeSrc: LINK_ONLY_WELCOME_SUBJECT_RE.source },
      1300
    );
    return pt ? { frame, ...pt } : null;
  });

  if (!hit) return false;
  const pagePt = await framePointToPagePoint(page, hit.frame, hit.relX, hit.relY);
  if (pagePt) {
    await page.mouse.click(pagePt.x, pagePt.y, { delay: 45 }).catch(() => {});
  }
  return true;
}

async function readOtpFromOpenMailFrames(page, excludeCodes) {
  /* Check nested reading-pane iframes (including *.gmx.com / sandbox frames) and main mail frames in parallel */
  const allNonAd = getNonAdMailFrames(page, { includeSkipped: true });
  const childFrames = allNonAd.filter((f) => f !== page.mainFrame());
  const orderedFrames = [...childFrames, page.mainFrame()].filter(Boolean);

  const texts = await Promise.all(
    orderedFrames.map((frame) =>
      evalFrameFast(
        frame,
        () => {
          const parts = [document.body?.innerText || ''];
          const collectShadow = (root) => {
            const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
            for (const host of all) {
              if (host.shadowRoot) {
                parts.push(host.shadowRoot.textContent || '');
                collectShadow(host.shadowRoot);
              }
            }
          };
          collectShadow(document);
          return parts.join('\n').trim();
        },
        undefined,
        1100
      )
    )
  );

  for (const text of texts) {
    if (!text) continue;
    const code = extractCreditStrongOtpFromText(text, excludeCodes);
    if (code) return code;
  }
  return '';
}

/**
 * Opens/reuses mail.com in a sibling tab, reads the newly sent Credit Strong device-verification OTP code,
 * closes the temporary mail.com tab, and brings the Credit Strong tab back into focus.
 */
export async function fetchCreditStrongOtpFromMailCom(
  context,
  { email, password, creditPage = null, excludeCodes = new Set(), onLog = null, shouldStop = null } = {}
) {
  const log = (line) => {
    if (typeof onLog === 'function') onLog(line);
    else console.log(line);
  };
  const existingInbox = await findInboxPage(context, null);
  const createdTempTab = !existingInbox;
  const mailTab = existingInbox || (await context.newPage());
  await activateTabIfHidden(mailTab);

  try {
    let inbox = existingInbox;
    if (inbox) {
      const ok = await ensureHealthyInboxPage(inbox, shouldStop, log);
      if (!ok) inbox = null;
    }
    if (!inbox) {
      log(`Opening mail.com to read Credit Strong verification code for ${email}…`);
      inbox = await signIn(mailTab, email, password, shouldStop, log, { forceReload: false });
    } else {
      log(`Using open mail.com inbox to read Credit Strong verification code…`);
      await refreshMailInbox(inbox).catch(() => {});
    }

    await activateTabIfHidden(inbox);
    const deadline = Date.now() + 85_000;
    let passes = 0;

    while (Date.now() < deadline) {
      checkStop(shouldStop);
      inbox = (await findInboxPage(context, inbox)) || inbox;
      await dismissCookies(inbox, log).catch(() => {});

      /* Quick check in case the code is already visible in an open reading pane or subject preview */
      const immediateCode = await readOtpFromOpenMailFrames(inbox, excludeCodes);
      if (immediateCode) {
        log(`Read Credit Strong verification code from mail.com (${immediateCode.length} digits).`);
        return immediateCode;
      }

      if (passes > 0) {
        await refreshMailInbox(inbox).catch(() => {});
      }
      passes += 1;

      const clicked = await clickNewestOtpSubjectRow(inbox);
      if (clicked) {
        /* Wait patiently up to 16s for the right reading pane to load the email body without reloading the page */
        const paneDeadline = Date.now() + 16_000;
        let retriedRowClick = false;
        while (Date.now() < paneDeadline) {
          checkStop(shouldStop);
          const dismissedLate = await dismissCookies(inbox, log).catch(() => false);
          if (dismissedLate && (await noEmailSelectedVisible(inbox))) {
            await clickNewestOtpSubjectRow(inbox);
          }
          const code = await readOtpFromOpenMailFrames(inbox, excludeCodes);
          if (code) {
            log(`Read Credit Strong verification code from mail.com (${code.length} digits).`);
            return code;
          }
          if (!retriedRowClick && (await noEmailSelectedVisible(inbox))) {
            retriedRowClick = true;
            await clickNewestOtpSubjectRow(inbox);
          }
          await sleepWithStop(500, shouldStop);
        }
      }

      await sleepWithStop(2800, shouldStop);
    }

    log('Timed out waiting for the Credit Strong verification code email in mail.com.');
    return '';
  } finally {
    if (createdTempTab && mailTab && mailTab !== creditPage) {
      await mailTab.close().catch(() => {});
    }
    if (creditPage) {
      await activateTabIfHidden(creditPage).catch(() => {});
    }
  }
}
