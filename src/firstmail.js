/**
 * FirstMail.ltd mailbox API — read verification codes / links (X-API-KEY header).
 * https://firstmail.ltd/en/developers/api/
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveDataPath } from './paths.js';
import { ensureDir, sleep } from './util.js';

const BASE = process.env.FIRSTMAIL_API_BASE || 'https://firstmail.ltd/api/v1';

function stripEnvQuotes(val) {
  const v = String(val ?? '').trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1).trim();
  }
  return v;
}

let envLoaded = false;
export function loadDotEnv({ force = false } = {}) {
  if (envLoaded && !force) return;
  envLoaded = true;
  const file = resolveDataPath('.env');
  if (!fs.existsSync(file)) return;
  for (const rawLine of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m && (force || !process.env[m[1]])) {
      process.env[m[1]] = stripEnvQuotes(m[2]);
    }
  }
}

function maskSecretPreview(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 6)}••••${s.slice(-3)}`;
}

function normalizeLokiUserAndPass(rawUser, rawPass) {
  let u = String(rawUser ?? '').trim();
  let p = rawPass !== undefined ? String(rawPass ?? '').trim() : undefined;

  /* If user pasted a full Loki line like host:port:user-zone-...:pass or user:pass into Username, auto-extract cleanly */
  if (u.includes(':')) {
    const clean = u.replace(/^(https?|socks5|socks4):\/\//i, '');
    const parts = clean.split(':');
    if (parts.length >= 4) {
      u = parts[2].trim();
      if (!p) p = parts.slice(3).join(':').trim();
    } else if (parts.length === 2) {
      u = parts[0].trim();
      if (!p) p = parts[1].trim();
    }
  }
  /* Strip any accidental "-zone-..." or "-session-..." suffix down to the base Loki user ID */
  u = u.replace(/-(?:zone|session|region|country)-.*$/i, '').trim();
  return { lokiUser: u, lokiPass: p };
}

const DEFAULT_MOSTLOGIN_URL = 'http://127.0.0.1:30898';

