/**
 * Persistent transactional email queue with retry and backoff (M01-02 §mail).
 *
 * Rules enforced here:
 *  - Every queued row is company-scoped, and delivery resolves credentials from
 *    that company's own mail configuration (src/settings.js -> src/secrets.js),
 *    so one company's administrator can never cause mail to be sent through
 *    another company's provider.
 *  - No transport means the message stays queued with an explicit reason. In
 *    production there is no fallback to the development file outbox; the queue
 *    surface simply reports what is unconfigured.
 *  - Attempt limits are bounded (max_attempts) and backoff is exponential-ish;
 *    a permanently failing message becomes status='failed' and raises a real
 *    notification for the affected user instead of disappearing.
 */
import { query } from './db.js';
import { config } from './config.js';
import { sendEmail } from './mail.js';
import { resolveTransport } from './settings.js';

const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
let timer = null;
let draining = false;

const nowIso = () => new Date().toISOString();
const plusMs = (ms) => new Date(Date.now() + ms).toISOString();

export async function enqueueEmail({ companyId = null, userId = null, to, template, locale = 'ar', payload = {}, maxAttempts = 5 }) {
  const { rows } = await query(
    `INSERT INTO email_queue (company_id, user_id, to_email, template, locale, payload, max_attempts)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [companyId, userId, to, template, locale, JSON.stringify(payload), maxAttempts],
  );
  return rows[0].id;
}

export async function listQueue(companyId, limit = 50) {
  const { rows } = await query(
    `SELECT id, company_id, to_email, template, status, attempts, max_attempts, last_error, next_attempt_at, created_at, sent_at
       FROM email_queue WHERE ($1::text IS NULL OR company_id = $1)
       ORDER BY created_at DESC LIMIT $2`,
    [companyId, limit],
  );
  return rows;
}

async function markFailedPermanently(row, reason) {
  await query("UPDATE email_queue SET status = 'failed', last_error = $1 WHERE id = $2", [reason, row.id]);
  if (!row.user_id) return;
  await query(
    `INSERT INTO notification (company_id, user_id, kind, severity, title_en, title_ar, body_en, body_ar, link, dedupe_key)
     VALUES ($1, $2, 'email_failed', 'error', $3, $4, $5, $6, '/settings', $7)
     ON CONFLICT DO NOTHING`,
    [
      row.company_id, row.user_id,
      'Email delivery failed', 'تعذّر إرسال البريد',
      `The message "${row.template}" to ${row.to_email} could not be delivered: ${reason}`,
      `تعذّر تسليم الرسالة "${row.template}" إلى ${row.to_email}: ${reason}`,
      `email_failed:${row.id}`,
    ],
  );
}

/** Attempt one queued row. Returns 'sent' | 'failed' | 'queued'. */
export async function deliverOnce(id) {
  const { rows } = await query('SELECT * FROM email_queue WHERE id = $1', [id]);
  const row = rows[0];
  if (!row || row.status !== 'queued') return 'skipped';

  const transport = await resolveTransport(row.company_id);
  if (!transport) {
    const reason = config.production
      ? 'email_not_configured: production has no SMTP credentials for this company'
      : 'email_not_configured: no SMTP credentials stored yet';
    const attempts = row.attempts + 1;
    if (attempts >= row.max_attempts) {
      await markFailedPermanently(row, reason);
      return 'failed';
    }
    await query(
      `UPDATE email_queue SET attempts = $1, last_error = $2, next_attempt_at = $3 WHERE id = $4`,
      [attempts, reason, plusMs(BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)]), id],
    );
    return 'queued';
  }

  await query("UPDATE email_queue SET status = 'sending' WHERE id = $1", [id]);
  let payload = {};
  try { payload = JSON.parse(row.payload || '{}'); } catch { /* keep {} */ }

  const result = await sendEmail({
    to: row.to_email,
    template: row.template,
    locale: row.locale,
    vars: payload,
    userId: row.user_id,
    companyId: row.company_id,
    transport,
  });

  if (result.status === 'sent') {
    await query("UPDATE email_queue SET status = 'sent', attempts = attempts + 1, sent_at = $1, last_error = NULL WHERE id = $2", [nowIso(), id]);
    return 'sent';
  }

  const attempts = row.attempts + 1;
  const reason = result.error || 'delivery failed';
  if (attempts >= row.max_attempts) {
    await markFailedPermanently(row, reason);
    return 'failed';
  }
  await query(
    `UPDATE email_queue SET status = 'queued', attempts = $1, last_error = $2, next_attempt_at = $3 WHERE id = $4`,
    [attempts, reason, plusMs(BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)]), id],
  );
  return 'failed';
}

export async function drain(limit = 20) {
  if (draining) return { processed: 0, skipped: true };
  draining = true;
  const summary = { processed: 0, sent: 0, failed: 0, queued: 0 };
  try {
    const { rows } = await query(
      `SELECT id FROM email_queue WHERE status = 'queued' AND next_attempt_at <= $1 ORDER BY created_at LIMIT $2`,
      [nowIso(), limit],
    );
    for (const r of rows) {
      const outcome = await deliverOnce(r.id);
      summary.processed += 1;
      if (outcome === 'sent') summary.sent += 1;
      else if (outcome === 'failed') summary.failed += 1;
      else if (outcome === 'queued') summary.queued += 1;
    }
    return summary;
  } finally {
    draining = false;
  }
}

export function startQueue(intervalMs = 60_000) {
  if (timer) return;
  timer = setInterval(() => { drain().catch((e) => console.error('[queue] drain error:', e.message)); }, intervalMs);
  timer.unref?.();
}

export function stopQueue() {
  if (timer) clearInterval(timer);
  timer = null;
}

export async function queueStats(companyId) {
  const { rows } = await query(
    `SELECT status, COUNT(*) AS n FROM email_queue WHERE ($1::text IS NULL OR company_id = $1) GROUP BY status`,
    [companyId],
  );
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}
