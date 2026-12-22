/**
 * Direct SSL/TLS IMAP4rev1 verification, 2FA OTP reader, pre-run mailbox live checker, and Dashboard Inbox reader for:
 * - AOL (`@aol.*`, `@aim.com`, `@verizon.net`) via `imap.aol.com:993` (`login:password:IMAP_password` or `login:IMAP_password`)
 * - Yahoo (`@yahoo.*`, `@myyahoo.*`, `@ymail.com`, `@rocketmail.com`) via `imap.mail.yahoo.com:993` (`login:password:IMAP_password`)
 * - Microsoft OAuth2 (`@outlook.*`, `@hotmail.*`, `@live.*`, `@msn.com`) via `outlook.office365.com:993` (`AUTHENTICATE XOAUTH2`)
 * - GMX (`@gmx.com`, `@gmx.net`, `@gmx.us`, etc.) via `imap.gmx.com:993` / `imap.gmx.net:993`
 * - Rambler (`@rambler.ru`, `@lenta.ru`, `@autorambler.ru`, `@myrambler.ru`, `@ro.ru`, `@r0.ru`) via `imap.rambler.ru:993`
 *
 * Uses built-in `node:tls` (zero extra dependencies), decodes multipart / quoted-printable / base64 SendGrid & Credit Strong
 * messages from INBOX + Bulk/Junk/Spam, and opens verification links inside the account's own browser profile.
 */

import net from 'node:net';
import tls from 'node:tls';
import { activateTabIfHidden } from './browser.js';
import { isCreditStrongLoginOrExpired, openAuthenticatedCreditStrongPage } from './checkout.js';
import {
  extractCreditStrongOtpFromText,
  isCreditStrongEmailGateOnPage,
  nudgeVerificationSend,
} from './mailcom.js';
import { sleep } from './util.js';

const RAMBLER_DOMAINS = new Set([
  'rambler.ru',
  'rambler.ua',
  'lenta.ru',
  'autorambler.ru',
  'myrambler.ru',
  'ro.ru',
  'r0.ru',
]);

const GMX_NET_DOMAINS = new Set([
  'gmx.de',
  'gmx.net',
  'gmx.at',
  'gmx.ch',
  'gmx.li',
  'gmx.tm',
]);

const DEFAULT_THUNDERBIRD_CLIENT_ID = '9e5f94bc-e8a4-4e73-b8be-63364c29d753';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** In-memory cache of fresh Microsoft OAuth2 access tokens (`key -> { accessToken, expiresAtMs }`) */
const msAccessTokenCache = new Map();

const VERIFY_LINK_TEXT_RE =
  /verify\s*(?:your\s*|my\s*)?(?:email|account|address)?(?:\s*address|\s*now)?|confirm\s*(?:your\s*|my\s*)?(?:email|account|address)/i;

const NETWORK_ERR_TEXT_RE =
  /this site can['’]t be reached|took too long to respond|unexpectedly closed|connection was reset|err_connection|err_timed_out|err_proxy|err_tunnel|502 bad gateway|503 service unavailable|504 gateway/i;

function extractEmailDomain(email) {
  const s = String(email || '').trim();
  const at = s.lastIndexOf('@');
  if (at < 0) return '';
  return s.slice(at + 1).trim().toLowerCase();
}

export function isAolAddress(email) {
  const host = extractEmailDomain(email);
  if (!host) return false;
  return /^(?:aol\.[a-z]{2,}(?:\.[a-z]{2,})?|aim\.com|verizon\.net)$/i.test(host);
}

export function isYahooAddress(email) {
  const host = extractEmailDomain(email);
  if (!host) return false;
  return /^(?:(?:my)?yahoo\.[a-z]{2,}(?:\.[a-z]{2,})?|ymail\.com|rocketmail\.com)$/i.test(host);
}

export function isMicrosoftAddress(email) {
  const host = extractEmailDomain(email);
  if (!host) return false;
  return (
    host === 'msn.com' ||
    /^(?:outlook|hotmail|live)\.[a-z]{2,}(?:\.[a-z]{2,})?$/i.test(host)
  );
}

export function isGmxAddress(email) {
  const host = extractEmailDomain(email);
  if (!host) return false;
  return GMX_NET_DOMAINS.has(host) || /^gmx\.[a-z]{2,}(?:\.[a-z]{2,})?$/i.test(host);
}

export function isRamblerAddress(email) {
  return RAMBLER_DOMAINS.has(extractEmailDomain(email));
}

export function isDirectImapAddress(email) {
  return (
    isAolAddress(email) ||
    isYahooAddress(email) ||
    isMicrosoftAddress(email) ||
    isGmxAddress(email) ||
    isRamblerAddress(email)
  );
}

/**
 * Parses the tail after `email:` for AOL / Yahoo IMAP App Password accounts:
 * - `webPassword:imapAppPassword` -> `{ webPassword, imapPassword }`
 * - `imapAppPassword` -> `{ webPassword: '', imapPassword }`
 * Also normalizes spaced 4x4 app passwords (`ndwb denb xjii fifh` -> `ndwbdenbxjiififh`).
 */
export function parseAppPasswordSecret(rawSecret) {
  const s = String(rawSecret || '').trim();
  if (!s) return { webPassword: '', imapPassword: '' };

  const normalizeCandidate = (seg) => {
    const trimmed = String(seg || '').trim();
    if (/^(?:[a-z]{4}\s+){3}[a-z]{4}$/i.test(trimmed)) {
      return trimmed.replace(/\s+/g, '');
    }
    return trimmed;
  };

  const delim = !s.includes(':') && s.includes('|') ? '|' : ':';
  const parts = s
    .split(delim)
    .map(normalizeCandidate)
    .filter(Boolean);

  if (parts.length === 0) return { webPassword: '', imapPassword: '' };
  if (parts.length === 1) return { webPassword: '', imapPassword: parts[0] };

  /* Prefer explicit 16-letter lowercase App Password segment (scanning right-to-left), else last segment */
  let appIdx = -1;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (/^[a-z]{16}$/.test(parts[i])) {
      appIdx = i;
      break;
    }
  }
  if (appIdx < 0) appIdx = parts.length - 1;

  const imapPassword = parts[appIdx];
  const rest = parts.filter((_, idx) => idx !== appIdx);
  return {
    webPassword: rest.join(':'),
    imapPassword,
  };
}

/**
 * Parses the tail after `email:` for Microsoft OAuth2 accounts:
 *   `password:refresh_token:client_id` (or `refresh_token:client_id`, with `:` or `|` separators).
 */
