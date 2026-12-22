/**
 * After an approved Credit Strong account is back on the application tab:
 * choose the Revolv plan, choose the $99 annual plan, then link a debit card.
 * The cardholder name is always the account name. Cards come from the Payment cards sheet.
 */

import { hoverLocator, typeLikeHuman } from './human.js';
import { tryClaudePageRescue } from './ai-helper.js';
import { parseEmailWithPassword, pollForVerification } from './firstmail.js';
import {
  claimNextOpenCard,
  extractReferralUrl,
  findCardNumberForAccount,
  findCardRowIndexByNumber,
  findMailboxPasswordForEmail,
  hasBookedOpenCardsOutside,
  isCardLast4KnownDeclined,
  listCoolingCards,
  listKnownPaidReferralKeys,
  listOpenCards,
  normalizeCardCvv,
  normalizeReferralKey,
  recordCardOutcome,
} from './sheetstore.js';
import { rand, sleep } from './util.js';

const REVOLV_PLAN = 'select-product.button.select-plan-59c8f2e3-9dd4-4150-ab0f-c14e69dcc74f';
export const DEFAULT_PLAN_CARD_TRIALS = 5;
export const DEFAULT_FAILED_PAYMENT_TRIALS = 2;

export function normalizeTrialLimit(raw, fallback) {
  if (raw === '' || raw === null || raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(30, Math.floor(n)));
}

function stoppedError() {
  const err = new Error('Stopped by user.');
  err.code = 'STOPPED';
  return err;
}

function checkStop(shouldStop) {
  if (shouldStop?.()) throw stoppedError();
}

/** True when Credit Strong's full-screen <block-ui> or PrimeNG spinner overlay is actively blocking/processing the page. */
async function isBlockUiActive(page) {
  return page
    .evaluate(() => {
      const spinners = document.querySelectorAll(
        '.block-ui-spinner, .block-ui-wrapper.active .loader, .p-blockui-document, .p-progress-spinner'
      );
      for (const sp of spinners) {
        const st = getComputedStyle(sp);
        if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) continue;
        const r = sp.getBoundingClientRect();
        if (r.width > 8 && r.height > 8) return true;
      }
      const wrappers = document.querySelectorAll('.block-ui-wrapper.active, [class*="block-ui-wrapper"][class*="active"]');
      for (const w of wrappers) {
        const st = getComputedStyle(w);
        if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) continue;
        const r = w.getBoundingClientRect();
        if (r.width > 40 && r.height > 40) return true;
      }
      return false;
    })
    .catch(() => false);
}

/** True whenever Credit Strong / CyberSource is actively spinning or submitting a card-link / payment request. */
async function isCardProcessingActive(page) {
  if (await isBlockUiActive(page)) return true;
  return page
    .evaluate(() => {
      const isVis = (el) => {
        if (!(el instanceof Element)) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
        const r = el.getBoundingClientRect();
        return r.width > 6 && r.height > 6;
      };
      const spinNodes = document.querySelectorAll(
        '.p-progress-spinner, .p-button-loading-icon, .pi-spin, .fa-spin, .fa-spinner, .spinner-border, [aria-busy="true"]'
      );
      for (const n of spinNodes) {
        if (isVis(n)) return true;
      }
      return false;
    })
    .catch(() => false);
}

async function waitForBlockUiClear(page, timeoutMs = 12000, shouldStop = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shouldStop) checkStop(shouldStop);
    if (!(await isBlockUiActive(page))) return true;
    await sleep(280);
  }
  return !(await isBlockUiActive(page));
}

let actionMarkerSeq = 0;

/**
 * Universal clickable control finder for Angular/PrimeNG views and modals where buttons may be
 * rendered as <button>, <a>, <p-button>, [role="button"], or styled <div>/<span> pills without role="button".
 */
async function findClickableControl(
  page,
  { testIds = [], textRe = null, excludeTextRe = null, scopeSelector = '', preferModal = false } = {}
) {
  for (const id of testIds) {
    if (!id) continue;
    const byId = await firstInFrames(page, (root) => root.getByTestId(id).first());
    if (byId) return byId;
  }
  if (!textRe) return null;

  const token = `cs-act-${++actionMarkerSeq}`;
  const found = await page
    .evaluate(
      ({ src, flags, exSrc, exFlags, scopeSel, modalPref, tok }) => {
        for (const old of document.querySelectorAll('[data-csbot-action]')) {
          old.removeAttribute('data-csbot-action');
        }
        const re = new RegExp(src, flags);
        const exRe = exSrc ? new RegExp(exSrc, exFlags) : null;
        const roots = scopeSel ? [...document.querySelectorAll(scopeSel)] : [document];
        if (!roots.length) roots.push(document);

        const isModalAncestor = (el) =>
          Boolean(
            el.closest(
              '[role="dialog"], [aria-modal="true"], .p-dialog, .p-dialog-mask, .p-dynamicdialog, .p-overlay-mask, .cdk-overlay-container, .modal, [class*="modal" i], [class*="dialog" i], app-change-payment-method-warning'
            )
          );

        const seen = new Set();
        const nodes = [];
        for (const rNode of roots) {
          for (const candidate of rNode.querySelectorAll(
            'button, a, p-button, [role="button"], input[type="button"], input[type="submit"], [data-testid], div, span'
          )) {
            if (!seen.has(candidate)) {
              seen.add(candidate);
              nodes.push(candidate);
            }
          }
        }

        let best = null;
        let bestScore = -1e9;

        for (const el of nodes) {
          if (!(el instanceof HTMLElement)) continue;
          if (el.id === '__sfbot_banner' || el.closest('#__sfbot_banner, sfbot-toolbar, .p-hidden-accessible')) continue;

          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) continue;
          if (st.pointerEvents === 'none') continue;

          const r = el.getBoundingClientRect();
          if (r.width < 34 || r.height < 18 || r.width > 780 || r.height > 140) continue;

          const rawText = el.tagName === 'INPUT' ? el.value || '' : el.innerText || el.textContent || '';
          const txt = rawText.replace(/\s+/g, ' ').trim();
          if (!txt || txt.length > 80) continue;
          if (!re.test(txt)) continue;
          if (exRe && exRe.test(txt)) continue;

          const disabled =
            el.hasAttribute('disabled') ||
            el.getAttribute('aria-disabled') === 'true' ||
            /\b(p-disabled|disabled)\b/i.test(el.className || '');
          if (disabled) continue;

          let score = 0;
          const tag = el.tagName.toUpperCase();
          const inModal = isModalAncestor(el);
          if (inModal) score += modalPref ? 65 : 25;

          if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'P-BUTTON' || el.getAttribute('role') === 'button') {
            score += 45;
          }
          if (el.hasAttribute('data-testid')) score += 28;
          if (st.cursor === 'pointer') score += 22;

          const bg = st.backgroundColor || '';
          const hasBg = bg && !/^(transparent|rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\))$/i.test(bg);
          const hasBorder = parseFloat(st.borderTopWidth || '0') > 0 && st.borderTopStyle !== 'none';
          if (hasBg) score += 20;
          if (hasBorder) score += 8;

          const parent = el.parentElement;
          if (parent) {
            const pTxt = (parent.innerText || parent.textContent || '').replace(/\s+/g, ' ').trim();
            if (pTxt === txt) {
              const pSt = getComputedStyle(parent);
              const pTag = parent.tagName.toUpperCase();
              const pHasBg =
                pSt.backgroundColor && !/^(transparent|rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\))$/i.test(pSt.backgroundColor);
              if (
                pTag === 'BUTTON' ||
                pTag === 'A' ||
                pTag === 'P-BUTTON' ||
                parent.getAttribute('role') === 'button' ||
                parent.hasAttribute('data-testid') ||
                pSt.cursor === 'pointer' ||
                pHasBg
              ) {
                score -= 24;
              }
            }
          }

          if (score > bestScore) {
            bestScore = score;
            best = el;
          }
        }

        if (!best) return false;
        best.setAttribute('data-csbot-action', tok);
        return true;
      },
      {
        src: textRe.source,
        flags: textRe.flags,
        exSrc: excludeTextRe ? excludeTextRe.source : '',
        exFlags: excludeTextRe ? excludeTextRe.flags : '',
        scopeSel: scopeSelector || '',
        modalPref: Boolean(preferModal),
        tok: token,
      }
    )
    .catch(() => false);

  if (!found) return null;
  const loc = page.locator(`[data-csbot-action="${token}"]`).first();
  if (!(await loc.isVisible().catch(() => false))) return null;
  return loc;
}

async function safeDomClick(loc) {
  if (!loc) return false;
  if (!(await loc.isVisible().catch(() => false))) return false;
  return loc
    .evaluate(
      (el) => {
        el.focus?.();
        el.click();
        return true;
      },
      undefined,
      { timeout: 900 }
    )
    .catch(() => false);
}

async function clickActionControl(page, loc, { shouldStop = null, alsoDomClick = false } = {}) {
  if (!loc) return false;
  await waitForBlockUiClear(page, 10000, shouldStop);
  if (!(await loc.isVisible().catch(() => false))) return false;
  await ensureVisibleInCenter(page, loc);

  let clicked = false;
  const pos = await hoverLocator(page, loc).catch(() => null);
  await sleep(rand(140, 340));
  if (pos) {
    clicked = await loc.click({ position: pos, timeout: 4500 }).then(() => true).catch(() => false);
  }
  if (!clicked) {
    clicked = await loc.click({ timeout: 4500 }).then(() => true).catch(() => false);
  }
  if (!clicked) {
    clicked = await loc.click({ force: true, timeout: 3000 }).then(() => true).catch(() => false);
  }
  /* Only invoke DOM .click() if pointer click failed, OR if caller explicitly requested a fallback and element is STILL mounted */
  if (!clicked || (alsoDomClick && !clicked)) {
    const domClicked = await safeDomClick(loc);
    clicked = clicked || domClicked;
  }
  await sleep(rand(450, 900));
  return clicked;
}

