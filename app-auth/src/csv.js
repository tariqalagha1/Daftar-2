/**
 * CSV export for reports — DAFTAR2-FUNC-001.
 *
 * One function, no per-report CSV code: a report object is walked for row
 * arrays (top-level `rows`, or a named section such as `byCustomer`, `revenue`,
 * `assets`), and each section becomes its own titled block with a header row.
 * Values are written exactly as the JSON carries them (decimal strings), so an
 * exported figure equals the one on screen.
 */

const cell = (v) => {
  if (v === null || v === undefined) return '';
  let s;
  if (typeof v === 'object') s = JSON.stringify(v);
  else s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const columns = (rows) => {
  const seen = [];
  for (const r of rows) for (const k of Object.keys(r)) if (!seen.includes(k)) seen.push(k);
  return seen;
};

const block = (title, rows) => {
  const cols = columns(rows);
  const lines = [];
  if (title) lines.push(cell(`# ${title}`));
  lines.push(cols.map(cell).join(','));
  for (const r of rows) lines.push(cols.map((c) => cell(r[c])).join(','));
  return lines;
};

const META_KEYS = ['report', 'from', 'to', 'asOf', 'companyId', 'party'];

export function toCsv(report) {
  const lines = [];
  const sections = [];
  if (Array.isArray(report?.rows)) sections.push(['', report.rows]);
  for (const [k, v] of Object.entries(report ?? {})) {
    if (k === 'rows') continue;
    if (Array.isArray(v) && v.length && typeof v[0] === 'object') sections.push([k, v]);
    else if (v && typeof v === 'object' && Array.isArray(v.rows)) sections.push([v.label || k, v.rows]);
  }
  // Header block: the report identity, so a spreadsheet opened later still says
  // what it is and which period it covers.
  const meta = META_KEYS.filter((k) => report?.[k] !== undefined && report?.[k] !== null)
    .map((k) => `${k}=${report[k]}`);
  if (meta.length) lines.push(lines.length ? '' : null, cell(meta.join('; ')));
  for (const [title, rows] of sections) {
    if (!rows.length) continue;
    if (lines.length && lines[lines.length - 1] !== null) lines.push('');
    lines.push(...block(title, rows));
  }
  return lines.filter((l) => l !== null).join('\r\n') + '\r\n';
}
