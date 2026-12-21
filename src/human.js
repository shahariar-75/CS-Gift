/**
 * Small timing and pointer variations so a signup does not look like one fixed script.
 * The final characters typed are always the real value. A rare wrong key is deleted.
 */

import { rand, sleep } from './util.js';

function viewport(page) {
  return page.viewportSize() || { width: 1280, height: 800 };
}

/** Move through a nearby point first, then to the target. */
export async function humanMove(page, x, y) {
  const vp = viewport(page);
  const clamp = (n, max) => Math.min(Math.max(4, n), Math.max(8, max - 4));
  const tx = clamp(x, vp.width);
  const ty = clamp(y, vp.height);
  const mx = clamp(tx + (Math.random() - 0.5) * 220, vp.width);
  const my = clamp(ty + (Math.random() - 0.5) * 140, vp.height);
  await page.mouse.move(mx, my, { steps: rand(5, 12) }).catch(() => {});
  await sleep(rand(40, 140));
  await page.mouse.move(tx, ty, { steps: rand(7, 16) }).catch(() => {});
  await sleep(rand(50, 180));
}

/** Hover a random spot inside an element, then pause as if reading the label. */
export async function hoverLocator(page, loc) {
  await loc.scrollIntoViewIfNeeded().catch(() => {});
  const box = await loc.boundingBox().catch(() => null);
  if (!box) return null;
  const rel = {
    x: box.width * (0.28 + Math.random() * 0.44),
    y: box.height * (0.3 + Math.random() * 0.4),
  };
  await humanMove(page, box.x + rel.x, box.y + rel.y);
  await sleep(rand(120, 420));
  return rel;
}

/** Sometimes drift the pointer, and on a plain page nudge the scroll. */
export async function maybeWander(page) {
  if (!page || Math.random() > 0.4) return;
  const vp = viewport(page);
  await humanMove(page, rand(60, Math.max(80, vp.width - 60)), rand(80, Math.max(100, vp.height - 80)));
  const onMap = await page.locator('.gm-style').first().isVisible().catch(() => false);
  if (!onMap && Math.random() < 0.35) {
    await page.mouse.wheel(0, rand(30, 160)).catch(() => {});
    await sleep(rand(180, 500));
    await page.mouse.wheel(0, -rand(20, 120)).catch(() => {});
  }
}

export async function pauseBetweenSteps(page) {
  const longThink = Math.random() < 0.16;
  await sleep(longThink ? rand(1600, 3800) : rand(550, 1700));
  await maybeWander(page);
}

export async function pauseAfterLoad(page) {
  await sleep(rand(700, 2200));
  if (Math.random() < 0.3) await maybeWander(page);
}

/**
 * Type one character at a time with uneven gaps.
 * exact: true never inserts a wrong key (dates, email, address, SSN, codes).
 */
export async function typeLikeHuman(loc, text, { exact = false, timeout = 4500 } = {}) {
  const value = String(text ?? '');
  await loc.fill('', { timeout });
  await sleep(rand(140, 420));
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    const letter = /[a-z]/i.test(ch);
    if (!exact && letter && Math.random() < 0.04) {
      const bump = Math.random() < 0.5 ? 1 : -1;
      const wrong = String.fromCharCode(ch.charCodeAt(0) + bump);
      if (/[a-z]/i.test(wrong)) {
        await loc.pressSequentially(wrong, { delay: rand(40, 110), timeout });
        await sleep(rand(160, 480));
        await loc.press('Backspace', { timeout });
        await sleep(rand(90, 240));
      }
    }
    let gap = rand(48, 155);
    if (ch === ' ' || ch === ',' || ch === '@' || ch === '.' || ch === '-') gap += rand(90, 280);
    if (i === 0) gap += rand(80, 260);
    if (Math.random() < 0.09) gap += rand(200, 700);
    await loc.pressSequentially(ch, { delay: gap, timeout });
  }
  await sleep(rand(160, 520));
}
