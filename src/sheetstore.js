import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson, ensureDir } from './util.js';
import { parseEmailWithPassword, loadDotEnv } from './firstmail.js';
import { resolveDataPath } from './paths.js';

const DIR = resolveDataPath('sheets');

const slug = (s) =>
  String(s || 'sheet')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'sheet';

function file(id) {
  return path.join(DIR, `${id}.json`);
}

/** Columns the Credit Strong flow expects, used to seed a first sheet. */
export const DEFAULT_COLUMNS = [
  'email',
  'firstName',
  'lastName',
  'phone',
  'addressLine1',
  'city',
  'state',
  'zip',
  'dateOfBirth',
  'password',
  'ssn',
  'proxy',
  'ixProfileId',
  'status',
  'paymentStatus',
  'emailVerified',
  'ficoScore',
];
export const SUCCESS_SHEET_ID = 'successful-accounts';
export const SUCCESS_COUNTDOWN_DAYS = 5;
export const SUCCESS_COUNTDOWN_MS = SUCCESS_COUNTDOWN_DAYS * 24 * 60 * 60 * 1000;
export const SUCCESS_COLUMNS = [
  'countdown',
  'createdAt',
  'email',
  'firstName',
  'lastName',
  'phone',
  'ssn',
  'ficoScore',
  'password',
  'cardNumber',
  'referralLink',
  'referredBy',
  'finalUrl',
  'outcome',
];

/** Formats the 5-day backward countdown from `createdAt` (returns `'Ready'` once 5 days pass). */
export function formatSuccessCountdownText(createdAtRaw, nowMs = Date.now()) {
  const raw = String(createdAtRaw ?? '').trim();
  if (!raw) return '';
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return '';
  const remMs = ts + SUCCESS_COUNTDOWN_MS - nowMs;
  if (remMs <= 0) return 'Ready';
  const totalMins = Math.max(1, Math.ceil(remMs / 60000));
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  const mins = totalMins % 60;
  return `${days}d ${hours}h ${mins}m`;
}
export const CARDS_SHEET_ID = 'payment-cards';
export const CARD_COLUMNS = ['cardNumber', 'month', 'year', 'cvv', 'status', 'usedFor'];
export const SHEET_CATEGORIES = new Set(['accounts', 'cards', 'successful']);

/**
 * Infers or normalizes a sheet's category ('accounts' | 'cards' | 'successful')
 * so both newly categorized sheets and legacy sheets resolve consistently.
 */
export function inferSheetCategory(sheet, fallbackId = '') {
  const id = String(sheet?.id || fallbackId || '').trim();
  if (id === SUCCESS_SHEET_ID || sheet?.category === 'successful') return 'successful';
  if (sheet?.category === 'cards') return 'cards';
  if (sheet?.category === 'accounts' && id !== CARDS_SHEET_ID) return 'accounts';
  if (id === CARDS_SHEET_ID) return 'cards';
  const cols = Array.isArray(sheet?.columns) ? sheet.columns : [];
  if (cols.includes('cardNumber') && !cols.includes('ssn') && !cols.includes('firstName')) {
    return 'cards';
  }
  return 'accounts';
}

function readAllRawCardSheets() {
  if (!fs.existsSync(DIR)) return [];
  const out = [];
  for (const f of fs.readdirSync(DIR)) {
    if (!f.endsWith('.json')) continue;
    const fullPath = path.join(DIR, f);
    try {
      const s = readJson(fullPath);
      const id = String(s?.id || f.replace(/\.json$/i, '')).trim();
      if (!id) continue;
      if (inferSheetCategory(s, id) === 'cards') {
        const mtimeMs = (() => {
          try {
            return fs.statSync(fullPath).mtimeMs || 0;
          } catch {
            return 0;
          }
        })();
        out.push({ id, sheet: s, fullPath, rowCount: Array.isArray(s.rows) ? s.rows.length : 0, mtimeMs });
      }
    } catch {
      /* ignore unreadable file */
    }
  }
  return out;
}

/**
 * Resolves the ID of the active Payment Cards sheet that the bot uses for all card trials & status updates.
 * Prefers the sheet explicitly marked `activeCardSheet: true`, then `'payment-cards'`, then the most populated/recent card sheet.
 */
export function resolveCardsSheetId() {
  const cardSheets = readAllRawCardSheets();
  if (!cardSheets.length) return CARDS_SHEET_ID;
  const flagged = cardSheets.find((entry) => entry.sheet?.activeCardSheet === true);
  if (flagged) return flagged.id;
  const defaultNamed = cardSheets.find((entry) => entry.id === CARDS_SHEET_ID);
  if (defaultNamed) return defaultNamed.id;
  cardSheets.sort((a, b) => {
    if (b.rowCount !== a.rowCount) return b.rowCount - a.rowCount;
    return b.mtimeMs - a.mtimeMs;
  });
  return cardSheets[0].id;
}

/** Marks a specific 'cards'-category sheet as the active card sheet used by the bot. */
export function setActiveCardsSheet(targetId) {
  const cleanId = String(targetId || '').trim();
  if (!cleanId) throw new Error('Sheet id is required.');
  const target = getSheet(cleanId);
  if (inferSheetCategory(target, cleanId) !== 'cards') {
    throw new Error(`"${target.name || cleanId}" is not a Payment Cards sheet.`);
  }
  const cardSheets = readAllRawCardSheets();
  for (const entry of cardSheets) {
    const shouldBeActive = entry.id === cleanId;
    const nextCategory = 'cards';
    if (entry.sheet.activeCardSheet !== shouldBeActive || entry.sheet.category !== nextCategory) {
      entry.sheet.category = nextCategory;
      entry.sheet.activeCardSheet = shouldBeActive;
      writeJson(entry.fullPath, entry.sheet);
    }
  }
  return getSheet(cleanId);
}

/** Parse pipe- or newline-delimited card remarks (most recent status first). */
export function parseCardHistoryList(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return [];
  return s
    .split(/\s*\|\s*|\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** Most recent status remark on a Payment cards row (lowercased). */
export function currentCardStatus(raw) {
  return (parseCardHistoryList(raw)[0] || '').toLowerCase();
}

/** True when ANY remark in the card's status history was "works" or "paid". */
export function cardEverWorked(raw) {
  return parseCardHistoryList(raw).some((entry) => /^(works|paid)$/i.test(entry));
}

/**
 * Spreadsheets strip leading zeros from numeric CVVs (e.g. "045" -> "45").
 * Whenever a CVV has exactly 2 digits, automatically prepend "0" ("45" -> "045").
 */
export function normalizeCardCvv(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length === 2) return `0${digits}`;
  return digits;
}

export const CARD_WORKS_COOLDOWN_MS = 5 * 60 * 1000;
export const CARD_FAIL_RETRY_COOLDOWN_MS = 20 * 60 * 1000;
export const CARD_MAX_FAILURES_AFTER_WORK = 2;

/* Disabled (false) by default; can be toggled ON/OFF live anytime from the Dashboard */
let workingCardWait5mEnabled = false;
let cardOutcomeListener = null;

export function setCardOutcomeListener(fn) {
  cardOutcomeListener = typeof fn === 'function' ? fn : null;
}

export function isWorkingCardWait5mEnabled() {
  return workingCardWait5mEnabled;
}

export function setWorkingCardWait5mEnabled(enabled) {
  workingCardWait5mEnabled = Boolean(enabled);
  return workingCardWait5mEnabled;
}

/**
 * Evaluates whether a Payment cards row is eligible right now, cooling down, or permanently retired:
 *  - Fresh unused card ("") -> eligible immediately (tier 3).
 *  - Working card (0 failures since last works/paid) -> immediate reuse by default, or 5-minute cooldown when workingCardWait5mEnabled is true (tier 1).
 *  - Working card that failed once since last works/paid -> 20-minute cooldown after failure, then 1 retry (tier 2).
 *  - Working card that failed 2 times since last works/paid -> permanently retired (never tried again).
 *  - Card that never worked and already failed -> permanently retired.
 */
export function analyzeCardRetryState(
  rawStatus,
  timingEntry = null,
  now = Date.now(),
  { wait5mOnWorks = workingCardWait5mEnabled } = {}
) {
  const remarks = parseCardHistoryList(rawStatus).map((x) => x.toLowerCase());
  const lastTriedAt = Number(timingEntry?.lastTriedAt) || 0;

  if (remarks.length === 0) {
    return {
      isFreshUnused: true,
      everWorked: false,
      worksCurrently: false,
      failuresSinceWork: 0,
      eligibleNow: true,
      inCooldown: false,
      cooldownMsRemaining: 0,
      cooldownUntil: 0,
      cooldownReason: '',
      permanentlyExhausted: false,
      lastTriedAt: 0,
      tier: 3,
    };
  }

  if (/^(unsupported|invalid\s+(cvv|card|exp))/i.test(remarks[0])) {
    return {
      isFreshUnused: false,
      everWorked: false,
      worksCurrently: false,
      failuresSinceWork: 0,
      eligibleNow: false,
      inCooldown: false,
      cooldownMsRemaining: 0,
      cooldownUntil: 0,
      cooldownReason: '',
      permanentlyExhausted: true,
      lastTriedAt,
      tier: 99,
    };
  }

  const lastWorkIdx = remarks.findIndex((r) => r === 'works' || r === 'paid');
  if (lastWorkIdx < 0) {
    return {
      isFreshUnused: false,
      everWorked: false,
      worksCurrently: false,
      failuresSinceWork: remarks.filter((r) => r !== 'linked').length,
      eligibleNow: false,
      inCooldown: false,
      cooldownMsRemaining: 0,
      cooldownUntil: 0,
      cooldownReason: '',
      permanentlyExhausted: true,
      lastTriedAt,
      tier: 99,
    };
  }

  const failuresSinceWork = remarks.slice(0, lastWorkIdx).filter((r) => r !== 'linked').length;
  if (failuresSinceWork >= CARD_MAX_FAILURES_AFTER_WORK) {
    return {
      isFreshUnused: false,
      everWorked: true,
      worksCurrently: false,
      failuresSinceWork,
      eligibleNow: false,
      inCooldown: false,
      cooldownMsRemaining: 0,
      cooldownUntil: 0,
      cooldownReason: '',
      permanentlyExhausted: true,
      lastTriedAt,
      tier: 99,
    };
  }

  const worksCurrently = failuresSinceWork === 0;
  const requiredGapMs = worksCurrently ? (wait5mOnWorks ? CARD_WORKS_COOLDOWN_MS : 0) : CARD_FAIL_RETRY_COOLDOWN_MS;
  const cooldownReason = worksCurrently ? (wait5mOnWorks ? '5m-after-work' : '') : '20m-after-fail';
  const cooldownUntil = lastTriedAt > 0 && requiredGapMs > 0 ? lastTriedAt + requiredGapMs : 0;
  const cooldownMsRemaining = cooldownUntil > now ? cooldownUntil - now : 0;
  const inCooldown = cooldownMsRemaining > 0;

  return {
    isFreshUnused: false,
    everWorked: true,
    worksCurrently,
    failuresSinceWork,
    eligibleNow: !inCooldown,
    inCooldown,
    cooldownMsRemaining,
    cooldownUntil,
    cooldownReason,
    permanentlyExhausted: false,
    lastTriedAt,
    tier: worksCurrently ? 1 : 2,
  };
}

/** Month and year are separate. A full year such as 2030 keeps only 30. */
export function normalizeMonth(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length > 2) return normalizeCardExpiration(digits).slice(0, 2);
  return digits.padStart(2, '0');
}

export function normalizeYear(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.slice(-2).padStart(2, '0');
}

/** Combined MMYY, used only when typing the card form. */
export function normalizeCardExpiration(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length > 4 && /^20\d{2}$/.test(digits.slice(-4))) {
    const month = digits.slice(0, -4).padStart(2, '0').slice(-2);
    return month + digits.slice(-2);
  }
  if (digits.length >= 4) return digits.slice(0, 2) + digits.slice(-2);
  if (digits.length === 3) return `0${digits}`;
  return digits.padStart(2, '0');
}

/** Split a single-cell expiration such as "03/27", "3/2027", "03-27", or "0327" into { month, year } without slashes. */
export function splitCombinedExpiration(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;

  let m = s.match(/^(\d{1,2})\s*[\/\-.\s]\s*(\d{2}|\d{4})$/);
  if (m) {
    const mm = Number(m[1]);
    if (mm >= 1 && mm <= 12) {
      return { month: String(mm).padStart(2, '0'), year: m[2].slice(-2) };
    }
  }

  m = s.match(/^(20\d{2})\s*[\/\-.\s]\s*(\d{1,2})$/);
  if (m) {
    const mm = Number(m[2]);
    if (mm >= 1 && mm <= 12) {
      return { month: String(mm).padStart(2, '0'), year: m[1].slice(-2) };
    }
  }

  const digits = s.replace(/\D/g, '');
  if (s === digits) {
    if (digits.length === 6 && /^20\d{2}$/.test(digits.slice(2))) {
      const mm = Number(digits.slice(0, 2));
      if (mm >= 1 && mm <= 12) return { month: digits.slice(0, 2), year: digits.slice(-2) };
    }
    if (digits.length === 4) {
      const mm = Number(digits.slice(0, 2));
      if (mm >= 1 && mm <= 12) return { month: digits.slice(0, 2), year: digits.slice(2, 4) };
    }
    if (digits.length === 3) {
      const mm = Number(digits[0]);
      const yy = Number(digits.slice(1));
      if (mm >= 1 && mm <= 9 && yy >= 24 && yy <= 45) {
        return { month: `0${mm}`, year: digits.slice(1) };
      }
    }
  }

  return null;
}

export function migrateCardSheet(columns, rows) {
  let cols = columns.slice();
  let out = rows.map((r) => r.slice());
  const exp = cols.indexOf('expiration');
  if (exp >= 0) {
    cols.splice(exp, 1, 'month', 'year');
    out = out.map((r) => {
      const combined = normalizeCardExpiration(r[exp] || '');
      const next = r.slice();
      next.splice(exp, 1, combined.slice(0, 2), combined.slice(-2));
      return next;
    });
  }
  if (!cols.includes('month')) cols.splice(Math.min(1, cols.length), 0, 'month');
  if (!cols.includes('year')) cols.splice(cols.indexOf('month') + 1, 0, 'year');
  const cardI = cols.indexOf('cardNumber');
  const monthI = cols.indexOf('month');
  const yearI = cols.indexOf('year');
  const cvvI = cols.indexOf('cvv');
  const statusI = cols.indexOf('status');
  const usedForI = cols.indexOf('usedFor');

  out = out.map((r) => {
    const next = cols.map((_, i) => (r[i] == null ? '' : String(r[i]).trim()));

    /* Handle full row pasted into cardNumber cell (tab, pipe, or space delimited) */
    if (cardI >= 0 && next[cardI] && !next[monthI] && !next[yearI] && (!cvvI >= 0 || !next[cvvI])) {
      let parts = null;
      if (next[cardI].includes('\t')) parts = next[cardI].split('\t').map((x) => x.trim());
      else if (next[cardI].includes('|')) parts = next[cardI].split('|').map((x) => x.trim());
      else {
        const inline = next[cardI].match(/^(\d[\d\s-]{11,22}\d)[\s,;]+(\d{1,2}\s*[\/\-]\s*(?:\d{2}|\d{4})|\d{4}|\d{6})[\s,;]+(\d{2,4})$/);
        if (inline) parts = [inline[1], inline[2], inline[3]];
      }
      if (parts && parts.length >= 3) {
        next[cardI] = parts[0];
        next[monthI] = parts[1] || '';
        next[yearI] = parts[2] || '';
        if (cvvI >= 0 && parts[3] != null) next[cvvI] = parts[3];
      }
    }

    if (cardI >= 0 && next[cardI]) {
      next[cardI] = next[cardI].replace(/[\s-]+/g, '');
    }

    /* Handle 3-column paste [cardNumber, "03/27", "167"] where month holds MM/YY and year holds CVV */
    if (monthI >= 0 && yearI >= 0 && next[monthI]) {
      const splitExp = splitCombinedExpiration(next[monthI]);
      if (splitExp) {
        const displaced = next[yearI];
        const curCvv = cvvI >= 0 ? next[cvvI] : '';
        if (displaced && !curCvv && cvvI >= 0) {
          /* Shift trailing columns right by 1 so CVV (and optional status/usedFor) land in their own columns */
          if (usedForI >= 0 && statusI >= 0 && next[statusI] && !next[usedForI]) {
            next[usedForI] = next[statusI];
          }
          if (statusI >= 0 && next[cvvI] && !next[statusI]) {
            next[statusI] = next[cvvI];
          }
          next[cvvI] = displaced;
        }
        next[monthI] = splitExp.month;
        next[yearI] = splitExp.year;
      }
    }

    if (monthI >= 0 && next[monthI]) next[monthI] = normalizeMonth(next[monthI]);
    if (yearI >= 0 && next[yearI]) next[yearI] = normalizeYear(next[yearI]);
    if (cvvI >= 0 && next[cvvI]) next[cvvI] = normalizeCardCvv(next[cvvI]);
    return next;
  });
  return { columns: cols, rows: out };
}

