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

export const DEFAULT_MOSTLOGIN_URL = 'http://127.0.0.1:30898';

function trim(v) {
  return v == null ? '' : String(v).trim();
}

export function isMostLoginEndpointUrl(val) {
  const s = trim(val);
  if (!s) return false;
  if (/^https?:\/\//i.test(s)) return true;
  return /^(?:localhost|127(?:\.\d{1,3}){3}|\d{1,3}(?:\.\d{1,3}){3})(?::\d{2,5})?(?:\/.*)?$/i.test(s);
}

export function normalizeMostLoginUrl(raw) {
  let s = trim(raw);
  if (!s) return DEFAULT_MOSTLOGIN_URL;
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    const proto = u.protocol === 'https:' ? 'https:' : 'http:';
    const host = u.hostname || '127.0.0.1';
    const port = u.port || '30898';
    return `${proto}//${host}:${port}`;
  } catch {
    return DEFAULT_MOSTLOGIN_URL;
  }
}

function candidateDbPaths() {
  const explicitDb = trim(process.env.MOSTLOGIN_DB);
  if (explicitDb) {
    const norm = path.resolve(explicitDb);
    return fs.existsSync(norm) ? [norm] : [];
  }
  const home = os.homedir();
  const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const rawList = [
    path.join(roaming, 'MostLogin', 'db.sqlite'),
    path.join(home, 'AppData', 'Roaming', 'MostLogin', 'db.sqlite'),
    path.join(local, 'MostLogin', 'db.sqlite'),
    path.join(home, 'AppData', 'Local', 'MostLogin', 'db.sqlite'),
  ].filter(Boolean);
  const seen = new Set();
  const existing = [];
  for (const p of rawList) {
    const norm = path.resolve(p);
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (fs.existsSync(norm)) existing.push(norm);
  }
  return existing;
}

function querySingleMostLoginDb(p, runFn) {
  const hasWal = fs.existsSync(`${p}-wal`);
  try {
    const db = new DatabaseSync(p, { readOnly: true });
    try {
      const res = runFn(db);
      if (res != null && res !== '' && !(Array.isArray(res) && res.length === 0)) {
        return res;
      }
      if (!hasWal) return res;
    } finally {
      db.close();
    }
  } catch {
    /* Fall through to isolated temp snapshot replay */
  }

  /* Isolated temp snapshot (without readOnly flag on temp copy so SQLite replays uncheckpointed -wal frames cleanly) */
  const snap = path.join(os.tmpdir(), `csgift-ml-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.sqlite`);
  try {
    fs.copyFileSync(p, snap);
    if (hasWal) fs.copyFileSync(`${p}-wal`, `${snap}-wal`);
    const db2 = new DatabaseSync(snap);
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
    try { fs.rmSync(`${snap}-shm`, { force: true }); } catch {}
  }
}

function queryMostLoginSqlite(runFn) {
  for (const p of candidateDbPaths()) {
    const res = querySingleMostLoginDb(p, runFn);
    if (res != null && res !== '' && !(Array.isArray(res) && res.length === 0)) {
      return res;
    }
  }
  return null;
}

