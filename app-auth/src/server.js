/**
 * Daftar auth API — HTTP entry point.
 *
 * Security posture:
 *  - no session data in URLs (opaque bearer tokens only, hashed at rest)
 *  - strict CORS (Electron file:// sends Origin: null, so that origin is allowed
 *    explicitly, never reflected from the request)
 *  - every error answer is JSON with a stable code plus Arabic + English text
 *  - the tenant id is never taken from the request body; it comes from the
 *    authenticated session, so a client cannot ask for another tenant's rows
 */
import express from 'express';
import { config, smtpConfigured } from './config.js';
import { query, ENGINE } from './db.js';
import { authRouter } from './routes/auth.js';
import { localRouter } from './routes/local.js';
import { companiesRouter } from './routes/companies.js';
import { stateRouter } from './routes/state.js';
import { reportsRouter } from './routes/reports.js';
import { settingsRouter } from './routes/settings.js';
import { adminRouter } from './routes/admin.js';
import { notificationsRouter } from './routes/notifications.js';
import { backupRouter, startBackupScheduler } from './routes/backup.js';
import { startQueue } from './mailQueue.js';
import { ApiError } from './util.js';
import { verifySmtp } from './mail.js';

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', 1);

/* ------------------------------------------------------------------ */
/* Baseline hardening                                                  */
/* ------------------------------------------------------------------ */
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  }
  next();
});

/* ------------------------------------------------------------------ */
/* CORS: the packaged Electron renderer is served over the custom       */
/* daftar:// scheme, so its Origin is `daftar://app`, not null. Both    */
/* forms are allowed here; nothing else is reflected.                   */
/* ------------------------------------------------------------------ */
const allowed = new Set(config.corsOrigins.includes('*') ? [] : config.corsOrigins);
const DESKTOP_ORIGIN = /^daftar:\/\/[a-z0-9.-]+$/i;
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    const ok = origin === 'null' || DESKTOP_ORIGIN.test(origin) || allowed.has(origin) || allowed.has(new URL(origin).host) ||
      (config.corsOrigins.includes('*') && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
    if (ok) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization, x-daftar-client');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Max-Age', '600');
    }
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: '8mb' }));

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */
app.get('/api/health', async (req, res) => {
  const health = { ok: true, service: 'daftar-auth', time: new Date().toISOString(), db: 'unknown', smtp: smtpConfigured ? 'configured' : 'outbox' };
  try {
    const { rows } = await query('SELECT count(*)::int AS users FROM app_user');
    health.engine = ENGINE;
    health.db = 'ok';
    health.users = rows[0].users;
  } catch (err) {
    health.ok = false;
    health.db = `error: ${err.code || err.message}`;
    return res.status(503).json(health);
  }
  res.json(health);
});

app.get('/api/meta', (req, res) => {
  res.json({
    ok: true,
    brand: config.brand,
    registrationOpen: config.registrationOpen,
    appUrl: config.appUrl,
    smtp: { configured: smtpConfigured, provider: smtpConfigured ? 'brevo-smtp' : 'outbox' },
    passwordPolicy: 'min 8 chars, upper + lower + digit',
  });
});

app.use('/api/auth', authRouter);
// DAFTAR2-AUTH-002 — offline local onboarding (register / plan / recover).
app.use('/api/local', localRouter);
app.use('/api/companies', companiesRouter);
app.use('/api/state', stateRouter);
app.use('/api/reports', reportsRouter);
app.use('/api', settingsRouter);
app.use('/api', adminRouter);
app.use('/api', notificationsRouter);
app.use('/api', backupRouter);

// Email links point at /v/verify and /v/reset (short, brandable paths).
app.get('/v/verify', (req, res) => res.redirect(302, `/api/auth/verify-page?${new URLSearchParams(req.query)}`));
app.get('/v/reset', (req, res) => res.redirect(302, `/api/auth/reset-page?${new URLSearchParams(req.query)}`));

// Electron/desktop convenience: opening the bare API root tells you it is alive.
app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html><meta charset="utf-8"><title>${config.brand.name} auth</title>
<body style="font-family:system-ui;padding:40px;color:#0f3b36">
<h1 style="margin:0 0 8px">${config.brand.nameAr} · ${config.brand.name}</h1>
<p style="color:#47615d">Authentication service is running. Health: <a href="/api/health">/api/health</a></p>
</body>`);
});

app.use((req, res) => {
  res.status(404).json({ error: { code: 'not_found', message: 'Not found.', messageAr: 'غير موجود.' } });
});

app.use((err, req, res, next) => {
  const isApi = err instanceof ApiError;
  const fallbackStatus = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  const status = isApi ? err.status : fallbackStatus;
  if (!isApi) console.error('[api] unhandled', err);
  res.status(status).json({
    error: {
      code: isApi ? err.code : 'server_error',
      message: isApi ? err.message : 'Something went wrong. Please try again.',
      messageAr: isApi ? err.messageAr : 'حدث خطأ ما. حاول مرة أخرى.',
      ...(isApi && err.extra ? { extra: err.extra } : {}),
    },
  });
});

const server = app.listen(config.port, () => {
  console.log(`[api] ${config.brand.name} auth listening on http://127.0.0.1:${config.port}`);
  console.log(
    ENGINE === 'sqlite'
      ? `[api] db=sqlite ${process.env.DAFTAR_SQLITE_PATH || '(default path)'}`
      : `[api] db=${config.databaseUrl.replace(/:\/\/[^@]*@/, '://[REDACTED]@')}`,
  );
  console.log(`[api] email=${smtpConfigured ? `smtp ${config.smtp.host}:${config.smtp.port} (brevo)` : `local outbox ${config.outboxDir}`}`);
  startQueue();
  query('SELECT 1').then(() => console.log('[api] database reachable')).catch((e) => {
    console.error('[api] database NOT reachable:', e.message);
  });
  verifySmtp().then((r) => console.log('[api] smtp verify:', JSON.stringify(r)));
  if (ENGINE === 'sqlite' && process.env.DAFTAR_BACKUP_SCHEDULER !== '0') {
    // Automatic snapshots run in-process: the desktop app has no separate
    // supervisor, and the interval is long enough that a timer is enough.
    startBackupScheduler({ everyMinutes: 30 });
    console.log('[api] backup scheduler armed (checks every 30 min)');
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`[api] ${sig} received, closing`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
