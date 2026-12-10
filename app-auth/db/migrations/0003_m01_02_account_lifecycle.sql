-- 0003_m01_02_account_lifecycle.sql
-- Completes the account-lifecycle rules introduced by M01-02.
--
--  * membership.disabled_reason records WHY a membership stopped granting
--    access: 'account_deactivated' (the user deactivated their own account),
--    'admin_suspend' (a company administrator suspended the member), or
--    'removed'. Only the first kind is reversible by the account owner.
--    Financial documents, audit rows and created_by references are untouched:
--    this is a status flip, never a DELETE.
--  * email_queue gets a due-scan index so the drain loop stays O(due) instead
--    of scanning the whole table as the retry history grows.
--
-- Applied inside one IMMEDIATE transaction by src/migrate.js, which also
-- writes a pre-migration backup and restores it if any statement fails.

ALTER TABLE membership ADD COLUMN disabled_reason TEXT;
ALTER TABLE membership ADD COLUMN disabled_at TEXT;

-- Backfill: a member disabled while the account itself carries a
-- deactivation timestamp was deactivated by its owner, not by an admin.
UPDATE membership
   SET disabled_reason = 'account_deactivated',
       disabled_at = (SELECT u.deactivated_at FROM app_user u WHERE u.id = membership.user_id)
 WHERE status = 'disabled'
   AND disabled_reason IS NULL
   AND EXISTS (
     SELECT 1 FROM app_user u
      WHERE u.id = membership.user_id AND u.deactivated_at IS NOT NULL
   );

CREATE INDEX IF NOT EXISTS idx_email_queue_due
  ON email_queue (status, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_membership_user_status
  ON membership (user_id, status);
