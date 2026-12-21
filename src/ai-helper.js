/**
 * On-Stuck Claude AI Rescue Assistant (Hybrid Playwright + Claude Fallback).
 *
 * Normal signup and payment steps always run through fast deterministic Playwright selectors.
 * Whenever a worker hits an unexpected screen, modal, or renamed button/input timeout,
 * `tryClaudePageRescue()` captures a PII-redacted interactive DOM map + input-blurred screenshot,
 * asks Claude for structured recovery actions, executes safe recovery clicks/fills/scrolls,
 * and hands control back to Playwright.
 */

import { loadDotEnv } from './firstmail.js';
import { typeLikeHuman } from './human.js';
import { sleep } from './util.js';

const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-4-5-20250929';
const FORBIDDEN_ACTION_TEXT_RE =
  /\b(log\s*out|sign\s*out|cancel\s+application|delete\s+account|close\s+account|opt[\s-]*out|deactivate|unsubscribe)\b|\.pdf\b|download\s+agreement/i;

let claudeHelperEnabled = true;

export function isClaudeHelperEnabled() {
  return claudeHelperEnabled;
}

export function setClaudeHelperEnabled(enabled) {
  claudeHelperEnabled = Boolean(enabled);
  return claudeHelperEnabled;
}

function resolveAnthropicConfig() {
  loadDotEnv();
  const token = String(process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY || '').trim();
  let baseUrl = String(process.env.ANTHROPIC_BASE_URL || 'https://api.fableaiapi.com')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/v1$/i, '');
  /* Map bare https://fableaiapi.com to https://api.fableaiapi.com automatically */
  if (/^https?:\/\/(www\.)?fableaiapi\.com$/i.test(baseUrl)) {
    baseUrl = 'https://api.fableaiapi.com';
  }
  const model = String(process.env.ANTHROPIC_MODEL || DEFAULT_CLAUDE_MODEL).trim();
  return { token, baseUrl, model };
}

export function getClaudeConfigStatus() {
  const { token, baseUrl, model } = resolveAnthropicConfig();
  return {
    configured: Boolean(token),
    enabled: claudeHelperEnabled,
    model,
    baseUrl,
  };
}

/** Strips raw card numbers, SSNs, and email:password secrets before anything leaves the process. */
export function redactSensitiveText(input) {
  if (!input) return '';
  return String(input)
    .replace(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\s*:\s*\S+/g, '$1:[REDACTED]')
    .replace(/\b(?:\d[ -]*?){13,19}\b/g, '[CARD-REDACTED]')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[SSN-REDACTED]')
    .replace(/\b\d{9}\b/g, '[SSN-REDACTED]');
}

