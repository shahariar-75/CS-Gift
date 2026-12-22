/**
 * Resolve a proxy for one signup row: sheet columns first, then the selected
 * auto-proxy provider (LokiProxy or ProxyShare) when the proxy cell is empty.
 */

import net from 'node:net';
import { loadDotEnv } from './firstmail.js';
import { setRow } from './sheetstore.js';

loadDotEnv();

function trim(v) {
  return v == null ? '' : String(v).trim();
}

export function normalizeProxyProvider(raw) {
  const s = trim(raw).toLowerCase();
  if (s === 'proxyshare' || s === 'proxy-share' || s === 'ps') return 'proxyshare';
  if (s === 'loki' || s === 'lokiproxy' || s === 'loki-proxy') return 'loki';
  return '';
}

let runtimeProxyProvider = '';

export function isLokiConfigured() {
  loadDotEnv();
  return Boolean(trim(process.env.LOKI_PROXY_USER) && trim(process.env.LOKI_PROXY_PASSWORD));
}

export function isProxyShareConfigured() {
  loadDotEnv();
  return Boolean(trim(process.env.PROXYSHARE_USER) && trim(process.env.PROXYSHARE_PASSWORD));
}

export function getProxyProvider() {
  loadDotEnv();
  const explicit =
    normalizeProxyProvider(runtimeProxyProvider) || normalizeProxyProvider(process.env.SFBOT_PROXY_PROVIDER);
  if (explicit) return explicit;
  if (!isLokiConfigured() && isProxyShareConfigured()) return 'proxyshare';
  return 'loki';
}

export function setProxyProvider(provider) {
  const next = normalizeProxyProvider(provider) || 'loki';
  runtimeProxyProvider = next;
  process.env.SFBOT_PROXY_PROVIDER = next;
  return next;
}

export function getProxyProviderStatus() {
  const provider = getProxyProvider();
  const lokiConfigured = isLokiConfigured();
  const proxyShareConfigured = isProxyShareConfigured();
  const activeConfigured = provider === 'proxyshare' ? proxyShareConfigured : lokiConfigured;
  return {
    provider,
    activeConfigured,
    anyConfigured: Boolean(lokiConfigured || proxyShareConfigured),
    lokiConfigured,
    proxyShareConfigured,
  };
}

function defaultProxyType() {
  return 'socks5';
}

/** Parse common proxy string formats into ixBrowser custom proxy fields. */
export function parseProxyString(raw, defaultType = defaultProxyType()) {
  const s = trim(raw);
  if (!s) return null;

  let type = defaultType || 'http';
  let rest = s;
  const scheme = rest.match(/^(https?|socks5|socks4):\/\//i);
  if (scheme) {
    type = scheme[1].toLowerCase().replace('socks4', 'socks5');
    rest = rest.slice(scheme[0].length);
  }

  let user = '';
  let pass = '';
  let hostPort = rest;
  const at = rest.lastIndexOf('@');
  if (at > 0) {
    const auth = rest.slice(0, at);
    hostPort = rest.slice(at + 1);
    const ci = auth.indexOf(':');
    if (ci >= 0) {
      user = auth.slice(0, ci);
      pass = auth.slice(ci + 1);
    } else user = auth;
  }

  const parts = hostPort.split(':');
  if (parts.length < 2) return null;

  let host;
  let port;
  // IPv4 host:port:user:pass (e.g. 207.71.89.247:9736:user:pass)
  if (parts.length >= 4 && !user && /^\d{1,3}(\.\d{1,3}){3}$/.test(parts[0])) {
    host = parts[0];
    port = parts[1];
    user = parts[2];
    pass = parts.slice(3).join(':');
  } else if (parts.length === 2) {
    host = parts[0];
    port = parts[1];
  } else if (parts.length === 3 && !user) {
    host = parts[0];
    port = parts[1];
    user = parts[2];
  } else {
    host = parts[0];
    port = parts[1];
    if (parts.length >= 4 && !user) {
      user = parts[2];
      pass = parts.slice(3).join(':');
    }
  }

  const out = {
    proxy_mode: 2,
    proxy_type: type === 'https' ? 'https' : type === 'http' ? 'http' : 'socks5',
    proxy_ip: host,
    proxy_port: String(port),
    proxy_check_line: 'global_line',
  };
  if (user) out.proxy_user = user;
  if (pass) out.proxy_password = pass;
  return out;
}

/** Build proxy_config from sheet row fields. */
export function proxyFromSheetData(data) {
  if (!data || typeof data !== 'object') return null;

  const single = trim(data.proxy || data.proxyUrl || data.proxyLine);
  if (single) {
    const type = trim(data.proxyType || data.proxy_type) || defaultProxyType();
    return parseProxyString(single, type);
  }

  const host = trim(data.proxyIp || data.proxyHost || data.proxy_ip);
  const port = trim(data.proxyPort || data.proxy_port);
  if (!host || !port) return null;

  const cfg = {
    proxy_mode: 2,
    proxy_type: trim(data.proxyType || data.proxy_type) || defaultProxyType(),
    proxy_ip: host,
    proxy_port: String(port),
    proxy_check_line: trim(data.proxyCheckLine) || 'global_line',
  };
  const user = trim(data.proxyUser || data.proxy_user);
  const pass = trim(data.proxyPassword || data.proxy_password);
  if (user) cfg.proxy_user = user;
  if (pass) cfg.proxy_password = pass;
  return cfg;
}

const LOKI_STATE = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado',
  CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho',
  IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana',
  ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi',
  MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'NewHampshire', NJ: 'NewJersey',
  NM: 'NewMexico', NY: 'NewYork', NC: 'NorthCarolina', ND: 'NorthDakota', OH: 'Ohio', OK: 'Oklahoma',
  OR: 'Oregon', PA: 'Pennsylvania', RI: 'RhodeIsland', SC: 'SouthCarolina', SD: 'SouthDakota',
  TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington',
  WV: 'WestVirginia', WI: 'Wisconsin', WY: 'Wyoming', DC: 'WashingtonDC',
};