const PW_SYMBOLS = '!@#$%&*';

/** Random password (fallback when names are missing). */
export function generatePassword() {
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const digits = '23456789';
  const all = lower + upper + digits + PW_SYMBOLS;
  const pick = (set) => set[crypto.randomInt(set.length)];
  const chars = [pick(lower), pick(upper), pick(digits), pick(PW_SYMBOLS)];
  while (chars.length < 14) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/** Site password from person name: upper + lower + symbol + digits (min ~12 chars). */
export function generatePasswordFromName(firstName, lastName) {
  const clean = (s) => String(s || '').replace(/[^a-zA-Z]/g, '');
  const first = clean(firstName);
  const last = clean(lastName);
  const f = first || 'User';
  const l = last || 'Account';
  const cap = f.charAt(0).toUpperCase() + f.slice(1).toLowerCase();
  const low = l.toLowerCase().slice(0, 8);
  const sym = PW_SYMBOLS[crypto.randomInt(PW_SYMBOLS.length)];
  const num = crypto.randomInt(10, 99);
  const tail = crypto.randomInt(100, 999);
  return `${cap}${sym}${low}${num}${tail}`;
}

/**
 * Sheet DOB is year-first (e.g. 1996-03-27). Credit Strong wants mm/dd/yyyy.
 */
export function formatDateOfBirthForUsForm(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';

  const pad = (n) => String(n).padStart(2, '0');
  const toUs = (year, month, day) => `${pad(month)}/${pad(day)}/${String(year).padStart(4, '0')}`;

  // Year / month / day (sheet default): 1996-03-27, 1996/3/27, 1996.03.27
  let m = s.match(/^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})$/);
  if (m) return toUs(m[1], m[2], m[3]);

  // Already US: 3/27/1996 or 03-27-1996
  m = s.match(/^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{4})$/);
  if (m) return toUs(m[3], m[1], m[2]);

  // Digits only: YYYYMMDD (19960327) vs MMDDYYYY (03271996) — year-first when first 4 look like a year
  const digits = s.replace(/\D/g, '');
  if (digits.length === 8) {
    const y = Number(digits.slice(0, 4));
    if (y >= 1900 && y <= 2100) {
      return toUs(digits.slice(0, 4), digits.slice(4, 6), digits.slice(6, 8));
    }
    return toUs(digits.slice(4, 8), digits.slice(0, 2), digits.slice(2, 4));
  }

  return s;
}

/** Eight digits for mm/dd/yyyy masked inputs (type digits; slashes are added by the site). */
export function dateOfBirthMaskDigits(raw) {
  const us = formatDateOfBirthForUsForm(raw);
  const digits = us.replace(/\D/g, '');
  return digits.length === 8 ? digits : us;
}

/**
 * Digits for the xxx-xxx-xxxx mask. A leading 1 is the US country code and is not typed.
 * 15756374641 and +1 575-637-4641 both become 5756374641. A 10-digit number is left as-is.
 */
export function phoneDigitsForUsForm(raw) {
  let digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  else if (digits.length > 11 && digits.startsWith('1')) digits = digits.slice(1, 11);
  return digits;
}

const US_STATE_NAME_TO_CODE = {
  ALABAMA: 'AL', ALASKA: 'AK', ARIZONA: 'AZ', ARKANSAS: 'AR', CALIFORNIA: 'CA', COLORADO: 'CO',
  CONNECTICUT: 'CT', DELAWARE: 'DE', FLORIDA: 'FL', GEORGIA: 'GA', HAWAII: 'HI', IDAHO: 'ID',
  ILLINOIS: 'IL', INDIANA: 'IN', IOWA: 'IA', KANSAS: 'KS', KENTUCKY: 'KY', LOUISIANA: 'LA',
  MAINE: 'ME', MARYLAND: 'MD', MASSACHUSETTS: 'MA', MICHIGAN: 'MI', MINNESOTA: 'MN', MISSISSIPPI: 'MS',
  MISSOURI: 'MO', MONTANA: 'MT', NEBRASKA: 'NE', NEVADA: 'NV', 'NEW HAMPSHIRE': 'NH', 'NEW JERSEY': 'NJ',
  'NEW MEXICO': 'NM', 'NEW YORK': 'NY', 'NORTH CAROLINA': 'NC', 'NORTH DAKOTA': 'ND', OHIO: 'OH',
  OKLAHOMA: 'OK', OREGON: 'OR', PENNSYLVANIA: 'PA', 'RHODE ISLAND': 'RI', 'SOUTH CAROLINA': 'SC',
  'SOUTH DAKOTA': 'SD', TENNESSEE: 'TN', TEXAS: 'TX', UTAH: 'UT', VERMONT: 'VT', VIRGINIA: 'VA',
  WASHINGTON: 'WA', 'WEST VIRGINIA': 'WV', WISCONSIN: 'WI', WYOMING: 'WY', 'DISTRICT OF COLUMBIA': 'DC',
  'WASHINGTON DC': 'DC',
};

/** Normalize sheet row values before a run. */
export function normalizeSignupData(data) {
  const out = { ...data };
  if (out.state != null && String(out.state).trim()) {
    const rawState = String(out.state)
      .trim()
      .toUpperCase()
      .replace(/\./g, '')
      .replace(/\s+/g, ' ');
    out.state = US_STATE_NAME_TO_CODE[rawState] || rawState.slice(0, 2);
  }
  if (out.zip != null && String(out.zip).trim()) {
    const z = String(out.zip).trim();
    out.zip = z.includes('-') ? z : z.replace(/\D/g, '').slice(0, 5);
  }
  if (out.firstName != null) out.firstName = String(out.firstName).trim();
  if (out.lastName != null) out.lastName = String(out.lastName).trim();
  const { email, password } = parseEmailWithPassword(out.email);
  if (email) out.email = email;
  if (password) out._mailboxPassword = password;
  if (out.dateOfBirth != null && String(out.dateOfBirth).trim()) {
    out.dateOfBirth = formatDateOfBirthForUsForm(out.dateOfBirth);
  }
  return out;
}

/** True when an address is a P.O. Box (Credit Strong requires a physical residential street address). */
export function isPoBoxAddress(rawAddress, rawAddress2 = '') {
  const a1 = String(rawAddress ?? '').trim();
  const combined = `${a1} ${String(rawAddress2 ?? '')}`.trim();
  if (!combined) return false;
  return (
    /\bp\.?\s*o\.?\s*box\b/i.test(combined) ||
    /\bpost\s*office\s*box\b/i.test(combined) ||
    /\bpobox\b/i.test(combined) ||
    /^\s*(?:(?:rr|hc)\s*\d+\s+)?box\s+#?[a-z0-9]+\b/i.test(a1)
  );
}

/** Quick preflight for a dashboard row. */
export function validateSignupRow(data) {
  const issues = [];
  const need = ['email', 'firstName', 'lastName', 'phone', 'addressLine1', 'dateOfBirth', 'ssn'];
  for (const k of need) {
    if (!String(data[k] || '').trim()) issues.push(`Missing ${k}`);
  }
  if (String(data.ssn || '').trim() && normalizeSsnKey(data.ssn).length < 9) {
    issues.push('Invalid ssn (must be 9 digits)');
  }
  if (isPoBoxAddress(data.addressLine1, data.addressLine2)) {
    issues.push('PO Box address is not accepted');
  }
  const { email: mail, password: mailPw } = parseEmailWithPassword(data.email);
  if (!mail.includes('@')) issues.push('Invalid email (use user@domain.com:mailboxPassword)');
  const mailboxPw =
    mailPw || String(data._mailboxPassword || data.emailPassword || data.mailPassword || '').trim();
  if (!mailboxPw) {
    issues.push('Email cell must include mailbox password: user@domain.com:password');
  }
  if (!String(data.proxy || '').trim()) {
    loadDotEnv();
    const hasLoki = Boolean(process.env.LOKI_PROXY_USER && process.env.LOKI_PROXY_PASSWORD);
    const hasProxyShare = Boolean(process.env.PROXYSHARE_USER && process.env.PROXYSHARE_PASSWORD);
    if (!hasLoki && !hasProxyShare) {
      const selected = String(process.env.SFBOT_PROXY_PROVIDER || '').toLowerCase() === 'proxyshare' ? 'ProxyShare' : 'Loki Proxy';
      issues.push(`Missing proxy (add proxy in sheet or enter ${selected} Username & Password in top-bar Keys)`);
    }
  }
  return issues;
}