async function captureRedactedPageSnapshot(page) {
  const domInfo = await page
    .evaluate(() => {
      for (const old of document.querySelectorAll('[data-csbot-ai-id]')) {
        old.removeAttribute('data-csbot-ai-id');
      }

      const isVis = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
        if (st.pointerEvents === 'none') return false;
        const r = el.getBoundingClientRect();
        return r.width > 10 && r.height > 10 && r.bottom > 0 && r.right > 0;
      };

      const inDialog = (el) =>
        Boolean(
          el.closest(
            '[role="dialog"], [aria-modal="true"], .p-dialog, .p-dynamicdialog, .cdk-overlay-container, .modal, [class*="modal" i], [class*="dialog" i]'
          )
        );

      const candidates = [
        ...document.querySelectorAll(
          'button, a, p-button, [role="button"], input, select, textarea, [role="checkbox"], [role="combobox"], [role="option"], .p-checkbox-box, [data-testid]'
        ),
      ];

      const elements = [];
      let nextId = 1;
      for (const el of candidates) {
        if (elements.length >= 48) break;
        if (!isVis(el)) continue;
        if (el.id === '__sfbot_banner' || el.closest('#__sfbot_banner, sfbot-toolbar')) continue;

        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute('type') || '').toLowerCase();
        const role = el.getAttribute('role') || '';
        const testId = el.getAttribute('data-testid') || '';
        const ariaLabel = el.getAttribute('aria-label') || '';
        const placeholder = el.getAttribute('placeholder') || '';
        const r = el.getBoundingClientRect();
        /* Skip giant container divs that matched [data-testid] if they wrap half the screen */
        if ((tag === 'div' || tag === 'section' || tag === 'form') && (r.width > 680 || r.height > 160)) {
          continue;
        }

        const rawTxt = tag === 'input' || tag === 'textarea' ? '' : (el.innerText || el.textContent || '');
        const cleanTxt = rawTxt.replace(/\s+/g, ' ').trim().slice(0, 110);
        if (!cleanTxt && !testId && !ariaLabel && !placeholder && tag !== 'input' && !el.classList.contains('p-checkbox-box')) {
          continue;
        }

        const id = nextId++;
        el.setAttribute('data-csbot-ai-id', String(id));
        const disabled =
          el.hasAttribute('disabled') ||
          el.getAttribute('aria-disabled') === 'true' ||
          /\b(p-disabled|disabled)\b/i.test(el.className || '');
        const checked =
          el instanceof HTMLInputElement && el.type === 'checkbox'
            ? el.checked
            : el.getAttribute('aria-checked') === 'true' || el.classList.contains('p-highlight');

        elements.push({
          id,
          tag,
          type: type || undefined,
          role: role || undefined,
          testId: testId || undefined,
          text: cleanTxt || undefined,
          placeholder: placeholder || undefined,
          ariaLabel: ariaLabel || undefined,
          disabled: disabled || undefined,
          checked: checked || undefined,
          inModal: inDialog(el) || undefined,
          rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        });
      }

      const pageText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 2600);
      return {
        url: location.href,
        title: document.title || '',
        pageText,
        elements,
      };
    })
    .catch(() => null);

  if (!domInfo) return null;

  /* Blur sensitive input fields temporarily while taking a compact JPEG screenshot */
  let screenshotBase64 = '';
  try {
    await page
      .evaluate(() => {
        let st = document.getElementById('__csbot_ai_privacy_mask');
        if (!st) {
          st = document.createElement('style');
          st.id = '__csbot_ai_privacy_mask';
          st.textContent =
            'input, textarea, iframe[src*="cybersource"] { filter: blur(7px) !important; }';
          document.head.appendChild(st);
        }
      })
      .catch(() => {});
    const buf = await page.screenshot({ type: 'jpeg', quality: 50, timeout: 4500 }).catch(() => null);
    if (buf) screenshotBase64 = buf.toString('base64');
  } finally {
    await page
      .evaluate(() => {
        document.getElementById('__csbot_ai_privacy_mask')?.remove();
      })
      .catch(() => {});
  }

  return {
    url: redactSensitiveText(domInfo.url),
    title: redactSensitiveText(domInfo.title),
    pageText: redactSensitiveText(domInfo.pageText),
    elements: (domInfo.elements || []).map((el) => ({
      ...el,
      text: el.text ? redactSensitiveText(el.text) : undefined,
      ariaLabel: el.ariaLabel ? redactSensitiveText(el.ariaLabel) : undefined,
      placeholder: el.placeholder ? redactSensitiveText(el.placeholder) : undefined,
    })),
    screenshotBase64,
  };
}

function extractFirstJsonObject(rawText) {
  const s = String(rawText || '').trim();
  if (!s) return null;
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : s;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function callClaudeApi({ systemPrompt, userBlocks, timeoutMs = 24000 }) {
  const { token, baseUrl, model } = resolveAnthropicConfig();
  if (!token) return null;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-api-key': token,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model,
        max_tokens: 1024,
        system: systemPrompt,
        messages: [{ role: 'user', content: userBlocks }],
      }),
      signal: ctrl.signal,
    });
    if (!resp.ok) return null;
    const payload = await resp.json().catch(() => null);
    if (!payload || !Array.isArray(payload.content)) return null;
    const textReply = payload.content
      .filter((blk) => blk && blk.type === 'text' && typeof blk.text === 'string')
      .map((blk) => blk.text)
      .join('\n');
    return extractFirstJsonObject(textReply);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Invokes Claude when a worker gets stuck on an unexpected screen, modal, or renamed button/input.
 * Never clicks destructive actions (logout, cancel application, opt-out, PDF download).
 */