function parseSqliteSettingValue(raw) {
  if (raw == null) return '';
  const str = String(raw).trim();
  if (!str) return '';
  try {
    const parsed = JSON.parse(str);
    if (typeof parsed === 'string' || typeof parsed === 'number') {
      return String(parsed).trim();
    }
  } catch {
    /* Plain unquoted value in client_settings */
  }
  return str.replace(/^["']|["']$/g, '').trim();
}

let cachedApiKey = '';
let cachedApiKeyAt = 0;
let cachedAutoKey = '';
let cachedAutoKeyAt = 0;
let cachedSqlitePort = 0;
let cachedSqlitePortAt = 0;
let cachedCoreVersions = null;
let cachedCoreVersionsAt = 0;
let cachedFolderId = '';
let cachedFolderIdAt = 0;
let cachedReachableAt = 0;
let inflightFolderPromise = null;

export function resetMostLoginCache() {
  cachedApiKey = '';
  cachedApiKeyAt = 0;
  cachedAutoKey = '';
  cachedAutoKeyAt = 0;
  cachedSqlitePort = 0;
  cachedSqlitePortAt = 0;
  cachedFolderId = '';
  cachedFolderIdAt = 0;
  cachedReachableAt = 0;
}

function readSqliteLocalPort({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedSqlitePort && Date.now() - cachedSqlitePortAt < 60_000) {
    return cachedSqlitePort;
  }
  try {
    const row = queryMostLoginSqlite((db) =>
      db.prepare("SELECT value FROM client_settings WHERE LOWER(key) = 'localserverport' LIMIT 1").get()
    );
    const n = Number(parseSqliteSettingValue(row?.value));
    if (Number.isInteger(n) && n >= 1024 && n <= 65535) {
      cachedSqlitePort = n;
      cachedSqlitePortAt = Date.now();
      return n;
    }
  } catch {}
  return 0;
}

export function mostLoginBaseUrl({ forceRefresh = false } = {}) {
  loadDotEnv();
  const explicitUrl = trim(process.env.MOSTLOGIN_URL);
  if (explicitUrl) return normalizeMostLoginUrl(explicitUrl);

  const rawKeyEnv = trim(process.env.MOSTLOGIN_API_KEY);
  if (rawKeyEnv && isMostLoginEndpointUrl(rawKeyEnv)) {
    return normalizeMostLoginUrl(rawKeyEnv);
  }

  const hostEnv = trim(process.env.MOSTLOGIN_HOST);
  const portEnv = Number(process.env.MOSTLOGIN_PORT);
  if (hostEnv || (Number.isInteger(portEnv) && portEnv > 0)) {
    const host = hostEnv || '127.0.0.1';
    const port = Number.isInteger(portEnv) && portEnv > 0 ? portEnv : 30898;
    return `http://${host}:${port}`;
  }

  const dbPort = readSqliteLocalPort({ forceRefresh });
  if (dbPort) return `http://127.0.0.1:${dbPort}`;
  return DEFAULT_MOSTLOGIN_URL;
}

function baseUrl() {
  return mostLoginBaseUrl();
}

export function readAutoDetectedMostLoginKey({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedAutoKey && Date.now() - cachedAutoKeyAt < 12_000) {
    return cachedAutoKey;
  }
  try {
    const row = queryMostLoginSqlite((db) =>
      db
        .prepare(
          "SELECT value FROM client_settings WHERE LOWER(key) IN ('apikey', 'api_key', 'localapikey', 'local_api_key') LIMIT 1"
        )
        .get()
    );
    const val = parseSqliteSettingValue(row?.value);
    if (val && !isMostLoginEndpointUrl(val)) {
      cachedAutoKey = val;
      cachedAutoKeyAt = Date.now();
      return val;
    }
  } catch {}
  if (forceRefresh) {
    cachedAutoKey = '';
    cachedAutoKeyAt = 0;
  }
  return '';
}

export function mostLoginApiKey({ forceRefresh = false } = {}) {
  loadDotEnv();
  const fromEnv = trim(process.env.MOSTLOGIN_API_KEY);
  if (fromEnv && !isMostLoginEndpointUrl(fromEnv)) return fromEnv;
  if (!forceRefresh && cachedApiKey && Date.now() - cachedApiKeyAt < 60_000) {
    return cachedApiKey;
  }
  const autoKey = readAutoDetectedMostLoginKey({ forceRefresh });
  if (autoKey) {
    cachedApiKey = autoKey;
    cachedApiKeyAt = Date.now();
    return cachedApiKey;
  }
  return '';
}

export function getMostLoginKeyStatus({ forceRefresh = false } = {}) {
  loadDotEnv();
  const rawEnv = trim(process.env.MOSTLOGIN_API_KEY);
  const manualKey = rawEnv && !isMostLoginEndpointUrl(rawEnv) ? rawEnv : '';
  const autoKey = readAutoDetectedMostLoginKey({ forceRefresh });
  return {
    apiUrl: mostLoginBaseUrl({ forceRefresh }),
    manualKey,
    autoKey,
    dbFound: candidateDbPaths().length > 0,
  };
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
  if (!key) key = mostLoginApiKey({ forceRefresh: true });
  let retriedFreshKey = false;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      return await scheduleMostLoginCall(apiPath, async () => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const endpoint = baseUrl();
          const headers = { 'content-type': 'application/json' };
          if (key) headers.authorization = key;
          const res = await fetch(`${endpoint}${apiPath}`, {
            method: 'POST',
            headers,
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
          const missingAuthHeader =
            res.status === 400 && /required property\s+'authorization'|invalid api key/i.test(text);
          if (res.status === 401 || missingAuthHeader) {
            cachedApiKey = '';
            cachedApiKeyAt = 0;
            const refreshed = mostLoginApiKey({ forceRefresh: true });
            if (!retriedFreshKey && refreshed && refreshed !== key) {
              key = refreshed;
              retriedFreshKey = true;
              const retryErr = new Error('RETRY_FRESH_MOSTLOGIN_KEY');
              retryErr.retryFreshKey = true;
              throw retryErr;
            }
            const manualEnv = trim(process.env.MOSTLOGIN_API_KEY);
            const hasManualKey = Boolean(manualEnv && !isMostLoginEndpointUrl(manualEnv));
            const authMsg = !key
              ? `MostLogin Local API (${endpoint}) requires an API Key: open MostLogin → API (left sidebar) → click Authorize, or paste the API Key into CS GIFT → Keys.`
              : hasManualKey
                ? `MostLogin rejected the API Key saved in CS GIFT → Keys. Open CS GIFT → Keys and clear MostLogin API Key (for automatic detection) or paste the current key from MostLogin → API.`
                : `MostLogin rejected the Local API Key at ${endpoint}. Open MostLogin → API (left sidebar), click Authorize again, then retry.`;
            const authErr = new Error(authMsg);
            authErr.status = 401;
            authErr.isAuthError = true;
            throw authErr;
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
      if (err?.retryFreshKey) {
        continue;
      }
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

export async function ensureMostLoginReady() {
  if (cachedReachableAt && Date.now() - cachedReachableAt < 15_000) {
    return true;
  }
  try {
    await fetchAndCacheFolderId({ timeoutMs: 6000 });
    return true;
  } catch (err) {
    cachedReachableAt = 0;
    if (err?.isAuthError) throw err;
    const endpoint = baseUrl();
    throw new Error(
      `MostLogin Local API is not reachable at ${endpoint}. Open MostLogin, stay logged in, and make sure Local API is enabled.`
    );
  }
}

export async function mostLoginApiReachable() {
  try {
    await ensureMostLoginReady();
    return true;
  } catch {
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

/** Updates the proxy on an existing saved MostLogin profile in-place (preserving cookies & fingerprint). */
export async function updateMostLoginProfileProxy(profileId, proxy) {
  const id = trim(profileId);
  if (!/^[0-9a-f]{32}$/i.test(id)) return false;
  const proxyBody = mostLoginProxyBody(id, proxy);
  if (!proxyBody) return false;
  await closeMostLoginProfile(id);
  await post('/api/profile/updateProfileBaseProxy', proxyBody);
  return true;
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
