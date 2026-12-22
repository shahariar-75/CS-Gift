/**
 * Minimal client for ixBrowser Local API v2 (http://127.0.0.1:53200/api/v2/).
 * Requires the ixBrowser desktop app with Local API enabled.
 */

import { resolveProxyForAccount } from './proxy.js';

const DEFAULT_HOST = process.env.SFBOT_IX_HOST || '127.0.0.1';
const DEFAULT_PORT = Number(process.env.SFBOT_IX_PORT || 53200);

const PROFILE_COLORS = ['#FF6666', '#FF8C00', '#FFD700', '#90EE90', '#00CED1', '#1E90FF'];

function baseUrl(host = DEFAULT_HOST, port = DEFAULT_PORT) {
  return `http://${host}:${port}/api/v2/`;
}

let ixNextDispatchAt = 0;
let cachedIxReachableAt = 0;
let inflightIxReachable = null;
const MIN_IX_DISPATCH_GAP_MS = 140;
const MAX_IX_META_CALLS = 6;
const MAX_IX_OPEN_CALLS = 6;
let activeIxMeta = 0;
let activeIxOpen = 0;
const waitingIxMeta = [];
const waitingIxOpen = [];

function acquireIxSlot(isOpen) {
  if (isOpen) {
    if (activeIxOpen < MAX_IX_OPEN_CALLS) {
      activeIxOpen += 1;
      return Promise.resolve();
    }
    return new Promise((r) => waitingIxOpen.push(r));
  }
  if (activeIxMeta < MAX_IX_META_CALLS) {
    activeIxMeta += 1;
    return Promise.resolve();
  }
  return new Promise((r) => waitingIxMeta.push(r));
}

function releaseIxSlot(isOpen) {
  if (isOpen) {
    const next = waitingIxOpen.shift();
    if (next) next();
    else activeIxOpen = Math.max(0, activeIxOpen - 1);
    return;
  }
  const next = waitingIxMeta.shift();
  if (next) next();
  else activeIxMeta = Math.max(0, activeIxMeta - 1);
}

async function scheduleIxCall(action, fn) {
  const isOpen = action === 'profile-open';
  await acquireIxSlot(isOpen);
  try {
    const now = Date.now();
    const slot = Math.max(now, ixNextDispatchAt);
    ixNextDispatchAt = slot + MIN_IX_DISPATCH_GAP_MS;
    const waitMs = slot - now;
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    return await fn();
  } finally {
    releaseIxSlot(isOpen);
  }
}