function isEndpointUrlLike(val) {
  const s = String(val ?? '').trim();
  if (!s) return false;
  if (/^https?:\/\//i.test(s)) return true;
  return /^(?:localhost|127(?:\.\d{1,3}){3}|\d{1,3}(?:\.\d{1,3}){3})(?::\d{2,5})?(?:\/.*)?$/i.test(s);
}

function normalizeEndpointUrl(raw) {
  let s = String(raw ?? '').trim();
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

export function getApiKeysMaskedStatus(mostLoginInfo = {}) {
  loadDotEnv();
  const claudeToken = String(process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY || '').trim();
  const lokiUser = String(process.env.LOKI_PROXY_USER || '').trim();
  const lokiPass = String(process.env.LOKI_PROXY_PASSWORD || '').trim();

  const rawMostKey = String(process.env.MOSTLOGIN_API_KEY || '').trim();
  const manualMostKey = rawMostKey && !isEndpointUrlLike(rawMostKey) ? rawMostKey : '';
  const autoMostKey = String(mostLoginInfo?.autoKey || '').trim();
  const effectiveMostKey = manualMostKey || autoMostKey;
  const rawMostUrl =
    String(process.env.MOSTLOGIN_URL || '').trim() ||
    (isEndpointUrlLike(rawMostKey) ? rawMostKey : '') ||
    String(mostLoginInfo?.apiUrl || '').trim() ||
    DEFAULT_MOSTLOGIN_URL;
  const mostLoginUrl = normalizeEndpointUrl(rawMostUrl);

  return {
    claudeKeySet: Boolean(claudeToken),
    claudeKeyPreview: maskSecretPreview(claudeToken),
    lokiUser,
    lokiPassSet: Boolean(lokiPass),
    lokiPassPreview: maskSecretPreview(lokiPass),
    mostLoginUrl,
    mostLoginKeySet: Boolean(effectiveMostKey),
    mostLoginManualKeySet: Boolean(manualMostKey),
    mostLoginAutoDetected: Boolean(!manualMostKey && autoMostKey),
    mostLoginKeyPreview: maskSecretPreview(effectiveMostKey),
  };
}

/**
 * Updates editable API keys in DATA_ROOT/.env without echoing secrets or disturbing other keys.
 * Pass `undefined` for any field to leave its existing value unchanged; pass `""` to clear it.
 */
export function updateEnvApiKeys({ claudeKey, lokiUser, lokiPass, mostLoginUrl, mostLoginKey } = {}, mostLoginInfo = {}) {
  loadDotEnv();
  const file = resolveDataPath('.env');
  ensureDir(path.dirname(file));
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/) : [];

  const updates = new Map();
  /* Always ensure default Claude & MostLogin endpoints are set cleanly */
  if (!process.env.ANTHROPIC_BASE_URL) {
    updates.set('ANTHROPIC_BASE_URL', 'https://api.fableaiapi.com');
  }
  if (!process.env.MOSTLOGIN_URL && mostLoginUrl === undefined) {
    updates.set('MOSTLOGIN_URL', DEFAULT_MOSTLOGIN_URL);
  }
  if (mostLoginUrl !== undefined) {
    updates.set('MOSTLOGIN_URL', normalizeEndpointUrl(mostLoginUrl));
  }
  if (mostLoginKey !== undefined) {
    const mk = String(mostLoginKey).trim();
    if (mk && isEndpointUrlLike(mk)) {
      /* User pasted http://127.0.0.1:30898 into the API key field — store it as the URL instead of corrupting the key */
      updates.set('MOSTLOGIN_URL', normalizeEndpointUrl(mk));
      if (isEndpointUrlLike(process.env.MOSTLOGIN_API_KEY || '')) {
        updates.set('MOSTLOGIN_API_KEY', '');
      }
    } else {
      updates.set('MOSTLOGIN_API_KEY', mk);
    }
  }
  if (claudeKey !== undefined) {
    updates.set('ANTHROPIC_AUTH_TOKEN', String(claudeKey).trim());
  }
  if (lokiUser !== undefined || lokiPass !== undefined) {
    const parsed = normalizeLokiUserAndPass(
      lokiUser !== undefined ? lokiUser : process.env.LOKI_PROXY_USER || '',
      lokiPass
    );
    if (lokiUser !== undefined) {
      updates.set('LOKI_PROXY_USER', parsed.lokiUser);
    }
    if (parsed.lokiPass !== undefined) {
      updates.set('LOKI_PROXY_PASSWORD', parsed.lokiPass);
    }
  }

  const touched = new Set();
  const nextLines = lines.map((rawLine) => {
    const m = rawLine.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m || !updates.has(m[1])) return rawLine;
    const key = m[1];
    touched.add(key);
    const val = updates.get(key);
    return `${key}=${val}`;
  });

  for (const [key, val] of updates.entries()) {
    if (!touched.has(key)) {
      nextLines.push(`${key}=${val}`);
    }
    if (val) process.env[key] = val;
    else delete process.env[key];
  }
  if (claudeKey !== undefined && !String(claudeKey).trim()) {
    delete process.env.ANTHROPIC_API_KEY;
  }

  const cleanContent = nextLines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  fs.writeFileSync(file, cleanContent, 'utf8');
  return getApiKeysMaskedStatus(mostLoginInfo);
}

export function getFirstmailApiKey() {
  loadDotEnv();
  const key = process.env.FIRSTMAIL_API_KEY || process.env.SFBOT_FIRSTMAIL_API_KEY;
  if (!key || !String(key).trim()) {
    throw new Error('Set FIRSTMAIL_API_KEY (FirstMail panel → API Keys). Do not commit the key to git.');
  }
  return String(key).trim();
}

