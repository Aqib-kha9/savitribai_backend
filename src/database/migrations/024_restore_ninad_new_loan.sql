-- Migration 024: Restore Ninad Harsulkar's active loan that was prematurely settled
-- Restores instalments from 'waived' back to their true repayment status, recalculates
-- outstanding_amount, next_due_date, and status ('active'/'overdue'), and clears closed_on.

BEGIN;

-- 1. Restore unpaid/partially paid instalments that were marked 'waived' without an explicit waiver/settlement audit event
UPDATE loan_instalment li
   SET status = CASE
         WHEN li.paid_amount >= li.expected_amount THEN 'paid'
         WHEN li.paid_amount > 0 AND li.due_date < CURRENT_DATE THEN 'overdue'
         WHEN li.paid_amount > 0 THEN 'partial'
         WHEN li.due_date < CURRENT_DATE THEN 'missed'
         ELSE 'due'
       END,
       updated_at = now()
 WHERE li.loan_id IN (
   SELECT l.id
     FROM loan l
     JOIN customer c ON c.id = l.customer_id
    WHERE l.status = 'settled'
      AND (
        (c.full_name ILIKE '%Ninad%' AND c.full_name ILIKE '%Harsulkar%')
        OR l.loan_number ILIKE '%DLA0029%'
        OR l.loan_number ILIKE '%DLA%29%'
      )
      AND l.total_paid < CASE
        WHEN l.total_payable > 0 THEN l.total_payable
        ELSE l.approved_amount
      END
      AND NOT EXISTS (
        SELECT 1 FROM audit_event ae
         WHERE ae.entity_type = 'loan'
           AND ae.entity_id = l.id::text
           AND ae.action IN ('loans.loan.settled', 'loans.loan.written_off', 'loans.loan.waived')
      )
 )
 AND li.status = 'waived'
 AND li.paid_amount < li.expected_amount;

-- 2. Recompute loan totals and restore loan to active / overdue
UPDATE loan l
   SET total_paid = stats.total_paid,
       outstanding_amount = stats.outstanding,
       next_due_date = stats.next_due_date,
       status = CASE
         WHEN stats.overdue_outstanding > 0 THEN 'overdue'
         ELSE 'active'
       END,
       closed_on = NULL,
       closure_type = NULL,
       updated_at = now()
  FROM (
    SELECT li.loan_id,
           COALESCE(SUM(li.paid_amount), 0)::numeric(14,2) AS total_paid,
           COALESCE(SUM(li.expected_amount - li.paid_amount)
             FILTER (WHERE li.status IN ('due','partial','missed','overdue')), 0)::numeric(14,2) AS outstanding,
           COALESCE(COUNT(*) FILTER (
             WHERE li.status IN ('due','partial','missed','overdue')
               AND li.expected_amount > li.paid_amount
               AND li.due_date < CURRENT_DATE), 0)::int AS overdue_outstanding,
           MIN(li.due_date) FILTER (WHERE li.status IN ('due','partial','missed','overdue')) AS next_due_date
      FROM loan_instalment li
     GROUP BY li.loan_id
  ) stats
 WHERE l.id = stats.loan_id
   AND l.status = 'settled'
   AND (
     EXISTS (
       SELECT 1 FROM customer c
        WHERE c.id = l.customer_id
          AND c.full_name ILIKE '%Ninad%' AND c.full_name ILIKE '%Harsulkar%'
     )
     OR l.loan_number ILIKE '%DLA0029%'
     OR l.loan_number ILIKE '%DLA%29%'
   )
   AND stats.outstanding > 0
   AND l.total_paid < CASE
     WHEN l.total_payable > 0 THEN l.total_payable
     ELSE l.approved_amount
   END
   AND NOT EXISTS (
     SELECT 1 FROM audit_event ae
      WHERE ae.entity_type = 'loan'
        AND ae.entity_id = l.id::text
        AND ae.action IN ('loans.loan.settled', 'loans.loan.written_off', 'loans.loan.waived')
   );

-- 3. Re-attach FD lien if the restored loan had an active FD lien that was auto-released without staff attribution
UPDATE fd_lien fl
   SET status = 'active', released_on = NULL, updated_at = now()
 WHERE fl.status = 'released'
   AND fl.released_by IS NULL
   AND fl.fd_account_id IN (
     SELECT against_fd_account_id FROM loan
      WHERE status IN ('active', 'overdue')
        AND against_fd_account_id IS NOT NULL
   );

UPDATE fd_account fa
   SET status = 'under_lien',
       lien_amount = COALESCE((
         SELECT SUM(fl.lien_amount) FROM fd_lien fl
          WHERE fl.fd_account_id = fa.id AND fl.status = 'active'
       ), fa.lien_amount),
       updated_at = now()
 WHERE fa.id IN (
   SELECT against_fd_account_id FROM loan
    WHERE status IN ('active', 'overdue')
      AND against_fd_account_id IS NOT NULL
 )
 AND EXISTS (
   SELECT 1 FROM fd_lien fl WHERE fl.fd_account_id = fa.id AND fl.status = 'active'
 )
 AND fa.status = 'active';

COMMIT;