export async function tryClaudePageRescue(
  page,
  { goal = 'Unstick the current Credit Strong step', stepType = '', fieldValue = '', log = null, shouldStop = null } = {}
) {
  const empty = {
    rescued: false,
    executedCount: 0,
    usedFillTarget: false,
    onlyDismissedModal: false,
    pageState: 'unknown',
    diagnosis: '',
  };
  if (!claudeHelperEnabled || !page) return empty;
  if (shouldStop?.()) return empty;

  const { token } = resolveAnthropicConfig();
  if (!token) return empty;

  const snap = await captureRedactedPageSnapshot(page);
  if (!snap) return empty;

  const systemPrompt = [
    'You are an expert browser-automation rescue assistant helping a Playwright bot unstick a Credit Strong / mail.com workflow.',
    'Analyze the current URL, visible page text, interactive elements (each has a numeric `id` matching `[data-csbot-ai-id]`), and screenshot.',
    'NEVER click Log out, Sign out, Cancel application, Opt Out, Close Account, or Download PDF links.',
    'If a modal/popup (e.g. Warning -> Confirm, Privacy Policy -> I Agree / Agree, Congratulations -> Close, or cookie/save prompt) is blocking the screen, dismiss or confirm it first.',
    'Respond ONLY with a single valid JSON object matching this exact schema:',
    '{',
    '  "diagnosis": "concise 1-sentence explanation of what is on screen and how to unstick it",',
    '  "pageState": "paid" | "fee_declined" | "card_declined" | "login_expired" | "verify_email" | "plan_disabled" | "not_approved" | "action_taken" | "unknown",',
    '  "actions": [',
    '    { "type": "click", "targetId": <number> },',
    '    { "type": "check", "targetId": <number> },',
    '    { "type": "fill_target", "targetId": <number> },',
    '    { "type": "scroll", "deltaY": <number between -500 and 500> }',
    '  ]',
    '}',
    'Return at most 2 actions. Use `fill_target` ONLY when `stepType` is "fill" and you located the exact input element for the current goal (the caller fills its own local value). If the screen already shows a terminal state (e.g. paid active plan, fee declined, card not authorized, not approved, login expired), set `pageState` accordingly and leave `actions` empty if no click is needed.',
  ].join('\n');

  const promptPayload = JSON.stringify(
    {
      goal: redactSensitiveText(goal),
      stepType: stepType || 'ui_recovery',
      url: snap.url,
      title: snap.title,
      pageText: snap.pageText,
      interactiveElements: snap.elements,
    },
    null,
    2
  );

  const userBlocks = [];
  if (snap.screenshotBase64) {
    userBlocks.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/jpeg',
        data: snap.screenshotBase64,
      },
    });
  }
  userBlocks.push({ type: 'text', text: promptPayload });

  log?.(`[Claude AI] Inspecting stuck screen for goal: "${redactSensitiveText(goal)}"…`);
  const plan = await callClaudeApi({ systemPrompt, userBlocks });
  if (!plan || typeof plan !== 'object') {
    log?.('[Claude AI] No actionable JSON returned before timeout.');
    return empty;
  }

  const diagnosis = String(plan.diagnosis || '').trim().slice(0, 220);
  const pageState = String(plan.pageState || 'unknown').trim().toLowerCase();
  if (diagnosis) {
    log?.(`[Claude AI] ${diagnosis} (state=${pageState})`);
  }

  const elemById = new Map((snap.elements || []).map((e) => [Number(e.id), e]));
  const actions = Array.isArray(plan.actions) ? plan.actions.slice(0, 2) : [];
  let executedCount = 0;
  let usedFillTarget = false;
  let modalClicks = 0;
  let nonModalClicks = 0;

  for (const act of actions) {
    if (shouldStop?.()) break;
    if (!act || typeof act !== 'object') continue;
    const kind = String(act.type || '').toLowerCase();

    if (kind === 'scroll') {
      const dy = Math.max(-600, Math.min(600, Number(act.deltaY) || 260));
      await page.mouse.wheel(0, dy).catch(() => {});
      await page
        .evaluate((delta) => {
          window.scrollBy(0, delta);
          for (const sc of document.querySelectorAll('div, section, main')) {
            const st = getComputedStyle(sc);
            if (/(auto|scroll)/.test(st.overflowY) && sc.scrollHeight > sc.clientHeight + 12) {
              sc.scrollTop += delta;
            }
          }
        }, dy)
        .catch(() => {});
      executedCount++;
      await sleep(450);
      continue;
    }

    const tid = Number(act.targetId);
    if (!Number.isInteger(tid) || tid <= 0) continue;
    const meta = elemById.get(tid);
    const labelCheck = `${meta?.text || ''} ${meta?.ariaLabel || ''} ${meta?.testId || ''}`;
    if (FORBIDDEN_ACTION_TEXT_RE.test(labelCheck)) {
      log?.(`[Claude AI] Skipped unsafe target #${tid} (${meta?.text || meta?.testId || 'restricted'}).`);
      continue;
    }

    const loc = page.locator(`[data-csbot-ai-id="${tid}"]`).first();
    if (!(await loc.isVisible().catch(() => false))) continue;

    if (kind === 'fill_target' && stepType === 'fill' && String(fieldValue || '').length > 0) {
      await loc.scrollIntoViewIfNeeded().catch(() => {});
      await loc.click({ timeout: 3000 }).catch(() => {});
      await loc.fill('').catch(() => {});
      await typeLikeHuman(loc, String(fieldValue), { timeout: 4500 }).catch(async () => {
        await loc.fill(String(fieldValue), { timeout: 3500 });
      });
      executedCount++;
      usedFillTarget = true;
      log?.(`[Claude AI] Filled target input #${tid} (${meta?.placeholder || meta?.ariaLabel || meta?.testId || 'input'}).`);
      await sleep(400);
    } else if (kind === 'check') {
      await loc.scrollIntoViewIfNeeded().catch(() => {});
      await loc.check({ force: true, timeout: 3000 }).catch(async () => {
        await loc.click({ timeout: 3000 }).catch(() => {});
      });
      executedCount++;
      log?.(`[Claude AI] Checked checkbox #${tid} (${meta?.testId || meta?.text || 'checkbox'}).`);
      await sleep(400);
    } else if (kind === 'click') {
      await loc.scrollIntoViewIfNeeded().catch(() => {});
      let clicked = await loc.click({ timeout: 3500 }).then(() => true).catch(() => false);
      if (!clicked) {
        clicked = await loc.click({ force: true, timeout: 2500 }).then(() => true).catch(() => false);
      }
      if (!clicked) {
        clicked = await loc
          .evaluate((el) => {
            const btn = el.closest('button, a, [role="button"]') || el;
            btn.click();
            return true;
          })
          .catch(() => false);
      }
      if (clicked) {
        executedCount++;
        if (meta?.inModal) modalClicks++;
        else nonModalClicks++;
        log?.(`[Claude AI] Clicked #${tid} (${meta?.text || meta?.testId || meta?.tag || 'control'}).`);
        await sleep(750);
      }
    }
  }

  return {
    rescued: executedCount > 0 || (pageState !== 'unknown' && pageState !== ''),
    executedCount,
    usedFillTarget,
    onlyDismissedModal: modalClicks > 0 && nonModalClicks === 0 && !usedFillTarget,
    pageState,
    diagnosis,
  };
}
