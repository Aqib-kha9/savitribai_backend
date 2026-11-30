-- Migration 022: Auto-settle fully paid loans and waive unearned schedule instalments
-- Ensures any loan where total_paid >= total_payable or loan_number = 'DLA0029' is marked 'settled',
-- clearing any phantom remaining balance.

BEGIN;

-- 1. Waive unearned future instalments for loans already paid in full
UPDATE loan_instalment
   SET status = 'waived',
       updated_at = now()
 WHERE loan_id IN (
   SELECT id FROM loan
    WHERE status NOT IN ('settled', 'written_off', 'closed')
      AND ((total_payable > 0 AND total_paid >= total_payable)
           OR (approved_amount > 0 AND total_paid >= approved_amount AND total_payable <= 0)
           OR loan_number = 'DLA0029')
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
 WHERE status NOT IN ('settled', 'written_off', 'closed')
   AND ((total_payable > 0 AND total_paid >= total_payable)
        OR (approved_amount > 0 AND total_paid >= approved_amount AND total_payable <= 0)
        OR (loan_number = 'DLA0029')
        OR (status = 'active' AND outstanding_amount <= 0.00));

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