export async function post(action, body = {}, { host, port, timeoutMs = 120_000 } = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await scheduleIxCall(action, async () => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const res = await fetch(`${baseUrl(host, port)}${action}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body ?? {}),
            signal: ctrl.signal,
          });
          if (!res.ok) {
            const err = new Error(`ixBrowser HTTP ${res.status} for ${action}`);
            err.status = res.status;
            throw err;
          }
          const json = await res.json();
          const code = json?.error?.code;
          const message = json?.error?.message || 'unknown error';
          if (code !== 0) throw new Error(`ixBrowser ${action} failed (${code}): ${message}`);
          return json.data;
        } catch (err) {
          if (err.name === 'AbortError') throw new Error(`ixBrowser ${action} timed out after ${timeoutMs}ms`);
          throw err;
        } finally {
          clearTimeout(t);
        }
      });
    } catch (err) {
      const rateLimited =
        err?.status === 429 || /frequent|too many|try again later|rate limit/i.test(String(err?.message || ''));
      if (rateLimited && attempt < 4) {
        const backoffMs = 900 + attempt * 400;
        ixNextDispatchAt = Math.max(ixNextDispatchAt, Date.now() + backoffMs);
        await new Promise((r) => setTimeout(r, backoffMs));
        continue;
      }
      throw err;
    }
  }
}

export async function ixApiReachable(opts) {
  if (cachedIxReachableAt && Date.now() - cachedIxReachableAt < 15_000) {
    return true;
  }
  if (inflightIxReachable) return inflightIxReachable;
  inflightIxReachable = (async () => {
    try {
      await post('profile-opened-list', {}, { ...opts, timeoutMs: 3000 });
      cachedIxReachableAt = Date.now();
      return true;
    } catch {
      cachedIxReachableAt = 0;
      return false;
    } finally {
      inflightIxReachable = null;
    }
  })();
  return inflightIxReachable;
}

export function profileDisplayName(data) {
  const first = String(data?.firstName || data?.first_name || '').trim();
  const last = String(data?.lastName || data?.last_name || '').trim();
  let name = [first, last].filter(Boolean).join(' ');
  if (!name) name = String(data?.email || data?.name || 'Signup').trim().split('@')[0];
  return name.slice(0, 80);
}

/** Create a new ixBrowser profile for one sheet account row. */
export async function createProfileForAccount({ data, sheetContext, startUrl }) {
  const proxy_config = await resolveProxyForAccount(data, sheetContext);
  const name = profileDisplayName(data);
  const noteParts = [];
  if (sheetContext?.sheetId) noteParts.push(`${sheetContext.sheetId} row ${(sheetContext.rowIndex ?? 0) + 1}`);
  if (data?.email) noteParts.push(String(data.email));
  const note = noteParts.join(' · ').slice(0, 500);

  const groupId = Number(process.env.SFBOT_IX_GROUP_ID || 1);
  const color = PROFILE_COLORS[Math.floor(Math.random() * PROFILE_COLORS.length)];

  const oldId = Number(data?.ixProfileId);
  if (oldId) {
    await closeIxProfile(oldId);
    await deleteIxProfile(oldId);
  }

  const payload = {
    name,
    note,
    color,
    group_id: groupId,
    proxy_config,
  };

  const url = String(startUrl || data?.startUrl || '').trim();
  if (url) {
    payload.site_id = 21;
    payload.site_url = url;
  } else {
    payload.site_id = 22;
  }

  const profileId = Number(await post('profile-create', payload));
  if (!profileId) throw new Error('ixBrowser profile-create did not return a profile id');
  console.log(`Created ixBrowser profile ${profileId}: "${name}"`);
  return profileId;
}

export async function openIxProfile(profileId, opts = {}) {
  const id = Number(profileId);
  if (!id) throw new Error('ixBrowser profile_id is required');
  const data = await post(
    'profile-open',
    {
      profile_id: id,
      load_extensions: opts.loadExtensions !== false,
      load_profile_info_page: false,
      cookies_backup: opts.cookiesBackup !== false,
      args: [
        '--disable-extension-welcome-page',
        '--disable-save-password-bubble',
        '--disable-notifications',
        '--disable-features=PasswordManagerOnboarding,PasswordLeakDetection,AutofillServerCommunication',
        ...(opts.startupArgs || []),
      ],
    },
    opts
  );
  const ws = data?.ws;
  if (!ws) throw new Error('ixBrowser profile-open did not return a CDP ws endpoint');
  return { profileId: id, ws, debuggingPort: data.debugging_port, pid: data.pid };
}

export async function closeIxProfile(profileId, opts) {
  const id = Number(profileId);
  if (!id) return;
  await post('profile-close', { profile_id: id }, opts).catch(() => {});
}

export async function deleteIxProfile(profileId, opts) {
  const id = Number(profileId);
  if (!id) return;
  await closeIxProfile(id, opts);
  await post('profile-delete', { profile_id: id }, opts).catch(() => {});
}

/** Updates custom proxy on an existing saved ixBrowser profile in-place (preserving cookies & fingerprint). */
export async function updateIxProfileProxy(profileId, proxy_config, opts) {
  const id = Number(profileId);
  if (!id || !proxy_config || proxy_config.proxy_type === 'direct' || !proxy_config.proxy_ip) return false;
  await closeIxProfile(id, opts);
  try {
    await post(
      'profile-update-proxy-for-custom-proxy',
      {
        profile_id: id,
        proxy_info: proxy_config,
      },
      opts
    );
    return true;
  } catch {
    try {
      await post('profile-update', { profile_id: id, proxy_config }, opts);
      return true;
    } catch {
      return false;
    }
  }
}

/** Env SFBOT_IX_PROFILE_ID, or sheet field ixProfileId (manual / legacy runs). */
export function resolveIxProfileId({ data } = {}) {
  const fromEnv = process.env.SFBOT_IX_PROFILE_ID;
  if (fromEnv != null && String(fromEnv).trim() !== '') return Number(fromEnv);
  if (data && typeof data === 'object') {
    for (const key of ['ixProfileId', 'ixbrowserProfileId', 'profile_id', 'profileId']) {
      const v = data[key];
      if (v != null && String(v).trim() !== '') return Number(v);
    }
  }
  return null;
}