export function parseMicrosoftOAuthSecret(rawSecret) {
  const s = String(rawSecret || '').trim();
  if (!s) return { mailPassword: '', refreshToken: '', clientId: '' };

  const delim = !s.includes(':') && s.includes('|') ? '|' : ':';
  const parts = s.split(delim).map((p) => p.trim());
  if (parts.length === 1) {
    if (parts[0].length >= 45 && /^(?:M\.|0\.|1\.|Ew)/i.test(parts[0])) {
      return { mailPassword: '', refreshToken: parts[0], clientId: DEFAULT_THUNDERBIRD_CLIENT_ID };
    }
    return { mailPassword: parts[0], refreshToken: '', clientId: '' };
  }

  let clientId = '';
  const remaining = parts.slice();

  /* Locate UUID client_id (normally the last field) */
  for (let i = remaining.length - 1; i >= 0; i--) {
    if (UUID_RE.test(remaining[i])) {
      clientId = remaining[i];
      remaining.splice(i, 1);
      break;
    }
  }

  /* Locate refresh_token (longest token >= 36 chars or starting with M.C / 0.A / Ew, scanning right-to-left) */
  let refreshToken = '';
  for (let i = remaining.length - 1; i >= 0; i--) {
    const seg = remaining[i];
    if (seg.length >= 36 || /^(?:M\.|0\.|1\.|Ew|rt_)/i.test(seg)) {
      refreshToken = seg;
      remaining.splice(i, 1);
      break;
    }
  }

  if (refreshToken && !clientId) {
    clientId = DEFAULT_THUNDERBIRD_CLIENT_ID;
  }

  return {
    mailPassword: remaining.join(':'),
    refreshToken,
    clientId,
  };
}

export function getDirectImapConfig(email) {
  const host = extractEmailDomain(email);
  const plainTcp =
    process.env.DIRECT_IMAP_PLAIN_TCP === '1' ||
    process.env.AOL_IMAP_PLAIN_TCP === '1' ||
    process.env.YAHOO_IMAP_PLAIN_TCP === '1' ||
    process.env.OUTLOOK_IMAP_PLAIN_TCP === '1' ||
    process.env.GMX_IMAP_PLAIN_TCP === '1' ||
    process.env.RAMBLER_IMAP_PLAIN_TCP === '1';

  if (isAolAddress(email)) {
    return {
      provider: 'aol',
      authType: 'app-password',
      label: 'AOL IMAP',
      host: process.env.DIRECT_IMAP_HOST || process.env.AOL_IMAP_HOST || 'imap.aol.com',
      port: Number(process.env.DIRECT_IMAP_PORT || process.env.AOL_IMAP_PORT || 993),
      useTls: !plainTcp,
      folders: ['INBOX', 'Bulk'],
    };
  }

  if (isYahooAddress(email)) {
    return {
      provider: 'yahoo',
      authType: 'app-password',
      label: 'Yahoo IMAP',
      host: process.env.DIRECT_IMAP_HOST || process.env.YAHOO_IMAP_HOST || 'imap.mail.yahoo.com',
      port: Number(process.env.DIRECT_IMAP_PORT || process.env.YAHOO_IMAP_PORT || 993),
      useTls: !plainTcp,
      folders: ['INBOX', 'Bulk'],
    };
  }

  if (isMicrosoftAddress(email)) {
    const isHotmail = host.startsWith('hotmail.');
    return {
      provider: 'microsoft',
      authType: 'xoauth2',
      label: isHotmail ? 'Hotmail OAuth2 IMAP' : 'Outlook OAuth2 IMAP',
      host: process.env.DIRECT_IMAP_HOST || process.env.OUTLOOK_IMAP_HOST || 'outlook.office365.com',
      port: Number(process.env.DIRECT_IMAP_PORT || process.env.OUTLOOK_IMAP_PORT || 993),
      useTls: !plainTcp,
      folders: ['INBOX', 'Junk'],
    };
  }

  if (isGmxAddress(email)) {
    const defaultGmxHost = GMX_NET_DOMAINS.has(host) ? 'imap.gmx.net' : 'imap.gmx.com';
    return {
      provider: 'gmx',
      authType: 'login',
      label: 'GMX IMAP',
      host: process.env.DIRECT_IMAP_HOST || process.env.GMX_IMAP_HOST || defaultGmxHost,
      port: Number(process.env.DIRECT_IMAP_PORT || process.env.GMX_IMAP_PORT || 993),
      useTls: !plainTcp,
      folders: ['INBOX', 'Spam'],
    };
  }

  return {
    provider: 'rambler',
    authType: 'login',
    label: 'Rambler IMAP',
    host: process.env.DIRECT_IMAP_HOST || process.env.RAMBLER_IMAP_HOST || 'imap.rambler.ru',
    port: Number(process.env.DIRECT_IMAP_PORT || process.env.RAMBLER_IMAP_PORT || 993),
    useTls: !plainTcp,
    folders: ['INBOX', 'Spam'],
  };
}

export function getDirectImapLabel(email) {
  return getDirectImapConfig(email).label;
}

/**
 * Exchanges a Microsoft `refresh_token` + `client_id` for a live `access_token` (cached for ~45 min).
 * Sets `err.permanentAuthFailure = true` if the account is suspended, disabled, or grant is expired/revoked.
 */
export async function getMicrosoftImapAccessToken(email, rawSecret, { forceRefresh = false } = {}) {
  const label = getDirectImapLabel(email);
  const { refreshToken, clientId } = parseMicrosoftOAuthSecret(rawSecret);
  if (!refreshToken || !clientId) {
    const err = new Error(
      `${label} rejected login for ${email} (missing OAuth2 refresh_token/client_id — use email:password:refresh_token:client_id).`
    );
    err.permanentAuthFailure = true;
    throw err;
  }

  const cacheKey = `${String(email || '').trim().toLowerCase()}::${refreshToken.slice(-28)}`;
  if (!forceRefresh) {
    const cached = msAccessTokenCache.get(cacheKey);
    if (cached && cached.expiresAtMs > Date.now() + 60_000) {
      return cached.accessToken;
    }
  }

  const customTokenUrl = String(process.env.OUTLOOK_OAUTH_TOKEN_URL || '').trim();
  const attempts = customTokenUrl
    ? [
        {
          url: customTokenUrl,
          params: { client_id: clientId, grant_type: 'refresh_token', refresh_token: refreshToken },
        },
      ]
    : [
        {
          url: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
          params: { client_id: clientId, grant_type: 'refresh_token', refresh_token: refreshToken },
        },
        {
          url: 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token',
          params: {
            client_id: clientId,
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            scope: 'https://outlook.office.com/IMAP.AccessAsUser.All offline_access',
          },
        },
        {
          url: 'https://login.live.com/oauth20_token.srf',
          params: { client_id: clientId, grant_type: 'refresh_token', refresh_token: refreshToken },
        },
      ];

  let lastReason = '';
  let sawPermanentReject = false;

  for (const att of attempts) {
    let res;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 12_000);
      try {
        res = await fetch(att.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(att.params).toString(),
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(t);
      }
    } catch (netErr) {
      lastReason = netErr?.message || 'network timeout reaching Microsoft OAuth2';
      continue;
    }

    const data = await res.json().catch(() => ({}));
    if (res.ok && data.access_token) {
      const ttlSec = Math.max(300, Number(data.expires_in) || 3500);
      msAccessTokenCache.set(cacheKey, {
        accessToken: data.access_token,
        expiresAtMs: Date.now() + (ttlSec - 180) * 1000,
      });
      return data.access_token;
    }

    const errCode = String(data.error || '').trim();
    const descFirstLine = String(data.error_description || '')
      .split(/\r?\n/)[0]
      .trim();
    lastReason = `${errCode || `HTTP ${res.status}`}${descFirstLine ? ` — ${descFirstLine}` : ''}`;

    if (
      res.status === 400 ||
      res.status === 401 ||
      /invalid_grant|unauthorized_client|invalid_client|AADSTS70000|AADSTS50057|AADSTS50034|AADSTS50055|disabled|suspended|locked|expired|revoked/i.test(
        `${errCode} ${descFirstLine}`
      )
    ) {
      sawPermanentReject = true;
    }
  }

  msAccessTokenCache.delete(cacheKey);
  const err = new Error(`${label} rejected login for ${email} (${lastReason || 'OAuth2 token exchange failed'}).`);
  err.permanentAuthFailure = sawPermanentReject;
  throw err;
}

