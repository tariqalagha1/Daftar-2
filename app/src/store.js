import { entities, statusTones } from './schema.js';
import { api, ApiError } from './api.js';

// Business rows live on the server (app-auth, one company per tenant) and are
// mirrored into localStorage so a screen can paint before the network answers.
// Nothing here is shared between companies: the cache key carries the company
// id, and switching company swaps both the cache and the live rows.
const CACHE_PREFIX = 'daftar2:state:';

let companyId = null;
let state = {};
let lastSync = { at: 0, error: null, pending: 0 };
const listeners = new Set();
const syncListeners = new Set();

// A company with no records shows an empty screen — never invented rows.
// Real data arrives from the server; the demo seeds are only used by the
// database seeding script, not by the running app.
function emptyState() {
  const fresh = {};
  for (const e of entities) fresh[e.key] = [];
  return fresh;
}

function cacheKey() {
  return `${CACHE_PREFIX}${companyId || 'none'}`;
}

function readCache() {
  try {
    const raw = localStorage.getItem(cacheKey());
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

function writeCache() {
  try {
    localStorage.setItem(cacheKey(), JSON.stringify(state));
  } catch (e) {
    /* storage may be full or blocked; the server already has the rows */
  }
}

function emit() {
  listeners.forEach((fn) => fn());
}

function emitSync() {
  syncListeners.forEach((fn) => fn(lastSync));
}

// Two shapes travel on the wire for the same row. Rows written locally are the
// flat business object plus `id`; rows read back from the server arrive wrapped
// as { id, data, updatedAt, legacyId } — the typed Architecture C tables and the
// generic JSON table both answer in that envelope. Everything downstream (grids,
// totals, charts, printouts) reads flat fields, so unwrap here, once, on the only
// path from the wire into the store.
function unpack(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const inner = row.data;
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return row;
  const envelope = 'updatedAt' in row || 'legacyId' in row;
  if (!envelope) return row;
  const { data, ...rest } = row;
  return { ...inner, ...rest, id: row.id ?? inner.id };
}

function normalise(data) {
  const out = {};
  for (const e of entities) {
    out[e.key] = Array.isArray(data?.[e.key]) ? data[e.key].map(unpack) : [];
  }
  // keep any entity the server knows about but this build does not, untouched
  for (const [k, v] of Object.entries(data || {})) if (!(k in out)) out[k] = v;
  return out;
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function subscribeSync(fn) {
  syncListeners.add(fn);
  fn(lastSync);
  return () => syncListeners.delete(fn);
}

export function syncState() {
  return { ...lastSync };
}

// Point the store at a company and paint whatever we already have.
export function setCompany(id) {
  companyId = id || null;
  const cached = readCache();
  state = cached ? normalise(cached) : emptyState();
  emit();
}

export function currentCompany() {
  return companyId;
}

// Replace the cache with the server's copy for the active company.
export async function refresh() {
  if (!companyId) return null;
  try {
    const res = await api.state();
    state = normalise(res.data);
    lastSync = { at: Date.now(), error: null, pending: lastSync.pending };
    writeCache();
    emit();
    emitSync();
    return res;
  } catch (err) {
    lastSync = { ...lastSync, error: err };
    emitSync();
    throw err;
  }
}

// Push one entity's rows to the server, then refresh counts quietly.
async function push(entity, rows) {
  lastSync = { ...lastSync, pending: lastSync.pending + 1 };
  emitSync();
  try {
    await api.saveRecords(entity, rows);
    lastSync = { at: Date.now(), error: null, pending: Math.max(0, lastSync.pending - 1) };
  } catch (err) {
    lastSync = { ...lastSync, error: err, pending: Math.max(0, lastSync.pending - 1) };
    throw err;
  } finally {
    emitSync();
  }
}

export function rows(key) {
  return state[key] || [];
}

export function getRow(key, id) {
  return rows(key).find((r) => r.id === id) || null;
}

export async function createRow(key, values) {
  const list = rows(key);
  const id = values?.id || `${key}-${Date.now().toString(36)}`;
  const row = { ...values, id, _created: today() };
  state = { ...state, [key]: [row, ...list] };
  writeCache();
  emit();
  await push(key, [row]);
  return id;
}

export async function updateRow(key, id, values) {
  const next = rows(key).map((r) => (r.id === id ? { ...r, ...values, id } : r));
  state = { ...state, [key]: next };
  writeCache();
  emit();
  await push(key, next.filter((r) => r.id === id));
}

export async function deleteRow(key, id) {
  state = { ...state, [key]: rows(key).filter((r) => r.id !== id) };
  writeCache();
  emit();
  lastSync = { ...lastSync, pending: lastSync.pending + 1 };
  emitSync();
  try {
    await api.deleteRecord(key, id);
    lastSync = { at: Date.now(), error: null, pending: Math.max(0, lastSync.pending - 1) };
  } catch (err) {
    lastSync = { ...lastSync, error: err, pending: Math.max(0, lastSync.pending - 1) };
    throw err;
  } finally {
    emitSync();
  }
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

export const tone = (status) => statusTones[status] || 'info';

const moneyFmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// The currency sign follows the interface language: ريال in Arabic, SAR in
// English, so no Arabic mark is left sitting inside an English screen.
let CURRENCY = 'ر.س';
export function setCurrency(sign) {
  CURRENCY = sign;
}

export function money(value) {
  return `${moneyFmt.format(Number(value) || 0)} ${CURRENCY}`;
}

export function fmt(value, type) {
  if (value === null || value === undefined || value === '') return '—';
  if (type === 'money') return money(value);
  if (type === 'percent') return `${value}%`;
  return String(value);
}

export function csvFor(entity, list, isAr = true, tr = (v) => v) {
  const head = entity.fields.map((f) => (isAr ? f.ar : f.en)).join(',');
  const body = list
    .map((r) =>
      entity.fields
        .map((f) => `"${String(tr(r[f.k]) ?? '').replace(/"/g, '""')}"`)
        .join(','),
    )
    .join('\n');
  return `\uFEFF${head}\n${body}`;
}

export function download(name, text, type = 'text/csv;charset=utf-8') {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// --- tiny toast bus ------------------------------------------------------
const toastListeners = new Set();
export function toast(message) {
  toastListeners.forEach((fn) => fn(message));
}
export function onToast(fn) {
  toastListeners.add(fn);
  return () => toastListeners.delete(fn);
}

export { ApiError };
