// Smoke test: record a local form via the toolbar (driven by Playwright), build a flow, replay it headless.
process.env.SFBOT_BROWSER = process.env.SFBOT_BROWSER || 'chrome';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { record } from '../src/recorder.js';
import { buildFlowFiles } from '../src/build-flow.js';
import { run } from '../src/runner.js';

process.env.SFBOT_KEY = 'smoke-test-passphrase';
const html = (body) => `<!doctype html><html><body>${body}</body></html>`;
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  if (req.url.startsWith('/step2')) {
    return res.end(html(`<h1>Step 2</h1><form method="post" action="/done"><label>SSN <input name="ssn"></label>
      <label><input type="checkbox" name="agree"> I agree</label><button>Create account</button></form>`));
  }
  if (req.url.startsWith('/done')) return res.end(html('<h1>Welcome!</h1>'));
  res.end(html(`<h1>Sign up</h1><form method="post" action="/step2">
    <label for="em">Email</label><input id="em" type="email" name="email" autocomplete="email">
    <input name="fname" placeholder="First name">
    <select name="state"><option value="">--</option><option value="NY">New York</option><option value="TX">Texas</option></select>
    <label>Password <input type="password" name="password"></label>
    <label>Mobile Phone <input name="phone" autocomplete="tel"></label>
    <button type="submit">Continue</button></form>`));
});
await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;
const tmp = path.resolve('test/.out');
fs.rmSync(tmp, { recursive: true, force: true });

const recFile = await record({
  url: base + '/',
  name: 'smoke',
  outDir: path.join(tmp, 'recordings'),
  headless: true,
  onReady: async (page) => {
    await page.locator('sfbot-toolbar').locator('button.start').click();
    await page.getByLabel('Email').fill('a@b.co');
    await page.getByPlaceholder('First name').fill('Ann');
    await page.locator('select').selectOption('TX');
    await page.getByLabel('Password').fill('Pa55w0rd!xyz');
    // Set like browser autofill: value is visible, but no input/change event is fired.
    await page.locator('[name=phone]').evaluate((el) => {
      el.value = '5551112222';
    });
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.waitForURL(/step2/);
    await page.getByLabel('SSN').fill('123');
    await page.getByLabel('I agree').check();
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.waitForURL(/done/);
    await page.waitForTimeout(500);
    await page.locator('sfbot-toolbar').locator('button.stop').click();
  },
});

const rec = JSON.parse(fs.readFileSync(recFile, 'utf8'));
console.log('recorded types:', rec.steps.map((s) => s.type).join(','));
const phone = rec.steps.find((s) => s.type === 'fill' && s.target?.attrs?.name === 'phone');
if (!phone || phone.value !== '5551112222') throw new Error('autofilled phone should be captured on the next click');
const pw = rec.steps.find((s) => s.type === 'fill' && s.target.inputType === 'password');
if (!pw || pw.value !== null || !pw.secret) throw new Error('password should be split out of recording.json');
if (fs.readFileSync(recFile, 'utf8').includes('Pa55w0rd!xyz')) throw new Error('plaintext password leaked into recording.json');
const recSecrets = path.join(path.dirname(recFile), 'recording.secrets.enc');
if (!fs.existsSync(recSecrets) || fs.readFileSync(recSecrets, 'utf8').includes('Pa55w0rd')) throw new Error('secrets file missing or not encrypted');

const { flowFile, dataFile, secretsFile, data, secretData } = await buildFlowFiles(recFile, {
  flowsDir: path.join(tmp, 'flows'),
  dataDir: path.join(tmp, 'testdata'),
});
console.log('data vars:', data, 'secret vars:', Object.keys(secretData));
if (secretData.password !== 'Pa55w0rd!xyz' || secretData.ssn !== '123') throw new Error('secrets not carried into test data');
const filled = { ...data, email: 'x+{{ts}}@b.co' };
fs.writeFileSync(dataFile, JSON.stringify(filled));
console.log('secrets file:', secretsFile);

const s = await run({ flowPath: flowFile, dataPath: dataFile, submit: true, headless: true, reportsDir: path.join(tmp, 'reports') });
server.close();
const bad = s.results.filter((r) => r.status.startsWith('failed') || r.status === 'manual');
if (bad.length || !s.finalUrl.includes('/done')) {
  console.error(s.results);
  throw new Error('replay failed');
}
console.log('SMOKE OK →', s.finalUrl);
