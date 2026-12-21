import fs from 'node:fs';
import path from 'node:path';
import { resolveAppPath, resolveDataPath } from './paths.js';
import { camel, readJson, writeJson, ensureDir } from './util.js';
import { loadSecrets, saveSecrets } from './vault.js';

const OTP = /otp|one.?time|verification.?code|verify.?code|sms.?code|security.?code|\bcode\b/i;

const VAR_ALIASES = [
  [/email/i, 'email'],
  [/given.?name|first.?name|fname/i, 'firstName'],
  [/family.?name|last.?name|lname|surname/i, 'lastName'],
  [/^(tel|phone)|phone|mobile/i, 'phone'],
  [/new.?password|^password$|current.?password/i, 'password'],
  [/email.?password|mailbox.?password|mail.?password|firstmail/i, 'emailPassword'],
  [/confirm.?pass|password.?confirm|repeat.?pass/i, 'passwordConfirm'],
  [/ssn|social|x{3}[^a-z0-9]*x{2}[^a-z0-9]*x{4}/i, 'ssn'],
  [/bday|birth|dob/i, 'dateOfBirth'],
  [/address.?line1|street|address1|^address$/i, 'addressLine1'],
  [/address.?line2|address2|apt|suite/i, 'addressLine2'],
  [/postal|zip/i, 'zip'],
  [/address.?level2|city/i, 'city'],
  [/address.?level1|state|region|province/i, 'state'],
];

function varNameFor(target) {
  const key = target.fieldKey || target.attrs?.name || target.desc;
  for (const [re, name] of VAR_ALIASES) if (re.test(key)) return name;
  return camel(key);
}

const slimTarget = (t) => ({
  desc: t.desc,
  tag: t.tag,
  inputType: t.inputType,
  selectors: t.selectors,
  rect: t.rect,
  style: t.style,
});

const CLICKABLE = new Set(['button', 'a', 'summary']);
const CLICK_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'option', 'checkbox', 'radio', 'switch']);

function keepClick(target = {}) {
  if (CLICKABLE.has(target.tag)) return true;
  if (CLICK_ROLES.has(target.role)) return true;
  return target.tag === 'input' && ['button', 'submit', 'reset', 'image'].includes(target.inputType);
}

function clickSig(step) {
  const testid = step.target?.selectors?.find((s) => s.by === 'testid')?.value;
  return `${step.pageUrl || ''}|${testid || step.target?.fieldKey || step.target?.desc || ''}`;
}

const isAdvance = (step) => step.type === 'click' && /^(next|confirm|continue|submit|sign up|create account)$/i.test(step.target?.text || '');

// Pages where the last recording showed a filled control but no fill event (masked date/phone, autofill).
const GAP_PAGES = [
  { path: /\/DoB(\/|$|\?)/i, fieldKey: 'bday', desc: 'Date of Birth', label: 'Date of Birth', sensitive: true, css: 'input[autocomplete="bday"]' },
  { path: /MobilePhone/i, fieldKey: 'tel', desc: 'Mobile Phone', label: 'Mobile Phone', sensitive: true, css: 'input[type="tel"], input[autocomplete="tel"]' },
];

function gapFill(gap, pageUrl) {
  return {
    id: `gap-${gap.fieldKey}`,
    type: 'fill',
    value: '',
    synthetic: true,
    pageUrl,
    target: {
      desc: gap.desc,
      tag: 'input',
      inputType: 'text',
      fieldKey: gap.fieldKey,
      sensitive: !!gap.sensitive,
      selectors: [
        { by: 'label', value: gap.label },
        { by: 'css', value: gap.css },
      ],
    },
  };
}

/**
 * Drop clicks that hit a form/container instead of a control, drop a repeated click of the same
 * control, and insert a fill for a page whose value was visible but never recorded.
 */
