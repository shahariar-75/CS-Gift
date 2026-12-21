/**
 * MostLogin Local API (http://127.0.0.1:30898).
 * Requires the MostLogin app running, logged in, with Local API enabled.
 * The API key is the one MostLogin stores after Local API is authorized.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadDotEnv } from './firstmail.js';
import { resolveProxyForAccount } from './proxy.js';

loadDotEnv();

const DEFAULT_HOST = process.env.MOSTLOGIN_HOST || '127.0.0.1';
const DEFAULT_PORT = Number(process.env.MOSTLOGIN_PORT || 30898);

function trim(v) {
  return v == null ? '' : String(v).trim();
}

function baseUrl() {
  return `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;
}

function dbPath() {
  if (process.env.MOSTLOGIN_DB) return process.env.MOSTLOGIN_DB;
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'MostLogin', 'db.sqlite');
}

function queryMostLoginSqlite(runFn) {
  const p = dbPath();
  if (!fs.existsSync(p)) return null;
  try {
    const db = new DatabaseSync(p, { readOnly: true });
    try {
      return runFn(db);
    } finally {
      db.close();
    }
  } catch {
    /* Fallback to a short-lived temp copy if MostLogin currently holds an exclusive/WAL lock on db.sqlite */
    const snap = path.join(os.tmpdir(), `csgift-ml-${process.pid}-${Date.now()}.sqlite`);
    try {
      fs.copyFileSync(p, snap);
      if (fs.existsSync(`${p}-wal`)) fs.copyFileSync(`${p}-wal`, `${snap}-wal`);
      const db2 = new DatabaseSync(snap, { readOnly: true });
      try {
        return runFn(db2);
      } finally {
        db2.close();
      }
    } catch {
      return null;
    } finally {
      try { fs.rmSync(snap, { force: true }); } catch {}
      try { fs.rmSync(`${snap}-wal`, { force: true }); } catch {}
    }
  }
}

let cachedApiKey = '';
let cachedApiKeyAt = 0;
let cachedCoreVersions = null;
let cachedCoreVersionsAt = 0;
let cachedFolderId = '';
let cachedFolderIdAt = 0;
let cachedReachableAt = 0;
let inflightFolderPromise = null;

export function mostLoginApiKey({ forceRefresh = false } = {}) {
  const fromEnv = trim(process.env.MOSTLOGIN_API_KEY);
  if (fromEnv) return fromEnv;
  if (!forceRefresh && cachedApiKey && Date.now() - cachedApiKeyAt < 60_000) {
    return cachedApiKey;
  }
  try {
    const row = queryMostLoginSqlite((db) =>
      db.prepare("SELECT value FROM client_settings WHERE key = 'apiKey'").get()
    );
    if (!row?.value) return '';
    const parsed = JSON.parse(row.value);
    cachedApiKey = trim(parsed);
    cachedApiKeyAt = Date.now();
    return cachedApiKey;
  } catch {
    return '';
  }
}

function installedCoreVersions() {
  const fromEnv = trim(process.env.MOSTLOGIN_CORE_VERSION);
  if (fromEnv) return [fromEnv];
  if (cachedCoreVersions && Date.now() - cachedCoreVersionsAt < 300_000) {
    return cachedCoreVersions;
  }
  try {
    const rows =
      queryMostLoginSqlite((db) =>
        db.prepare("SELECT core_version FROM core_product WHERE LOWER(product) = 'chrome'").all()
      ) || [];
    const versions = [...new Set(rows.map((r) => String(r.core_version || '').trim()).filter((v) => /^\d+$/.test(v)))];
    versions.sort((a, b) => Number(b) - Number(a));
    if (versions.length) {
      cachedCoreVersions = versions;
      cachedCoreVersionsAt = Date.now();
      return versions;
    }
  } catch {
    /* use recent kernels the client is likely to have */
  }
  return ['158', '157', '156', '155', '154', '152', '150', '148', '145', '140', '136'];
}

export function profileDisplayName(data) {
  const first = trim(data?.firstName || data?.first_name);
  const last = trim(data?.lastName || data?.last_name);
  let name = [first, last].filter(Boolean).join(' ');
  if (!name) name = trim(data?.email || data?.name || 'Signup').split('@')[0];
  return name.slice(0, 80) || 'Signup';
}

let mostLoginNextDispatchAt = 0;
const MIN_MOSTLOGIN_DISPATCH_GAP_MS = 140;
const MAX_CONCURRENT_META_CALLS = 6;
const MAX_CONCURRENT_OPEN_CALLS = 6;
let activeMetaCalls = 0;
let activeOpenCalls = 0;
const waitingMetaWaiters = [];
const waitingOpenWaiters = [];