function lokiToken(value) {
  return String(value || '')
    .replace(/[^a-zA-Z\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join('');
}

export function isLokiStickyProxy(raw) {
  const s = trim(raw);
  if (!s) return false;
  const host = trim(process.env.LOKI_PROXY_HOST) || 'global.rp.linkup.onl';
  return (
    /-zone-custom-region-|-session-\d+-/i.test(s) ||
    Boolean(host && s.toLowerCase().includes(host.toLowerCase()))
  );
}

export function isProxyShareStickyProxy(raw) {
  const s = trim(raw);
  if (!s) return false;
  const host = trim(process.env.PROXYSHARE_HOST) || 'proxy.proxyshare.com';
  return (
    /_area-[a-z]{2}(?:_state-|_city-|_session-)|_session-[a-z0-9]+_life-\d+/i.test(s) ||
    Boolean(host && s.toLowerCase().includes(host.toLowerCase()))
  );
}

export function isManagedStickyProxy(raw) {
  return isLokiStickyProxy(raw) || isProxyShareStickyProxy(raw);
}

function extractStickySession(raw) {
  const str = String(raw || '');
  const lokiMatch = str.match(/-session-(\d+)-/i);
  if (lokiMatch) return lokiMatch[1];
  const psMatch = str.match(/_session-([a-z0-9]+)(?:_|:|@|$)/i);
  return psMatch ? psMatch[1] : '';
}

function randomSessionToken(exclude = '') {
  let session = '';
  for (let i = 0; i < 10; i++) {
    session = String(Math.floor(10000000 + Math.random() * 90000000));
    if (session !== exclude) break;
  }
  return session;
}

/** Sticky Loki residential proxy for the row's US state and city. */
export function lokiProxyLine(data, { excludeSession = '', preferStateWide = false } = {}) {
  loadDotEnv();
  const userId = trim(process.env.LOKI_PROXY_USER);
  const password = trim(process.env.LOKI_PROXY_PASSWORD);
  const host = trim(process.env.LOKI_PROXY_HOST) || 'global.rp.linkup.onl';
  const port = trim(process.env.LOKI_PROXY_PORT) || '10000';
  if (!userId || !password) return null;
  const stateCode = trim(data?.state).toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);
  if (stateCode === 'WI' || stateCode === 'VT') return null;
  const state = LOKI_STATE[stateCode];
  const city = preferStateWide ? '' : lokiToken(data?.city);
  if (!state) return null;
  const session = randomSessionToken(excludeSession);
  const minutes = trim(process.env.LOKI_PROXY_SESS_MINUTES) || '180';
  let user = `${userId}-zone-custom-region-US-st-${state}`;
  if (city) user += `-city-${city}`;
  user += `-session-${session}-sessTime-${minutes}-sessAuto-1`;
  return {
    provider: 'loki',
    line: `${host}:${port}:${user}:${password}`,
    label: city ? `${city}, ${stateCode}` : `${stateCode} (state-wide)`,
    session,
  };
}

/* Cache small rural US towns that returned HTTP 503 on ProxyShare so subsequent rows fall back to state-wide in 0ms */
const unsupportedProxyShareCities = new Set();

function probeProxyShareTunnel({ host, port, user, password, timeoutMs = 5000 }) {
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    const socket = new net.Socket();

    const done = (result) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.on('connect', () => {
      const auth = 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
      /* Use a tiny 8-byte plain-HTTP probe (rather than CONNECT, which ProxyShare acks optimistically at the edge)
         so ProxyShare allocates the real residential city exit peer and immediately returns 503 if a small town has no node */
      const reqHead =
        'GET http://detectportal.firefox.com/success.txt HTTP/1.1\r\n' +
        'Host: detectportal.firefox.com\r\n' +
        `Proxy-Authorization: ${auth}\r\n` +
        'Connection: close\r\n\r\n';
      socket.write(reqHead);
    });

    socket.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      const m = buf.match(/^HTTP\/1\.[01]\s+(\d{3})\b/i);
      if (m) {
        const code = Number(m[1]);
        done({ ok: code === 200, statusCode: code, rawHead: buf.slice(0, 180) });
      } else if (buf.length > 256) {
        done({ ok: false, statusCode: 502, rawHead: buf.slice(0, 180) });
      }
    });

    socket.on('timeout', () => done({ ok: true, statusCode: 0, timedOut: true }));
    socket.on('error', () => done({ ok: true, statusCode: 0, networkErr: true }));
    socket.on('close', () => done({ ok: true, statusCode: 0 }));

    socket.connect(Number(port) || 5959, host);
  });
}

