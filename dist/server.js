import 'dotenv/config';
import express from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import { env } from './config/env.js';
import { corsOptions } from './config/cors.js';
import { requestId } from './middleware/request-id.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { apiRateLimiter } from './middleware/rate-limiter.js';
import { healthRouter } from './modules/health/health.routes.js';
import { authRouter, identityRouter } from './modules/identity/identity.routes.js';
import { syncRouter } from './modules/sync/sync.routes.js';
import { customersRouter } from './modules/customers/customers.routes.js';
import { depositsRouter } from './modules/deposits/deposits.routes.js';
import { rdRouter } from './modules/rd/rd.routes.js';
import { fdRouter } from './modules/fd/fd.routes.js';
import { loansRouter } from './modules/loans/loans.routes.js';
import { withdrawalsRouter } from './modules/withdrawals/withdrawals.routes.js';
import { agentsRouter } from './modules/agents/agents.routes.js';
import { collectionsRouter } from './modules/collections/collections.routes.js';
import { reconciliationRouter } from './modules/reconciliation/reconciliation.routes.js';
import { reportsRouter } from './modules/reports/reports.routes.js';
import { auditRouter } from './modules/audit/audit.routes.js';
import { notificationsRouter } from './modules/notifications/notifications.routes.js';
import { scheduleEODJobs } from './core/jobs/scheduler.js';
import { settingsRouter } from './modules/settings/settings.routes.js';
import { dashboardRouter } from './modules/dashboard/dashboard.routes.js';
import { query } from './database/client.js';
import { backfillUnpostedCollections } from './modules/collections/collections.service.js';
const app = express();
app.disable('x-powered-by');
app.use(helmet());
app.use(cors(corsOptions));
app.use(compression());
// Request correlation id must be assigned before body parsing so even parse
// failures carry a requestId in the error envelope.
app.use(requestId);
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false, limit: '50kb' }));
// Liveness/health endpoints are exempt so probes are never throttled.
app.get('/live', (_request, response) => response.status(200).json({ status: 'ok' }));
app.use('/api/v1/health', healthRouter);
// Global per-IP rate limiting for all API traffic (spec §28.10).
app.use('/api/v1', apiRateLimiter);
// Identity & access management (spec §7) — auth (session/token/device registry)
// and staff/role administration. Both mount under the shared API rate limiter.
app.use('/api/v1/auth', authRouter);
app.use('/api/v1/identity', identityRouter);
// Offline sync & mobile support (spec §20) — agent-facing submission status
// surface, per-agent sync summary, and device conflict escalation. Push/pull
// endpoints live with their owning modules (collections / agents).
app.use('/api/v1/sync', syncRouter);
// Customer registry (spec §8) — profile CRUD, status, transfer, KYC approval,
// nominee, consents, complaints, duplicate merge, death notification, documents.
app.use('/api/v1/customers', customersRouter);
// Deposits / savings (spec §9) — deposit products, savings accounts (open /
// edit / freeze / close / reopen / approve), ledger postings, adjustments,
// statements.
app.use('/api/v1/deposits', depositsRouter);
// Recurring deposits (spec §10) — RD schemes, accounts (open / schedule /
// instalment payments / penalty waiver / reschedule / close early /
// surplus-transfer / approvals).
app.use('/api/v1/rd', rdRouter);
// Fixed deposits (spec §11) — FD rate cards, accounts (open / lien / close
// early / maturity action / loan against FD / history).
app.use('/api/v1/fd', fdRouter);
// Loans (spec §12) — products, applications (apply / recommend / approve),
// disburse, schedule, repayments, corrections, reschedule, settle, write-off,
// transfer, waiver, surplus-release, statements.
app.use('/api/v1/loans', loansRouter);
// Withdrawals (spec §13) — request, approve, reject, pay, confirm, change,
// history. High-value (> ₹2,00,000) approvals route to the President.
app.use('/api/v1/withdrawals', withdrawalsRouter);
// Agents (spec §15) — onboarding, status, assignments, route exchange,
// out-of-area approval, devices, performance.
app.use('/api/v1/agents', agentsRouter);
// Collections (spec §14) — idempotent submission from the agent mobile app,
// status, visits, review, reversal, duplicate deletion, allocation,
// emergency approvals, reports.
app.use('/api/v1/collections', collectionsRouter);
// Reconciliation (spec §16) — day close, cash handover, denominations,
// counting, digital settlement, differences, reopen / lock / escalate.
app.use('/api/v1/reconciliation', reconciliationRouter);
// Reports (spec §17) — catalogue, generate, download, share, customer
// statements.
app.use('/api/v1/reports', reportsRouter);
// Audit trail (spec §21) — append-only; M.D.-only query surface.
app.use('/api/v1/audit', auditRouter);
// Notifications (spec §18) — templates, outbox, delivery logs, retry and
// cancel actions, and the internal enqueue surface used by other modules.
app.use('/api/v1/notifications', notificationsRouter);
// Settings (spec §22) — organisation profile, branches, holidays, app
// settings and their change history.
app.use('/api/v1/settings', settingsRouter);
// Dashboard (spec §23) — read-only aggregation: today's overview, pending
// work, per-agent performance and recent transactions (role-scoped).
app.use('/api/v1/dashboard', dashboardRouter);
app.use(notFoundHandler);
app.use(errorHandler);
async function runSelfHealingMigrations() {
    try {
        await query(`
      UPDATE number_sequence 
         SET reset_period = 'never' 
       WHERE entity_type LIKE 'receipt_%';
    `);
        const sequences = [
            { type: 'receipt_loan', prefix: 'RCPT-LN' },
            { type: 'receipt_rd', prefix: 'RCPT-RD' },
            { type: 'receipt_dd', prefix: 'RCPT-DD' },
            { type: 'receipt_sb', prefix: 'RCPT-SB' },
            { type: 'receipt_daily', prefix: 'RCPT-D' },
            { type: 'receipt_monthly', prefix: 'RCPT-M' },
        ];
        for (const seq of sequences) {
            const res = await query(`SELECT MAX(SUBSTRING(receipt_number FROM '[0-9]+')::BIGINT) as max_val
           FROM collection_receipt
          WHERE receipt_number LIKE $1`, [`${seq.prefix}%`]);
            const maxVal = res.rows[0]?.max_val ? Number(res.rows[0].max_val) : 0;
            if (maxVal > 0) {
                await query(`UPDATE number_sequence
              SET next_value = GREATEST(next_value, $1 + 1)
            WHERE entity_type = $2`, [maxVal, seq.type]);
            }
        }
        // Ensure savings_account number sequence uses prefix SBA
        await query(`
      UPDATE number_sequence
         SET prefix = 'SBA'
       WHERE entity_type = 'savings_account';
    `);
        // Rename SAV-DLY product to avoid confusion with Daily Deposit (DD)
        await query(`
      UPDATE deposit_product
         SET name = 'Doorstep Bachat Khata (Doorstep Savings)',
             description = 'Doorstep collection savings account for daily/regular-income customers'
       WHERE code = 'SAV-DLY';
    `);
        // Convert any savings accounts created under SAV-STD or SAV-DLY that were mistakenly assigned DDA numbers
        try {
            await query(`
        UPDATE savings_account
           SET account_number = REPLACE(account_number, 'DDA', 'SBA')
         WHERE product_id IN (SELECT id FROM deposit_product WHERE code IN ('SAV-STD', 'SAV-DLY'))
           AND account_number LIKE 'DDA%';
      `);
        }
        catch (migErr) {
            console.warn('Notice: savings_account DDA->SBA fix:', migErr);
        }
        // Update loan product, FD rate card, savings, and RD ceilings to 2 Crore (₹2,00,00,000.00)
        try {
            await query(`
        UPDATE fd_rate_card
           SET max_amount = 20000000.00
         WHERE max_amount < 20000000.00;

        UPDATE loan_product
           SET max_amount = 20000000.00
         WHERE max_amount < 20000000.00;

        UPDATE deposit_product
           SET max_balance = 20000000.00
         WHERE max_balance IS NOT NULL AND max_balance < 20000000.00;

        UPDATE rd_scheme
           SET max_instalment_amount = 20000000.00
         WHERE max_instalment_amount IS NOT NULL AND max_instalment_amount < 20000000.00;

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
      `);
            console.log('Ceilings for FD, Loans, Savings, and RD successfully raised to 2,00,00,000 (2 Crore) in DB constraints and tables.');
        }
        catch (migErr) {
            console.warn('Notice: deposit & loan ceiling constraint update:', migErr);
        }
        // Restore any loan (e.g. Ninad Harsulkar's new loan) that was wrongfully settled despite unpaid balance
        try {
            await query(`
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
      `);
            console.log('Self-healing: verified and restored any prematurely settled loans with remaining balance.');
        }
        catch (restoreErr) {
            console.warn('Notice: loan restoration check:', restoreErr);
        }
        // Auto-settle ONLY genuinely fully paid loans (total_paid >= total_payable) and clear unearned schedule balances
        try {
            await query(`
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
      `);
            console.log('Self-healing: fully paid loans auto-settled and phantom balances cleared.');
        }
        catch (migErr) {
            console.warn('Notice: loan auto-settlement self-healing check:', migErr);
        }
        // Ensure collection_entry posted_at column exists
        await query(`
      ALTER TABLE collection_entry ADD COLUMN IF NOT EXISTS posted_at TIMESTAMPTZ;
      ALTER TABLE collection_entry ADD COLUMN IF NOT EXISTS posted_reference TEXT;
      CREATE INDEX IF NOT EXISTS idx_collection_posted ON collection_entry(posted_at) WHERE NOT is_deleted;
    `);
        // Re-close any savings / daily deposit accounts that were previously closed/deleted
        // (closed_on IS NOT NULL, not explicitly reopened, zero balance) but accidentally
        // resurrected by earlier startup sync. Real open accounts always have closed_on IS NULL.
        try {
            await query(`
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
      `);
            console.log('Self-healing: restored closed status for previously deleted/closed savings accounts.');
        }
        catch (closeErr) {
            console.warn('Notice: savings_account closed status sync:', closeErr);
        }
        // Ensure ONLY pending_approval savings accounts are activated (never re-open closed or frozen accounts)
        await query(`
      UPDATE savings_account
         SET status = 'active',
             approved_on = COALESCE(approved_on, opened_on, CURRENT_DATE),
             approved_by = COALESCE(approved_by, opened_by)
       WHERE status = 'pending_approval'
         AND closed_on IS NULL;
    `);
        // Backfill any unposted collections to their respective product accounts
        const backfillResult = await backfillUnpostedCollections();
        if (backfillResult.totalFound > 0) {
            console.log(`Backfilled ${backfillResult.totalApplied}/${backfillResult.totalFound} collections to account ledgers.`);
        }
        // Ensure organisation table has the exact official registration number
        try {
            await query(`
        UPDATE organisation
           SET registration_number = 'Yavatmal/RSR/CR/2026/0659'
         WHERE registration_number IS NULL 
            OR registration_number != 'Yavatmal/RSR/CR/2026/0659';
      `);
            console.log('Organisation registration number verified & synced: Yavatmal/RSR/CR/2026/0659');
        }
        catch (orgErr) {
            console.warn('Notice: organisation registration number sync:', orgErr);
        }
        // Grant full loan creation/approval, collection review/approval, and withdrawal approval permissions
        // to clerk and cashier in DB (permission table columns are: code, description)
        try {
            await query(`
        INSERT INTO permission (code, description)
        VALUES
          ('loans.read', 'View loan applications, loans, schedules, and repayments'),
          ('loans.write', 'Create loan applications, record repayments'),
          ('loans.approve', 'Recommend and approve loans within limits'),
          ('collections.read', 'View collections and agent submissions'),
          ('collections.write', 'Submit and review collections'),
          ('withdrawals.read', 'View withdrawal requests and history'),
          ('withdrawals.create', 'Create withdrawal requests'),
          ('withdrawals.approve', 'Approve regular withdrawal requests (up to ₹2,00,000)')
        ON CONFLICT (code) DO NOTHING;

        INSERT INTO role_permission (role_id, permission_id)
        SELECT r.id, p.id
          FROM role r
          CROSS JOIN permission p
         WHERE r.code = 'clerk'
           AND p.code IN (
             'customers.read', 'customers.write',
             'deposits.read', 'deposits.write',
             'loans.read', 'loans.write', 'loans.approve',
             'withdrawals.read', 'withdrawals.create',
             'collections.read', 'collections.write',
             'reports.read', 'agents.read'
           )
        ON CONFLICT DO NOTHING;

        INSERT INTO role_permission (role_id, permission_id)
        SELECT r.id, p.id
          FROM role r
          CROSS JOIN permission p
         WHERE r.code = 'cashier'
           AND p.code IN (
             'customers.read', 'customers.write',
             'deposits.read', 'deposits.write',
             'loans.read', 'loans.write', 'loans.approve',
             'withdrawals.read', 'withdrawals.create', 'withdrawals.approve',
             'collections.read', 'collections.write',
             'reconciliation.read', 'reconciliation.write',
             'reports.read', 'agents.read'
           )
        ON CONFLICT DO NOTHING;
      `);
            console.log('Granted clerk and cashier permissions for loans, collections, and withdrawals in DB.');
        }
        catch (permErr) {
            console.warn('Notice: grant clerk/cashier permissions migration:', permErr);
        }
        console.log('Self-healing migrations: receipt sequences, savings accounts & doorstep collections configured and synced.');
    }
    catch (err) {
        console.warn('Self-healing migration notice:', err);
    }
}
app.listen(env.port, async () => {
    console.log(`API listening on port ${env.port}`);
    // Self-heal sequence monotonicity and collision resilience
    await runSelfHealingMigrations();
    // Initialize BullMQ EOD schedules
    if (env.isProduction || env.nodeEnv === 'development') {
        await scheduleEODJobs();
    }
});
export { app };