export function listSheets() {
  if (!fs.existsSync(DIR)) return [];
  const activeCardsId = resolveCardsSheetId();
  return fs
    .readdirSync(DIR)
    .filter((f) => !f.startsWith('.') && f.endsWith('.json'))
    .map((f) => {
      try {
        const s = readJson(path.join(DIR, f));
        const category = inferSheetCategory(s, s.id);
        return {
          id: s.id,
          name: s.name,
          category,
          activeCardSheet: category === 'cards' && s.id === activeCardsId,
          columns: s.columns || [],
          rowCount: (s.rows || []).length,
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function ensureSuccessSheetColumns(sheet) {
  if (!sheet || !Array.isArray(sheet.columns)) return false;
  let changed = false;
  if (!sheet.columns.includes('countdown')) {
    const createdIdx = sheet.columns.indexOf('createdAt');
    const insertAt = createdIdx >= 0 ? createdIdx : 0;
    sheet.columns.splice(insertAt, 0, 'countdown');
    sheet.rows = (sheet.rows || []).map((r) => {
      const next = Array.isArray(r) ? r.slice() : [];
      while (next.length < insertAt) next.push('');
      next.splice(insertAt, 0, '');
      while (next.length < sheet.columns.length) next.push('');
      return next;
    });
    changed = true;
  }
  if (!sheet.columns.includes('cardNumber')) {
    const pwIdx = sheet.columns.indexOf('password');
    const insertAt = pwIdx >= 0 ? pwIdx + 1 : Math.min(9, sheet.columns.length);
    sheet.columns.splice(insertAt, 0, 'cardNumber');
    sheet.rows = (sheet.rows || []).map((r) => {
      const next = Array.isArray(r) ? r.slice() : [];
      while (next.length < insertAt) next.push('');
      next.splice(insertAt, 0, '');
      while (next.length < sheet.columns.length) next.push('');
      return next;
    });
    changed = true;
  }
  const cdIdx = sheet.columns.indexOf('countdown');
  const crIdx = sheet.columns.indexOf('createdAt');
  if (cdIdx >= 0 && crIdx >= 0 && Array.isArray(sheet.rows)) {
    const nowMs = Date.now();
    for (const row of sheet.rows) {
      if (!Array.isArray(row)) continue;
      const createdVal = String(row[crIdx] ?? '').trim();
      if (!createdVal) continue;
      const liveText = formatSuccessCountdownText(createdVal, nowMs);
      const prevText = String(row[cdIdx] ?? '').trim();
      /* Persist to disk when empty or when transitioning to terminal 'Ready'; always update in-memory value */
      if (liveText && liveText !== prevText) {
        if (!prevText || liveText === 'Ready') {
          changed = true;
        }
        row[cdIdx] = liveText;
      }
    }
  }
  return changed;
}

function ensureAccountSheetColumns(sheet, id) {
  if (!sheet || !Array.isArray(sheet.columns)) return false;
  if (inferSheetCategory(sheet, id) !== 'accounts') return false;
  /* Only migrate signup/account sheets (those carrying ssn + status columns) */
  if (!sheet.columns.includes('ssn') || !sheet.columns.includes('status')) return false;
  let changed = false;
  if (!sheet.columns.includes('ficoScore')) {
    const payIdx = sheet.columns.indexOf('paymentStatus');
    const stIdx = sheet.columns.indexOf('status');
    const anchorIdx = payIdx >= 0 ? payIdx : stIdx;
    const insertAt = anchorIdx >= 0 ? anchorIdx + 1 : sheet.columns.length;
    sheet.columns.splice(insertAt, 0, 'ficoScore');
    sheet.rows = (sheet.rows || []).map((r) => {
      const next = Array.isArray(r) ? r.slice() : [];
      while (next.length < insertAt) next.push('');
      next.splice(insertAt, 0, '');
      while (next.length < sheet.columns.length) next.push('');
      return next;
    });
    changed = true;
  }
  return changed;
}

function ensureCardSheetNormalized(sheet) {
  if (!sheet || !Array.isArray(sheet.columns) || !Array.isArray(sheet.rows)) return false;
  const cardIdx = sheet.columns.indexOf('cardNumber');
  const monthIdx = sheet.columns.indexOf('month');
  const yearIdx = sheet.columns.indexOf('year');
  const cvvIdx = sheet.columns.indexOf('cvv');
  const statusIdx = sheet.columns.indexOf('status');
  const usedIdx = sheet.columns.indexOf('usedFor');
  if (cvvIdx < 0) return false;

  let changed = false;
  for (const row of sheet.rows) {
    if (!Array.isArray(row)) continue;
    const rawCvv = String(row[cvvIdx] ?? '').trim();
    const paddedCvv = normalizeCardCvv(rawCvv);
    if (rawCvv && paddedCvv !== rawCvv) {
      row[cvvIdx] = paddedCvv;
      changed = true;
    }
    if (statusIdx >= 0 && currentCardStatus(row[statusIdx]) === 'invalid cvv length') {
      const cardNumber = cardIdx >= 0 ? String(row[cardIdx] || '').replace(/\D/g, '') : '';
      const month = monthIdx >= 0 ? normalizeMonth(row[monthIdx] || '') : '';
      const year = yearIdx >= 0 ? normalizeYear(row[yearIdx] || '') : '';
      const cvv = normalizeCardCvv(row[cvvIdx] || '');
      if (!unsupportedDebitCardReason({ cardNumber, month, year, cvv })) {
        const statuses = parseCardHistoryList(row[statusIdx]);
        const users =
          usedIdx >= 0
            ? String(row[usedIdx] ?? '')
                .trim()
                .split(/\s*\|\s*|\r?\n/)
                .map((x) => x.trim())
                .filter(Boolean)
            : [];
        statuses.shift();
        if (users.length > statuses.length) users.shift();
        row[statusIdx] = statuses.join(' | ');
        if (usedIdx >= 0) {
          row[usedIdx] = statuses.length === 0 || (statuses.length <= 1 && users[0] === '—') ? '' : users.join(' | ');
        }
        changed = true;
      }
    }
  }
  return changed;
}

export function getSheet(id) {
  const p = file(id);
  if (!fs.existsSync(p)) throw new Error(`Sheet not found: ${id}`);
  const s = readJson(p);
  s.columns = s.columns || [];
  s.rows = s.rows || [];
  const category = inferSheetCategory(s, id);
  let categoryUpdated = false;
  if (s.category !== category) {
    s.category = category;
    categoryUpdated = true;
  }
  const migratedSuccess = category === 'successful' && ensureSuccessSheetColumns(s);
  const migratedAccounts = category === 'accounts' && ensureAccountSheetColumns(s, id);
  const migratedCards = category === 'cards' && ensureCardSheetNormalized(s);
  if (categoryUpdated || migratedSuccess || migratedAccounts || migratedCards) {
    try {
      writeJson(p, s);
    } catch {
      /* read-only fallback */
    }
  }
  if (category === 'cards') {
    s.activeCardSheet = id === resolveCardsSheetId();
  }
  return s;
}

export function createSheet({ name, category = 'accounts', columns } = {}) {
  ensureDir(DIR);
  const normCat = String(category || 'accounts').trim().toLowerCase() === 'cards' ? 'cards' : 'accounts';
  const defaultName = normCat === 'cards' ? 'Payment cards' : 'New signups';
  const cleanName = String(name || '').trim() || defaultName;
  const base = slug(cleanName);
  let id = base;
  let i = 2;
  while (fs.existsSync(file(id))) id = `${base}-${i++}`;

  const defaultCols = normCat === 'cards' ? [...CARD_COLUMNS] : [...DEFAULT_COLUMNS];
  const sheet = {
    id,
    name: cleanName,
    category: normCat,
    columns: Array.isArray(columns) && columns.length ? columns : defaultCols,
    rows: [],
  };
  if (normCat === 'cards') {
    /* Deactivate older card sheets so the newly created card sheet is immediately used by the bot */
    for (const entry of readAllRawCardSheets()) {
      if (entry.sheet.activeCardSheet) {
        entry.sheet.activeCardSheet = false;
        try {
          writeJson(entry.fullPath, entry.sheet);
        } catch {}
      }
    }
    sheet.activeCardSheet = true;
  }
  writeJson(file(id), sheet);
  return sheet;
}

export function saveSheet(id, { name, columns, rows } = {}) {
  const sheet = getSheet(id);
  const sheetPath = file(id);
  const prevNonEmptyForBackup = (sheet.rows || []).filter((r) => r.some((v) => String(v).trim() !== ''));
  if (Array.isArray(rows)) {
    const colsPreview = Array.isArray(columns) && columns.length ? columns : sheet.columns;
    const mappedPreview = rows.map((r) => colsPreview.map((_, i) => (r[i] == null ? '' : String(r[i]))));
    const incomingNonEmpty = mappedPreview.filter((r) => r.some((v) => String(v).trim() !== ''));
    if (incomingNonEmpty.length === 0 && prevNonEmptyForBackup.length > 0) {
      throw new Error(
        'Refusing to save: the grid had no data (browser read failed). Reload the sheet and try Save again — your file on disk was not changed.'
      );
    }
  }
  if (fs.existsSync(sheetPath) && prevNonEmptyForBackup.length > 0) {
    try {
      fs.copyFileSync(sheetPath, `${sheetPath}.bak`);
    } catch {
      /* best-effort backup */
    }
  }
  if (name) sheet.name = name;
  if (Array.isArray(columns) && columns.length) {
    sheet.columns = columns.map((c) => String(c).trim()).filter(Boolean);
  }
  if (Array.isArray(rows)) {
    const cols = sheet.columns;
    const mapped = rows.map((r) => cols.map((_, i) => (r[i] == null ? '' : String(r[i]))));
    const nonEmpty = mapped.filter((r) => r.some((v) => String(v).trim() !== ''));
    const prevNonEmpty = (sheet.rows || []).filter((r) => r.some((v) => String(v).trim() !== ''));
    if (nonEmpty.length === 0 && prevNonEmpty.length > 0) {
      throw new Error(
        'Refusing to save: the grid had no data (browser read failed). Reload the sheet and try Save again — your file on disk was not changed.'
      );
    }
    const sheetCategory = inferSheetCategory(sheet, id);
    if (sheetCategory === 'cards') {
      const migrated = migrateCardSheet(sheet.columns, nonEmpty);
      if (hasActiveBookings()) {
        /* While workers are running, preserve worker-written card status/usedFor if the UI autosaved a slightly older snapshot */
        const oldCardIdx = sheet.columns.indexOf('cardNumber');
        const oldStatusIdx = sheet.columns.indexOf('status');
        const oldUsedIdx = sheet.columns.indexOf('usedFor');
        const newCardIdx = migrated.columns.indexOf('cardNumber');
        const newStatusIdx = migrated.columns.indexOf('status');
        const newUsedIdx = migrated.columns.indexOf('usedFor');
        if (oldCardIdx >= 0 && oldStatusIdx >= 0 && newCardIdx >= 0 && newStatusIdx >= 0) {
          const diskStatusByNum = new Map();
          for (const oldRow of sheet.rows || []) {
            const num = String(oldRow[oldCardIdx] || '').replace(/\D/g, '');
            const st = String(oldRow[oldStatusIdx] || '').trim();
            if (num && st) {
              diskStatusByNum.set(num, {
                status: st,
                usedFor: oldUsedIdx >= 0 ? String(oldRow[oldUsedIdx] || '') : '',
              });
            }
          }
          migrated.rows.forEach((mRow) => {
            const num = String(mRow[newCardIdx] || '').replace(/\D/g, '');
            if (!num || !diskStatusByNum.has(num)) return;
            const saved = diskStatusByNum.get(num);
            const diskCount = parseCardHistoryList(saved.status).length;
            const incomingRaw = String(mRow[newStatusIdx] || '').trim();
            const incomingCount = parseCardHistoryList(incomingRaw).length;
            const cardBookedNow = isCardNumberBooked(num);
            const upgradedFromLinked =
              diskCount === incomingCount &&
              currentCardStatus(incomingRaw) === 'linked' &&
              currentCardStatus(saved.status) !== 'linked';
            if (!incomingRaw || diskCount > incomingCount || upgradedFromLinked || (cardBookedNow && saved.status !== incomingRaw)) {
              mRow[newStatusIdx] = saved.status;
              if (newUsedIdx >= 0 && saved.usedFor) {
                mRow[newUsedIdx] = saved.usedFor;
              }
            }
          });
        }
      }
      sheet.columns = migrated.columns;
      sheet.rows = migrated.rows;
      if (sheet.cardTiming && typeof sheet.cardTiming === 'object') {
        const cIdx = sheet.columns.indexOf('cardNumber');
        const sIdx = sheet.columns.indexOf('status');
        if (cIdx >= 0 && sIdx >= 0) {
          const activeStatusesByNum = new Map();
          for (const r of sheet.rows) {
            const num = String(r[cIdx] || '').replace(/\D/g, '');
            const st = String(r[sIdx] || '').trim();
            if (num && st) activeStatusesByNum.set(num, st);
          }
          for (const numKey of Object.keys(sheet.cardTiming)) {
            if (!activeStatusesByNum.has(numKey)) {
              delete sheet.cardTiming[numKey];
            }
          }
        }
      }
    } else {
      /* Preserve worker-managed runtime fields matched by 9-digit SSN first (then email) so a stale open Sheets tab never wipes finished statuses */
      const protectedFields = [
        'ixProfileId',
        'proxy',
        'password',
        'status',
        'paymentStatus',
        'emailVerified',
        'ficoScore',
        'referredBy',
      ];
      const oldCols = sheet.columns;
      const newCols = cols;
      const oldEmailIdx = oldCols.indexOf('email');
      const newEmailIdx = newCols.indexOf('email');
      const oldSsnIdx = oldCols.indexOf('ssn');
      const newSsnIdx = newCols.indexOf('ssn');
      const oldStatusIdx = oldCols.indexOf('status');
      const oldPayIdx = oldCols.indexOf('paymentStatus');

      if ((oldSsnIdx >= 0 && newSsnIdx >= 0) || (oldEmailIdx >= 0 && newEmailIdx >= 0)) {
        const oldBySsn = new Map();
        const oldByEmail = new Map();
        (sheet.rows || []).forEach((oldRow, rIdx) => {
          if (oldSsnIdx >= 0) {
            const sk = normalizeSsnKey(oldRow[oldSsnIdx]);
            if (sk.length >= 9 && !oldBySsn.has(sk)) oldBySsn.set(sk, { oldRow, rIdx });
          }
          if (oldEmailIdx >= 0) {
            const em = parseEmailWithPassword(String(oldRow[oldEmailIdx] || '')).email.toLowerCase();
            if (em && !oldByEmail.has(em)) oldByEmail.set(em, { oldRow, rIdx });
          }
        });

        const liveBookings = hasActiveBookings();
        nonEmpty.forEach((newRow, rIdx) => {
          const sk = newSsnIdx >= 0 ? normalizeSsnKey(newRow[newSsnIdx]) : '';
          const em = newEmailIdx >= 0 ? parseEmailWithPassword(String(newRow[newEmailIdx] || '')).email.toLowerCase() : '';
          const match =
            (sk.length >= 9 && oldBySsn.get(sk)) ||
            (em && oldByEmail.get(em)) ||
            (liveBookings && bookedAccountRows.has(`${id}:${rIdx}`) && sheet.rows[rIdx]
              ? { oldRow: sheet.rows[rIdx], rIdx }
              : null);
          if (!match) return;

          const isBooked =
            liveBookings && (bookedAccountRows.has(`${id}:${match.rIdx}`) || bookedAccountRows.has(`${id}:${rIdx}`));
          const diskHasHistory = Boolean(
            (oldStatusIdx >= 0 && String(match.oldRow[oldStatusIdx] || '').trim()) ||
              (oldPayIdx >= 0 && String(match.oldRow[oldPayIdx] || '').trim())
          );
          if (!liveBookings && !diskHasHistory) return;

          for (const field of protectedFields) {
            const oi = oldCols.indexOf(field);
            const ni = newCols.indexOf(field);
            if (oi < 0 || ni < 0) continue;
            const diskVal = String(match.oldRow[oi] || '').trim();
            const incomingVal = String(newRow[ni] || '').trim();
            if (diskVal && (!incomingVal || isBooked)) {
              newRow[ni] = match.oldRow[oi];
            }
          }
        });
      }
      sheet.rows = nonEmpty;
      if (sheetCategory === 'successful') {
        ensureSuccessSheetColumns(sheet);
      }
      let dedupSummary = null;
      if (sheetCategory === 'accounts' && !hasActiveBookings()) {
        dedupSummary = cleanDuplicateSsnRowsInPlace(sheet);
      }
      if (sheetCategory === 'accounts') {
        rememberMailboxCredentialsFromSheet(sheet);
      }
      writeJson(sheetPath, sheet);
      return dedupSummary && (dedupSummary.totalCleanedSsns > 0 || dedupSummary.filledPhones > 0)
        ? { ...sheet, _dedupSummary: dedupSummary }
        : sheet;
    }
  }
  writeJson(sheetPath, sheet);
  return sheet;
}

export function deleteSheet(id) {
  const p = file(id);
  if (fs.existsSync(p)) fs.rmSync(p);
  /* If the deleted sheet was the active card sheet and another card sheet exists, promote the remaining card sheet */
  const remainingCardSheets = readAllRawCardSheets();
  if (remainingCardSheets.length > 0 && !remainingCardSheets.some((e) => e.sheet?.activeCardSheet === true)) {
    const nextBestId = resolveCardsSheetId();
    const target = remainingCardSheets.find((e) => e.id === nextBestId) || remainingCardSheets[0];
    if (target) {
      target.sheet.activeCardSheet = true;
      try {
        writeJson(target.fullPath, target.sheet);
      } catch {}
    }
  }
  return { ok: true, activeCardsSheetId: resolveCardsSheetId() };
}

/**
 * Write selected columns on one existing row. Adds a column if it is not on the sheet yet.
 * If the row belongs to an active worker booking with an SSN key and rows shifted on disk,
 * automatically resolves the exact row matching that 9-digit SSN so another person's row is never overwritten.
 */
export function setRow(id, rowIndex, updates) {
  const sheet = getSheet(id);
  let targetIdx = rowIndex;
  const booking = bookedAccountRows.get(`${id}:${rowIndex}`);
  const ssnCol = sheet.columns.indexOf('ssn');
  if (booking?.ssnKey && ssnCol >= 0) {
    const curRow = sheet.rows[targetIdx];
    const curSsn = curRow ? normalizeSsnKey(curRow[ssnCol]) : '';
    if (curSsn !== booking.ssnKey) {
      const foundIdx = sheet.rows.findIndex((r) => Array.isArray(r) && normalizeSsnKey(r[ssnCol]) === booking.ssnKey);
      if (foundIdx >= 0) {
        targetIdx = foundIdx;
      } else {
        /* Target SSN row was removed from the sheet; refuse to overwrite a different person's row */
        return sheet;
      }
    }
  }

  const row = sheet.rows[targetIdx];
  if (!row) throw new Error(`Sheet "${id}" has no row ${targetIdx}`);
  for (const [key, value] of Object.entries(updates)) {
    let i = sheet.columns.indexOf(key);
    if (i < 0) {
      sheet.columns.push(key);
      i = sheet.columns.length - 1;
      for (const r of sheet.rows) {
        while (r.length < sheet.columns.length) r.push('');
      }
    }
    while (row.length < sheet.columns.length) row.push('');
    row[i] = value ?? '';
  }
  writeJson(file(id), sheet);
  return sheet;
}

function normalizeSsnKey(val) {
  const digits = String(val ?? '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length === 8 ? `0${digits}` : digits;
}

function collectPaidIdentities() {
  const paidSsns = new Set();
  const paidEmails = new Set();
  try {
    const sa = getSheet(SUCCESS_SHEET_ID);
    const saSsnCol = sa.columns.indexOf('ssn');
    const saMailCol = sa.columns.indexOf('email');
    const saOutCol = sa.columns.indexOf('outcome');
    for (const r of sa.rows) {
      if (saOutCol >= 0 && !isPaidAccountOutcome(r[saOutCol])) continue;
      if (saSsnCol >= 0) {
        const ssn = normalizeSsnKey(r[saSsnCol]);
        if (ssn) paidSsns.add(ssn);
      }
      if (saMailCol >= 0) {
        const mail = String(parseEmailWithPassword(r[saMailCol]).email || '').trim().toLowerCase();
        if (mail) paidEmails.add(mail);
      }
    }
  } catch {
    /* optional successful-accounts sheet */
  }
  return { paidSsns, paidEmails };
}

function isRowRecoverableApproved(raw, { paidSsns, paidEmails }) {
  /* Never resurrect an old approved row whose browser profile was already deleted */
  if (!String(raw.ixProfileId || '').trim()) return false;
  const status = String(raw.status || '').trim().toLowerCase();
  if (
    status === 'not approved' ||
    status === 'used' ||
    status === 'failed' ||
    status === 'pending' ||
    status.startsWith('duplicate')
  ) {
    return false;
  }
  const pay = String(raw.paymentStatus || '').trim().toLowerCase();
  const ssnKey = normalizeSsnKey(raw.ssn);
  const emailKey = String(parseEmailWithPassword(raw.email || '').email || '').trim().toLowerCase();
  if ((ssnKey && paidSsns.has(ssnKey)) || (emailKey && paidEmails.has(emailKey))) return false;
  if (pay === 'paid' || pay === 'not paid') return false;
  if (
    pay === 'needs verify' ||
    pay === 'needs payment' ||
    pay === 'payment failed' ||
    pay === 'fee declined' ||
    pay === 'linked'
  ) {
    return true;
  }
  if (status === 'approved' && pay === '') return true;
  return false;
}

/** Approved row whose saved browser profile still needs email verification or payment completion. */
export function findRecoverableRow(id, skipIndexes = [], startIndex = 0) {
  const skip = new Set(skipIndexes);
  const sheet = getSheet(id);
  const paidIds = collectPaidIdentities();
  const start = Math.max(0, Number(startIndex) || 0);
  for (let i = start; i < sheet.rows.length; i++) {
    if (skip.has(i)) continue;
    const raw = {};
    sheet.columns.forEach((c, col) => {
      raw[c] = sheet.rows[i][col] ?? '';
    });
    if (!isRowRecoverableApproved(raw, paidIds)) continue;
    const data = normalizeSignupData(raw);
    if (validateSignupRow(data).length) continue;
    return { rowIndex: i, data };
  }
  return null;
}

const INELIGIBLE_STATES = new Set(['WI', 'VT']);

/** Credit Strong does not accept Wisconsin or Vermont residents. */
export function ineligibleSignupState(state) {
  const code = String(state || '').trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);
  return INELIGIBLE_STATES.has(code);
}

/**
 * Strip Wisconsin and Vermont SSN/person info from any unsubmitted row that holds an unused email
 * (never locking a good unused email into `status: not approved`). Only marks `not approved` if the
 * row already had runtime/profile history.
 */
export function markIneligibleStateRows(id) {
  const sheet = getSheet(id);
  const statusCol = sheet.columns.indexOf('status');
  const payCol = sheet.columns.indexOf('paymentStatus');
  const verifiedCol = sheet.columns.indexOf('emailVerified');
  const ficoCol = sheet.columns.indexOf('ficoScore');
  const profileCol = sheet.columns.indexOf('ixProfileId');
  const emailCol = sheet.columns.indexOf('email');
  const histCols = { statusCol, payCol, verifiedCol, ficoCol, profileCol };

  const marked = [];
  let strippedUnsubmittedStateRows = false;

  for (let i = 0; i < sheet.rows.length; i++) {
    const raw = {};
    sheet.columns.forEach((c, col) => {
      raw[c] = sheet.rows[i][col] ?? '';
    });
    if (!ineligibleSignupState(raw.state)) continue;
    const status = String(raw.status || '').trim().toLowerCase();
    if (status === 'not approved' || status === 'used' || status === 'failed') continue;

    const alreadyProcessed = Boolean(rowHasProcessedHistory(sheet.rows[i], histCols));
    const profileId = String(raw.ixProfileId || '').trim();
    if (!alreadyProcessed) {
      /* Remove only the WI/VT SSN/person fields so any unused email in Column A stays free and reusable */
      const preservedEmail = emailCol >= 0 ? String(sheet.rows[i][emailCol] || '') : '';
      sheet.rows[i] = sheet.columns.map((_, colIdx) => (colIdx === emailCol ? preservedEmail : ''));
      strippedUnsubmittedStateRows = true;
      marked.push({
        rowIndex: i,
        profileId: '',
        state: String(raw.state || '').trim().toUpperCase().slice(0, 2),
        name: `${raw.firstName || ''} ${raw.lastName || ''}`.trim(),
        emailPreserved: Boolean(preservedEmail.trim()),
      });
      continue;
    }

    setRow(id, i, { status: 'not approved', ixProfileId: '' });
    marked.push({
      rowIndex: i,
      profileId,
      state: String(raw.state || '').trim().toUpperCase().slice(0, 2),
      name: `${raw.firstName || ''} ${raw.lastName || ''}`.trim(),
      emailPreserved: false,
    });
  }

  if (strippedUnsubmittedStateRows) {
    cleanDuplicateSsnRowsInPlace(sheet);
    sheet.rows = sheet.rows.filter((r) => r.some((cell) => String(cell || '').trim() !== ''));
    writeJson(file(id), sheet);
  }
  return marked;
}

/** Why Run found nothing, so the dashboard does not tell the user to reuse a closed row. */
export function noRunnableRowReason(id, startIndex = 0) {
  const sheet = getSheet(id);
  const start = Math.max(0, Number(startIndex) || 0);
  let missingEmail = 0;
  let firstMissingEmail = '';
  let missingPerson = 0;
  let firstMissingPersonRow = 0;
  for (let i = start; i < sheet.rows.length; i++) {
    const raw = {};
    sheet.columns.forEach((c, col) => {
      raw[c] = sheet.rows[i][col] ?? '';
    });
    if (!Object.values(raw).some((v) => String(v).trim())) continue;
    const data = normalizeSignupData(raw);
    if (rowReuseBlockReason(data) || ineligibleSignupState(data.state)) continue;
    const issues = validateSignupRow(data);
    if (!issues.length) continue;
    const lacksPersonFields = issues.some((issue) =>
      /Missing (firstName|lastName|phone|addressLine1|dateOfBirth|ssn)|Invalid ssn/i.test(issue)
    );
    const lacksEmail = issues.some((issue) => /email/i.test(issue));
    if (lacksPersonFields && !lacksEmail) {
      missingPerson += 1;
      if (!firstMissingPersonRow) firstMissingPersonRow = i + 1;
    } else if (lacksEmail) {
      missingEmail += 1;
      if (!firstMissingEmail) {
        firstMissingEmail = `${data.firstName || ''} ${data.lastName || ''}`.trim() || `row ${i + 1}`;
      }
    } else if (lacksPersonFields) {
      missingPerson += 1;
      if (!firstMissingPersonRow) firstMissingPersonRow = i + 1;
    }
  }
  if (missingPerson && !missingEmail) {
    const rowsLabel = missingPerson === 1 ? '1 row' : `${missingPerson} rows`;
    return `${rowsLabel} (starting at row ${firstMissingPersonRow}) only have an email and are missing person details (name, phone, address, DOB, SSN). Paste the person info in Sheets, then click Run.`;
  }
  if (missingEmail) {
    const people = missingEmail === 1 ? 'row is' : `${missingEmail} rows are`;
    return `The next ${people} missing an email, starting with ${firstMissingEmail}. Add the email and mailbox password, then click Run.`;
  }
  return 'No open signup row from there on. Every earlier row is already approved or not approved.';
}

function rowHasProcessedHistory(row, { statusCol, payCol, verifiedCol, ficoCol, profileCol }) {
  const st = statusCol >= 0 ? String(row[statusCol] || '').trim().toLowerCase() : '';
  if (st && !st.startsWith('duplicate')) return st;
  const pay = payCol >= 0 ? String(row[payCol] || '').trim().toLowerCase() : '';
  if (pay) return pay;
  const verified = verifiedCol >= 0 ? String(row[verifiedCol] || '').trim() : '';
  if (verified) return 'verified';
  const fico = ficoCol >= 0 ? String(row[ficoCol] || '').trim() : '';
  if (fico) return 'approved';
  const prof = profileCol >= 0 ? String(row[profileCol] || '').trim() : '';
  if (prof) return 'active';
  return '';
}

/**
 * Cleans ONLY unusable SSN/person info (duplicate SSNs and PO Box addresses) from unsubmitted rows
 * while keeping EVERY good unused `email:password` intact in Column A.
 *
 * Unsubmitted emails (Column A) and valid unsubmitted SSN/person blocks (all non-email columns)
 * are compacted independently top-to-bottom right below already-submitted rows so:
 *  - No good email is ever deleted when a duplicate SSN or PO Box SSN is removed.
 *  - Column A has zero blank gaps among unused emails.
 *  - Fresh eligible-state SSN/person blocks automatically slide up next to unused emails.
 *  - Extra unused emails (when more emails exist than SSNs) stay intact as clean email-only rows.
 */
const FALLBACK_STATE_PHONE_DONORS = {
  AL: '2053434821', AK: '9072584912', AZ: '6024825193', AR: '5013726481', CA: '3104827391',
  CO: '3034826194', CT: '2034827519', DE: '3024826371', FL: '3054829163', GA: '4045827394',
  HI: '8084826193', ID: '2084827164', IL: '3125846291', IN: '3174826591', IA: '5154827361',
  KS: '3164826519', KY: '5024827193', LA: '5044826391', ME: '2074826194', MD: '4104827391',
  MA: '6174826519', MI: '3134827194', MN: '6124826391', MS: '6014827163', MO: '3144826591',
  MT: '4064827193', NE: '4024826391', NV: '7024827519', NH: '6034826193', NJ: '2014827391',
  NM: '5054826194', NY: '3476284917', NC: '3364527819', ND: '7014826193', OH: '6145287391',
  OK: '4054826519', OREGON: '5034827193', OR: '5034827193', PA: '2154836291', RI: '4014826391',
  SC: '8034827194', SD: '6054826193', TN: '6154827391', TX: '7135846291', UT: '8014826519',
  VA: '7034827193', WA: '2064826391', WV: '3044827194', WY: '3074826193', DC: '2024827391',
  DEFAULT: '2145827391',
};

function normalizeTwoLetterState(rawState) {
  const s = String(rawState || '')
    .trim()
    .toUpperCase()
    .replace(/\./g, '')
    .replace(/\s+/g, ' ');
  if (!s) return '';
  return US_STATE_NAME_TO_CODE[s] || s.replace(/[^A-Z]/g, '').slice(0, 2);
}

/** Returns a valid 10-digit US NANP phone number string, or '' if missing/invalid. */
export function extractValidUsPhone10(raw) {
  const digits = phoneDigitsForUsForm(raw);
  if (digits.length !== 10) return '';
  if (digits[0] < '2' || digits[0] > '9') return '';
  if (digits[3] < '2' || digits[3] > '9') return '';
  if (digits.slice(1, 3) === '11' || digits.slice(4, 6) === '11') return '';
  if (digits.slice(3, 6) === '555') return '';
  return digits;
}

function mutatePhoneLast3Or4Digits(donor10, usedPhones) {
  const base = extractValidUsPhone10(donor10) || FALLBACK_STATE_PHONE_DONORS.DEFAULT;
  for (let attempt = 0; attempt < 80; attempt++) {
    const changeCount = crypto.randomInt(2) === 0 ? 3 : 4;
    const prefix = base.slice(0, 10 - changeCount);
    let suffix = '';
    for (let k = 0; k < changeCount; k++) {
      suffix += String(crypto.randomInt(10));
    }
    if (/^0+$/.test(suffix) || /^(\d)\1+$/.test(suffix)) continue;
    const candidate = prefix + suffix;
    if (candidate === base || usedPhones.has(candidate)) continue;
    if (!extractValidUsPhone10(candidate)) continue;
    return candidate;
  }
  const fallbackSuffix = String(crypto.randomInt(1001, 9998));
  return base.slice(0, 6) + fallbackSuffix;
}

/**
 * Fills blank/missing `phone` cells on unsubmitted person/SSN rows by picking an existing
 * valid 10-digit phone number from the sheet (preferring same-state donors first) and randomizing
 * its last 3–4 digits without duplicates. Never touches email-only rows or already-processed rows.
 */
function fillMissingAccountPhonesInRows(rows, columns, histCols) {
  const phoneCol = columns.indexOf('phone');
  if (phoneCol < 0 || !Array.isArray(rows) || !rows.length) return 0;

  const ssnCol = columns.indexOf('ssn');
  const fnCol = columns.indexOf('firstName');
  const lnCol = columns.indexOf('lastName');
  const addrCol = columns.indexOf('addressLine1');
  const stateCol = columns.indexOf('state');

  const usedPhones = new Set();
  const allDonors = [];
  const stateDonors = new Map();

  const registerDonor = (rawPhone, rawState) => {
    const p10 = extractValidUsPhone10(rawPhone);
    if (!p10) return;
    if (!usedPhones.has(p10)) {
      usedPhones.add(p10);
      allDonors.push(p10);
    }
    const st = normalizeTwoLetterState(rawState);
    if (st) {
      if (!stateDonors.has(st)) stateDonors.set(st, []);
      const bucket = stateDonors.get(st);
      if (!bucket.includes(p10)) bucket.push(p10);
    }
  };

  for (const r of rows) {
    if (!Array.isArray(r)) continue;
    registerDonor(r[phoneCol], stateCol >= 0 ? r[stateCol] : '');
  }

  /* If this sheet has few or no phones yet (e.g. a brand-new sheet), pull additional donor prefixes from Successful accounts / sibling sheets */
  if (allDonors.length < 5 && fs.existsSync(DIR)) {
    try {
      for (const f of fs.readdirSync(DIR)) {
        if (f.startsWith('.') || !f.endsWith('.json')) continue;
        const other = readJson(path.join(DIR, f));
        if (!other || !Array.isArray(other.columns) || !Array.isArray(other.rows)) continue;
        const oPhoneIdx = other.columns.indexOf('phone');
        if (oPhoneIdx < 0) continue;
        const oStateIdx = other.columns.indexOf('state');
        for (const orow of other.rows) {
          if (!Array.isArray(orow)) continue;
          registerDonor(orow[oPhoneIdx], oStateIdx >= 0 ? orow[oStateIdx] : '');
        }
      }
    } catch {
      /* optional sibling donor scan */
    }
  }

  let filledCount = 0;
  for (const r of rows) {
    if (!Array.isArray(r)) continue;
    if (rowHasProcessedHistory(r, histCols)) continue;

    const ssnDigits = ssnCol >= 0 ? normalizeSsnKey(r[ssnCol]) : '';
    const fn = fnCol >= 0 ? String(r[fnCol] || '').trim() : '';
    const ln = lnCol >= 0 ? String(r[lnCol] || '').trim() : '';
    const addr = addrCol >= 0 ? String(r[addrCol] || '').trim() : '';
    const hasPersonRecord = Boolean(ssnDigits.length >= 8 || (fn && ln) || (addr && (fn || ln || ssnDigits)));
    if (!hasPersonRecord) continue;

    const curDigits = phoneDigitsForUsForm(r[phoneCol]);
    if (curDigits.length >= 10) continue;

    const st = stateCol >= 0 ? normalizeTwoLetterState(r[stateCol]) : '';
    const sameStatePool = st && stateDonors.get(st)?.length ? stateDonors.get(st) : null;
    const pool = sameStatePool || (allDonors.length ? allDonors : null);
    const donor = pool
      ? pool[crypto.randomInt(pool.length)]
      : FALLBACK_STATE_PHONE_DONORS[st] || FALLBACK_STATE_PHONE_DONORS.DEFAULT;

    const generated = mutatePhoneLast3Or4Digits(donor, usedPhones);
    usedPhones.add(generated);
    r[phoneCol] = generated;
    filledCount += 1;
  }

  return filledCount;
}

export function cleanDuplicateSsnRowsInPlace(sheet) {
  const emptySummary = {
    changed: false,
    removedSsnRows: 0,
    removedPoBoxRows: 0,
    totalCleanedSsns: 0,
    filledPhones: 0,
    unusedEmailsKept: 0,
  };
  if (!sheet || !Array.isArray(sheet.columns) || !Array.isArray(sheet.rows)) return emptySummary;
  if (inferSheetCategory(sheet, sheet.id) !== 'accounts') return emptySummary;

  const ssnCol = sheet.columns.indexOf('ssn');
  const emailCol = sheet.columns.indexOf('email');
  if (ssnCol < 0 || emailCol < 0) return emptySummary;

  const addrCol = sheet.columns.indexOf('addressLine1');
  const addr2Col = sheet.columns.indexOf('addressLine2');
  const stateCol = sheet.columns.indexOf('state');
  const statusCol = sheet.columns.indexOf('status');
  const payCol = sheet.columns.indexOf('paymentStatus');
  const verifiedCol = sheet.columns.indexOf('emailVerified');
  const ficoCol = sheet.columns.indexOf('ficoScore');
  const profileCol = sheet.columns.indexOf('ixProfileId');
  const histCols = { statusCol, payCol, verifiedCol, ficoCol, profileCol };

  const seenSsns = new Set();
  const usedProcessedEmails = new Set();

  /* 1. Seed already-used SSNs and emails from Successful accounts */
  try {
    const sa = getSheet(SUCCESS_SHEET_ID);
    const saSsnCol = sa.columns.indexOf('ssn');
    const saMailCol = sa.columns.indexOf('email');
    for (const r of sa.rows || []) {
      if (saSsnCol >= 0) {
        const ssn = normalizeSsnKey(r[saSsnCol]);
        if (ssn.length >= 9) seenSsns.add(ssn);
      }
      if (saMailCol >= 0) {
        const mail = String(parseEmailWithPassword(r[saMailCol]).email || '').trim().toLowerCase();
        if (mail) usedProcessedEmails.add(mail);
      }
    }
  } catch {
    /* optional successful-accounts sheet */
  }

  /* 2. Walk rows IN PLACE so existing `(email + valid SSN)` pairs NEVER shift or mismatch across rows! */
  const seenEmailKeys = new Set();

  /* First pre-seed seenSsns & seenEmailKeys from all already-processed rows in this sheet */
  for (const row of sheet.rows) {
    const normRow = sheet.columns.map((_, i) => (row && row[i] != null ? String(row[i]) : ''));
    if (!normRow.some((cell) => String(cell || '').trim() !== '')) continue;
    if (rowHasProcessedHistory(normRow, histCols)) {
      const ssn = normalizeSsnKey(normRow[ssnCol]);
      if (ssn.length >= 9) seenSsns.add(ssn);
      const mail = String(parseEmailWithPassword(normRow[emailCol]).email || '').trim().toLowerCase();
      if (mail) {
        usedProcessedEmails.add(mail);
        seenEmailKeys.add(mail);
      }
    }
  }
  for (const m of usedProcessedEmails) seenEmailKeys.add(m);

  let removedSsnRows = 0;
  let removedPoBoxRows = 0;
  const workingRows = [];
  const rowMeta = [];

  for (const row of sheet.rows) {
    const normRow = sheet.columns.map((_, i) => (row && row[i] != null ? String(row[i]) : ''));
    if (!normRow.some((cell) => String(cell || '').trim() !== '')) continue;

    if (rowHasProcessedHistory(normRow, histCols)) {
      workingRows.push(normRow);
      rowMeta.push({ isProcessed: true, hasPerson: true });
      continue;
    }

    /* Deduplicate email in place */
    const rawEmail = String(normRow[emailCol] || '').trim();
    if (rawEmail) {
      const parsedMail = String(parseEmailWithPassword(rawEmail).email || '').trim().toLowerCase();
      const dedupKey = parsedMail || rawEmail.toLowerCase();
      if (seenEmailKeys.has(dedupKey)) {
        normRow[emailCol] = '';
      } else {
        seenEmailKeys.add(dedupKey);
      }
    }

    /* Check person/SSN fields in place — strip ONLY duplicate SSN or PO Box person columns without sliding other rows' SSNs! */
    const hasPersonFields = normRow.some((val, idx) => {
      if (idx === emailCol) return false;
      if (idx === statusCol && /^duplicate\b/i.test(String(val || '').trim())) return false;
      return String(val || '').trim() !== '';
    });

    if (!hasPersonFields) {
      if (statusCol >= 0) normRow[statusCol] = '';
      if (String(normRow[emailCol] || '').trim()) {
        workingRows.push(normRow);
        rowMeta.push({ isProcessed: false, hasPerson: false });
      }
      continue;
    }

    const ssn = normalizeSsnKey(normRow[ssnCol]);
    const addr1 = addrCol >= 0 ? normRow[addrCol] : '';
    const addr2 = addr2Col >= 0 ? normRow[addr2Col] : '';
    const isDupSsn = ssn.length >= 9 && seenSsns.has(ssn);
    const isPoBox = !isDupSsn && isPoBoxAddress(addr1, addr2);

    if (isDupSsn || isPoBox) {
      if (isDupSsn) removedSsnRows++;
      else removedPoBoxRows++;

      /* Clear ONLY person/SSN fields on this row, preserving its good email as a free email-only row */
      const keptEmail = String(normRow[emailCol] || '').trim();
      if (keptEmail) {
        const emailOnlyRow = sheet.columns.map((_, idx) => (idx === emailCol ? keptEmail : ''));
        workingRows.push(emailOnlyRow);
        rowMeta.push({ isProcessed: false, hasPerson: false });
      }
      continue;
    }

    if (ssn.length >= 9) seenSsns.add(ssn);
    if (statusCol >= 0 && /^duplicate\b/i.test(String(normRow[statusCol] || '').trim())) {
      normRow[statusCol] = '';
    }
    workingRows.push(normRow);
    rowMeta.push({ isProcessed: false, hasPerson: true });
  }

  /* 3. Fill ONLY unpaired person-only rows (`email` blank) using free email-only rows FROM THE BOTTOM UP!
        Already-paired `(email + person)` rows are NEVER broken or shifted across each other! */
  const freeEmailIndicesFromBottom = [];
  for (let i = workingRows.length - 1; i >= 0; i--) {
    if (!rowMeta[i].isProcessed && !rowMeta[i].hasPerson && String(workingRows[i][emailCol] || '').trim()) {
      freeEmailIndicesFromBottom.push(i);
    }
  }

  let freePtr = 0;
  /* Eligible-state unpaired persons get free emails first, then any trailing ineligible-state unpaired persons */
  for (const passIneligible of [false, true]) {
    for (let i = 0; i < workingRows.length && freePtr < freeEmailIndicesFromBottom.length; i++) {
      if (rowMeta[i].isProcessed || !rowMeta[i].hasPerson) continue;
      if (String(workingRows[i][emailCol] || '').trim() !== '') continue;
      const stCode = stateCol >= 0 ? workingRows[i][stateCol] : '';
      if (Boolean(ineligibleSignupState(stCode)) !== passIneligible) continue;

      const srcIdx = freeEmailIndicesFromBottom[freePtr++];
      workingRows[i][emailCol] = workingRows[srcIdx][emailCol];
      workingRows[srcIdx][emailCol] = '';
    }
  }

  /* 4. Drop only completely empty rows (e.g. consumed bottom email-only rows) and auto-fill any missing phone numbers on pasted SSN rows */
  const nextRows = workingRows.filter((r) => r.some((cell) => String(cell || '').trim() !== ''));
  const filledPhones = fillMissingAccountPhonesInRows(nextRows, sheet.columns, histCols);
  let unusedEmailsCount = 0;
  for (let i = 0; i < nextRows.length; i++) {
    if (!rowHasProcessedHistory(nextRows[i], histCols) && String(nextRows[i][emailCol] || '').trim()) {
      unusedEmailsCount++;
    }
  }

  const prevSig = JSON.stringify(sheet.rows);
  const nextSig = JSON.stringify(nextRows);
  const changed = prevSig !== nextSig;
  if (changed) {
    sheet.rows = nextRows;
  }

  return {
    changed,
    removedSsnRows,
    removedPoBoxRows,
    totalCleanedSsns: removedSsnRows + removedPoBoxRows,
    filledPhones,
    unusedEmailsKept: unusedEmailsCount,
  };
}

/** Disk-persisted wrapper around cleanDuplicateSsnRowsInPlace for pre-run sheet cleanup. */
export function cleanDuplicateSsnRows(id) {
  if (!id || id === SUCCESS_SHEET_ID) {
    return {
      changed: false,
      removedSsnRows: 0,
      removedPoBoxRows: 0,
      totalCleanedSsns: 0,
      unusedEmailsKept: 0,
    };
  }
  const sheet = getSheet(id);
  if (inferSheetCategory(sheet, id) !== 'accounts') {
    return {
      changed: false,
      removedSsnRows: 0,
      removedPoBoxRows: 0,
      totalCleanedSsns: 0,
      unusedEmailsKept: 0,
    };
  }
  const summary = cleanDuplicateSsnRowsInPlace(sheet);
  if (summary.changed) {
    writeJson(file(id), sheet);
  }
  return summary;
}

/** Mark blank-status rows whose SSN or email was already used on an earlier closed row so they never look falsely open. */
export function markDuplicateIdentityRows(id) {
  const sheet = getSheet(id);
  const ssnFirstRow = new Map();
  const emailFirstRow = new Map();
  const ssnCol = sheet.columns.indexOf('ssn');
  const emailCol = sheet.columns.indexOf('email');
  const statusCol = sheet.columns.indexOf('status');
  const payCol = sheet.columns.indexOf('paymentStatus');
  const verifiedCol = sheet.columns.indexOf('emailVerified');
  const ficoCol = sheet.columns.indexOf('ficoScore');
  const profileCol = sheet.columns.indexOf('ixProfileId');
  if (statusCol < 0) return [];

  for (let i = 0; i < sheet.rows.length; i++) {
    const r = sheet.rows[i];
    const hist = rowHasProcessedHistory(r, { statusCol, payCol, verifiedCol, ficoCol, profileCol });
    if (!hist) continue;
    if (ssnCol >= 0) {
      const ssn = normalizeSsnKey(r[ssnCol]);
      if (ssn && !ssnFirstRow.has(ssn)) ssnFirstRow.set(ssn, { rowNumber: i + 1, status: hist });
    }
    if (emailCol >= 0) {
      const mail = String(parseEmailWithPassword(r[emailCol]).email || '').trim().toLowerCase();
      if (mail && !emailFirstRow.has(mail)) emailFirstRow.set(mail, { rowNumber: i + 1, status: hist });
    }
  }

  try {
    const sa = getSheet(SUCCESS_SHEET_ID);
    const saSsnCol = sa.columns.indexOf('ssn');
    const saMailCol = sa.columns.indexOf('email');
    for (const r of sa.rows) {
      if (saSsnCol >= 0) {
        const ssn = normalizeSsnKey(r[saSsnCol]);
        if (ssn && !ssnFirstRow.has(ssn)) ssnFirstRow.set(ssn, { rowNumber: 0, status: 'paid' });
      }
      if (saMailCol >= 0) {
        const mail = String(parseEmailWithPassword(r[saMailCol]).email || '').trim().toLowerCase();
        if (mail && !emailFirstRow.has(mail)) emailFirstRow.set(mail, { rowNumber: 0, status: 'paid' });
      }
    }
  } catch {
    /* ignore */
  }

  const marked = [];
  for (let i = 0; i < sheet.rows.length; i++) {
    const raw = {};
    sheet.columns.forEach((c, col) => {
      raw[c] = sheet.rows[i][col] ?? '';
    });
    if (rowReuseBlockReason(raw)) continue;
    if (!Object.values(raw).some((v) => String(v).trim())) continue;
    const data = normalizeSignupData(raw);
    if (validateSignupRow(data).length) continue;

    const ssn = normalizeSsnKey(data.ssn);
    const mail = String(parseEmailWithPassword(data.email).email || '').trim().toLowerCase();
    const dupSsn = ssn ? ssnFirstRow.get(ssn) : null;
    const dupMail = !dupSsn && mail ? emailFirstRow.get(mail) : null;
    if (!dupSsn && !dupMail) continue;

    const label = dupSsn ? 'duplicate ssn' : 'duplicate email';
    setRow(id, i, { status: label, ixProfileId: '' });
    marked.push({
      rowIndex: i,
      label,
      earlierRow: (dupSsn || dupMail).rowNumber,
      earlierStatus: (dupSsn || dupMail).status,
      name: `${raw.firstName || ''} ${raw.lastName || ''}`.trim(),
    });
  }
  return marked;
}

/** Collect SSNs and emails already submitted/closed in this sheet (or in Successful accounts) so duplicate rows are never submitted twice. */
function collectUsedIdentities(sheet) {
  const usedSsns = new Set();
  const usedEmails = new Set();
  const ssnCol = sheet.columns.indexOf('ssn');
  const emailCol = sheet.columns.indexOf('email');
  const statusCol = sheet.columns.indexOf('status');
  const payCol = sheet.columns.indexOf('paymentStatus');
  const verifiedCol = sheet.columns.indexOf('emailVerified');
  const ficoCol = sheet.columns.indexOf('ficoScore');
  const profileCol = sheet.columns.indexOf('ixProfileId');

  for (const r of sheet.rows) {
    const st = statusCol >= 0 ? String(r[statusCol] || '').trim().toLowerCase() : '';
    const hasHistory =
      Boolean(st) ||
      Boolean(rowHasProcessedHistory(r, { statusCol, payCol, verifiedCol, ficoCol, profileCol }));
    if (!hasHistory) continue;
    if (ssnCol >= 0) {
      const ssn = normalizeSsnKey(r[ssnCol]);
      if (ssn) usedSsns.add(ssn);
    }
    if (emailCol >= 0) {
      const mail = String(parseEmailWithPassword(r[emailCol]).email || '').trim().toLowerCase();
      if (mail) usedEmails.add(mail);
    }
  }

  try {
    const sa = getSheet(SUCCESS_SHEET_ID);
    const saSsnCol = sa.columns.indexOf('ssn');
    const saMailCol = sa.columns.indexOf('email');
    for (const r of sa.rows) {
      if (saSsnCol >= 0) {
        const ssn = normalizeSsnKey(r[saSsnCol]);
        if (ssn) usedSsns.add(ssn);
      }
      if (saMailCol >= 0) {
        const mail = String(parseEmailWithPassword(r[saMailCol]).email || '').trim().toLowerCase();
        if (mail) usedEmails.add(mail);
      }
    }
  } catch {
    /* optional successful-accounts sheet */
  }

  return { usedSsns, usedEmails };
}

/** First sheet row at or after startIndex that still can be submitted. */
export function findRunnableRow(id, startIndex = 0) {
  const sheet = getSheet(id);
  const { usedSsns, usedEmails } = collectUsedIdentities(sheet);
  const start = Math.max(0, Number(startIndex) || 0);
  for (let i = start; i < sheet.rows.length; i++) {
    const raw = {};
    sheet.columns.forEach((c, col) => {
      raw[c] = sheet.rows[i][col] ?? '';
    });
    if (!Object.values(raw).some((v) => String(v).trim())) continue;
    const data = normalizeSignupData(raw);
    if (rowReuseBlockReason(data)) continue;
    if (ineligibleSignupState(data.state)) continue;
    const ssnKey = normalizeSsnKey(data.ssn);
    const emailKey = String(parseEmailWithPassword(data.email).email || '').trim().toLowerCase();
    if ((ssnKey && usedSsns.has(ssnKey)) || (emailKey && usedEmails.has(emailKey))) continue;
    if (validateSignupRow(data).length) continue;
    return { rowIndex: i, data };
  }
  return null;
}

/** Rows that already submitted an SSN or already hold account history must never be run as a new signup. */
export function rowReuseBlockReason(data) {
  const status = String(data?.status || '').trim().toLowerCase();
  const pay = String(data?.paymentStatus || '').trim().toLowerCase();
  const verified = String(data?.emailVerified || '').trim();
  const fico = String(data?.ficoScore || '').trim();
  const profileId = String(data?.ixProfileId || '').trim();

  if (status.startsWith('duplicate')) {
    return 'This row has a duplicate SSN or email from an earlier row.';
  }
  if (status === 'pending') {
    return 'This row is pending on a screen that is not a known rejection. It was not marked not approved.';
  }
  if (status === 'not approved' || status === 'used' || status === 'failed') {
    return 'This row is already used and was not approved. Pick another row — do not submit this SSN again.';
  }
  if (status === 'approved') {
    return 'This row was already approved. Pick another row.';
  }
  if (status) {
    return `This row already has status "${status}" and cannot be used for a new signup.`;
  }
  if (pay || verified || fico || profileId) {
    return 'This row already has previous account/payment state and cannot be used for a new signup.';
  }
  return '';
}

/** Append one object as a new row, using the sheet's columns. */
export function appendObject(id, obj) {
  const sheet = getSheet(id);
  sheet.rows.push(sheet.columns.map((c) => (obj[c] == null ? '' : String(obj[c]))));
  writeJson(file(id), sheet);
  return sheet;
}

/** Map one sheet row (by index, 0-based over data rows) to a { column: value } object. */
export function rowToData(id, rowIndex = 0) {
  const sheet = getSheet(id);
  const row = sheet.rows[rowIndex];
  if (!row) throw new Error(`Sheet "${id}" has no row ${rowIndex}`);
  const out = {};
  sheet.columns.forEach((c, i) => {
    out[c] = row[i] ?? '';
  });
  return out;
}

const MAILBOX_VAULT_FILE = path.join(DIR, '.mailbox-vault.json');

function readMailboxVaultMap() {
  try {
    if (!fs.existsSync(MAILBOX_VAULT_FILE)) return {};
    const parsed = readJson(MAILBOX_VAULT_FILE);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeMailboxVaultMap(mapObj) {
  try {
    ensureDir(DIR);
    writeJson(MAILBOX_VAULT_FILE, mapObj);
  } catch {
    /* ignore disk write failure */
  }
}

/**
 * Persists `email -> mailboxSecretTail` (`password:IMAP_password` or `password:refresh_token:client_id`)
 * in local gitignored `sheets/.mailbox-vault.json` so paid accounts in `Successful accounts` can still open
 * their IMAP inbox days later even if old rows in `Accounts Info` were cleared.
 */
export function rememberMailboxCredential(rawCellOrEmail, explicitSecret = '') {
  const parsed = parseEmailWithPassword(String(rawCellOrEmail || '').trim());
  const cleanEmail = String(parsed.email || '').trim().toLowerCase();
  const secret = String(explicitSecret || parsed.password || '').trim();
  if (!cleanEmail || !cleanEmail.includes('@') || !secret) return false;

  const vault = readMailboxVaultMap();
  if (vault[cleanEmail] === secret) return false;
  vault[cleanEmail] = secret;
  writeMailboxVaultMap(vault);
  return true;
}

export function rememberMailboxCredentialsFromSheet(sheet) {
  if (!sheet || !Array.isArray(sheet.columns) || !Array.isArray(sheet.rows)) return 0;
  const emailCol = sheet.columns.indexOf('email');
  if (emailCol < 0) return 0;

  const vault = readMailboxVaultMap();
  let updated = 0;
  for (const r of sheet.rows) {
    const cell = String(r?.[emailCol] || '').trim();
    if (!cell || (!cell.includes(':') && !cell.includes('|'))) continue;
    const parsed = parseEmailWithPassword(cell);
    const cleanEmail = String(parsed.email || '').trim().toLowerCase();
    const secret = String(parsed.password || '').trim();
    if (!cleanEmail.includes('@') || !secret) continue;
    if (vault[cleanEmail] !== secret) {
      vault[cleanEmail] = secret;
      updated += 1;
    }
  }
  if (updated > 0) {
    writeMailboxVaultMap(vault);
  }
  return updated;
}

/**
 * Looks up the mailbox password / app-password / OAuth2 token across all Accounts sheets
 * and local `sheets/.mailbox-vault.json` when only the bare email address is given.
 */
export function findMailboxPasswordForEmail(rawEmail) {
  const parsed = parseEmailWithPassword(String(rawEmail || '').trim());
  if (parsed.password) {
    rememberMailboxCredential(parsed.email, parsed.password);
    return parsed.password;
  }
  const targetEmail = parsed.email.trim().toLowerCase();
  if (!targetEmail) return '';

  if (fs.existsSync(DIR)) {
    for (const f of fs.readdirSync(DIR)) {
      if (f.startsWith('.') || !f.endsWith('.json')) continue;
      try {
        const s = readJson(path.join(DIR, f));
        if (inferSheetCategory(s, s?.id) !== 'accounts') continue;
        const emailCol = Array.isArray(s.columns) ? s.columns.indexOf('email') : -1;
        if (emailCol < 0) continue;
        for (const r of s.rows || []) {
          const cell = String(r?.[emailCol] || '').trim();
          if (!cell || (!cell.includes(':') && !cell.includes('|'))) continue;
          const p = parseEmailWithPassword(cell);
          if (p.email.trim().toLowerCase() === targetEmail && p.password) {
            rememberMailboxCredential(targetEmail, p.password);
            return p.password;
          }
        }
      } catch {
        /* ignore unreadable file */
      }
    }
  }

  const vault = readMailboxVaultMap();
  return String(vault[targetEmail] || '').trim();
}

/**
 * Lists paid accounts from `Successful accounts` (newest first) with their 5-day countdown status
 * and whether IMAP credentials are stored locally for 1-click Dashboard Inbox inspection.
 */
export function listPaidAccountsForInbox() {
  const out = [];
  const seen = new Set();
  try {
    const sa = getSheet(SUCCESS_SHEET_ID);
    const cols = sa.columns || [];
    const emailIdx = cols.indexOf('email');
    const firstIdx = cols.indexOf('firstName');
    const lastIdx = cols.indexOf('lastName');
    const createdIdx = cols.indexOf('createdAt');
    const cdIdx = cols.indexOf('countdown');
    const rows = Array.isArray(sa.rows) ? sa.rows : [];

    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (!Array.isArray(r)) continue;
      const rawMail = emailIdx >= 0 ? String(r[emailIdx] || '').trim() : '';
      const cleanEmail = String(parseEmailWithPassword(rawMail).email || '').trim();
      if (!cleanEmail || !cleanEmail.includes('@')) continue;
      const key = cleanEmail.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const firstName = firstIdx >= 0 ? String(r[firstIdx] || '').trim() : '';
      const lastName = lastIdx >= 0 ? String(r[lastIdx] || '').trim() : '';
      const createdAt = createdIdx >= 0 ? String(r[createdIdx] || '').trim() : '';
      const countdown =
        createdAt
          ? formatSuccessCountdownText(createdAt)
          : cdIdx >= 0
            ? String(r[cdIdx] || '').trim()
            : '';
      const hasCredentials = Boolean(findMailboxPasswordForEmail(rawMail));

      out.push({
        email: cleanEmail,
        name: `${firstName} ${lastName}`.trim(),
        createdAt,
        countdown,
        hasCredentials,
      });
    }
  } catch {
    /* ignore */
  }
  return out;
}

/** Make sure the signup sheet and the successful-accounts sheet both exist. */
export function ensureSheets() {
  ensureDir(DIR);
  if (!fs.existsSync(file('accounts-info'))) {
    writeJson(file('accounts-info'), {
      id: 'accounts-info',
      name: 'Accounts Info',
      columns: [...DEFAULT_COLUMNS],
      rows: [],
    });
  } else {
    try {
      getSheet('accounts-info');
    } catch {
      /* ignore malformed file here */
    }
  }
  if (!fs.existsSync(file('creditstrong-signups'))) {
    writeJson(file('creditstrong-signups'), {
      id: 'creditstrong-signups',
      name: 'Credit Strong signups',
      columns: [...DEFAULT_COLUMNS],
      rows: [],
    });
  } else {
    try {
      getSheet('creditstrong-signups');
    } catch {
      /* ignore malformed file here */
    }
  }
  if (!fs.existsSync(file(SUCCESS_SHEET_ID))) {
    writeJson(file(SUCCESS_SHEET_ID), {
      id: SUCCESS_SHEET_ID,
      name: 'Successful accounts',
      columns: [...SUCCESS_COLUMNS],
      rows: [],
    });
  } else {
    try {
      getSheet(SUCCESS_SHEET_ID);
    } catch {
      /* ignore malformed file here */
    }
  }
  /* Only seed default payment-cards.json if NO card-category sheet exists yet */
  if (readAllRawCardSheets().length === 0 && !fs.existsSync(file(CARDS_SHEET_ID))) {
    writeJson(file(CARDS_SHEET_ID), {
      id: CARDS_SHEET_ID,
      name: 'Payment cards',
      category: 'cards',
      activeCardSheet: true,
      columns: [...CARD_COLUMNS],
      rows: [],
    });
  }
}

/**
 * Records a card attempt outcome on the active Payment Cards sheet while preserving ALL earlier remarks.
 * The newest/current status is placed first ("current | older1 | older2") so a previously
 * working card ("works") is never erased when a subsequent attempt fails.
 */
export function recordCardOutcome(
  rowIndex,
  {
    status,
    usedFor = '',
    replaceLinkedForSameUser = false,
    replaceTopForSameUser = false,
    popTransientLinked = false,
    skipRunStats = false,
    timestampMs = Date.now(),
  } = {}
) {
  const cardsId = resolveCardsSheetId();
  const sheet = getSheet(cardsId);
  const row = sheet.rows[rowIndex];
  if (!row) throw new Error(`Sheet "${cardsId}" has no row ${rowIndex}`);

  for (const colName of ['status', 'usedFor']) {
    if (!sheet.columns.includes(colName)) {
      sheet.columns.push(colName);
      for (const r of sheet.rows) {
        while (r.length < sheet.columns.length) r.push('');
      }
    }
  }
  while (row.length < sheet.columns.length) row.push('');

  const cardIdx = sheet.columns.indexOf('cardNumber');
  const statusIdx = sheet.columns.indexOf('status');
  const usedIdx = sheet.columns.indexOf('usedFor');

  const statusList = parseCardHistoryList(row[statusIdx]);
  const usedList = String(row[usedIdx] ?? '')
    .trim()
    .split(/\s*\|\s*|\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);

  while (usedList.length < statusList.length) usedList.push('—');
  if (usedList.length > statusList.length) usedList.length = statusList.length;

  const cleanStatus = String(status ?? '').replace(/\|/g, '/').trim();
  const cleanUsed = String(usedFor ?? '').replace(/\|/g, '/').trim();

  if (popTransientLinked && statusList[0]?.toLowerCase() === 'linked' && statusList.length > 1) {
    statusList.shift();
    usedList.shift();
  } else if (cleanStatus) {
    const topIsLinked = statusList[0]?.toLowerCase() === 'linked';
    const sameUser = !cleanUsed || !usedList[0] || usedList[0] === '—' || usedList[0].toLowerCase() === cleanUsed.toLowerCase();
    if (((replaceLinkedForSameUser && topIsLinked) || (replaceTopForSameUser && statusList.length > 0)) && sameUser) {
      statusList[0] = cleanStatus;
      usedList[0] = cleanUsed || usedList[0] || (statusList.length > 1 ? '—' : '');
    } else {
      statusList.unshift(cleanStatus);
      usedList.unshift(cleanUsed || (statusList.length > 1 ? '—' : ''));
    }

    const cardDigits = cardIdx >= 0 ? String(row[cardIdx] || '').replace(/\D/g, '') : '';
    if (cardDigits && cleanStatus.toLowerCase() !== 'linked') {
      if (!sheet.cardTiming || typeof sheet.cardTiming !== 'object' || Array.isArray(sheet.cardTiming)) {
        sheet.cardTiming = {};
      }
      sheet.cardTiming[cardDigits] = {
        lastTriedAt: Number(timestampMs) || Date.now(),
        lastOutcome: cleanStatus.toLowerCase(),
      };
      if (!skipRunStats && cardOutcomeListener) {
        try {
          cardOutcomeListener({
            cardDigits,
            status: cleanStatus,
            isPaid: /^(works?|paid)$/i.test(cleanStatus),
          });
        } catch {
          /* ignore listener error */
        }
      }
    }
  }

  row[statusIdx] = statusList.join(' | ');
  row[usedIdx] = statusList.length <= 1 && usedList[0] === '—' ? '' : usedList.join(' | ');

  writeJson(file(cardsId), sheet);
  return sheet;
}

/**
 * Resolves the full cardNumber from the active Payment Cards sheet (and any sibling card sheets as fallback)
 * for an account (by last4, email, or person name).
 */
export function findCardNumberForAccount({ email = '', name = '', last4 = '' } = {}) {
  const activeId = resolveCardsSheetId();
  const candidateIds = [activeId, ...readAllRawCardSheets().map((e) => e.id).filter((id) => id !== activeId)];

  const wantLast4 = String(last4 || '').replace(/\D/g, '').slice(-4);
  const wantEmail = parseEmailWithPassword(String(email || '')).email.trim().toLowerCase();
  const wantName = String(name || '').replace(/\s+/g, ' ').trim().toLowerCase();

  let fallbackByLast4 = '';
  let fallbackByUser = '';

  for (const cid of candidateIds) {
    let sheet;
    try {
      sheet = getSheet(cid);
    } catch {
      continue;
    }
    const cardIdx = sheet.columns.indexOf('cardNumber');
    const statusIdx = sheet.columns.indexOf('status');
    const usedIdx = sheet.columns.indexOf('usedFor');
    if (cardIdx < 0) continue;

    for (const row of sheet.rows) {
      const num = String(row[cardIdx] || '').replace(/\D/g, '');
      if (!num) continue;
      const rawStatus = statusIdx >= 0 ? String(row[statusIdx] || '') : '';
      const rawUsed = usedIdx >= 0 ? String(row[usedIdx] || '') : '';
      const statuses = parseCardHistoryList(rawStatus);
      const users = rawUsed
        .split(/\s*\|\s*|\r?\n/)
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean);

      const matchesUser = (u) => {
        if (!u || u === '—') return false;
        if (wantEmail && u.includes(wantEmail)) return true;
        if (wantName && wantName.length >= 4 && u.includes(wantName)) return true;
        return false;
      };

      const userMatched = users.some(matchesUser);

      if (wantLast4 && num.endsWith(wantLast4)) {
        if (userMatched) return num;
        if (cardEverWorked(rawStatus)) fallbackByLast4 = num;
        else if (!fallbackByLast4) fallbackByLast4 = num;
      }

      if (userMatched) {
        /* Only match a card by user when that user's slot worked/paid/linked (never a declined card tried earlier on the same user) */
        for (let k = 0; k < Math.max(statuses.length, users.length); k++) {
          const slotUser = users[k] ?? (users.length === 1 ? users[0] : '');
          const slotStatus = statuses[k] ?? (statuses.length === 1 ? statuses[0] : '');
          if (matchesUser(slotUser) && /^(works|paid|linked)$/i.test(slotStatus || '')) {
            if (/^(works|paid)$/i.test(slotStatus || '')) return num;
            if (!fallbackByUser) fallbackByUser = num;
          }
        }
      }
    }
  }

  return fallbackByLast4 || fallbackByUser || '';
}

/** Finds the row index in the active Payment Cards sheet for an exact 16-digit card number, or -1 if not present. */
export function findCardRowIndexByNumber(cardNumber) {
  const digits = String(cardNumber || '').replace(/\D/g, '');
  if (digits.length < 12) return -1;
  let sheet;
  try {
    sheet = getSheet(resolveCardsSheetId());
  } catch {
    return -1;
  }
  const cardIdx = sheet.columns.indexOf('cardNumber');
  if (cardIdx < 0) return -1;
  for (let i = 0; i < sheet.rows.length; i++) {
    const num = String(sheet.rows[i]?.[cardIdx] || '').replace(/\D/g, '');
    if (num === digits) return i;
  }
  return -1;
}

/** True when every matching card in the active Payment Cards sheet with this 4-digit ending is currently declined/ineligible. */
export function isCardLast4KnownDeclined(last4, now = Date.now()) {
  const want = String(last4 || '').replace(/\D/g, '').slice(-4);
  if (want.length !== 4) return false;
  let sheet;
  try {
    sheet = getSheet(resolveCardsSheetId());
  } catch {
    return false;
  }
  const cardIdx = sheet.columns.indexOf('cardNumber');
  const statusIdx = sheet.columns.indexOf('status');
  if (cardIdx < 0 || statusIdx < 0) return false;
  const timingMap = (sheet.cardTiming && typeof sheet.cardTiming === 'object') ? sheet.cardTiming : {};

  let matchedAny = false;
  for (const row of sheet.rows) {
    const num = String(row[cardIdx] || '').replace(/\D/g, '');
    if (!num.endsWith(want)) continue;
    matchedAny = true;
    const cur = currentCardStatus(row[statusIdx]);
    if (cur === 'linked') return false;
    const state = analyzeCardRetryState(row[statusIdx], timingMap[num], now);
    if (state.eligibleNow) {
      return false;
    }
  }
  return matchedAny;
}

/**
 * Credit Strong's debit-card processor only accepts 16-digit debit cards with a 3-digit CVV (maxlength=3).
 * Returns a short human-readable rejection reason for 15-digit Amex / 4-digit CVV / malformed rows, or '' when valid.
 */
export function unsupportedDebitCardReason({ cardNumber = '', month = '', year = '', cvv = '' } = {}) {
  const digits = String(cardNumber || '').replace(/\D/g, '');
  const cleanCvv = normalizeCardCvv(cvv);
  const mm = Number(month);
  if (!digits || !cleanCvv || String(month || '').length !== 2 || String(year || '').length !== 2) {
    return 'incomplete card';
  }
  if (/^3[47]/.test(digits) || (digits.length === 15 && cleanCvv.length === 4)) {
    return 'unsupported (Amex)';
  }
  if (cleanCvv.length !== 3) {
    return 'invalid cvv length';
  }
  if (digits.length !== 16) {
    return 'invalid card length';
  }
  if (!Number.isInteger(mm) || mm < 1 || mm > 12) {
    return 'invalid exp month';
  }
  return '';
}

/** Marks blank-status unsupported cards (e.g. 15-digit Amex with 4-digit CVV) in the active Payment Cards sheet so they never block 3-digit CVV debit fields. */
export function markUnsupportedCardRows() {
  let sheet;
  try {
    sheet = getSheet(resolveCardsSheetId());
  } catch {
    return [];
  }
  const marked = [];
  sheet.rows.forEach((row, rowIndex) => {
    const obj = {};
    sheet.columns.forEach((col, i) => {
      obj[col] = row[i] ?? '';
    });
    if (currentCardStatus(obj.status)) return;
    const cardNumber = String(obj.cardNumber || '').replace(/\D/g, '');
    const fromCombined = obj.expiration ? normalizeCardExpiration(obj.expiration) : '';
    const month = normalizeMonth(obj.month || fromCombined.slice(0, 2));
    const year = normalizeYear(obj.year || fromCombined.slice(-2));
    const cvv = normalizeCardCvv(obj.cvv);
    if (!cardNumber || !month || !year || !cvv) return;
    const reason = unsupportedDebitCardReason({ cardNumber, month, year, cvv });
    if (!reason || reason === 'incomplete card') return;
    recordCardOutcome(rowIndex, { status: reason, skipRunStats: true });
    marked.push({ rowIndex, last4: cardNumber.slice(-4), reason });
  });
  return marked;
}

/**
 * Cards immediately eligible right now:
 *  - Tier 1: Currently working cards whose 5-minute cooldown has elapsed (oldest-used first).
 *  - Tier 2: Previously working cards with 1 failure whose 20-minute cooldown has elapsed (oldest-tried first).
 *  - Tier 3: Fresh unused cards in sheet row order.
 */
export function listOpenCards({ now = Date.now() } = {}) {
  let sheet;
  try {
    sheet = getSheet(resolveCardsSheetId());
  } catch {
    return [];
  }
  const timingMap = (sheet.cardTiming && typeof sheet.cardTiming === 'object') ? sheet.cardTiming : {};
  const out = [];
  sheet.rows.forEach((row, rowIndex) => {
    const obj = {};
    sheet.columns.forEach((col, i) => {
      obj[col] = row[i] ?? '';
    });
    const cardNumber = String(obj.cardNumber || '').replace(/\D/g, '');
    const fromCombined = obj.expiration ? normalizeCardExpiration(obj.expiration) : '';
    const month = normalizeMonth(obj.month || fromCombined.slice(0, 2));
    const year = normalizeYear(obj.year || fromCombined.slice(-2));
    const expiration = `${month}${year}`;
    const cvv = normalizeCardCvv(obj.cvv);
    if (!cardNumber || month.length !== 2 || year.length !== 2 || !cvv) return;
    if (unsupportedDebitCardReason({ cardNumber, month, year, cvv })) return;
    const retryState = analyzeCardRetryState(obj.status, timingMap[cardNumber], now);
    if (!retryState.eligibleNow) return;
    out.push({
      rowIndex,
      cardNumber,
      expiration,
      cvv,
      works: retryState.worksCurrently,
      everWorked: retryState.everWorked,
      failuresSinceWork: retryState.failuresSinceWork,
      lastTriedAt: retryState.lastTriedAt,
      tier: retryState.tier,
    });
  });
  out.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.tier <= 2 && a.lastTriedAt !== b.lastTriedAt) return a.lastTriedAt - b.lastTriedAt;
    return a.rowIndex - b.rowIndex;
  });
  return out;
}

/**
 * Valid working cards that are not permanently exhausted (< 2 failures since last works)
 * and are currently inside their 5-minute or 20-minute cooldown window.
 */
export function listCoolingCards({ excludeRows = new Set(), now = Date.now() } = {}) {
  let sheet;
  try {
    sheet = getSheet(resolveCardsSheetId());
  } catch {
    return [];
  }
  const timingMap = (sheet.cardTiming && typeof sheet.cardTiming === 'object') ? sheet.cardTiming : {};
  const out = [];
  sheet.rows.forEach((row, rowIndex) => {
    if (excludeRows && excludeRows.has(rowIndex)) return;
    if (bookedCardRows.has(rowIndex)) return;
    const obj = {};
    sheet.columns.forEach((col, i) => {
      obj[col] = row[i] ?? '';
    });
    const cardNumber = String(obj.cardNumber || '').replace(/\D/g, '');
    if (isCardNumberBooked(cardNumber)) return;
    const fromCombined = obj.expiration ? normalizeCardExpiration(obj.expiration) : '';
    const month = normalizeMonth(obj.month || fromCombined.slice(0, 2));
    const year = normalizeYear(obj.year || fromCombined.slice(-2));
    const expiration = `${month}${year}`;
    const cvv = normalizeCardCvv(obj.cvv);
    if (!cardNumber || month.length !== 2 || year.length !== 2 || !cvv) return;
    if (unsupportedDebitCardReason({ cardNumber, month, year, cvv })) return;
    const retryState = analyzeCardRetryState(obj.status, timingMap[cardNumber], now);
    if (!retryState.inCooldown) return;
    out.push({
      rowIndex,
      cardNumber,
      expiration,
      cvv,
      works: retryState.worksCurrently,
      everWorked: retryState.everWorked,
      failuresSinceWork: retryState.failuresSinceWork,
      cooldownMsRemaining: retryState.cooldownMsRemaining,
      cooldownUntil: retryState.cooldownUntil,
      cooldownReason: retryState.cooldownReason,
    });
  });
  out.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
  return out;
}

export const MAX_PAID_PER_REFERRAL = 3;

/**
 * Extracts a complete Credit Strong ReferralRock URL (e.g. https://creditstrong.referralrock.com/l/CODE).
 * Never returns a truncated "/l" path without the referral code segment.
 */
export function extractReferralUrl(raw) {
  const cleaned = String(raw ?? '')
    .replace(/&amp;/gi, '&')
    .trim();
  if (!cleaned) return '';
  const match = cleaned.match(
    /https?:\/\/creditstrong\.referralrock\.com\/(?:l\/[A-Za-z0-9_-]{3,}|(?!l(?:\/|$|\s|["'<>?#]))[A-Za-z0-9_-]{4,})\/?/i
  );
  if (!match) return '';
  return match[0].replace(/\/+$/, '');
}

export function normalizeReferralKey(raw) {
  const extracted = extractReferralUrl(raw);
  if (!extracted) return '';
  try {
    const parsed = new URL(extracted);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, '').toLowerCase();
  } catch {
    return extracted.toLowerCase();
  }
}

/** True strictly when a Successful accounts row outcome represents a paid account (never merely approved or unpaid). */
export function isPaidAccountOutcome(outcome) {
  const s = String(outcome ?? '').trim();
  if (!s) return false;
  if (
    /\b(not[\s-]+paid|unpaid|payment[\s-]+failed|fee[\s-]+declined|not[\s-]+approved|trouble[\s-]+verifying|verification[\s-]+failed)\b/i.test(
      s
    )
  ) {
    return false;
  }
  return /\bpaid\b/i.test(s);
}

/** @type {Map<string, { workerId: string, key: string, url: string, bookedAt: number }>} */
const bookedReferrals = new Map();

export function releaseReferralLink(workerId) {
  if (!workerId) return;
  bookedReferrals.delete(workerId);
}

/**
 * Atomically selects (and optionally reserves for an active worker) a referral link sourced
 * strictly from PAID accounts in Successful accounts, capped at MAX_PAID_PER_REFERRAL (3) paid accounts
 * per referral link (including concurrent in-flight workers).
 */
export function claimReferralLink({ workerId = 'W1', reserve = true, preferredUrl = '' } = {}) {
  let sheet;
  try {
    sheet = getSheet(SUCCESS_SHEET_ID);
  } catch {
    if (reserve && workerId) bookedReferrals.delete(workerId);
    return { url: '', key: '', paidUses: 0, inFlightUses: 0, maxUses: MAX_PAID_PER_REFERRAL };
  }

  const refCol = sheet.columns.indexOf('referralLink');
  const byCol = sheet.columns.indexOf('referredBy');
  const outCol = sheet.columns.indexOf('outcome');

  const paidUses = new Map();
  const candidatesByKey = new Map();

  sheet.rows.forEach((row, rowIndex) => {
    const outcome = outCol >= 0 ? row[outCol] : '';
    if (!isPaidAccountOutcome(outcome)) return;

    if (byCol >= 0) {
      const usedKey = normalizeReferralKey(row[byCol]);
      if (usedKey) paidUses.set(usedKey, (paidUses.get(usedKey) || 0) + 1);
    }

    if (refCol >= 0) {
      const url = extractReferralUrl(row[refCol]);
      const key = normalizeReferralKey(url);
      if (url && key) {
        const prev = candidatesByKey.get(key);
        if (prev) {
          prev.lastRowIndex = rowIndex;
        } else {
          candidatesByKey.set(key, { key, url, firstRowIndex: rowIndex, lastRowIndex: rowIndex });
        }
      }
    }
  });

  const inFlightUses = new Map();
  for (const [wId, entry] of bookedReferrals.entries()) {
    if (reserve && workerId && wId === workerId) continue;
    if (entry?.key) {
      inFlightUses.set(entry.key, (inFlightUses.get(entry.key) || 0) + 1);
    }
  }

  /* If retrying the same signup after proxy rotation (preferredUrl), keep it if still under the 3-paid cap */
  if (preferredUrl) {
    const prefUrl = extractReferralUrl(preferredUrl);
    const prefKey = normalizeReferralKey(prefUrl);
    if (prefKey && candidatesByKey.has(prefKey)) {
      const pCount = paidUses.get(prefKey) || 0;
      const fCount = inFlightUses.get(prefKey) || 0;
      if (pCount < MAX_PAID_PER_REFERRAL && pCount + fCount < MAX_PAID_PER_REFERRAL) {
        if (reserve && workerId) {
          bookedReferrals.set(workerId, { workerId, key: prefKey, url: prefUrl, bookedAt: Date.now() });
        }
        return {
          url: prefUrl,
          key: prefKey,
          paidUses: pCount,
          inFlightUses: fCount + (reserve ? 1 : 0),
          maxUses: MAX_PAID_PER_REFERRAL,
        };
      }
    }
  }

  const eligible = [];
  for (const cand of candidatesByKey.values()) {
    const pCount = paidUses.get(cand.key) || 0;
    const fCount = inFlightUses.get(cand.key) || 0;
    if (pCount >= MAX_PAID_PER_REFERRAL) continue;
    if (pCount + fCount >= MAX_PAID_PER_REFERRAL) continue;
    eligible.push({
      ...cand,
      paidCount: pCount,
      inFlightCount: fCount,
      started: pCount > 0 || fCount > 0 ? 1 : 0,
    });
  }

  if (!eligible.length) {
    if (reserve && workerId) bookedReferrals.delete(workerId);
    return { url: '', key: '', paidUses: 0, inFlightUses: 0, maxUses: MAX_PAID_PER_REFERRAL };
  }

  /*
   * Finish any active referral code (1/3 or 2/3 paid, or with active sibling workers) up to 3 paid accounts first;
   * then take the newest unused paid account referral link (0/3).
   */
  eligible.sort((a, b) => {
    if (b.started !== a.started) return b.started - a.started;
    if (b.paidCount !== a.paidCount) return b.paidCount - a.paidCount;
    if (b.inFlightCount !== a.inFlightCount) return b.inFlightCount - a.inFlightCount;
    return b.lastRowIndex - a.lastRowIndex;
  });

  const chosen = eligible[0];
  if (reserve && workerId) {
    bookedReferrals.set(workerId, {
      workerId,
      key: chosen.key,
      url: chosen.url,
      bookedAt: Date.now(),
    });
  }

  return {
    url: chosen.url,
    key: chosen.key,
    paidUses: chosen.paidCount,
    inFlightUses: chosen.inFlightCount + (reserve ? 1 : 0),
    maxUses: MAX_PAID_PER_REFERRAL,
  };
}

/** Returns all referral links already recorded on paid accounts so stale clipboard values can be detected. */
export function listKnownPaidReferralKeys() {
  const keys = new Set();
  try {
    const sheet = getSheet(SUCCESS_SHEET_ID);
    const refCol = sheet.columns.indexOf('referralLink');
    if (refCol < 0) return keys;
    for (const row of sheet.rows) {
      const k = normalizeReferralKey(row[refCol]);
      if (k) keys.add(k);
    }
  } catch {
    /* ignore */
  }
  return keys;
}

/** Eligible referral link saved from a paid account (< 3 paid accounts created). */
export function latestReferralLink(opts = {}) {
  return claimReferralLink({ reserve: false, ...opts }).url;
}

/* ──────────────────────────────────────────────────────────────────────────
   ATOMIC MULTI-WORKER BOOKING COORDINATOR (ACCOUNTS & PAYMENT CARDS)
   Guarantees two concurrent workers never work on the same account row,
   same SSN/email, or same payment card row simultaneously.
────────────────────────────────────────────────────────────────────────── */

/** @type {Map<string, { workerId: string, sheetId: string, rowIndex: number, ssnKey: string, emailKey: string, bookedAt: number }>} */
const bookedAccountRows = new Map();

/** @type {Map<number, { workerId: string, rowIndex: number, cardNumber: string, bookedAt: number }>} */
const bookedCardRows = new Map();

export function hasActiveBookings() {
  return bookedAccountRows.size > 0 || bookedCardRows.size > 0;
}

export function getBookingSnapshot() {
  return {
    accountsBooked: bookedAccountRows.size,
    cardsBooked: bookedCardRows.size,
    referralsBooked: bookedReferrals.size,
    accountRows: [...bookedAccountRows.values()].map((b) => ({
      workerId: b.workerId,
      sheetId: b.sheetId,
      rowIndex: b.rowIndex,
    })),
    cardRows: [...bookedCardRows.values()].map((b) => ({
      workerId: b.workerId,
      rowIndex: b.rowIndex,
      last4: String(b.cardNumber || '').slice(-4),
    })),
  };
}

function isIdentityCurrentlyBooked(ssnKey, emailKey) {
  for (const b of bookedAccountRows.values()) {
    if (ssnKey && b.ssnKey && b.ssnKey === ssnKey) return true;
    if (emailKey && b.emailKey && b.emailKey === emailKey) return true;
  }
  return false;
}

export function releaseAccountRow(sheetId, rowIndex, workerId = null) {
  const key = `${sheetId}:${rowIndex}`;
  const existing = bookedAccountRows.get(key);
  if (!existing) return;
  if (workerId && existing.workerId !== workerId) return;
  bookedAccountRows.delete(key);
}

/**
 * Synchronous (atomic) claim of the next unbooked recoverable or runnable account row.
 * Returns { rowIndex, data, isRecover, release } or null when no unbooked runnable row exists.
 */
export function claimNextAccountRow(id, { workerId = 'W1', startIndex = 0, skipRecoverIndexes = [] } = {}) {
  const skip = new Set(skipRecoverIndexes);
  const sheet = getSheet(id);
  const start = Math.max(0, Number(startIndex) || 0);

  /* 1. Check unbooked recoverable approved rows with an active kept browser profile at/after startIndex */
  const paidIds = collectPaidIdentities();
  for (let i = start; i < sheet.rows.length; i++) {
    if (skip.has(i)) continue;
    const key = `${id}:${i}`;
    if (bookedAccountRows.has(key)) continue;

    const raw = {};
    sheet.columns.forEach((c, col) => {
      raw[c] = sheet.rows[i][col] ?? '';
    });
    if (!isRowRecoverableApproved(raw, paidIds)) continue;
    const data = normalizeSignupData(raw);
    if (validateSignupRow(data).length) continue;

    const ssnKey = normalizeSsnKey(data.ssn);
    const emailKey = String(parseEmailWithPassword(data.email).email || '').trim().toLowerCase();
    if (isIdentityCurrentlyBooked(ssnKey, emailKey)) continue;

    bookedAccountRows.set(key, {
      workerId,
      sheetId: id,
      rowIndex: i,
      ssnKey,
      emailKey,
      bookedAt: Date.now(),
    });
    return {
      rowIndex: i,
      data,
      isRecover: true,
      release: () => releaseAccountRow(id, i, workerId),
    };
  }

  /* 2. Scan unbooked open signup rows at or after startIndex */
  const { usedSsns, usedEmails } = collectUsedIdentities(sheet);
  for (let i = start; i < sheet.rows.length; i++) {
    if (skip.has(i)) continue;
    const key = `${id}:${i}`;
    if (bookedAccountRows.has(key)) continue;

    const raw = {};
    sheet.columns.forEach((c, col) => {
      raw[c] = sheet.rows[i][col] ?? '';
    });
    if (!Object.values(raw).some((v) => String(v).trim())) continue;
    const data = normalizeSignupData(raw);
    if (rowReuseBlockReason(data)) continue;
    if (ineligibleSignupState(data.state)) continue;
    if (validateSignupRow(data).length) continue;

    const ssnKey = normalizeSsnKey(data.ssn);
    const emailKey = String(parseEmailWithPassword(data.email).email || '').trim().toLowerCase();
    if ((ssnKey && usedSsns.has(ssnKey)) || (emailKey && usedEmails.has(emailKey))) continue;
    if (isIdentityCurrentlyBooked(ssnKey, emailKey)) continue;

    bookedAccountRows.set(key, {
      workerId,
      sheetId: id,
      rowIndex: i,
      ssnKey,
      emailKey,
      bookedAt: Date.now(),
    });
    return {
      rowIndex: i,
      data,
      isRecover: false,
      release: () => releaseAccountRow(id, i, workerId),
    };
  }

  return null;
}

/**
 * Called when an email fails before account creation (pre-run IMAP live check or email rejected on signup page).
 * - Never touches or marks the person/SSN as used/not approved, and never shifts any row indices.
 * - Scans FROM THE BOTTOM OF THE SHEET UP (`length - 1 -> 0`) for an unbooked free email-only row,
 *   replaces the failed email on `rowIndex` with that free email, and clears the bottom spare cell in-place.
 * - If no free email-only row is left at the bottom, clears only the bad `email` cell on `rowIndex`.
 */
export function replaceOrClearDeadSignupEmail(id, rowIndex, { workerId = null, expectedSsn = '' } = {}) {
  const sheet = getSheet(id);
  const emailCol = sheet.columns.indexOf('email');
  const ssnCol = sheet.columns.indexOf('ssn');
  if (emailCol < 0) {
    return { swapped: false, cleared: false };
  }

  const bookingKey = `${id}:${rowIndex}`;
  const activeBooking = bookedAccountRows.get(bookingKey);
  const targetSsnKey = normalizeSsnKey(expectedSsn || activeBooking?.ssnKey || '');

  let targetIdx = rowIndex;
  if (targetSsnKey && ssnCol >= 0) {
    const curSsn = sheet.rows[targetIdx] ? normalizeSsnKey(sheet.rows[targetIdx][ssnCol]) : '';
    if (curSsn !== targetSsnKey) {
      const foundIdx = sheet.rows.findIndex((r) => Array.isArray(r) && normalizeSsnKey(r[ssnCol]) === targetSsnKey);
      if (foundIdx >= 0) targetIdx = foundIdx;
      else return { swapped: false, cleared: false };
    }
  }
  if (!sheet.rows[targetIdx]) {
    return { swapped: false, cleared: false };
  }

  const statusCol = sheet.columns.indexOf('status');
  const payCol = sheet.columns.indexOf('paymentStatus');
  const verifiedCol = sheet.columns.indexOf('emailVerified');
  const ficoCol = sheet.columns.indexOf('ficoScore');
  const profileCol = sheet.columns.indexOf('ixProfileId');
  const histCols = { statusCol, payCol, verifiedCol, ficoCol, profileCol };

  const targetRow = sheet.rows[targetIdx];
  if (rowHasProcessedHistory(targetRow, histCols)) {
    return { swapped: false, cleared: false };
  }

  const { usedEmails } = collectUsedIdentities(sheet);
  const deadEmailKey = String(parseEmailWithPassword(targetRow[emailCol]).email || '')
    .trim()
    .toLowerCase();
  if (deadEmailKey) usedEmails.add(deadEmailKey);

  let spareIndex = -1;
  let spareRawEmail = '';
  let spareEmailKey = '';

  /* Scan FROM THE BOTTOM UP so free emails at the bottom of the sheet are consumed first */
  for (let j = sheet.rows.length - 1; j >= 0; j--) {
    if (j === targetIdx) continue;
    if (bookedAccountRows.has(`${id}:${j}`)) continue;
    const candRow = sheet.rows[j];
    if (!Array.isArray(candRow)) continue;
    if (rowHasProcessedHistory(candRow, histCols)) continue;

    const rawMail = String(candRow[emailCol] || '').trim();
    if (!rawMail) continue;

    /* Must be a free email-only row (all non-email columns blank) */
    const hasNonEmailData = candRow.some((val, idx) => idx !== emailCol && String(val || '').trim() !== '');
    if (hasNonEmailData) continue;

    const parsed = parseEmailWithPassword(rawMail);
    const cleanMail = String(parsed.email || '').trim().toLowerCase();
    if (!cleanMail.includes('@') || !String(parsed.password || '').trim()) continue;
    if (usedEmails.has(cleanMail)) continue;
    if (isIdentityCurrentlyBooked('', cleanMail)) continue;

    spareIndex = j;
    spareRawEmail = rawMail;
    spareEmailKey = cleanMail;
    break;
  }

  if (spareIndex >= 0) {
    while (sheet.rows[targetIdx].length <= emailCol) sheet.rows[targetIdx].push('');
    sheet.rows[targetIdx][emailCol] = spareRawEmail;
    sheet.rows[spareIndex][emailCol] = '';
    if (activeBooking && (!workerId || activeBooking.workerId === workerId)) {
      activeBooking.emailKey = spareEmailKey;
    }
    rememberMailboxCredential(spareRawEmail);
    writeJson(file(id), sheet);

    const rawObj = {};
    sheet.columns.forEach((c, col) => {
      rawObj[c] = sheet.rows[targetIdx][col] ?? '';
    });
    return {
      swapped: true,
      cleared: false,
      targetRowIndex: targetIdx,
      spareRowIndex: spareIndex,
      rawEmail: spareRawEmail,
      normalizedData: normalizeSignupData(rawObj),
    };
  }

  while (sheet.rows[targetIdx].length <= emailCol) sheet.rows[targetIdx].push('');
  sheet.rows[targetIdx][emailCol] = '';
  if (activeBooking && (!workerId || activeBooking.workerId === workerId)) {
    activeBooking.emailKey = '';
  }
  writeJson(file(id), sheet);
  return { swapped: false, cleared: true, targetRowIndex: targetIdx };
}

export function releaseCardBooking(rowIndex, workerId = null) {
  const existing = bookedCardRows.get(rowIndex);
  if (!existing) return;
  if (workerId && existing.workerId !== workerId) return;
  bookedCardRows.delete(rowIndex);
}

function isCardNumberBooked(cardNumber) {
  if (!cardNumber) return false;
  for (const b of bookedCardRows.values()) {
    if (b.cardNumber === cardNumber) return true;
  }
  return false;
}

/**
 * Synchronous (atomic) claim of the next unbooked available payment card.
 * Skips cards already tried by this account (excludeRows) AND cards currently booked by another worker.
 */
export function claimNextOpenCard({ workerId = 'W1', excludeRows = new Set(), now = Date.now() } = {}) {
  const openCards = listOpenCards({ now });
  for (const card of openCards) {
    if (excludeRows && excludeRows.has(card.rowIndex)) continue;
    if (bookedCardRows.has(card.rowIndex)) continue;
    if (isCardNumberBooked(card.cardNumber)) continue;

    bookedCardRows.set(card.rowIndex, {
      workerId,
      rowIndex: card.rowIndex,
      cardNumber: card.cardNumber,
      bookedAt: Date.now(),
    });
    return {
      ...card,
      release: () => releaseCardBooking(card.rowIndex, workerId),
    };
  }
  return null;
}

/** True when any card untouched by this account is currently booked in-flight by a sibling worker. */
export function hasBookedOpenCardsOutside(excludeRows = new Set()) {
  if (bookedCardRows.size === 0) return false;
  for (const b of bookedCardRows.values()) {
    if (!(excludeRows && excludeRows.has(b.rowIndex))) return true;
  }
  const openCards = listOpenCards();
  return openCards.some(
    (c) =>
      !(excludeRows && excludeRows.has(c.rowIndex)) &&
      (bookedCardRows.has(c.rowIndex) || isCardNumberBooked(c.cardNumber))
  );
}

/**
 * Evaluates whether a worker is allowed to open a new browser / claim a new account row right now.
 * Never counts 20-minute (or 5-minute) cooling cards as ready — if no ready or in-flight cards exist,
 * `hasAnyReadyOrInFlight` is false so new browser launches stop immediately while active browsers finish.
 */
export function getOpenCardLaunchStatus({ activeBrowsers = 0 } = {}) {
  const openCards = listOpenCards();
  const unbookedOpenCards = openCards.filter(
    (c) => !bookedCardRows.has(c.rowIndex) && !isCardNumberBooked(c.cardNumber)
  );
  const bookedInFlightCount = bookedCardRows.size;
  const hasAnyReadyOrInFlight = openCards.length > 0 || bookedInFlightCount > 0;
  const hasReusableWorkingCard = openCards.some((c) => c.works);
  const browsersAwaitingCard = Math.max(0, Number(activeBrowsers || 0) - bookedInFlightCount);
  const canLaunchNewBrowser =
    unbookedOpenCards.length > 0 &&
    (hasReusableWorkingCard || unbookedOpenCards.length > browsersAwaitingCard);

  return {
    totalOpen: openCards.length,
    unbookedOpen: unbookedOpenCards.length,
    bookedInFlight: bookedInFlightCount,
    hasAnyReadyOrInFlight,
    hasReusableWorkingCard,
    canLaunchNewBrowser,
  };
}

export function clearWorkerBookings(workerId) {
  if (!workerId) return;
  for (const [k, v] of bookedAccountRows.entries()) {
    if (v.workerId === workerId) bookedAccountRows.delete(k);
  }
  for (const [k, v] of bookedCardRows.entries()) {
    if (v.workerId === workerId) bookedCardRows.delete(k);
  }
  bookedReferrals.delete(workerId);
}

/** Counts open rows at/after startIndex that are runnable vs skipped for duplicate identity or missing fields. */
export function summarizeOpenRowPool(id, startIndex = 0) {
  const sheet = getSheet(id);
  const paidIds = collectPaidIdentities();
  const { usedSsns, usedEmails } = collectUsedIdentities(sheet);
  const start = Math.max(0, Number(startIndex) || 0);
  let recoverable = 0;
  let runnableNew = 0;
  let duplicateIdentity = 0;
  let incompleteFields = 0;

  for (let i = start; i < sheet.rows.length; i++) {
    const raw = {};
    sheet.columns.forEach((c, col) => {
      raw[c] = sheet.rows[i][col] ?? '';
    });
    if (isRowRecoverableApproved(raw, paidIds)) {
      const data = normalizeSignupData(raw);
      if (!validateSignupRow(data).length) recoverable++;
      continue;
    }
    if (!Object.values(raw).some((v) => String(v).trim())) continue;
    const data = normalizeSignupData(raw);
    if (rowReuseBlockReason(data) || ineligibleSignupState(data.state)) continue;
    if (validateSignupRow(data).length) {
      incompleteFields++;
      continue;
    }
    const ssnKey = normalizeSsnKey(data.ssn);
    const emailKey = String(parseEmailWithPassword(data.email).email || '').trim().toLowerCase();
    if ((ssnKey && usedSsns.has(ssnKey)) || (emailKey && usedEmails.has(emailKey))) {
      duplicateIdentity++;
      continue;
    }
    runnableNew++;
  }

  return { recoverable, runnableNew, duplicateIdentity, incompleteFields };
}

export function clearAllBookings() {
  bookedAccountRows.clear();
  bookedCardRows.clear();
  bookedReferrals.clear();
}