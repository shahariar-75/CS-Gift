// Encrypted storage for sensitive values (passwords, SSN, DOB, card/bank numbers).
// AES-256-GCM with a key derived from your passphrase via scrypt.
// Passphrase comes from the SFBOT_KEY environment variable, or is asked once per command (hidden input).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

let cached = null;

function askHidden(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => {
      if (!rl.muted) rl.output.write(s);
    };
    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
    rl.muted = true;
  });
}

export async function getPassphrase({ confirm = false, purpose = '' } = {}) {
  if (cached) return cached;
  if (process.env.SFBOT_KEY) return (cached = process.env.SFBOT_KEY);
  for (;;) {
    const p = await askHidden(`Vault passphrase${purpose ? ` (${purpose})` : ''}: `);
    if (!p) {
      console.log('Passphrase cannot be empty.');
      continue;
    }
    if (confirm && (await askHidden('Repeat passphrase: ')) !== p) {
      console.log('Passphrases did not match, try again.');
      continue;
    }
    return (cached = p);
  }
}

export function encryptTo(file, obj, pass) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(pass, salt, 32);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  const out = {
    sfbotVault: 1,
    alg: 'aes-256-gcm',
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: c.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
}

export function decryptFrom(file, pass) {
  const v = JSON.parse(fs.readFileSync(file, 'utf8'));
  const key = crypto.scryptSync(pass, Buffer.from(v.salt, 'base64'), 32);
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(v.iv, 'base64'));
  d.setAuthTag(Buffer.from(v.tag, 'base64'));
  const plain = Buffer.concat([d.update(Buffer.from(v.data, 'base64')), d.final()]);
  return JSON.parse(plain.toString('utf8'));
}

export async function loadSecrets(file) {
  for (let attempt = 1; ; attempt++) {
    const pass = await getPassphrase({ purpose: path.basename(file) });
    try {
      return decryptFrom(file, pass);
    } catch {
      cached = null;
      if (process.env.SFBOT_KEY || attempt >= 3) throw new Error(`Wrong passphrase (or corrupted file): ${file}`);
      console.log('Wrong passphrase, try again.');
    }
  }
}

export async function saveSecrets(file, obj, { confirm = false } = {}) {
  const pass = await getPassphrase({ confirm });
  encryptTo(file, obj, pass);
}