function stoppedError() {
  const err = new Error('Stopped by user.');
  err.code = 'STOPPED';
  return err;
}

function checkStop(shouldStop) {
  if (shouldStop?.()) throw stoppedError();
}

async function sleepWithStop(ms, shouldStop) {
  const end = Date.now() + Math.max(0, Number(ms) || 0);
  while (Date.now() < end) {
    checkStop(shouldStop);
    await sleep(Math.min(350, Math.max(40, end - Date.now())));
  }
  checkStop(shouldStop);
}

function escapeImapQuoted(str) {
  return `"${String(str ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Decodes RFC 2047 encoded words (`=?UTF-8?B?...?=` and `=?UTF-8?Q?...?=`) in MIME headers.
 */
export function decodeMimeWords(input) {
  if (!input) return '';
  return String(input)
    .replace(/\?=[\t ]+=\?/g, '?==?')
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, _charset, enc, data) => {
      try {
        if (enc.toUpperCase() === 'B') {
          return Buffer.from(data, 'base64').toString('utf8');
        }
        const qp = data.replace(/_/g, ' ');
        return decodeQuotedPrintableToUtf8(qp);
      } catch {
        return data;
      }
    });
}

/**
 * Decodes `Content-Transfer-Encoding: quoted-printable` (soft line breaks `=\r?\n` and `=XX` hex bytes) into UTF-8.
 */
export function decodeQuotedPrintableToUtf8(raw) {
  const stripped = String(raw || '').replace(/=[ \t]*\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '=' && i + 2 < stripped.length && /^[0-9A-Fa-f]{2}$/.test(stripped.slice(i + 1, i + 3))) {
      bytes.push(parseInt(stripped.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(stripped.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function stripHtmlTags(html) {
  return decodeHtmlEntities(
    String(html || '')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|tr|li|h[1-6]|table)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function splitHeadersAndBody(rawMime) {
  const str = String(rawMime || '');
  const crlfIdx = str.indexOf('\r\n\r\n');
  const lfIdx = str.indexOf('\n\n');
  let headerBlock = '';
  let bodyBlock = '';

  if (crlfIdx >= 0 && (lfIdx < 0 || crlfIdx <= lfIdx)) {
    headerBlock = str.slice(0, crlfIdx);
    bodyBlock = str.slice(crlfIdx + 4);
  } else if (lfIdx >= 0) {
    headerBlock = str.slice(0, lfIdx);
    bodyBlock = str.slice(lfIdx + 2);
  } else {
    headerBlock = str;
    bodyBlock = '';
  }

  /* Unfold folded RFC 5322 header lines */
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const headers = new Map();
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers.set(key, headers.has(key) ? `${headers.get(key)}; ${val}` : val);
  }
  return { headers, body: bodyBlock };
}

function decodeSinglePartBody(body, transferEncoding) {
  const enc = String(transferEncoding || '').trim().toLowerCase();
  if (enc.includes('quoted-printable')) {
    return decodeQuotedPrintableToUtf8(body);
  }
  if (enc.includes('base64')) {
    const clean = String(body || '').replace(/[^A-Za-z0-9+/=]/g, '');
    try {
      return Buffer.from(clean, 'base64').toString('utf8');
    } catch {
      return String(body || '');
    }
  }
  return Buffer.from(String(body || ''), 'latin1').toString('utf8');
}

function extractBoundary(contentType) {
  const s = String(contentType || '');
  const m = s.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  return m ? (m[1] || m[2] || '').trim() : '';
}

function collectMimeBodies(rawPart, out = { textParts: [], htmlParts: [] }, depth = 0) {
  if (depth > 8 || !rawPart) return out;
  const { headers, body } = splitHeadersAndBody(rawPart);
  const ct = (headers.get('content-type') || 'text/plain').toLowerCase();
  const cte = headers.get('content-transfer-encoding') || '';

  if (ct.includes('multipart/')) {
    const boundary = extractBoundary(headers.get('content-type') || '');
    if (boundary) {
      const delim = `--${boundary}`;
      const segments = body.split(delim);
      /* Skip preamble (index 0) and stop at closing `--` epilogue */
      for (let i = 1; i < segments.length; i++) {
        const seg = segments[i];
        if (seg.startsWith('--')) break;
        const trimmedSeg = seg.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
        if (trimmedSeg) collectMimeBodies(trimmedSeg, out, depth + 1);
      }
      return out;
    }
  }

  const decoded = decodeSinglePartBody(body, cte);
  if (ct.includes('text/html') || /<a\s+[^>]*href=/i.test(decoded)) {
    out.htmlParts.push(decoded);
  } else if (ct.includes('text/plain') || !ct.includes('/')) {
    out.textParts.push(decoded);
  }
  return out;
}

/**
 * Parses a raw RFC 822 MIME message string into decoded headers, `textBody`, and `htmlBody`.
 */
export function parseRawEmailMessage(rawBufferOrString, meta = {}) {
  const rawLatin1 = Buffer.isBuffer(rawBufferOrString)
    ? rawBufferOrString.toString('latin1')
    : String(rawBufferOrString || '');
  const { headers } = splitHeadersAndBody(rawLatin1);
  const subject = decodeMimeWords(headers.get('subject') || '');
  const from = decodeMimeWords(headers.get('from') || '');
  const dateHeader = headers.get('date') || meta.internalDate || '';
  const parsedDate = dateHeader ? new Date(dateHeader) : null;
  const timestampMs = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.getTime() : 0;

  const parts = collectMimeBodies(rawLatin1);
  const htmlBody = parts.htmlParts.join('\n');
  const textBody = parts.textParts.join('\n');

  return {
    uid: meta.uid || 0,
    folder: meta.folder || 'INBOX',
    subject,
    from,
    date: parsedDate,
    timestampMs,
    textBody,
    htmlBody,
  };
}

/**
 * Minimal, byte-accurate IMAP4rev1 session over TLS (or plain TCP for local unit-test mocks).
 */
class SimpleImapSession {
  constructor(socket, label = 'IMAP') {
    this.socket = socket;
    this.label = label;
    this.buffer = Buffer.alloc(0);
    this.tagSeq = 0;
    this.closed = false;
    this.waiters = [];

    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this._notify();
    });
    socket.on('error', (err) => {
      this.closed = true;
      this.lastErr = err;
      this._notify();
    });
    socket.on('close', () => {
      this.closed = true;
      this._notify();
    });
    socket.on('timeout', () => {
      this.closed = true;
      this.lastErr = new Error(`${this.label} socket timed out.`);
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      this._notify();
    });
  }

  static async connect({
    host = process.env.DIRECT_IMAP_HOST || process.env.RAMBLER_IMAP_HOST || 'imap.gmx.com',
    port = Number(process.env.DIRECT_IMAP_PORT || process.env.RAMBLER_IMAP_PORT || 993),
    useTls = (process.env.DIRECT_IMAP_PLAIN_TCP || process.env.RAMBLER_IMAP_PLAIN_TCP) !== '1',
    label = 'IMAP',
    timeoutMs = 15000,
  } = {}) {
    const socket = await new Promise((resolve, reject) => {
      let done = false;
      const onReady = () => {
        if (done) return;
        done = true;
        resolve(sock);
      };
      const onErr = (err) => {
        if (done) return;
        done = true;
        reject(err);
      };
      const sock = useTls
        ? tls.connect({ host, port, servername: host, timeout: timeoutMs }, onReady)
        : net.connect({ host, port, timeout: timeoutMs }, onReady);
      sock.once('error', onErr);
      sock.once('timeout', () => {
        sock.destroy();
        onErr(new Error(`Timed out connecting to ${host}:${port}`));
      });
    });

    const session = new SimpleImapSession(socket, label);
    const greeting = await session._readLine(timeoutMs);
    if (!/^\*\s+OK\b/i.test(greeting)) {
      session.close();
      throw new Error(`Unexpected ${label} greeting: ${greeting}`);
    }
    return session;
  }

  _notify() {
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const fn of pending) fn();
  }

  async _waitForMoreData(timeoutMs = 12000) {
    if (this.closed) {
      throw this.lastErr || new Error(`${this.label} connection closed unexpectedly.`);
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out reading from ${this.label} server.`));
      }, timeoutMs);
      this.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async _readLine(timeoutMs = 12000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const lfIdx = this.buffer.indexOf(0x0a);
      if (lfIdx >= 0) {
        let lineEnd = lfIdx;
        if (lineEnd > 0 && this.buffer[lineEnd - 1] === 0x0d) lineEnd -= 1;
        const line = this.buffer.subarray(0, lineEnd).toString('latin1');
        this.buffer = this.buffer.subarray(lfIdx + 1);
        return line;
      }
      const rem = deadline - Date.now();
      if (rem <= 0) throw new Error('Timed out waiting for IMAP response line.');
      await this._waitForMoreData(rem);
    }
  }

  async _readExactBytes(byteCount, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (this.buffer.length < byteCount) {
      const rem = deadline - Date.now();
      if (rem <= 0) throw new Error(`Timed out reading ${byteCount}-byte IMAP literal.`);
      await this._waitForMoreData(rem);
    }
    const out = this.buffer.subarray(0, byteCount);
    this.buffer = this.buffer.subarray(byteCount);
    return out;
  }

  async command(cmd, timeoutMs = 15000, { replyEmptyOnContinuation = false } = {}) {
    this.tagSeq += 1;
    const tag = `R${this.tagSeq}`;
    this.socket.write(`${tag} ${cmd}\r\n`);

    const lines = [];
    const literals = [];
    const tagRe = new RegExp(`^${tag}\\s+(OK|NO|BAD)\\b(.*)$`, 'i');

    for (;;) {
      const line = await this._readLine(timeoutMs);
      const tagged = line.match(tagRe);
      if (tagged) {
        return {
          status: tagged[1].toUpperCase(),
          text: (tagged[2] || '').trim(),
          lines,
          literals,
        };
      }
      lines.push(line);

      /* XOAUTH2 SASL error challenge (`+ <base64-json>`) expects an empty `\r\n` to emit the tagged `NO` */
      if (replyEmptyOnContinuation && /^\+(?:\s|$)/.test(line)) {
        this.socket.write('\r\n');
        continue;
      }

      /* If an untagged line ends with an IMAP byte literal `{1234}`, read exact literal bytes immediately */
      const litMatch = line.match(/\{(\d+)\}$/);
      if (litMatch) {
        const len = Number(litMatch[1]);
        const bytes = await this._readExactBytes(len, timeoutMs);
        literals.push({ headerLine: line, nextLineIndex: lines.length, bytes });
      }
    }
  }

  async login(email, password) {
    const res = await this.command(`LOGIN ${escapeImapQuoted(email)} ${escapeImapQuoted(password)}`);
    if (res.status !== 'OK') {
      const err = new Error(`${this.label} rejected login for ${email} (${res.status} ${res.text}).`);
      err.permanentAuthFailure = true;
      throw err;
    }
  }

  async authenticateXoauth2(email, accessToken) {
    const authPayload = Buffer.from(`user=${email}\x01auth=Bearer ${accessToken}\x01\x01`, 'utf8').toString('base64');
    const res = await this.command(`AUTHENTICATE XOAUTH2 ${authPayload}`, 15000, {
      replyEmptyOnContinuation: true,
    });
    if (res.status !== 'OK') {
      const err = new Error(`${this.label} rejected login for ${email} (${res.status} ${res.text}).`);
      err.permanentAuthFailure = true;
      throw err;
    }
  }

  async fetchRecentFromFolder(folderName, maxCount = 12) {
    const sel = await this.command(`SELECT ${escapeImapQuoted(folderName)}`);
    if (sel.status !== 'OK') return [];

    let exists = 0;
    for (const l of sel.lines) {
      const m = l.match(/^\*\s+(\d+)\s+EXISTS\b/i);
      if (m) exists = Number(m[1]);
    }
    if (exists <= 0) return [];

    const startSeq = Math.max(1, exists - maxCount + 1);
    const fetched = await this.command(`FETCH ${startSeq}:${exists} (UID INTERNALDATE BODY.PEEK[])`, 20000);
    const messages = [];

    for (const lit of fetched.literals) {
      const trailing =
        typeof lit.nextLineIndex === 'number' && fetched.lines[lit.nextLineIndex]
          ? fetched.lines[lit.nextLineIndex]
          : '';
      const metaLine = `${lit.headerLine} ${trailing}`;
      const uidMatch = metaLine.match(/\bUID\s+(\d+)\b/i);
      const dateMatch = metaLine.match(/\bINTERNALDATE\s+"([^"]+)"/i);
      const parsed = parseRawEmailMessage(lit.bytes, {
        uid: uidMatch ? Number(uidMatch[1]) : 0,
        internalDate: dateMatch ? dateMatch[1] : '',
        folder: folderName,
      });
      messages.push(parsed);
    }

    /* Sort newest first */
    messages.sort((a, b) => {
      if (b.timestampMs !== a.timestampMs) return b.timestampMs - a.timestampMs;
      return b.uid - a.uid;
    });
    return messages;
  }

  async logout() {
    if (!this.closed) {
      await this.command('LOGOUT', 3000).catch(() => {});
    }
    this.close();
  }

  close() {
    this.closed = true;
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
  }
}

