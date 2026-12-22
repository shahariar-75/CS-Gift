import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { activateTabIfHidden, browserLabel, deleteAutomationProfile, isBrowserHome, launchBrowser, pickAutomationPage } from './browser.js';
import {
  setRow,
  normalizeSignupData,
  formatDateOfBirthForUsForm,
  dateOfBirthMaskDigits,
  phoneDigitsForUsForm,
  claimReferralLink,
  extractReferralUrl,
  releaseReferralLink,
  ineligibleSignupState,
  replaceOrClearDeadSignupEmail,
  rowReuseBlockReason,
} from './sheetstore.js';
import { clickAddressNext, clickConfirm, fillOptionalAddressFields, formatAddressQuery, pickAddressSuggestion, throwIfBlockedPage } from './address-fields.js';
import { resolveDataPath } from './paths.js';
import { stamp, ensureDir, sleep, rand, readJson, writeJson } from './util.js';
import { hoverLocator, pauseAfterLoad, pauseBetweenSteps, typeLikeHuman } from './human.js';
import { tryClaudePageRescue } from './ai-helper.js';
import { formatPaidOutcome, writeHtmlReport } from './report.js';
import { loadSecrets } from './vault.js';
import { prepareExtendRecorder } from './recorder.js';
import { mailboxCredentials, parseEmailWithPassword, pollForVerification } from './firstmail.js';
import { isCreditStrongEmailGateOnPage, isMailComAddress, nudgeVerificationSend, verifyCreditStrongEmail } from './mailcom.js';
import {
  checkImapMailboxLive,
  getDirectImapLabel,
  isDirectImapAddress,
  verifyCreditStrongEmailViaImap,
} from './rambler.js';

function isAutoVerifyMailboxAddress(email) {
  return isMailComAddress(email) || isDirectImapAddress(email);
}

async function verifyApprovedMailboxEmail(context, opts = {}) {
  if (isDirectImapAddress(opts.email)) {
    return verifyCreditStrongEmailViaImap(context, opts);
  }
  return verifyCreditStrongEmail(context, opts);
}
import {
  completeApprovedCheckout,
  detectTroubleVerifyingRejection,
  dismissWelcome,
  ensureCreditStrongSignedIn,
  isCreditStrongLoginOrExpired,
  openAuthenticatedCreditStrongPage,
} from './checkout.js';

const CHALLENGE_FRAMES = [
  'iframe[src*="recaptcha/api2/anchor"]:not([src*="size=invisible"])',
  'iframe[src*="recaptcha/enterprise/anchor"]:not([src*="size=invisible"])',
  'iframe[src*="recaptcha/api2/bframe"]',
  'iframe[src*="hcaptcha.com"]',
  'iframe[src*="challenges.cloudflare.com"]',
  'iframe[src*="arkoselabs"]',
  'iframe[src*="funcaptcha"]',
].join(',');

/** Replace {{tokens}} in data values: {{ts}}, {{rand}}, {{date}} */
function expand(value) {
  if (typeof value !== 'string') return value;
  const ts = Date.now().toString();
  return value
    .replace(/\{\{ts\}\}/g, ts)
    .replace(/\{\{rand\}\}/g, () => Math.random().toString(36).slice(2, 8))
    .replace(/\{\{date\}\}/g, new Date().toISOString().slice(0, 10));
}

/** Values written into the live form — never paste mailbox passwords into the email field. */
function valueForVar(varName, data) {
  const raw = data[varName];
  if (varName === 'email') {
    return expand(parseEmailWithPassword(String(raw ?? '')).email);
  }
  if (varName === 'dateOfBirth') {
    return expand(formatDateOfBirthForUsForm(raw));
  }
  if (varName === 'addressLine1') {
    return expand(formatAddressQuery(data));
  }
  if (varName === 'phone') {
    return phoneDigitsForUsForm(raw);
  }
  return expand(raw);
}

function frameFor(page, frameUrl) {
  if (!frameUrl) return page.mainFrame();
  let want;
  try {
    want = new URL(frameUrl);
  } catch {
    return null;
  }
  return (
    page.frames().find((f) => {
      try {
        const u = new URL(f.url());
        return u.host === want.host && u.pathname === want.pathname;
      } catch {
        return false;
      }
    }) || null
  );
}

function buildLocator(root, s) {
  switch (s.by) {
    case 'testid':
      return root.getByTestId(s.value);
    case 'css':
      return root.locator(s.value);
    case 'xpath':
      return root.locator(`xpath=${s.value}`);
    case 'role':
      return root.getByRole(s.role, { name: s.name, exact: true });
    case 'label':
      return root.getByLabel(s.value, { exact: true });
    case 'placeholder':
      return root.getByPlaceholder(s.value, { exact: true });
    case 'text':
      return root.getByText(s.value, { exact: true });
    default:
      return null;
  }
}