function acquireSlot(isOpenCall) {
  if (isOpenCall) {
    if (activeOpenCalls < MAX_CONCURRENT_OPEN_CALLS) {
      activeOpenCalls += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => waitingOpenWaiters.push(resolve));
  }
  if (activeMetaCalls < MAX_CONCURRENT_META_CALLS) {
    activeMetaCalls += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => waitingMetaWaiters.push(resolve));
}

function releaseSlot(isOpenCall) {
  if (isOpenCall) {
    const next = waitingOpenWaiters.shift();
    if (next) next();
    else activeOpenCalls = Math.max(0, activeOpenCalls - 1);
    return;
  }
  const next = waitingMetaWaiters.shift();
  if (next) next();
  else activeMetaCalls = Math.max(0, activeMetaCalls - 1);
}

async function scheduleMostLoginCall(apiPath, fn) {
  const isOpenCall = apiPath === '/api/browser/openBrowser';
  await acquireSlot(isOpenCall);
  try {
    const now = Date.now();
    const slot = Math.max(now, mostLoginNextDispatchAt);
    mostLoginNextDispatchAt = slot + MIN_MOSTLOGIN_DISPATCH_GAP_MS;
    const waitMs = slot - now;
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    return await fn();
  } finally {
    releaseSlot(isOpenCall);
  }
}

