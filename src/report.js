import fs from 'node:fs';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function formatPaidOutcome({ note, referralLink }) {
  const base = String(note || 'Paid. Revolv plan active.').trim();
  const hasPaidPrefix = /\bpaid\b/i.test(base);
  const lead = hasPaidPrefix ? base : `Paid. ${base}`;
  const referral = String(referralLink ?? '').trim() ? 'Referral link saved.' : 'No referral link recorded.';
  return `${lead} ${referral}`;
}

export function writeHtmlReport(file, summary) {
  const rows = summary.results
    .map((r) => {
      const color = r.status === 'ok' ? '#16a34a' : r.status.startsWith('failed') ? '#dc2626' : '#ca8a04';
      return `<tr><td>${r.i}</td><td>${esc(r.type)}</td><td>${esc(r.desc)}</td>
        <td style="color:${color};font-weight:600">${esc(r.status)}</td><td>${r.ms ?? ''}</td>
        <td>${esc(r.error || r.note || '')}${r.screenshot ? ` <a href="${esc(r.screenshot)}">screenshot</a>` : ''}</td></tr>`;
    })
    .join('\n');
  fs.writeFileSync(
    file,
    `<!doctype html><meta charset="utf-8"><title>${esc(summary.flow)} run</title>
<style>body{font:14px system-ui;margin:24px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #e5e7eb;padding:6px 8px;text-align:left}</style>
<h2>${esc(summary.flow)}: ${summary.outcome === 'failure' ? 'failed' : summary.outcome === 'success' ? 'succeeded' : summary.submitted ? 'submitted' : summary.stoppedBeforeFinal ? 'dry run (stopped before final step)' : 'run'}${summary.outcomeLabel ? ` — ${esc(summary.outcomeLabel)}` : ''}</h2>
<p>Finished ${esc(summary.finishedAt)} · final URL: ${esc(summary.finalUrl)} · <a href="final.png">final screenshot</a> · trace: <code>npx playwright show-trace trace.zip</code></p>
<table><tr><th>#</th><th>Type</th><th>Target</th><th>Status</th><th>ms</th><th>Notes</th></tr>${rows}</table>`
  );
}