async function openAuthenticatedImapSession(email, password) {
  const cfg = getDirectImapConfig(email);
  let accessToken = '';
  let loginSecret = password;

  if (cfg.authType === 'xoauth2') {
    accessToken = await getMicrosoftImapAccessToken(email, password);
  } else if (cfg.authType === 'app-password') {
    const { imapPassword } = parseAppPasswordSecret(password);
    if (!imapPassword) {
      const err = new Error(
        `${cfg.label} rejected login for ${email} (missing IMAP password — use email:password:IMAP_password).`
      );
      err.permanentAuthFailure = true;
      throw err;
    }
    loginSecret = imapPassword;
  }

  const session = await SimpleImapSession.connect({
    host: cfg.host,
    port: cfg.port,
    useTls: cfg.useTls,
    label: cfg.label,
  });
  try {
    if (cfg.authType === 'xoauth2') {
      try {
        await session.authenticateXoauth2(email, accessToken);
      } catch (authErr) {
        /* If cached access token expired early, force-refresh once and retry on a new session */
        session.close();
        const freshToken = await getMicrosoftImapAccessToken(email, password, { forceRefresh: true });
        const retrySession = await SimpleImapSession.connect({
          host: cfg.host,
          port: cfg.port,
          useTls: cfg.useTls,
          label: cfg.label,
        });
        try {
          await retrySession.authenticateXoauth2(email, freshToken);
          return { session: retrySession, cfg };
        } catch (retryErr) {
          retrySession.close();
          throw retryErr;
        }
      }
    } else {
      await session.login(email, loginSecret);
    }
    return { session, cfg };
  } catch (err) {
    session.close();
    throw err;
  }
}