function normalizeOutcomeText(text) {
  return String(text || '').toLowerCase().replace(/[\u2018\u2019\u02bc`]/g, "'");
}

function matchOutcome(url, outcomes, bodyText = '') {
  const u = String(url || '');
  const uLower = u.toLowerCase();
  if (outcomes && u) {
    for (const rule of outcomes.failure || []) {
      if (rule.urlIncludes && uLower.includes(String(rule.urlIncludes).toLowerCase())) {
        return { outcome: 'failure', label: rule.label || 'Account creation failed' };
      }
    }
  }
  if (/\/Rloc\/TroubleVerifyingInfo(\/|$|\?|#)/i.test(u)) {
    return { outcome: 'failure', label: 'Trouble verifying info' };
  }
  if (/\/Rloc\/TroubleVerifying\w*(\/|$|\?|#)/i.test(u)) {
    return { outcome: 'failure', label: 'Trouble verifying identity' };
  }
  if (/\/Rloc\/VerificationFailed(\/|$|\?|#)/i.test(u)) {
    return { outcome: 'failure', label: 'Identity verification failed' };
  }
  if (/apply\.creditstrong\.com/i.test(u) && bodyText) {
    const normText = normalizeOutcomeText(bodyText);
    if (normText.includes("having trouble verifying your info") || normText.includes("trouble verifying your info")) {
      return { outcome: 'failure', label: 'Trouble verifying info' };
    }
    if (normText.includes("having trouble verifying your identity") || normText.includes("trouble verifying your identity")) {
      return { outcome: 'failure', label: 'Trouble verifying identity' };
    }
  }
  if (outcomes && u) {
    for (const rule of outcomes.success || []) {
      if (rule.urlIncludes && uLower.includes(String(rule.urlIncludes).toLowerCase())) {
        return { outcome: 'success', label: rule.label || 'Account created' };
      }
    }
  }
  return null;
}

function isApprovedContinuation(url, bodyText = '') {
  const u = String(url || '');
  if (/apply\.creditstrong\.com\/Consumer\/(home|my-profile)(\/|$|\?|#)/i.test(u)) {
    if (/maintenance|\/login/i.test(u)) return false;
    return true;
  }
  if (!/apply\.creditstrong\.com\/Rloc\//i.test(u)) return false;
  if (/\/Rloc\/(VerificationFailed|TroubleVerifying\w*)(\/|$|\?|#)/i.test(u)) return false;
  if (/\/Rloc\/(VerifyInfo|VerifyingEligibility|Welcome|DoB|MobilePhone|Address|Password|PasswordSecuring|PasswordSecure|Identity)(\/|$|\?|#)/i.test(u)) return false;
  if (/maintenance|\/login/i.test(u)) return false;
  if (bodyText) {
    const normText = normalizeOutcomeText(bodyText);
    if (
      normText.includes('trouble verifying your info') ||
      normText.includes('trouble verifying your identity') ||
      normText.includes('temporarily down for maintenance') ||
      normText.includes("we'll be right back")
    ) {
      return false;
    }
  }
  return true;
}
function isVerifyingScreen(url, text) {
  const blob = `${url || ''}\n${text || ''}`.toLowerCase();
  return (
    blob.includes('/rloc/verifyingeligibility') ||
    blob.includes('verifying eligibility') ||
    blob.includes('verifying your eligibility')
  );
}

/** Stay on the eligibility spinner until a real result page replaces it. */
async function waitForDecision(page, outcomes, shouldStop) {
  const deadline = Date.now() + 4 * 60 * 1000;
  let lastLog = 0;
  while (Date.now() < deadline) {
    if (shouldStop?.()) {
      const err = new Error('Stopped by user.');
      err.code = 'STOPPED';
      throw err;
    }
    await throwIfBlockedPage(page);
    const url = page.url();
    const text = await page.locator('body').innerText({ timeout: 1500 }).catch(() => '');
    const verdict = matchOutcome(url, outcomes, text);
    if (verdict) return verdict;
    if (!isVerifyingScreen(url, text)) {
      console.log(`   Left the eligibility check on ${url}. That is not marked not approved unless it is one of the known rejection screens.`);
      return null;
    }
    if (Date.now() - lastLog > 15000) {
      console.log('   Still verifying eligibility. Waiting for the result screen.');
      lastLog = Date.now();
    }
    await sleep(1000);
  }
  console.log('   Eligibility check is still on screen after waiting. Not marking the row not approved.');
  return null;
}

/** A referral link redirects. That abort is the page opening, not a failed load. */
async function openLandingPage(page, url, shouldStop) {
  const landed = () => /creditstrong\.com/i.test(page.url() || '');
  const ready = async () => {
    const state = await page.evaluate(() => document.readyState).catch(() => '');
    return state === 'interactive' || state === 'complete';
  };
  if (!landed()) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch (err) {
      const interrupted = /ERR_ABORTED|interrupted by another navigation|frame was detached/i.test(String(err.message || ''));
      if (!interrupted) throw err;
      console.log('Landing page redirected while opening. Waiting until it finishes loading.');
    }
  }
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (shouldStop?.()) {
      const stop = new Error('Stopped by user.');
      stop.code = 'STOPPED';
      throw stop;
    }
    if (landed() && (await ready())) return;
    await sleep(500);
  }
  if (landed()) return;
  throw new Error(`Landing page did not finish loading. Now at ${page.url() || 'a blank page'}.`);
}

/** Try each recorded selector in order until exactly one (visible) element matches. */
async function locate(page, step, { timeout = 20000, allowHidden = false } = {}) {
  const deadline = Date.now() + timeout;
  let polls = 0;
  while (Date.now() < deadline) {
    let curUrl = '';
    try {
      curUrl = page.url() || '';
    } catch {
      /* detached */
    }
    if (/\/maintenance(\/|$|\?|#)/i.test(curUrl) || polls % 4 === 3) {
      await throwIfBlockedPage(page);
    }
    polls++;
    const root = frameFor(page, step.frameUrl);
    if (root) {
      for (const s of step.target.selectors) {
        try {
          const loc = buildLocator(root, s);
          if (!loc) continue;
          const n = await loc.count();
          if (n === 0) continue;
          if (n === 1) {
            if (allowHidden || (await loc.isVisible())) return { loc, used: s };
            continue;
          }
          const visible = [];
          for (let i = 0; i < Math.min(n, 15); i++) if (await loc.nth(i).isVisible()) visible.push(loc.nth(i));
          if (visible.length === 1) return { loc: visible[0], used: s };
        } catch {
          /* bad selector for this page; try next */
        }
      }
    }
    await sleep(400);
  }
  await throwIfBlockedPage(page);
  throw new Error(`Element not found: ${step.target.desc}`);
}

/** Move the mouse onto the element, with a short pause before the click. */
async function humanPoint(page, loc) {
  return hoverLocator(page, loc);
}

/** The SSN-already-used dialog can appear a moment after Next. */
async function watchForBlockedPage(page) {
  const deadline = Date.now() + 1800;
  for (;;) {
    await throwIfBlockedPage(page);
    if (Date.now() >= deadline) return;
    await sleep(400);
  }
}

async function tryFirstmailVerification(page, step, data, { stepTimeout }) {
  const { email, password } = mailboxCredentials(data);
  if (!email || !password) {
    console.log('FirstMail: put mailbox login in the email column as user@domain.com:password');
    return false;
  }
  console.log(`FirstMail: polling inbox for ${email}…`);
  const v = await pollForVerification(
    { email, password },
    {
      since: Date.now() - 60_000,
      timeoutMs: Number(process.env.FIRSTMAIL_POLL_TIMEOUT_MS || 180_000),
      senderIncludes: step.emailFrom || process.env.FIRSTMAIL_SENDER_FILTER,
      subjectIncludes: step.emailSubject || process.env.FIRSTMAIL_SUBJECT_FILTER,
    }
  );
  if (v.link && (step.emailVerificationMode === 'link' || (step.type !== 'fill' && !v.code))) {
    console.log(`FirstMail: opening verification link`);
    await page.goto(v.link, { waitUntil: 'domcontentloaded' });
    return true;
  }
  if (v.code && step.type === 'fill') {
    const { loc, used } = await locate(page, step, { timeout: stepTimeout });
    const pos = await humanPoint(page, loc);
    await loc.click({ position: pos });
    await typeLikeHuman(loc, v.code, { exact: true });
    step._filledBy = used;
    return true;
  }
  if (v.link) {
    await page.goto(v.link, { waitUntil: 'domcontentloaded' });
    return true;
  }
  return false;
}

export async function run({
  flowPath,
  dataPath,
  secretsPath,
  submit = false,
  headless = false,
  reportsDir = resolveDataPath('reports'),
  stepTimeout = 20000,
  extendOnUnknown = true,
  data: sheetData,
  sheetContext,
  onLog,
  profileAttempt = 0,
  browser: browserChoice = 'ixbrowser',
  planCardTrials = 5,
  failedPaymentTrials = 2,
  workerId = 'W1',
  unattended = false,
  shouldStop,
  onInterrupt,
}) {
  const flow = readJson(flowPath);
  /* Sheet runs must NEVER preload testdata/creditstrong.json fallback values */
  let data = !sheetContext && dataPath && fs.existsSync(dataPath) ? readJson(dataPath) : {};
  if (!sheetContext && !secretsPath) {
    const candidates = [dataPath && dataPath.replace(/(\.example)?\.json$/i, '.secrets.enc'), path.join('testdata', `${flow.name}.secrets.enc`)];
    secretsPath = candidates.find((c) => c && fs.existsSync(c));
  }
  if (!sheetContext && secretsPath && fs.existsSync(secretsPath)) {
    const secrets = await loadSecrets(secretsPath);
    data = { ...data, ...secrets };
    console.log(`Loaded ${Object.keys(secrets).length} encrypted value(s) from ${secretsPath}`);
  }
  if (sheetData && typeof sheetData === 'object') {
    let n = 0;
    for (const [k, v] of Object.entries(sheetData)) {
      if (v != null && String(v).trim() !== '') {
        data[k] = v;
        n++;
      }
    }
    if (n) console.log(`Using ${n} value(s) from the dashboard sheet`);
  }
  data = normalizeSignupData(data);
  data._profileAttempt = profileAttempt;
  if (profileAttempt > 0 || sheetData?._rotateProxy) {
    data._rotateProxy = true;
    data._prevProxy = String(sheetData?._prevProxy || data.proxy || '');
    data.proxy = '';
    if (!sheetData?._keepSavedProfileOnProxyRotate) {
      data.ixProfileId = '';
    }
  }
  if (sheetContext && !String(parseEmailWithPassword(data.email).email || '').includes('@')) {
    throw new Error('Signup row email is invalid after normalize — use user@domain.com:password in the sheet.');
  }
  const outDir = path.resolve(reportsDir, `${flow.name}-${stamp()}`);
  ensureDir(outDir);

  let browser;
  let ixCreated = false;
  let keepProfile = false;
  let ixProfileId;
  let browserMode = browserChoice === 'mostlogin' ? 'mostlogin' : 'ixbrowser';
  let runFailed = false;
  let stepFailed = false;
  let accountRegisteredOnSite = Boolean(sheetData?._accountRegisteredOnSite);

  const paymentState = String(data.paymentStatus || '').trim().toLowerCase();
  const statusState = String(data.status || '').trim().toLowerCase();
  const recoverablePayState =
    paymentState === 'needs payment' ||
    paymentState === 'payment failed' ||
    paymentState === 'fee declined' ||
    paymentState === 'linked';
  const hasSavedProfile = Boolean(String(data.ixProfileId || '').trim());
  const isInFlightApprovedRetry = Boolean(sheetData?._resumeApprovedRetry && String(data.password || '').trim());
  const canSignIntoSavedAccount = hasSavedProfile || isInFlightApprovedRetry;
  const emailAlreadyVerified =
    String(data.emailVerified || '').trim().toLowerCase() === 'yes' || recoverablePayState;
  const resumePayment =
    canSignIntoSavedAccount &&
    (recoverablePayState ||
      (emailAlreadyVerified && (paymentState === 'needs verify' || (statusState === 'approved' && !paymentState))));
  const resumeVerify =
    canSignIntoSavedAccount &&
    !resumePayment &&
    (paymentState === 'needs verify' || (statusState === 'approved' && !paymentState));
  const resumeAccount = resumeVerify || resumePayment;

  /* Hard guard: never run the new-account signup flow on any previously approved, rejected, pending, or processed row */
  if (sheetContext && !resumeAccount) {
    const reuseBlock = rowReuseBlockReason(sheetData || data);
    if (reuseBlock) {
      throw new Error(`Blocked previous/used row from running new signup: ${reuseBlock}`);
    }
  }

  /* Pre-launch IMAP live check for standalone / single-row runs when not already verified by dashboard worker loop */
  if (!resumeAccount && !sheetData?._imapLiveVerified && profileAttempt === 0) {
    const preflightMailbox = mailboxCredentials(data);
    if (isDirectImapAddress(preflightMailbox.email)) {
      const providerLabel = getDirectImapLabel(preflightMailbox.email);
      const checkMsg = `Checking ${providerLabel} live status for <${preflightMailbox.email}> before launching browser…`;
      console.log(checkMsg);
      onLog?.(checkMsg);
      const live = await checkImapMailboxLive({
        email: preflightMailbox.email,
        password: preflightMailbox.password,
      });
      if (!live.ok) {
        throw new Error(
          `Email <${preflightMailbox.email}> failed ${providerLabel} live check before signup (${live.reason}). Browser was not launched so SSN stays unused.`
        );
      }
      const okMsg = `${providerLabel} live check OK for <${preflightMailbox.email}>.`;
      console.log(okMsg);
      onLog?.(okMsg);
    }
  }

  let referredBy = '';
  let refClaim = null;
  if (resumeAccount) {
    referredBy = extractReferralUrl(data.referredBy || '');
  } else {
    refClaim = claimReferralLink({
      workerId,
      reserve: true,
      preferredUrl: String(sheetData?._claimedReferredBy || ''),
    });
    referredBy = refClaim.url;
    if (profileAttempt === 0) {
      if (referredBy) {
        const refMsg = `Using paid account referral link (${refClaim.paidUses}/${refClaim.maxUses} paid accounts created with this code so far).`;
        console.log(refMsg);
        onLog?.(refMsg);
      } else {
        const directMsg = 'No paid account referral link with open slots (< 3 paid accounts) is available. Opening Credit Strong directly.';
        console.log(directMsg);
        onLog?.(directMsg);
      }
    }
  }
  let handingOffMaintenance = false;
  try {
    if (!resumeAccount && ineligibleSignupState(data.state)) {
      const blocked = new Error('Residents of Vermont and Wisconsin are not eligible for a Credit Strong account.');
      blocked.code = 'STATE_INELIGIBLE';
      throw blocked;
    }
    const session = await launchBrowser({
      headless,
      bypassCSP: extendOnUnknown && !headless,
      data,
      sheetContext,
      startUrl: resumeAccount ? undefined : referredBy || flow.startUrl,
      browser: browserMode,
      reuseProfile: resumeAccount,
      onLog,
    });
    browser = session.browser;
    const context = session.context;
    ixCreated = !!session.ixCreated;
    ixProfileId = session.ixProfileId;
    onInterrupt?.(() => browser?.close({ deleteProfile: false }).catch(() => {}));
    if (shouldStop?.()) {
      const err = new Error('Stopped by user.');
      err.code = 'STOPPED';
      throw err;
    }
    browserMode = session.browserMode === 'mostlogin' ? 'mostlogin' : 'ixbrowser';
    const browserName = browserLabel(browserMode);

    if (sheetContext && ixProfileId) {
      setRow(sheetContext.sheetId, sheetContext.rowIndex, { ixProfileId: String(ixProfileId) });
    }

  const extendRec = !headless ? await prepareExtendRecorder(context, { name: flow.name }) : null;
  await context.tracing.start({ screenshots: true, snapshots: true });

  // ---- human-in-the-loop pause ----
  let continueResolver = null;
  await context.exposeBinding('__sfbotContinue', () => continueResolver && continueResolver()).catch(() => {});
  for (const existingPage of context.pages()) {
    await existingPage.evaluate(() => document.getElementById('__sfbot_banner')?.remove()).catch(() => {});
  }
  const banner = (msg) => {
    let h = document.getElementById('__sfbot_banner');
    if (h) h.remove();
    h = document.createElement('div');
    h.id = '__sfbot_banner';
    h.style.cssText =
      'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#111827;color:#fff;' +
      'font:14px system-ui,sans-serif;padding:12px 16px;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.35);display:flex;gap:12px;align-items:center';
    const s = document.createElement('span');
    s.textContent = '🙋 ' + msg;
    const b = document.createElement('button');
    b.textContent = 'Continue ▶';
    b.style.cssText = 'background:#22c55e;color:#04210f;border:0;border-radius:6px;padding:6px 12px;font-weight:600;cursor:pointer';
    b.onclick = () => {
      h.remove();
      window.__sfbotContinue && window.__sfbotContinue();
    };
    h.append(s, b);
    document.documentElement.appendChild(h);
  };

  async function waitForHuman(page, msg, { force = false } = {}) {
    if (shouldStop?.()) {
      const err = new Error('Stopped by user.');
      err.code = 'STOPPED';
      throw err;
    }
    if ((headless || unattended) && !force) {
      const err = new Error(msg);
      err.code = 'NEEDS_HUMAN';
      throw err;
    }
    console.log(`\n🙋 ${msg}\n   → Do it in the browser, then click "Continue ▶" in the page (or press Enter here).`);
    const show = () => page.evaluate(banner, msg).catch(() => {});
    page.on('load', show);
    await show();
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        rl.close();
        continueResolver = null;
        fn();
      };
      continueResolver = () => finish(resolve);
      const timer = setInterval(() => {
        if (shouldStop?.()) {
          const err = new Error('Stopped by user.');
          err.code = 'STOPPED';
          finish(() => reject(err));
        }
      }, 300);
      rl.once('line', () => finish(resolve));
    });
    page.off('load', show);
    await page.evaluate(() => document.getElementById('__sfbot_banner')?.remove()).catch(() => {});
  }

  async function challengeGate(page) {
    const visible = await page.locator(CHALLENGE_FRAMES).first().isVisible().catch(() => false);
    if (visible) await waitForHuman(page, 'Verification challenge on the page. Please complete it yourself.');
  }

  // ---- run ----
  const results = [];
  let page = await pickAutomationPage(context);
  const pages = [page];
  context.on('page', (p) => {
    pages.push(p);
    p.waitForLoadState('domcontentloaded')
      .catch(() => {})
      .then(async () => {
        try {
          if (!isBrowserHome(p.url())) await activateTabIfHidden(p);
        } catch {
          /* tab already closed */
        }
      });
  });
  let stoppedBeforeFinal = false;
  let failed = false;

  if (resumePayment) {
    console.log('This account is already approved. Opening its saved browser to enter the card.');
    onLog?.('This account is already approved. Opening its saved browser to enter the card.');
  } else if (resumeVerify) {
    console.log('This account is already approved. Opening its saved browser to verify the email.');
    onLog?.('This account is already approved. Opening its saved browser to verify the email.');
  }

  for (const [i, step] of flow.steps.entries()) {
    if (resumeAccount) break;
    if (shouldStop?.()) {
      const err = new Error('Stopped by user.');
      err.code = 'STOPPED';
      throw err;
    }
    const label = `${String(i).padStart(3)} ${step.type.padEnd(10)} ${step.target?.desc || step.url || ''}`;
    if (step.final && !submit) {
      console.log(`⏸  Stopping before final step (${step.target?.desc}). Re-run with --submit to complete it.`);
      results.push({ i, type: step.type, desc: step.target?.desc, status: 'skipped (final)' });
      stoppedBeforeFinal = true;
      break;
    }
    page = pages[step.pageIndex || 0] || page;
    let onHome = false;
    try {
      onHome = isBrowserHome(page.url());
    } catch {
      onHome = true;
    }
    if (onHome) {
      const real = [...pages].reverse().find((p) => {
        try {
          return !isBrowserHome(p.url());
        } catch {
          return false;
        }
      });
      if (real) page = real;
    }
    await page.bringToFront().catch(() => {});
    const started = Date.now();
    const r = { i, type: step.type, desc: step.target?.desc || step.url, status: 'ok' };
    let stepFillValue = '';
    try {
      if (step.type !== 'goto' && step.type !== 'waitForUrl') await challengeGate(page);
      await throwIfBlockedPage(page);

      let value = step.var !== undefined ? valueForVar(step.var, data) : undefined;
      if (step.type === 'fill') {
        if (step.var === 'dateOfBirth') stepFillValue = String(dateOfBirthMaskDigits(data.dateOfBirth ?? value) || '');
        else if (step.var === 'phone') stepFillValue = String(phoneDigitsForUsForm(data.phone ?? value) || '');
        else stepFillValue = String(value ?? '');
      }
      const needsHuman =
        step.manual || ((step.type === 'fill' || (step.type === 'select' && step.var)) && (value === undefined || value === ''));

      let handled = false;
      if (step.emailVerification && (step.type === 'fill' || step.type === 'click')) {
        try {
          handled = await tryFirstmailVerification(page, step, data, { stepTimeout });
        } catch (err) {
          console.log(`FirstMail: ${err.message}`);
        }
        if (handled) {
          r.status = 'firstmail';
          if (step._filledBy) r.selector = step._filledBy;
        }
      }

      if (!handled && needsHuman && step.type !== 'goto') {
        await waitForHuman(page, step.note || `Please fill ${step.target.desc} yourself.`);
        r.status = 'manual';
      } else if (!handled) {
        switch (step.type) {
          case 'goto': {
            const openReferral = referredBy && /^https?:\/\/(www\.)?creditstrong\.com\/?$/i.test(step.url);
            if (openReferral) console.log('Starting this account from the last paid account’s referral link.');
            await openLandingPage(page, openReferral ? referredBy : step.url, shouldStop);
            await page.bringToFront().catch(() => {});
            await pauseAfterLoad(page);
            await throwIfBlockedPage(page);
            break;
          }
          case 'waitForUrl': {
            const norm = (u) => {
              const x = new URL(u);
              return x.host + x.pathname.replace(/\/[0-9a-f-]{6,}(?=\/|$)/gi, '/*').replace(/\/$/, '');
            };
            await page
              .waitForURL(
                (u) =>
                  norm(u.href) === norm(step.url) ||
                  /\/maintenance(\/|$|\?|#)/i.test(u.href) ||
                  /\/Rloc\/(VerificationFailed|TroubleVerifying\w*)(\/|$|\?|#)/i.test(u.href),
                { timeout: 30000, waitUntil: 'domcontentloaded' }
              )
              .catch(() => {
                r.status = 'warn';
                r.note = `URL did not become ${step.url} (now ${page.url()})`;
              });
            await pauseAfterLoad(page);
            await throwIfBlockedPage(page);
            break;
          }
          case 'popup':
            await sleep(rand(700, 1600));
            break;
          case 'fill': {
            const { loc, used } = await locate(page, step, { timeout: stepTimeout });
            r.selector = used;
            const pos = await humanPoint(page, loc);
            await sleep(rand(80, 280));
            await loc.click({ position: pos });
            const exactField = ['dateOfBirth', 'addressLine1', 'email', 'ssn', 'password', 'zip', 'phone'].includes(step.var);
            if (['date', 'month', 'week', 'time', 'datetime-local'].includes(step.target.inputType)) {
              await sleep(rand(120, 360));
              await loc.fill(String(value));
            } else if (step.var === 'dateOfBirth') {
              const digits = dateOfBirthMaskDigits(data.dateOfBirth ?? value);
              await typeLikeHuman(loc, digits, { exact: true });
            } else if (step.var === 'phone') {
              await typeLikeHuman(loc, phoneDigitsForUsForm(data.phone ?? value), { exact: true });
            } else {
              await typeLikeHuman(loc, value, { exact: exactField });
            }
            if (step.var === 'addressLine1') {
              await sleep(rand(400, 1100));
              const picked = await pickAddressSuggestion(page, loc, data);
              if (picked) console.log(`   Address suggestion: ${picked}`);
              else console.log('   No suggestion matched sheet city and state.');
              await throwIfBlockedPage(page);
              const extras = await fillOptionalAddressFields(page, data, {
                fillLikeHuman: async (field, text) => {
                  await typeLikeHuman(field, text, { exact: true });
                },
              });
              if (extras.length) console.log(`   Also filled address fields: ${extras.join(', ')}`);
            }
            if (step.var === 'password' && !resumeAccount) {
              accountRegisteredOnSite = true;
              if (sheetContext) {
                setRow(sheetContext.sheetId, sheetContext.rowIndex, {
                  status: 'pending',
                  password: String(data.password || value || ''),
                });
              }
            }
            if (step.var === 'ssn' || step.var === 'email' || step.var === 'firstName' || step.var === 'lastName') {
              await watchForBlockedPage(page);
            }
            break;
          }
          case 'select': {
            const { loc, used } = await locate(page, step, { timeout: stepTimeout });
            r.selector = used;
            await humanPoint(page, loc);
            if (step.var !== undefined) {
              await loc.selectOption(String(value)).catch(() => loc.selectOption({ label: String(value) }));
            } else {
              await loc.selectOption(step.label ? { label: step.label } : step.value).catch(() => loc.selectOption(step.value));
            }
            break;
          }
          case 'check':
          case 'uncheck': {
            const { loc, used } = await locate(page, step, { timeout: stepTimeout, allowHidden: true });
            r.selector = used;
            await humanPoint(page, loc);
            const fn = step.type === 'check' ? 'check' : 'uncheck';
            await loc[fn]({ timeout: 3000 }).catch(() => loc[fn]({ force: true }));
            break;
          }
          case 'click': {
            const isHomepageStart = (step.target?.selectors || []).some(
              (s) =>
                (s.by === 'role' && /start building credit/i.test(s.name || '')) ||
                (s.by === 'text' && /start building credit/i.test(s.value || ''))
            );
            if (referredBy && isHomepageStart) {
              const build = page
                .getByRole('button', { name: /build credit fast/i })
                .or(page.getByRole('link', { name: /build credit fast/i }))
                .first();
              const seen = await build.waitFor({ state: 'visible', timeout: Math.max(stepTimeout, 45000) }).then(() => true).catch(() => false);
              if (seen) {
                console.log('Referral page is open. Clicking Build Credit Fast.');
                const pos = await humanPoint(page, build);
                await build.click({ position: pos, timeout: 8000 });
                r.selector = { by: 'role', role: 'button', name: 'Build Credit Fast' };
                await watchForBlockedPage(page);
                break;
              }
            }
            const testIds = (step.target?.selectors || []).filter((s) => s.by === 'testid').map((s) => s.value);
            const directClick =
              testIds.includes('sign-up-address.button.next') || testIds.includes('verify-info.button.confirm');
            if (directClick) {
              const ok = testIds.includes('verify-info.button.confirm')
                ? await clickConfirm(page)
                : await clickAddressNext(page);
              if (ok) {
                r.selector = { by: 'testid', value: testIds[0] };
                break;
              }
              if (testIds.includes('verify-info.button.confirm')) {
                r.status = 'warn';
                r.note = 'Confirm was on screen but the page did not leave Verify Info';
                r.selector = { by: 'testid', value: 'verify-info.button.confirm' };
                break;
              }
            }
            const { loc, used } = await locate(page, step, { timeout: stepTimeout });
            r.selector = used;
            const pos = await humanPoint(page, loc);
            await loc.click({ position: pos, timeout: 8000 }).catch(async (err) => {
              if (err.code === 'MAINTENANCE' || err.code === 'ADDRESS_REJECTED' || err.code === 'STATE_INELIGIBLE' || err.code === 'SSN_IN_USE' || err.code === 'ACCOUNT_EXISTS') throw err;
              if (!directClick) throw err;
              await loc.click({ force: true, timeout: 5000 });
            });
            await watchForBlockedPage(page);
            break;
          }
          case 'press': {
            const { loc } = await locate(page, step, { timeout: stepTimeout });
            await loc.press(step.key);
            break;
          }
          default:
            r.status = 'skipped';
        }
      }
      console.log(`✔ ${label}${r.status !== 'ok' ? `  [${r.status}]` : ''}`);
    } catch (err) {
      if (err.code === 'STOPPED' || shouldStop?.()) {
        const stop = new Error('Stopped by user.');
        stop.code = 'STOPPED';
        throw stop;
      }
      if (err.code === 'MAINTENANCE' || err.code === 'ADDRESS_REJECTED' || err.code === 'STATE_INELIGIBLE' || err.code === 'SSN_IN_USE' || err.code === 'ACCOUNT_EXISTS') throw err;
      await throwIfBlockedPage(page);
      for (const candidate of pages) {
        if (candidate !== page) await throwIfBlockedPage(candidate);
      }

      let recoveredByClaude = false;
      const challengeVisible = await page.locator(CHALLENGE_FRAMES).first().isVisible().catch(() => false);
      if (err.code !== 'NEEDS_HUMAN' && !challengeVisible && ['click', 'fill', 'check', 'uncheck'].includes(step.type)) {
        const rescue = await tryClaudePageRescue(page, {
          goal: `Complete Credit Strong signup step #${i} (${step.type}: ${step.target?.desc || ''})`,
          stepType: step.type,
          fieldValue: step.type === 'fill' ? stepFillValue : '',
          log: (m) => {
            console.log(`   ${m}`);
            onLog?.(m);
          },
          shouldStop,
        });
        if (rescue.executedCount > 0) {
          await throwIfBlockedPage(page);
          /* If Claude dismissed a blocking modal first without filling/clicking the underlying step control, run the step control now */
          if (step.type === 'fill' && !rescue.usedFillTarget && stepFillValue) {
            const retryFound = await locate(page, step, { timeout: 3500 }).catch(() => null);
            if (retryFound?.loc) {
              await retryFound.loc.click({ timeout: 3000 }).catch(() => {});
              await typeLikeHuman(retryFound.loc, stepFillValue, { exact: true });
            }
          } else if (rescue.onlyDismissedModal && (step.type === 'click' || step.type === 'check' || step.type === 'uncheck')) {
            const retryFound = await locate(page, step, { timeout: 3500, allowHidden: step.type !== 'click' }).catch(() => null);
            if (retryFound?.loc) {
              if (step.type === 'click') {
                await retryFound.loc.click({ timeout: 4000 }).catch(() => retryFound.loc.click({ force: true, timeout: 3000 }));
              } else {
                const fn = step.type === 'check' ? 'check' : 'uncheck';
                await retryFound.loc[fn]({ timeout: 3000 }).catch(() => retryFound.loc[fn]({ force: true }));
              }
            }
          }
          if (step.type === 'fill' && step.var === 'password' && !resumeAccount) {
            accountRegisteredOnSite = true;
            if (sheetContext) {
              setRow(sheetContext.sheetId, sheetContext.rowIndex, {
                status: 'pending',
                password: String(data.password || stepFillValue || ''),
              });
            }
          }
          if (
            (step.type === 'fill' && ['ssn', 'email', 'firstName', 'lastName'].includes(step.var)) ||
            step.type === 'click'
          ) {
            await watchForBlockedPage(page);
          }
          r.status = 'ok';
          r.note = `Recovered by Claude AI${rescue.diagnosis ? `: ${rescue.diagnosis}` : ''}`;
          console.log(`✔ ${label}  [Claude AI rescue]`);
          recoveredByClaude = true;
        }
      }

      if (!recoveredByClaude) {
        r.status = 'failed';
        r.error = err.message.split('\n')[0];
        r.screenshot = `fail-${i}.png`;
        await page.screenshot({ path: path.join(outDir, r.screenshot), fullPage: true }).catch(() => {});
        console.log(`✖ ${label}\n    ${r.error}`);
        if (!headless && !unattended) {
          await waitForHuman(page, `Step failed (${step.target?.desc || step.type}). Do this step manually, then continue.`);
          r.status = 'failed→manual';
        } else {
          failed = true;
          stepFailed = true;
        }
      }
    }
    r.ms = Date.now() - started;
    results.push(r);
    if (failed) break;
    await pauseBetweenSteps(page);
  }

  if (!failed && page) {
    if (/\/VerifyInfo/i.test(page.url())) {
      console.log('Confirm screen is still open. Clicking Confirm and waiting for it to register.');
      await clickConfirm(page);
    }
    const bodyText = await page.locator('body').innerText({ timeout: 1500 }).catch(() => '');
    if (isVerifyingScreen(page.url(), bodyText)) {
      console.log('Credit Strong is verifying eligibility. Waiting for a result screen before closing.');
      await waitForDecision(page, flow.outcomes, shouldStop);
    }
    /* If Confirm on VerifyInfo/VerifyingEligibility stayed on screen, sign in to /Consumer/home to check real account status instead of leaving it ambiguous */
    if (
      !resumeAccount &&
      /\/Rloc\/(VerifyInfo|VerifyingEligibility)/i.test(page.url() || '') &&
      String(data.password || '').trim()
    ) {
      const checkMailbox = mailboxCredentials(data);
      const checkEmail = checkMailbox.email;
      if (checkEmail) {
        const checkMsg = 'VerifyInfo screen did not transition automatically. Checking Credit Strong account login status…';
        console.log(checkMsg);
        onLog?.(checkMsg);
        const signedInAfterVerify = await openAuthenticatedCreditStrongPage(
          page,
          'https://apply.creditstrong.com/Consumer/home',
          {
            email: checkEmail,
            password: data.password,
            mailboxPassword: checkMailbox.password,
            shouldStop,
            log: onLog,
            timeoutMs: 25000,
          }
        );
        if (signedInAfterVerify) {
          await sleep(1400);
        }
      }
    }
  }

  if (page) {
    await throwIfBlockedPage(page);
  }
  for (const candidate of pages) {
    if (candidate !== page) await throwIfBlockedPage(candidate);
  }

  const tracePath = path.join(outDir, 'trace.zip');
  await context.tracing.stop({ path: tracePath }).catch(() => {});
  await page.screenshot({ path: path.join(outDir, 'final.png'), fullPage: true }).catch(() => {});

  const finalBodyText = await page.locator('body').innerText({ timeout: 1500 }).catch(() => '');
  const verdict = matchOutcome(page.url(), flow.outcomes, finalBodyText);
  const onUnfinishedCheck = /\/Rloc\/(VerifyInfo|VerifyingEligibility)/i.test(page.url());
  const approvedHold =
    verdict?.outcome !== 'failure' && (resumeAccount || (!verdict && isApprovedContinuation(page.url(), finalBodyText)));
  let extendRecording = null;
  if (verdict?.outcome === 'failure') {
    console.log(`\n✖ ${verdict.label}. Final page: ${page.url()}`);
    results.push({ i: results.length, type: 'outcome', desc: verdict.label, status: 'failed', note: page.url() });
  } else if (verdict?.outcome === 'success' || approvedHold) {
    console.log(`\n✔ Account approved. Leaving the browser open so the next screens can be recorded. ${page.url()}`);
  } else if (onUnfinishedCheck) {
    console.log(`\nThis screen is not one of the two rejection pages (${page.url()}). Not marking the row not approved.`);
  } else if (extendRec && !stoppedBeforeFinal && !unattended) {
    extendRecording = await extendRec.offer(
      page,
      'This page is not a known success or failure. Continue by hand and record any new steps.',
      { shouldStop }
    );
    console.log(`\nSaved extension recording → ${extendRecording}`);
  }

  const summary = {
    flow: flow.name,
    finishedAt: new Date().toISOString(),
    submitted: submit && !stoppedBeforeFinal,
    stoppedBeforeFinal,
    paid: false,
    outcome:
      verdict?.outcome === 'failure'
        ? 'failure'
        : approvedHold || verdict?.outcome === 'success'
          ? 'approved'
          : onUnfinishedCheck
            ? 'pending'
            : extendRecording
              ? 'extended'
              : 'unknown',
    outcomeLabel:
      verdict?.outcome === 'failure'
        ? verdict.label
        : approvedHold || verdict?.outcome === 'success'
          ? 'Account approved.'
          : onUnfinishedCheck
            ? 'Not a known rejection screen. Row left pending.'
            : extendRecording
              ? 'Recorded continuation on new screen'
              : null,
    finalUrl: page.url(),
    extendRecording,
    results,
  };
  writeJson(path.join(outDir, 'report.json'), summary);
  writeHtmlReport(path.join(outDir, 'report.html'), summary);
  console.log(`\nReport: ${path.join(outDir, 'report.html')}\nTrace:  npx playwright show-trace "${tracePath}"`);

    if (sheetContext && verdict?.outcome === 'failure') {
      setRow(sheetContext.sheetId, sheetContext.rowIndex, {
        status: 'not approved',
        paymentStatus: '',
        ixProfileId: '',
      });
      console.log('Sheet row marked used / not approved. This SSN will not be submitted again.');
      onLog?.(`${verdict.label || 'Not approved'}. Marked row as not approved.`);
      if (ixProfileId) {
        await deleteAutomationProfile(ixProfileId, browserMode);
        ixCreated = false;
        console.log(`Removed ${browserName} profile ${ixProfileId} (not approved).`);
      }
    } else if (sheetContext && (verdict?.outcome === 'success' || approvedHold)) {
      keepProfile = true;
      const approvedUpdates = {
        status: 'approved',
        ixProfileId: ixProfileId ? String(ixProfileId) : '',
      };
      if (!resumeAccount && !String(data.paymentStatus || '').trim()) {
        const cleanMail = parseEmailWithPassword(String(data.email || '')).email;
        const needsMailCheck =
          isAutoVerifyMailboxAddress(cleanMail) && Boolean(parseEmailWithPassword(String(data.email || '')).password);
        approvedUpdates.paymentStatus = needsMailCheck && !emailAlreadyVerified ? 'needs verify' : 'needs payment';
      }
      if (referredBy) approvedUpdates.referredBy = referredBy;
      setRow(sheetContext.sheetId, sheetContext.rowIndex, approvedUpdates);
    } else if (sheetContext && onUnfinishedCheck) {
      /* Account email+password was already registered at /Rloc/Password; never reset status to blank ('') or it would re-run as a duplicate new signup */
      keepProfile = false;
      setRow(sheetContext.sheetId, sheetContext.rowIndex, {
        status: 'pending',
        ixProfileId: '',
      });
      if (ixProfileId) {
        await deleteAutomationProfile(ixProfileId, browserMode).catch(() => {});
        ixCreated = false;
      }
      console.log('Eligibility check did not complete after login verification. Marked row pending so its email/SSN will never be re-submitted as a new signup.');
    }

    if (approvedHold && !headless) {
      let applicationPage = page;
      let applicationRank = 0;
      for (const candidate of context.pages()) {
        let url = '';
        try {
          url = candidate.url();
        } catch {
          continue;
        }
        const rank = /\/Consumer\/home|\/my-profile\/payment-method/i.test(url)
          ? 3
          : /SelectProduct|\/checkout/i.test(url)
            ? 2
            : /apply\.creditstrong\.com/i.test(url) && !/confirm\/email/i.test(url)
              ? 1
              : 0;
        if (rank >= applicationRank && rank > 0) {
          applicationPage = candidate;
          applicationRank = rank;
        }
      }
      if (resumeAccount && !/apply\.creditstrong\.com/i.test(applicationPage.url())) {
        applicationPage = await context.newPage();
        const resumeUrl = 'https://apply.creditstrong.com/Consumer/home';
        await applicationPage.goto(resumeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      }
      const mailbox = mailboxCredentials(data);
      let mailVerified = false;
      let mailStillLoading = false;
      let verifyAlreadyAttempted = false;

      const reloadVerifiedCreditStrongPage = async (targetPage) => {
        await activateTabIfHidden(targetPage);
        const reloadMsg = 'Email verified. Reloading Credit Strong to clear the verify-email popup and continue…';
        console.log(reloadMsg);
        onLog?.(reloadMsg);

        const curUrl = targetPage.url() || '';
        if (/apply\.creditstrong\.com/i.test(curUrl) && !/\/login|confirm\/email/i.test(curUrl)) {
          await targetPage.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        } else {
          await targetPage
            .goto('https://apply.creditstrong.com/Consumer/home', {
              waitUntil: 'domcontentloaded',
              timeout: 30000,
            })
            .catch(() => {});
        }

        if (data.password) {
          const destUrl =
            /apply\.creditstrong\.com\/(Consumer|Rloc)\//i.test(targetPage.url() || '') &&
            !/confirm\/email/i.test(targetPage.url() || '')
              ? targetPage.url()
              : 'https://apply.creditstrong.com/Consumer/home';
          await openAuthenticatedCreditStrongPage(targetPage, destUrl, {
            email: mailbox.email,
            password: data.password,
            mailboxPassword: mailbox.password,
            shouldStop,
            log: onLog,
            timeoutMs: 28000,
          });
        }
        await sleep(1000);
        await dismissWelcome(targetPage, onLog);
        await sleep(1200);

        /* If Angular cached pre-verified state in sessionStorage on the first reload, force one clean navigation to /Consumer/home */
        if (await isCreditStrongEmailGateOnPage(targetPage)) {
          await targetPage
            .goto('https://apply.creditstrong.com/Consumer/home', {
              waitUntil: 'domcontentloaded',
              timeout: 28000,
            })
            .catch(() => {});
          if (data.password) {
            await openAuthenticatedCreditStrongPage(targetPage, 'https://apply.creditstrong.com/Consumer/home', {
              email: mailbox.email,
              password: data.password,
              mailboxPassword: mailbox.password,
              shouldStop,
              log: onLog,
              timeoutMs: 26000,
            });
          }
          await sleep(1000);
          await dismissWelcome(targetPage, onLog);
          await sleep(1000);
        }
      };

      const handleCreditStrongVerifyPopup = async (targetPage) => {
        if (!isAutoVerifyMailboxAddress(mailbox.email) || !mailbox.password) return false;
        verifyAlreadyAttempted = true;
        if (sheetContext) {
          setRow(sheetContext.sheetId, sheetContext.rowIndex, {
            emailVerified: '',
            paymentStatus: 'needs verify',
          });
        }
        const providerLabel = isDirectImapAddress(mailbox.email) ? getDirectImapLabel(mailbox.email) : 'mail.com';
        const gateMsg =
          `Credit Strong is showing "Please verify your email address". Clicking Send another link, verifying via ${providerLabel}, and reloading the site…`;
        console.log(gateMsg);
        onLog?.(gateMsg);
        await activateTabIfHidden(targetPage);
        await nudgeVerificationSend(targetPage, onLog);
        let ok = false;
        try {
          ok = await verifyApprovedMailboxEmail(context, {
            email: mailbox.email,
            password: mailbox.password,
            accountPassword: data.password || '',
            creditPage: targetPage,
            knownUnverifiedGate: true,
            onLog,
            shouldStop,
          });
        } catch (err) {
          if (err.code === 'STOPPED' || shouldStop?.()) throw err;
          if (err.code === 'MAIL_STILL_LOADING') {
            mailStillLoading = true;
            return false;
          }
          throw err;
        }
        if (!ok) return false;
        await reloadVerifiedCreditStrongPage(targetPage);
        if (await isCreditStrongEmailGateOnPage(targetPage)) {
          return false;
        }
        if (sheetContext) {
          setRow(sheetContext.sheetId, sheetContext.rowIndex, {
            emailVerified: 'yes',
            paymentStatus: 'needs payment',
          });
        }
        return true;
      };

      if (resumePayment) {
        mailVerified = true;
        page = applicationPage;
        await activateTabIfHidden(page);
        console.log('Opening saved approved account to continue payment (will verify email automatically if popup appears).');
        onLog?.('Opening saved approved account to continue payment (will verify email automatically if popup appears).');
      } else if (resumeVerify && data.password) {
        /*
         * Before opening mail.com on a resumed approved account, sign in to Credit Strong first:
         * - Agree to Enhanced Market Place privacy modal if it appears first, then wait briefly so any
         *   "Please verify your email address" popup renders.
         * - If "Please verify your email address" appears, click "Send another link", verify in mail.com, and reload Credit Strong!
         * - If no email-verification gate appears, remember emailVerified='yes' and skip mail.com!
         */
        await activateTabIfHidden(applicationPage);
        const shellReady = await openAuthenticatedCreditStrongPage(
          applicationPage,
          'https://apply.creditstrong.com/Consumer/home',
          {
            email: mailbox.email,
            password: data.password,
            mailboxPassword: mailbox.password,
            shouldStop,
            log: onLog,
            timeoutMs: 30000,
          }
        );
        if (!shellReady) {
          const curAppUrl = applicationPage.url() || '';
          const bodySnippet = await applicationPage.locator('body').innerText({ timeout: 800 }).catch(() => '');
          const unreachable =
            !curAppUrl ||
            curAppUrl === 'about:blank' ||
            /^chrome-error:/i.test(curAppUrl) ||
            /ERR_PROXY|ERR_TUNNEL|ERR_TIMED_OUT|ERR_CONNECTION|this site can’t be reached|can't be reached/i.test(
              bodySnippet
            );
          if (unreachable && profileAttempt < 2) {
            const deadProxyErr = new Error('Saved profile could not reach Credit Strong (dead proxy or blank tab).');
            deadProxyErr.code = 'DEAD_PROFILE_PROXY';
            throw deadProxyErr;
          }
        }
        if (shellReady) {
          await sleep(1100);
          await dismissWelcome(applicationPage, onLog);
          await sleep(1400);
        }
        const onCreditStrong =
          shellReady &&
          !(await isCreditStrongLoginOrExpired(applicationPage)) &&
          /apply\.creditstrong\.com/i.test(applicationPage.url() || '');

        /* If Credit Strong immediately showed /Rloc/TroubleVerifyingInfo after login on this resumed account, skip mail.com and proceed straight to close & mark not approved */
        const immediateTroubleHit = onCreditStrong ? await detectTroubleVerifyingRejection(applicationPage) : null;
        if (immediateTroubleHit) {
          mailVerified = true;
          page = applicationPage;
        } else if (onCreditStrong && (await isCreditStrongEmailGateOnPage(applicationPage))) {
          mailVerified = await handleCreditStrongVerifyPopup(applicationPage);
          if (mailVerified) {
            page = applicationPage;
          }
        } else if (onCreditStrong) {
          mailVerified = true;
          page = applicationPage;
          if (sheetContext) {
            setRow(sheetContext.sheetId, sheetContext.rowIndex, {
              emailVerified: 'yes',
              paymentStatus: 'needs payment',
            });
          }
          const skipMsg =
            'Signed in to Credit Strong — email was already verified earlier. Saved verification status and continuing directly to payment.';
          console.log(skipMsg);
          onLog?.(skipMsg);
        }
      }

      if (!mailVerified && !verifyAlreadyAttempted && !resumeVerify && isAutoVerifyMailboxAddress(mailbox.email) && mailbox.password) {
        const startVerifyMsg = isDirectImapAddress(mailbox.email)
          ? `Account approved. Checking ${getDirectImapLabel(mailbox.email)} to confirm Verify Email in this browser.`
          : 'Account approved. Opening mail.com in this browser to click Verify Email.';
        console.log(startVerifyMsg);
        onLog?.(startVerifyMsg);
        const onGateBefore = await isCreditStrongEmailGateOnPage(applicationPage);
        if (onGateBefore) {
          await nudgeVerificationSend(applicationPage, onLog);
        }
        try {
          mailVerified = await verifyApprovedMailboxEmail(context, {
            email: mailbox.email,
            password: mailbox.password,
            accountPassword: data.password || '',
            creditPage: applicationPage,
            knownUnverifiedGate: onGateBefore,
            onLog,
            shouldStop,
          });
        } catch (err) {
          if (err.code !== 'MAIL_STILL_LOADING') throw err;
          mailStillLoading = true;
          mailVerified = false;
        }
        if (mailStillLoading) {
          const loadingMsg = unattended
            ? 'mail.com did not finish loading in time. Saving profile as needs verify and closing browser.'
            : 'mail.com has not finished loading. Leaving this browser open.';
          console.log(loadingMsg);
          onLog?.(loadingMsg);
        }
        if (mailVerified) {
          page = applicationPage;
          await activateTabIfHidden(page);
          if (onGateBefore || (await isCreditStrongEmailGateOnPage(page))) {
            await reloadVerifiedCreditStrongPage(page);
          } else {
            await ensureCreditStrongSignedIn(page, {
              email: mailbox.email,
              password: data.password,
              mailboxPassword: mailbox.password,
              onLog,
              shouldStop,
            });
          }
          if (!(await isCreditStrongEmailGateOnPage(page)) && sheetContext) {
            setRow(sheetContext.sheetId, sheetContext.rowIndex, {
              emailVerified: 'yes',
              paymentStatus: 'needs payment',
            });
          }
        } else {
          const mailTab = [...context.pages()].reverse().find((candidate) => {
            try {
              return /mail\.com/i.test(candidate.url());
            } catch {
              return false;
            }
          });
          if (mailTab) page = mailTab;
        }
      }
      let leaveOpen = !unattended;
      let payment = null;
      let exhaustRemoveProfile = false;
      let paymentNote = mailVerified
        ? 'Email confirmed. Record the next screens, then click Stop & save.'
        : 'Account approved. Do the next steps in this browser, then click Stop & save.';
      if (isAutoVerifyMailboxAddress(mailbox.email) && mailbox.password && !mailVerified) {
        leaveOpen = unattended ? false : !mailStillLoading;
        paymentNote =
          mailStillLoading && !unattended
            ? 'mail.com is still loading. The browser stays open.'
            : 'Email was not verified yet. This profile stays saved so the next run checks the mailbox again.';
        if (sheetContext) {
          setRow(sheetContext.sheetId, sheetContext.rowIndex, {
            emailVerified: '',
            paymentStatus: 'needs verify',
          });
        }
        summary.outcome = 'needs-verify';
        summary.outcomeLabel = 'Approved. Email not verified yet.';
        console.log(paymentNote);
        onLog?.(paymentNote);
      }
      if (!isAutoVerifyMailboxAddress(mailbox.email) || mailVerified) {
        const persistApprovedFico = (score) => {
          const clean = String(score || '').trim();
          if (clean && sheetContext) {
            setRow(sheetContext.sheetId, sheetContext.rowIndex, { ficoScore: clean });
          }
        };
        payment = await completeApprovedCheckout(page, {
          firstName: data.firstName,
          lastName: data.lastName,
          email: mailbox.email,
          password: data.password,
          mailboxPassword: mailbox.password,
          addressLine1: data.addressLine1,
          city: data.city,
          state: data.state,
          zip: data.zip,
          referredBy,
          existingFicoScore: String(data.ficoScore || '').trim(),
          planCardTrials,
          failedPaymentTrials,
          workerId,
          onFicoScore: persistApprovedFico,
          onVerifyEmailGate:
            isAutoVerifyMailboxAddress(mailbox.email) && mailbox.password ? handleCreditStrongVerifyPopup : null,
          onLog,
          shouldStop,
        });
        leaveOpen = unattended ? false : Boolean(payment.leaveOpen);
        paymentNote = payment.note || paymentNote;
        summary.ficoScore = String(payment.ficoScore || data.ficoScore || '').trim();
        if (summary.ficoScore) persistApprovedFico(summary.ficoScore);
        summary.cardNumber = payment.result === 'paid' ? payment.cardNumber || '' : '';
        summary.referralLink = payment.result === 'paid' ? extractReferralUrl(payment.referralLink || '') : '';
        summary.referredBy = referredBy || '';
        summary.ssn = data.ssn || '';
        summary.signupEmail = parseEmailWithPassword(String(data.email || '')).email;
        summary.finalUrl = page.url();

        if (payment.result === 'paid') {
          summary.paid = true;
          summary.outcome = 'paid';
          paymentNote = formatPaidOutcome(payment);
          summary.outcomeLabel = summary.ficoScore ? `${paymentNote} FICO ${summary.ficoScore}.` : paymentNote;
          keepProfile = true;
        } else if (payment.result === 'not-approved') {
          summary.outcome = 'failure';
          summary.outcomeLabel = payment.note || 'Trouble verifying info. Account marked as not approved.';
          keepProfile = false;
          exhaustRemoveProfile = true;
          if (sheetContext) {
            setRow(sheetContext.sheetId, sheetContext.rowIndex, {
              status: 'not approved',
              paymentStatus: '',
              ixProfileId: '',
            });
          }
        } else if (payment.result === 'needs-verify') {
          summary.outcome = 'needs-verify';
          summary.outcomeLabel = payment.note || 'Approved. Email not verified yet.';
          keepProfile = true;
        } else if (payment.result === 'not-paid') {
          summary.noCardsLeft = Boolean(payment.noCardsLeft);
          summary.exhaustedTrials = Boolean(payment.exhaustedTrials);
          summary.trialsRemaining = Number(payment.trialsRemaining) || 0;
          if (payment.exhaustedTrials) {
            summary.outcome = 'not-paid';
            summary.outcomeLabel = payment.note || 'Approved, not paid (all card trials exhausted)';
            keepProfile = false;
            exhaustRemoveProfile = true;
          } else {
            summary.outcome = 'needs-payment';
            summary.outcomeLabel = payment.note || 'Approved, card trials remaining';
            keepProfile = true;
          }
        } else if (payment.result === 'payment-failed') {
          summary.outcome = 'payment-failed';
          summary.outcomeLabel = 'Payment failed';
          keepProfile = !payment.exhaustedTrials;
          exhaustRemoveProfile = Boolean(payment.exhaustedTrials);
        } else {
          /* fields-broken / error / unknown / not-ready: card trials still remain -> keep browser profile */
          summary.outcome = 'needs-payment';
          summary.outcomeLabel = payment.note || 'Approved, needs payment retry';
          keepProfile = true;
        }

        if (sheetContext && payment.result) {
          const paymentStatus =
            payment.result === 'paid'
              ? 'paid'
              : payment.result === 'needs-verify'
                ? 'needs verify'
                : payment.result === 'not-paid'
                  ? payment.exhaustedTrials
                    ? 'not paid'
                    : 'needs payment'
                  : payment.result === 'linked'
                    ? 'linked'
                    : payment.result === 'fields-broken' || payment.result === 'error' || payment.result === 'unknown' || payment.result === 'not-ready'
                      ? 'needs payment'
                      : payment.result === 'declined'
                        ? 'not paid'
                        : payment.result === 'fee-declined'
                          ? 'fee declined'
                          : payment.result === 'payment-failed'
                            ? 'payment failed'
                            : '';
          if (paymentStatus) {
            const extra = paymentStatus === 'needs verify' ? { emailVerified: '' } : { emailVerified: 'yes' };
            setRow(sheetContext.sheetId, sheetContext.rowIndex, { paymentStatus, ...extra });
          }
        }
        writeJson(path.join(outDir, 'report.json'), summary);
        writeHtmlReport(path.join(outDir, 'report.html'), summary);
      }
      if (!leaveOpen) {
        const doneLine =
          payment?.result === 'paid'
            ? `${paymentNote} Closing window and keeping ${browserName} profile.`
            : payment?.result === 'not-approved'
              ? `${paymentNote} Closing and removing ${browserName} profile.`
              : exhaustRemoveProfile
                ? `All card trials completed and failed. Closing and removing ${browserName} profile.`
                : `Closing window and keeping ${browserName} profile saved for remaining steps.`;
        console.log(doneLine);
        onLog?.(doneLine);
      } else {
        console.log('Browser stays open. Record the next screens, then click Stop & save on the recorder bar.');
        onLog?.(paymentNote);
        if (extendRec) {
          extendRecording = await extendRec.offer(page, paymentNote, { shouldStop });
          summary.extendRecording = extendRecording;
          console.log(`Saved the extra recording → ${extendRecording}`);
        } else {
          await waitForHuman(page, paymentNote, { force: true });
        }
      }

      const deleteApprovedProfile = exhaustRemoveProfile;
      if (sheetContext) {
        if (deleteApprovedProfile) {
          setRow(sheetContext.sheetId, sheetContext.rowIndex, { ixProfileId: '' });
        } else if (ixProfileId && keepProfile) {
          setRow(sheetContext.sheetId, sheetContext.rowIndex, { ixProfileId: String(ixProfileId) });
        }
      }
      await browser.close({ deleteProfile: deleteApprovedProfile }).catch(() => {});
      if (deleteApprovedProfile && ixProfileId) {
        await deleteAutomationProfile(ixProfileId, browserMode).catch(() => {});
        console.log(`Removed ${browserName} profile ${ixProfileId} (all card trials failed).`);
      }
      return summary;
    } else if (!headless && !extendRecording && !unattended && verdict?.outcome !== 'failure') {
      await waitForHuman(page, 'Run finished. Review the page, then continue to close the browser.').catch(() => {});
    }

    const deleteProfile = ixCreated && !keepProfile && (summary.outcome === 'failure' || stepFailed);
    if (sheetContext) {
      if (deleteProfile) setRow(sheetContext.sheetId, sheetContext.rowIndex, { ixProfileId: '' });
      else if (ixProfileId && keepProfile) setRow(sheetContext.sheetId, sheetContext.rowIndex, { ixProfileId: String(ixProfileId) });
    }
    await browser.close({ deleteProfile }).catch(() => {});
    if (deleteProfile && ixProfileId) console.log(`Removed ${browserName} profile ${ixProfileId} (failed signup).`);
    return summary;
  } catch (err) {
    if (err.code === 'STOPPED' || shouldStop?.()) {
      const dropProfile = ixCreated && !keepProfile;
      console.log(
        dropProfile
          ? 'Stopped by user. Closing this profile and not starting another row.'
          : 'Stopped by user. Closing the browser and not starting another row.'
      );
      if (sheetContext && dropProfile) setRow(sheetContext.sheetId, sheetContext.rowIndex, { ixProfileId: '' });
      await browser?.close({ deleteProfile: dropProfile }).catch(() => {});
      ixCreated = false;
      return {
        flow: flow.name,
        finishedAt: new Date().toISOString(),
        submitted: false,
        stoppedBeforeFinal: false,
        outcome: 'stopped',
        outcomeLabel: 'Stopped by user',
        finalUrl: '',
        results: [],
      };
    }
    const errMsg = String(err?.message || '');
    const unexpectedCloseOrProxyErr =
      err.code === 'DEAD_PROFILE_PROXY' ||
      /target page, context or browser has been closed|browser has been closed|context or browser has been closed|session closed|websocket error|connectOverCDP|ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_SOCKS_CONNECTION_FAILED/i.test(
        errMsg
      );
    const canRotateAndRetry =
      (err.code === 'MAINTENANCE' || (unexpectedCloseOrProxyErr && profileAttempt < 2)) &&
      !shouldStop?.() &&
      /* Never restart /Rloc/Welcome signup if the email+password was already registered mid-flow without completing approval */
      (!accountRegisteredOnSite || resumeAccount || keepProfile);
    if (canRotateAndRetry) {
      const maxTries = err.code === 'MAINTENANCE' ? 5 : 2;
      const usedProxy = String(data?.proxy || sheetData?.proxy || '');
      const nextTry = profileAttempt + 1;
      const shouldResumeApprovedOnRetry = Boolean(resumeAccount || keepProfile);
      const keepSavedProfileId =
        shouldResumeApprovedOnRetry && ixProfileId && nextTry === 1 && err.code !== 'MAINTENANCE'
          ? String(ixProfileId)
          : '';

      const reasonLabel =
        err.code === 'MAINTENANCE'
          ? `Maintenance page on ${browserLabel(browserMode)} profile ${ixProfileId || '?'}`
          : `Browser closed unexpectedly or proxy stopped responding on ${browserLabel(browserMode)} profile ${ixProfileId || '?'}`;
      const retryMsg = keepSavedProfileId
        ? `${reasonLabel}. Closing window, assigning a fresh live proxy to this saved profile, and reopening automatically (attempt ${nextTry}/${maxTries}).`
        : `${reasonLabel}. Closing old profile, rotating to a new proxy, and retrying automatically (attempt ${nextTry}/${maxTries}).`;
      console.log(retryMsg);
      onLog?.(retryMsg);

      if (keepSavedProfileId) {
        if (sheetContext) setRow(sheetContext.sheetId, sheetContext.rowIndex, { proxy: '' });
        if (browser) {
          await browser.close({ deleteProfile: false }).catch(() => {});
        }
      } else {
        if (sheetContext) setRow(sheetContext.sheetId, sheetContext.rowIndex, { ixProfileId: '', proxy: '' });
        if (browser) {
          await browser.close({ deleteProfile: true }).catch(() => {});
        } else if (ixProfileId) {
          await deleteAutomationProfile(ixProfileId, browserMode).catch(() => {});
        }
      }
      ixCreated = false;
      if (nextTry >= maxTries && err.code === 'MAINTENANCE') {
        throw new Error(`Five ${browserLabel(browserMode)} profiles in a row opened the Credit Strong maintenance page. Stopped.`);
      }
      if (nextTry <= maxTries) {
        const latestRowSnapshot =
          sheetContext && sheetData && typeof sheetData === 'object'
            ? { ...sheetData, ...(shouldResumeApprovedOnRetry ? { status: 'approved' } : {}) }
            : sheetData;
        const nextData =
          latestRowSnapshot && typeof latestRowSnapshot === 'object'
            ? {
                ...latestRowSnapshot,
                ixProfileId: keepSavedProfileId,
                proxy: '',
                _rotateProxy: true,
                _keepSavedProfileOnProxyRotate: Boolean(keepSavedProfileId),
                _prevProxy: usedProxy,
                _claimedReferredBy: referredBy,
                _resumeApprovedRetry: shouldResumeApprovedOnRetry,
                _accountRegisteredOnSite: accountRegisteredOnSite,
              }
            : {
                ixProfileId: keepSavedProfileId,
                proxy: '',
                _rotateProxy: true,
                _keepSavedProfileOnProxyRotate: Boolean(keepSavedProfileId),
                _prevProxy: usedProxy,
                _claimedReferredBy: referredBy,
                _resumeApprovedRetry: shouldResumeApprovedOnRetry,
                _accountRegisteredOnSite: accountRegisteredOnSite,
              };
        handingOffMaintenance = true;
        return run({
          flowPath,
          dataPath,
          secretsPath,
          submit,
          headless,
          reportsDir,
          stepTimeout,
          extendOnUnknown,
          data: nextData,
          sheetContext,
          onLog,
          profileAttempt: nextTry,
          browser: browserMode,
          planCardTrials,
          failedPaymentTrials,
          workerId,
          unattended,
          shouldStop,
          onInterrupt,
        });
      }
    }
    /* If Credit Strong says this email already has an account BEFORE the SSN was submitted, swap in a free email from the bottom and continue, or remove email & close browser */
    if (err.code === 'ACCOUNT_EXISTS' && !resumeAccount && !accountRegisteredOnSite && sheetContext) {
      await browser?.close({ deleteProfile: true }).catch(() => {});
      ixCreated = false;
      setRow(sheetContext.sheetId, sheetContext.rowIndex, { ixProfileId: '' });

      while (!shouldStop?.()) {
        const swap = replaceOrClearDeadSignupEmail(sheetContext.sheetId, sheetContext.rowIndex, {
          workerId,
          expectedSsn: data.ssn,
        });
        if (!swap.swapped) {
          const noFreeMsg = `Email <${data.email}> already has a Credit Strong account and no free email is left at the bottom. Removed the email and closed the browser (SSN kept unused).`;
          console.log(noFreeMsg);
          onLog?.(noFreeMsg);
          return {
            flow: flow.name,
            finishedAt: new Date().toISOString(),
            submitted: false,
            stoppedBeforeFinal: false,
            outcome: 'email-removed',
            outcomeLabel: 'Removed already-used email (no free email left)',
            finalUrl: err.pageUrl || '',
            results: [],
          };
        }

        const nextCreds = mailboxCredentials(swap.normalizedData);
        if (isDirectImapAddress(nextCreds.email)) {
          const prov = getDirectImapLabel(nextCreds.email);
          onLog?.(`Checking ${prov} live status for replacement email <${nextCreds.email}> from bottom row ${swap.spareRowIndex + 1}…`);
          const live = await checkImapMailboxLive(nextCreds);
          if (!live.ok && live.permanent) {
            onLog?.(`Replacement email <${nextCreds.email}> also failed ${prov} check (${live.reason}). Trying next free email from bottom…`);
            continue;
          }
          if (live.ok) swap.normalizedData._imapLiveVerified = true;
        }

        const swapMsg = `Email <${data.email}> already has a Credit Strong account. Replaced with free email <${nextCreds.email}> from bottom row ${swap.spareRowIndex + 1} and continuing account creation…`;
        console.log(swapMsg);
        onLog?.(swapMsg);
        handingOffMaintenance = true;
        return run({
          flowPath,
          dataPath,
          secretsPath,
          submit,
          headless,
          reportsDir,
          stepTimeout,
          extendOnUnknown,
          data: {
            ...swap.normalizedData,
            password: data.password || swap.normalizedData.password || '',
            ixProfileId: '',
            _claimedReferredBy: referredBy,
          },
          sheetContext,
          onLog,
          profileAttempt: 0,
          browser: browserMode,
          planCardTrials,
          failedPaymentTrials,
          workerId,
          unattended,
          shouldStop,
          onInterrupt,
        });
      }
    }

    if (err.code === 'ADDRESS_REJECTED' || err.code === 'STATE_INELIGIBLE' || err.code === 'SSN_IN_USE' || err.code === 'ACCOUNT_EXISTS') {
      const why = {
        SSN_IN_USE: 'SSN is already in the Credit Strong system',
        ACCOUNT_EXISTS: 'Email already has a Credit Strong account',
        ADDRESS_REJECTED: 'Address rejected (not a valid USPS address)',
        STATE_INELIGIBLE: 'Wisconsin and Vermont residents are not eligible',
      }[err.code];
      const outcomeLabel = {
        SSN_IN_USE: 'SSN already in system',
        ACCOUNT_EXISTS: 'Account already exists',
        ADDRESS_REJECTED: 'Address not registered with USPS',
        STATE_INELIGIBLE: 'Wisconsin or Vermont is not eligible',
      }[err.code];
      console.log(`${why}. Marking the row not approved and deleting the ${browserLabel(browserMode)} profile.`);
      if (sheetContext) setRow(sheetContext.sheetId, sheetContext.rowIndex, { status: 'not approved', ixProfileId: '' });
      await browser?.close({ deleteProfile: true }).catch(() => {});
      ixCreated = false;
      return {
        flow: flow.name,
        finishedAt: new Date().toISOString(),
        submitted: false,
        stoppedBeforeFinal: false,
        outcome: 'failure',
        outcomeLabel,
        finalUrl: err.pageUrl || '',
        results: [],
      };
    }
    runFailed = true;
    const dropProfileOnError = ixCreated && !keepProfile;
    if (sheetContext && dropProfileOnError) {
      setRow(sheetContext.sheetId, sheetContext.rowIndex, { ixProfileId: '' });
    }
    await browser?.close({ deleteProfile: dropProfileOnError }).catch(() => {});
    if (dropProfileOnError && ixProfileId) {
      console.log(`Removed ${browserLabel(browserMode)} profile ${ixProfileId} (run error).`);
    }
    throw err;
  } finally {
    if (!unattended && !handingOffMaintenance) {
      releaseReferralLink(workerId);
    }
  }
}
