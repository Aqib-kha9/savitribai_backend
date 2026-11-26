-- Migration 021: Raise upper limits for Savings, FD, Loans, and RD to 2 Crore (₹2,00,00,000.00)

-- 1. Fixed Deposits: Raise rate card ceiling to 2 Crore
UPDATE fd_rate_card
   SET max_amount = 20000000.00
 WHERE max_amount < 20000000.00;

-- Drop any existing deposit_amount constraint on fd_account and raise ceiling to 2 Crore
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN (
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'fd_account'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%deposit_amount%'
    ) LOOP
        EXECUTE 'ALTER TABLE fd_account DROP CONSTRAINT IF EXISTS ' || quote_ident(r.conname);
    END LOOP;
END $$;

ALTER TABLE fd_account ADD CONSTRAINT fd_account_deposit_amount_check CHECK (deposit_amount >= 1000.00 AND deposit_amount <= 20000000.00);

-- 2. Loans: Raise loan product maximum amounts to 2 Crore
UPDATE loan_product
   SET max_amount = 20000000.00
 WHERE max_amount < 20000000.00;

-- 3. Savings: Raise deposit product maximum balance ceiling to 2 Crore
UPDATE deposit_product
   SET max_balance = 20000000.00
 WHERE max_balance IS NOT NULL AND max_balance < 20000000.00;

-- 4. Recurring Deposits: Raise RD scheme maximum instalment amount to 2 Crore
UPDATE rd_scheme
   SET max_instalment_amount = 20000000.00
 WHERE max_instalment_amount IS NOT NULL AND max_instalment_amount < 20000000.00;
