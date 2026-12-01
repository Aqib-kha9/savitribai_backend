-- Migration 022: Auto-settle fully paid loans and waive unearned schedule instalments
-- Ensures any loan where total_paid >= total_payable is marked 'settled',
-- clearing any phantom remaining balance.

BEGIN;

-- 1. Waive unearned future instalments for loans already paid in full
UPDATE loan_instalment
   SET status = 'waived',
       updated_at = now()
 WHERE loan_id IN (
   SELECT l.id FROM loan l
    WHERE l.status NOT IN ('settled', 'written_off', 'closed')
      AND ((l.total_payable > 0 AND l.total_paid >= l.total_payable)
           OR (l.approved_amount > 0 AND l.total_paid >= l.approved_amount AND l.total_payable <= 0))
 )
 AND status IN ('due','partial','missed','overdue');

-- 2. Mark fully paid loans as settled with 0.00 outstanding
UPDATE loan
   SET status = 'settled',
       outstanding_amount = 0.00,
       next_due_date = NULL,
       closed_on = COALESCE(closed_on, CURRENT_DATE),
       closure_type = COALESCE(closure_type, 'settled'),
       updated_at = now()
 WHERE id IN (
   SELECT l.id FROM loan l
    WHERE l.status NOT IN ('settled', 'written_off', 'closed')
      AND ((l.total_payable > 0 AND l.total_paid >= l.total_payable)
           OR (l.approved_amount > 0 AND l.total_paid >= l.approved_amount AND l.total_payable <= 0))
 );

-- 3. Release any FD liens for settled loans
UPDATE fd_lien
   SET status = 'released', released_on = now(), updated_at = now()
 WHERE fd_account_id IN (
   SELECT against_fd_account_id FROM loan WHERE status = 'settled' AND against_fd_account_id IS NOT NULL
 )
 AND status = 'active';

UPDATE fd_account
   SET status = 'active', lien_amount = '0.00', updated_at = now()
 WHERE id IN (
   SELECT against_fd_account_id FROM loan WHERE status = 'settled' AND against_fd_account_id IS NOT NULL
 )
 AND status = 'under_lien';

COMMIT;