/**
 * Sticky ProxyShare residential proxy for the row's US state and city,
 * with automatic City -> State fallback when a small rural town has no active node (HTTP 503).
 */
export async function proxyShareProxyLine(
  data,
  { excludeSession = '', preferStateWide = false, skipCityProbe = false } = {}
) {
  loadDotEnv();
  const userId = trim(process.env.PROXYSHARE_USER);
  const password = trim(process.env.PROXYSHARE_PASSWORD);
  const host = trim(process.env.PROXYSHARE_HOST) || 'proxy.proxyshare.com';
  const port = trim(process.env.PROXYSHARE_PORT) || '5959';
  if (!userId || !password) return null;

  const stateCode = trim(data?.state).toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);
  if (stateCode === 'WI' || stateCode === 'VT') return null;
  const state = LOKI_STATE[stateCode];
  if (!state) return null;

  const rawCityToken = preferStateWide ? '' : lokiToken(data?.city);
  const cityCacheKey = rawCityToken ? `${state}:${rawCityToken}`.toLowerCase() : '';
  const useCity = Boolean(rawCityToken && !unsupportedProxyShareCities.has(cityCacheKey));
  const minutes = trim(process.env.PROXYSHARE_SESS_MINUTES) || '60';

  const buildCandidate = (cityToken, prevSess = '') => {
    const session = randomSessionToken(prevSess);
    let user = `${userId}_area-US_state-${state}`;
    if (cityToken) user += `_city-${cityToken}`;
    user += `_session-${session}_life-${minutes}`;
    return {
      provider: 'proxyshare',
      user,
      line: `${host}:${port}:${user}:${password}`,
      label: cityToken ? `${cityToken}, ${stateCode}` : `${stateCode} (state-wide)`,
      session,
    };
  };

  if (useCity) {
    const cityCandidate = buildCandidate(rawCityToken, excludeSession);
    if (skipCityProbe) {
      return cityCandidate;
    }
    const probe = await probeProxyShareTunnel({
      host,
      port,
      user: cityCandidate.user,
      password,
    });
    if (probe.statusCode === 407) {
      throw new Error(
        'ProxyShare rejected the username or password (HTTP 407). Check ProxyShare Username & Password in top-bar Keys.'
      );
    }
    if (probe.ok || probe.statusCode !== 503) {
      return cityCandidate;
    }
    /* Small town had no active IP in ProxyShare's pool (HTTP 503) — cache and fall back to same-state immediately */
    unsupportedProxyShareCities.add(cityCacheKey);
    console.log(
      `ProxyShare has no active residential IP in ${rawCityToken}, ${stateCode} — falling back automatically to ${stateCode} state-wide proxy.`
    );
    return buildCandidate('', cityCandidate.session);
  }

  return buildCandidate('', excludeSession);
}