/**
 * Fast pre-run health check (~1-3s): verifies the IMAP mailbox is live, not suspended/shutdown/locked,
 * and can open `INBOX` before CS GIFT launches a browser profile or submits an SSN to Credit Strong.
 *
 * Returns `{ ok: true, providerLabel }` or `{ ok: false, permanent: boolean, providerLabel, reason }`.
 */
export async function checkImapMailboxLive({ email, password } = {}) {
  const cleanEmail = String(email || '').trim();
  const providerLabel = getDirectImapLabel(cleanEmail);
  if (!isDirectImapAddress(cleanEmail)) {
    return { ok: true, skipped: true, providerLabel: 'non-imap' };
  }

  for (let attempt = 1; attempt <= 2; attempt++) {
    let session = null;
    try {
      const opened = await openAuthenticatedImapSession(cleanEmail, password);
      session = opened.session;
      const sel = await session.command('SELECT "INBOX"', 12000);
      if (sel.status !== 'OK') {
        const err = new Error(`${providerLabel} could not open INBOX for ${cleanEmail} (${sel.status} ${sel.text}).`);
        err.permanentAuthFailure = true;
        throw err;
      }
      return { ok: true, providerLabel };
    } catch (err) {
      const msg = String(err?.message || err || 'IMAP check failed').trim();
      const isPermanent =
        Boolean(err?.permanentAuthFailure) ||
        /rejected login|invalid_grant|unauthorized_client|AADSTS|disabled|suspended|locked|could not open INBOX|missing OAuth2/i.test(
          msg
        );
      if (isPermanent) {
        return {
          ok: false,
          permanent: true,
          providerLabel,
          reason: msg,
        };
      }
      if (attempt < 2) {
        await sleep(1400);
        continue;
      }
      return {
        ok: false,
        permanent: false,
        providerLabel,
        reason: msg,
      };
    } finally {
      if (session) {
        await session.logout().catch(() => session.close());
      }
    }
  }

  return { ok: false, permanent: false, providerLabel, reason: 'IMAP preflight failed' };
}

/**
 * Connects to the email's IMAP server (Outlook/Hotmail OAuth2, GMX, or Rambler)
 * and fetches the newest messages across `INBOX` and `Junk` / `Spam`.
 */
export async function fetchImapRecentMessages({ email, password, maxPerFolder = 12 } = {}) {
  const { session, cfg } = await openAuthenticatedImapSession(email, password);
  try {
    const all = [];
    for (const folder of cfg.folders) {
      const limit = folder.toUpperCase() === 'INBOX' ? maxPerFolder : Math.min(8, maxPerFolder);
      const msgs = await session.fetchRecentFromFolder(folder, limit).catch(() => []);
      all.push(...msgs);
    }
    all.sort((a, b) => {
      if (b.timestampMs !== a.timestampMs) return b.timestampMs - a.timestampMs;
      return b.uid - a.uid;
    });
    return all;
  } finally {
    await session.logout().catch(() => session.close());
  }
}

export const fetchRamblerRecentMessages = fetchImapRecentMessages;

function unwrapEmailRedirectUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';
  try {
    const u = new URL(clean);
    const isDeref =
      /(?:^|\.)deref-(?:mail|gmx|web)\.[a-z.]+$/i.test(u.hostname) ||
      (/(?:mail\.com|gmx\.[a-z.]+)$/i.test(u.hostname) && /(?:dereferrer|redirect|^\/r\/)/i.test(u.pathname));
    if (isDeref) {
      const inner = u.searchParams.get('redirectUrl') || u.searchParams.get('url') || u.searchParams.get('to');
      if (inner && /^https?:\/\//i.test(inner)) return inner.trim();
    }
  } catch {
    /* ignore */
  }
  return clean;
}

function isCreditStrongRelatedMessage(msg) {
  const combinedHead = `${msg.from || ''}\n${msg.subject || ''}`;
  if (/credit\s*strong|creditstrong/i.test(combinedHead)) return true;
  const bodySample = `${msg.textBody || ''}\n${stripHtmlTags(msg.htmlBody || '')}`.slice(0, 4000);
  return /credit\s*strong|creditstrong\.com/i.test(bodySample);
}