export async function post(apiPath, body = {}, { timeoutMs = 120_000 } = {}) {
  let key = mostLoginApiKey();
  if (!key) {
    throw new Error(
      'MostLogin API key is missing. In MostLogin open Local API and choose Authorize, then try again.'
    );
  }
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      return await scheduleMostLoginCall(apiPath, async () => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const res = await fetch(`${baseUrl()}${apiPath}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: key },
            body: JSON.stringify(body ?? {}),
            signal: ctrl.signal,
          });
          const text = await res.text();
          let json = null;
          if (text) {
            try {
              json = JSON.parse(text);
            } catch {
              json = { message: text };
            }
          }
          if (res.status === 401) {
            cachedApiKey = '';
            cachedApiKeyAt = 0;
            key = mostLoginApiKey({ forceRefresh: true }) || key;
            throw new Error('MostLogin rejected the API key. In MostLogin open Local API and authorize again.');
          }
          if (res.status >= 400) {
            const message = json?.message || json?.error || text || 'unknown error';
            const err = new Error(`MostLogin ${apiPath} failed (${res.status}): ${message}`);
            err.status = res.status;
            throw err;
          }
          return json;
        } catch (err) {
          if (err.name === 'AbortError') throw new Error(`MostLogin ${apiPath} timed out after ${timeoutMs}ms`);
          throw err;
        } finally {
          clearTimeout(t);
        }
      });
    } catch (err) {
      const rateLimited =
        err?.status === 429 || /frequent requests|try again later|too many/i.test(String(err?.message || ''));
      if (rateLimited && attempt < 5) {
        const backoffMs = 900 + attempt * 450;
        mostLoginNextDispatchAt = Math.max(mostLoginNextDispatchAt, Date.now() + backoffMs);
        await new Promise((r) => setTimeout(r, backoffMs));
        continue;
      }
      throw err;
    }
  }
}

async function fetchAndCacheFolderId({ timeoutMs = 15_000 } = {}) {
  if (inflightFolderPromise) return inflightFolderPromise;
  inflightFolderPromise = (async () => {
    try {
      const data = await post('/api/folder/list', { page: 1, pageSize: 50 }, { timeoutMs });
      cachedReachableAt = Date.now();
      const list = Array.isArray(data?.list) ? data.list : [];
      const id = trim(list[0]?.id);
      if (id) {
        cachedFolderId = id;
        cachedFolderIdAt = Date.now();
      }
      return id;
    } finally {
      inflightFolderPromise = null;
    }
  })();
  return inflightFolderPromise;
}

export async function mostLoginApiReachable() {
  if (!mostLoginApiKey()) return false;
  if (cachedReachableAt && Date.now() - cachedReachableAt < 15_000) {
    return true;
  }
  try {
    await fetchAndCacheFolderId({ timeoutMs: 5000 });
    return true;
  } catch {
    cachedReachableAt = 0;
    return false;
  }
}

async function resolveFolderId() {
  const fromEnv = trim(process.env.MOSTLOGIN_FOLDER_ID);
  if (fromEnv) return fromEnv;
  if (cachedFolderId && Date.now() - cachedFolderIdAt < 120_000) {
    return cachedFolderId;
  }
  let id = await fetchAndCacheFolderId({ timeoutMs: 30_000 });
  if (!id) {
    /* Brand-new MostLogin installs may start with 0 folders — auto-create a default "CS GIFT" folder */
    for (const ep of ['/api/folder/create', '/api/folder/add', '/api/folder/createFolder']) {
      const created = await post(ep, { title: 'CS GIFT', name: 'CS GIFT' }, { timeoutMs: 10_000 }).catch(() => null);
      const cid = trim(created?.id || created?.data?.id);
      if (cid) {
        id = cid;
        break;
      }
    }
    if (!id) {
      id = await fetchAndCacheFolderId({ timeoutMs: 10_000 });
    }
  }
  if (id) {
    cachedFolderId = id;
    cachedFolderIdAt = Date.now();
  }
  return id || '0';
}

function mostLoginProxyBody(profileId, proxy) {
  if (!proxy || proxy.proxy_type === 'direct' || !proxy.proxy_ip || !proxy.proxy_port) return null;
  const protocol = proxy.proxy_type === 'https' ? 'https' : proxy.proxy_type === 'socks5' ? 'socks5' : 'http';
  const body = {
    ids: [profileId],
    protocol,
    host: proxy.proxy_ip,
    port: Number(proxy.proxy_port),
    proxyMethod: 0,
  };
  if (proxy.proxy_user) body.proxyUsername = proxy.proxy_user;
  if (proxy.proxy_password) body.proxyPassword = proxy.proxy_password;
  return body;
}

/** Create a MostLogin profile for one sheet row and attach its proxy. */
export async function createMostLoginProfile({ data, sheetContext }) {
  const proxy = await resolveProxyForAccount(data, sheetContext);
  const name = profileDisplayName(data);
  const folderId = await resolveFolderId();
  const cores = installedCoreVersions();
  let lastErr = null;
  for (const coreVersion of cores) {
    let profileId = '';
    try {
      const createPayload = {
        os: 'Win32',
        product: 'chrome',
        title: name,
        coreVersion: String(coreVersion),
      };
      if (folderId && folderId !== '0') {
        createPayload.folderId = folderId;
      }
      let created = await post('/api/profile/quickCreateProfile', createPayload).catch(async (e) => {
        if (folderId === '0') {
          return await post('/api/profile/quickCreateProfile', { ...createPayload, folderId: '0' });
        }
        throw e;
      });
      profileId = trim(created?.id);
      if (!/^[0-9a-f]{32}$/i.test(profileId)) {
        throw new Error('MostLogin quickCreateProfile did not return a profile id');
      }
      const proxyBody = mostLoginProxyBody(profileId, proxy);
      if (proxyBody) await post('/api/profile/updateProfileBaseProxy', proxyBody);
      console.log(`Created MostLogin profile ${profileId}: "${name}" (core ${coreVersion})`);
      return profileId;
    } catch (err) {
      lastErr = err;
      if (profileId) await deleteMostLoginProfile(profileId);
    }
  }
  throw lastErr || new Error('Could not create a MostLogin profile');
}

export async function openMostLoginProfile(profileId, { startUrl } = {}) {
  const id = trim(profileId);
  if (!/^[0-9a-f]{32}$/i.test(id)) throw new Error('MostLogin profile id is required');
  const body = { profileId: id, ignoreStartUrls: true };
  const url = trim(startUrl);
  if (url) body.urls = [url];
  const data = await post('/api/browser/openBrowser', body);
  if (!data?.ws) throw new Error('MostLogin openBrowser did not return a CDP ws endpoint');
  return { profileId: id, ws: data.ws, debuggingPort: data.port, pid: data.pid };
}

export async function closeMostLoginProfile(profileId) {
  const id = trim(profileId);
  if (!/^[0-9a-f]{32}$/i.test(id)) return;
  await post('/api/browser/closeProfiles', { profileIds: [id] }).catch(() => {});
}

/** Close the window, then permanently delete the profile and its local data. */
export async function deleteMostLoginProfile(profileId) {
  const id = trim(profileId);
  if (!/^[0-9a-f]{32}$/i.test(id)) return;
  await closeMostLoginProfile(id);
  let last = null;
  for (let i = 0; i < 10; i++) {
    const waitMs = /frequent requests|try again later|too many/i.test(String(last?.message || ''))
      ? 1400 + i * 400
      : 550;
    await new Promise((r) => setTimeout(r, waitMs));
    try {
      await post('/api/profile/deleteProfile', { ids: [id] });
      return;
    } catch (err) {
      last = err;
      const msg = String(err.message || '');
      if (/no(t)? corresponding data|not exist|not found/i.test(msg)) return;
      if (!/closing|opened|opening|frequent requests|try again later|too many/i.test(msg)) break;
    }
  }
  if (last) console.log(`MostLogin delete ${id}: ${last.message}`);
}
