import fs from 'node:fs';
import path from 'node:path';
import { resolveDataPath } from './paths.js';
import { readJson } from './util.js';

const CFG = resolveDataPath('config', 'sheets.json');

/** Load dashboard spreadsheet config (Google Sheet publish URL or API later). */
export function loadSheetsConfig() {
  if (!fs.existsSync(CFG)) return { provider: 'none', sheets: [] };
  try {
    return readJson(CFG);
  } catch {
    return { provider: 'none', sheets: [] };
  }
}

export function saveSheetsConfig(cfg) {
  fs.mkdirSync(path.dirname(CFG), { recursive: true });
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2));
}

/**
 * Fetch rows from a published Google Sheet (CSV export).
 * sheet: { id, name, googleSheetId, worksheetGid } — worksheetGid defaults to 0
 */
export async function fetchSheetRows(sheet) {
  if (!sheet?.googleSheetId) return [];
  const gid = sheet.worksheetGid ?? '0';
  const url = `https://docs.google.com/spreadsheets/d/${sheet.googleSheetId}/export?format=csv&gid=${gid}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'sfbot-dashboard' } });
  if (!res.ok) throw new Error(`Sheet fetch failed (${res.status}): ${sheet.name || sheet.id}`);
  const text = await res.text();
  return parseCsv(text);
}

/** First data row after header → plain object keyed by header names. */
export async function fetchSignupRow(sheetId, rowIndex = 0) {
  const cfg = loadSheetsConfig();
  const sheet = (cfg.sheets || []).find((s) => s.id === sheetId);
  if (!sheet) throw new Error(`Unknown sheet id: ${sheetId}`);
  const rows = await fetchSheetRows(sheet);
  if (rows.length < 2) throw new Error('Sheet has no data rows');
  const headers = rows[0].map((h) => String(h).trim());
  const dataRow = rows[1 + rowIndex];
  if (!dataRow) throw new Error(`Row ${rowIndex} not found`);
  const out = {};
  headers.forEach((h, i) => {
    if (h) out[h] = dataRow[i] ?? '';
  });
  return out;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (q) {
      if (c === '"' && n === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\r' && n === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i++;
    } else if (c === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}