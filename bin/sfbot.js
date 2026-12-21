#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';

const HELP = `
sfbot: record a signup flow by hand, then replay it

  sfbot dashboard [--port 3847]                Local control panel (mobile-friendly) at http://localhost:3847
  sfbot setup                                  Download Chromium (only needed if Google Chrome isn't installed)
  sfbot record <url> [--name creditstrong]     Open the site with a Start/Stop recorder toolbar
  sfbot build <recording.json> [--name x]      Turn a recording into flows/<name>.flow.json + testdata/<name>.json (+ .secrets.enc)
        [--force]                              Overwrite existing testdata/<name>.json and .secrets.enc
  sfbot run <flow.json> --data <data.json>     Replay the flow (stops before the final submit by default)
        [--submit] [--headless] [--timeout 20000] [--secrets <file.secrets.enc>]
        [--ix-profile-id <n>]                  ixBrowser profile (or set SFBOT_IX_PROFILE_ID)
  Browser: ixBrowser (127.0.0.1:53200) or MostLogin (127.0.0.1:30898, SFBOT_BROWSER=mostlogin). No standalone Chrome.
  sfbot secrets view <file.secrets.enc>        Show decrypted sensitive values
  sfbot secrets set <file.secrets.enc> key=value [key=value ...]   Add/change values (creates the file if missing)

Sensitive values (passwords, SSN, DOB, card/bank numbers) are stored AES-256 encrypted.
Set SFBOT_KEY to your passphrase to skip the prompt.

Files are read/written relative to the current folder.
`;

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: 'string' },
    data: { type: 'string' },
    secrets: { type: 'string' },
    force: { type: 'boolean', default: false },
    submit: { type: 'boolean', default: false },
    headless: { type: 'boolean', default: false },
    timeout: { type: 'string' },
    port: { type: 'string' },
    host: { type: 'string' },
    'ix-profile-id': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

const [cmd, arg] = positionals;

async function main() {
  const { loadDotEnv } = await import('../src/firstmail.js');
  loadDotEnv();
  if (String(process.env.SFBOT_BROWSER || '').toLowerCase() === 'chrome') {
    delete process.env.SFBOT_BROWSER;
    console.warn('sfbot: SFBOT_BROWSER=chrome is ignored. Use ixBrowser or MostLogin.');
  }
  if (!cmd || o.help) return console.log(HELP);

  if (cmd === 'dashboard') {
    const { startDashboard } = await import('../src/dashboard.js');
    startDashboard({
      port: o.port ? Number(o.port) : 3847,
      host: o.host || process.env.SFBOT_HOST || '0.0.0.0',
    });
    return;
  }

  if (cmd === 'setup') {
    const require = createRequire(import.meta.url);
    const cli = path.join(path.dirname(require.resolve('playwright/package.json')), 'cli.js');
    const r = spawnSync(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }

  if (cmd === 'record') {
    if (!arg) throw new Error('Usage: sfbot record <url> [--name site]');
    const { record } = await import('../src/recorder.js');
    const name = o.name || new URL(arg).hostname.replace(/^www\./, '').split('.')[0];
    const file = await record({ url: arg, name, profileId: o['ix-profile-id'] ? Number(o['ix-profile-id']) : undefined });
    console.log(`Next: sfbot build "${path.relative(process.cwd(), file)}" --name ${name}`);
    return;
  }

  if (cmd === 'build') {
    if (!arg || !fs.existsSync(arg)) throw new Error('Usage: sfbot build <recording.json> [--name site]');
    const { buildFlowFiles } = await import('../src/build-flow.js');
    const { flowFile, dataFile, secretsFile, kept, flow, data, secretData } = await buildFlowFiles(arg, { name: o.name, force: o.force });
    console.log(`Flow: ${flowFile}  (${flow.steps.length} steps)`);
    console.log(`Test data: ${dataFile}`);
    if (secretsFile) console.log(`Encrypted sensitive values: ${secretsFile}  (${Object.keys(secretData).join(', ')})`);
    for (const k of kept) console.log(`Kept existing ${k} (use --force to overwrite)`);
    console.log(`Variables: ${Object.keys(data).join(', ') || '(none)'}`);
    const fin = flow.steps.find((s) => s.final);
    if (fin) console.log(`Final step (skipped unless --submit): ${fin.target.desc}`);
    console.log(`\nNext:\n  sfbot run "${path.relative(process.cwd(), flowFile)}" --data "${path.relative(process.cwd(), dataFile)}"`);
    return;
  }

  if (cmd === 'secrets') {
    const [, sub, file, ...pairs] = positionals;
    const vault = await import('../src/vault.js');
    if (sub === 'view' && file) {
      console.log(JSON.stringify(await vault.loadSecrets(file), null, 2));
      return;
    }
    if (sub === 'set' && file && pairs.length) {
      const cur = fs.existsSync(file) ? await vault.loadSecrets(file) : {};
      for (const p of pairs) {
        const i = p.indexOf('=');
        if (i < 1) throw new Error(`Expected key=value, got "${p}"`);
        cur[p.slice(0, i)] = p.slice(i + 1);
      }
      await vault.saveSecrets(file, cur, { confirm: !fs.existsSync(file) });
      console.log(`Updated ${file}: ${Object.keys(cur).join(', ')}`);
      return;
    }
    throw new Error('Usage: sfbot secrets view <file> | sfbot secrets set <file> key=value ...');
  }

  if (cmd === 'run') {
    if (!arg || !fs.existsSync(arg)) throw new Error('Usage: sfbot run <flow.json> --data <data.json>');
    const { run } = await import('../src/runner.js');
    if (o['ix-profile-id']) process.env.SFBOT_IX_PROFILE_ID = String(o['ix-profile-id']);
    const s = await run({
      flowPath: arg,
      dataPath: o.data,
      secretsPath: o.secrets,
      submit: o.submit,
      headless: o.headless,
      stepTimeout: o.timeout ? Number(o.timeout) : undefined,
      browser: process.env.SFBOT_BROWSER,
    });
    process.exit(s.outcome === 'failure' || s.results.some((r) => r.status === 'failed') ? 1 : 0);
  }

  console.log(HELP);
  process.exit(1);
}

main().catch((e) => {
  console.error('Error:', e.message);
  process.exit(1);
});