/** Drop steps recorded only on a failure branch (trouble / verification failed pages). */
export function trimFailureTail(steps) {
  const markers = [/TroubleVerifying/i, /VerificationFailed/i];
  for (const re of markers) {
    const i = steps.findIndex((s) => (s.type === 'navigated' || s.type === 'end') && re.test(s.url || ''));
    if (i > 0) return steps.slice(0, i);
  }
  return steps;
}

export function prepareSteps(steps) {
  const out = [];
  let page = '';
  let fillsOnPage = 0;
  for (const s of steps) {
    if (s.type === 'goto' || s.type === 'navigated') {
      page = s.url || page;
      fillsOnPage = 0;
      out.push(s);
      continue;
    }
    if (s.type === 'end' || s.type === 'batch') continue;
    if (s.type === 'click' && !keepClick(s.target)) continue;
    if (s.type === 'click') {
      const prev = [...out].reverse().find((x) => x.type === 'click' || x.type === 'navigated' || x.type === 'goto');
      if (prev?.type === 'click' && clickSig(prev) === clickSig(s)) continue;
    }
    const here = s.pageUrl || page;
    if (s.type === 'click' && isAdvance(s) && fillsOnPage === 0) {
      const gap = GAP_PAGES.find((g) => g.path.test(here));
      if (gap && !out.some((x) => x.synthetic && x.target?.fieldKey === gap.fieldKey && x.pageUrl === here)) {
        out.push(gapFill(gap, here));
      }
    }
    if (s.type === 'fill' || s.type === 'select') fillsOnPage++;
    out.push(s);
  }
  return out;
}

/** Turn a raw recording into a clean, parameterised flow + test data (plain) + secretData (sensitive). */
export function buildFlow(recording, { name, secrets = {}, outcomes = null } = {}) {
  const steps = [];
  const data = {};
  const secretData = {};
  const used = new Map(); // fieldKey -> var name

  const varFor = (s) => {
    const identity = `${s.frameUrl || ''}|${s.target.fieldKey || s.target.desc}`;
    let v = used.get(identity);
    if (!v) {
      v = varNameFor(s.target);
      let i = 2;
      const taken = new Set(used.values());
      while (taken.has(v)) v = `${varNameFor(s.target)}${i++}`;
      used.set(identity, v);
    }
    return v;
  };
  const setValue = (v, s) => {
    if (s.target.sensitive || v === 'emailPassword') {
      data[v] = '';
      if (secrets[s.id] !== undefined) secretData[v] = secrets[s.id];
    } else {
      data[v] = s.value ?? '';
    }
  };

  for (const s of prepareSteps(trimFailureTail(recording.steps))) {
    const base = { from: s.id };
    if (s.frameUrl) base.frameUrl = s.frameUrl;
    if (s.pageIndex) base.pageIndex = s.pageIndex;

    switch (s.type) {
      case 'goto':
        steps.push({ ...base, type: 'goto', url: s.url });
        break;
      case 'navigated': {
        const prev = steps[steps.length - 1];
        if (prev && (prev.type === 'goto' || prev.type === 'waitForUrl') && prev.url === s.url) break;
        if (prev && prev.type === 'waitForUrl') prev.url = s.url; // collapse redirect chains
        else steps.push({ ...base, type: 'waitForUrl', url: s.url });
        break;
      }
      case 'fill': {
        const v = varFor(s);
        // drop an earlier fill of the same field (user corrected a typo)
        for (let i = steps.length - 1; i >= 0; i--) {
          if (steps[i].type === 'goto' || steps[i].type === 'waitForUrl') break;
          if (steps[i].type === 'fill' && steps[i].var === v) steps.splice(i, 1);
        }
        const step = { ...base, type: 'fill', var: v, target: slimTarget(s.target) };
        if (s.synthetic) step.note = `${s.target.desc} was on the page but not captured. Enter it, then continue.`;
        if (s.target.sensitive || step.var === 'emailPassword') step.sensitive = true;
        if (OTP.test(`${s.target.fieldKey} ${s.target.desc}`) && !/zip|postal|promo|referr/i.test(s.target.desc)) {
          step.emailVerification = true;
          step.manual = true;
          step.note = `Enter the verification code for ${s.target.desc}`;
        }
        steps.push(step);
        if (!step.manual) setValue(v, s); // last value typed wins
        break;
      }
      case 'select':
        if (s.target.sensitive) {
          const v = varFor(s);
          steps.push({ ...base, type: 'select', var: v, sensitive: true, target: slimTarget(s.target) });
          setValue(v, s);
        } else {
          steps.push({ ...base, type: 'select', value: s.value, label: s.label, target: slimTarget(s.target) });
        }
        break;
      case 'check':
      case 'uncheck':
        steps.push({ ...base, type: s.type, target: slimTarget(s.target) });
        break;
      case 'click':
        steps.push({ ...base, type: 'click', offset: s.offset, target: slimTarget(s.target) });
        break;
      case 'press':
        steps.push({ ...base, type: 'press', key: s.key, target: slimTarget(s.target) });
        break;
      case 'upload':
        steps.push({ ...base, type: 'upload', manual: true, note: `Upload file(s): ${s.fileNames.join(', ')}`, target: slimTarget(s.target) });
        break;
      case 'popup':
        steps.push({ ...base, type: 'popup', url: s.url });
        break;
      default:
        break;
    }
  }

  // Mark the last submitting action as "final" so dry runs stop before creating the account.
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].type === 'click' || steps[i].type === 'press') {
      steps[i].final = true;
      break;
    }
  }

  return {
    flow: {
      version: 1,
      name: name || recording.name,
      startUrl: recording.startUrl,
      builtFrom: recording.recordedAt,
      ...(outcomes ? { outcomes } : {}),
      steps,
    },
    data,
    secretData,
  };
}

