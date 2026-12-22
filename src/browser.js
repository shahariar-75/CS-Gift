import { chromium } from 'playwright';
import { loadDotEnv } from './firstmail.js';
import {
  closeIxProfile,
  createProfileForAccount,
  deleteIxProfile,
  ixApiReachable,
  openIxProfile,
  resolveIxProfileId,
  updateIxProfileProxy,
} from './ixbrowser.js';
import {
  closeMostLoginProfile,
  createMostLoginProfile,
  deleteMostLoginProfile,
  ensureMostLoginReady,
  openMostLoginProfile,
  updateMostLoginProfileProxy,
} from './mostlogin.js';
import { isSavedProxyLineHealthy, resolveProxyForAccount } from './proxy.js';

loadDotEnv();

/** @type {import('node:stream').Writable | null} */
let launchLogSink = null;

export function setBrowserLaunchLog(sink) {
  launchLogSink = sink || null;
}

function blog(msg, onLog) {
  console.log(msg);
  if (typeof onLog === 'function') {
    onLog(String(msg));
  } else if (launchLogSink && typeof launchLogSink.write === 'function') {
    launchLogSink.write(String(msg) + '\n');
  }
}

export function normalizeBrowserChoice(browser) {
  return String(browser || process.env.SFBOT_BROWSER || '').toLowerCase() === 'mostlogin' ? 'mostlogin' : 'ixbrowser';
}

export function browserLabel(mode) {
  return mode === 'mostlogin' ? 'MostLogin' : 'ixBrowser';
}

/** Delete a stored sheet profile. 32-hex ids are MostLogin; numeric ids are ixBrowser. */
export async function deleteAutomationProfile(profileId, mode) {
  const id = profileId == null ? '' : String(profileId).trim();
  if (!id) return;
  const most = mode === 'mostlogin' || /^[0-9a-f]{32}$/i.test(id);
  if (most) await deleteMostLoginProfile(id);
  else if (/^\d+$/.test(id)) await deleteIxProfile(Number(id));
}

async function disableBrowserSavePopups(context) {
  let settingsTab = null;
  try {
    settingsTab = await context.newPage();
    await settingsTab.goto('chrome://settings/passwords', { waitUntil: 'domcontentloaded', timeout: 6000 });
    await settingsTab.evaluate(async () => {
      if (!chrome?.settingsPrivate?.setPref) return;
      const prefs = [
        ['credentials_enable_service', false],
        ['credentials_enable_autosignin', false],
        ['autofill.credit_card_enabled', false],
        ['autofill.profile_enabled', false],
        ['profile.password_manager_leak_detection', false],
      ];
      for (const [key, val] of prefs) {
        await chrome.settingsPrivate.setPref(key, val).catch(() => {});
      }
    });
  } catch {
    /* ignore if browser build restricts chrome://settings */
  } finally {
    if (settingsTab) await settingsTab.close().catch(() => {});
  }
}

/** Switch tabs inside this browser only when the target tab is hidden behind another tab in the same window. */
export async function activateTabIfHidden(page) {
  if (!page) return;
  const visible = await page.evaluate(() => document.visibilityState === 'visible').catch(() => false);
  if (!visible) await page.bringToFront().catch(() => {});
}

async function attachCdpBrowser(context, browser, profileId, { bypassCSP, created, mode, onLog } = {}) {
  await disableBrowserSavePopups(context);
  if (bypassCSP) {
    const enableBypass = async (page) => {
      try {
        const cdp = await context.newCDPSession(page);
        await cdp.send('Page.setBypassCSP', { enabled: true });
      } catch {
        /* ignore */
      }
    };
    await Promise.all(context.pages().map((page) => enableBypass(page)));
    context.on('page', (page) => {
      enableBypass(page).catch(() => {});
    });
  }
  const origClose = browser.close.bind(browser);
  browser.close = async ({ deleteProfile = false } = {}) => {
    await origClose().catch(() => {});
    if (mode === 'mostlogin') {
      if (deleteProfile) await deleteMostLoginProfile(profileId);
      else await closeMostLoginProfile(profileId);
    } else {
      if (deleteProfile) await deleteIxProfile(profileId);
      else await closeIxProfile(profileId);
    }
  };
  blog(`sfbot: attached to ${browserLabel(mode)} profile ${profileId}${created ? ' (new)' : ''} via CDP`, onLog);
  return { browser, context, ixProfileId: profileId, ixCreated: !!created, browserMode: mode };
}