/**
 * Strictly checks whether a saved proxy line (sticky HTTP residential session or custom SOCKS5 proxy)
 * is still alive and passing traffic right now (~0.4-4.5s).
 * - For HTTP/HTTPS proxies: sends `GET http://detectportal.firefox.com/success.txt` so both ProxyShare and LokiProxy
 *   must allocate and route through the real residential peer IP (catching expired sticky sessions, 407, 502, 503, and dead routers).
 * - For SOCKS5 proxies: performs a 3-byte SOCKS5 greeting handshake.
 */
export function isSavedProxyLineHealthy(rawProxyLine, { timeoutMs = 4500 } = {}) {
  const raw = trim(rawProxyLine);
  if (!raw) {
    return Promise.resolve({ ok: false, reason: 'missing saved proxy' });
  }
  const inferredType = isManagedStickyProxy(raw) ? 'http' : undefined;
  const cfg = parseProxyString(raw, inferredType);
  if (!cfg || !cfg.proxy_ip || !cfg.proxy_port) {
    return Promise.resolve({ ok: false, reason: 'invalid saved proxy format' });
  }

  const host = cfg.proxy_ip;
  const port = Number(cfg.proxy_port);
  if (!Number.isInteger(port) || port <= 0) {
    return Promise.resolve({ ok: false, reason: 'invalid proxy port' });
  }

  return new Promise((resolve) => {
    let settled = false;
    let buf = Buffer.alloc(0);
    const socket = new net.Socket();

    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      resolve(result);
    };

    socket.setTimeout(timeoutMs);

    if (cfg.proxy_type === 'socks5') {
      socket.on('connect', () => {
        socket.write(Buffer.from([0x05, 0x02, 0x00, 0x02]));
      });
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length >= 2) {
          const ok = buf[0] === 0x05 && buf[1] !== 0xff;
          finish(ok ? { ok: true } : { ok: false, reason: 'SOCKS5 auth method rejected' });
        }
      });
    } else {
      socket.on('connect', () => {
        const hasAuth = Boolean(cfg.proxy_user || cfg.proxy_password);
        const authHeader = hasAuth
          ? `Proxy-Authorization: Basic ${Buffer.from(`${cfg.proxy_user || ''}:${cfg.proxy_password || ''}`).toString('base64')}\r\n`
          : '';
        const reqHead =
          'GET http://detectportal.firefox.com/success.txt HTTP/1.1\r\n' +
          'Host: detectportal.firefox.com\r\n' +
          authHeader +
          'Connection: close\r\n\r\n';
        socket.write(reqHead);
      });
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const headStr = buf.toString('latin1', 0, Math.min(buf.length, 320));
        const m = headStr.match(/^HTTP\/1\.[01]\s+(\d{3})\b/i);
        if (m) {
          const code = Number(m[1]);
          finish(
            code === 200
              ? { ok: true, statusCode: 200 }
              : { ok: false, statusCode: code, reason: `HTTP ${code}` }
          );
        } else if (buf.length > 320) {
          finish({ ok: false, reason: 'non-HTTP response from proxy' });
        }
      });
    }

    socket.on('timeout', () => finish({ ok: false, reason: 'proxy session timed out' }));
    socket.on('error', (err) => finish({ ok: false, reason: err?.code || err?.message || 'proxy connection error' }));
    socket.on('close', () => finish({ ok: false, reason: 'proxy closed connection before replying' }));

    socket.connect(port, host);
  });
}

/**
 * Optional remote proxy pool. Set SFBOT_PROXY_API_URL (GET or POST JSON).
 * Response: { proxy } string, or { proxyIp, proxyPort, proxyUser, proxyPassword, proxyType }.
 * Query/body includes row fields when POST (merged with { rowIndex, sheetId }).
 */