/**
 * Writes:
 *   flows/<name>.flow.json            steps (no sensitive values)
 *   testdata/<name>.example.json      template, sensitive fields blank (safe to share)
 *   testdata/<name>.json              ready-to-run plain values (only if missing, or --force)
 *   testdata/<name>.secrets.enc       encrypted sensitive values (only if missing, or --force)
 */
export async function buildFlowFiles(recordingPath, { name, flowsDir = resolveDataPath('flows'), dataDir = resolveDataPath('testdata'), force = false } = {}) {
  const rec = readJson(recordingPath);
  const secFile = path.join(path.dirname(recordingPath), 'recording.secrets.enc');
  const secrets = fs.existsSync(secFile) ? await loadSecrets(secFile) : {};
  const flowName = name || rec.name;
  const sitePath = resolveAppPath('sites', `${flowName}.json`);
  const outcomes = fs.existsSync(sitePath) ? readJson(sitePath) : null;
  const { flow, data, secretData } = buildFlow(rec, { name, secrets, outcomes });
  ensureDir(flowsDir);
  ensureDir(dataDir);
  const flowFile = path.resolve(flowsDir, `${flow.name}.flow.json`);
  const exampleFile = path.resolve(dataDir, `${flow.name}.example.json`);
  const dataFile = path.resolve(dataDir, `${flow.name}.json`);
  const secretsFile = path.resolve(dataDir, `${flow.name}.secrets.enc`);
  writeJson(flowFile, flow);
  writeJson(exampleFile, data);
  const kept = [];
  if (force || !fs.existsSync(dataFile)) writeJson(dataFile, data);
  else kept.push(dataFile);
  if (Object.keys(secretData).length) {
    if (force || !fs.existsSync(secretsFile)) await saveSecrets(secretsFile, secretData);
    else kept.push(secretsFile);
  }
  return { flowFile, exampleFile, dataFile, secretsFile: Object.keys(secretData).length ? secretsFile : null, kept, flow, data, secretData };
}