/**
 * Launch automation through ixBrowser or MostLogin (no standalone Chrome).
 * Sheet runs create a new profile per row and can permanently delete it on failure.
 */
export async function launchBrowser({
  headless = false,
  bypassCSP = false,
  profileId,
  data,
  sheetContext,
  startUrl,
  browser,
  reuseProfile = false,
  onLog,
} = {}) {
  const mode = normalizeBrowserChoice(browser);
  if (headless) {
    throw new Error(`This bot does not use headless Chrome. Run with ${browserLabel(mode)} visible.`);
  }

  const forceSheetProfile = !!(sheetContext && data);
  if (mode === 'mostlogin') {
    await ensureMostLoginReady();
    blog('sfbot: MostLogin Local API OK — launching profile.', onLog);
  } else if (!(await ixApiReachable())) {
    throw new Error(
      'ixBrowser Local API is not reachable at 127.0.0.1:' +
        (process.env.SFBOT_IX_PORT || 53200) +
        '. Open the ixBrowser app, turn on Local API, then try again.'
    );
  } else {
    blog('sfbot: ixBrowser Local API OK — launching profile.', onLog);
  }

  const createFromSheet = forceSheetProfile && !reuseProfile && process.env.SFBOT_IX_USE_EXISTING_PROFILE !== '1';

  let id = profileId;
  let created = false;
  if (reuseProfile) {
    id = String(data?.ixProfileId || profileId || '').trim();
    if (!id && forceSheetProfile && (data?._rotateProxy || data?._resumeApprovedRetry)) {
      const recoveryUrl = startUrl || 'https://apply.creditstrong.com/Consumer/home';
      blog(
        `sfbot: rotating dead proxy on approved account — creating a fresh ${browserLabel(mode)} profile to sign back in.`,
        onLog
      );
      id =
        mode === 'mostlogin'
          ? await createMostLoginProfile({ data, sheetContext, startUrl: recoveryUrl })
          : await createProfileForAccount({ data, sheetContext, startUrl: recoveryUrl });
      created = true;
      if (data) data.ixProfileId = String(id);
    }
    if (!id) throw new Error('This approved account has no saved browser profile to reopen.');

    /* Before opening an existing saved profile, verify its sticky proxy session is still alive;
       if expired/dead (or _rotateProxy requested), swap a fresh live proxy onto this profile in-place! */
    if (!created && forceSheetProfile) {
      const savedProxyStr = String(data?.proxy || '').trim();
      let needProxyRefresh = Boolean(data?._rotateProxy);
      let refreshWhy = needProxyRefresh ? 'proxy rotation requested' : '';

      if (!needProxyRefresh) {
        if (!savedProxyStr) {
          needProxyRefresh = true;
          refreshWhy = 'no proxy saved on row';
        } else {
          const health = await isSavedProxyLineHealthy(savedProxyStr, { timeoutMs: 4500 });
          if (!health.ok) {
            needProxyRefresh = true;
            refreshWhy = health.reason || 'sticky session expired';
          }
        }
      }

      if (needProxyRefresh) {
        blog(
          `sfbot: saved ${browserLabel(mode)} profile proxy is offline/expired (${refreshWhy}) — assigning a fresh live proxy before opening.`,
          onLog
        );
        const rotateInput = {
          ...data,
          _rotateProxy: true,
          _prevProxy: String(data?._prevProxy || savedProxyStr || ''),
        };
        const freshProxy = await resolveProxyForAccount(rotateInput, sheetContext);
        if (data && typeof data === 'object' && rotateInput.proxy) {
          data.proxy = rotateInput.proxy;
        }
        if (freshProxy && freshProxy.proxy_type !== 'direct') {
          const updatedInPlace =
            mode === 'mostlogin'
              ? await updateMostLoginProfileProxy(id, freshProxy).catch(() => false)
              : await updateIxProfileProxy(id, freshProxy).catch(() => false);
          if (updatedInPlace) {
            blog(
              `sfbot: updated saved ${browserLabel(mode)} profile ${id} with fresh proxy (${freshProxy.proxy_ip}:${freshProxy.proxy_port}).`,
              onLog
            );
          } else if (mode !== 'mostlogin') {
            /* Fallback if an older ixBrowser build rejected in-place proxy edit: recreate profile so it uses the fresh proxy */
            const recoveryUrl = startUrl || 'https://apply.creditstrong.com/Consumer/home';
            id = await createProfileForAccount({ data, sheetContext, startUrl: recoveryUrl });
            created = true;
            if (data) data.ixProfileId = String(id);
          }
        }
      }
    }
  } else if (createFromSheet) {
    if (data?.ixProfileId) {
      await deleteAutomationProfile(data.ixProfileId, mode);
      data.ixProfileId = '';
    }
    id = mode === 'mostlogin'
      ? await createMostLoginProfile({ data, sheetContext, startUrl })
      : await createProfileForAccount({ data, sheetContext, startUrl });
    created = true;
  } else {
    id = id ?? resolveIxProfileId({ data });
    if (!id) {
      throw new Error(
        forceSheetProfile
          ? `Could not create a ${browserLabel(mode)} profile from the sheet row.`
          : `No profile id. Run Dry run / Submit from the signup sheet.`
      );
    }
  }

  let opened;
  try {
    opened =
      mode === 'mostlogin' ? await openMostLoginProfile(id, { startUrl }) : await openIxProfile(id);
  } catch (err) {
    const missingProfile = /no(t)? corresponding data|not exist|not found|invalid profile|deleted|does not exist/i.test(
      String(err?.message || '')
    );
    if (reuseProfile && forceSheetProfile && missingProfile) {
      const recoveryUrl = startUrl || 'https://apply.creditstrong.com/Consumer/home';
      blog(
        `sfbot: saved ${browserLabel(mode)} profile ${id} was already deleted — creating a fresh profile to sign back into this approved account.`,
        onLog
      );
      id =
        mode === 'mostlogin'
          ? await createMostLoginProfile({ data, sheetContext, startUrl: recoveryUrl })
          : await createProfileForAccount({ data, sheetContext, startUrl: recoveryUrl });
      created = true;
      if (data) data.ixProfileId = String(id);
      opened =
        mode === 'mostlogin'
          ? await openMostLoginProfile(id, { startUrl: recoveryUrl })
          : await openIxProfile(id);
    } else {
      throw err;
    }
  }
  blog(`sfbot: profile opened CDP ws (pid ${opened.pid ?? '?'}, port ${opened.debuggingPort ?? '?'})`, onLog);
  const cdp = await chromium.connectOverCDP(opened.ws);
  const contexts = cdp.contexts();
  if (!contexts.length) {
    if (created) await deleteAutomationProfile(id, mode);
    throw new Error(`${browserLabel(mode)} profile opened but Playwright found no browser context.`);
  }
  return await attachCdpBrowser(contexts[0], cdp, id, { bypassCSP, created, mode, onLog });
}

