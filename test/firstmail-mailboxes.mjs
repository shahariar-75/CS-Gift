/**
 * Local FirstMail inbox check (one line per mailbox: email:password).
 * File: test/mailboxes.local.txt (gitignored). API key: .env FIRSTMAIL_API_KEY
 */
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

const listFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mailboxes.local.txt');
if (!fs.existsSync(listFile)) {
  console.error('Missing test/mailboxes.local.txt (email:password per line)');
  process.exit(1);
}

const { fetchLatestMessage, fetchUnreadMessages, extractVerification, mailboxCredentials } = await import(
  '../src/firstmail.js'
);

const accounts = fs
  .readFileSync(listFile, 'utf8')
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith('#'))
  .map((line) => {
    const i = line.indexOf(':');
    return { email: line.slice(0, i), password: line.slice(i + 1) };
  });

for (const row of accounts) {
  const { email, password } = mailboxCredentials({ email: row.email, emailPassword: row.password });
  console.log('\n---', email, '---');
  try {
    const unread = await fetchUnreadMessages({ email, password });
    console.log('unread:', unread.length);
    const latest = await fetchLatestMessage({ email, password });
    if (!latest) {
      console.log('latest: (inbox empty)');
      continue;
    }
    console.log('latest subject:', latest.subject || '(empty)');
    console.log('latest from:', latest.from || '(empty)');
    console.log('latest date:', latest.date?.toISOString?.() ?? latest.date);
    const preview = (latest.body_text || latest.body_html || '').replace(/\s+/g, ' ').slice(0, 120);
    console.log('preview:', preview || '(empty body)');
    const v = extractVerification(latest);
    if (v) console.log('extracted:', { code: v.code, link: v.link ? v.link.slice(0, 80) + '…' : null });
  } catch (err) {
    console.log('ERROR:', err.message);
  }
}