-- Migration 025: Re-close previously deleted/closed savings and daily deposit accounts
-- Restores status = 'closed' only for accounts that already carry closed_on IS NOT NULL,
-- were never explicitly reopened (reopened_on IS NULL), have zero balance, and have no
-- pending accepted doorstep collections.

BEGIN;

UPDATE savings_account sa
   SET status = 'closed',
       updated_at = now()
 WHERE sa.status = 'active'
   AND sa.closed_on IS NOT NULL
   AND sa.reopened_on IS NULL
   AND sa.current_balance = 0.00
   AND NOT EXISTS (
     SELECT 1 FROM collection_entry ce
      WHERE ce.savings_account_id = sa.id
        AND NOT ce.is_deleted
        AND ce.status = 'accepted'
        AND ce.posted_at IS NULL
   );

COMMIT;
