/**
 * Resolve a proxy for one signup row: sheet columns first, then Loki when the proxy cell is empty.
 */

import { loadDotEnv } from './firstmail.js';
import { setRow } from './sheetstore.js';

loadDotEnv();

function trim(v) {
  return v == null ? '' : String(v).trim();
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

function extractLokiSession(raw) {
  const m = String(raw || '').match(/-session-(\d+)-/i);
  return m ? m[1] : '';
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
    line: `${host}:${port}:${user}:${password}`,
    label: city ? `${city}, ${stateCode}` : `${stateCode} (state-wide)`,
    session,
  };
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
  const prevSession = extractLokiSession(data?._prevProxy || existingSingle);

  if (!rotate && !isLokiStickyProxy(existingSingle)) {
    const fromSheet = proxyFromSheetData(data);
    if (fromSheet) return fromSheet;
  }

  const loki = lokiProxyLine(data, {
    excludeSession: prevSession,
    preferStateWide: attempt >= 2,
  });
  if (loki) {
    const cfg = parseProxyString(loki.line, 'http');
    if (!cfg) throw new Error('Could not build the Loki proxy for this row.');
    if (sheetContext?.sheetId != null && sheetContext.rowIndex != null) {
      setRow(sheetContext.sheetId, sheetContext.rowIndex, { proxy: loki.line });
    }
    if (data && typeof data === 'object') data.proxy = loki.line;
    console.log(`Loki proxy for ${loki.label} (${cfg.proxy_ip}:${cfg.proxy_port}, session ${loki.session}, sticky HTTP).`);
    return cfg;
  }

  const fromApi = await fetchProxyFromApi(data, sheetContext);
  if (fromApi) return fromApi;

  if (rotate && /-session-\d+-/i.test(existingSingle)) {
    const nextSession = randomSessionToken(prevSession);
    const rotatedLine = existingSingle.replace(/-session-\d+-/i, `-session-${nextSession}-`);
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