/** MostLogin and ixBrowser open on their own info tab (IP, fingerprint). That is not the signup tab. */
export function isBrowserHome(url) {
  const u = String(url || '').toLowerCase();
  if (!u || u === 'about:blank') return true;
  if (
    u.startsWith('devtools://') ||
    u.startsWith('chrome-devtools://') ||
    u.startsWith('chrome://') ||
    u.startsWith('chrome-extension://') ||
    u.startsWith('mostlogin://') ||
    u.startsWith('file://')
  ) {
    return true;
  }
  return (
    u.includes('mostlogin') ||
    u.includes('ixbrowser') ||
    u.includes('ipinfo') ||
    u.includes('whoer.') ||
    u.includes('browserleaks') ||
    u.includes('ip-api.com') ||
    u.includes('whatismyip') ||
    u.includes('iplocation')
  );
}

/**
 * Use the newest real site tab and show it.
 * The profile's default info tab stays open behind it.
 */
export async function pickAutomationPage(context) {
  let chosen = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    chosen = null;
    for (const p of context.pages()) {
      try {
        if (!isBrowserHome(p.url())) chosen = p;
      } catch {
        /* detached */
      }
    }
    if (chosen) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!chosen) chosen = await context.newPage();
  await activateTabIfHidden(chosen);
  return chosen;
}