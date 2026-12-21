import { rand, sleep } from './util.js';
import { hoverLocator, humanMove } from './human.js';

/** Maintenance is a bad profile. USPS rejection means this account cannot be used. */
export async function throwIfBlockedPage(page) {
  let url = '';
  let text = '';
  try {
    url = page.url() || '';
  } catch {
    /* detached */
  }
  try {
    text = await page.locator('body').innerText({ timeout: 1500 });
  } catch {
    /* still loading */
  }
  const blob = `${url}\n${text}`.toLowerCase().replace(/[\u2018\u2019\u02bc`]/g, "'");
  let code = '';
  let message = '';
  if (
    /\/maintenance(\/|$|\?|#)/i.test(url) ||
    url.toLowerCase().includes('/maintenance') ||
    blob.includes('temporarily down for maintenance') ||
    blob.includes("we'll be right back")
  ) {
    code = 'MAINTENANCE';
    message = 'Credit Strong maintenance page (bad browser profile)';
  } else if (blob.includes('residents of vt and wi')) {
    code = 'STATE_INELIGIBLE';
    message = 'Residents of Vermont and Wisconsin are not eligible for a Credit Strong account';
  } else if (
    blob.includes('not registered with the united states postal service') ||
    blob.includes('not located in the united states') ||
    blob.includes('this address is not registered')
  ) {
    code = 'ADDRESS_REJECTED';
    message = 'Address is not registered with the United States Postal Service';
  } else if (
    blob.includes('ssn is already in our system') ||
    blob.includes('this ssn is already') ||
    blob.includes('already in our system')
  ) {
    code = 'SSN_IN_USE';
    message = 'This SSN is already in the Credit Strong system';
  } else if (
    blob.includes('already have an account') ||
    blob.includes('log in to continue')
  ) {
    code = 'ACCOUNT_EXISTS';
    message = 'This email already has a Credit Strong account';
  }
  if (!code) return;
  const err = new Error(message);
  err.code = code;
  err.pageUrl = url;
  throw err;
}

const STATE_NAME = {
  AL: 'alabama', AK: 'alaska', AZ: 'arizona', AR: 'arkansas', CA: 'california', CO: 'colorado',
  CT: 'connecticut', DE: 'delaware', FL: 'florida', GA: 'georgia', HI: 'hawaii', ID: 'idaho',
  IL: 'illinois', IN: 'indiana', IA: 'iowa', KS: 'kansas', KY: 'kentucky', LA: 'louisiana',
  ME: 'maine', MD: 'maryland', MA: 'massachusetts', MI: 'michigan', MN: 'minnesota', MS: 'mississippi',
  MO: 'missouri', MT: 'montana', NE: 'nebraska', NV: 'nevada', NH: 'new hampshire', NJ: 'new jersey',
  NM: 'new mexico', NY: 'new york', NC: 'north carolina', ND: 'north dakota', OH: 'ohio', OK: 'oklahoma',
  OR: 'oregon', PA: 'pennsylvania', RI: 'rhode island', SC: 'south carolina', SD: 'south dakota',
  TN: 'tennessee', TX: 'texas', UT: 'utah', VT: 'vermont', VA: 'virginia', WA: 'washington',
  WV: 'west virginia', WI: 'wisconsin', WY: 'wyoming', DC: 'district of columbia',
};

/**
 * What gets typed into the street box so Google suggests the right place.
 * Example: "1138 Center St Apt 4, Riverside, CA 92507"
 */
export function formatAddressQuery(data) {
  let street = String(data?.addressLine1 || '').trim().replace(/\s+/g, ' ');
  const city = String(data?.city || '').trim().replace(/\s+/g, ' ');
  const state = String(data?.state || '').trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);
  const zip = String(data?.zip || '').replace(/\D/g, '').slice(0, 5);
  const cityNice = city.toLowerCase().replace(/\b([a-z])/g, (ch) => ch.toUpperCase());
  if (cityNice && !street.toLowerCase().includes(city.toLowerCase())) {
    street = street ? `${street}, ${cityNice}` : cityNice;
  }
  const hasState = state && new RegExp(`\\b${state}\\b`, 'i').test(street);
  if (state && !hasState) street = street ? `${street}, ${state}` : state;
  if (zip && !street.includes(zip)) street = `${street} ${zip}`.trim();
  return street;
}

function suggestionMatches(text, city, state) {
  const t = String(text || '').toLowerCase().replace(/\s+/g, ' ');
  const cityOk = city && t.includes(city.toLowerCase());
  const abbr = state.toLowerCase();
  const stateOk =
    new RegExp(`\\b${abbr}\\b`).test(t) || (STATE_NAME[state] && t.includes(STATE_NAME[state]));
  return !!(cityOk && stateOk);
}

/** Read visible Google Places rows (Credit Strong address autocomplete). */
async function visibleSuggestions(page) {
  const containers = page.locator('.pac-container');
  const cn = await containers.count();
  const rows = [];
  for (let c = 0; c < cn; c++) {
    const box = containers.nth(c);
    if (!(await box.isVisible().catch(() => false))) continue;
    const items = box.locator('.pac-item');
    const n = await items.count();
    for (let i = 0; i < n; i++) {
      const item = items.nth(i);
      const text = (await item.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      if (text) rows.push({ text, item });
    }
  }
  return rows;
}

async function dropdownOpen(page) {
  const rows = await visibleSuggestions(page);
  return rows.length > 0;
}

async function highlightedIndex(page) {
  return page
    .evaluate(() => {
      const items = [...document.querySelectorAll('.pac-container .pac-item')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      return items.findIndex(
        (el) => el.classList.contains('pac-item-selected') || el.getAttribute('aria-selected') === 'true'
      );
    })
    .catch(() => -1);
}

/** Real click on the Places row. Keyboard is the backup if the list stays open. */
async function chooseSuggestion(page, input, hit, index) {
  const box = await hit.item.boundingBox().catch(() => null);
  if (box) {
    const x = box.x + box.width * (0.25 + Math.random() * 0.5);
    const y = box.y + box.height * (0.35 + Math.random() * 0.3);
    await humanMove(page, x, y);
    await sleep(rand(280, 900));
    await page.mouse.click(x, y);
    await sleep(rand(350, 800));
  }
  if (!(await dropdownOpen(page))) return true;

  await hit.item.click({ force: true, timeout: 3000 }).catch(() => {});
  await sleep(450);
  if (!(await dropdownOpen(page))) return true;

  await input.focus().catch(() => {});
  let selected = await highlightedIndex(page);
  const steps = selected < 0 ? index + 1 : index - selected;
  const key = steps >= 0 ? 'ArrowDown' : 'ArrowUp';
  for (let i = 0; i < Math.abs(steps); i++) await input.press(key);
  await input.press('Enter');
  await sleep(450);
  return !(await dropdownOpen(page));
}

/**
 * Choose the suggestion whose city and state match the sheet.
 * Does not return until that row is actually selected, or no matching row appears.
 */
export async function pickAddressSuggestion(page, input, data) {
  const city = String(data?.city || '').trim();
  const state = String(data?.state || '').trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);
  if (!city || !state || !input) return null;

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const rows = await visibleSuggestions(page);
    const index = rows.findIndex((row) => suggestionMatches(row.text, city, state));
    if (index >= 0) {
      const hit = rows[index];
      console.log(`   Clicking address suggestion: ${hit.text}`);
      const chosen = await chooseSuggestion(page, input, hit, index);
      if (chosen) return hit.text;
    }
    await sleep(400);
  }
  await input.press('Escape').catch(() => {});
  return null;
}

/**
 * Address confirmation shows a map after Google accepts the place.
 * Wait for that screen, then click Next. A slow network just delays the screen;
 * the click happens when the map is visible, not after a fixed pause.
 */
export async function clickAddressNext(page) {
  console.log('   Waiting for the address confirmation screen (map) before clicking Next…');
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    await throwIfBlockedPage(page);
    const ready = await addressConfirmationVisible(page);
    if (!ready) {
      await sleep(500);
      continue;
    }
    console.log('   Address confirmation screen is up. Clicking Next.');
    await sleep(rand(700, 1800));
    const urlBefore = page.url();
    const clicked = await clickVisibleButton(page, {
      testIds: ['sign-up-address.button.next'],
      names: ['Next'],
      css: ['button#next'],
      timeoutMs: 4000,
      dismissOverlay: false,
    });
    if (!clicked) {
      await sleep(500);
      continue;
    }
    const left = await page
      .waitForURL((u) => u.href !== urlBefore, { timeout: 20000, waitUntil: 'domcontentloaded' })
      .then(() => true)
      .catch(() => false);
    if (left) return true;
    await sleep(500);
  }
  return false;
}

async function addressConfirmationVisible(page) {
  return page
    .evaluate(() => {
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 40 && r.height > 40 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const map = [...document.querySelectorAll('.gm-style, img, iframe, canvas')].find((el) => {
        const src = (el.getAttribute('src') || '') + (el.className || '');
        const looksMap = /maps\.google|maps\.googleapis|gm-style|staticmap|google\.com\/maps/i.test(src) || el.classList?.contains('gm-style');
        return looksMap && visible(el);
      });
      const input = document.querySelector('#address, [data-testid="sign-up-address.input.street-address"]');
      const value = input && 'value' in input ? String(input.value) : '';
      const acceptedByGoogle = /,\s*usa\s*$/i.test(value.trim());
      return !!(map || acceptedByGoogle);
    })
    .catch(() => false);
}

/**
 * Real mouse click on Confirm. Does not count as done until Verify Info is gone.
 * Escape is not pressed — that was dismissing the screen before the click landed.
 */
export async function clickConfirm(page) {
  console.log('   Clicking Confirm and waiting until that screen is gone.');
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await throwIfBlockedPage(page);
    if (!/\/VerifyInfo/i.test(page.url())) {
      console.log(`   Confirm screen is gone. Now ${page.url()}`);
      return true;
    }
    const btn = page.getByTestId('verify-info.button.confirm');
    const ready = (await btn.isVisible().catch(() => false)) && (await btn.isEnabled().catch(() => false));
    if (ready) {
      await hoverLocator(page, btn);
      await sleep(rand(350, 900));
      const box = await btn.boundingBox().catch(() => null);
      if (box) {
        await page.mouse.click(box.x + box.width * (0.35 + Math.random() * 0.3), box.y + box.height * (0.4 + Math.random() * 0.2));
      } else {
        await btn.click({ timeout: 5000 }).catch(() => {});
      }
      console.log('   Clicked Confirm.');
    }
    const left = await page
      .waitForURL((u) => !/\/VerifyInfo/i.test(u.href), { timeout: 8000, waitUntil: 'domcontentloaded' })
      .then(() => true)
      .catch(() => false);
    if (left) {
      console.log(`   Confirm accepted. Now ${page.url()}`);
      return true;
    }
  }
  console.log('   Confirm did not leave the Verify Info screen.');
  return false;
}

/** Click a visible enabled button by test id, css, or accessible name. */
export async function clickVisibleButton(page, { testIds = [], names = [], css = [], timeoutMs = 20000, dismissOverlay = true } = {}) {
  if (dismissOverlay) await page.keyboard.press('Escape').catch(() => {});
  const deadline = Date.now() + timeoutMs;
  const candidates = () => [
    ...testIds.map((id) => page.getByTestId(id)),
    ...css.map((sel) => page.locator(sel)),
    ...names.map((name) => page.getByRole('button', { name, exact: true })),
  ];
  while (Date.now() < deadline) {
    for (const loc of candidates()) {
      const n = await loc.count().catch(() => 0);
      for (let i = 0; i < Math.min(n, 8); i++) {
        const b = loc.nth(i);
        if (!(await b.isVisible().catch(() => false))) continue;
        if (!(await b.isEnabled().catch(() => false))) continue;
        await hoverLocator(page, b);
        const clicked = await b
          .evaluate((el) => {
            if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
            el.click();
            return true;
          })
          .catch(() => false);
        if (clicked) return true;
      }
    }
    await sleep(400);
  }
  return false;
}

/** Optional Credit Strong address fields (when not filled by autocomplete). */

const FIELDS = [
  {
    key: 'city',
    testIds: ['sign-up-address.input.city', 'sign-up-address.input.city-name'],
  },
  {
    key: 'state',
    testIds: ['sign-up-address.input.state', 'sign-up-address.select.state'],
    kind: 'select',
  },
  {
    key: 'zip',
    testIds: [
      'sign-up-address.input.zip',
      'sign-up-address.input.zip-code',
      'sign-up-address.input.postal-code',
    ],
  },
];

export async function fillOptionalAddressFields(page, data, { fillLikeHuman }) {
  if (!data || typeof data !== 'object') return [];
  const filled = [];
  for (const f of FIELDS) {
    let val = String(data[f.key] ?? '').trim();
    if (!val) continue;
    if (f.key === 'state') val = val.toUpperCase().slice(0, 2);
    if (f.key === 'zip') val = val.replace(/\D/g, '').slice(0, 10);

    for (const testId of f.testIds) {
      const loc = page.getByTestId(testId);
      if ((await loc.count()) === 0) continue;
      const el = loc.first();
      if (!(await el.isVisible().catch(() => false))) continue;
      if (f.kind === 'select') {
        await el.selectOption(val).catch(() => el.selectOption({ label: val }));
      } else {
        await fillLikeHuman(el, val);
      }
      filled.push(f.key);
      break;
    }
  }
  return filled;
}