async function fmPost(path, body) {
  const res = await fetch(`${BASE}/${path.replace(/^\//, '')}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-API-KEY': getFirstmailApiKey(),
    },
    body: JSON.stringify(body),
  });
  let json;
  try {
    json = await res.json();
  } catch {
    throw new Error(`FirstMail ${path}: invalid JSON (HTTP ${res.status})`);
  }
  if (!json?.success) {
    const err = String(json?.error || `HTTP ${res.status}`);
    if (/no messages found|mailbox empty|no mail/i.test(err)) return null;
    throw new Error(`FirstMail ${path}: ${err}`);
  }
  return json.data;
}

/**
 * Sheet format: `user@domain.com:mailboxPassword` (password after first `:` once `@` is present).
 */
export function parseEmailWithPassword(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { email: '', password: '' };
  const colon = s.indexOf(':');
  if (colon > 0 && s.slice(0, colon).includes('@')) {
    return {
      email: s.slice(0, colon).trim(),
      password: s.slice(colon + 1).trim(),
    };
  }
  return { email: s, password: '' };
}

/** Mailbox login + password for FirstMail API. */
export function mailboxCredentials(data) {
  const fromEmail = parseEmailWithPassword(data?.email);
  const email = fromEmail.email || String(data?.mailLogin || '').trim();
  const password =
    fromEmail.password ||
    String(data?._mailboxPassword || data?.emailPassword || data?.mailPassword || '').trim();
  return { email, password };
}

export async function fetchLatestMessage({ email, password, folder = 'INBOX' } = {}) {
  const data = await fmPost('email/messages/latest', { email, password, folder });
  if (data == null) return null;
  return normalizeMessage(data?.message ?? data);
}

export async function fetchUnreadMessages({ email, password, folder = 'INBOX' } = {}) {
  const data = await fmPost('email/messages/unread', { email, password, folder });
  const list = data?.messages ?? (Array.isArray(data) ? data : []);
  return list.map(normalizeMessage).filter(Boolean);
}

function normalizeMessage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const body_text = raw.body_text ?? raw.bodyText ?? '';
  const body_html = raw.body_html ?? raw.bodyHtml ?? '';
  return {
    id: raw.id,
    subject: raw.subject || '',
    from: raw.from || '',
    date: raw.date ? new Date(raw.date) : null,
    body_text,
    body_html,
    is_read: raw.is_read ?? raw.isRead,
  };
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Pull OTP-style codes and verification links from a message. */
export function extractVerification(message, { senderIncludes, subjectIncludes } = {}) {
  if (!message) return null;
  const subj = message.subject || '';
  const from = message.from || '';
  if (senderIncludes && !from.toLowerCase().includes(String(senderIncludes).toLowerCase())) return null;
  if (subjectIncludes && !subj.toLowerCase().includes(String(subjectIncludes).toLowerCase())) return null;

  const text = `${subj}\n${message.body_text || ''}\n${stripHtml(message.body_html)}`;
  const codes = [];
  for (const re of [
    /(?:verification|verify|security|one[- ]?time|otp|code|pin)[:\s#*-]*(\d{4,8})/gi,
    /\b(\d{6})\b/g,
    /\b(\d{4})\b/g,
  ]) {
    for (const m of text.matchAll(re)) {
      const c = m[1];
      if (c && !/^20\d{2}$/.test(c)) codes.push(c);
    }
  }
  const code = codes.find((c) => c.length >= 4 && c.length <= 8) || null;

  const urls = [];
  const urlRe = /https?:\/\/[^\s<>"')\]]+/gi;
  for (const m of text.matchAll(urlRe)) urls.push(m[0].replace(/[.,;]+$/, ''));

  const link =
    urls.find((u) => /verify|confirmation|confirm|activate|validation|token|otp|code=/i.test(u)) ||
    urls.find((u) => /creditstrong|rloc/i.test(u)) ||
    urls[0] ||
    null;

  if (!code && !link) return null;
  return { code, link, subject: subj, from };
}

function messageIsNew(msg, sinceMs) {
  if (!msg?.date || Number.isNaN(msg.date.getTime())) return true;
  return msg.date.getTime() >= sinceMs - 15_000;
}

/**
 * Poll FirstMail until a verification email arrives (or timeout).
 */
export async function pollForVerification(
  { email, password },
  {
    since = Date.now() - 60_000,
    timeoutMs = 180_000,
    intervalMs = 6_000,
    senderIncludes,
    subjectIncludes,
  } = {}
) {
  const sinceMs = typeof since === 'number' ? since : new Date(since).getTime();
  const deadline = Date.now() + timeoutMs;
  let lastErr;

  while (Date.now() < deadline) {
    try {
      const unread = await fetchUnreadMessages({ email, password });
      for (const msg of unread) {
        if (!messageIsNew(msg, sinceMs)) continue;
        const v = extractVerification(msg, { senderIncludes, subjectIncludes });
        if (v) return { message: msg, ...v };
      }
      const latest = await fetchLatestMessage({ email, password });
      if (latest && messageIsNew(latest, sinceMs)) {
        const v = extractVerification(latest, { senderIncludes, subjectIncludes });
        if (v) return { message: latest, ...v };
      }
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw lastErr || new Error('Timed out waiting for verification email');
}