async function scrollPageContainers(page, deltaY) {
  if (!deltaY) return;
  await page.mouse.wheel(0, deltaY).catch(() => {});
  await page
    .evaluate((dy) => {
      window.scrollBy(0, dy);
      if (document.scrollingElement) document.scrollingElement.scrollTop += dy;
      const candidates = document.querySelectorAll(
        'main, section, .main-content, app-dashboard-section, app-application-section, [class*="scroll"], [class*="content"]'
      );
      for (const el of candidates) {
        const st = getComputedStyle(el);
        if (/(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 16) {
          el.scrollTop += dy;
        }
      }
    }, deltaY)
    .catch(() => {});
}

async function ensureVisibleInCenter(page, loc) {
  if (!loc) return;
  await loc
    .evaluate((el) => {
      el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' });
    })
    .catch(() => {});
  await loc.scrollIntoViewIfNeeded().catch(() => {});

  const vp =
    page.viewportSize() ||
    (await page
      .evaluate(() => ({ width: window.innerWidth || 1264, height: window.innerHeight || 625 }))
      .catch(() => ({ width: 1264, height: 625 })));
  const box = await loc.boundingBox().catch(() => null);
  const topSafe = 92;
  const bottomSafe = Math.max(180, vp.height - 96);
  if (!box) {
    await scrollPageContainers(page, 260);
    await sleep(160);
    return;
  }
  const centerY = box.y + box.height / 2;
  if (box.y < topSafe || box.y + box.height > bottomSafe) {
    const deltaY = Math.round(centerY - vp.height * 0.46);
    if (Math.abs(deltaY) > 18) {
      await scrollPageContainers(page, deltaY);
      await sleep(170);
    }
  }
}

async function realClick(page, loc) {
  await ensureVisibleInCenter(page, loc);
  const pos = await hoverLocator(page, loc);
  await sleep(rand(250, 700));
  if (pos) {
    await loc.click({ position: pos, timeout: 8000 }).catch(async () => {
      await ensureVisibleInCenter(page, loc);
      await loc.click({ force: true, timeout: 5000 });
    });
    return;
  }
  await loc.click({ timeout: 8000 });
}

async function firstInFrames(page, pick) {
  const roots = [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];
  for (const root of roots) {
    const loc = pick(root);
    if (loc && (await loc.isVisible().catch(() => false))) return loc;
  }
  return null;
}

async function pageText(page) {
  return page.locator('body').innerText({ timeout: 1500 }).catch(() => '');
}

/**
 * Detects Credit Strong's post-login / resumed-application rejection screens
 * (e.g. /Rloc/TroubleVerifyingInfo — "We're having trouble verifying your Info",
 * /Rloc/TroubleVerifyingIdentity, /Rloc/VerificationFailed) that can appear even on
 * accounts that were previously approved.
 */
export async function detectTroubleVerifyingRejection(page, cachedText = null) {
  if (!page) return null;
  let url = '';
  try {
    url = page.url() || '';
  } catch {
    return null;
  }
  if (/\/Rloc\/TroubleVerifyingInfo(\/|$|\?|#)/i.test(url)) {
    return { label: 'Trouble verifying info', url };
  }
  if (/\/Rloc\/TroubleVerifying\w*(\/|$|\?|#)/i.test(url)) {
    return { label: 'Trouble verifying identity', url };
  }
  if (/\/Rloc\/VerificationFailed(\/|$|\?|#)/i.test(url)) {
    return { label: 'Identity verification failed', url };
  }
  if (/apply\.creditstrong\.com/i.test(url)) {
    const raw = cachedText !== null ? cachedText : await pageText(page);
    const norm = String(raw || '').toLowerCase().replace(/[\u2018\u2019\u02bc`]/g, "'");
    if (norm.includes('having trouble verifying your info') || norm.includes('trouble verifying your info')) {
      return { label: 'Trouble verifying info', url };
    }
    if (
      norm.includes('having trouble verifying your identity') ||
      norm.includes('trouble verifying your identity') ||
      norm.includes('unable to verify your identity')
    ) {
      return { label: 'Trouble verifying identity', url };
    }
  }
  return null;
}

async function throwIfTroubleVerifyingRejection(page, cachedText = null) {
  const hit = await detectTroubleVerifyingRejection(page, cachedText);
  if (!hit) return;
  const err = new Error(`${hit.label} (${hit.url || 'Credit Strong'})`);
  err.code = 'NOT_APPROVED_REJECTION';
  err.rejectionLabel = hit.label;
  err.pageUrl = hit.url;
  throw err;
}

async function continueFromHomeToApplication(
  page,
  { email = '', password = '', mailboxPassword = '', shouldStop = null, log = null, onVerifyEmailGate = null } = {}
) {
  if (!/\/Consumer\/home/i.test(page.url() || '')) return true;
  await waitForBlockUiClear(page, 10000, shouldStop);
  await dismissWelcome(page, log);
  if (onVerifyEmailGate && (await isVerifyEmailPopupOnPage(page))) {
    const ok = await onVerifyEmailGate(page);
    if (!ok) return false;
    await dismissWelcome(page, log);
  }
  await focusHomeAccountsSection(page, { targetScrollY: 220 });
  await sleep(300);

  let continueBtn = await findContinueToApplicationButton(page);
  if (!continueBtn) {
    await focusHomeAccountsSection(page, { targetScrollY: 320 });
    await sleep(300);
    continueBtn = await findContinueToApplicationButton(page);
  }

  if (continueBtn) {
    log?.('Payment failed popup did not appear and plan is not active. Clicking Continue to Application.');
    await clickActionControl(page, continueBtn, { shouldStop, alsoDomClick: true });
    const firstWait = Date.now() + 7500;
    while (Date.now() < firstWait && /\/Consumer\/home/i.test(page.url() || '')) {
      if (shouldStop) checkStop(shouldStop);
      if (email && password && (await isCreditStrongLoginOrExpired(page))) {
        await ensureCreditStrongSignedIn(page, { email, password, mailboxPassword, shouldStop, log });
      }
      await sleep(350);
    }
    if (/\/Consumer\/home/i.test(page.url() || '')) {
      const retryBtn = await findContinueToApplicationButton(page);
      if (retryBtn) {
        await safeDomClick(retryBtn);
        const secondWait = Date.now() + 4500;
        while (Date.now() < secondWait && /\/Consumer\/home/i.test(page.url() || '')) {
          if (shouldStop) checkStop(shouldStop);
          await sleep(350);
        }
      }
    }
  }

  /* Guarantee we leave /Consumer/home onto the in-progress application route (/Rloc/SelectProduct -> /Rloc/checkout) */
  if (/\/Consumer\/home/i.test(page.url() || '') && !(await isPaidPlanActiveOnHome(page))) {
    log?.('Opening application plan selection directly to continue checkout.');
    await page
      .goto('https://apply.creditstrong.com/Rloc/SelectProduct', {
        waitUntil: 'domcontentloaded',
        timeout: 35000,
      })
      .catch(() => {});
  }

  await sleep(700);
  if (email && password && (await isCreditStrongLoginOrExpired(page))) {
    await ensureCreditStrongSignedIn(page, { email, password, shouldStop, log });
  }
  await waitForBlockUiClear(page, 10000, shouldStop);
  await throwIfTroubleVerifyingRejection(page);
  await dismissWelcome(page, log);
  if (onVerifyEmailGate && (await isVerifyEmailPopupOnPage(page))) {
    const ok = await onVerifyEmailGate(page);
    if (!ok) return false;
    await dismissWelcome(page, log);
  }
  await throwIfTroubleVerifyingRejection(page);
  return !/\/Consumer\/home/i.test(page.url() || '');
}

async function selectRevolvPlan(page, shouldStop, log = null, auth = null) {
  const deadline = Date.now() + 45000;
  let loginChecks = 0;
  let verifyChecks = 0;
  while (Date.now() < deadline) {
    checkStop(shouldStop);
    if (auth?.password && loginChecks < 2 && (await isCreditStrongLoginOrExpired(page))) {
      loginChecks++;
      await ensureCreditStrongSignedIn(page, {
        email: auth.email,
        password: auth.password,
        mailboxPassword: auth.mailboxPassword,
        shouldStop,
        log,
      });
    }
    await waitForBlockUiClear(page, 8000, shouldStop);
    await throwIfTroubleVerifyingRejection(page);
    await dismissWelcome(page, log);
    if (auth?.onVerifyEmailGate && verifyChecks < 2 && (await isVerifyEmailPopupOnPage(page))) {
      verifyChecks++;
      const ok = await auth.onVerifyEmailGate(page);
      if (!ok) return;
      await dismissWelcome(page, log);
      continue;
    }
    if (/\/my-profile\/payment-method|accounts\/savings/i.test(page.url())) return;
    if (/\/Consumer\/home/i.test(page.url())) {
      if ((await isPaidPlanActiveOnHome(page)) || (await feeChangeNeeded(page, shouldStop))) return;
      await continueFromHomeToApplication(page, { ...(auth || {}), shouldStop, log });
      continue;
    }
    const onChooser = /SelectProduct/i.test(page.url());
    const recorded = page.getByTestId(REVOLV_PLAN).first();
    const starter = page.getByRole('button', { name: /^select plan$/i }).first();
    let button = (await recorded.isVisible().catch(() => false))
      ? recorded
      : (await starter.isVisible().catch(() => false))
        ? starter
        : await findClickableControl(page, { testIds: [REVOLV_PLAN], textRe: /^select\s+plan$/i });
    const visible = Boolean(button && (await button.isVisible().catch(() => false)));
    if (!onChooser && !visible) return;
    if (!visible) {
      await sleep(500);
      continue;
    }
    await clickActionControl(page, button, { shouldStop, alsoDomClick: true });
    const left = Date.now() + 20000;
    while (Date.now() < left) {
      checkStop(shouldStop);
      if (auth?.password && loginChecks < 3 && (await isCreditStrongLoginOrExpired(page))) {
        loginChecks++;
        await ensureCreditStrongSignedIn(page, {
          email: auth.email,
          password: auth.password,
          mailboxPassword: auth.mailboxPassword,
          shouldStop,
          log,
        });
      }
      await dismissWelcome(page, log);
      await throwIfTroubleVerifyingRejection(page);
      if (!/SelectProduct/i.test(page.url())) {
        await waitForBlockUiClear(page, 8000, shouldStop);
        await sleep(rand(600, 1200));
        await throwIfTroubleVerifyingRejection(page);
        await dismissWelcome(page, log);
        if (/\/Consumer\/home/i.test(page.url()) && !(await isPaidPlanActiveOnHome(page)) && !(await feeChangeNeeded(page, shouldStop))) {
          await continueFromHomeToApplication(page, { ...(auth || {}), shouldStop, log });
          break;
        }
        return;
      }
      await sleep(400);
    }
  }
  const rescue = await tryClaudePageRescue(page, {
    goal: 'Dismiss any blocking popup/modal and click Select Plan for the Revolv Starter plan to advance to /Rloc/checkout',
    log,
    shouldStop,
  });
  if (rescue.executedCount > 0) {
    await waitForBlockUiClear(page, 8000, shouldStop);
    await sleep(900);
    if (!/SelectProduct/i.test(page.url()) || (await cardFormReady(page)) || (await checkoutCardAlreadyLinked(page))) {
      return;
    }
  }
  throw new Error('Select Plan stayed on screen. The Revolv Starter plan was not opened.');
}

async function cardFormReady(page) {
  if (await page.locator('iframe[src*="flex.cybersource.com"]').first().isVisible().catch(() => false)) return true;
  return !!(await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.input.cardholder-name').first()));
}

async function checkoutStartBuildingVisible(page) {
  const submit =
    (await firstInFrames(page, (root) => root.getByTestId('checkout-review-accept.button.submit').first())) ||
    (await firstInFrames(page, (root) => root.getByRole('button', { name: /start building my credit/i }).first()));
  return Boolean(submit);
}

async function checkoutCardAlreadyLinked(page) {
  if (!/\/checkout/i.test(page.url())) return false;
  if (await debitFormInputsVisible(page)) return false;
  const linkSubmit =
    (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.button.submit').first())) ||
    (await firstInFrames(page, (root) => root.getByRole('button', { name: /^link debit card$/i }).first()));
  if (linkSubmit) return false;

  const text = await pageText(page);
  if (/unable to load secure payment fields/i.test(text)) return false;

  const explicitLinkedText =
    /saved card|debit card linked|card linked|change\s+debit\s+card|payment method (has been )?(linked|saved|added)|card\s*\*\s*\d{4}|ending in \d{4}|••••\s*\d{4}|\*{4}\s*\d{4}/i.test(
      text
    );
  const hasStartBtn = await checkoutStartBuildingVisible(page);
  if (explicitLinkedText && hasStartBtn) return true;

  return false;
}

/**
 * Detects and clicks "Confirm" on Credit Strong's "Warning" payment-method change confirmation popup
 * ("Credit Strong is not designed to transfer funds from one external bank account to a different external bank account...")
 * across both /Rloc/checkout and /Consumer/my-profile/payment-method (including PrimeNG appendTo="body" dialogs).
 */
export async function confirmPaymentChangeWarningModal(page, shouldStop = null, log = null) {
  if (shouldStop) checkStop(shouldStop);

  const isWarningPopupOpen = async () => {
    if (await page.getByTestId('change-payment-method-warning.button.on-confirm-click').first().isVisible().catch(() => false)) {
      return true;
    }
    if (await page.getByTestId('change-payment-method-warning.dialog.container').first().isVisible().catch(() => false)) {
      return true;
    }
    return page
      .evaluate(() => {
        const warningCopyRe =
          /not designed to transfer funds|external linked bank account|funds availability restrictions|enhanced risk reviews|change.*payment\s+method|replace.*payment\s+method|are you sure.*change/i;
        const containers = document.querySelectorAll(
          '[role="dialog"], [aria-modal="true"], .p-dialog, .p-dialog-mask, .p-dynamicdialog, .cdk-overlay-container, .modal, [class*="modal" i], [class*="dialog" i], app-change-payment-method-warning'
        );
        for (const el of containers) {
          if (!(el instanceof HTMLElement)) continue;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 120 || r.height < 80) continue;
          const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          if (!txt) continue;
          if (warningCopyRe.test(txt)) return true;
          if (/\bwarning\b/i.test(txt) && /\bconfirm\b/i.test(txt) && /\bclose\b/i.test(txt)) return true;
        }
        const bodyTxt = (document.body?.innerText || '').replace(/\s+/g, ' ');
        return /not designed to transfer funds from one external bank account/i.test(bodyTxt);
      })
      .catch(() => false);
  };

  if (!(await isWarningPopupOpen())) return false;

  const warnBtn = await findClickableControl(page, {
    testIds: ['change-payment-method-warning.button.on-confirm-click'],
    textRe: /^(confirm|yes|yes,?\s*change|continue|change|change\s+(?:linked\s+)?payment\s+method|proceed|ok|update)$/i,
    excludeTextRe: /^(close|cancel|no|back|keep|dismiss)$/i,
    scopeSelector: '',
    preferModal: true,
  });
  if (!warnBtn) return false;

  await clickActionControl(page, warnBtn, { shouldStop, alsoDomClick: true });
  log?.('Confirmed payment method change warning popup.');

  const settleUntil = Date.now() + 2800;
  let retriedDom = false;
  while (Date.now() < settleUntil) {
    if (shouldStop) checkStop(shouldStop);
    if (await isBlockUiActive(page)) break;
    if (!(await isWarningPopupOpen())) break;
    if (!retriedDom && Date.now() + 1300 < settleUntil) {
      /* give first click ~1.5s to close dialog */
    } else if (!retriedDom) {
      retriedDom = true;
      await safeDomClick(warnBtn);
    }
    await sleep(250);
  }
  await waitForBlockUiClear(page, 8000, shouldStop);
  return true;
}

async function readMaskedCardLast4OnPage(page) {
  const text = await pageText(page);
  const m =
    text.match(/(?:card\s*\*+\s*|ending\s+in\s+|••••\s*|\*{2,}\s*)(\d{4})\b/i) ||
    text.match(/debit\s+card[^\d]{0,16}(\d{4})\b/i);
  return m ? m[1] : '';
}

const CHANGE_DEBIT_CARD_TEXT_RE =
  /^(?:[^\w\s]{0,4}\s*)?(change\s+debit\s+card|change\s+card|change\s+(?:linked\s+)?payment\s+method|use\s+another\s+card|replace\s+(?:debit\s+)?card|edit\s+(?:debit\s+)?card)$/i;

async function findChangeDebitCardButton(page) {
  const byControl = await findClickableControl(page, {
    testIds: [
      'checkout-debit-card-tile.button.change-debit-card',
      'checkout-debit-card-tile.button.change-card',
      'checkout-debit-card-tile.button.edit-card',
      'checkout-debit-card-tile.button.edit',
      'checkout-debit-card-tile.button.replace-card',
    ],
    textRe: CHANGE_DEBIT_CARD_TEXT_RE,
    scopeSelector: 'app-checkout-debit-card-tile, [data-testid*="checkout-debit-card-tile" i], main, body',
  });
  if (byControl) return byControl;

  const byRole = await firstInFrames(page, (root) =>
    root.getByRole('button', { name: /change\s+debit\s+card|change\s+(?:linked\s+)?payment\s+method|use\s+another\s+card|replace\s+card/i }).first()
  );
  if (byRole) return byRole;

  const byBtnFilter = page
    .locator('button, a, p-button, [role="button"]')
    .filter({ hasText: /change\s+debit\s+card|change\s+(?:linked\s+)?payment\s+method|use\s+another\s+card/i })
    .first();
  if (await byBtnFilter.isVisible().catch(() => false)) return byBtnFilter;

  return null;
}

async function isChangeDebitCardVisible(page) {
  return Boolean(await findChangeDebitCardButton(page));
}

async function forceDomClickChangeDebitCard(page) {
  return page
    .evaluate(() => {
      const re = /^(?:[^\w\s]{0,4}\s*)?(change\s+debit\s+card|change\s+card|change\s+(?:linked\s+)?payment\s+method|use\s+another\s+card|replace\s+(?:debit\s+)?card|edit\s+(?:debit\s+)?card)$/i;
      const isVis = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
        const r = el.getBoundingClientRect();
        return r.width > 28 && r.height > 16 && r.width < 780 && r.height < 140;
      };
      const all = [
        ...document.querySelectorAll(
          '[data-testid*="change-debit-card" i], [data-testid*="change-card" i], [data-testid*="edit-card" i], button, a, p-button, [role="button"], div, span'
        ),
      ];
      let target = null;
      let bestScore = -1e9;
      for (const el of all) {
        if (!isVis(el)) continue;
        const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!re.test(txt)) continue;
        let score = 0;
        const tag = el.tagName.toUpperCase();
        if (tag === 'BUTTON' || tag === 'A' || tag === 'P-BUTTON' || el.getAttribute('role') === 'button') score += 60;
        if (el.hasAttribute('data-testid')) score += 35;
        const st = getComputedStyle(el);
        if (st.cursor === 'pointer') score += 25;
        if (parseFloat(st.borderTopWidth || '0') > 0 && st.borderTopStyle !== 'none') score += 18;
        /* Prefer actual button over inner <span> or outer wrapper */
        if (el.parentElement && (el.parentElement.tagName === 'BUTTON' || el.parentElement.getAttribute('role') === 'button')) {
          score -= 40;
        }
        if (score > bestScore) {
          bestScore = score;
          target = el;
        }
      }
      if (!target) return false;
      target.scrollIntoView({ block: 'center', inline: 'nearest' });
      const clickable = target.closest('button, a, [role="button"]') || target;
      for (const evtName of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
        clickable.dispatchEvent(new MouseEvent(evtName, { bubbles: true, cancelable: true, view: window }));
      }
      clickable.click();
      return true;
    })
    .catch(() => false);
}

async function waitStableDebitFormInputs(page, shouldStop = null) {
  await waitForBlockUiClear(page, 10000, shouldStop);
  if (!(await debitFormInputsVisible(page))) return false;
  await sleep(650);
  await waitForBlockUiClear(page, 8000, shouldStop);
  if (await isChangeDebitCardVisible(page)) return false;
  return debitFormInputsVisible(page);
}

async function tryInlineCheckoutCardChange(page, shouldStop = null, log = null) {
  await waitForBlockUiClear(page, 10000, shouldStop);
  await dismissWelcome(page, log);
  if (await confirmPaymentChangeWarningModal(page, shouldStop, log)) {
    if (await waitStableDebitFormInputs(page, shouldStop)) return true;
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    if (shouldStop) checkStop(shouldStop);
    await waitForBlockUiClear(page, 8000, shouldStop);
    await throwIfTroubleVerifyingRejection(page);
    await dismissWelcome(page, log);
    if (await confirmPaymentChangeWarningModal(page, shouldStop, log)) {
      if (await waitStableDebitFormInputs(page, shouldStop)) return true;
    }
    if ((await debitFormInputsVisible(page)) && !(await isChangeDebitCardVisible(page))) {
      if (await waitStableDebitFormInputs(page, shouldStop)) return true;
    }

    let editBtn = await findChangeDebitCardButton(page);
    if (!editBtn && attempt === 0) {
      await scrollPageContainers(page, 220);
      await sleep(260);
      editBtn = await findChangeDebitCardButton(page);
    }
    if (!editBtn) {
      if (attempt === 0) {
        await sleep(450);
        continue;
      }
      break;
    }

    await clickActionControl(page, editBtn, { shouldStop, alsoDomClick: attempt > 0 });
    log?.('Clicked Change Debit Card on checkout page.');

    let waitUntil = Date.now() + 9000;
    let triedDomFallback = false;
    while (Date.now() < waitUntil) {
      if (shouldStop) checkStop(shouldStop);
      if (await confirmPaymentChangeWarningModal(page, shouldStop, log)) {
        waitUntil = Math.max(waitUntil, Date.now() + 10000);
      }
      if (await waitStableDebitFormInputs(page, shouldStop)) return true;
      if (!triedDomFallback && Date.now() + 6400 < waitUntil) {
        /* allow ~2.6s for first click to open Warning modal or card form */
      } else if (!triedDomFallback && !(await isBlockUiActive(page))) {
        triedDomFallback = true;
        await forceDomClickChangeDebitCard(page);
      }
      await sleep(300);
    }
    if ((await debitFormInputsVisible(page)) && !(await isChangeDebitCardVisible(page))) return true;
  }
  return false;
}

async function selectAnnual99(page, shouldStop, log = null, auth = null) {
  await waitForBlockUiClear(page, 10000, shouldStop);
  await dismissWelcome(page, log);
  const started = Date.now();
  const deadline = started + 36000;
  let plan = null;
  let loginChecks = 0;
  let verifyChecks = 0;
  let scrolledForPlan = false;
  while (Date.now() < deadline && !plan) {
    checkStop(shouldStop);
    if (auth?.password && loginChecks < 2 && (await isCreditStrongLoginOrExpired(page))) {
      loginChecks++;
      await ensureCreditStrongSignedIn(page, {
        email: auth.email,
        password: auth.password,
        mailboxPassword: auth.mailboxPassword,
        shouldStop,
        log,
      });
    }
    await waitForBlockUiClear(page, 8000, shouldStop);
    await throwIfTroubleVerifyingRejection(page);
    await dismissWelcome(page, log);
    if (auth?.onVerifyEmailGate && verifyChecks < 2 && (await isVerifyEmailPopupOnPage(page))) {
      verifyChecks++;
      const ok = await auth.onVerifyEmailGate(page);
      if (!ok) return;
      await dismissWelcome(page, log);
      continue;
    }
    if (/\/my-profile\/payment-method|accounts\/savings/i.test(page.url())) return;
    if (/\/Consumer\/home/i.test(page.url())) {
      if ((await isPaidPlanActiveOnHome(page)) || (await feeChangeNeeded(page, shouldStop))) return;
      await continueFromHomeToApplication(page, { ...(auth || {}), shouldStop, log });
      continue;
    }
    if (/SelectProduct/i.test(page.url())) {
      await selectRevolvPlan(page, shouldStop, log, auth);
      continue;
    }
    plan =
      (await firstInFrames(page, (root) => root.getByRole('button', { name: /\$99/ }).first())) ||
      (await findClickableControl(page, {
        textRe: /\$99\b/i,
        excludeTextRe: /start\s+building\s+my\s+credit|link\s+debit\s+card/i,
      }));
    if (!plan && ((await cardFormReady(page)) || (await checkoutCardAlreadyLinked(page)))) return;
    if (!plan && !scrolledForPlan && Date.now() - started > 3500) {
      scrolledForPlan = true;
      await scrollToPageTop(page);
      await sleep(250);
    }
    if (!plan) await sleep(400);
  }
  if (!plan) {
    if (
      /\/my-profile\/payment-method|accounts\/savings/i.test(page.url()) ||
      (/\/Consumer\/home/i.test(page.url()) &&
        ((await isPaidPlanActiveOnHome(page)) || (await feeChangeNeeded(page, shouldStop)))) ||
      (await cardFormReady(page)) ||
      (await checkoutCardAlreadyLinked(page))
    ) {
      return;
    }
    const rescue = await tryClaudePageRescue(page, {
      goal: 'Dismiss any blocking popup and select the $99 annual Revolv plan option on the checkout page',
      log,
      shouldStop,
    });
    if (rescue.executedCount > 0) {
      await waitForBlockUiClear(page, 8000, shouldStop);
      await sleep(900);
      plan =
        (await firstInFrames(page, (root) => root.getByRole('button', { name: /\$99/ }).first())) ||
        (await findClickableControl(page, {
          textRe: /\$99\b/i,
          excludeTextRe: /start\s+building\s+my\s+credit|link\s+debit\s+card/i,
        }));
      if (
        !plan &&
        ((await cardFormReady(page)) || (await checkoutCardAlreadyLinked(page)) || (await isChangeDebitCardVisible(page)))
      ) {
        return;
      }
    }
    if (!plan) {
      throw new Error('The $99 annual plan is not on the page.');
    }
  }
  const ariaPressed = (await plan.getAttribute('aria-pressed').catch(() => '')) || '';
  const ariaSelected = (await plan.getAttribute('aria-selected').catch(() => '')) || '';
  const cls = (await plan.getAttribute('class').catch(() => '')) || '';
  const alreadySelected =
    ariaPressed === 'true' || ariaSelected === 'true' || /\b(selected|is-selected|active|--selected|--active)\b/i.test(cls);
  if (!alreadySelected) {
    await clickActionControl(page, plan, { shouldStop, alsoDomClick: true });
    await waitForBlockUiClear(page, 10000, shouldStop);
    await sleep(rand(750, 1300));
    await waitForBlockUiClear(page, 6000, shouldStop);
    await dismissWelcome(page, log);
  }
}

async function openDebitTile(page, shouldStop, log = null, { preferExistingLinkedCard = false, auth = null } = {}) {
  checkStop(shouldStop);
  if (auth?.password && (await isCreditStrongLoginOrExpired(page))) {
    await ensureCreditStrongSignedIn(page, {
      email: auth.email,
      password: auth.password,
      mailboxPassword: auth.mailboxPassword,
      shouldStop,
      log,
    });
  }
  await waitForBlockUiClear(page, 8000, shouldStop);
  await dismissWelcome(page, log);
  if (/\/my-profile\/payment-method/i.test(page.url())) return 'fee-replacement';
  if (/\/Consumer\/home/i.test(page.url())) {
    if (await isPaidPlanActiveOnHome(page)) return 'already-paid';
    if (await feeChangeNeeded(page, shouldStop)) return 'fee-replacement';
    await continueFromHomeToApplication(page, { ...(auth || {}), shouldStop, log });
    await selectRevolvPlan(page, shouldStop, log, auth);
    await selectAnnual99(page, shouldStop, log, auth);
  }
  if (/SelectProduct/i.test(page.url())) {
    await selectRevolvPlan(page, shouldStop, log, auth);
    await selectAnnual99(page, shouldStop, log, auth);
  }
  await confirmPaymentChangeWarningModal(page, shouldStop, log);
  if (await waitStableDebitFormInputs(page, shouldStop)) return 'form-open';

  const alreadyLinkedNow = (await checkoutCardAlreadyLinked(page)) || (await isChangeDebitCardVisible(page));
  const linkedLast4 = alreadyLinkedNow ? await readMaskedCardLast4OnPage(page) : '';
  const linkedIsKnownDeclined = Boolean(linkedLast4 && isCardLast4KnownDeclined(linkedLast4));

  /* On initial entry onto /Rloc/checkout, if a non-declined card is already Saved & Linked, try charging it first */
  if (
    preferExistingLinkedCard &&
    (await checkoutCardAlreadyLinked(page)) &&
    !linkedIsKnownDeclined &&
    !(await authorizeErrorVisible(page)) &&
    !(await activationCannotCompleteVisible(page))
  ) {
    return 'already-linked';
  }

  if (await tryInlineCheckoutCardChange(page, shouldStop, log)) return 'form-open';

  /* If Change Debit Card is still visible (e.g. page was still settling), scroll and try one more time before falling back */
  if (await isChangeDebitCardVisible(page)) {
    await scrollPageContainers(page, 180);
    await sleep(400);
    if (await tryInlineCheckoutCardChange(page, shouldStop, log)) return 'form-open';
  }

  if ((await checkoutCardAlreadyLinked(page)) && preferExistingLinkedCard && !linkedIsKnownDeclined) {
    return 'already-linked';
  }

  const tile =
    (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.button.select-tile').first())) ||
    (await firstInFrames(page, (root) => root.getByRole('button', { name: /debit card/i }).first())) ||
    (await findClickableControl(page, {
      testIds: ['checkout-debit-card-tile.button.select-tile'],
      textRe: /^debit\s+card\b/i,
    }));
  if (!tile) {
    if (await checkoutCardAlreadyLinked(page)) return 'already-linked';
    if (/\/my-profile\/payment-method/i.test(page.url())) return 'fee-replacement';
    const rescueTile = await tryClaudePageRescue(page, {
      goal: 'Open the Debit Card payment section or click Change Debit Card / Confirm Warning modal on the checkout page',
      log,
      shouldStop,
    });
    if (rescueTile.executedCount > 0) {
      await waitForBlockUiClear(page, 8000, shouldStop);
      await sleep(800);
      if (await waitStableDebitFormInputs(page, shouldStop)) return 'form-open';
      if (await tryInlineCheckoutCardChange(page, shouldStop, log)) return 'form-open';
      if (await checkoutCardAlreadyLinked(page)) return 'already-linked';
      if (/\/my-profile\/payment-method/i.test(page.url())) return 'fee-replacement';
    }
    throw new Error('The debit card section is not on the checkout page.');
  }
  await realClick(page, tile);
  const started = Date.now();
  const deadline = started + 12000;
  while (Date.now() < deadline) {
    checkStop(shouldStop);
    await dismissWelcome(page, log);
    if (/\/Consumer\/home|\/my-profile\/payment-method/i.test(page.url())) return 'fee-replacement';
    await confirmPaymentChangeWarningModal(page, shouldStop, log);
    if (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.input.cardholder-name').first())) {
      return 'form-open';
    }
    if (await tryInlineCheckoutCardChange(page, shouldStop, log)) return 'form-open';
    if (Date.now() - started > 4200) {
      const text = await pageText(page);
      const framesCount = await page.locator('iframe[src*="flex.cybersource.com"]').count().catch(() => 0);
      if (
        framesCount === 0 &&
        !/unable to load secure payment fields/i.test(text) &&
        ((await checkoutCardAlreadyLinked(page)) || (await checkoutStartBuildingVisible(page)))
      ) {
        return 'already-linked';
      }
    }
    await sleep(400);
  }
  if (await checkoutStartBuildingVisible(page)) return 'already-linked';
  const rescueForm = await tryClaudePageRescue(page, {
    goal: 'Open the Debit Card input form (click Debit Card tile, Change Debit Card, or Confirm Warning popup)',
    log,
    shouldStop,
  });
  if (rescueForm.executedCount > 0) {
    await waitForBlockUiClear(page, 8000, shouldStop);
    await sleep(800);
    if (await waitStableDebitFormInputs(page, shouldStop)) return 'form-open';
    if (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.input.cardholder-name').first())) {
      return 'form-open';
    }
    if (await checkoutStartBuildingVisible(page)) return 'already-linked';
  }
  throw new Error('The debit card form did not open.');
}

async function clearFieldCompletely(loc) {
  if (!loc || !(await loc.isVisible().catch(() => false))) return false;
  await loc.press('Control+a', { timeout: 2200 }).catch(() => {});
  await loc.press('Backspace', { timeout: 2200 }).catch(() => {});
  await loc.fill('', { timeout: 2200 }).catch(() => {});
  if (!(await loc.isVisible().catch(() => false))) return false;
  const remaining = await loc.inputValue({ timeout: 1800 }).catch(() => '');
  if (remaining && remaining.length > 0) {
    await loc.press('End', { timeout: 1800 }).catch(() => {});
    for (let i = 0; i < remaining.length + 4; i++) {
      if (!(await loc.isVisible().catch(() => false))) return false;
      await loc.press('Backspace', { timeout: 1200 }).catch(() => {});
    }
  }
  return true;
}

async function fillField(page, loc, value, { clearFirst = false } = {}) {
  if (!loc || !(await loc.isVisible().catch(() => false))) {
    throw new Error('Input field closed before typing could start.');
  }
  await ensureVisibleInCenter(page, loc);
  await realClick(page, loc).catch(() => loc.click({ timeout: 3500 }).catch(() => {}));
  if (!(await loc.isVisible().catch(() => false))) {
    throw new Error('Input field closed right after focus.');
  }
  if (clearFirst) {
    await clearFieldCompletely(loc);
    await sleep(rand(110, 240));
  }
  try {
    await typeLikeHuman(loc, value, { exact: true, timeout: 4500 });
  } catch {
    if (!(await loc.isVisible().catch(() => false))) {
      throw new Error('Input field closed while typing.');
    }
    await ensureVisibleInCenter(page, loc);
    await loc.click({ timeout: 3500 }).catch(() => {});
    await clearFieldCompletely(loc);
    await loc.pressSequentially(String(value), { delay: 65, timeout: 4500 });
  }
}

async function isTextEntryElement(loc) {
  if (!loc) return false;
  return loc
    .evaluate((el) => {
      const tag = (el?.tagName || '').toUpperCase();
      return tag === 'INPUT' || tag === 'TEXTAREA';
    })
    .catch(() => false);
}

/** Card number and CVV are hosted in CyberSource frames, or directly as <input> elements on the checkout form. */
async function secureField(page, selector, fallbackPick = null) {
  const started = Date.now();
  const deadline = started + 22000;
  let scrolledOnce = false;
  while (Date.now() < deadline) {
    /* If Angular collapsed the checkout debit card tile back to "Saved Card" + "Change Debit Card", exit immediately so fillCard reopens it */
    if (
      /checkout/i.test(page.url()) &&
      Date.now() - started > 600 &&
      !(await debitFormInputsVisible(page)) &&
      ((await isChangeDebitCardVisible(page)) ||
        (await page.getByTestId('change-payment-method-warning.button.on-confirm-click').first().isVisible().catch(() => false)))
    ) {
      return null;
    }
    const frames = page.locator('iframe[src*="flex.cybersource.com"]');
    const n = await frames.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const frameEl = frames.nth(i);
      const field = frameEl.contentFrame().locator(selector).first();
      if ((await field.isVisible().catch(() => false)) && (await isTextEntryElement(field))) {
        await ensureVisibleInCenter(page, frameEl);
        return field;
      }
    }
    const plain = await firstInFrames(page, (root) => root.locator(selector).first());
    if (plain && (await isTextEntryElement(plain))) {
      await ensureVisibleInCenter(page, plain);
      return plain;
    }
    /* Only try fallbackPick if it resolves to a real <input> (never a CyberSource host <div> wrapper before the iframe loads) */
    if (fallbackPick && (n === 0 || Date.now() - started > 5000)) {
      const fb = await firstInFrames(page, fallbackPick);
      if (fb) {
        if (await isTextEntryElement(fb)) {
          await ensureVisibleInCenter(page, fb);
          return fb;
        }
        const nestedInput = fb.locator('input').first();
        if ((await nestedInput.isVisible().catch(() => false)) && (await isTextEntryElement(nestedInput))) {
          await ensureVisibleInCenter(page, nestedInput);
          return nestedInput;
        }
      }
    }
    if (!scrolledOnce && Date.now() - started > 1800) {
      scrolledOnce = true;
      await scrollPageContainers(page, 220);
    }
    await sleep(400);
  }

  const rescue = await tryClaudePageRescue(page, {
    goal: 'Open the Debit Card replacement form: click Pay Activation Fee, Change Linked Payment Method, Change Debit Card, Confirm on Warning popup, or Debit Card radio option',
    log,
    shouldStop,
  });
  if (rescue.pageState === 'paid' || (await isPaidPlanActiveOnHome(page))) {
    return 'already-paid';
  }
  if (rescue.executedCount > 0) {
    await waitForBlockUiClear(page, 8000, shouldStop);
    await sleep(700);
    await confirmPaymentChangeWarningModal(page, shouldStop, log);
    if (
      (await page.getByTestId('payment-method-edit-debit-card.input.card-name').first().isVisible().catch(() => false)) ||
      (await page.locator('app-payment-method-edit-debit-card input#cardName').first().isVisible().catch(() => false))
    ) {
      return 'profile-edit';
    }
    if (await page.getByTestId('payment-method-edit.div.select-debit-card').first().isVisible().catch(() => false)) {
      const radio = page.getByTestId('payment-method-edit.div.select-debit-card').first();
      await clickActionControl(page, radio, { shouldStop });
      await sleep(600);
      if (await page.getByTestId('payment-method-edit-debit-card.input.card-name').first().isVisible().catch(() => false)) {
        return 'profile-edit';
      }
    }
    if (
      (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.input.cardholder-name').first())) ||
      (await tryInlineCheckoutCardChange(page, shouldStop, log))
    ) {
      return 'checkout';
    }
  }
  return null;
}

async function fillVerifiedDigitsField(page, loc, rawValue, { label = 'card field' } = {}) {
  const wantDigits = String(rawValue ?? '').replace(/\D/g, '');
  if (!wantDigits) throw new Error(`Missing digits for ${label}.`);

  for (let attempt = 0; attempt < 3; attempt++) {
    if (!loc || !(await loc.isVisible().catch(() => false))) {
      throw new Error(`${label} field closed while typing.`);
    }
    await ensureVisibleInCenter(page, loc);
    await loc.click({ timeout: 3500 }).catch(() => loc.click({ force: true, timeout: 2500 }).catch(() => {}));
    if (!(await loc.isVisible().catch(() => false))) {
      throw new Error(`${label} field closed after focus.`);
    }
    await loc.focus({ timeout: 2200 }).catch(() => {});
    await clearFieldCompletely(loc);
    await sleep(rand(70, 150));

    if (attempt === 0) {
      await loc.pressSequentially(wantDigits, { delay: rand(34, 68), timeout: 4500 }).catch(async () => {
        await loc.fill(wantDigits, { timeout: 3500 });
      });
    } else {
      await loc.fill(wantDigits, { timeout: 3500 }).catch(() => {});
      const afterFill = (await loc.inputValue({ timeout: 2200 }).catch(() => '')).replace(/\D/g, '');
      if (afterFill !== wantDigits) {
        await clearFieldCompletely(loc);
        await loc.pressSequentially(wantDigits, { delay: 42, timeout: 4500 }).catch(() => {});
      }
    }

    await sleep(110);
    if (!(await loc.isVisible().catch(() => false))) {
      throw new Error(`${label} field closed before verification.`);
    }
    const haveDigits = (await loc.inputValue({ timeout: 2200 }).catch(() => '')).replace(/\D/g, '');
    if (haveDigits === wantDigits) return;
  }

  const finalDigits = (await loc.inputValue({ timeout: 2200 }).catch(() => '')).replace(/\D/g, '');
  if (!finalDigits || finalDigits.length < wantDigits.length) {
    throw new Error(`Could not enter all digits into ${label} (typed ${finalDigits.length}/${wantDigits.length}).`);
  }
}

async function fillCardOnce(page, { name, card, keepExistingName = false }) {
  const holder =
    (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.input.cardholder-name').first())) ||
    (await firstInFrames(page, (root) => root.getByLabel(/cardholder name/i).first()));
  if (!holder) throw new Error('Cardholder name field is not on the debit card form.');
  await ensureVisibleInCenter(page, holder);

  const currentHolder = (await holder.inputValue({ timeout: 2200 }).catch(() => '')).trim();
  const sameHolder = currentHolder && currentHolder.toLowerCase() === String(name || '').trim().toLowerCase();
  if (!(currentHolder && (keepExistingName || sameHolder))) {
    await fillField(page, holder, name, { clearFirst: Boolean(currentHolder) });
    const verifyHolder = (await holder.inputValue({ timeout: 2200 }).catch(() => '')).trim();
    if (!verifyHolder) await holder.fill(String(name || ''), { timeout: 3000 }).catch(() => {});
  }

  const number = await secureField(
    page,
    '#number, input[name="number"], input[autocomplete="cc-number"]',
    (root) =>
      root.getByTestId('checkout-debit-card-tile.input.card-number').or(root.getByLabel(/debit card number|card number/i)).first()
  );
  if (!number) throw new Error('Debit card number field is not on the form.');
  await fillVerifiedDigitsField(page, number, card.cardNumber, { label: 'Debit card number' });

  let expiration =
    (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.input.expiration').first())) ||
    (await firstInFrames(page, (root) => root.getByRole('textbox', { name: /mm\/yy|expiration/i }).first())) ||
    (await firstInFrames(page, (root) => root.getByLabel(/expiration/i).first()));
  if (!expiration) {
    await scrollPageContainers(page, 240);
    await sleep(250);
    expiration =
      (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.input.expiration').first())) ||
      (await firstInFrames(page, (root) => root.getByRole('textbox', { name: /mm\/yy|expiration/i }).first())) ||
      (await firstInFrames(page, (root) => root.getByLabel(/expiration/i).first()));
  }
  if (!expiration) throw new Error('Expiration field is not on the debit card form.');
  await fillVerifiedDigitsField(page, expiration, card.expiration, { label: 'Expiration date' });

  const cvv = await secureField(
    page,
    '#securityCode, input[name="securityCode"], input[autocomplete="cc-csc"]',
    (root) =>
      root.getByTestId('checkout-debit-card-tile.input.cvv').or(root.getByLabel(/^cvv/i)).first()
  );
  if (!cvv) throw new Error('CVV field is not on the debit card form.');
  await fillVerifiedDigitsField(page, cvv, normalizeCardCvv(card.cvv), { label: 'CVV' });
}

async function fillCard(page, { name, card, keepExistingName = false, shouldStop = null, log = null }) {
  for (let formTry = 0; formTry < 2; formTry++) {
    try {
      await dismissWelcome(page, log);
      if (formTry > 0) {
        await waitForBlockUiClear(page, 8000, shouldStop);
        if (!(await debitFormInputsVisible(page))) {
          log?.('Debit card tile collapsed back to Saved Card. Re-clicking Change Debit Card to reopen fields.');
          const reopened = await tryInlineCheckoutCardChange(page, shouldStop, log);
          if (!reopened && !(await debitFormInputsVisible(page))) {
            throw new Error('Debit card form stayed closed on checkout page.');
          }
        }
      }
      await fillCardOnce(page, { name, card, keepExistingName });
      return;
    } catch (err) {
      if (err?.code === 'STOPPED' || shouldStop?.()) throw err;
      if (formTry === 0 && /checkout/i.test(page.url()) && !(await debitFormInputsVisible(page))) {
        continue;
      }
      throw err;
    }
  }
}

async function clickLinkCard(page) {
  let button =
    (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.button.submit').first())) ||
    (await firstInFrames(page, (root) => root.getByRole('button', { name: /link debit card/i }).first()));
  if (!button) {
    await scrollPageContainers(page, 260);
    await sleep(250);
    button =
      (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.button.submit').first())) ||
      (await firstInFrames(page, (root) => root.getByRole('button', { name: /link debit card/i }).first()));
  }
  if (!button) throw new Error('Link Debit Card button is not on the form.');
  await ensureVisibleInCenter(page, button);
  await realClick(page, button);
}

const CARD_AUTH_ERROR_RE =
  /couldn[’'`]?t authorize your card|could not authorize your card|unable to authorize your card|double-check that your card details are correct/i;

async function authorizeErrorVisible(page) {
  const text = await pageText(page);
  if (CARD_AUTH_ERROR_RE.test(text)) return true;
  return page.getByText(CARD_AUTH_ERROR_RE).first().isVisible().catch(() => false);
}

async function debitFormInputsVisible(page) {
  const holder = await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.input.cardholder-name').first());
  if (holder) return true;
  const exp = await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.input.expiration').first());
  if (exp) return true;
  return false;
}

async function paymentOutcome(page, shouldStop, { hadErrorBefore = false, log = null } = {}) {
  const started = Date.now();
  let deadline = started + 75000;
  const hardMaxDeadline = started + 120000;
  let errorCleared = !hadErrorBefore;
  let sawBusy = false;
  let collapsedTicks = 0;
  let loggedSlowLink = false;

  /* Brief settle so the submit request begins before inspecting prior banners */
  if (hadErrorBefore) {
    await sleep(950);
  } else {
    await sleep(450);
  }

  while (Date.now() < deadline) {
    checkStop(shouldStop);

    const processingNow = await isCardProcessingActive(page);
    if (processingNow) {
      sawBusy = true;
      collapsedTicks = 0;
      deadline = Math.min(hardMaxDeadline, Math.max(deadline, Date.now() + 20000));
      if (!loggedSlowLink && Date.now() - started > 14000) {
        loggedSlowLink = true;
        log?.('Card authorization is still processing on Credit Strong — waiting for result…');
      }
      await sleep(500);
      continue;
    }

    const text = await pageText(page);
    if (/unable to load secure payment fields/i.test(text)) return 'fields-broken';

    const denied = CARD_AUTH_ERROR_RE.test(text) || (await authorizeErrorVisible(page));
    const submitBtn =
      (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.button.submit').first())) ||
      (await firstInFrames(page, (root) => root.getByRole('button', { name: /link debit card/i }).first()));
    const submitDisabled = submitBtn ? await submitBtn.isDisabled().catch(() => false) : false;
    const submitReady = Boolean(submitBtn && !submitDisabled);
    const inputsOpen = await debitFormInputsVisible(page);

    if (!denied) errorCleared = true;
    if (!submitReady) sawBusy = true;

    /* While Link Debit Card button is still mounted & disabled (request in flight) with no decline alert, keep waiting! */
    if (submitBtn && submitDisabled && !denied) {
      collapsedTicks = 0;
      deadline = Math.min(hardMaxDeadline, Math.max(deadline, Date.now() + 18000));
      if (!loggedSlowLink && Date.now() - started > 14000) {
        loggedSlowLink = true;
        log?.('Card authorization is still processing on Credit Strong — waiting for result…');
      }
      await sleep(550);
      continue;
    }

    if (denied) {
      collapsedTicks = 0;
      const freshDecline = !hadErrorBefore
        ? (submitReady || Date.now() - started > 2000)
        : ((errorCleared || sawBusy) && submitReady) || (submitReady && Date.now() - started > 7000);
      if (freshDecline) return 'declined';
    } else {
      const explicitLinked =
        (await checkoutCardAlreadyLinked(page)) ||
        (await isChangeDebitCardVisible(page)) ||
        (/saved card/i.test(text) && /\blinked\b/i.test(text)) ||
        /debit card linked|card linked|successfully linked|payment method (has been )?(added|saved|linked)/i.test(text);

      if (explicitLinked && !inputsOpen) {
        await waitForBlockUiClear(page, 12000, shouldStop);
        await sleep(650);
        if (await isCardProcessingActive(page)) continue;
        if (!(await authorizeErrorVisible(page))) return 'linked';
      }

      /* Fallback only when inputs & Link button both collapsed AND Start Building My Credit is rendered with no spinner */
      if (!inputsOpen && !submitBtn && Date.now() - started > 3500 && (await checkoutStartBuildingVisible(page))) {
        collapsedTicks++;
        if (collapsedTicks >= 6) {
          await waitForBlockUiClear(page, 10000, shouldStop);
          if (!(await authorizeErrorVisible(page)) && !(await debitFormInputsVisible(page))) {
            return 'linked';
          }
        }
      } else {
        collapsedTicks = 0;
      }
    }

    await sleep(650);
  }

  await waitForBlockUiClear(page, 10000, shouldStop);
  const finalText = await pageText(page);
  if (/unable to load secure payment fields/i.test(finalText)) return 'fields-broken';
  if (CARD_AUTH_ERROR_RE.test(finalText) || (await authorizeErrorVisible(page))) return 'declined';
  if (!(await debitFormInputsVisible(page)) && ((await checkoutCardAlreadyLinked(page)) || (await isChangeDebitCardVisible(page)))) {
    return 'linked';
  }
  return 'unknown';
}

async function agreementBox(page) {
  return (
    (await firstInFrames(page, (root) =>
      root.locator('[data-testid="checkout-review-accept.checkbox.accept-documents"] .p-checkbox-box').first()
    )) ||
    (await firstInFrames(page, (root) =>
      root.locator('app-checkout-review-accept .p-checkbox-box, [data-testid*="checkout-review-accept" i] .p-checkbox-box').first()
    )) ||
    (await firstInFrames(page, (root) => root.getByTestId('checkout-review-accept.checkbox.accept-documents').first())) ||
    (await firstInFrames(page, (root) => root.getByRole('checkbox', { name: /i have read and accept/i }).first()))
  );
}

async function agreementChecked(page, box = null) {
  const domChecked = await page
    .evaluate(() => {
      const host =
        document.querySelector('[data-testid="checkout-review-accept.checkbox.accept-documents"]') ||
        document.querySelector('app-checkout-review-accept');
      if (host) {
        const inp = host.querySelector('input[type="checkbox"]');
        if (inp instanceof HTMLInputElement && inp.checked) return true;
        if (host.querySelector('.p-checkbox-checked, .p-checkbox-box.p-highlight, [aria-checked="true"]')) return true;
      }
      return false;
    })
    .catch(() => false);
  if (domChecked) return true;

  const target = box || (await agreementBox(page));
  if (!target) return false;
  if (await target.isChecked().catch(() => false)) return true;
  const marked = await target.getAttribute('aria-checked').catch(() => '');
  if (marked === 'true') return true;
  const cls = (await target.getAttribute('class').catch(() => '')) || '';
  return /\b(p-highlight|p-checkbox-checked|checked|is-checked|--on)\b/i.test(cls) && !/unchecked/i.test(cls);
}

async function acceptTerms(page, shouldStop = null) {
  await waitForBlockUiClear(page, 12000, shouldStop);
  const box = await agreementBox(page);
  if (!box) return;
  if (await agreementChecked(page, box)) return;

  await ensureVisibleInCenter(page, box);
  /* Click the 20x20 checkbox square itself (top-left if box spans the label) so we never click the blue PDF agreement hyperlinks! */
  const rect = await box.boundingBox().catch(() => null);
  if (rect && rect.width > 56) {
    await box.click({ position: { x: 12, y: Math.min(14, Math.max(6, Math.round(rect.height / 2))) }, timeout: 3500 }).catch(() => {});
  } else {
    await realClick(page, box).catch(() => box.click({ force: true, timeout: 3000 }).catch(() => {}));
  }
  await sleep(250);

  if (!(await agreementChecked(page, box))) {
    await page
      .evaluate(() => {
        const host =
          document.querySelector('[data-testid="checkout-review-accept.checkbox.accept-documents"]') ||
          document.querySelector('app-checkout-review-accept');
        const root = host || document;
        const pBox = root.querySelector('.p-checkbox-box');
        const inp = root.querySelector('input[type="checkbox"]');
        if (inp instanceof HTMLInputElement && !inp.checked) {
          if (pBox instanceof HTMLElement) pBox.click();
          if (!inp.checked) {
            inp.click();
            if (!inp.checked) {
              inp.checked = true;
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              inp.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }
        } else if (pBox instanceof HTMLElement && !pBox.classList.contains('p-highlight')) {
          pBox.click();
        }
      })
      .catch(() => {});
    await sleep(250);
  }
}

async function clickStartBuilding(page, shouldStop, log = null) {
  let deadline = Date.now() + 35000;
  const maxDeadline = Date.now() + 65000;
  let button = null;
  while (Date.now() < deadline) {
    checkStop(shouldStop);
    if (await isCardProcessingActive(page)) {
      deadline = Math.min(maxDeadline, Math.max(deadline, Date.now() + 15000));
      await sleep(450);
      continue;
    }
    await dismissWelcome(page, log);
    await confirmPaymentChangeWarningModal(page, shouldStop, log);
    if (await authorizeErrorVisible(page)) {
      return { started: false, lateDecline: true };
    }
    const box = await agreementBox(page);
    if (box && !(await agreementChecked(page, box))) {
      await acceptTerms(page, shouldStop);
    }
    button =
      (await firstInFrames(page, (root) => root.getByTestId('checkout-review-accept.button.submit').first())) ||
      (await firstInFrames(page, (root) => root.getByRole('button', { name: /start building my credit/i }).first()));
    if (button && !(await button.isDisabled().catch(() => false))) break;
    /* If button is still disabled, toggle PrimeNG .p-checkbox-box / underlying checkbox input directly */
    if (button && (await button.isDisabled().catch(() => false))) {
      await scrollPageContainers(page, 180);
      await acceptTerms(page, shouldStop);
    }
    await sleep(500);
  }
  if ((await authorizeErrorVisible(page)) || (await debitFormInputsVisible(page))) {
    return { started: false, lateDecline: true };
  }
  if (!button) throw new Error('Start Building My Credit is not on the page.');
  if (await button.isDisabled().catch(() => false)) {
    throw new Error('Start Building My Credit is still off because the agreement box is not checked.');
  }
  await clickActionControl(page, button, { shouldStop });
  return { started: true, lateDecline: false };
}

let policyAgreeSeq = 0;

/**
 * Detects Credit Strong's "Enable the Enhanced Market Place" / "Agree to Updated Privacy Policy"
 * PDF agreement modal, scrolls the modal (and inner policy viewer) to the bottom, and clicks the
 * green "I Agree" / "Agree" button at the bottom of the modal (never "Download Agreement (PDF)",
 * "Opt Out", or the close "×" button).
 */
export async function dismissPolicyOrMarketplaceModal(page, log = null) {
  const inspectAndScrollModal = async () => {
    const token = `cs-pol-agree-${++policyAgreeSeq}`;
    return page
      .evaluate((tok) => {
        for (const old of document.querySelectorAll('[data-csbot-policy-agree]')) {
          old.removeAttribute('data-csbot-policy-agree');
        }

        const policyRe =
          /enable\s+the\s+enhanced\s+market\s*place|agree\s+to\s+updated\s+privacy\s+policy|we\s+will\s+not\s+enable\s+this\s+feature\s+until\s+you\s+accept|austin\s+capital\s+bank[\s\S]{0,180}download\s+agreement\s*\(pdf\)/i;

        const isVis = (el) => {
          if (!(el instanceof Element)) return false;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
          const r = el.getBoundingClientRect();
          return r.width > 4 && r.height > 4;
        };

        let dialogBox = null;
        let smallestArea = Infinity;
        const candidates = document.querySelectorAll(
          '[role="dialog"], [aria-modal="true"], .p-dialog, .p-dynamicdialog, .modal-content, .modal-dialog, .modal, [class*="modal" i], [class*="dialog" i], div, section'
        );

        for (const el of candidates) {
          if (!isVis(el)) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 260 || r.height < 180) continue;
          /* Skip full-viewport masks when looking for the inner white dialog card */
          const isFullMask = r.width >= window.innerWidth * 0.96 && r.height >= window.innerHeight * 0.94;
          const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          if (!txt || !policyRe.test(txt)) continue;
          const area = r.width * r.height + (isFullMask ? 1e9 : 0);
          if (area < smallestArea) {
            smallestArea = area;
            dialogBox = el;
          }
        }

        if (!dialogBox) return { open: false };

        const searchRoot =
          dialogBox.closest('.p-dialog, [role="dialog"], .p-dialog-mask, .cdk-overlay-container, .modal') || dialogBox;

        /* 1. Scroll both the inner Privacy Policy text viewer AND the modal body to the bottom so the green Agree button is visible & enabled */
        const scrollables = [dialogBox, searchRoot, ...searchRoot.querySelectorAll('div, section, article, main')];
        for (const sc of scrollables) {
          if (!(sc instanceof HTMLElement)) continue;
          const st = getComputedStyle(sc);
          if (/(auto|scroll)/.test(st.overflowY) && sc.scrollHeight > sc.clientHeight + 8) {
            sc.scrollTop = sc.scrollHeight;
            sc.dispatchEvent(new Event('scroll', { bubbles: true }));
          }
        }

        /* If an unchecked agreement checkbox exists inside the modal, check it before clicking Agree */
        for (const cb of searchRoot.querySelectorAll('input[type="checkbox"]')) {
          if (cb instanceof HTMLInputElement && !cb.checked && isVis(cb)) {
            cb.click();
          }
        }

        const forbiddenRe =
          /download|\.pdf|opt[\s-]*out|disagree|decline|cancel|close|not\s+now|no,?\s*thanks|skip|maybe\s+later|dismiss|^[×✕✖✗xX]$/i;
        const primaryAgreeTextRe =
          /^(i\s+agree|agree(\s*&\s*continue|\s+and\s+continue|\s+to\s+(?:terms|privacy\s+policy))?|accept(\s*&\s*continue|\s+and\s+continue|\s+terms)?)$/i;
        const secondaryEnableTextRe = /^enable(\s+(?:the\s+)?(?:enhanced\s+)?market\s*place)?$/i;

        const isGreenColor = (rgbStr) => {
          const m = String(rgbStr || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
          if (!m) return false;
          const r = Number(m[1]);
          const g = Number(m[2]);
          const b = Number(m[3]);
          return g >= 110 && g > r + 20 && g > b + 20;
        };

        let best = null;
        let bestScore = -1e9;

        for (const el of searchRoot.querySelectorAll('button, p-button, a, [role="button"], input[type="button"], input[type="submit"], [data-testid], div, span')) {
          if (!(el instanceof HTMLElement) || !isVis(el)) continue;
          const st = getComputedStyle(el);
          if (st.pointerEvents === 'none') continue;
          const r = el.getBoundingClientRect();
          if (r.width < 40 || r.height < 20 || r.width > 680 || r.height > 110) continue;

          const rawTxt = el.tagName === 'INPUT' ? el.value || '' : el.innerText || el.textContent || '';
          const txt = rawTxt.replace(/\s+/g, ' ').trim();
          if (!txt || txt.length > 48) continue;
          if (forbiddenRe.test(txt)) continue;

          const href = (el.getAttribute('href') || '').toLowerCase();
          if (href.includes('.pdf') || href.includes('download')) continue;

          const testId = (el.getAttribute('data-testid') || '').toLowerCase();
          if (/close|dismiss|cancel|opt[-_]?out|decline|download|pdf/i.test(testId)) continue;

          const matchesPrimaryAgree = primaryAgreeTextRe.test(txt);
          const matchesTestIdAgree = /(^|[._-])(i[-_]?agree|agree|accept)($|[._-])/i.test(testId);
          const matchesEnable = secondaryEnableTextRe.test(txt);

          if (!matchesPrimaryAgree && !matchesTestIdAgree && !matchesEnable) continue;

          let score = 0;
          if (matchesPrimaryAgree) score += 160;
          if (matchesTestIdAgree) score += 120;
          if (matchesEnable) score += 70;

          if (isGreenColor(st.backgroundColor) || /\bgreen\b/i.test(el.className || '')) {
            score += 75;
          }

          const tag = el.tagName.toUpperCase();
          if (tag === 'BUTTON' || tag === 'P-BUTTON' || tag === 'INPUT' || el.getAttribute('role') === 'button') {
            score += 45;
          }
          if (testId) score += 25;
          if (st.cursor === 'pointer') score += 20;

          const disabled =
            el.hasAttribute('disabled') ||
            el.getAttribute('aria-disabled') === 'true' ||
            /\b(p-disabled|disabled)\b/i.test(el.className || '');
          if (disabled) score -= 90;

          /* Prefer outer <button> over inner label <span> with identical text */
          const p = el.parentElement;
          if (p && p !== dialogBox) {
            const pTxt = (p.innerText || p.textContent || '').replace(/\s+/g, ' ').trim();
            const pTag = p.tagName.toUpperCase();
            if (pTxt === txt && (pTag === 'BUTTON' || pTag === 'P-BUTTON' || p.getAttribute('role') === 'button')) {
              score -= 30;
            }
          }

          if (score > bestScore) {
            bestScore = score;
            best = el;
          }
        }

        if (!best) {
          return { open: true, hasTarget: false };
        }

        best.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' });
        best.setAttribute('data-csbot-policy-agree', tok);
        const br = best.getBoundingClientRect();
        return {
          open: true,
          hasTarget: true,
          token: tok,
          label: (best.innerText || best.textContent || '').replace(/\s+/g, ' ').trim(),
          point: {
            x: Math.round(br.left + br.width / 2),
            y: Math.round(br.top + br.height / 2),
          },
        };
      }, token)
      .catch(() => ({ open: false }));
  };

  let agreedAny = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const state = await inspectAndScrollModal();
    if (!state?.open) break;

    if (!state.hasTarget) {
      await sleep(300);
      continue;
    }

    let clicked = false;
    if (state.token) {
      const agreeLoc = page.locator(`[data-csbot-policy-agree="${state.token}"]`).first();
      if (await agreeLoc.isVisible().catch(() => false)) {
        await agreeLoc.scrollIntoViewIfNeeded().catch(() => {});
        clicked = await agreeLoc.click({ timeout: 2800 }).then(() => true).catch(() => false);
        if (!clicked) {
          clicked = await agreeLoc.click({ force: true, timeout: 2200 }).then(() => true).catch(() => false);
        }
        if (!clicked) {
          clicked = await safeDomClick(agreeLoc);
        }
      }
    }

    if (
      !clicked &&
      state.point &&
      state.point.x > 4 &&
      state.point.y > 4
    ) {
      await page.mouse.click(state.point.x, state.point.y).catch(() => {});
    }

    await sleep(450);
    await waitForBlockUiClear(page, 6000).catch(() => {});

    const stillThere = await inspectAndScrollModal();
    if (stillThere?.open && stillThere.hasTarget && stillThere.token) {
      const retryLoc = page.locator(`[data-csbot-policy-agree="${stillThere.token}"]`).first();
      await safeDomClick(retryLoc);
      await sleep(450);
      await waitForBlockUiClear(page, 6000).catch(() => {});
    }

    const afterCheck = await inspectAndScrollModal();
    if (!afterCheck?.open) {
      agreedAny = true;
      log?.('Agreed to Enhanced Market Place / Updated Privacy Policy popup.');
      await waitForBlockUiClear(page, 5000).catch(() => {});
      break;
    }
  }

  return agreedAny;
}

export async function dismissWelcome(page, log = null) {
  await dismissPolicyOrMarketplaceModal(page, log);
  for (let i = 0; i < 2; i++) {
    await dismissPolicyOrMarketplaceModal(page, log);
    if (await feeIssueModalVisible(page)) return;
    if (await page.getByTestId('payment-method-modal.button.review-payment-information').first().isVisible().catch(() => false)) return;
    if (await page.getByTestId('change-payment-method-warning.button.on-confirm-click').first().isVisible().catch(() => false)) return;
    if (await page.getByText(/not designed to transfer funds|you[’'`]?re all set/i).first().isVisible().catch(() => false)) return;

    const byId = page.getByTestId('congratz.button.close').first();
    let close = null;
    if (await byId.isVisible().catch(() => false)) close = byId;
    if (!close) {
      close = await firstInFrames(page, (root) =>
        root.locator('[role="dialog"], div, section').filter({ hasText: /congratulations on taking the first step/i }).getByRole('button', { name: /^close$/i }).first()
      );
    }
    if (!close) return;
    const clicked = await close.click({ timeout: 1800 }).then(() => true).catch(() => false);
    if (!clicked) return;
    await sleep(rand(350, 700));
  }
}

const ACTIVATION_CANNOT_COMPLETE_RE =
  /could not complete your activation|couldn[’'`]?t complete your activation|unable to complete your activation/i;

async function activationCannotCompleteVisible(page) {
  const text = await pageText(page);
  if (ACTIVATION_CANNOT_COMPLETE_RE.test(text)) return true;
  return page.getByText(ACTIVATION_CANNOT_COMPLETE_RE).first().isVisible().catch(() => false);
}

function feeDeclinedText(text) {
  return /transaction declined|issue processing your activation fee|payment declined|payment failed|review your payment information and try again|this is your \d+(?:st|nd|rd|th) attempt|unable to process your payment|payment could not be processed/i.test(
    text
  );
}

function feePaidSuccessText(text) {
  if (feeDeclinedText(text) || ACTIVATION_CANNOT_COMPLETE_RE.test(text)) return false;
  return /payment (was )?successful|activation fee (has been |was )?paid|thank you for your payment/i.test(text);
}

export function savingsUnlockedText(text) {
  if (!text) return false;
  if (feeDeclinedText(text) || ACTIVATION_CANNOT_COMPLETE_RE.test(text)) return false;
  return (
    /savings\s+unlocked\??[\s\S]{0,80}\bunlocked\b/i.test(text) ||
    /\bdate\s+unlocked\b/i.test(text) ||
    (/savings\s+account/i.test(text) && /revolv/i.test(text) && /savings\s+balance/i.test(text))
  );
}

export function revolvPlanActive(text) {
  if (!text) return false;
  if (feeDeclinedText(text) || ACTIVATION_CANNOT_COMPLETE_RE.test(text)) return false;
  if (/revolv[\s\S]{0,220}\bactive\b/i.test(text)) return true;
  if (/credit\s+builder[\s\S]{0,160}\bactive\b/i.test(text) && /revolv/i.test(text)) return true;
  if (/monthly\s+savings\s+plan[\s\S]{0,120}\bactive\b/i.test(text)) return true;
  if (savingsUnlockedText(text)) return true;
  return false;
}

/**
 * Positions /Consumer/home directly on the upper-middle accounts band (<app-home-accounts-grid> / <app-rloc-loan-account>, y ≈ 200)
 * instead of cumulatively scrolling down to the page footer past the active Revolv plan card.
 */
export async function focusHomeAccountsSection(page, { targetScrollY = 220 } = {}) {
  return page
    .evaluate((fallbackY) => {
      const anchor =
        document.querySelector('[data-testid="rloc-loan-account.button.setup-savings-plan"]') ||
        document.querySelector('[data-testid="rloc-loan-account.button.retry-payment"]') ||
        document.querySelector('app-rloc-loan-account') ||
        document.querySelector('app-home-account-tile') ||
        document.querySelector('app-home-accounts-grid');

      if (anchor instanceof HTMLElement) {
        const st = getComputedStyle(anchor);
        const r = anchor.getBoundingClientRect();
        if (st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0) {
          anchor.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' });
          return { foundAnchor: true, scrollY: window.scrollY || document.scrollingElement?.scrollTop || 0 };
        }
      }

      const clampedY = Math.max(0, Math.min(Number(fallbackY) || 220, 380));
      window.scrollTo(0, clampedY);
      if (document.scrollingElement) document.scrollingElement.scrollTop = clampedY;
      for (const el of document.querySelectorAll(
        'main, section, .main-content, app-dashboard-section, [class*="scroll"], [class*="content"]'
      )) {
        const st = getComputedStyle(el);
        if (/(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 16) {
          el.scrollTop = Math.min(clampedY, Math.max(0, el.scrollHeight - el.clientHeight));
        }
      }
      return { foundAnchor: false, scrollY: clampedY };
    }, targetScrollY)
    .catch(() => ({ foundAnchor: false, scrollY: 0 }));
}

/**
 * Inspects both rendered page text and the live <app-home-accounts-grid> / <app-rloc-loan-account> DOM
 * (regardless of current scroll position) to determine if the account's Revolv plan is active/paid.
 */
export async function isPaidPlanActiveOnHome(page, cachedText = null) {
  const url = page.url() || '';
  if (/\/Consumer\/accounts\/savings/i.test(url)) return true;
  if (/\/Rloc\/(SelectProduct|checkout)/i.test(url)) return false;

  if (await feeIssueModalVisible(page)) return false;
  if (await page.locator('.returned-admin-fee-div').first().isVisible().catch(() => false)) return false;

  const text = cachedText !== null ? cachedText : await pageText(page);
  if (feeDeclinedText(text) || ACTIVATION_CANNOT_COMPLETE_RE.test(text)) return false;
  if (revolvPlanActive(text) || feePaidSuccessText(text)) return true;

  if (!/\/Consumer\/home/i.test(url)) return false;

  const domPaid = await page
    .evaluate(() => {
      const isMountedNotHidden = (el) => {
        if (!(el instanceof Element)) return false;
        const st = getComputedStyle(el);
        return st.display !== 'none' && st.visibility !== 'hidden';
      };

      const retryBtn = document.querySelector('[data-testid="rloc-loan-account.button.retry-payment"]');
      if (retryBtn && isMountedNotHidden(retryBtn)) return false;

      const setupBtn = document.querySelector('[data-testid="rloc-loan-account.button.setup-savings-plan"]');
      if (setupBtn && isMountedNotHidden(setupBtn)) return true;

      const tiles = document.querySelectorAll('app-rloc-loan-account, app-home-account-tile, app-home-accounts-grid');
      for (const tile of tiles) {
        if (!isMountedNotHidden(tile)) continue;
        const txt = (tile.innerText || tile.textContent || '').replace(/\s+/g, ' ').trim();
        if (!txt) continue;
        if (
          /retry\s+payment|continue\s*(to\s*)?(my\s+|your\s+|the\s+)?application|complete\s*(my\s+|your\s+|the\s+)?application|resume\s*(my\s+|your\s+|the\s+)?application|finish\s*(my\s+|your\s+|the\s+)?application|issue\s+processing/i.test(
            txt
          )
        ) {
          return false;
        }
        if (
          /\bactive\b/i.test(txt) ||
          /\bset\s*up\b/i.test(txt) ||
          /savings\s+unlocked/i.test(txt) ||
          (/revolv/i.test(txt) &&
            /credit\s+limit|available\s+credit|savings\s+balance|savings\s+transfer|account\s+details/i.test(txt))
        ) {
          return true;
        }
      }
      return false;
    })
    .catch(() => false);

  return Boolean(domPaid);
}

/**
 * Detects when Credit Strong automatically disabled/reversed an account's plan after prior card attempts:
 * /Consumer/home is fully loaded ("Score Factors / Credit Report / ..." shell mounted), there is NO active plan,
 * NO in-progress plan tile (<app-home-accounts-grid> is completely blank), NO "Continue Application" / "Retry payment",
 * and NO "Issue Processing Your Activation Fee" popup.
 */
export async function isDisabledBlankPlanOnHome(page, cachedText = null) {
  const url = page.url() || '';
  if (!/\/Consumer\/home/i.test(url)) return false;
  if (await isBlockUiActive(page)) return false;
  if (await feeIssueModalVisible(page)) return false;
  if (await page.locator('.returned-admin-fee-div').first().isVisible().catch(() => false)) return false;

  const text = cachedText !== null ? cachedText : await pageText(page);
  if (feeDeclinedText(text) || ACTIVATION_CANNOT_COMPLETE_RE.test(text)) return false;
  if (await isPaidPlanActiveOnHome(page, text)) return false;
  if (await findContinueToApplicationButton(page)) return false;
  if (await page.getByTestId('rloc-loan-account.button.retry-payment').first().isVisible().catch(() => false)) {
    return false;
  }

  return page
    .evaluate(() => {
      const isVis = (el) => {
        if (!(el instanceof Element)) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 4 && r.height > 4;
      };

      /* Require the Consumer Home dashboard content to actually be rendered (not a still-loading blank page) */
      const homeLoaded =
        Boolean(isVis(document.querySelector('app-my-services, [data-testid*="my-services" i]'))) ||
        /score\s+factors[\s\S]{0,120}credit\s+report/i.test(document.body?.innerText || '');
      if (!homeLoaded) return false;

      /* Ensure no plan or savings or pending-application tile has any content */
      const tiles = document.querySelectorAll(
        'app-home-account-tile, app-rloc-loan-account, app-savings-account, [data-testid^="rloc-loan-account"]'
      );
      for (const t of tiles) {
        if (!isVis(t)) continue;
        const txt = (t.innerText || t.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt.length > 0) return false;
      }

      const grid = document.querySelector('app-home-accounts-grid');
      if (grid) {
        const gTxt = (grid.innerText || grid.textContent || '').replace(/\s+/g, ' ').trim();
        if (gTxt.length > 0) return false;
      }

      /* Reject if any "Continue Application" / "Pay Activation Fee" / "Retry payment" control exists on home */
      for (const ctrl of document.querySelectorAll('app-home button, app-home a, app-home [role="button"]')) {
        if (!isVis(ctrl)) continue;
        const cTxt = (ctrl.innerText || ctrl.textContent || '').replace(/\s+/g, ' ').trim();
        if (
          /^(pay\s+activation\s+fee|retry\s+payment|set\s*up|continue\s*(to\s*)?(my\s+|your\s+|the\s+)?application|complete\s*(my\s+|your\s+|the\s+)?application)$/i.test(
            cTxt
          )
        ) {
          return false;
        }
      }

      return true;
    })
    .catch(() => false);
}

async function feeIssueModalVisible(page) {
  const modal = page
    .locator('[role="dialog"], .p-dialog, .modal, app-payment-method-modal')
    .filter({ hasText: /issue processing your activation fee|transaction declined/i })
    .first();
  if (await modal.isVisible().catch(() => false)) return true;
  return page.getByText(/issue processing your activation fee/i).first().isVisible().catch(() => false);
}

async function feeOutcome(
  page,
  shouldStop,
  { hadDeclinedBefore = false, hadActivationAlertBefore = false, fromCheckout = false } = {}
) {
  const started = Date.now();
  let deadline = started + 55000;
  let declinedCleared = !hadDeclinedBefore;
  let activationAlertCleared = !hadActivationAlertBefore;
  let sawBusy = false;
  let paymentMethodIdleTicks = 0;
  let homeArrivedAt = 0;
  let homeAnchorCentered = false;
  let homePositionPasses = 0;
  let checkedPaymentMethodFromHome = false;

  if (hadDeclinedBefore || hadActivationAlertBefore) {
    await sleep(1200);
  }

  while (Date.now() < deadline) {
    checkStop(shouldStop);
    if (await isCardProcessingActive(page)) {
      sawBusy = true;
      paymentMethodIdleTicks = 0;
      deadline = Math.min(started + 115000, Math.max(deadline, Date.now() + 20000));
      await sleep(450);
      continue;
    }
    await dismissWelcome(page);
    const text = await pageText(page);
    const activationBlockedNow =
      ACTIVATION_CANNOT_COMPLETE_RE.test(text) || (await activationCannotCompleteVisible(page));
    const returnedAdminFeeVisible = await page.locator('.returned-admin-fee-div').first().isVisible().catch(() => false);
    const declinedNow = feeDeclinedText(text) || returnedAdminFeeVisible || (await feeIssueModalVisible(page));
    const payBtn = page
      .getByTestId('payment-method.button.pay-activation-fee')
      .or(page.getByRole('button', { name: /^pay activation fee$/i }))
      .first();
    const changeBtn = page
      .getByTestId('payment-method.button.change-linked-payment-method')
      .or(page.getByRole('button', { name: /change (linked )?payment method/i }))
      .first();
    const startBtn = page
      .getByTestId('checkout-review-accept.button.submit')
      .or(page.getByRole('button', { name: /start building my credit/i }))
      .first();
    const payVisible = await payBtn.isVisible().catch(() => false);
    const payReady = payVisible && !(await payBtn.isDisabled().catch(() => false));
    const changeVisible = await changeBtn.isVisible().catch(() => false);
    const startVisible = await startBtn.isVisible().catch(() => false);
    const startReady = startVisible && !(await startBtn.isDisabled().catch(() => false));

    if (!declinedNow) declinedCleared = true;
    if (!activationBlockedNow) activationAlertCleared = true;
    if ((!payReady && payVisible) || (!startReady && startVisible)) sawBusy = true;

    if (activationBlockedNow) {
      const freshBlocked = !hadActivationAlertBefore
        ? (startReady || Date.now() - started > 1800)
        : ((activationAlertCleared || sawBusy) && startReady) || Date.now() - started > 5500;
      if (freshBlocked) return 'activation-blocked';
    }

    if (declinedNow) {
      const freshDecline = !hadDeclinedBefore
        ? true
        : ((declinedCleared || sawBusy) && (payReady || (await feeIssueModalVisible(page)))) || Date.now() - started > 6500;
      if (freshDecline) return 'fee-declined';
    } else if (!activationBlockedNow) {
      if (await isPaidPlanActiveOnHome(page, text)) return 'paid';

      if (/\/my-profile\/payment-method/i.test(page.url())) {
        /* If Pay Activation Fee disappeared after clicking, check homepage for Active plan */
        if (sawBusy && !payVisible && Date.now() - started > 3000) {
          const homeLink = page.getByTestId('navbar.a.home').first();
          if (await homeLink.isVisible().catch(() => false)) {
            await realClick(page, homeLink);
            await waitForBlockUiClear(page, 10000, shouldStop);
            await sleep(1200);
            await focusHomeAccountsSection(page);
            const homeText = await pageText(page);
            if (await isPaidPlanActiveOnHome(page, homeText)) return 'paid';
            if (ACTIVATION_CANNOT_COMPLETE_RE.test(homeText)) return 'activation-blocked';
            if (feeDeclinedText(homeText)) return 'fee-declined';
          }
        }

        /*
         * When Credit Strong declines the activation fee and lands/stays on /Consumer/my-profile/payment-method
         * WITHOUT showing a red error banner (just Change Linked Payment Method + Pay Activation Fee enabled),
         * recognize it promptly instead of waiting 45s without clicking Change Linked Payment Method!
         */
        if (payReady && changeVisible && Date.now() - started > (fromCheckout ? 2200 : 4500)) {
          if (fromCheckout || sawBusy || Date.now() - started > 7500) {
            paymentMethodIdleTicks++;
            if (paymentMethodIdleTicks >= 3) return 'fee-declined';
          }
        } else {
          paymentMethodIdleTicks = 0;
        }
      } else if (/\/Consumer\/home/i.test(page.url())) {
        if (!homeArrivedAt) {
          homeArrivedAt = Date.now();
          /* Guarantee /Consumer/home gets plenty of time after redirect for async accounts-grid XHR to render */
          deadline = Math.max(deadline, homeArrivedAt + 28000);
        }

        const timeOnHome = Date.now() - homeArrivedAt;

        /* Position gently onto the upper accounts section (<app-home-accounts-grid>, y ≈ 220) — NEVER scroll to footer */
        if (!homeAnchorCentered && ((timeOnHome >= 1200 && homePositionPasses === 0) || (timeOnHome >= 5500 && homePositionPasses === 1))) {
          homePositionPasses++;
          const pos = await focusHomeAccountsSection(page);
          if (pos.foundAnchor) homeAnchorCentered = true;
          await sleep(300);
          if (await isPaidPlanActiveOnHome(page)) return 'paid';
        }

        if (timeOnHome > 2000) {
          const retryTileVisible = await page
            .getByTestId('rloc-loan-account.button.retry-payment')
            .first()
            .isVisible()
            .catch(() => false);
          const continueAppBtn = await findContinueToApplicationButton(page);
          if (retryTileVisible || continueAppBtn) {
            return 'fee-declined';
          }
        }

        /*
         * If /Consumer/home has been open for 15+ seconds after arriving with neither an active plan
         * nor Continue to Application / Retry payment, verify definitively via /Consumer/my-profile/payment-method
         * ("Pay Activation Fee" button only exists when the activation fee is still unpaid).
         */
        if (timeOnHome > 15000 && !checkedPaymentMethodFromHome) {
          await focusHomeAccountsSection(page);
          if (await isPaidPlanActiveOnHome(page)) return 'paid';
          checkedPaymentMethodFromHome = true;

          const pmUrl = new URL('/Consumer/my-profile/payment-method', page.url()).href;
          await page.goto(pmUrl, { waitUntil: 'domcontentloaded', timeout: 22000 }).catch(() => {});
          await waitForBlockUiClear(page, 10000, shouldStop);
          await sleep(1400);

          const pmText = await pageText(page);
          const pmPayBtn = page
            .getByTestId('payment-method.button.pay-activation-fee')
            .or(page.getByRole('button', { name: /^pay activation fee$/i }))
            .first();
          if (
            feeDeclinedText(pmText) ||
            (await feeIssueModalVisible(page)) ||
            (await pmPayBtn.isVisible().catch(() => false))
          ) {
            return 'fee-declined';
          }

          /* No Pay Activation Fee button on payment-method page — return to /Consumer/home to re-verify active or disabled plan */
          const backHomeUrl = new URL('/Consumer/home', page.url()).href;
          await page.goto(backHomeUrl, { waitUntil: 'domcontentloaded', timeout: 22000 }).catch(() => {});
          await waitForBlockUiClear(page, 10000, shouldStop);
          await sleep(1400);
          await focusHomeAccountsSection(page);
          if (await isPaidPlanActiveOnHome(page)) return 'paid';
          if (await isDisabledBlankPlanOnHome(page)) return 'plan-disabled';
        }
      }
    }
    await sleep(650);
  }
  await dismissWelcome(page);
  if (/\/Consumer\/home/i.test(page.url())) {
    await focusHomeAccountsSection(page);
  }
  const text = await pageText(page);
  if (ACTIVATION_CANNOT_COMPLETE_RE.test(text) || (await activationCannotCompleteVisible(page))) {
    return 'activation-blocked';
  }
  if (await isPaidPlanActiveOnHome(page, text)) return 'paid';
  if (
    feeDeclinedText(text) ||
    /retry payment/i.test(text) ||
    (await feeIssueModalVisible(page)) ||
    Boolean(await findContinueToApplicationButton(page)) ||
    (/\/my-profile\/payment-method/i.test(page.url()) &&
      (await page.getByTestId('payment-method.button.pay-activation-fee').first().isVisible().catch(() => false)))
  ) {
    return 'fee-declined';
  }
  if (await isDisabledBlankPlanOnHome(page, text)) return 'plan-disabled';
  return 'unknown';
}

async function reopenCardForm(page, shouldStop, log = null) {
  checkStop(shouldStop);
  await confirmPaymentChangeWarningModal(page, shouldStop, log);
  const pay = await firstInFrames(page, (root) => root.getByRole('button', { name: /retry payment|pay activation fee/i }).first());
  if (pay) {
    await realClick(page, pay);
    await sleep(rand(800, 1600));
  }
  if (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.input.cardholder-name').first())) return;
  const change = await firstInFrames(page, (root) => root.getByRole('button', { name: /change debit card/i }).first());
  if (change) await realClick(page, change);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    checkStop(shouldStop);
    await confirmPaymentChangeWarningModal(page, shouldStop, log);
    if (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.input.cardholder-name').first())) return;
    await sleep(400);
  }
  throw new Error('The debit card form did not open after Pay Activation Fee.');
}

function extractFicoFromJsonPayload(payload, urlHint = '') {
  const urlHasScore = /fico|credit[-_]?score|experian|score[-_]?history/i.test(urlHint || '');
  const exactScoreKeyRe =
    /^(fico_?score|credit_?score|experian_?score|current_?score|latest_?score|vantage_?score|score_?value|fico)$/i;
  const ignoreKeyRe = /(min|max|target|goal|delta|change|diff|increase|limit|start|end|from|to|axis|range)/i;
  const seen = new Set();

  const visit = (node, depth, parentContextHasScore) => {
    if (!node || typeof node !== 'object' || depth > 5 || seen.has(node)) return '';
    seen.add(node);

    if (Array.isArray(node)) {
      /* Walk newest/first entries for score history arrays */
      for (let i = node.length - 1; i >= 0 && i >= node.length - 12; i--) {
        const hit = visit(node[i], depth + 1, parentContextHasScore);
        if (hit) return hit;
      }
      return '';
    }

    const keys = Object.keys(node);
    if (keys.length > 90) return '';
    const objHasScoreContext =
      parentContextHasScore ||
      urlHasScore ||
      keys.some((k) => /fico|credit_?score|experian|score_?date|score_?model|score_?factors/i.test(k));

    for (const k of keys) {
      if (ignoreKeyRe.test(k)) continue;
      const val = node[k];
      if (exactScoreKeyRe.test(k) || (objHasScoreContext && /^score$/i.test(k))) {
        if (typeof val === 'number' && Number.isInteger(val) && val >= 300 && val <= 850) {
          return String(val);
        }
        if (typeof val === 'string' && /^\s*\d{3}\s*$/.test(val)) {
          const n = Number(val.trim());
          if (n >= 300 && n <= 850) return String(n);
        }
      }
    }

    for (const k of keys) {
      if (ignoreKeyRe.test(k)) continue;
      const val = node[k];
      if (val && typeof val === 'object') {
        const childContext = objHasScoreContext || /fico|score|credit|experian/i.test(k);
        const hit = visit(val, depth + 1, childContext);
        if (hit) return hit;
      }
    }
    return '';
  };

  return visit(payload, 0, false);
}

function attachFicoNetworkWatcher(page) {
  let latestScore = '';
  const onResponse = async (res) => {
    try {
      const url = res.url() || '';
      if (!/creditstrong\.com/i.test(url)) return;
      if (res.status() < 200 || res.status() >= 300) return;
      const ct = (res.headers()['content-type'] || '').toLowerCase();
      if (!ct.includes('json')) return;
      const json = await res.json().catch(() => null);
      if (!json) return;
      const found = extractFicoFromJsonPayload(json, url);
      if (found) latestScore = found;
    } catch {
      /* ignore transient response read errors */
    }
  };
  page.on('response', onResponse);
  return {
    getScore: () => latestScore,
    dispose: () => {
      try {
        page.off('response', onResponse);
      } catch {
        /* ignore */
      }
    },
  };
}

async function installCanvasFicoSpy(page) {
  await page
    .evaluate(() => {
      if (window.__csFicoCanvasSpyInstalled) return;
      window.__csFicoCanvasSpyInstalled = true;
      window.__csCanvasFicoScore = window.__csCanvasFicoScore || '';
      try {
        const proto = window.CanvasRenderingContext2D?.prototype;
        if (proto && typeof proto.fillText === 'function') {
          const origFillText = proto.fillText;
          proto.fillText = function (text, ...rest) {
            try {
              const s = String(text ?? '').trim();
              if (/^\d{3}$/.test(s)) {
                const n = Number(s);
                const canvas = this?.canvas;
                const inScoreGauge =
                  !canvas ||
                  canvas.id === 'myCanvas' ||
                  Boolean(canvas.closest?.('app-credit-score, app-fico-score-history-chart, [class*="score" i]'));
                if (inScoreGauge && n >= 300 && n <= 850) {
                  window.__csCanvasFicoScore = String(n);
                }
              }
            } catch {
              /* ignore */
            }
            return origFillText.call(this, text, ...rest);
          };
        }
      } catch {
        /* ignore */
      }
    })
    .catch(() => {});
}

async function readFicoScoreOnce(page) {
  return page
    .evaluate(() => {
      const validScore = (raw) => {
        const s = String(raw ?? '').trim();
        if (!/^\d{3}$/.test(s)) return '';
        const n = Number(s);
        return n >= 300 && n <= 850 ? String(n) : '';
      };

      /* 1. Canvas fillText spy if the gauge painted onto <canvas id="myCanvas"> */
      if (window.__csCanvasFicoScore) {
        const cHit = validScore(window.__csCanvasFicoScore);
        if (cHit) return cHit;
      }

      /* 2. SVG history chart tooltip & explicit credit-score component elements */
      for (const el of document.querySelectorAll(
        '#tooltip0 text, #tooltip0 tspan, .score-history-chart__tooltip text, .score-history-chart__tooltip tspan, app-fico-score-history-chart [id^="tooltip"] text, app-fico-score-history-chart [id^="tooltip"] tspan, app-credit-score text, app-credit-score span, app-credit-score div, app-credit-score strong, [data-testid*="fico" i], [data-testid*="credit-score" i]'
      )) {
        if (el.closest('.score-history-chart__legend')) continue;
        const hit = validScore(el.textContent);
        if (hit) return hit;
      }

      /* 3. Angular Ivy __ngContext__ inspection on <app-credit-score> & <app-fico-score-history-chart> */
      const exactKeyRe = /^(ficoScore|creditScore|experianScore|currentScore|latestScore|scoreValue|fico|score)$/i;
      const badKeyRe = /(min|max|target|goal|delta|change|diff|limit|axis|range)/i;
      const seen = new Set();
      const scanNgObj = (obj, depth) => {
        if (!obj || typeof obj !== 'object' || depth > 3 || seen.has(obj)) return '';
        if (obj instanceof Node || obj instanceof Window) return '';
        seen.add(obj);
        if (Array.isArray(obj)) {
          for (let i = 0; i < Math.min(obj.length, 45); i++) {
            const h = scanNgObj(obj[i], depth + 1);
            if (h) return h;
          }
          return '';
        }
        const keys = Object.keys(obj);
        if (keys.length > 60) return '';
        for (const k of keys) {
          if (badKeyRe.test(k) || !exactKeyRe.test(k)) continue;
          const v = obj[k];
          if (typeof v === 'number' && Number.isInteger(v) && v >= 300 && v <= 850) return String(v);
          if (typeof v === 'string') {
            const h = validScore(v);
            if (h) return h;
          }
        }
        for (const k of keys) {
          if (badKeyRe.test(k)) continue;
          const v = obj[k];
          if (v && typeof v === 'object' && !(v instanceof Node)) {
            const h = scanNgObj(v, depth + 1);
            if (h) return h;
          }
        }
        return '';
      };

      for (const host of document.querySelectorAll('app-credit-score, app-fico-score-history-chart')) {
        for (const prop of Object.getOwnPropertyNames(host)) {
          if (prop.startsWith('__ngContext') || prop.startsWith('ng')) {
            const hit = scanNgObj(host[prop], 0);
            if (hit) return hit;
          }
        }
      }

      /* 4. Fallback: largest 3-digit score element outside the static y-axis chart legend (850/740/630/520/410/300) */
      let best = null;
      for (const el of document.querySelectorAll('div, span, p, strong, text, tspan')) {
        if (el.closest('.score-history-chart__legend')) continue;
        const text = el.childNodes.length === 1 ? (el.textContent || '').trim() : '';
        const hit = validScore(text);
        if (!hit) continue;
        const n = Number(hit);
        const size = parseFloat(getComputedStyle(el).fontSize) || 0;
        if (!best || size > best.size) best = { n, size };
      }
      return best ? String(best.n) : '';
    })
    .catch(() => '');
}

export async function readFicoScore(page, { waitMs = 0, shouldStop = null, getNetworkFico = null } = {}) {
  await installCanvasFicoSpy(page);
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  while (true) {
    if (shouldStop) checkStop(shouldStop);
    const domScore = await readFicoScoreOnce(page);
    if (domScore) return domScore;
    const netScore = String(getNetworkFico?.() || '').trim();
    if (/^\d{3}$/.test(netScore)) {
      const n = Number(netScore);
      if (n >= 300 && n <= 850) return String(n);
    }
    if (Date.now() >= deadline) break;
    await sleep(550);
  }
  return '';
}

async function installClipboardWriteSpy(page) {
  await page
    .evaluate(() => {
      if (window.__csReferralSpyInstalled) return;
      window.__csReferralSpyInstalled = true;
      window.__csCopiedReferralUrl = '';
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          const origWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
          navigator.clipboard.writeText = async (text) => {
            if (typeof text === 'string' && /referralrock\.com/i.test(text)) {
              window.__csCopiedReferralUrl = text.trim();
            }
            return origWrite(text).catch(() => {});
          };
        }
      } catch {
        /* clipboard writeText may be non-writable in some contexts */
      }
      document.addEventListener(
        'copy',
        () => {
          try {
            const sel = String(window.getSelection?.() || '').trim();
            if (/referralrock\.com/i.test(sel)) window.__csCopiedReferralUrl = sel;
          } catch {
            /* ignore */
          }
        },
        true
      );
    })
    .catch(() => {});
}

async function extractReferralFromCurrentDom(page) {
  const rawCandidates = await page
    .evaluate(() => {
      const found = [];
      if (window.__csCopiedReferralUrl) found.push(String(window.__csCopiedReferralUrl));

      for (const el of document.querySelectorAll(
        '.raf-link, [class*="raf-link"], app-raf-share-tile, .home-raf-container, [data-testid*="raf" i]'
      )) {
        const txt = (el.textContent || '').trim();
        if (/referralrock\.com/i.test(txt)) found.push(txt);
      }

      for (const inp of document.querySelectorAll('input, textarea')) {
        const val = String(inp.value || inp.getAttribute('value') || '').trim();
        if (/referralrock\.com/i.test(val)) found.push(val);
      }

      for (const a of document.querySelectorAll('a[href*="referralrock.com" i]')) {
        if (a.href) found.push(a.href);
      }

      const html = document.documentElement?.innerHTML || '';
      const matches = html.match(
        /https?:\/\/creditstrong\.referralrock\.com\/(?:l\/[A-Za-z0-9_-]{3,}|(?!l(?:\/|$|\s|["'<>?#]))[A-Za-z0-9_-]{4,})\/?/gi
      );
      if (matches) found.push(...matches);
      return found;
    })
    .catch(() => []);

  for (const item of rawCandidates) {
    const url = extractReferralUrl(item);
    if (url) return url;
  }
  return '';
}

/**
 * Reliably captures a PAID account's own ReferralRock referral link from /Consumer/home (.raf-link / Copy)
 * with fallback to the top navbar "Refer a Friend" (/Consumer/referred-friends) page.
 * Multi-worker safe: reads directly from the account's DOM and in-window writeText hook rather than relying on shared OS clipboard.
 */
export async function readReferralLink(page, { shouldStop = null, log = null, referredBy = '' } = {}) {
  const referredByKey = normalizeReferralKey(referredBy);
  const knownPaidKeys = listKnownPaidReferralKeys();

  const acceptDomUrl = (candidateUrl) => {
    const clean = extractReferralUrl(candidateUrl);
    if (!clean) return '';
    const key = normalizeReferralKey(clean);
    if (referredByKey && key === referredByKey) return '';
    return clean;
  };

  const acceptOsClipboardUrl = (candidateUrl) => {
    const clean = acceptDomUrl(candidateUrl);
    if (!clean) return '';
    const key = normalizeReferralKey(clean);
    /* Reject stale OS clipboard entries that belong to a previously saved account */
    if (knownPaidKeys.has(key)) return '';
    return clean;
  };

  const tryExtractOnCurrentView = async (waitMs = 7000) => {
    await installClipboardWriteSpy(page);
    const deadline = Date.now() + waitMs;
    let clickedCopy = false;

    while (Date.now() < deadline) {
      if (shouldStop) checkStop(shouldStop);
      await waitForBlockUiClear(page, 6000, shouldStop);
      await dismissWelcome(page);

      const direct = acceptDomUrl(await extractReferralFromCurrentDom(page));
      if (direct) return direct;

      if (!clickedCopy) {
        const copyBtn = await findClickableControl(page, {
          testIds: ['raf-credit-score-increase.button.copy'],
          textRe: /^copy(\s+link)?$/i,
          scopeSelector: 'app-raf-share-tile, app-referred-friends, main, .router-outlet-consumer',
        });
        if (copyBtn) {
          clickedCopy = true;
          await page.context().grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
          await installClipboardWriteSpy(page);
          await clickActionControl(page, copyBtn, { shouldStop, alsoDomClick: true });

          const afterClickDom = acceptDomUrl(await extractReferralFromCurrentDom(page));
          if (afterClickDom) return afterClickDom;

          const osClip = await page
            .evaluate(() => navigator.clipboard.readText().catch(() => ''))
            .catch(() => '');
          const validClip = acceptOsClipboardUrl(osClip);
          if (validClip) return validClip;
        }
      }

      await sleep(450);
    }
    return '';
  };

  const fromHome = await tryExtractOnCurrentView(7500);
  if (fromHome) return fromHome;

  /* Fallback: open Credit Strong's "Refer a Friend" page (/Consumer/referred-friends) to extract the paid referral link */
  const priorUrl = page.url();
  try {
    log?.('Referral link not ready on homepage tile yet. Checking Refer a Friend page…');
    const rafNav = page.getByTestId('navbar.a.refer-a-friend').or(page.locator('a#btnRefAFriend')).first();
    if (await rafNav.isVisible().catch(() => false)) {
      await clickActionControl(page, rafNav, { shouldStop });
    } else if (/apply\.creditstrong\.com/i.test(priorUrl)) {
      const rafUrl = new URL('/Consumer/referred-friends', priorUrl).href;
      await page.goto(rafUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
    }
    await waitForBlockUiClear(page, 10000, shouldStop);
    const fromRafPage = await tryExtractOnCurrentView(8500);

    if (!/\/Consumer\/home/i.test(page.url())) {
      const homeNav = page.getByTestId('navbar.a.home').first();
      if (await homeNav.isVisible().catch(() => false)) {
        await clickActionControl(page, homeNav, { shouldStop });
      } else if (/apply\.creditstrong\.com/i.test(page.url())) {
        await page.goto(new URL('/Consumer/home', page.url()).href, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
      }
      await waitForBlockUiClear(page, 8000, shouldStop);
    }

    if (fromRafPage) return fromRafPage;
  } catch (err) {
    if (err?.code === 'STOPPED') throw err;
  }

  return '';
}

async function isSavingsAlreadyActiveOnHomepage(page) {
  if (!/\/Consumer\/home/i.test(page.url())) return false;
  const fullText = await pageText(page);
  if (savingsUnlockedText(fullText)) return true;
  const setupBtn = page.getByTestId('rloc-loan-account.button.setup-savings-plan').first();
  if (await setupBtn.isVisible().catch(() => false)) return false;
  const tileText = await page
    .locator('app-rloc-loan-account, app-home-accounts-grid')
    .first()
    .innerText({ timeout: 1500 })
    .catch(() => '');
  return /savings\s+transfer|\$\s*\d+(?:\.\d{2})?\s*\/\s*month/i.test(tileText) || savingsUnlockedText(tileText);
}

async function clickGoToDashboardIfVisible(page, shouldStop = null, log = null) {
  let goBtn = await findClickableControl(page, {
    testIds: [
      'step-3.button.go-to-dashboard',
      'step-4.button.go-to-dashboard',
      'add-monthly-savings-plan.button.go-to-dashboard',
      'all-set-modal.button.go-to-dashboard',
    ],
    textRe: /^(go\s+to\s+dashboard|back\s+to\s+dashboard|return\s+to\s+dashboard|view\s+dashboard|go\s+to\s+home|back\s+to\s+home|return\s+to\s+home|done|finish)$/i,
    excludeTextRe: /^(cancel|back)$/i,
    scopeSelector: '',
    preferModal: true,
  });

  if (!goBtn) {
    const allSetVisible = await page
      .getByText(/you[’'`]?re\s+all\s+set/i)
      .first()
      .isVisible()
      .catch(() => false);
    if (allSetVisible) {
      goBtn = await findClickableControl(page, {
        textRe: /dashboard|go\s+to\s+home|return\s+to\s+home|done|finish|continue/i,
        excludeTextRe: /^(cancel|back|refer\s+a\s+friend|my\s+profile|accounts|help|log\s*out|make\s+a\s+payment)$/i,
        scopeSelector: '[role="dialog"], [aria-modal="true"], .p-dialog, .p-dialog-mask, .modal, app-add-monthly-savings-plan',
        preferModal: true,
      });
    }
  }

  if (!goBtn) return false;

  await clickActionControl(page, goBtn, { shouldStop, alsoDomClick: true });
  log?.('Clicked Go to Dashboard.');

  const waitHome = Date.now() + 12000;
  let retriedDom = false;
  while (Date.now() < waitHome) {
    if (shouldStop) checkStop(shouldStop);
    await waitForBlockUiClear(page, 8000, shouldStop);
    if (/\/Consumer\/home/i.test(page.url())) {
      await waitForBlockUiClear(page, 10000, shouldStop);
      await sleep(900);
      return true;
    }
    if (!retriedDom && Date.now() + 9200 < waitHome) {
      /* give first click ~2.8s to transition */
    } else if (!retriedDom) {
      retriedDom = true;
      await safeDomClick(goBtn);
    }
    await sleep(350);
  }
  return /\/Consumer\/home/i.test(page.url());
}

/**
 * Completes the post-payment Monthly Savings Plan setup (/Consumer/home "Set up" -> /Consumer/accounts/savings
 * wizard steps & "0.00" amount input -> "Confirm Savings" -> modal "Set Monthly Payment Anyway" ->
 * "You're All Set!" -> "Go to Dashboard" -> /Consumer/home).
 */
export async function setupMonthlySavingsPlan(page, shouldStop, log) {
  checkStop(shouldStop);
  await waitForBlockUiClear(page, 12000, shouldStop);
  await dismissWelcome(page);

  if (await isSavingsAlreadyActiveOnHomepage(page)) {
    log('Monthly savings plan is already active on homepage.');
    return true;
  }

  /* Step 1: Open /Consumer/accounts/savings from /Consumer/home */
  if (!/accounts\/savings/i.test(page.url())) {
    let openedSavings = false;
    for (let attempt = 1; attempt <= 3 && !openedSavings; attempt++) {
      checkStop(shouldStop);
      await waitForBlockUiClear(page, 10000, shouldStop);
      await dismissWelcome(page);

      if (/\/Consumer\/home/i.test(page.url())) {
        await focusHomeAccountsSection(page);
      }

      if (await isSavingsAlreadyActiveOnHomepage(page)) {
        log('Monthly savings plan is already active on homepage.');
        return true;
      }

      let setupBtn = await findClickableControl(page, {
        testIds: ['rloc-loan-account.button.setup-savings-plan'],
        textRe: /^set\s*up$/i,
        scopeSelector: 'app-rloc-loan-account, app-home-accounts-grid',
      });
      if (!setupBtn) {
        await focusHomeAccountsSection(page, { targetScrollY: 260 });
        await sleep(450);
        setupBtn = await findClickableControl(page, {
          testIds: ['rloc-loan-account.button.setup-savings-plan'],
          textRe: /^set\s*up$/i,
          scopeSelector: 'app-rloc-loan-account, app-home-accounts-grid',
        });
      }
      if (!setupBtn) {
        if (attempt < 3) {
          await sleep(1000);
          continue;
        }
        throw new Error('Set up button was not found on the homepage.');
      }

      await clickActionControl(page, setupBtn, { shouldStop, alsoDomClick: attempt > 1 });
      log(attempt === 1 ? 'Clicked Set up on active Revolv plan.' : `Clicked Set up again (attempt ${attempt}/3).`);

      const waitOpen = Date.now() + 8500;
      while (Date.now() < waitOpen) {
        checkStop(shouldStop);
        await waitForBlockUiClear(page, 8000, shouldStop);
        if (
          /accounts\/savings/i.test(page.url()) ||
          (await page.locator('app-add-monthly-savings-plan').first().isVisible().catch(() => false))
        ) {
          openedSavings = true;
          break;
        }
        await sleep(350);
      }
    }

    if (!openedSavings && !/accounts\/savings/i.test(page.url())) {
      throw new Error('The monthly savings plan screen did not open after clicking Set up.');
    }
  }

  /* Step 2: Drive all wizard steps + amount input + Confirm Savings + "Set Monthly Payment Anyway" + "Go to Dashboard" */
  const amount = 100 + Math.floor(Math.random() * 71);
  let filledAmount = false;
  let clickedConfirmSavings = false;
  let clickedAnywayModal = false;
  let clickedGoToDashboard = false;
  let step1Clicks = 0;
  let step2Clicks = 0;
  let confirmClicks = 0;

  const wizardDeadline = Date.now() + 45000;
  while (Date.now() < wizardDeadline) {
    checkStop(shouldStop);
    await waitForBlockUiClear(page, 10000, shouldStop);

    /* Completed and arrived on /Consumer/home */
    if ((clickedConfirmSavings || clickedAnywayModal || clickedGoToDashboard) && /\/Consumer\/home/i.test(page.url())) {
      await waitForBlockUiClear(page, 10000, shouldStop);
      log('Monthly savings plan confirmed and returned to dashboard.');
      return true;
    }

    /* 2-TOP. "You're All Set!" -> "Go to Dashboard" modal check */
    if (
      clickedConfirmSavings ||
      clickedAnywayModal ||
      (await page.getByText(/you[’'`]?re\s+all\s+set/i).first().isVisible().catch(() => false))
    ) {
      if (await clickGoToDashboardIfVisible(page, shouldStop, log)) {
        clickedGoToDashboard = true;
        if (/\/Consumer\/home/i.test(page.url())) {
          log('Monthly savings plan confirmed and returned to dashboard.');
          return true;
        }
        continue;
      }
    }

    /* 2A. Modal confirmation ("Your monthly payment is not ideal" -> "Set Monthly Payment Anyway") */
    const anywayBtn = await findClickableControl(page, {
      testIds: [
        'step-3.button.set-monthly-payment-anyway',
        'add-monthly-savings-plan.button.set-monthly-payment-anyway',
        'not-ideal-payment-modal.button.confirm',
      ],
      textRe: /^(set\s+monthly\s+(?:payment|savings)\s+anyway|set\s+payment\s+anyway|confirm\s+anyway|continue\s+anyway)$/i,
      preferModal: true,
    });
    if (anywayBtn) {
      await clickActionControl(page, anywayBtn, { shouldStop, alsoDomClick: true });
      clickedAnywayModal = true;
      log('Clicked Set Monthly Payment Anyway on confirmation modal.');
      const waitFinish = Date.now() + 12000;
      while (Date.now() < waitFinish) {
        checkStop(shouldStop);
        await waitForBlockUiClear(page, 8000, shouldStop);
        if (/\/Consumer\/home/i.test(page.url())) {
          log('Monthly savings plan confirmed and returned to dashboard.');
          return true;
        }
        if (await clickGoToDashboardIfVisible(page, shouldStop, log)) {
          clickedGoToDashboard = true;
          if (/\/Consumer\/home/i.test(page.url())) {
            log('Monthly savings plan confirmed and returned to dashboard.');
            return true;
          }
          break;
        }
        const stillModal = await findClickableControl(page, {
          textRe: /^(set\s+monthly\s+(?:payment|savings)\s+anyway|set\s+payment\s+anyway)$/i,
          preferModal: true,
        });
        if (!stillModal && !/accounts\/savings/i.test(page.url())) break;
        if (stillModal && Date.now() + 8500 < waitFinish) {
          /* give first click 2s before re-clicking */
        } else if (stillModal) {
          await safeDomClick(stillModal);
          await sleep(800);
        }
        await sleep(350);
      }
      continue;
    }

    /* Fallback if modal uses slightly different text inside "monthly payment is not ideal" dialog */
    const idealModalVisible = await page
      .getByText(/monthly payment is not ideal/i)
      .first()
      .isVisible()
      .catch(() => false);
    if (idealModalVisible) {
      const genericModalConfirm = await findClickableControl(page, {
        textRe: /anyway|confirm|set\s+monthly/i,
        excludeTextRe: /^cancel$/i,
        preferModal: true,
      });
      if (genericModalConfirm) {
        await clickActionControl(page, genericModalConfirm, { shouldStop, alsoDomClick: true });
        clickedAnywayModal = true;
        log('Confirmed monthly payment modal.');
        await sleep(900);
        continue;
      }
    }

    /* 2B. Step 3: Monthly savings amount input + "Confirm Savings" */
    const amountField =
      (await firstInFrames(page, (root) => root.getByTestId('step-3.input.monthly-savings-amount').first())) ||
      (await firstInFrames(page, (root) =>
        root.locator('app-add-monthly-savings-plan input[placeholder="0.00"], add-monthly-savings-plan-step-3 input').first()
      ));

    if (amountField && !clickedAnywayModal && !clickedGoToDashboard) {
      const curRaw = await amountField.inputValue().catch(() => '');
      const curNum = parseFloat(String(curRaw).replace(/[^0-9.]/g, ''));
      if (!filledAmount || !Number.isFinite(curNum) || Math.round(curNum) !== amount) {
        log(`Setting the monthly savings amount to ${amount}.`);
        await ensureVisibleInCenter(page, amountField);
        await amountField.click({ timeout: 5000 }).catch(() => {});
        await clearFieldCompletely(amountField);
        await sleep(120);
        await amountField.pressSequentially(String(amount), { delay: rand(40, 75) }).catch(async () => {
          await amountField.fill(String(amount));
        });
        const afterType = await amountField.inputValue().catch(() => '');
        const afterNum = parseFloat(String(afterType).replace(/[^0-9.]/g, ''));
        if (!Number.isFinite(afterNum) || Math.round(afterNum) !== amount) {
          await amountField
            .evaluate((el, val) => {
              const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
              if (setter) setter.call(el, val);
              else el.value = val;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }, String(amount))
            .catch(() => {});
        }
        /* Blur input so Angular formats "120.00" and marks form control valid */
        await amountField
          .evaluate((el) => {
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.blur?.();
          })
          .catch(() => {});
        filledAmount = true;
        await sleep(400);
      }

      if (confirmClicks < 4) {
        let confirmBtn = await findClickableControl(page, {
          testIds: ['step-3.button.confirm-savings', 'step-3.div.confirm-savings', 'add-monthly-savings-plan.button.confirm-savings'],
          textRe: /^confirm\s+savings$/i,
          scopeSelector: 'app-add-monthly-savings-plan, main, body',
        });
        if (!confirmBtn) {
          await scrollPageContainers(page, 240);
          await sleep(300);
          confirmBtn = await findClickableControl(page, {
            testIds: ['step-3.button.confirm-savings', 'step-3.div.confirm-savings'],
            textRe: /^confirm\s+savings$/i,
            scopeSelector: 'app-add-monthly-savings-plan, main, body',
          });
        }
        if (confirmBtn) {
          confirmClicks++;
          await clickActionControl(page, confirmBtn, { shouldStop, alsoDomClick: confirmClicks > 1 });
          clickedConfirmSavings = true;
          log('Clicked Confirm Savings.');

          /* Wait briefly for "not ideal" modal, "You're All Set!" -> "Go to Dashboard" modal, or redirect to /Consumer/home */
          const waitModal = Date.now() + 3600;
          let transitioned = false;
          while (Date.now() < waitModal) {
            checkStop(shouldStop);
            if (await isBlockUiActive(page)) {
              transitioned = true;
              break;
            }
            if (/\/Consumer\/home/i.test(page.url())) {
              transitioned = true;
              break;
            }
            if (
              (await page.getByText(/monthly payment is not ideal|you[’'`]?re\s+all\s+set/i).first().isVisible().catch(() => false))
            ) {
              transitioned = true;
              break;
            }
            const modalBtn = await findClickableControl(page, {
              textRe: /set\s+monthly\s+(?:payment|savings)\s+anyway|go\s+to\s+dashboard/i,
              preferModal: true,
            });
            if (modalBtn) {
              transitioned = true;
              break;
            }
            await sleep(300);
          }
          if (!transitioned) {
            await safeDomClick(confirmBtn);
            await sleep(600);
          }
          continue;
        }
      }
    }

    /* 2C. Optional Wizard Step 2 ("Start") */
    if (!filledAmount && step2Clicks < 3) {
      const startBtn = await findClickableControl(page, {
        testIds: ['step-2.button.start', 'add-monthly-savings-plan.button.start'],
        textRe: /^start$/i,
        scopeSelector: 'app-add-monthly-savings-plan, main',
      });
      if (startBtn) {
        step2Clicks++;
        await clickActionControl(page, startBtn, { shouldStop, alsoDomClick: step2Clicks > 1 });
        log('Clicked Start on savings plan screen.');
        await sleep(700);
        continue;
      }
    }

    /* 2D. Optional Wizard Step 1 ("Add Savings Plan") */
    if (!filledAmount && step1Clicks < 3) {
      const addPlanBtn = await findClickableControl(page, {
        testIds: ['step-1.button.add-savings-plan', 'add-monthly-savings-plan.button.add-savings-plan'],
        textRe: /^(add\s+savings\s+plan|set\s*up\s+savings\s+plan)$/i,
        scopeSelector: 'app-add-monthly-savings-plan, main',
      });
      if (addPlanBtn) {
        step1Clicks++;
        await clickActionControl(page, addPlanBtn, { shouldStop, alsoDomClick: step1Clicks > 1 });
        log('Clicked Add Savings Plan.');
        await sleep(700);
        continue;
      }
    }

    await sleep(450);
  }

  if (clickedConfirmSavings || clickedAnywayModal || clickedGoToDashboard) {
    await clickGoToDashboardIfVisible(page, shouldStop, log).catch(() => false);
    return true;
  }
  throw new Error(
    filledAmount
      ? 'Confirm Savings did not complete on the monthly savings screen.'
      : 'The monthly savings amount field did not open.'
  );
}

async function ensureOnConsumerHome(page, shouldStop) {
  const homeDeadline = Date.now() + 25000;
  while (Date.now() < homeDeadline && !/\/Consumer\/home|accounts\/savings/i.test(page.url())) {
    checkStop(shouldStop);
    await sleep(450);
  }
  if (!/\/Consumer\/home/i.test(page.url())) {
    const home = page.getByTestId('navbar.a.home').first();
    if (await home.isVisible().catch(() => false)) {
      await clickActionControl(page, home, { shouldStop });
    } else if (/apply\.creditstrong\.com/i.test(page.url())) {
      await page.goto(new URL('/Consumer/home', page.url()).href, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
    }
    const back = Date.now() + 15000;
    while (Date.now() < back && !/\/Consumer\/home/i.test(page.url())) {
      checkStop(shouldStop);
      await sleep(400);
    }
  }
  await waitForBlockUiClear(page, 12000, shouldStop);
  await dismissWelcome(page);
}

async function scrollToPageTop(page) {
  await page
    .evaluate(() => {
      window.scrollTo(0, 0);
      if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
      for (const el of document.querySelectorAll(
        'main, section, .main-content, app-dashboard-section, [class*="scroll"], [class*="content"]'
      )) {
        if (el.scrollTop > 0) el.scrollTop = 0;
      }
    })
    .catch(() => {});
}

/**
 * Runs strictly on PAID accounts:
 * 1. Captures FICO score & the paid account's ReferralRock referral link independently of savings setup so it is NEVER lost.
 * 2. Completes the Monthly Savings Plan setup ("Set up" -> amount -> "Confirm Savings" -> "Set Monthly Payment Anyway" -> "Go to Dashboard").
 * 3. Re-verifies referral link & FICO score on /Consumer/home (polling for async score chart/API load) before returning.
 */
async function completePaidAccount(
  page,
  shouldStop,
  log,
  { referredBy = '', usedCardNumber = '', email = '', name = '', getNetworkFico = null } = {}
) {
  let ficoScore = String(getNetworkFico?.() || '').trim();
  let referralLink = '';
  let savingsDone = false;
  let resolvedCardNumber =
    String(usedCardNumber || '').replace(/\s+/g, '').trim() || findCardNumberForAccount({ email, name });

  try {
    checkStop(shouldStop);
    await waitForBlockUiClear(page, 12000, shouldStop);
    await dismissWelcome(page);

    /* Wait briefly for post-payment redirect onto /Consumer/home (or /Consumer/accounts/savings) */
    const arriveDeadline = Date.now() + 25000;
    while (Date.now() < arriveDeadline && !/\/Consumer\/home|accounts\/savings/i.test(page.url())) {
      checkStop(shouldStop);
      await sleep(450);
    }
    if (!/\/Consumer\/home|accounts\/savings/i.test(page.url()) && /apply\.creditstrong\.com/i.test(page.url())) {
      await ensureOnConsumerHome(page, shouldStop);
    }

    /* Capture referral link & FICO score immediately if already on /Consumer/home so savings issues can never drop them */
    if (/\/Consumer\/home/i.test(page.url())) {
      await waitForBlockUiClear(page, 12000, shouldStop);
      await dismissWelcome(page);
      await scrollToPageTop(page);
      ficoScore = ficoScore || (await readFicoScore(page, { waitMs: 5500, shouldStop, getNetworkFico }));
      if (ficoScore) log(`FICO score on homepage: ${ficoScore}.`);
      referralLink = await readReferralLink(page, { shouldStop, log, referredBy });
      if (referralLink) log(`Captured paid account referral link: ${referralLink}`);
      if (!ficoScore) {
        ficoScore = await readFicoScore(page, { waitMs: 1500, shouldStop, getNetworkFico });
        if (ficoScore) log(`FICO score on homepage: ${ficoScore}.`);
      }
    }

    /* Run Monthly Savings Plan setup in its own try/catch */
    try {
      savingsDone = await setupMonthlySavingsPlan(page, shouldStop, log);
    } catch (savingsErr) {
      if (savingsErr?.code === 'STOPPED' || shouldStop?.()) throw savingsErr;
      log(savingsErr.message || 'Monthly savings setup did not complete.');
    }

    /* Ensure we are on /Consumer/home dashboard after clicking Go to Dashboard, then capture FICO / referralLink */
    await ensureOnConsumerHome(page, shouldStop);
    await scrollToPageTop(page);
    if (!ficoScore) {
      ficoScore = await readFicoScore(page, { waitMs: 9000, shouldStop, getNetworkFico });
      if (ficoScore) log(`FICO score on homepage: ${ficoScore}.`);
    }
    if (!referralLink) {
      referralLink = await readReferralLink(page, { shouldStop, log, referredBy });
      if (referralLink) log(`Captured paid account referral link: ${referralLink}`);
    }
    if (!ficoScore) {
      /* Final check after Refer-a-Friend navigation returns to /Consumer/home */
      await scrollToPageTop(page);
      ficoScore = await readFicoScore(page, { waitMs: 3000, shouldStop, getNetworkFico });
      if (ficoScore) log(`FICO score on homepage: ${ficoScore}.`);
    }
    if (!savingsDone && (await isSavingsAlreadyActiveOnHomepage(page))) {
      savingsDone = true;
    }
    if (!resolvedCardNumber) {
      resolvedCardNumber = findCardNumberForAccount({ email, name });
    }

    return {
      result: 'paid',
      leaveOpen: false,
      ficoScore: ficoScore || '',
      cardNumber: resolvedCardNumber || '',
      referralLink: referralLink || '',
      note: savingsDone ? 'Paid. Revolv plan active and monthly savings set.' : 'Paid. Revolv plan active.',
    };
  } catch (err) {
    if (err?.code === 'STOPPED' || shouldStop?.()) throw err?.code === 'STOPPED' ? err : stoppedError();
    log(err.message || 'Post-payment steps encountered an issue.');
    if (!referralLink) {
      referralLink = await readReferralLink(page, { shouldStop, log, referredBy }).catch(() => '');
    }
    if (!ficoScore) {
      ficoScore = await readFicoScore(page, { waitMs: 3000, shouldStop, getNetworkFico }).catch(() => '');
    }
    if (!resolvedCardNumber) {
      resolvedCardNumber = findCardNumberForAccount({ email, name });
    }
    return {
      result: 'paid',
      leaveOpen: false,
      ficoScore: ficoScore || '',
      cardNumber: resolvedCardNumber || '',
      referralLink: referralLink || '',
      note: 'Paid. Revolv plan active.',
    };
  }
}

const STATE_NAMES = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
  DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
  IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts',
  MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada',
  NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota',
  OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota',
  TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia',
  WI: 'Wisconsin', WY: 'Wyoming',
};

async function clickTestId(page, id) {
  const loc = page.getByTestId(id).first();
  if (!(await loc.isVisible().catch(() => false))) return false;
  await realClick(page, loc).catch((err) => {
    if (!/timeout|detached|not attached|navigation|intercepts pointer|target closed/i.test(err?.message || '')) throw err;
  });
  await sleep(rand(600, 1300));
  return true;
}

async function feeChangeNeeded(page, shouldStop) {
  if (/\/my-profile\/payment-method/i.test(page.url())) return true;
  const checkOnce = async () => {
    const text = await pageText(page);
    if (feeDeclinedText(text)) return true;
    if (await feeIssueModalVisible(page)) return true;
    const ids = [
      'payment-method-edit-debit-card.input.card-name',
      'payment-method.button.change-linked-payment-method',
      'payment-method-modal.button.review-payment-information',
      'payment-method-modal.button.pay-activation-fee',
      'rloc-loan-account.button.retry-payment',
      'change-payment-method-warning.button.on-confirm-click',
    ];
    for (const id of ids) {
      if (await page.getByTestId(id).first().isVisible().catch(() => false)) return true;
    }
    return false;
  };
  if (await checkOnce()) return true;
  if (/\/Consumer\/home/i.test(page.url())) {
    const waitUntil = Date.now() + 7000;
    let centeredOnce = false;
    while (Date.now() < waitUntil) {
      checkStop?.(shouldStop);
      if (await checkOnce()) return true;
      if (!centeredOnce) {
        centeredOnce = true;
        await focusHomeAccountsSection(page);
      }
      if (await isPaidPlanActiveOnHome(page)) return false;
      await sleep(500);
    }
  }
  return false;
}

async function clickVisible(page, loc) {
  if (!loc || !(await loc.isVisible().catch(() => false))) return false;
  await loc.scrollIntoViewIfNeeded().catch(() => {});
  await realClick(page, loc).catch((err) => {
    if (!/timeout|detached|not attached|navigation|intercepts pointer|target closed/i.test(err?.message || '')) throw err;
  });
  await sleep(rand(650, 1300));
  return true;
}

async function domOrRealClick(page, loc) {
  if (!loc || !(await loc.isVisible().catch(() => false))) return false;
  await loc.evaluate((el) => el.scrollIntoView({ block: 'nearest', inline: 'nearest' })).catch(() => {});
  let clicked = await loc.click({ timeout: 4500 }).then(() => true).catch(() => false);
  if (!clicked) {
    clicked = await loc.click({ force: true, timeout: 3500 }).then(() => true).catch(() => false);
  }
  if (!clicked) {
    clicked = await loc
      .evaluate((el) => {
        el.click();
        return true;
      })
      .catch(() => false);
  }
  await sleep(rand(500, 950));
  return clicked;
}

const CONTINUE_APPLICATION_RE =
  /^\s*(continue\s*(to\s*)?(my\s+|your\s+|the\s+)?application|complete\s*(my\s+|your\s+|the\s+)?application|resume\s*(my\s+|your\s+|the\s+)?application|finish\s*(my\s+|your\s+|the\s+)?application)\s*$/i;

async function findContinueToApplicationButton(page) {
  const candidates = [
    page
      .locator(
        '[data-testid*="continue"][data-testid*="application" i], [data-testid*="rloc-loan-account" i] button, [data-testid*="rloc-loan-account" i] a'
      )
      .filter({ hasText: /continue\s*(to\s*)?.*application|complete.*application|resume.*application/i })
      .first(),
    page.getByRole('button', { name: CONTINUE_APPLICATION_RE }).first(),
    page.getByRole('link', { name: CONTINUE_APPLICATION_RE }).first(),
    page.locator('button, a, [role="button"], p-button').filter({ hasText: CONTINUE_APPLICATION_RE }).first(),
  ];
  for (const c of candidates) {
    if (await c.isVisible().catch(() => false)) return c;
  }
  return null;
}

export async function revealReplacementForm(page, shouldStop, log, auth = null) {
  let deadline = Date.now() + 42000;
  let modalPayClicks = 0;
  let firstHomeModalClickAt = 0;
  let changeClicks = 0;
  let extendedForPaymentPage = false;
  let loginChecks = 0;
  let paymentPageScrolls = 0;
  let homeFirstSeenAt = 0;
  let homeFocusPasses = 0;
  let jumpedToPaymentMethodFromHome = false;
  let verifiedPaymentPageNotPaid = false;

  while (Date.now() < deadline) {
    checkStop(shouldStop);
    if (auth && loginChecks < 2 && (await isCreditStrongLoginOrExpired(page))) {
      loginChecks++;
      await ensureCreditStrongSignedIn(page, { ...auth, shouldStop, log });
      deadline = Math.max(deadline, Date.now() + 24000);
    }

    if (await isBlockUiActive(page)) {
      await sleep(350);
      continue;
    }

    await dismissWelcome(page);

    /* Never scroll past an already-active paid plan on /Consumer/home — rescue immediately as 'already-paid'! */
    if (/\/Consumer\/home|\/Consumer\/accounts\/savings/i.test(page.url())) {
      if (await isPaidPlanActiveOnHome(page)) {
        return 'already-paid';
      }
    }

    const onPaymentMethodPage = /\/my-profile\/payment-method/i.test(page.url());
    if (onPaymentMethodPage && !extendedForPaymentPage) {
      extendedForPaymentPage = true;
      deadline = Math.max(deadline, Date.now() + 26000);
    }

    if (
      (await page.getByTestId('payment-method-edit-debit-card.input.card-name').first().isVisible().catch(() => false)) ||
      (await page.locator('app-payment-method-edit-debit-card input#cardName').first().isVisible().catch(() => false))
    ) {
      return 'profile-edit';
    }
    if (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.input.cardholder-name').first())) {
      return 'checkout-tile';
    }

    /* 0. Always clear Credit Strong's "Warning" -> "Confirm" payment-change modal FIRST on ANY route */
    if (await confirmPaymentChangeWarningModal(page, shouldStop, log)) {
      continue;
    }

    /* If replacement flow landed on /Rloc/SelectProduct or /Rloc/checkout, open the plan & debit card fields directly */
    if (/\/Rloc\/SelectProduct/i.test(page.url())) {
      await selectRevolvPlan(page, shouldStop, log, auth).catch(() => {});
      await selectAnnual99(page, shouldStop, log, auth).catch(() => {});
      continue;
    }
    if (/\/Rloc\/checkout/i.test(page.url())) {
      await selectAnnual99(page, shouldStop, log, auth).catch(() => {});
      if (await tryInlineCheckoutCardChange(page, shouldStop, log)) return 'checkout-tile';
      const selectTile =
        (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.button.select-tile').first())) ||
        (await firstInFrames(page, (root) => root.getByRole('button', { name: /debit card/i }).first()));
      if (selectTile) {
        await clickActionControl(page, selectTile, { shouldStop });
        await confirmPaymentChangeWarningModal(page, shouldStop, log);
        if (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.input.cardholder-name').first())) {
          return 'checkout-tile';
        }
      }
    }

    /* 1. If "Select and Link a Payment Method" is already open with "Link a Debit Card" radio collapsed, click it */
    const selectDebitRadio = page
      .getByTestId('payment-method-edit.div.select-debit-card')
      .or(page.locator('.content-edit [data-testid*="select-debit-card" i]'))
      .first();
    if (await selectDebitRadio.isVisible().catch(() => false)) {
      await clickActionControl(page, selectDebitRadio, { shouldStop, alsoDomClick: true });
      await waitForBlockUiClear(page, 6000, shouldStop);
      if (
        (await page.getByTestId('payment-method-edit-debit-card.input.card-name').first().isVisible().catch(() => false)) ||
        (await page.locator('app-payment-method-edit-debit-card input#cardName').first().isVisible().catch(() => false))
      ) {
        return 'profile-edit';
      }
      continue;
    }

    /*
     * 3. Dismiss or follow the declined activation-fee modal FIRST whenever its .p-dialog-mask is covering the screen!
     * Note: Credit Strong's "There was an issue processing your activation fee" dialog is content-only (no X close button);
     * clicking its "Pay Activation Fee" button (payment-method-modal.button.review-payment-information) is what dismisses it.
     */
    const onHome = /\/Consumer\/home/i.test(page.url());
    const modalBlocking = await feeIssueModalVisible(page);
    if (modalBlocking) {
      if (onHome && modalPayClicks >= 1 && firstHomeModalClickAt && Date.now() - firstHomeModalClickAt > 2000) {
        const targetUrl = new URL('/Consumer/my-profile/payment-method', page.url()).href;
        log?.('Opening payment method page directly to replace the declined card.');
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
        firstHomeModalClickAt = 0;
        modalPayClicks = 0;
        deadline = Math.max(deadline, Date.now() + 24000);
        await waitForBlockUiClear(page, 10000, shouldStop);
        continue;
      }

      const modalAction = await findClickableControl(page, {
        testIds: [
          'payment-method-modal.button.review-payment-information',
          'payment-method-modal.button.pay-activation-fee',
        ],
        textRe: /^(pay\s+activation\s+fee|review\s+payment(\s+information)?|retry\s+payment)$/i,
        scopeSelector: '[role="dialog"], .p-dialog, app-payment-method-modal, app-payment-activation-fee, body',
        preferModal: true,
      });
      if (modalAction) {
        modalPayClicks++;
        if (onHome && !firstHomeModalClickAt) firstHomeModalClickAt = Date.now();
        await clickActionControl(page, modalAction, { shouldStop, alsoDomClick: modalPayClicks > 1 });
        log?.('Clicked Pay Activation Fee prompt to open payment settings.');
        await waitForBlockUiClear(page, 10000, shouldStop);
        continue;
      }
    }

    /* 4. Click "Change Linked Payment Method" on /Consumer/my-profile/payment-method (or wherever visible) */
    let changeBtn = await findClickableControl(page, {
      testIds: ['payment-method.button.change-linked-payment-method'],
      textRe: /^(change\s+(?:linked\s+)?payment\s+method|change\s+debit\s+card|edit\s+payment\s+method|replace\s+card|update\s+payment\s+method)$/i,
      scopeSelector: 'app-payment-method, app-myprofile, main, body',
    });

    if (!changeBtn && onPaymentMethodPage && paymentPageScrolls < 4) {
      paymentPageScrolls++;
      await scrollPageContainers(page, 280);
      await sleep(350);
      changeBtn = await findClickableControl(page, {
        testIds: ['payment-method.button.change-linked-payment-method'],
        textRe: /^(change\s+(?:linked\s+)?payment\s+method|change\s+debit\s+card|edit\s+payment\s+method|replace\s+card)$/i,
        scopeSelector: 'app-payment-method, app-myprofile, main, body',
      });
    }

    if (changeBtn) {
      /*
       * Safety guard on /Consumer/my-profile/payment-method if we navigated here from /Consumer/home without a modal:
       * If "Pay Activation Fee" is NOT present on /my-profile/payment-method, check /Consumer/home once so we never
       * replace the card on an account whose activation payment already succeeded!
       */
      if (onPaymentMethodPage && jumpedToPaymentMethodFromHome && !verifiedPaymentPageNotPaid && changeClicks === 0) {
        verifiedPaymentPageNotPaid = true;
        const payActBtn = page
          .getByTestId('payment-method.button.pay-activation-fee')
          .or(page.getByRole('button', { name: /^pay activation fee$/i }))
          .first();
        const pmTxt = await pageText(page);
        if (
          !(await payActBtn.isVisible().catch(() => false)) &&
          !feeDeclinedText(pmTxt) &&
          !(await feeIssueModalVisible(page))
        ) {
          const checkHomeUrl = new URL('/Consumer/home', page.url()).href;
          await page.goto(checkHomeUrl, { waitUntil: 'domcontentloaded', timeout: 22000 }).catch(() => {});
          await waitForBlockUiClear(page, 10000, shouldStop);
          await sleep(1400);
          await focusHomeAccountsSection(page);
          if (await isPaidPlanActiveOnHome(page)) {
            return 'already-paid';
          }
          if (await isDisabledBlankPlanOnHome(page)) {
            return 'plan-disabled';
          }
          const selectProdUrl = new URL('/Rloc/SelectProduct', page.url()).href;
          await page.goto(selectProdUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
          deadline = Math.max(deadline, Date.now() + 26000);
          await waitForBlockUiClear(page, 10000, shouldStop);
          continue;
        }
      }

      changeClicks++;
      await clickActionControl(page, changeBtn, { shouldStop, alsoDomClick: changeClicks > 1 });
      log?.('Clicked Change Linked Payment Method.');

      /* Wait up to 2.5s for the edit card form, radio selector, or warning dialog; click Confirm immediately if Warning opens */
      const waitReaction = Date.now() + 2500;
      let reacted = false;
      while (Date.now() < waitReaction) {
        checkStop(shouldStop);
        if (await isBlockUiActive(page)) {
          reacted = true;
          break;
        }
        if (await confirmPaymentChangeWarningModal(page, shouldStop, log)) {
          reacted = true;
          break;
        }
        if (
          (await page.getByTestId('payment-method-edit-debit-card.input.card-name').first().isVisible().catch(() => false)) ||
          (await page.locator('app-payment-method-edit-debit-card input#cardName').first().isVisible().catch(() => false))
        ) {
          return 'profile-edit';
        }
        if (await page.getByTestId('payment-method-edit.div.select-debit-card').first().isVisible().catch(() => false)) {
          reacted = true;
          break;
        }
        await sleep(260);
      }
      if (!reacted) {
        await safeDomClick(changeBtn);
        await sleep(550);
      }
      continue;
    }

    /* 5. On /Consumer/home without a modal, focus the upper accounts band (never footer!), check active plan, or open /my-profile/payment-method */
    if (onHome) {
      if (!homeFirstSeenAt) homeFirstSeenAt = Date.now();
      const elapsedOnHome = Date.now() - homeFirstSeenAt;

      if (
        !jumpedToPaymentMethodFromHome &&
        ((modalPayClicks >= 1 && firstHomeModalClickAt && Date.now() - firstHomeModalClickAt > 2000) ||
          elapsedOnHome > 7500)
      ) {
        await focusHomeAccountsSection(page);
        if (await isPaidPlanActiveOnHome(page)) {
          return 'already-paid';
        }
        jumpedToPaymentMethodFromHome = true;
        const targetUrl = new URL('/Consumer/my-profile/payment-method', page.url()).href;
        log?.('Opening payment method page directly to replace the declined card.');
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
        firstHomeModalClickAt = 0;
        modalPayClicks = 0;
        deadline = Math.max(deadline, Date.now() + 24000);
        await waitForBlockUiClear(page, 10000, shouldStop);
        continue;
      }

      const retryTileBtn = page.getByTestId('rloc-loan-account.button.retry-payment').first();
      if (await retryTileBtn.isVisible().catch(() => false)) {
        modalPayClicks++;
        if (!firstHomeModalClickAt) firstHomeModalClickAt = Date.now();
        await clickActionControl(page, retryTileBtn, { shouldStop, alsoDomClick: modalPayClicks > 1 });
        log?.('Clicked Retry payment on homepage.');
        continue;
      }

      const continueAppBtn = await findContinueToApplicationButton(page);
      if (continueAppBtn) {
        await clickActionControl(page, continueAppBtn, { shouldStop });
        log?.('Clicked Continue to Application on homepage.');
        deadline = Math.max(deadline, Date.now() + 24000);
        await sleep(700);
        continue;
      }

      const homePayBtn = await findClickableControl(page, {
        textRe: /^(pay\s+activation\s+fee|review\s+payment\s+information|retry\s+payment)$/i,
        scopeSelector: 'app-home, main, body',
      });
      if (homePayBtn) {
        modalPayClicks++;
        if (!firstHomeModalClickAt) firstHomeModalClickAt = Date.now();
        await clickActionControl(page, homePayBtn, { shouldStop });
        log?.('Clicked Pay Activation Fee on homepage prompt.');
        continue;
      }

      if (homeFocusPasses < 3) {
        homeFocusPasses++;
        await focusHomeAccountsSection(page, { targetScrollY: homeFocusPasses === 2 ? 300 : 220 });
        await sleep(300);
        if (await isPaidPlanActiveOnHome(page)) {
          return 'already-paid';
        }
      }
    }

    await sleep(400);
  }

  const rescue = await tryClaudePageRescue(page, {
    goal: 'Open the Debit Card replacement form: click Pay Activation Fee, Change Linked Payment Method, Change Debit Card, Confirm on Warning popup, or Debit Card radio option',
    log,
    shouldStop,
  });
  if (rescue.pageState === 'paid' || (await isPaidPlanActiveOnHome(page))) {
    return 'already-paid';
  }
  if (rescue.executedCount > 0) {
    await waitForBlockUiClear(page, 8000, shouldStop);
    await sleep(700);
    await confirmPaymentChangeWarningModal(page, shouldStop, log);
    if (
      (await page.getByTestId('payment-method-edit-debit-card.input.card-name').first().isVisible().catch(() => false)) ||
      (await page.locator('app-payment-method-edit-debit-card input#cardName').first().isVisible().catch(() => false))
    ) {
      return 'profile-edit';
    }
    if (await page.getByTestId('payment-method-edit.div.select-debit-card').first().isVisible().catch(() => false)) {
      const radio = page.getByTestId('payment-method-edit.div.select-debit-card').first();
      await clickActionControl(page, radio, { shouldStop });
      await sleep(600);
      if (await page.getByTestId('payment-method-edit-debit-card.input.card-name').first().isVisible().catch(() => false)) {
        return 'profile-edit';
      }
    }
    if (
      (await firstInFrames(page, (root) => root.getByTestId('checkout-debit-card-tile.input.cardholder-name').first())) ||
      (await tryInlineCheckoutCardChange(page, shouldStop, log))
    ) {
      return 'checkout';
    }
  }
  return null;
}

async function chooseBillingState(page, state) {
  const code = String(state || '').trim().toUpperCase();
  const label = STATE_NAMES[code] || String(state || '').trim();
  if (!label) return;
  const combo = page.getByTestId('payment-method-edit-debit-card.p-select.state').locator('[role="combobox"]').first();
  await realClick(page, combo);
  const option = page.getByRole('option', { name: new RegExp(`^${label}$`, 'i') }).first();
  await option.waitFor({ state: 'visible', timeout: 8000 });
  await realClick(page, option);
}

async function isSameAsPhysicalAddressChecked(page) {
  const nativeCb = page
    .getByRole('checkbox', { name: /billing address same as physical address/i })
    .or(page.getByLabel(/billing address same as physical address/i))
    .first();
  if (await nativeCb.isVisible().catch(() => false)) {
    const checked = await nativeCb.isChecked().catch(() => null);
    if (checked === true) return true;
    const aria = await nativeCb.getAttribute('aria-checked').catch(() => '');
    if (aria === 'true') return true;
  }

  const box = page.getByTestId('payment-method-edit-debit-card.span.use-physical-address').first();
  if ((await box.count().catch(() => 0)) > 0) {
    const cls = (await box.getAttribute('class').catch(() => '')) || '';
    const aria = (await box.getAttribute('aria-checked').catch(() => '')) || '';
    const innerCheck = await box.locator('.fa-check, [class*="fa-check"]').count().catch(() => 0);
    /* Careful: never match "unchecked" */
    if (/(^|[\s-])(fa-check|p-highlight|p-checkbox-checked|is-checked|checked)($|[\s-])/i.test(cls) && !/unchecked/i.test(cls)) {
      return true;
    }
    if (aria === 'true' || innerCheck > 0) return true;
  }
  return false;
}

async function usePhysicalBillingAddress(page, addressFallback = {}) {
  await scrollPageContainers(page, 240);
  await sleep(180);

  if (!(await isSameAsPhysicalAddressChecked(page))) {
    const candidates = [
      page.getByTestId('payment-method-edit-debit-card.span.toggle-physical-address').first(),
      page.getByTestId('payment-method-edit-debit-card.span.use-physical-address').first(),
      page.getByRole('checkbox', { name: /billing address same as physical address/i }).first(),
      page.getByLabel(/billing address same as physical address/i).first(),
      page.locator('label, span, div').filter({ hasText: /^billing address same as physical address$/i }).first(),
    ];
    for (const target of candidates) {
      if (await target.isVisible().catch(() => false)) {
        await ensureVisibleInCenter(page, target);
        await realClick(page, target);
        await sleep(350);
        if (await isSameAsPhysicalAddressChecked(page)) break;
      }
    }
  }

  /* Fallback: if Address Line 1 (required) is still visible and empty, fill billing address fields from sheet row */
  const addr1 = page
    .getByTestId('payment-method-edit-debit-card.input.address-line-1')
    .or(page.getByLabel(/address line 1/i))
    .first();
  if ((await addr1.isVisible().catch(() => false)) && addressFallback?.addressLine1) {
    const curAddr = (await addr1.inputValue().catch(() => '')).trim();
    if (!curAddr) {
      await clearThenFill(page, addr1, addressFallback.addressLine1);
      const cityInput = page
        .getByTestId('payment-method-edit-debit-card.input.city')
        .or(page.getByLabel(/^city/i))
        .first();
      if ((await cityInput.isVisible().catch(() => false)) && addressFallback.city) {
        await clearThenFill(page, cityInput, addressFallback.city);
      }
      if (addressFallback.state) {
        await chooseBillingState(page, addressFallback.state).catch(() => {});
      }
      const zipInput = page
        .getByTestId('payment-method-edit-debit-card.input.billing-zip-code')
        .or(page.getByTestId('payment-method-edit-debit-card.input.zip'))
        .or(page.locator('input#billingZipCode'))
        .or(page.getByLabel(/zip|postal/i))
        .first();
      if ((await zipInput.isVisible().catch(() => false)) && addressFallback.zip) {
        await clearThenFill(page, zipInput, addressFallback.zip);
      }
    }
  }
}

async function clearThenFill(page, loc, value) {
  await ensureVisibleInCenter(page, loc);
  await fillField(page, loc, value, { clearFirst: true });
}

async function fillReplacementCard(page, { name, card, keepExistingName = false, addressLine1, city, state, zip }) {
  const holder = page.getByTestId('payment-method-edit-debit-card.input.card-name').first();
  await ensureVisibleInCenter(page, holder);
  const currentHolder = (await holder.inputValue().catch(() => '')).trim();
  const sameHolder = currentHolder && currentHolder.toLowerCase() === String(name || '').trim().toLowerCase();
  if (!(currentHolder && (keepExistingName || sameHolder))) {
    await clearThenFill(page, holder, name);
    const verifyHolder = (await holder.inputValue().catch(() => '')).trim();
    if (!verifyHolder) await holder.fill(String(name || '')).catch(() => {});
  }
  const number = await secureField(page, '#number, input[name="number"], input[autocomplete="cc-number"]');
  if (!number) throw new Error('The replacement card number field did not open.');
  await fillVerifiedDigitsField(page, number, card.cardNumber, { label: 'Replacement card number' });

  const cvv = await secureField(page, '#securityCode, input[name="securityCode"], input[autocomplete="cc-csc"]');
  if (!cvv) throw new Error('The replacement card CVV field did not open.');
  await fillVerifiedDigitsField(page, cvv, normalizeCardCvv(card.cvv), { label: 'Replacement CVV' });

  const expMonth = page.getByTestId('payment-method-edit-debit-card.input.expiration-month').first();
  await fillVerifiedDigitsField(page, expMonth, card.expiration.slice(0, 2), { label: 'Expiration month' });

  const expYear = page.getByTestId('payment-method-edit-debit-card.input.expiration-year').first();
  await fillVerifiedDigitsField(page, expYear, card.expiration.slice(-2), { label: 'Expiration year' });
  await expYear.evaluate((el) => el.blur?.()).catch(() => {});

  await usePhysicalBillingAddress(page, { addressLine1, city, state, zip });
}

async function replacementLinkOutcome(page, shouldStop, { hadErrorBefore = false, log = null } = {}) {
  const started = Date.now();
  let deadline = started + 75000;
  const hardMaxDeadline = started + 120000;
  let cleared = !hadErrorBefore;
  let sawBusy = false;
  let loggedSlowLink = false;
  if (hadErrorBefore) await sleep(950);
  else await sleep(450);

  while (Date.now() < deadline) {
    checkStop(shouldStop);

    if (await isCardProcessingActive(page)) {
      sawBusy = true;
      deadline = Math.min(hardMaxDeadline, Math.max(deadline, Date.now() + 20000));
      if (!loggedSlowLink && Date.now() - started > 14000) {
        loggedSlowLink = true;
        log?.('Replacement card authorization is still processing — waiting for result…');
      }
      await sleep(500);
      continue;
    }

    const denied = await authorizeErrorVisible(page);
    const linkBtn = page
      .getByTestId('payment-method-edit-debit-card.button.link-debit-card')
      .or(page.getByRole('button', { name: /link debit card|save card|update card/i }))
      .first();
    const linkVisible = await linkBtn.isVisible().catch(() => false);
    const linkDisabled = linkVisible ? await linkBtn.isDisabled().catch(() => false) : false;
    const linkReady = linkVisible && !linkDisabled;
    if (!denied) cleared = true;
    if (!linkReady) sawBusy = true;

    /* While Link Debit Card button is still mounted & disabled (submission in flight) with no decline alert, keep waiting! */
    if (linkVisible && linkDisabled && !denied) {
      deadline = Math.min(hardMaxDeadline, Math.max(deadline, Date.now() + 18000));
      if (!loggedSlowLink && Date.now() - started > 14000) {
        loggedSlowLink = true;
        log?.('Replacement card authorization is still processing — waiting for result…');
      }
      await sleep(550);
      continue;
    }

    if (denied) {
      const freshDecline = !hadErrorBefore
        ? (linkReady || Date.now() - started > 2000)
        : ((cleared || sawBusy) && linkReady) || (linkReady && Date.now() - started > 7000);
      if (freshDecline) return 'declined';
    }
    const stillEditing = await page
      .getByTestId('payment-method-edit-debit-card.input.card-name')
      .or(page.locator('app-payment-method-edit-debit-card input#cardName'))
      .first()
      .isVisible()
      .catch(() => false);
    const pay = await page
      .getByTestId('payment-method.button.pay-activation-fee')
      .or(page.getByRole('button', { name: /^pay activation fee$|^retry payment$/i }))
      .first()
      .isVisible()
      .catch(() => false);
    const changeMethodVisible = await page
      .getByTestId('payment-method.button.change-linked-payment-method')
      .or(page.getByRole('button', { name: /change (linked )?payment method/i }))
      .first()
      .isVisible()
      .catch(() => false);
    if (!denied && !stillEditing && (pay || changeMethodVisible)) {
      await waitForBlockUiClear(page, 10000, shouldStop);
      if (!(await authorizeErrorVisible(page))) return 'linked';
    }
    await sleep(600);
  }
  await waitForBlockUiClear(page, 10000, shouldStop);
  if (await authorizeErrorVisible(page)) return 'declined';
  const finalEditing = await page
    .getByTestId('payment-method-edit-debit-card.input.card-name')
    .first()
    .isVisible()
    .catch(() => false);
  const finalPay = await page
    .getByTestId('payment-method.button.pay-activation-fee')
    .or(page.getByRole('button', { name: /^pay activation fee$|^retry payment$/i }))
    .first()
    .isVisible()
    .catch(() => false);
  if (!finalEditing && finalPay) return 'linked';
  return 'unknown';
}

const MAX_IN_BROWSER_CARD_COOLDOWN_WAIT_MS = 6 * 60 * 1000;

function formatCooldownDuration(ms) {
  const totalSec = Math.max(1, Math.ceil(Number(ms || 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

async function sleepWithStop(ms, shouldStop) {
  const end = Date.now() + Math.max(0, ms);
  while (Date.now() < end) {
    checkStop(shouldStop);
    await sleep(Math.min(250, end - Date.now()));
  }
}

function notPaid(note, { exhaustedTrials = false, trialsRemaining = 0, ...extra } = {}) {
  return {
    result: 'not-paid',
    leaveOpen: false,
    exhaustedTrials: Boolean(exhaustedTrials),
    trialsRemaining: Math.max(0, Number(trialsRemaining) || 0),
    deleteProfile: Boolean(exhaustedTrials),
    noCardsLeft: listOpenCards().length === 0 && !hasBookedOpenCardsOutside() && listCoolingCards().length === 0,
    note,
    ...extra,
  };
}

/**
 * Atomically books the next unbooked open card from the Payment cards sheet.
 * Workers operate independently: if an unbooked card exists, returns immediately (0ms).
 * If only cooling working cards remain and the soonest one is ready within <= 6 minutes (e.g. 5m working-card gap),
 * waits cleanly for its cooldown (or any newly pasted card) while keeping Stop responsive.
 */
async function acquireNextCard({ workerId = 'W1', triedRows, shouldStop, log }) {
  let loggedBookedWait = false;
  let loggedCooldownCard = '';
  const bookedWaitDeadline = Date.now() + 10_000;
  while (true) {
    checkStop(shouldStop);
    const claimed = claimNextOpenCard({ workerId, excludeRows: triedRows });
    if (claimed) return claimed;

    if (hasBookedOpenCardsOutside(triedRows) && Date.now() < bookedWaitDeadline) {
      if (!loggedBookedWait) {
        log?.('Checking for next unbooked card as active workers finish their current card step…');
        loggedBookedWait = true;
      }
      await sleepWithStop(800, shouldStop);
      continue;
    }

    const cooling = listCoolingCards({ excludeRows: triedRows });
    if (cooling.length > 0 && cooling[0].cooldownMsRemaining <= MAX_IN_BROWSER_CARD_COOLDOWN_WAIT_MS) {
      const nextCooling = cooling[0];
      const last4 = nextCooling.cardNumber.slice(-4);
      const waitKey = `${nextCooling.rowIndex}:${nextCooling.cooldownReason}`;
      if (loggedCooldownCard !== waitKey) {
        const gapLabel = nextCooling.cooldownReason === '5m-after-work' ? '5-min working-card gap' : '20-min retry gap';
        log?.(
          `Waiting ${formatCooldownDuration(nextCooling.cooldownMsRemaining)} for card ending ${last4} (${gapLabel})…`
        );
        loggedCooldownCard = waitKey;
      }
      await sleepWithStop(Math.min(1000, nextCooling.cooldownMsRemaining + 80), shouldStop);
      continue;
    }

    return null;
  }
}

async function clickReplacementLinkButton(page) {
  await scrollPageContainers(page, 280);
  await sleep(180);
  const byTestId = page.getByTestId('payment-method-edit-debit-card.button.link-debit-card').first();
  const byRole = page.getByRole('button', { name: /link debit card|save card|update card/i }).first();

  const waitEnabled = async (loc) => {
    const until = Date.now() + 4500;
    while (Date.now() < until) {
      if (!(await loc.isDisabled().catch(() => false))) return;
      await sleep(220);
    }
  };

  if (await byTestId.isVisible().catch(() => false)) {
    await ensureVisibleInCenter(page, byTestId);
    await waitEnabled(byTestId);
    await clickActionControl(page, byTestId);
    return;
  }
  if (await byRole.isVisible().catch(() => false)) {
    await ensureVisibleInCenter(page, byRole);
    await waitEnabled(byRole);
    await clickActionControl(page, byRole);
    return;
  }
  /* Scroll further down once more in case tall billing fields pushed the submit button off-screen */
  await scrollPageContainers(page, 380);
  await sleep(250);
  if (await byTestId.isVisible().catch(() => false)) {
    await ensureVisibleInCenter(page, byTestId);
    await waitEnabled(byTestId);
    await clickActionControl(page, byTestId);
    return;
  }
  if (await byRole.isVisible().catch(() => false)) {
    await ensureVisibleInCenter(page, byRole);
    await waitEnabled(byRole);
    await clickActionControl(page, byRole);
    return;
  }
  throw new Error('Link Debit Card button was not found on the replacement card form.');
}

async function clickProfilePayActivationFee(page) {
  if (await clickTestId(page, 'payment-method.button.pay-activation-fee')) return true;
  const btn = page
    .getByRole('button', { name: /^pay activation fee$|^retry payment$/i })
    .or(page.locator('button').filter({ hasText: /^\s*(pay activation fee|retry payment)\s*$/i }))
    .first();
  return clickVisible(page, btn);
}

async function payReplacementCard(
  page,
  {
    name,
    email,
    password,
    addressLine1,
    city,
    state,
    zip,
    referredBy = '',
    workerId = 'W1',
    shouldStop,
    log,
    getNetworkFico = null,
    maxAttempts = DEFAULT_FAILED_PAYMENT_TRIALS,
    triedRows = new Set(),
    priorTries = 0,
    initialDeclinedCard = null,
  }
) {
  const limit = normalizeTrialLimit(maxAttempts, DEFAULT_FAILED_PAYMENT_TRIALS);
  /* Before concluding failed-payment trials are 0 or opening replacement fields, make sure /Consumer/home didn't actually become Active! */
  if (/\/Consumer\/home|\/Consumer\/accounts\/savings/i.test(page.url())) {
    await focusHomeAccountsSection(page);
    if (await isPaidPlanActiveOnHome(page)) {
      if (initialDeclinedCard && Number.isInteger(initialDeclinedCard.rowIndex)) {
        recordCardOutcome(initialDeclinedCard.rowIndex, {
          status: 'works',
          usedFor: email || name,
          replaceTopForSameUser: true,
        });
      }
      log('Active Revolv plan detected on homepage — activation fee succeeded! Completing post-payment setup.');
      return await completePaidAccount(page, shouldStop, log, {
        referredBy,
        usedCardNumber: initialDeclinedCard?.cardNumber || '',
        email,
        name,
        getNetworkFico,
      });
    }
  }

  if (limit <= 0) {
    log('Failed-payment card trials is set to 0. Marking account as not paid and removing finished browser profile.');
    return notPaid('Failed-payment card trials set to 0. Account left as not paid.', {
      exhaustedTrials: true,
      trialsRemaining: 0,
    });
  }

    let localTries = 0;
    let replacementFormRecoveries = 0;

    while (localTries < limit) {
      checkStop(shouldStop);
      /* Open the replacement card form BEFORE booking any card from the sheet so we never block another worker! */
      const formKind = await revealReplacementForm(page, shouldStop, log, { email, password });
      if (formKind === 'already-paid') {
        if (localTries === 0 && initialDeclinedCard && Number.isInteger(initialDeclinedCard.rowIndex)) {
          recordCardOutcome(initialDeclinedCard.rowIndex, {
            status: 'works',
            usedFor: email || name,
            replaceTopForSameUser: true,
          });
        }
        log('Active Revolv plan detected on homepage — activation fee succeeded! Completing post-payment setup.');
        return await completePaidAccount(page, shouldStop, log, {
          referredBy,
          usedCardNumber: localTries === 0 ? initialDeclinedCard?.cardNumber || '' : '',
          email,
          name,
          getNetworkFico,
        });
      }
      if (formKind === 'plan-disabled') {
        log(
          'No active or pending plan on homepage and no Pay Activation Fee prompt (plan was disabled automatically). Not trying more cards — marking not paid and removing browser profile.'
        );
        return notPaid(
          'Plan was disabled automatically on Credit Strong (blank homepage, no Pay Activation Fee prompt). Account marked as not paid.',
          { exhaustedTrials: true, trialsRemaining: 0, planDisabled: true }
        );
      }
      await throwIfTroubleVerifyingRejection(page);
      if (!formKind) {
        const remaining = Math.max(1, limit - localTries);
        return notPaid('Payment card replacement form did not open. Keeping profile saved for remaining card trials.', {
          exhaustedTrials: false,
          trialsRemaining: remaining,
        });
      }

      const card = await acquireNextCard({ workerId, triedRows, shouldStop, log });
      if (!card) {
        const totalTried = priorTries + localTries;
        const remaining = Math.max(1, limit - localTries);
        log(
          `No more unused cards available in Payment cards sheet after ${totalTried} attempt(s) (${remaining} replacement trial(s) remaining). Keeping profile saved.`
        );
        return notPaid(`No unused card available (${remaining} trial(s) left). Profile kept for retry.`, {
          exhaustedTrials: false,
          trialsRemaining: remaining,
        });
      }

      try {
        triedRows.add(card.rowIndex);
        localTries++;
        const last4 = card.cardNumber.slice(-4);
        const hadErrorBefore = await authorizeErrorVisible(page);

        log(`Trying failed-payment card ${localTries}/${limit} (ending ${last4}) for ${name}.`);

        let linked = 'unknown';
        try {
          if (formKind === 'checkout-tile') {
            await fillCard(page, { name, card, keepExistingName: localTries > 1, shouldStop, log });
            await clickLinkCard(page);
            linked = await paymentOutcome(page, shouldStop, { hadErrorBefore, log });
          } else {
            await fillReplacementCard(page, {
              name,
              card,
              keepExistingName: localTries > 1,
              addressLine1,
              city,
              state,
              zip,
            });
            await clickReplacementLinkButton(page);
            linked = await replacementLinkOutcome(page, shouldStop, { hadErrorBefore, log });
          }
        } catch (cardStepErr) {
          if (cardStepErr?.code === 'STOPPED' || shouldStop?.()) throw cardStepErr;
          const msg = String(cardStepErr?.message || '');
          if (/could not enter all digits|missing digits|invalid card/i.test(msg)) {
            recordCardOutcome(card.rowIndex, { status: 'invalid card format', usedFor: email || name });
            card.release?.();
            localTries = Math.max(0, localTries - 1);
            log(`Card ending ${last4} could not be entered (${msg}). Marked invalid and trying next card.`);
            await sleep(rand(400, 800));
            continue;
          }
          if (replacementFormRecoveries < 2) {
            replacementFormRecoveries++;
            triedRows.delete(card.rowIndex);
            localTries = Math.max(0, localTries - 1);
            card.release?.();
            log(`Card form interrupted while entering card ending ${last4} (${msg}). Reopening card form and retrying…`);
            await dismissWelcome(page, log);
            await confirmPaymentChangeWarningModal(page, shouldStop, log);
            await sleep(rand(500, 950));
            continue;
          }
          throw cardStepErr;
        }

      if (linked === 'declined') {
        recordCardOutcome(card.rowIndex, { status: 'not authorized', usedFor: email || name });
        card.release?.();
        if (localTries < limit) {
          log(`Card ending ${last4} was not authorized (${localTries}/${limit}). Keeping name and trying next card from sheet.`);
          await sleep(rand(700, 1300));
          continue;
        }
        log(`Tried all ${localTries} failed-payment card(s) and none linked. Marking not paid and removing browser profile.`);
        return notPaid(`Tried ${localTries} replacement card(s); not linked. Account left as not paid.`, {
          exhaustedTrials: true,
          trialsRemaining: 0,
        });
      }

      if (linked !== 'linked') {
        recordCardOutcome(card.rowIndex, { status: 'not authorized', usedFor: email || name });
        card.release?.();
        if (localTries < limit) {
          log(`Card ending ${last4} did not link (${localTries}/${limit}). Trying next card from sheet.`);
          await sleep(rand(700, 1300));
          continue;
        }
        log(`Tried all ${localTries} failed-payment card(s) without linking. Marking not paid and removing browser profile.`);
        return notPaid(`Tried ${localTries} replacement card(s) without linking. Account left as not paid.`, {
          exhaustedTrials: true,
          trialsRemaining: 0,
        });
      }

      recordCardOutcome(card.rowIndex, { status: 'linked', usedFor: email || name });
      log(`Card ending ${last4} linked. Clicking Pay Activation Fee.`);
      const preText = await pageText(page);
      const hadDeclinedBefore = feeDeclinedText(preText) || (await feeIssueModalVisible(page));
      const hadActivationAlertBefore =
        ACTIVATION_CANNOT_COMPLETE_RE.test(preText) || (await activationCannotCompleteVisible(page));

      if (formKind === 'checkout-tile') {
        await acceptTerms(page);
        await clickStartBuilding(page, shouldStop);
      } else {
        await clickProfilePayActivationFee(page);
      }

      const fee = await feeOutcome(page, shouldStop, {
        hadDeclinedBefore,
        hadActivationAlertBefore,
        fromCheckout: formKind === 'checkout-tile',
      });
      if (fee === 'paid') {
        recordCardOutcome(card.rowIndex, {
          status: 'works',
          usedFor: email || name,
          replaceLinkedForSameUser: true,
        });
        card.release?.();
        log(`Activation fee paid with card ending ${last4}.`);
        return await completePaidAccount(page, shouldStop, log, {
          referredBy,
          usedCardNumber: card.cardNumber,
          email,
          name,
          getNetworkFico,
        });
      }

      if (fee === 'activation-blocked' || fee === 'plan-disabled') {
        if (card.works || card.everWorked) {
          recordCardOutcome(card.rowIndex, { popTransientLinked: true });
        } else {
          recordCardOutcome(card.rowIndex, {
            status: 'fee declined',
            usedFor: email || name,
            replaceLinkedForSameUser: true,
          });
        }
        card.release?.();
        if (fee === 'plan-disabled') {
          log(
            'Plan is disabled/blank on homepage with no Pay Activation Fee prompt. Stopping card trials, marking not paid, and removing browser profile.'
          );
          return notPaid(
            'Plan was disabled automatically on Credit Strong (blank homepage, no Pay Activation Fee prompt). Account marked as not paid.',
            { exhaustedTrials: true, trialsRemaining: 0 }
          );
        }
        log(
          'Red alert ("We could not complete your activation. Please try again.") appeared. Marking account as not paid and closing browser.'
        );
        return notPaid('We could not complete your activation. Account marked as not paid.', {
          exhaustedTrials: true,
          trialsRemaining: 0,
        });
      }

      const cardStatus = fee === 'fee-declined' ? 'fee declined' : 'not authorized';
      recordCardOutcome(card.rowIndex, {
        status: cardStatus,
        usedFor: email || name,
        replaceLinkedForSameUser: true,
      });
      card.release?.();
      if (localTries < limit) {
        log(`Card ending ${last4} activation fee failed (${localTries}/${limit}). Clicking Pay Activation Fee and trying next card.`);
        await sleep(rand(700, 1300));
        continue;
      }
      log(`Tried all ${localTries} failed-payment card(s) and activation payment failed again. Removing finished browser profile.`);
      return notPaid(`Activation payment failed after ${localTries} replacement card(s). Account left as not paid.`, {
        exhaustedTrials: true,
        trialsRemaining: 0,
      });
    } finally {
      card.release?.();
    }
  }

  return notPaid(`Tried ${localTries} replacement card(s) without payment completing. Account left as not paid.`, {
    exhaustedTrials: true,
    trialsRemaining: 0,
  });
}

/**
 * Detects Credit Strong's unrecognized-device 2FA verification flow:
 *  - `'method-select'`: "Please verify it is you" / "This device isn't recognized" with "E-mail me at - ..." + green Continue button
 *  - `'code-input'`: Follow-up verification code entry screen after clicking Continue
 *  - `''`: Not on a device-verification screen
 */
export async function detectCreditStrongDeviceVerifyState(page) {
  if (!page) return '';
  const url = page.url() || '';
  if (!/creditstrong\.com/i.test(url)) return '';

  return page
    .evaluate(() => {
      const isVis = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
        const r = el.getBoundingClientRect();
        return r.width > 8 && r.height > 8;
      };

      /* Never confuse with the post-login link-only "Please verify your email address" modal */
      const rawBody = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
      const normBody = rawBody.replace(/[\u2018\u2019\u02bc`]/g, "'");
      if (/please\s+click\s+on\s+the\s+link\s+in\s+the\s+message|send\s+another\s+link/i.test(normBody)) {
        return '';
      }

      /* Never trigger when the normal email+password login form password box is actively on screen */
      if (isVis(document.querySelector('input#password, [data-testid="login.input.password"], input[type="password"]'))) {
        return '';
      }

      const hasDeviceVerifyCopy =
        /please\s+verify\s+it\s+is\s+you|this\s+device\s+isn'?t\s+recognized|verification\s+methods[\s\S]{0,180}e-?mail\s+me\s+at/i.test(
          normBody
        );
      const hasCodePromptCopy =
        /enter\s+(?:the\s+|your\s+)?(?:6[- ]digit\s+)?(?:verification|security|one[- ]?time|confirmation)?\s*code|sent\s+(?:a\s+|your\s+)?(?:verification|security|one[- ]?time)?\s*code|check\s+your\s+e-?mail\s+for\s+(?:a\s+|the\s+)?code|verification\s+code\s+(?:was\s+|has\s+been\s+)?sent/i.test(
          normBody
        );
      const hasEmailRadioOption = /e-?mail\s+me\s+at\b/i.test(normBody);

      /* 1. Check for OTP code-entry inputs first (since "Please verify it is you" heading can stay visible on step 2!) */
      const singleCharBoxes = [...document.querySelectorAll('input[maxlength="1"], .p-inputotp-input')].filter(isVis);
      if (singleCharBoxes.length >= 4) {
        return 'code-input';
      }

      const explicitCodeInputs = [
        ...document.querySelectorAll(
          'input[autocomplete="one-time-code"], input[data-testid*="code" i], input[data-testid*="otp" i], input[formcontrolname*="code" i], input[formcontrolname*="otp" i], input[name*="code" i], input[name*="otp" i], input[id*="code" i], input[id*="otp" i], input[placeholder*="code" i]'
        ),
      ].filter((el) => isVis(el) && !/zip|postal|promo|referral/i.test(`${el.name || ''} ${el.id || ''} ${el.placeholder || ''}`));
      if (explicitCodeInputs.length > 0 && (hasDeviceVerifyCopy || hasCodePromptCopy || /\/login|\/mfa|\/verify/i.test(location.pathname))) {
        return 'code-input';
      }

      if ((hasDeviceVerifyCopy || hasCodePromptCopy) && !hasEmailRadioOption) {
        const genericTextInputs = [
          ...document.querySelectorAll('input[type="text"], input[type="tel"], input[type="number"], input:not([type])'),
        ].filter((el) => isVis(el) && el.id !== 'username' && el.name !== 'username');
        if (genericTextInputs.length > 0) {
          return 'code-input';
        }
      }

      /* 2. Method-selection step ("Please verify it is you" + "E-mail me at - p***@mail.com") */
      if (hasDeviceVerifyCopy && hasEmailRadioOption) {
        return 'method-select';
      }

      return '';
    })
    .catch(() => '');
}

export async function isCreditStrongLoginOrExpired(page) {
  const url = page.url() || '';
  if (/\/login(\/|$|\?|#)/i.test(url)) return true;
  if (await page.getByTestId('login-expired.button.login').first().isVisible().catch(() => false)) return true;
  if (await page.getByTestId('login.input.password').first().isVisible().catch(() => false)) return true;
  if (await page.getByTestId('login.input.email').first().isVisible().catch(() => false)) return true;
  if (await detectCreditStrongDeviceVerifyState(page)) return true;
  const domHasLogin = await page
    .evaluate(() => {
      const isVis = (el) => {
        if (!(el instanceof Element)) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 8 && r.height > 8;
      };
      if (isVis(document.querySelector('app-login-expired button, [data-testid="login-expired.button.login"]'))) return true;
      if (isVis(document.querySelector('app-login input#username, app-login input#password, input[data-testid="login.input.email"]'))) {
        return true;
      }
      return false;
    })
    .catch(() => false);
  if (domHasLogin) return true;
  if (/apply\.creditstrong\.com/i.test(url)) {
    const text = await pageText(page);
    if (/your login time expired|log back in to access your account|sign in to your account/i.test(text)) return true;
  }
  return false;
}

async function findLoginEmailInput(page) {
  return (
    (await firstInFrames(page, (root) => root.getByTestId('login.input.email').first())) ||
    (await firstInFrames(page, (root) => root.locator('input#username, input#email, input[type="email"], input[name="username"]').first())) ||
    (await firstInFrames(page, (root) => root.getByRole('textbox', { name: /email address/i }).first())) ||
    (await firstInFrames(page, (root) => root.getByLabel(/email address|^email$/i).first()))
  );
}

async function findLoginPasswordInput(page) {
  return (
    (await firstInFrames(page, (root) => root.getByTestId('login.input.password').first())) ||
    (await firstInFrames(page, (root) => root.locator('input#password, input[type="password"]').first())) ||
    (await firstInFrames(page, (root) => root.getByLabel(/password/i).first()))
  );
}

async function findLoginSubmitButton(page) {
  return (
    (await firstInFrames(page, (root) => root.getByTestId('login.button.next').first())) ||
    (await firstInFrames(page, (root) => root.locator('app-login button#next, form button#next, button[type="submit"]').first())) ||
    (await firstInFrames(page, (root) => root.getByRole('button', { name: /^(next|log\s*in|sign\s*in|continue)$/i }).first()))
  );
}

/**
 * Completes Credit Strong's "Please verify it is you" unrecognized-device email OTP verification:
 * 1. Keeps "E-mail me at - ..." selected and clicks the green Continue button below.
 * 2. Opens mail.com (or polls FirstMail) to read the sent verification code.
 * 3. Enters the code on the next Credit Strong screen and clicks Continue / Verify to complete login.
 */
async function completeCreditStrongDeviceVerification(
  page,
  { email = '', mailboxPassword = '', shouldStop = null, say = console.log } = {}
) {
  checkStop(shouldStop);
  let state = await detectCreditStrongDeviceVerifyState(page);
  if (!state) return false;

  const parsed = parseEmailWithPassword(String(email || '').trim());
  const cleanEmail = parsed.email.trim();
  const resolvedMailPassword =
    String(mailboxPassword || '').trim() || parsed.password || findMailboxPasswordForEmail(cleanEmail);

  if (!cleanEmail || !resolvedMailPassword) {
    say('Credit Strong asked for an email verification code ("Please verify it is you"), but mailbox credentials are missing.');
    return false;
  }

  /* Step A: On "Please verify it is you" method-selection screen, ensure E-mail is selected and click green Continue */
  if (state === 'method-select') {
    say('Credit Strong asked "Please verify it is you" (device check). Keeping E-mail selected and clicking Continue…');

    /* Ensure the E-mail radio option is selected (only click it if it isn't already checked) */
    await page
      .evaluate(() => {
        const isVis = (el) => {
          if (!(el instanceof HTMLElement)) return false;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') return false;
          const r = el.getBoundingClientRect();
          return r.width > 8 && r.height > 8;
        };

        const candidates = [...document.querySelectorAll('label, [role="radio"], div, li')].filter((el) => {
          if (!isVis(el)) return false;
          const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          return /^e-?mail\s+me\s+at\b/i.test(t) && !/message\s+me\s+at/i.test(t);
        });
        const card = candidates[0];
        if (!card) return;
        const radio =
          card.querySelector('input[type="radio"]') ||
          (card.getAttribute('for') ? document.getElementById(card.getAttribute('for')) : null);
        const alreadyChecked =
          (radio instanceof HTMLInputElement && radio.checked) ||
          card.getAttribute('aria-checked') === 'true' ||
          /\b(selected|active|checked)\b/i.test(card.className || '');
        if (!alreadyChecked) {
          if (radio instanceof HTMLElement) radio.click();
          else card.click();
        }
      })
      .catch(() => {});

    await sleep(300);

    const findMethodContinueBtn = async () =>
      (await findClickableControl(page, {
        testIds: [
          'mfa.button.continue',
          'device-verification.button.continue',
          'verify-identity.button.continue',
          'login.button.continue',
          'login.button.next',
        ],
        textRe: /^(continue|send\s+code|next|send|submit)$/i,
        excludeTextRe: /^(back|cancel|close|e-?mail\s+me|message\s+me|don['’]t\s+have|sign\s*up)$/i,
      })) ||
      (await firstInFrames(page, (root) =>
        root.getByRole('button', { name: /^(continue|send\s+code|next)$/i }).first()
      ));

    const continueBtn = await findMethodContinueBtn();
    if (!continueBtn) {
      await scrollPageContainers(page, 220);
      await sleep(250);
    }
    const btnToClick = continueBtn || (await findMethodContinueBtn());
    if (!btnToClick) {
      say('Could not find the green Continue button on "Please verify it is you".');
      return false;
    }

    await clickActionControl(page, btnToClick, { shouldStop, alsoDomClick: true });

    const waitCodeScreen = Date.now() + 16000;
    let retriedContinue = false;
    while (Date.now() < waitCodeScreen) {
      checkStop(shouldStop);
      await waitForBlockUiClear(page, 6000, shouldStop);
      state = await detectCreditStrongDeviceVerifyState(page);
      if (state === 'code-input') break;
      if (!(await isCreditStrongLoginOrExpired(page))) return true;
      if (!retriedContinue && Date.now() + 11500 < waitCodeScreen && state === 'method-select') {
        retriedContinue = true;
        const retryBtn = await findMethodContinueBtn();
        if (retryBtn) await safeDomClick(retryBtn);
      }
      await sleep(400);
    }
  }

  if (state !== 'code-input') {
    state = await detectCreditStrongDeviceVerifyState(page);
    if (state !== 'code-input') {
      return !(await isCreditStrongLoginOrExpired(page));
    }
  }

  /* Step B: Fetch OTP code from GMX/Rambler IMAP, mail.com, or FirstMail and enter it on the Credit Strong code screen */
  const { fetchCreditStrongOtpFromMailCom, isMailComAddress } = await import('./mailcom.js');
  const { fetchCreditStrongOtpFromImap, getDirectImapLabel, isDirectImapAddress } = await import('./rambler.js');
  const excludeCodes = new Set();

  for (let attempt = 1; attempt <= 2; attempt++) {
    checkStop(shouldStop);
    let code = '';
    if (isDirectImapAddress(cleanEmail)) {
      code = await fetchCreditStrongOtpFromImap({
        email: cleanEmail,
        password: resolvedMailPassword,
        excludeCodes,
        onLog: say,
        shouldStop,
      });
    } else if (isMailComAddress(cleanEmail)) {
      code = await fetchCreditStrongOtpFromMailCom(page.context(), {
        email: cleanEmail,
        password: resolvedMailPassword,
        creditPage: page,
        excludeCodes,
        onLog: say,
        shouldStop,
      });
    } else {
      say(`Polling mailbox for Credit Strong verification code (${cleanEmail})…`);
      const fm = await pollForVerification(
        { email: cleanEmail, password: resolvedMailPassword },
        { senderIncludes: 'creditstrong', timeoutMs: 75_000, pollMs: 3500 }
      ).catch(() => null);
      code = String(fm?.code || '').trim();
    }

    if (!code) {
      say('Did not receive the Credit Strong email verification code in time.');
      return false;
    }
    excludeCodes.add(code);

    await page.bringToFront().catch(() => {});
    say(`Entering ${code.length}-digit verification code on Credit Strong…`);

    /* Support both multi-box OTP inputs (maxlength="1" / p-inputotp) and single code input field */
    const multiBoxes = page.locator('input[maxlength="1"]:visible, .p-inputotp-input:visible');
    const boxCount = await multiBoxes.count().catch(() => 0);

    if (boxCount >= 4) {
      for (let i = 0; i < Math.min(boxCount, code.length); i++) {
        const box = multiBoxes.nth(i);
        await box.fill('').catch(() => {});
        await box.fill(code[i]).catch(async () => {
          await box.click({ timeout: 2000 }).catch(() => {});
          await page.keyboard.type(code[i], { delay: 50 });
        });
        await box
          .evaluate((el) => {
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          })
          .catch(() => {});
      }
    } else {
      const singleInput =
        (await firstInFrames(page, (root) =>
          root
            .locator(
              'input[autocomplete="one-time-code"], input[data-testid*="code" i], input[data-testid*="otp" i], input[formcontrolname*="code" i], input[formcontrolname*="otp" i], input[name*="code" i], input[name*="otp" i], input[id*="code" i], input[id*="otp" i], input[placeholder*="code" i]'
            )
            .first()
        )) ||
        (await firstInFrames(page, (root) =>
          root.locator('input[type="text"], input[type="tel"], input[type="number"], input:not([type])').first()
        ));

      if (!singleInput) {
        say('Could not locate the verification code input box on Credit Strong.');
        return false;
      }
      await fillField(page, singleInput, code, { clearFirst: true });
      const curVal = (await singleInput.inputValue().catch(() => '')).replace(/\D/g, '');
      if (curVal !== code) {
        await clearFieldCompletely(singleInput);
        await singleInput.fill(code).catch(() => {});
      }
      await singleInput
        .evaluate((el) => {
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        })
        .catch(() => {});
    }

    /* Optionally check "Remember this device" / "Trust this device" if present */
    await page
      .evaluate(() => {
        for (const lbl of document.querySelectorAll('label')) {
          const t = (lbl.innerText || lbl.textContent || '').trim();
          if (/remember\s+this\s+device|trust\s+this\s+device|don['’]t\s+ask\s+again/i.test(t)) {
            const cb =
              lbl.querySelector('input[type="checkbox"]') ||
              (lbl.getAttribute('for') ? document.getElementById(lbl.getAttribute('for')) : null);
            if (cb instanceof HTMLInputElement && !cb.checked) cb.click();
          }
        }
      })
      .catch(() => {});

    await sleep(350);

    /* Click Verify / Continue / Submit if typing the final digit didn't already auto-submit */
    if (await detectCreditStrongDeviceVerifyState(page)) {
      const verifyBtn =
        (await findClickableControl(page, {
          testIds: [
            'mfa.button.verify',
            'mfa.button.submit',
            'mfa.button.continue',
            'verify-code.button.submit',
            'verify-code.button.continue',
            'login.button.next',
            'login.button.submit',
          ],
          textRe: /^(verify|continue|submit|confirm|next|verify\s+code|sign\s*in|log\s*in)$/i,
          excludeTextRe: /^(resend|send\s+again|back|cancel|try\s+another|change|don['’]t\s+have)$/i,
        })) ||
        (await firstInFrames(page, (root) =>
          root.getByRole('button', { name: /^(verify|continue|submit|confirm|next)$/i }).first()
        ));

      if (verifyBtn) {
        await clickActionControl(page, verifyBtn, { shouldStop, alsoDomClick: true });
      }
    }

    /* Wait for Credit Strong to complete MFA login */
    const waitSignedIn = Date.now() + 24000;
    let codeRejected = false;
    while (Date.now() < waitSignedIn) {
      checkStop(shouldStop);
      await waitForBlockUiClear(page, 6000, shouldStop);
      if (!(await isCreditStrongLoginOrExpired(page))) {
        await sleep(1100);
        say(`Device verification code accepted — signed in to Credit Strong (${page.url()}).`);
        return true;
      }
      const errTxt = await pageText(page);
      if (/invalid\s+(?:verification\s+)?code|incorrect\s+code|expired\s+code|code\s+is\s+(?:invalid|incorrect|expired)/i.test(errTxt)) {
        codeRejected = true;
        break;
      }
      await sleep(450);
    }

    if (codeRejected && attempt < 2) {
      const retrySource = isDirectImapAddress(cleanEmail)
        ? getDirectImapLabel(cleanEmail)
        : isMailComAddress(cleanEmail)
          ? 'mail.com'
          : 'mailbox';
      say(`That verification code was rejected or expired. Requesting a fresh code and checking ${retrySource} again…`);
      const resendBtn = await findClickableControl(page, {
        textRe: /^(resend|resend\s+code|send\s+new\s+code|send\s+again)$/i,
      });
      if (resendBtn) {
        await clickActionControl(page, resendBtn, { shouldStop, alsoDomClick: true });
        await sleep(3500);
      }
      continue;
    }
    break;
  }

  return !(await isCreditStrongLoginOrExpired(page));
}

/**
 * Handles both Credit Strong's "Your login time expired" (/login/expired -> click Login)
 * and the main sign-in screen (/login -> Email Address #username + Password #password -> Next #next).
 */
export async function ensureCreditStrongSignedIn(
  page,
  { email, password, mailboxPassword = '', shouldStop, log, onLog } = {}
) {
  const say = (line) => {
    if (typeof log === 'function') log(line);
    else {
      console.log(line);
      onLog?.(line);
    }
  };

  checkStop(shouldStop);
  if (!(await isCreditStrongLoginOrExpired(page))) return false;

  /* If Credit Strong is already on "Please verify it is you" (method-select or code-input), handle it immediately */
  if (await detectCreditStrongDeviceVerifyState(page)) {
    return await completeCreditStrongDeviceVerification(page, {
      email,
      mailboxPassword,
      shouldStop,
      say,
    });
  }

  const cleanEmail = parseEmailWithPassword(String(email || '').trim()).email.trim();
  const cleanPassword = String(password || '').trim();
  if (!cleanPassword) {
    say('Credit Strong login screen is open, but no account password was found on the sheet row.');
    return false;
  }

  /* Step 1: Handle "Your login time expired" (/login/expired -> button "Login" [login-expired.button.login]) */
  const onExpiredScreen = async () => {
    if (/\/login\/expired/i.test(page.url() || '')) return true;
    if (await page.getByTestId('login-expired.button.login').first().isVisible().catch(() => false)) return true;
    const text = await pageText(page);
    return /your login time expired|log back in to access your account/i.test(text);
  };

  if (await onExpiredScreen()) {
    say('Credit Strong session expired ("Your login time expired"). Clicking Login to sign back in.');
    let expiredBtn = null;
    const waitExpiredBtn = Date.now() + 10000;
    while (Date.now() < waitExpiredBtn && !expiredBtn) {
      checkStop(shouldStop);
      expiredBtn =
        (await firstInFrames(page, (root) => root.getByTestId('login-expired.button.login').first())) ||
        (await firstInFrames(page, (root) => root.locator('app-login-expired button#next, app-login-expired button').first())) ||
        (await firstInFrames(page, (root) => root.getByRole('button', { name: /^log\s*in$/i }).first()));
      if (!expiredBtn) await sleep(350);
    }
    if (expiredBtn) {
      await clickActionControl(page, expiredBtn, { shouldStop, alsoDomClick: true });
      const clickedAt = Date.now();
      const waitForm = clickedAt + 15000;
      let retriedDirect = false;
      while (Date.now() < waitForm) {
        checkStop(shouldStop);
        if (!(await isCreditStrongLoginOrExpired(page))) {
          await sleep(900);
          return true;
        }
        if ((await findLoginEmailInput(page)) || (await findLoginPasswordInput(page))) break;
        if (!retriedDirect && Date.now() - clickedAt > 3500 && (await onExpiredScreen())) {
          retriedDirect = true;
          await safeDomClick(expiredBtn);
          await sleep(800);
          if ((await onExpiredScreen()) && !((await findLoginEmailInput(page)) || (await findLoginPasswordInput(page)))) {
            const curUrl = page.url() || 'https://apply.creditstrong.com/login/expired';
            let loginTarget = 'https://apply.creditstrong.com/login?returnUrl=%2FConsumer%2Fhome';
            try {
              const u = new URL(curUrl);
              loginTarget = `https://apply.creditstrong.com/login${u.search || '?returnUrl=%2FConsumer%2Fhome'}`;
            } catch {
              /* use default login url */
            }
            await page.goto(loginTarget, { waitUntil: 'domcontentloaded', timeout: 22000 }).catch(() => {});
          }
        }
        await sleep(400);
      }
    } else {
      await page
        .goto('https://apply.creditstrong.com/login?returnUrl=%2FConsumer%2Fhome', {
          waitUntil: 'domcontentloaded',
          timeout: 22000,
        })
        .catch(() => {});
    }
  }

  /* Step 2: Wait for /login form fields (#username and/or #password) to finish rendering */
  let emailField = null;
  let pwField = null;
  const waitInputs = Date.now() + 16000;
  while (Date.now() < waitInputs) {
    checkStop(shouldStop);
    await waitForBlockUiClear(page, 6000, shouldStop);
    if (await detectCreditStrongDeviceVerifyState(page)) {
      return await completeCreditStrongDeviceVerification(page, {
        email,
        mailboxPassword,
        shouldStop,
        say,
      });
    }
    if (!(await isCreditStrongLoginOrExpired(page))) return true;
    emailField = await findLoginEmailInput(page);
    pwField = await findLoginPasswordInput(page);
    if (emailField || pwField) break;
    await sleep(400);
  }
  if (!emailField && !pwField) return false;

  /* Step 3: Fill Email Address (login.input.email / #username) */
  if (emailField && cleanEmail) {
    const curEmail = (await emailField.inputValue().catch(() => '')).trim();
    if (curEmail.toLowerCase() !== cleanEmail.toLowerCase()) {
      await fillField(page, emailField, cleanEmail, { clearFirst: Boolean(curEmail) });
      const verifyEmail = (await emailField.inputValue().catch(() => '')).trim();
      if (verifyEmail.toLowerCase() !== cleanEmail.toLowerCase()) {
        await clearFieldCompletely(emailField);
        await emailField.fill(cleanEmail).catch(() => {});
      }
    }
    await emailField
      .evaluate((el) => {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })
      .catch(() => {});
  }

  /* Step 4: If password isn't visible yet (2-step email -> Next -> password), click Next first */
  pwField = await findLoginPasswordInput(page);
  if (!pwField && emailField) {
    const stepNext = await findLoginSubmitButton(page);
    if (stepNext) {
      await clickActionControl(page, stepNext, { shouldStop, alsoDomClick: true });
      const waitPw = Date.now() + 10000;
      while (Date.now() < waitPw && !pwField) {
        checkStop(shouldStop);
        pwField = await findLoginPasswordInput(page);
        if (!pwField) await sleep(400);
      }
    }
  }
  if (!pwField) return false;

  /* Step 5: Fill Password (login.input.password / #password) and click Next (login.button.next / #next) */
  say(`Signing back in to Credit Strong as ${cleanEmail || 'saved account'}…`);
  await fillField(page, pwField, cleanPassword, { clearFirst: true });
  const verifyPw = await pwField.inputValue().catch(() => '');
  if (verifyPw !== cleanPassword) {
    await clearFieldCompletely(pwField);
    await pwField.fill(cleanPassword).catch(() => {});
  }
  await pwField
    .evaluate((el) => {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })
    .catch(() => {});

  const nextBtn = await findLoginSubmitButton(page);
  if (!nextBtn) return false;
  await clickActionControl(page, nextBtn, { shouldStop, alsoDomClick: true });

  /* Step 6: Wait for Credit Strong to leave /login and open the account destination */
  const submitStarted = Date.now();
  const waitLogin = submitStarted + 30000;
  let retriedSubmit = false;
  while (Date.now() < waitLogin) {
    checkStop(shouldStop);
    if (await detectCreditStrongDeviceVerifyState(page)) {
      return await completeCreditStrongDeviceVerification(page, {
        email,
        mailboxPassword,
        shouldStop,
        say,
      });
    }
    if (!(await isCreditStrongLoginOrExpired(page))) {
      await waitForBlockUiClear(page, 10000, shouldStop);
      await sleep(1300);
      if (await detectCreditStrongDeviceVerifyState(page)) {
        return await completeCreditStrongDeviceVerification(page, {
          email,
          mailboxPassword,
          shouldStop,
          say,
        });
      }
      say(`Signed back in to Credit Strong (${page.url()}).`);
      return true;
    }
    if (!retriedSubmit && Date.now() - submitStarted > 4500 && !(await isBlockUiActive(page))) {
      retriedSubmit = true;
      const retryNext = await findLoginSubmitButton(page);
      if (retryNext) await safeDomClick(retryNext);
    }
    if (Date.now() - submitStarted > 3500) {
      const errText = await pageText(page);
      if (/invalid (email|username|password|credentials)|incorrect password|wrong password|account (is )?locked/i.test(errText)) {
        say('Credit Strong rejected the email or password on the login form.');
        return false;
      }
    }
    await sleep(450);
  }
  return false;
}

async function inspectPageProxyOrNetworkFailure(page) {
  if (!page) return '';
  let cur = '';
  try {
    cur = page.url() || '';
  } catch {
    return 'detached tab';
  }
  if (/^(?:chrome-error|edge-error):/i.test(cur)) {
    const errText = await page.locator('body').innerText({ timeout: 800 }).catch(() => '');
    const codeMatch = errText.match(/\bERR_[A-Z0-9_]+\b/);
    return codeMatch ? codeMatch[0] : 'chrome-error';
  }
  const bodySnippet = await page.locator('body').innerText({ timeout: 800 }).catch(() => '');
  const netMatch = bodySnippet.match(
    /\b(?:ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_SOCKS_CONNECTION_FAILED|ERR_NO_SUPPORTED_PROXIES|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT|ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE|ERR_NAME_NOT_RESOLVED)\b/i
  );
  if (netMatch) return netMatch[0];
  if (/this site can['’]t be reached|took too long to respond|unable to connect to the proxy/i.test(bodySnippet)) {
    return "This site can't be reached";
  }
  return '';
}

/**
 * Opens an authenticated Credit Strong route (e.g. /Consumer/home or /Consumer/my-profile/payment-method),
 * waiting through Angular SPA cold-boot and AuthGuard redirects (/Consumer/home -> /login/expired -> /login)
 * so an expired session ALWAYS signs back in with email & password before inspecting the page.
 */
export async function openAuthenticatedCreditStrongPage(
  page,
  targetUrl = 'https://apply.creditstrong.com/Consumer/home',
  {
    email,
    password,
    mailboxPassword = '',
    shouldStop = null,
    log = null,
    timeoutMs = 36000,
    throwOnDeadProxy = false,
  } = {}
) {
  const started = Date.now();
  let deadline = started + timeoutMs;
  let loginAttempts = 0;
  let forcedLoginRoute = false;
  let deadProxyRetried = false;

  const isAuthenticatedShellMounted = async () =>
    page
      .evaluate(() => {
        const isVis = (el) => {
          if (!(el instanceof Element)) return false;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') return false;
          const r = el.getBoundingClientRect();
          return r.width > 8 && r.height > 8;
        };
        if (
          isVis(
            document.querySelector(
              'app-login, app-login-expired, input#username, input#password, [data-testid="login-expired.button.login"]'
            )
          )
        ) {
          return false;
        }
        return Boolean(
          isVis(
            document.querySelector(
              'app-dashboard-section, [data-testid="navbar.a.home"], app-home, app-payment-method, app-add-monthly-savings-plan, app-select-product, app-checkout'
            )
          )
        );
      })
      .catch(() => false);

  const curUrl = page.url() || '';
  const wantPath = (() => {
    try {
      return new URL(targetUrl).pathname;
    } catch {
      return '/Consumer/home';
    }
  })();

  if (await detectTroubleVerifyingRejection(page)) return true;

  if (
    !/apply\.creditstrong\.com/i.test(curUrl) ||
    (!curUrl.toLowerCase().includes(wantPath.toLowerCase()) && !/\/login/i.test(curUrl))
  ) {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 22000 }).catch(() => {});
  }

  while (Date.now() < deadline) {
    if (shouldStop) checkStop(shouldStop);

    const proxyFail = await inspectPageProxyOrNetworkFailure(page);
    if (proxyFail) {
      if (!deadProxyRetried) {
        deadProxyRetried = true;
        await sleep(1500);
        if (shouldStop) checkStop(shouldStop);
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
        const retryFail = await inspectPageProxyOrNetworkFailure(page);
        if (!retryFail) continue;
      }
      if (throwOnDeadProxy) {
        const deadErr = new Error(`Saved profile proxy could not reach Credit Strong (${proxyFail}).`);
        deadErr.code = 'DEAD_PROFILE_PROXY';
        throw deadErr;
      }
      return false;
    }

    if (await detectTroubleVerifyingRejection(page)) return true;

    if (await isBlockUiActive(page)) {
      await sleep(350);
      continue;
    }

    if (loginAttempts < 3 && (await isCreditStrongLoginOrExpired(page))) {
      loginAttempts++;
      const signedIn = await ensureCreditStrongSignedIn(page, {
        email,
        password,
        mailboxPassword,
        shouldStop,
        log,
      });
      if (signedIn) {
        /* Extend deadline after login/2FA email code check so Angular has ample time to mount targetUrl */
        deadline = Math.max(deadline, Date.now() + 20000);
        if (await detectTroubleVerifyingRejection(page)) return true;
        if (!page.url().toLowerCase().includes(wantPath.toLowerCase()) && !/\/Consumer\//i.test(page.url())) {
          await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
        }
        await waitForBlockUiClear(page, 12000, shouldStop);
        await sleep(1000);
        if (await detectTroubleVerifyingRejection(page)) return true;
      }
      continue;
    }

    if (await isAuthenticatedShellMounted()) {
      await waitForBlockUiClear(page, 10000, shouldStop);
      return true;
    }

    /* If Angular cold-boot on /Consumer/ hasn't mounted the authenticated shell after 13s, route via /login directly */
    if (!forcedLoginRoute && loginAttempts === 0 && Date.now() - started > 13000 && password) {
      forcedLoginRoute = true;
      const ret = encodeURIComponent(wantPath || '/Consumer/home');
      await page
        .goto(`https://apply.creditstrong.com/login?returnUrl=${ret}`, {
          waitUntil: 'domcontentloaded',
          timeout: 25000,
        })
        .catch(() => {});
      continue;
    }

    await sleep(450);
  }

  if (loginAttempts < 3 && (await isCreditStrongLoginOrExpired(page))) {
    await ensureCreditStrongSignedIn(page, { email, password, mailboxPassword, shouldStop, log });
  }
  return await isAuthenticatedShellMounted();
}

async function isVerifyEmailPopupOnPage(page) {
  if (!page) return false;
  const modalHit = await page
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
  if (modalHit) return true;
  const text = await pageText(page);
  return /please\s+verify\s+your\s+email(\s+address|\s+before|\s+to\s+continue)?|we\s+need\s+to\s+verify\s+your\s+email\s+address|an\s+email\s+verification\s+link\s+has\s+been\s+sent\s+to|please\s+click\s+on\s+the\s+link\s+in\s+the\s+message\s+to\s+verify|send\s+another\s+link/i.test(
    text
  );
}

async function settleApprovedEntryScreen(
  page,
  { email, password, mailboxPassword = '', shouldStop, log, onConsumerHomeSeen = null, onVerifyEmailGate = null }
) {
  await throwIfTroubleVerifyingRejection(page);

  /* If reopening a saved profile on about:blank, /login, or cold-booting /Consumer/*, wait for Angular boot + login if expired */
  if (!/\/Rloc\/(SelectProduct|checkout)/i.test(page.url() || '')) {
    const startTarget = /\/my-profile\/payment-method|accounts\/savings/i.test(page.url() || '')
      ? page.url()
      : 'https://apply.creditstrong.com/Consumer/home';
    await openAuthenticatedCreditStrongPage(page, startTarget, {
      email,
      password,
      mailboxPassword,
      shouldStop,
      log,
      timeoutMs: 32000,
      throwOnDeadProxy: true,
    });
  }

  let settleUntil = Date.now() + 9000;
  let loginTries = 0;
  let verifyGateAttempts = 0;
  while (Date.now() < settleUntil) {
    checkStop(shouldStop);
    if (loginTries < 2 && (await isCreditStrongLoginOrExpired(page))) {
      loginTries++;
      await ensureCreditStrongSignedIn(page, { email, password, mailboxPassword, shouldStop, log });
    }
    await dismissWelcome(page, log);
    if (onVerifyEmailGate && verifyGateAttempts < 2 && (await isVerifyEmailPopupOnPage(page))) {
      verifyGateAttempts++;
      const verifiedOk = await onVerifyEmailGate(page);
      if (!verifiedOk) return { planDisabled: false, verifyFailed: true };
      await dismissWelcome(page, log);
      settleUntil = Math.max(settleUntil, Date.now() + 7000);
      continue;
    }
    const url = page.url();
    const text = await pageText(page);
    await throwIfTroubleVerifyingRejection(page, text);
    if (/\/Consumer\/home/i.test(url)) {
      await onConsumerHomeSeen?.();
    }
    if (/\/my-profile\/payment-method|accounts\/savings/i.test(url)) return;
    if (/\/Consumer\/home/i.test(url)) {
      if (
        feeDeclinedText(text) ||
        (await isPaidPlanActiveOnHome(page, text)) ||
        (await feeIssueModalVisible(page))
      ) {
        return;
      }
    }
    if (/SelectProduct|\/checkout/i.test(url) && /select plan|\$99|debit card|start building my credit/i.test(text)) {
      return;
    }
    await sleep(500);
  }

  /*
   * On /Consumer/home when no payment-failed popup appeared:
   * Capture FICO score if already visible at top, then scroll down to the Revolv plan section.
   * If the plan is NOT Active, click "Continue to Application" so the application / card-adding fields open.
   */
  if (/\/Consumer\/home/i.test(page.url())) {
    await waitForBlockUiClear(page, 12000, shouldStop);
    await onConsumerHomeSeen?.();
    const homeBandTargets = [0, 220, 340, 200];
    for (let step = 0; step < homeBandTargets.length; step++) {
      checkStop(shouldStop);
      if (await isCreditStrongLoginOrExpired(page)) {
        await ensureCreditStrongSignedIn(page, { email, password, mailboxPassword, shouldStop, log });
      }
      await waitForBlockUiClear(page, 8000, shouldStop);
      await dismissWelcome(page, log);
      if (onVerifyEmailGate && verifyGateAttempts < 2 && (await isVerifyEmailPopupOnPage(page))) {
        verifyGateAttempts++;
        const verifiedOk = await onVerifyEmailGate(page);
        if (!verifiedOk) return { planDisabled: false, verifyFailed: true };
        await dismissWelcome(page, log);
        step = -1;
        continue;
      }
      if (step === 0) {
        await scrollToPageTop(page);
      } else {
        await focusHomeAccountsSection(page, { targetScrollY: homeBandTargets[step] });
        await sleep(400);
      }
      const text = await pageText(page);
      if (
        feeDeclinedText(text) ||
        (await isPaidPlanActiveOnHome(page, text)) ||
        (await feeIssueModalVisible(page)) ||
        (await page.getByTestId('rloc-loan-account.button.retry-payment').first().isVisible().catch(() => false))
      ) {
        return;
      }

      const continueBtn = await findContinueToApplicationButton(page);
      if (continueBtn) {
        const advanced = await continueFromHomeToApplication(page, {
          email,
          password,
          mailboxPassword,
          shouldStop,
          log,
          onVerifyEmailGate,
        });
        if (!advanced && onVerifyEmailGate && (await isVerifyEmailPopupOnPage(page))) {
          return { planDisabled: false, verifyFailed: true };
        }
        return;
      }

      await sleep(500);
    }

    /*
     * Final fallback if still on /Consumer/home with no Active plan, no modal, and no Continue to Application:
     * 1. Check whether /Consumer/home is completely blank under Score Factors (plan disabled automatically).
     * 2. Verify /Consumer/my-profile/payment-method has NO "Pay Activation Fee" button either.
     *    - If "Pay Activation Fee" IS visible there, stay on /my-profile/payment-method so replacement cards run.
     *    - If the homepage plan section was completely blank AND there is NO "Pay Activation Fee" button, return
     *      { planDisabled: true } so the bot does NOT try to pay again on this disabled account!
     */
    const afterScrollText = await pageText(page);
    if (
      /\/Consumer\/home/i.test(page.url()) &&
      !feeDeclinedText(afterScrollText) &&
      !(await isPaidPlanActiveOnHome(page, afterScrollText)) &&
      !(await feeIssueModalVisible(page))
    ) {
      const wasBlankDisabledOnHome = await isDisabledBlankPlanOnHome(page, afterScrollText);
      const pmUrl = 'https://apply.creditstrong.com/Consumer/my-profile/payment-method';
      await openAuthenticatedCreditStrongPage(page, pmUrl, {
        email,
        password,
        mailboxPassword,
        shouldStop,
        log,
        timeoutMs: 26000,
      });
      await dismissWelcome(page, log);
      const pmPayBtn = page
        .getByTestId('payment-method.button.pay-activation-fee')
        .or(page.getByRole('button', { name: /^pay activation fee$/i }))
        .first();
      if (await pmPayBtn.isVisible().catch(() => false)) {
        return { planDisabled: false };
      }

      if (wasBlankDisabledOnHome) {
        return { planDisabled: true };
      }

      log?.('Plan is not active on homepage. Opening application plan selection to reach card fields.');
      await page.goto('https://apply.creditstrong.com/Rloc/SelectProduct', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await sleep(1500);
      await ensureCreditStrongSignedIn(page, { email, password, mailboxPassword, shouldStop, log });
      await waitForBlockUiClear(page, 8000, shouldStop);
      await throwIfTroubleVerifyingRejection(page);
      await dismissWelcome(page, log);
    }
  }
  await throwIfTroubleVerifyingRejection(page);
  return { planDisabled: false };
}

/**
 * Select the $99 plan before any card, link a card, accept the terms,
 * and pay the activation fee. Uses configurable planCardTrials (default 5)
 * and failedPaymentTrials (default 2), with 0 meaning no trial.
 */
export async function completeApprovedCheckout(
  page,
  {
    firstName,
    lastName,
    email,
    password,
    mailboxPassword = '',
    addressLine1,
    city,
    state,
    zip,
    referredBy = '',
    existingFicoScore = '',
    planCardTrials = DEFAULT_PLAN_CARD_TRIALS,
    failedPaymentTrials = DEFAULT_FAILED_PAYMENT_TRIALS,
    workerId = 'W1',
    onFicoScore,
    onVerifyEmailGate = null,
    onLog,
    shouldStop,
  } = {}
) {
  const log = (line) => {
    console.log(line);
    onLog?.(line);
  };
  const name = `${firstName || ''} ${lastName || ''}`.replace(/\s+/g, ' ').trim();
  const triedRows = new Set();
  const planLimit = normalizeTrialLimit(planCardTrials, DEFAULT_PLAN_CARD_TRIALS);
  const failedLimit = normalizeTrialLimit(failedPaymentTrials, DEFAULT_FAILED_PAYMENT_TRIALS);

  let capturedFico = /^\d{3}$/.test(String(existingFicoScore || '').trim())
    ? String(existingFicoScore).trim()
    : '';

  const recordCapturedFico = (score, announce = true) => {
    const clean = String(score || '').trim();
    if (!/^\d{3}$/.test(clean)) return '';
    const n = Number(clean);
    if (n < 300 || n > 850) return '';
    const isNew = capturedFico !== clean;
    capturedFico = clean;
    if (isNew) {
      if (announce) log(`Captured approved account FICO score: ${clean}.`);
      try {
        onFicoScore?.(clean);
      } catch {
        /* ignore persistence callback error */
      }
    }
    return clean;
  };

  const ficoWatcher = attachFicoNetworkWatcher(page);
  const getNetworkFico = () => {
    const s = ficoWatcher.getScore();
    if (s) recordCapturedFico(s, false);
    return s || capturedFico;
  };

  const onMainFrameNav = (frame) => {
    if (frame === page.mainFrame() && /creditstrong\.com/i.test(frame.url() || '')) {
      installCanvasFicoSpy(page).catch(() => {});
    }
  };
  page.on('framenavigated', onMainFrameNav);
  await installCanvasFicoSpy(page);

  const harvestFicoIfAvailable = async (waitMs = 0) => {
    if (capturedFico) return capturedFico;
    const net = getNetworkFico();
    if (net) return recordCapturedFico(net, true);
    if (/\/Consumer\//i.test(page.url() || '')) {
      const dom = await readFicoScore(page, { waitMs, shouldStop, getNetworkFico });
      if (dom) return recordCapturedFico(dom, true);
    }
    return '';
  };

  const ensureApprovedFicoBeforeExit = async (outcomeObj) => {
    if (outcomeObj?.ficoScore) {
      recordCapturedFico(outcomeObj.ficoScore, false);
    }
    const isTerminalCheckoutDecision =
      outcomeObj?.result === 'paid' ||
      (outcomeObj?.result === 'not-paid' && Boolean(outcomeObj?.exhaustedTrials));
    if (
      !capturedFico &&
      !outcomeObj?.planDisabled &&
      outcomeObj?.result !== 'needs-verify' &&
      !shouldStop?.()
    ) {
      try {
        await harvestFicoIfAvailable(/\/Consumer\/home/i.test(page.url() || '') ? 5000 : 0);
        /* Only navigate away to /Consumer/home for FICO when checkout reached a final terminal outcome (never yank an unfinished /Rloc/checkout onto /Consumer/home) */
        if (
          !capturedFico &&
          isTerminalCheckoutDecision &&
          !shouldStop?.() &&
          /creditstrong\.com/i.test(page.url() || '') &&
          !/\/Consumer\/home/i.test(page.url() || '')
        ) {
          log('Checking Credit Strong dashboard for FICO score on this approved account…');
          const homeUrl = 'https://apply.creditstrong.com/Consumer/home';
          await openAuthenticatedCreditStrongPage(page, homeUrl, {
            email,
            password,
            mailboxPassword,
            shouldStop,
            log,
            timeoutMs: 28000,
          });
          if (/\/Consumer\/home/i.test(page.url() || '')) {
            await waitForBlockUiClear(page, 10000, shouldStop);
            await scrollToPageTop(page);
            const found = await readFicoScore(page, { waitMs: 6500, shouldStop, getNetworkFico });
            if (found) recordCapturedFico(found, true);
          }
        }
      } catch (ficoErr) {
        if (ficoErr?.code === 'STOPPED' || shouldStop?.()) throw ficoErr;
      }
    }
    return outcomeObj && typeof outcomeObj === 'object'
      ? { ...outcomeObj, ficoScore: outcomeObj.ficoScore || capturedFico || '' }
      : outcomeObj;
  };

  const runFailedPaymentRetries = (priorCount = 0, initialDeclinedCard = null) =>
    payReplacementCard(page, {
      name,
      email,
      password,
      addressLine1,
      city,
      state,
      zip,
      referredBy,
      workerId,
      shouldStop,
      log,
      getNetworkFico,
      maxAttempts: failedLimit,
      triedRows,
      priorTries: priorCount,
      initialDeclinedCard,
    });

  const runCheckoutFlow = async () => {
    const entryState = await settleApprovedEntryScreen(page, {
      email,
      password,
      mailboxPassword,
      shouldStop,
      log,
      onConsumerHomeSeen: () => harvestFicoIfAvailable(1800),
      onVerifyEmailGate,
    });
    await harvestFicoIfAvailable(0);

    if (entryState?.verifyFailed) {
      return {
        result: 'needs-verify',
        leaveOpen: false,
        note: 'Email was not verified yet. This profile stays saved so the next run opens the mailbox again.',
      };
    }

    if (entryState?.planDisabled) {
      log(
        'No active or pending plan on homepage and no Pay Activation Fee popup (plan was disabled automatically). Not trying to pay again — marking account as not paid and removing browser profile.'
      );
      return notPaid(
        'Plan was disabled automatically on Credit Strong (blank homepage, no Pay Activation Fee prompt). Account marked as not paid.',
        { exhaustedTrials: true, trialsRemaining: 0, planDisabled: true }
      );
    }

    const entryText = await pageText(page);
    await throwIfTroubleVerifyingRejection(page, entryText);
    if (/accounts\/savings/i.test(page.url()) || (await isPaidPlanActiveOnHome(page, entryText)) || feePaidSuccessText(entryText)) {
      log('Activation fee is already paid on this account. Completing the savings plan and referral steps.');
      return await completePaidAccount(page, shouldStop, log, { referredBy, email, name, getNetworkFico });
    }

    if (await feeChangeNeeded(page, shouldStop)) {
      return await runFailedPaymentRetries(0);
    }
    const deadline = Date.now() + 40000;
    let ready = false;
    let readyLoginTries = 0;
    let readyVerifyTries = 0;
    while (Date.now() < deadline && !ready) {
      checkStop(shouldStop);
      if (readyLoginTries < 2 && (await isCreditStrongLoginOrExpired(page))) {
        readyLoginTries++;
        await ensureCreditStrongSignedIn(page, { email, password, mailboxPassword, shouldStop, log });
      }
      await dismissWelcome(page, log);
      if (onVerifyEmailGate && readyVerifyTries < 2 && (await isVerifyEmailPopupOnPage(page))) {
        readyVerifyTries++;
        const verifiedOk = await onVerifyEmailGate(page);
        if (!verifiedOk) {
          return {
            result: 'needs-verify',
            leaveOpen: false,
            note: 'Email was not verified yet. This profile stays saved so the next run opens the mailbox again.',
          };
        }
        await dismissWelcome(page, log);
        continue;
      }
      if (await feeChangeNeeded(page, shouldStop)) {
        return await runFailedPaymentRetries(0);
      }
      const text = await pageText(page);
      await throwIfTroubleVerifyingRejection(page, text);
      if ((await isPaidPlanActiveOnHome(page, text)) || /accounts\/savings/i.test(page.url())) {
        return await completePaidAccount(page, shouldStop, log, { referredBy, email, name, getNetworkFico });
      }
      ready = /SelectProduct|\/checkout/i.test(page.url()) || /select plan|\$99|debit card|start building my credit/i.test(text);
      if (!ready) await sleep(800);
    }
    if (!ready) {
      const rescueReady = await tryClaudePageRescue(page, {
        goal: 'Dismiss any blocking popup/agreement or click Continue Application / Select Plan to reach the Credit Strong plan or payment checkout screen',
        log,
        shouldStop,
      });
      if (rescueReady.pageState === 'paid' || (await isPaidPlanActiveOnHome(page))) {
        return await completePaidAccount(page, shouldStop, log, { referredBy, email, name, getNetworkFico });
      }
      if (rescueReady.pageState === 'fee_declined' || (await feeChangeNeeded(page, shouldStop))) {
        return await runFailedPaymentRetries(0);
      }
      if (rescueReady.executedCount > 0) {
        await waitForBlockUiClear(page, 8000, shouldStop);
        await sleep(900);
        const textAfter = await pageText(page);
        if ((await isPaidPlanActiveOnHome(page, textAfter)) || /accounts\/savings/i.test(page.url())) {
          return await completePaidAccount(page, shouldStop, log, { referredBy, email, name, getNetworkFico });
        }
        if (await feeChangeNeeded(page, shouldStop)) {
          return await runFailedPaymentRetries(0);
        }
        ready =
          /SelectProduct|\/checkout/i.test(page.url()) ||
          /select plan|\$99|debit card|start building my credit/i.test(textAfter);
      }
    }
    if (!ready) {
      return {
        result: 'not-ready',
        leaveOpen: true,
        note: 'The plan and payment screen is not open yet. Record the next screens, then click Stop & save.',
      };
    }

    await dismissWelcome(page, log);
    const declinedAlready = /payment declined|issue processing your activation fee|retry payment/i.test(await pageText(page));
    if (declinedAlready) {
      log('The activation fee was declined. Opening payment settings to try replacement cards.');
      return await runFailedPaymentRetries(0);
    }
    const planAuth = { email, password, mailboxPassword, onVerifyEmailGate };
    log('Selecting the Revolv plan, then the $99 annual plan, before any card.');
    await selectRevolvPlan(page, shouldStop, log, planAuth);
    await selectAnnual99(page, shouldStop, log, planAuth);

    if (await feeChangeNeeded(page, shouldStop)) {
      return await runFailedPaymentRetries(0);
    }

    const tileState = await openDebitTile(page, shouldStop, log, {
      preferExistingLinkedCard: true,
      auth: planAuth,
    });
    if (tileState === 'already-paid') {
      return await completePaidAccount(page, shouldStop, log, { referredBy, email, name, getNetworkFico });
    }
    if (tileState === 'fee-replacement') {
      return await runFailedPaymentRetries(0);
    }

    if (tileState === 'already-linked') {
      const prelinkedLast4 = await readMaskedCardLast4OnPage(page);
      const prelinkedCardNumber =
        findCardNumberForAccount({ email, name, last4: prelinkedLast4 }) ||
        (prelinkedLast4 ? `****${prelinkedLast4}` : '');
      const prelinkedRowIndex = prelinkedCardNumber && !prelinkedCardNumber.startsWith('*')
        ? findCardRowIndexByNumber(prelinkedCardNumber)
        : -1;
      log('A debit card is already linked on the checkout page (card fields are hidden). Accepting terms and clicking Start Building My Credit.');
      await acceptTerms(page);
      const hadPrelinkedAlertBefore = await activationCannotCompleteVisible(page);
      const prelinkedStart = await clickStartBuilding(page, shouldStop);
      if (!prelinkedStart.lateDecline && prelinkedStart.started) {
        const fee = await feeOutcome(page, shouldStop, {
          hadActivationAlertBefore: hadPrelinkedAlertBefore,
          fromCheckout: true,
        });
        if (fee === 'paid') {
          if (prelinkedRowIndex >= 0) {
            recordCardOutcome(prelinkedRowIndex, {
              status: 'works',
              usedFor: email || name,
              replaceLinkedForSameUser: true,
            });
          }
          log('Activation fee paid with the previously linked card.');
          return await completePaidAccount(page, shouldStop, log, {
            referredBy,
            usedCardNumber: prelinkedCardNumber,
            email,
            name,
            getNetworkFico,
          });
        }
        if (fee === 'activation-blocked' || fee === 'plan-disabled') {
          log(
            fee === 'plan-disabled'
              ? 'Plan is disabled/blank on homepage with no Pay Activation Fee popup. Not trying to pay again — marking account as not paid and removing browser profile.'
              : 'Red alert ("We could not complete your activation. Please try again.") appeared. Marking account as not paid and closing browser.'
          );
          return notPaid(
            fee === 'plan-disabled'
              ? 'Plan was disabled automatically on Credit Strong (blank homepage, no Pay Activation Fee prompt). Account marked as not paid.'
              : 'We could not complete your activation. Account marked as not paid.',
            {
              exhaustedTrials: true,
              trialsRemaining: 0,
            }
          );
        }
        if (fee === 'fee-declined') {
          if (prelinkedRowIndex >= 0) {
            triedRows.add(prelinkedRowIndex);
            recordCardOutcome(prelinkedRowIndex, {
              status: 'fee declined',
              usedFor: email || name,
              replaceLinkedForSameUser: true,
            });
          }
          if (failedLimit <= 0) {
            log('Previously linked card declined the activation fee and failed-payment card trials is 0. Removing finished browser profile.');
            return notPaid('Activation payment failed (failed-payment trials set to 0). Account left as not paid.', {
              exhaustedTrials: true,
              trialsRemaining: 0,
            });
          }
          log(`Previously linked card declined the activation fee. Clicking Pay Activation Fee and trying up to ${failedLimit} card(s) from the sheet.`);
          return await runFailedPaymentRetries(
            0,
            prelinkedCardNumber
              ? { rowIndex: prelinkedRowIndex >= 0 ? prelinkedRowIndex : null, cardNumber: prelinkedCardNumber }
              : null
          );
        }
      }
      if (!(await debitFormInputsVisible(page)) && (await feeChangeNeeded(page, shouldStop))) {
        return await runFailedPaymentRetries(0);
      }
    }

    if (planLimit <= 0) {
      log('Plan page card trials is set to 0. Leaving account as not paid and removing finished browser profile.');
      return notPaid('Plan page card trials set to 0. Account left as not paid.', {
        exhaustedTrials: true,
        trialsRemaining: 0,
      });
    }

    if (
      !listOpenCards().length &&
      !hasBookedOpenCardsOutside(triedRows) &&
      !listCoolingCards({ excludeRows: triedRows }).some((c) => c.cooldownMsRemaining <= MAX_IN_BROWSER_CARD_COOLDOWN_WAIT_MS)
    ) {
      const coolingLeft = listCoolingCards({ excludeRows: triedRows }).length;
      log(
        coolingLeft > 0
          ? `Only long-cooldown working card(s) remain (${coolingLeft} cooling down; ${planLimit} plan-page trial(s) left). Saving profile to retry once cooldown finishes.`
          : `Payment cards sheet has no available card (${planLimit} plan-page trial(s) still left). Keeping profile saved for retry.`
      );
      return notPaid(`Payment cards sheet has no immediately ready card (${planLimit} trial(s) left). Profile kept for retry.`, {
        exhaustedTrials: false,
        trialsRemaining: planLimit,
      });
    }

    let cardsTried = 0;
    let planFormRecoveries = 0;
    while (cardsTried < planLimit) {
      checkStop(shouldStop);
      const loopTileState = await openDebitTile(page, shouldStop, log, { auth: planAuth });
      if (loopTileState === 'already-paid') {
        return await completePaidAccount(page, shouldStop, log, { referredBy, email, name, getNetworkFico });
      }
      if (loopTileState === 'fee-replacement' || loopTileState === 'already-linked') {
        if (loopTileState === 'already-linked' && (await isChangeDebitCardVisible(page))) {
          const openedInline = await tryInlineCheckoutCardChange(page, shouldStop, log);
          if (!openedInline) {
            return await runFailedPaymentRetries(cardsTried);
          }
        } else {
          return await runFailedPaymentRetries(cardsTried);
        }
      }

      const card = await acquireNextCard({ workerId, triedRows, shouldStop, log });
      if (!card) {
        const remaining = Math.max(1, planLimit - cardsTried);
        log(
          `No more unused cards available in sheet after ${cardsTried} attempt(s) (${remaining} plan-page trial(s) remaining). Keeping profile saved.`
        );
        return notPaid(`Ran out of available cards after ${cardsTried} attempt(s) (${remaining} trial(s) left). Profile kept for retry.`, {
          exhaustedTrials: false,
          trialsRemaining: remaining,
        });
      }

      try {
        triedRows.add(card.rowIndex);
        cardsTried++;
        const last4 = card.cardNumber.slice(-4);

        const hadErrorBefore = await authorizeErrorVisible(page);
        log(`Trying plan-page card ${cardsTried}/${planLimit} ending ${last4} for ${name}.`);
        try {
          await fillCard(page, { name, card, keepExistingName: cardsTried > 1, shouldStop, log });
          await clickLinkCard(page);
        } catch (cardStepErr) {
          if (cardStepErr?.code === 'STOPPED' || shouldStop?.()) throw cardStepErr;
          const msg = String(cardStepErr?.message || '');
          if (/could not enter all digits|missing digits|invalid card/i.test(msg)) {
            recordCardOutcome(card.rowIndex, { status: 'invalid card format', usedFor: email || name });
            card.release?.();
            cardsTried = Math.max(0, cardsTried - 1);
            log(`Card ending ${last4} could not be entered (${msg}). Marked invalid and trying the next card.`);
            await sleep(rand(400, 800));
            continue;
          }
          if (planFormRecoveries < 2) {
            planFormRecoveries++;
            triedRows.delete(card.rowIndex);
            cardsTried = Math.max(0, cardsTried - 1);
            card.release?.();
            log(`Checkout card form interrupted while entering card ending ${last4} (${msg}). Reopening form and retrying…`);
            await dismissWelcome(page, log);
            await confirmPaymentChangeWarningModal(page, shouldStop, log);
            await selectRevolvPlan(page, shouldStop, log, planAuth).catch(() => {});
            await selectAnnual99(page, shouldStop, log, planAuth).catch(() => {});
            await sleep(rand(500, 950));
            continue;
          }
          throw cardStepErr;
        }

        const outcome = await paymentOutcome(page, shouldStop, { hadErrorBefore, log });
        if (outcome === 'fields-broken') {
          log('Secure payment fields failed to load. Keeping profile saved so card trials can run next time.');
          return {
            result: 'fields-broken',
            leaveOpen: false,
            exhaustedTrials: false,
            trialsRemaining: Math.max(1, planLimit - (cardsTried - 1)),
            deleteProfile: false,
            note: 'Payment not completed. The secure card fields did not load.',
          };
        }

        if (outcome === 'declined') {
          recordCardOutcome(card.rowIndex, { status: 'not authorized', usedFor: email || name });
          card.release?.();
          if (cardsTried < planLimit) {
            log(`Card ending ${last4} was not authorized (${cardsTried}/${planLimit}). Keeping cardholder name and trying the next card.`);
            await sleep(rand(700, 1300));
            continue;
          }
          log(`Tried all ${planLimit} plan-page card(s) and none were authorized. Marking not paid and removing finished browser profile.`);
          return notPaid(`Tried ${planLimit} plan-page card(s); none were authorized. Account left as not paid.`, {
            exhaustedTrials: true,
            trialsRemaining: 0,
          });
        }

        if (outcome === 'linked') {
          await acceptTerms(page);
          const startRes = await clickStartBuilding(page, shouldStop);
          if (startRes.lateDecline) {
            recordCardOutcome(card.rowIndex, { status: 'not authorized', usedFor: email || name });
            card.release?.();
            if (cardsTried < planLimit) {
              log(`Card ending ${last4} was not authorized (${cardsTried}/${planLimit}). Keeping cardholder name and trying the next card.`);
              await sleep(rand(700, 1300));
              continue;
            }
            log(`Tried all ${planLimit} plan-page card(s) and none were authorized. Marking not paid and removing finished browser profile.`);
            return notPaid(`Tried ${planLimit} plan-page card(s); none were authorized. Account left as not paid.`, {
              exhaustedTrials: true,
              trialsRemaining: 0,
            });
          }

          recordCardOutcome(card.rowIndex, { status: 'linked', usedFor: email || name });
          const hadActivationAlertBefore = await activationCannotCompleteVisible(page);
          log(`Card ending ${last4} linked. Accepted terms and started the activation fee.`);
          const fee = await feeOutcome(page, shouldStop, {
            hadActivationAlertBefore,
            fromCheckout: true,
          });
          if (fee === 'paid') {
            recordCardOutcome(card.rowIndex, {
              status: 'works',
              usedFor: email || name,
              replaceLinkedForSameUser: true,
            });
            card.release?.();
            log(`Activation fee paid with card ending ${last4}. That card stays available for the next account.`);
            return await completePaidAccount(page, shouldStop, log, {
              referredBy,
              usedCardNumber: card.cardNumber,
              email,
              name,
              getNetworkFico,
            });
          }
          if (fee === 'activation-blocked' || fee === 'plan-disabled') {
            if (card.works || card.everWorked) {
              recordCardOutcome(card.rowIndex, { popTransientLinked: true });
            } else {
              recordCardOutcome(card.rowIndex, {
                status: 'fee declined',
                usedFor: email || name,
                replaceLinkedForSameUser: true,
              });
            }
            card.release?.();
            log(
              fee === 'plan-disabled'
                ? 'Plan is disabled/blank on homepage with no Pay Activation Fee popup. Stopping card trials, marking not paid, and removing browser profile.'
                : 'Red alert ("We could not complete your activation. Please try again.") appeared. Marking account as not paid and closing browser.'
            );
            return notPaid(
              fee === 'plan-disabled'
                ? 'Plan was disabled automatically on Credit Strong (blank homepage, no Pay Activation Fee prompt). Account marked as not paid.'
                : 'We could not complete your activation. Account marked as not paid.',
              {
                exhaustedTrials: true,
                trialsRemaining: 0,
              }
            );
          }
          if (fee === 'fee-declined') {
            recordCardOutcome(card.rowIndex, {
              status: 'fee declined',
              usedFor: email || name,
              replaceLinkedForSameUser: true,
            });
            card.release?.();
            if (failedLimit <= 0) {
              log(`Activation fee was declined for card ending ${last4}, and failed-payment card trials is 0. Removing finished browser profile.`);
              return notPaid('Activation fee declined (failed-payment trials set to 0). Account left as not paid.', {
                exhaustedTrials: true,
                trialsRemaining: 0,
              });
            }
            log(`Activation fee was declined for card ending ${last4}. Clicking Pay Activation Fee and trying up to ${failedLimit} more card(s).`);
            return await runFailedPaymentRetries(cardsTried, { rowIndex: card.rowIndex, cardNumber: card.cardNumber });
          }
          const rescueFee = await tryClaudePageRescue(page, {
            goal: 'Check whether the activation fee payment succeeded, was declined, or is blocked by a popup after clicking Start Building My Credit',
            log,
            shouldStop,
          });
          if (rescueFee.pageState === 'paid' || (await isPaidPlanActiveOnHome(page))) {
            recordCardOutcome(card.rowIndex, {
              status: 'works',
              usedFor: email || name,
              replaceLinkedForSameUser: true,
            });
            card.release?.();
            log(`Activation fee confirmed paid (Claude AI check) with card ending ${last4}.`);
            return await completePaidAccount(page, shouldStop, log, {
              referredBy,
              usedCardNumber: card.cardNumber,
              email,
              name,
              getNetworkFico,
            });
          }
          if (rescueFee.pageState === 'fee_declined' || (await feeChangeNeeded(page, shouldStop))) {
            recordCardOutcome(card.rowIndex, {
              status: 'fee declined',
              usedFor: email || name,
              replaceLinkedForSameUser: true,
            });
            card.release?.();
            if (failedLimit <= 0) {
              return notPaid('Activation fee declined (failed-payment trials set to 0). Account left as not paid.', {
                exhaustedTrials: true,
                trialsRemaining: 0,
              });
            }
            return await runFailedPaymentRetries(cardsTried, { rowIndex: card.rowIndex, cardNumber: card.cardNumber });
          }
          if (rescueFee.pageState === 'plan_disabled') {
            card.release?.();
            return notPaid('Plan was disabled automatically on Credit Strong. Account marked as not paid.', {
              exhaustedTrials: true,
              trialsRemaining: 0,
            });
          }
          log('Activation fee result was not a known screen. Keeping profile saved for inspection.');
          return {
            result: 'unknown',
            leaveOpen: true,
            exhaustedTrials: false,
            deleteProfile: false,
            note: 'The activation fee screen was not one we already know.',
          };
        }

        /* If card link timed out on the card form itself, treat as failed card attempt and continue up to planLimit tries */
        if (await debitFormInputsVisible(page)) {
          recordCardOutcome(card.rowIndex, { status: 'not authorized', usedFor: email || name });
          card.release?.();
          if (cardsTried < planLimit) {
            log(`Card ending ${last4} did not authorize (${cardsTried}/${planLimit}). Keeping cardholder name and trying next card.`);
            await sleep(rand(700, 1300));
            continue;
          }
          return notPaid(`Tried ${planLimit} plan-page card(s) without authorization. Account left as not paid.`, {
            exhaustedTrials: true,
            trialsRemaining: 0,
          });
        }

        const rescueLink = await tryClaudePageRescue(page, {
          goal: 'Check whether debit card linking succeeded or declined, or dismiss any blocking popup on the checkout screen',
          log,
          shouldStop,
        });
        if (rescueLink.pageState === 'card_declined' || (await authorizeErrorVisible(page))) {
          recordCardOutcome(card.rowIndex, { status: 'not authorized', usedFor: email || name });
          card.release?.();
          if (cardsTried < planLimit) {
            log(`Card ending ${last4} did not authorize (${cardsTried}/${planLimit}, Claude AI check). Trying next card.`);
            await sleep(rand(700, 1300));
            continue;
          }
          return notPaid(`Tried ${planLimit} plan-page card(s) without authorization. Account left as not paid.`, {
            exhaustedTrials: true,
            trialsRemaining: 0,
          });
        }

        log(`Card ending ${last4} did not confirm on an unknown screen. Keeping profile saved.`);
        return {
          result: 'unknown',
          leaveOpen: true,
          exhaustedTrials: false,
          deleteProfile: false,
          note: 'The card result was not one of the known screens.',
        };
      } finally {
        card.release?.();
      }
    }

    log(`Tried all ${cardsTried} card(s); none completed payment. Removing finished browser profile.`);
    return notPaid(`Tried ${cardsTried} card(s); account left as not paid.`, {
      exhaustedTrials: true,
      trialsRemaining: 0,
    });
  };

  try {
    const flowOutcome = await runCheckoutFlow();
    if (flowOutcome?.result === 'not-approved') {
      return { ...flowOutcome, ficoScore: flowOutcome.ficoScore || capturedFico || '' };
    }
    return await ensureApprovedFicoBeforeExit(flowOutcome);
  } catch (err) {
    if (err.code === 'STOPPED' || shouldStop?.()) throw err.code === 'STOPPED' ? err : stoppedError();
    const rejectionHit =
      err?.code === 'NOT_APPROVED_REJECTION'
        ? { label: err.rejectionLabel || 'Trouble verifying info', url: err.pageUrl || '' }
        : await detectTroubleVerifyingRejection(page);
    if (rejectionHit) {
      log(
        `Credit Strong showed "${rejectionHit.label}" on this account. Marking as not approved and closing & removing browser profile.`
      );
      return {
        result: 'not-approved',
        leaveOpen: false,
        exhaustedTrials: true,
        trialsRemaining: 0,
        deleteProfile: true,
        ficoScore: capturedFico || '',
        note: `${rejectionHit.label}. Account marked as not approved.`,
      };
    }
    log(err.message || 'Payment step did not finish. Keeping profile saved to retry remaining trials.');
    return await ensureApprovedFicoBeforeExit({
      result: 'error',
      leaveOpen: true,
      exhaustedTrials: false,
      deleteProfile: false,
      note: err.message || 'Payment step needs retry.',
    });
  } finally {
    try {
      page.off('framenavigated', onMainFrameNav);
    } catch {
      /* ignore */
    }
    ficoWatcher.dispose();
  }
}
