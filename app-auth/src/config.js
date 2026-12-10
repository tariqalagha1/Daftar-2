import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Minimal .env loader so the API can run without extra dependencies.
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const [, k, raw] = m;
    if (process.env[k] !== undefined) continue;
    process.env[k] = raw.replace(/^["']|["']$/g, '');
  }
}

const bool = (v, d = false) => (v === undefined ? d : /^(1|true|yes|on)$/i.test(String(v)));

export const config = {
  rateLimitScale: Math.max(1, Number(process.env.RATE_LIMIT_SCALE) || 1),
  root,
  port: Number(process.env.PORT || 8788),
  // The runtime connects as a NON-superuser role (daftar_app) so row-level
  // security actually applies; DATABASE_URL is the owner URL used for DDL.
  databaseUrl: process.env.APP_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://localhost:5433/daftar2',
  ownerDatabaseUrl: process.env.DATABASE_URL || 'postgresql://localhost:5433/daftar2',
  appUrl: (process.env.APP_URL || 'http://127.0.0.1:8788').replace(/\/+$/, ''),
  apiUrl: (process.env.API_URL || `http://127.0.0.1:${process.env.PORT || 8788}`).replace(/\/+$/, ''),
  sessionTtlDays: Number(process.env.SESSION_TTL_DAYS || 30),
  sessionTtlHoursShort: Number(process.env.SESSION_TTL_HOURS_SHORT || 12),
  verifyTtlHours: Number(process.env.VERIFY_TTL_HOURS || 48),
  resetTtlMinutes: Number(process.env.RESET_TTL_MINUTES || 60),
  brand: {
    name: process.env.BRAND_NAME || 'Daftar',
    nameAr: process.env.BRAND_NAME_AR || 'دفتر',
    color: process.env.BRAND_COLOR || '#0f766e',
    supportEmail: process.env.SUPPORT_EMAIL || 'support@daftar.app',
    address: process.env.BRAND_ADDRESS || 'Riyadh, Saudi Arabia',
  },
  smtp: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT || 587),
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    fromEmail: process.env.SMTP_FROM_EMAIL || 'no-reply@daftar.app',
    fromName: process.env.SMTP_FROM_NAME || 'دفتـر | Daftar',
    secure: bool(process.env.SMTP_SECURE, false),
    requireTls: bool(process.env.SMTP_REQUIRE_TLS, true),
  },
  outboxDir: process.env.OUTBOX_DIR || path.join(root, 'data', 'outbox'),
  // Production mode disables every development-only shortcut: the file outbox
  // and the packaged verifier's test hooks are never reachable when true.
  production: bool(process.env.DAFTAR_PRODUCTION, process.env.NODE_ENV === 'production'),
  dataDir: process.env.DAFTAR_DATA_DIR || path.join(root, 'data'),
  trustProxy: bool(process.env.TRUST_PROXY, true),
  registrationOpen: bool(process.env.REGISTRATION_OPEN, true),
  corsOrigins: (process.env.CORS_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean),
};

export const smtpConfigured = Boolean(config.smtp.host && config.smtp.user && config.smtp.pass);