export async function fetchProxyFromApi(data, sheetContext) {
  const url = trim(process.env.SFBOT_PROXY_API_URL);
  if (!url) return null;

  const method = (process.env.SFBOT_PROXY_API_METHOD || 'GET').toUpperCase();
  const headers = { accept: 'application/json' };
  const apiKey = trim(process.env.SFBOT_PROXY_API_KEY);
  if (apiKey) headers.authorization = apiKey.startsWith('Bearer ') ? apiKey : `Bearer ${apiKey}`;

  let res;
  if (method === 'POST') {
    res = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ ...(data || {}), ...(sheetContext || {}) }),
    });
  } else {
    const u = new URL(url);
    if (data?.email) u.searchParams.set('email', data.email);
    if (sheetContext?.rowIndex != null) u.searchParams.set('rowIndex', String(sheetContext.rowIndex));
    if (sheetContext?.sheetId) u.searchParams.set('sheetId', sheetContext.sheetId);
    res = await fetch(u, { headers });
  }
  if (!res.ok) throw new Error(`Proxy API HTTP ${res.status}`);
  const json = await res.json();
  if (json.proxy) return parseProxyString(json.proxy, json.proxyType || 'socks5');
  return proxyFromSheetData(json);
}

export async function resolveProxyForAccount(data, sheetContext) {
  const attempt = Number(data?._profileAttempt) || 0;
  const rotate = Boolean(data?._rotateProxy) || attempt > 0;
  const existingSingle = trim(data?.proxy || data?.proxyUrl || data?.proxyLine);
  const prevSession = extractStickySession(data?._prevProxy || existingSingle);

  if (!rotate && !isManagedStickyProxy(existingSingle)) {
    const fromSheet = proxyFromSheetData(data);
    if (fromSheet) return fromSheet;
  }

  const selectedProvider = getProxyProvider();
  const providerOrder =
    selectedProvider === 'proxyshare' ? ['proxyshare', 'loki'] : ['loki', 'proxyshare'];

  for (const provider of providerOrder) {
    const built =
      provider === 'proxyshare'
        ? await proxyShareProxyLine(data, {
            excludeSession: prevSession,
            preferStateWide: attempt >= 2,
          })
        : lokiProxyLine(data, {
            excludeSession: prevSession,
            preferStateWide: attempt >= 2,
          });
    if (!built) continue;
    const providerTitle = provider === 'proxyshare' ? 'ProxyShare' : 'Loki';
    const cfg = parseProxyString(built.line, 'http');
    if (!cfg) throw new Error(`Could not build the ${providerTitle} proxy for this row.`);
    if (sheetContext?.sheetId != null && sheetContext.rowIndex != null) {
      setRow(sheetContext.sheetId, sheetContext.rowIndex, { proxy: built.line });
    }
    if (data && typeof data === 'object') data.proxy = built.line;
    console.log(
      `${providerTitle} proxy for ${built.label} (${cfg.proxy_ip}:${cfg.proxy_port}, session ${built.session}, sticky HTTP).`
    );
    return cfg;
  }

  const fromApi = await fetchProxyFromApi(data, sheetContext);
  if (fromApi) return fromApi;

  if (rotate && (/-session-\d+-/i.test(existingSingle) || /_session-[a-z0-9]+_/i.test(existingSingle))) {
    const nextSession = randomSessionToken(prevSession);
    const rotatedLine = existingSingle
      .replace(/-session-\d+-/i, `-session-${nextSession}-`)
      .replace(/_session-[a-z0-9]+_/i, `_session-${nextSession}_`);
    const type = trim(data?.proxyType || data?.proxy_type) || 'http';
    const cfg = parseProxyString(rotatedLine, type);
    if (cfg) {
      if (sheetContext?.sheetId != null && sheetContext.rowIndex != null) {
        setRow(sheetContext.sheetId, sheetContext.rowIndex, { proxy: rotatedLine });
      }
      if (data && typeof data === 'object') data.proxy = rotatedLine;
      console.log(`Rotated sticky proxy session to ${nextSession} (${cfg.proxy_ip}:${cfg.proxy_port}).`);
      return cfg;
    }
  }

  const fallbackFromSheet = proxyFromSheetData(data);
  if (fallbackFromSheet) return fallbackFromSheet;

  if (process.env.SFBOT_PROXY_API_URL) {
    throw new Error('Proxy API returned no proxy for this row (add proxy column or fix the API).');
  }
  return {
    proxy_mode: 2,
    proxy_type: 'direct',
    proxy_check_line: 'global_line',
  };
}