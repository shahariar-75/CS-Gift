import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(root, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

const { ixApiReachable } = await import('../src/ixbrowser.js');
const { validateSignupRow, DEFAULT_COLUMNS } = await import('../src/sheetstore.js');
const { parseProxyString } = await import('../src/proxy.js');
const { getFirstmailApiKey } = await import('../src/firstmail.js');

const flow = path.join(root, 'flows', 'creditstrong.flow.json');
let ok = true;
const say = (good, msg) => {
  console.log((good ? '✔' : '✖'), msg);
  if (!good) ok = false;
};

say(fs.existsSync(flow), 'flows/creditstrong.flow.json');
say(await ixApiReachable(), 'ixBrowser Local API reachable');
try {
  getFirstmailApiKey();
  say(true, 'FIRSTMAIL_API_KEY set');
} catch {
  say(false, 'FIRSTMAIL_API_KEY set');
}

const px = parseProxyString('192.0.2.10:9000:demo_user:demo_pass');
say(px?.proxy_ip === '192.0.2.10' && px?.proxy_port === '9000' && px?.proxy_user === 'demo_user', 'proxy host:port:user:pass parsing');

console.log('\nExpected sheet columns:', DEFAULT_COLUMNS.join(', '));

const sheetPath = path.join(root, 'sheets', 'accounts-info.json');
if (fs.existsSync(sheetPath)) {
  const sheet = JSON.parse(fs.readFileSync(sheetPath, 'utf8'));
  const missing = DEFAULT_COLUMNS.filter((c) => !sheet.columns.includes(c));
  say(missing.length === 0, `accounts-info columns${missing.length ? ' (add: ' + missing.join(', ') + ')' : ''}`);
} else {
  say(false, 'sheets/accounts-info.json exists');
}

if (ok) console.log('\nReady for a dry-run (pick a filled row, ixBrowser + Firstmail running).');
else console.log('\nFix the ✖ items above before testing.');
process.exit(ok ? 0 : 1);