/**
 * Extracts the Credit Strong "Verify Email" CTA link from a decoded email message
 * (supporting both SendGrid click-tracking links and direct `apply.creditstrong.com/confirm/email/...` URLs).
 */
export function extractCreditStrongVerifyUrlFromMessage(msg, excludeHrefs = null) {
  if (!msg || !isCreditStrongRelatedMessage(msg)) return '';
  const excluded = excludeHrefs instanceof Set ? excludeHrefs : new Set();

  const html = String(msg.htmlBody || '');
  const candidates = [];

  /* 1. Scan HTML `<a ... href="...">label</a>` tags */
  const anchorRe = /<a\b([^>]*?)>([\s\S]*?)<\/a>/gi;
  for (const m of html.matchAll(anchorRe)) {
    const attrs = m[1] || '';
    const innerHtml = m[2] || '';
    const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    if (!hrefMatch) continue;
    const rawHref = unwrapEmailRedirectUrl(
      decodeHtmlEntities(hrefMatch[1] || hrefMatch[2] || hrefMatch[3] || '').trim()
    );
    if (!/^https?:\/\//i.test(rawHref)) continue;
    if (excluded.has(rawHref)) continue;

    const altTexts = [...innerHtml.matchAll(/\balt\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)]
      .map((am) => am[1] || am[2] || '')
      .join(' ');
    const titleMatch = attrs.match(/\b(?:title|aria-label)\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
    const label = `${stripHtmlTags(innerHtml)} ${altTexts} ${titleMatch ? titleMatch[1] || titleMatch[2] : ''}`
      .replace(/\s+/g, ' ')
      .trim();

    if (
      /unsubscribe|privacy\s+policy|terms\s+of|contact\s+us|manage\s+preferences|change\s+email|view\s+in\s+browser/i.test(
        label
      )
    ) {
      continue;
    }

    const textMatches = label.length <= 95 && VERIFY_LINK_TEXT_RE.test(label);
    const hrefMatches =
      /confirm\/email|verify[-_]?email/i.test(rawHref) ||
      (/creditstrong\.com/i.test(rawHref) && /confirm|verify|token|email/i.test(rawHref));

    if (!textMatches && !hrefMatches) continue;
    const isGreenStyled = /107\s*,\s*189\s*,\s*68|#6bbd44|#5cb85c|background(?:-color)?\s*:\s*green/i.test(attrs);
    const priority = textMatches && isGreenStyled ? 0 : textMatches && hrefMatches ? 1 : textMatches ? 2 : 3;
    candidates.push({ href: rawHref, priority });
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => a.priority - b.priority);
    return candidates[0].href;
  }

  /* 2. Fallback to plain-text URLs if message was text/plain only */
  const plainSource = `${msg.textBody || ''}\n${stripHtmlTags(html)}`;
  if (!/verify\s+(?:your\s+)?email|confirm\s+(?:your\s+)?email|email\s+verification/i.test(`${msg.subject}\n${plainSource}`)) {
    return '';
  }
  for (const m of plainSource.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) {
    const u = unwrapEmailRedirectUrl(decodeHtmlEntities(m[0].replace(/[.,;]+$/, '')).trim());
    if (excluded.has(u)) continue;
    if (/unsubscribe|privacy|terms/i.test(u)) continue;
    if (/confirm\/email|verify[-_]?email|sendgrid\.net\/ls\/click|creditstrong\.com\/.*(?:confirm|verify|token)/i.test(u)) {
      return u;
    }
  }
  return '';
}

async function inspectVerificationTabState(tab) {
  let url = '';
  try {
    url = tab.url() || '';
  } catch {
    return { state: '', reason: '' };
  }
  if (/^(?:chrome-error|edge-error):/i.test(url)) {
    return { state: 'unreachable', reason: "This site can't be reached" };
  }
  const text = await tab.locator('body').innerText({ timeout: 1000 }).catch(() => '');
  if (/successfully\s+verified|email\s+(?:has\s+been|is)\s+verified|already\s+verified/i.test(text)) {
    return { state: 'verified', reason: '' };
  }
  if (
    /link\s+we\s+sent\s+you\s+has\s+expired|verification\s+link\s+(?:has\s+)?expired|link\s+has\s+expired|request\s+a\s+new\s+verification\s+link/i.test(
      text
    )
  ) {
    return { state: 'expired', reason: '' };
  }
  if (/we'll be right back|temporarily down for maintenance/i.test(text)) {
    return { state: 'maintenance', reason: '' };
  }
  if (NETWORK_ERR_TEXT_RE.test(text)) {
    return { state: 'unreachable', reason: "This site can't be reached" };
  }
  return { state: '', reason: '' };
}

/**
 * Verifies a Credit Strong account using instant SSL/TLS IMAP (`imap.gmx.com:993` / `imap.rambler.ru:993`)
 * and opens the verification link inside the account's own browser context.
 */
export async function verifyCreditStrongEmailViaImap(
  context,
  { email, password, accountPassword = '', creditPage = null, knownUnverifiedGate = false, onLog = null, shouldStop = null } = {}
) {
  const log = (line) => {
    if (typeof onLog === 'function') onLog(line);
    else console.log(line);
  };

  const providerLabel = getDirectImapLabel(email);
  let unverifiedGateKnown = Boolean(knownUnverifiedGate);
  const expiredHrefs = new Set();
  const deadline = Date.now() + 105_000;
  let nudgedOnceOnWait = false;
  let pollCount = 0;

  log(`Checking ${providerLabel} (${email}) for Credit Strong verification link…`);

  while (Date.now() < deadline) {
    checkStop(shouldStop);
    pollCount += 1;

    let messages = [];
    try {
      messages = await fetchImapRecentMessages({ email, password, maxPerFolder: 12 });
    } catch (err) {
      if (/rejected login/i.test(err?.message || '')) {
        log(err.message);
        return false;
      }
      if (pollCount === 1 || pollCount % 4 === 0) {
        log(`${providerLabel} transient check error (${err.message || 'retrying'})…`);
      }
      await sleepWithStop(3000, shouldStop);
      continue;
    }

    let candidateUrl = '';
    for (const msg of messages) {
      const link = extractCreditStrongVerifyUrlFromMessage(msg, expiredHrefs);
      if (link) {
        candidateUrl = link;
        break;
      }
    }

    if (!candidateUrl) {
      if (!nudgedOnceOnWait && pollCount >= 6 && creditPage && (await isCreditStrongEmailGateOnPage(creditPage))) {
        nudgedOnceOnWait = true;
        await activateTabIfHidden(creditPage);
        await nudgeVerificationSend(creditPage, log);
      }
      await sleepWithStop(3000, shouldStop);
      continue;
    }

    log(`Found Credit Strong verification link via ${providerLabel}. Opening link in this browser…`);
    const verifyTab = await context.newPage();
    try {
      await activateTabIfHidden(verifyTab);
      await verifyTab.goto(candidateUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});

      let settleUntil = Date.now() + 22_000;
      let reloads = 0;
      let outcome = { state: '', reason: '' };

      while (Date.now() < settleUntil) {
        checkStop(shouldStop);
        outcome = await inspectVerificationTabState(verifyTab);
        if (outcome.state === 'unreachable' && reloads < 2) {
          reloads += 1;
          log(`Verification link page issue (${outcome.reason}) — waiting 2.5s and reloading (${reloads}/2)…`);
          await sleepWithStop(2500, shouldStop);
          await verifyTab.goto(candidateUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
          settleUntil = Math.max(settleUntil, Date.now() + 14_000);
          outcome = { state: '', reason: '' };
          continue;
        }
        if (outcome.state) break;
        await sleepWithStop(450, shouldStop);
      }

      if (outcome.state === 'verified') {
        await verifyTab.close().catch(() => {});
        if (creditPage) await activateTabIfHidden(creditPage);
        log(`Email confirmed via ${providerLabel}. Returned to the Credit Strong tab.`);
        return true;
      }

      if (outcome.state === 'expired') {
        expiredHrefs.add(candidateUrl);
        try {
          const finalExpiredUrl = verifyTab.url();
          if (finalExpiredUrl) expiredHrefs.add(finalExpiredUrl);
        } catch {
          /* ignore */
        }

        if (unverifiedGateKnown) {
          log(`That older ${providerLabel} verification link was expired. Requesting/waiting for the newly sent link…`);
          await verifyTab.close().catch(() => {});
          if (creditPage && (await isCreditStrongEmailGateOnPage(creditPage))) {
            await activateTabIfHidden(creditPage);
            await nudgeVerificationSend(creditPage, log);
          }
          await sleepWithStop(3800, shouldStop);
          continue;
        }

        if (accountPassword) {
          log('Verification link shows expired — signing into Credit Strong to check if already verified or resend…');
          const shellReady = await openAuthenticatedCreditStrongPage(
            verifyTab,
            'https://apply.creditstrong.com/Consumer/home',
            {
              email,
              password: accountPassword,
              mailboxPassword: password,
              shouldStop,
              log,
              timeoutMs: 30_000,
            }
          );
          await sleep(1600);
          const alreadyVerified =
            shellReady &&
            !(await isCreditStrongLoginOrExpired(verifyTab)) &&
            /apply\.creditstrong\.com/i.test(verifyTab.url() || '') &&
            !(await isCreditStrongEmailGateOnPage(verifyTab));

          if (alreadyVerified) {
            const destUrl = verifyTab.url();
            if (creditPage && creditPage !== verifyTab) {
              await creditPage.goto(destUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {});
            }
            await verifyTab.close().catch(() => {});
            if (creditPage) await activateTabIfHidden(creditPage);
            log('Signed in to Credit Strong — email was already verified earlier! Continuing directly to checkout.');
            return true;
          }

          unverifiedGateKnown = true;
          const nudged = await nudgeVerificationSend(verifyTab, log);
          await verifyTab.close().catch(() => {});
          if (creditPage) await activateTabIfHidden(creditPage);
          if (nudged) {
            log(`Requested a new verification link from Credit Strong. Polling ${providerLabel} for the fresh email…`);
          }
          await sleepWithStop(4200, shouldStop);
          continue;
        }
      }

      if (outcome.state === 'maintenance') {
        log('Credit Strong verification page showed maintenance — waiting 12s and retrying…');
        await verifyTab.close().catch(() => {});
        await sleepWithStop(12_000, shouldStop);
        continue;
      }

      await verifyTab.close().catch(() => {});
      await sleepWithStop(3000, shouldStop);
    } finally {
      if (!verifyTab.isClosed?.()) {
        await verifyTab.close().catch(() => {});
      }
      if (creditPage) await activateTabIfHidden(creditPage).catch(() => {});
    }
  }

  log(`Timed out waiting for a valid Credit Strong verification email in ${providerLabel}.`);
  return false;
}

export const verifyCreditStrongEmailViaRambler = verifyCreditStrongEmailViaImap;

/**
 * Polls direct IMAP (`INBOX` + `Spam`) for a Credit Strong 4-8 digit device-verification OTP code
 * ("Please verify it is you") without opening any webmail browser tab.
 */
export async function fetchCreditStrongOtpFromImap({
  email,
  password,
  excludeCodes = new Set(),
  sinceMs = Date.now() - 180_000,
  onLog = null,
  shouldStop = null,
} = {}) {
  const log = (line) => {
    if (typeof onLog === 'function') onLog(line);
    else console.log(line);
  };

  const providerLabel = getDirectImapLabel(email);
  log(`Polling ${providerLabel} (${email}) for Credit Strong verification code…`);
  const deadline = Date.now() + 80_000;

  while (Date.now() < deadline) {
    checkStop(shouldStop);
    let messages = [];
    try {
      messages = await fetchImapRecentMessages({ email, password, maxPerFolder: 10 });
    } catch (err) {
      if (/rejected login/i.test(err?.message || '')) {
        log(err.message);
        return '';
      }
      await sleepWithStop(2600, shouldStop);
      continue;
    }

    for (const msg of messages) {
      if (!isCreditStrongRelatedMessage(msg)) continue;
      if (msg.timestampMs > 0 && sinceMs > 0 && msg.timestampMs < sinceMs - 60_000) continue;
      if (
        /please\s+verify\s+your\s+email/i.test(msg.subject || '') &&
        !/code|passcode|otp|verify\s+it\s+is\s+you|device/i.test(msg.subject || '')
      ) {
        continue;
      }
      const combinedText = `${msg.subject || ''}\n${msg.textBody || ''}\n${stripHtmlTags(msg.htmlBody || '')}`;
      const code = extractCreditStrongOtpFromText(combinedText, excludeCodes);
      if (code) {
        log(`Read Credit Strong verification code via ${providerLabel} (${code.length} digits).`);
        return code;
      }
    }

    await sleepWithStop(2800, shouldStop);
  }

  log(`Timed out waiting for the Credit Strong verification code in ${providerLabel}.`);
  return '';
}

export const fetchCreditStrongOtpFromRambler = fetchCreditStrongOtpFromImap;

/**
 * Generic FirstMail-compatible verification poller for direct IMAP (`pollForVerification` fallback).
 */
export async function pollImapForVerification(
  { email, password },
  { since = Date.now() - 90_000, timeoutMs = 120_000, intervalMs = 3000, senderIncludes = '', subjectIncludes = '' } = {}
) {
  const providerLabel = getDirectImapLabel(email);
  const sinceMs = typeof since === 'number' ? since : new Date(since).getTime();
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const messages = await fetchImapRecentMessages({ email, password, maxPerFolder: 10 });
    for (const msg of messages) {
      if (msg.timestampMs > 0 && msg.timestampMs < sinceMs - 30_000) continue;
      if (senderIncludes && !String(msg.from || '').toLowerCase().includes(String(senderIncludes).toLowerCase())) {
        continue;
      }
      if (subjectIncludes && !String(msg.subject || '').toLowerCase().includes(String(subjectIncludes).toLowerCase())) {
        continue;
      }
      const link = extractCreditStrongVerifyUrlFromMessage(msg);
      const combinedText = `${msg.subject || ''}\n${msg.textBody || ''}\n${stripHtmlTags(msg.htmlBody || '')}`;
      const code = extractCreditStrongOtpFromText(combinedText);
      if (link || code) {
        return {
          code: code || null,
          link: link || null,
          subject: msg.subject,
          from: msg.from,
        };
      }
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for verification email in ${providerLabel} (${email}).`);
}

export const pollRamblerForVerification = pollImapForVerification;

function extractAllCodesFromMessageText(text) {
  const src = String(text || '');
  const found = [];
  const seen = new Set();

  const pushCode = (raw) => {
    const c = String(raw || '').trim();
    if (!/^\d{4,8}$/.test(c)) return;
    /* Ignore common calendar years (2020-2035) and CSS/zip noise when standalone */
    if (/^20[2-3]\d$/.test(c)) return;
    if (!seen.has(c)) {
      seen.add(c);
      found.push(c);
    }
  };

  const csOtp = extractCreditStrongOtpFromText(src);
  if (csOtp) pushCode(csOtp);

  const contextualRe =
    /(?:verification|verify|security|passcode|one[- ]?time|otp|login|auth(?:entication)?|confirm(?:ation)?|pin|code)(?:\s+is|\s*[:#=-])?\s*(\d{4,8})\b/gi;
  for (const m of src.matchAll(contextualRe)) {
    pushCode(m[1]);
  }
  return found.slice(0, 6);
}

function extractReadableLinksFromMessage(msg) {
  const html = String(msg?.htmlBody || '');
  const text = String(msg?.textBody || '');
  const seen = new Set();
  const out = [];

  const PRIMARY_ACTION_RE =
    /\b(?:claim|redeem|reward|gift|bonus|payout|voucher|prepaid|referral|verify|confirm|activate|sign\s*in|view\s+reward|get\s+your|open|accept)\b/i;
  const SKIP_ASSET_URL_RE = /\.(?:png|jpe?g|gif|svg|webp|ico|css|woff2?|ttf)(?:[?#]|$)/i;
  const NOISE_LABEL_RE =
    /^(?:unsubscribe|manage\s+preferences|email\s+preferences|privacy\s+policy|terms\s+(?:of\s+(?:use|service)|and\s+conditions)|view\s+in\s+browser)$/i;

  const addLink = (rawHref, rawLabel = '') => {
    const href = unwrapEmailRedirectUrl(decodeHtmlEntities(String(rawHref || '').trim()));
    if (!/^https?:\/\//i.test(href)) return;
    if (SKIP_ASSET_URL_RE.test(href)) return;
    if (seen.has(href)) return;

    const label = String(rawLabel || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 110);
    if (label && NOISE_LABEL_RE.test(label)) return;
    if (/unsubscribe|optout|opt-out|list-unsubscribe/i.test(href) && !PRIMARY_ACTION_RE.test(label)) return;

    seen.add(href);
    let host = '';
    try {
      host = new URL(href).hostname.replace(/^www\./i, '');
    } catch {
      /* ignore */
    }
    const isPrimary =
      PRIMARY_ACTION_RE.test(label) ||
      /(?:confirm\/email|verify|reward|gift|redeem|claim|tremendous|tango|referralrock|creditstrong\.com)/i.test(href);

    out.push({
      label: label || host || 'Open link',
      host,
      url: href,
      isPrimary,
    });
  };

  const verifyLink = extractCreditStrongVerifyUrlFromMessage(msg);
  if (verifyLink) {
    addLink(verifyLink, 'Verify Email (Credit Strong)');
  }

  const anchorRe = /<a\b([^>]*?)>([\s\S]*?)<\/a>/gi;
  for (const m of html.matchAll(anchorRe)) {
    const attrs = m[1] || '';
    const inner = m[2] || '';
    const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    if (!hrefMatch) continue;
    const altTexts = [...inner.matchAll(/\balt\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)]
      .map((am) => am[1] || am[2] || '')
      .join(' ');
    const titleMatch = attrs.match(/\b(?:title|aria-label)\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
    const label = `${stripHtmlTags(inner)} ${altTexts} ${titleMatch ? titleMatch[1] || titleMatch[2] : ''}`.trim();
    addLink(hrefMatch[1] || hrefMatch[2] || hrefMatch[3] || '', label);
  }

  for (const m of text.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) {
    addLink(m[0].replace(/[.,;]+$/, ''), '');
  }

  out.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
  return out.slice(0, 14);
}

/**
 * Fetches recent emails across `INBOX` + `Bulk`/`Junk`/`Spam` and returns clean structured
 * messages, clickable links (gift/reward/verification), and OTP codes for the CS GIFT Dashboard Inbox Viewer.
 */
export async function inspectImapInboxMessages({ email, password, maxPerFolder = 15 } = {}) {
  const cleanEmail = String(email || '').trim();
  if (!isDirectImapAddress(cleanEmail)) {
    throw new Error(
      `Direct IMAP Inbox Viewer supports AOL, Yahoo, Outlook/Hotmail (OAuth2), GMX, and Rambler emails (received ${cleanEmail || 'empty'}).`
    );
  }
  const providerLabel = getDirectImapLabel(cleanEmail);
  const rawMessages = await fetchImapRecentMessages({
    email: cleanEmail,
    password,
    maxPerFolder,
  });

  const messages = rawMessages.map((m, index) => {
    const cleanBody = (String(m.textBody || '').trim() || stripHtmlTags(m.htmlBody || '')).trim();
    const combinedForCodes = `${m.subject || ''}\n${m.textBody || ''}\n${stripHtmlTags(m.htmlBody || '')}`;
    const codes = extractAllCodesFromMessageText(combinedForCodes);
    const links = extractReadableLinksFromMessage(m);
    return {
      id: `${m.folder || 'INBOX'}-${m.uid || index + 1}-${index}`,
      uid: m.uid || 0,
      folder: m.folder || 'INBOX',
      subject: m.subject || '(No subject)',
      from: m.from || '',
      dateIso: m.date && !Number.isNaN(m.date.getTime()) ? m.date.toISOString() : '',
      timestampMs: m.timestampMs || 0,
      codes,
      links,
      snippet: cleanBody.replace(/\s+/g, ' ').slice(0, 190),
      bodyText: cleanBody.slice(0, 4500),
    };
  });

  return {
    email: cleanEmail,
    providerLabel,
    messages,
  };
}
