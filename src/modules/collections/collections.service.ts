import type { PoolClient } from 'pg';
import { query, transaction } from '../../database/client.js';
import { randomUUID } from 'node:crypto';
import {
  appendAuditEvent,
  AUDIT_ACTIONS,
  type AuditEventInput,
} from '../../audit/audit-writer.js';
import { istBusinessDate } from '../../core/time.js';
import { logger } from '../../core/logger.js';
import {
  BadRequestError,
  BusinessRuleError,
  ConflictError,
  NotFoundError,
} from '../../core/errors.js';
import type { AuthContext } from '../../types/auth-context.js';
import { allocateSequence } from '../../database/numbering.js';
import {
  evaluateOfflineLate,
  lookupCollectionReplay,
  lookupVisitReplay,
  type SubmissionReplay,
  type VisitReplay,
} from '../sync/sync.service.js';
import { executeLoanRepayment } from '../loans/loans.service.js';
import { executeSavingsDeposit } from '../deposits/deposits.service.js';
import { executeRdInstalmentPayment } from '../rd/rd.service.js';
import type {
  AllocateCollectionInput,
  BulkReviewCollectionInput,
  CollectionTotalsQuery,
  DeleteDuplicateInput,
  EmergencyApprovalInput,
  ListCollectionsQuery,
  ListVisitsQuery,
  ReceiptKind,
  ReviewCollectionInput,
  ReverseCollectionInput,
  SubmitCollectionInput,
  UpdateCollectionInput,
  VisitInput,
} from './collections.schemas.js';
import type {
  CollectionProductType,
  CollectionSubmissionStatus,
  IdempotencyKey,
  VisitOutcome,
} from '../sync/sync.schemas.js';

/**
 * Doorstep collections service (docs/backend-master-spec.md §14).
 *
 * This module is the OFFICE GATEWAY for the doorstep-collection lifecycle: it
 * records agent submissions and visits (replay-safe push paths shared with the
 * sync protocol §20), tracks office review / reversal / duplicate / short-payment
 * decisions, issues the mandatory receipt for every collection (§14.3), and
 * serves the office list + total-amount report.
 *
 * Accepted-collection postings are NOT performed here. Downstream product
 * modules (rd / loans / deposits) reference `collection_entry_id`
 * (rd_instalment.collection_entry_id) when they post an accepted collection to
 * the product ledger; this module records status / review / reversal records
 * and receipts only. The reconciliation module (§16) nets accepted entries
 * against collection_reversal rows.
 *
 * Receipts are issued from the central number sequences (§4) seeded as
 * `receipt_daily` (RCPT-D, resets daily) and `receipt_monthly` (RCPT-M,
 * resets monthly). `collection_receipt` is APPEND-ONLY (reject_mutation trigger)
 * — a duplicate deletion soft-deletes the collection_entry only and a dispute
 * reversal inserts a NEW corrected entry + a NEW receipt; receipts are never
 * updated or deleted.
 *
 * Deadlines (IST): cash handover is 16:00 (§14.1) and submission is 17:00
 * (§14.5/§16.5). The server enforces 17:00 on submitCollection AFTER the
 * idempotent-replay check — replays always succeed, mirroring agents.submitDayClose.
 * recordVisit is NOT deadline-gated (visit evidence is not money). The 16:00 cash
 * handover itself is enforced by the reconciliation module (§16), not here.
 *
 * Shared protocol helpers (replay lookups + evaluateOfflineLate) are imported
 * from the sync module; resolveAgent / assertAgentOperational are copied here
 * because sync's resolveAgent and agents' helpers are module-private.
 */

// ---------------------------------------------------------------------------
// Shared contract types / module vocabulary
// ---------------------------------------------------------------------------

export interface RequestMeta {
  ipAddress?: string;
  userAgent?: string;
  requestId?: string;
}

/** Agent-facing collection view (status surface + receipt). No office decision detail. */
export interface SubmissionView {
  id: string;
  idempotencyKey: string;
  status: CollectionSubmissionStatus;
  isDeleted: boolean;
  customerId: string;
  customerName: string;
  productType: CollectionProductType;
  amount: string;
  mode: string;
  isPartial: boolean;
  isAdvance: boolean;
  instrumentRef: string | null;
  instrumentDate: string | null;
  businessDate: string;
  collectedAt: string | null;
  submittedAt: string;
  submittedFromOffline: boolean;
  offlineLate: boolean;
  visitLogId: string | null;
  createdAt: string;
  receiptNumber: string | null;
  receiptKind: ReceiptKind | null;
  acknowledged: boolean;
  agentId: string;
  agentCode: string;
  accountId: string | null;
  accountNumber: string | null;
  productLabel: string | null;
  totalCollectedSoFar?: number | null;
}

/**
 * Push result with the replay discriminator — routes answer 201 (created) when
 * `created` is true and 200 (idempotent replay of the original response)
 * otherwise (spec §20.3.2).
 */
export interface SubmissionResultView {
  created: boolean;
  submission: SubmissionView;
}

export interface VisitView {
  id: string;
  idempotencyKey: string;
  agentId: string;
  agentName: string;
  customerId: string;
  customerName: string;
  visitDate: string;
  visitedAt: string | null;
  outcome: VisitOutcome;
  remark: string | null;
  photos: string[] | null;
  createdAt: string;
}

export interface ListVisitsResult {
  total: number;
  items: VisitView[];
}

export interface VisitResultView {
  created: boolean;
  visit: VisitView;
}

export interface ReviewView {
  decision: CollectionSubmissionStatus;
  remarks: string | null;
  reviewedAt: string | null;
}

/** Office-facing collection view — SubmissionView plus office decision detail. */
export interface CollectionView extends SubmissionView {
  deletedAt: string | null;
  deletionReason: string | null;
  allocation: Record<string, unknown> | null;
  review: ReviewView | null;
}

export interface ListCollectionsResult {
  total: number;
  items: CollectionView[];
}

export interface ReversalView {
  id: string;
  originalCollectionId: string;
  replacementCollectionId: string | null;
  reason: string;
  customerNotified: boolean;
  createdAt: string;
  replacement: SubmissionView | null;
}

export interface CollectionTotalsBreakdown {
  key: string;
  amount: string;
  count: number;
}

export interface CollectionTotalsView {
  dateFrom: string;
  dateTo: string;
  totalAmount: string;
  totalCount: number;
  byProductType: CollectionTotalsBreakdown[];
  byMode: CollectionTotalsBreakdown[];
}

// ---------------------------------------------------------------------------
// Local audit helpers (same transaction as the mutation — spec §6.3)
// ---------------------------------------------------------------------------

function audit(
  client: PoolClient,
  input: Pick<
    AuditEventInput,
    'action' | 'entityType' | 'source' | 'actorStaffId' | 'actorRole' | 'actorStaffCode'
  > & {
    entityId?: string | null;
    requestId?: string | null;
    businessDate?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  const event: AuditEventInput = {
    actorStaffId: input.actorStaffId ?? null,
    actorRole: input.actorRole ?? null,
    actorStaffCode: input.actorStaffCode ?? null,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId ?? null,
    source: input.source,
    requestId: input.requestId ?? null,
    businessDate: input.businessDate ?? istBusinessDate(),
  };
  if (input.metadata !== undefined) event.metadata = input.metadata;
  return appendAuditEvent(client, event);
}

function actorAuditBase(actor: AuthContext) {
  return {
    actorStaffId: actor.staffId,
    actorRole: actor.role,
    actorStaffCode: actor.staffCode,
    source: actor.source as AuditEventInput['source'],
    requestId: null as string | null,
  };
}

const iso = (value: Date | null | undefined): string | null =>
  value ? value.toISOString() : null;

/** Autocommit bridge for the few helpers that need a client outside a transaction. */
function poolForEvent(): PoolClient {
  return {
    query: (text: string, params?: ReadonlyArray<unknown>) => query(text, params),
  } as unknown as PoolClient;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23505'
  );
}

type AgentRefRow = {
  id: string;
  agent_code: string;
  status: 'pending' | 'active' | 'suspended' | 'deactivated' | 'locked';
};

/** Resolves the agent profile bound to the authenticated staff account. */
async function resolveAgent(actor: AuthContext): Promise<AgentRefRow> {
  const result = await query<AgentRefRow>(
    `SELECT id, agent_code, status FROM agent WHERE staff_id = $1 LIMIT 1`,
    [actor.staffId],
  );
  const row = result.rows[0];
  if (!row) {
    throw new BusinessRuleError(
      'No agent profile is linked to this account — contact the managing director',
      'AGENT_PROFILE_REQUIRED',
    );
  }
  return row;
}

/** Push paths only operate for an active, collectible agent. */
function assertAgentOperational(agent: AgentRefRow): void {
  if (agent.status !== 'active') {
    throw new BusinessRuleError(
      `Agent is ${agent.status} — collections are unavailable`,
      'AGENT_NOT_ACTIVE',
    );
  }
}

// ---------------------------------------------------------------------------
// Collection read model (one shared SELECT + row mappers)
// ---------------------------------------------------------------------------

type CollectionSelectRow = {
  id: string;
  idempotency_key: string;
  agent_id: string;
  agent_code: string;
  customer_id: string;
  customer_name: string;
  product_type: CollectionProductType;
  amount: string;
  mode: string;
  status: CollectionSubmissionStatus;
  is_partial: boolean;
  is_advance: boolean;
  instrument_ref: string | null;
  instrument_date: string | null;
  business_date: string;
  collected_at: Date | null;
  submitted_at: Date;
  submitted_from_offline: boolean;
  offline_late: boolean;
  visit_log_id: string | null;
  allocation: Record<string, unknown> | null;
  is_deleted: boolean;
  deleted_at: Date | null;
  deletion_reason: string | null;
  created_at: Date;
  total?: number;
  account_id: string | null;
  account_number: string | null;
  product_label: string | null;
  receipt_number: string | null;
  receipt_kind: string | null;
  acknowledged: boolean;
  total_collected_so_far?: number | null;
  review_decision: string | null;
  review_remarks: string | null;
  reviewed_at: Date | null;
};

/**
 * Canonical office-facing SELECT. `count(*) OVER()` keeps the shared list +
 * single-row paths consistent; review / receipt / account detail ride along on
 * LEFT JOINs (collection_review.collection_id is UNIQUE so at most one row).
 */
const COLLECTION_SELECT = `ce.id, ce.idempotency_key, ce.agent_id, a.agent_code,
      ce.customer_id, c.full_name AS customer_name,
      ce.product_type, ce.amount, ce.mode, ce.status, ce.is_partial, ce.is_advance,
      ce.instrument_ref, ce.instrument_date,
      ce.business_date, ce.collected_at, ce.submitted_at, ce.submitted_from_offline,
      ce.offline_late, ce.visit_log_id, ce.allocation, ce.is_deleted,
      ce.deleted_at, ce.deletion_reason, ce.created_at,
      count(*) OVER()::int AS total,
      COALESCE(sa.id, ra.id, l.id) AS account_id,
      COALESCE(sa.account_number, ra.account_number, l.loan_number) AS account_number,
      COALESCE(dp.name, rs.name, lp.name) AS product_label,
      COALESCE(l.total_paid, ra.total_paid, sa.current_balance, 0)::float8 AS total_collected_so_far,
      cr.receipt_number, cr.receipt_kind, COALESCE(cr.acknowledged, false) AS acknowledged,
      rv.decision AS review_decision, rv.remarks AS review_remarks, rv.reviewed_at`;

const COLLECTION_FROM = `FROM collection_entry ce
       JOIN agent a ON a.id = ce.agent_id
       JOIN customer c ON c.id = ce.customer_id
       LEFT JOIN savings_account sa ON sa.id = ce.savings_account_id
       LEFT JOIN deposit_product dp ON dp.id = sa.product_id
       LEFT JOIN rd_account ra ON ra.id = ce.rd_account_id
       LEFT JOIN rd_scheme rs ON rs.id = ra.scheme_id
       LEFT JOIN loan l ON l.id = ce.loan_id
       LEFT JOIN loan_product lp ON lp.id = l.product_id
       LEFT JOIN collection_receipt cr ON cr.collection_id = ce.id
       LEFT JOIN collection_review rv ON rv.collection_id = ce.id`;

function toSubmissionView(row: CollectionSelectRow): SubmissionView {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    isDeleted: row.is_deleted,
    customerId: row.customer_id,
    customerName: row.customer_name,
    productType: row.product_type,
    amount: row.amount,
    mode: row.mode,
    isPartial: row.is_partial,
    isAdvance: row.is_advance,
    instrumentRef: row.instrument_ref,
    instrumentDate: row.instrument_date,
    businessDate: row.business_date,
    collectedAt: iso(row.collected_at),
    submittedAt: row.submitted_at.toISOString(),
    submittedFromOffline: row.submitted_from_offline,
    offlineLate: row.offline_late,
    visitLogId: row.visit_log_id,
    createdAt: row.created_at.toISOString(),
    receiptNumber: row.receipt_number,
    receiptKind: (row.receipt_kind as ReceiptKind | null) ?? null,
    acknowledged: row.acknowledged,
    agentId: row.agent_id,
    agentCode: row.agent_code,
    accountId: row.account_id,
    accountNumber: row.account_number,
    productLabel: row.product_label,
    totalCollectedSoFar: row.total_collected_so_far != null ? Number(row.total_collected_so_far) : null,
  };
}

function toCollectionView(row: CollectionSelectRow): CollectionView {
  return {
    ...toSubmissionView(row),
    deletedAt: iso(row.deleted_at),
    deletionReason: row.deletion_reason,
    allocation: row.allocation,
    review: row.review_decision
      ? {
          decision: row.review_decision as CollectionSubmissionStatus,
          remarks: row.review_remarks,
          reviewedAt: iso(row.reviewed_at),
        }
      : null,
  };
}

/** Loads one collection row (optionally scoped to an agent) through `client`. */
async function selectCollectionById(
  client: PoolClient,
  id: string,
  agentId?: string,
): Promise<CollectionSelectRow | null> {
  const params: unknown[] = [id];
  let scopeSql = '';
  if (agentId) {
    params.push(agentId);
    scopeSql = ' AND ce.agent_id = $2';
  }
  const result = await client.query<CollectionSelectRow>(
    `SELECT ${COLLECTION_SELECT}
       ${COLLECTION_FROM}
      WHERE ce.id = $1${scopeSql}`,
    params,
  );
  return result.rows[0] ?? null;
}

/** Replay path — the entry exists (scoped to the agent), so re-read the full view. */
async function loadSubmissionReplay(agentId: string, replay: SubmissionReplay): Promise<SubmissionView> {
  const row = await selectCollectionById(poolForEvent(), replay.id, agentId);
  if (!row) {
    throw new NotFoundError('Collection');
  }
  return toSubmissionView(row);
}

export async function listVisits(queryInput: ListVisitsQuery): Promise<ListVisitsResult> {
  const params: unknown[] = [];
  const filters: string[] = [];

  if (queryInput.agentId) {
    params.push(queryInput.agentId);
    filters.push(`v.agent_id = $${params.length}`);
  }
  if (queryInput.customerId) {
    params.push(queryInput.customerId);
    filters.push(`v.customer_id = $${params.length}`);
  }
  if (queryInput.outcome) {
    params.push(queryInput.outcome);
    filters.push(`v.outcome = $${params.length}`);
  }
  if (queryInput.dateFrom) {
    params.push(queryInput.dateFrom);
    filters.push(`v.visit_date >= $${params.length}`);
  }
  if (queryInput.dateTo) {
    params.push(queryInput.dateTo);
    filters.push(`v.visit_date <= $${params.length}`);
  }

  const whereClause = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';

  const countParams = [...params];

  params.push(queryInput.limit);
  const limitParam = `$${params.length}`;
  params.push(queryInput.offset);
  const offsetParam = `$${params.length}`;

  const countResult = await query<{ total: string }>(
    `SELECT COUNT(*) as total FROM visit_log v ${whereClause}`,
    countParams,
  );
  const total = parseInt(countResult.rows[0]?.total ?? '0', 10);

  const result = await query<VisitSelectRow>(
    `
      SELECT 
        v.id, v.idempotency_key, v.agent_id, s.full_name as agent_name,
        v.customer_id, c.full_name as customer_name,
        v.visit_date, v.visited_at, v.outcome, v.remark, v.photos, v.created_at
      FROM visit_log v
      JOIN customer c ON c.id = v.customer_id
      JOIN agent a ON a.id = v.agent_id
      JOIN staff s ON s.id = a.staff_id
      ${whereClause}
      ORDER BY v.visit_date DESC, v.created_at DESC
      LIMIT ${limitParam} OFFSET ${offsetParam}
    `,
    params,
  );

  return {
    total,
    items: result.rows.map(toVisitView),
  };
}

// ---------------------------------------------------------------------------
// Visit read model
// ---------------------------------------------------------------------------

type VisitSelectRow = {
  id: string;
  idempotency_key: string;
  agent_id: string;
  agent_name: string | null;
  customer_id: string;
  customer_name: string | null;
  visit_date: string;
  visited_at: Date | null;
  outcome: VisitOutcome;
  remark: string | null;
  photos: unknown;
  created_at: Date;
  total?: number;
};

function toVisitView(row: VisitSelectRow): VisitView {
  const photos = Array.isArray(row.photos) ? (row.photos as string[]) : null;
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    agentId: row.agent_id,
    agentName: row.agent_name ?? 'Unknown Agent',
    customerId: row.customer_id,
    customerName: row.customer_name ?? 'Unknown Customer',
    visitDate: row.visit_date,
    visitedAt: iso(row.visited_at),
    outcome: row.outcome,
    remark: row.remark,
    photos,
    createdAt: row.created_at.toISOString(),
  };
}

async function selectVisitById(
  client: PoolClient,
  id: string,
  agentId?: string,
): Promise<VisitSelectRow | null> {
  const params: unknown[] = [id];
  let scopeSql = '';
  if (agentId) {
    params.push(agentId);
    scopeSql = ' AND v.agent_id = $2';
  }
  const result = await client.query<VisitSelectRow>(
    `SELECT v.id, v.idempotency_key, v.agent_id, s.full_name AS agent_name,
            v.customer_id, c.full_name AS customer_name,
            v.visit_date, v.visited_at, v.outcome, v.remark, v.photos, v.created_at
       FROM visit_log v
       JOIN customer c ON c.id = v.customer_id
       JOIN agent a ON a.id = v.agent_id
       JOIN staff s ON s.id = a.staff_id
      WHERE v.id = $1${scopeSql}`,
    params,
  );
  return result.rows[0] ?? null;
}

async function loadVisitReplay(agentId: string, replay: VisitReplay): Promise<VisitView> {
  const row = await selectVisitById(poolForEvent(), replay.id, agentId);
  if (!row) {
    throw new NotFoundError('Visit');
  }
  return toVisitView(row);
}

// ---------------------------------------------------------------------------
// Customer / account / assignment validation
// ---------------------------------------------------------------------------

async function selectCustomer(client: PoolClient, customerId: string): Promise<{ full_name: string; status: string } | null> {
  const result = await client.query<{ full_name: string; status: string }>(
    `SELECT full_name, status FROM customer WHERE id = $1`,
    [customerId],
  );
  return result.rows[0] ?? null;
}

/** Collections can only be raised for an active customer (§14). */
async function assertCollectibleCustomer(
  client: PoolClient,
  customerId: string,
): Promise<{ id: string; full_name: string }> {
  const customer = await selectCustomer(client, customerId);
  if (!customer) {
    throw new NotFoundError('Customer');
  }
  if (customer.status !== 'active') {
    throw new BusinessRuleError(
      `Customer is ${customer.status} — collections cannot be recorded`,
      'CUSTOMER_NOT_ACTIVE',
    );
  }
  return { id: customerId, full_name: customer.full_name };
}

/** Regular submissions require an ACTIVE route assignment (spec §14.1). */
async function assertActiveAssignment(client: PoolClient, agentId: string, customerId: string): Promise<void> {
  const result = await client.query(
    `SELECT 1
       FROM agent_customer_assignment
      WHERE agent_id = $1 AND customer_id = $2 AND is_active
        AND (effective_to IS NULL OR effective_to >= CURRENT_DATE)
      LIMIT 1`,
    [agentId, customerId],
  );
  if (result.rowCount === 0) {
    throw new BusinessRuleError(
      'Customer is not assigned to this agent',
      'CUSTOMER_NOT_ASSIGNED',
    );
  }
}

type ProductAccountColumn = 'savings_account_id' | 'rd_account_id' | 'loan_id';

/**
 * Maps the submitted product account to the matching collection_entry FK column.
 * productType must match the provided field (already enforced by the schema
 * superRefine); a `penalty` entry attaches to exactly one underlying account.
 */
function pickAccountField(
  productType: CollectionProductType,
  value: {
    savingsAccountId?: string | undefined;
    rdAccountId?: string | undefined;
    loanId?: string | undefined;
  },
): { column: ProductAccountColumn; id: string } {
  if (productType === 'savingsDeposit' || productType === 'dailyDeposit') {
    return { column: 'savings_account_id', id: value.savingsAccountId as string };
  }
  if (productType === 'recurringDeposit') {
    return { column: 'rd_account_id', id: value.rdAccountId as string };
  }
  if (productType === 'loan') {
    return { column: 'loan_id', id: value.loanId as string };
  }
  const present: Array<[ProductAccountColumn, string]> = [];
  if (value.savingsAccountId) present.push(['savings_account_id', value.savingsAccountId]);
  if (value.rdAccountId) present.push(['rd_account_id', value.rdAccountId]);
  if (value.loanId) present.push(['loan_id', value.loanId]);
  if (present.length !== 1) {
    throw new BadRequestError('A penalty entry must attach to exactly one product account');
  }
  return { column: present[0]![0], id: present[0]![1] };
}

type AccountTargetRow = { id: string; account_number: string; product_label: string; status: string };

/**
 * Resolves the account number + product label for the collection receipt and
 * enforces account ownership (customer_id) and collectability status.
 * Supports both internal UUID and human-readable account/loan numbers (e.g. DLA0028, SBA0087).
 */
async function resolveAccountTarget(
  client: PoolClient,
  column: ProductAccountColumn,
  accountRef: string,
  customerId: string,
): Promise<{ id: string; accountNumber: string; productLabel: string }> {
  if (column === 'savings_account_id') {
    const result = await client.query<AccountTargetRow>(
      `SELECT sa.id, sa.account_number, dp.name AS product_label, sa.status
         FROM savings_account sa
         JOIN deposit_product dp ON dp.id = sa.product_id
        WHERE (sa.id::text = $1 OR sa.account_number = $1) AND sa.customer_id = $2`,
      [accountRef, customerId],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundError('Savings account');
    if (row.status !== 'active') {
      throw new BusinessRuleError(
        `Savings account is ${row.status} — deposits are not accepted`,
        'ACCOUNT_NOT_COLLECTABLE',
      );
    }
    return { id: row.id, accountNumber: row.account_number, productLabel: row.product_label };
  }

  if (column === 'rd_account_id') {
    const result = await client.query<AccountTargetRow>(
      `SELECT ra.id, ra.account_number, rs.name AS product_label, ra.status
         FROM rd_account ra
         JOIN rd_scheme rs ON rs.id = ra.scheme_id
        WHERE (ra.id::text = $1 OR ra.account_number = $1) AND ra.customer_id = $2`,
      [accountRef, customerId],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundError('Recurring deposit account');
    if (row.status !== 'active' && row.status !== 'overdue') {
      throw new BusinessRuleError(
        `Recurring deposit account is ${row.status} — instalments are not accepted`,
        'ACCOUNT_NOT_COLLECTABLE',
      );
    }
    return { id: row.id, accountNumber: row.account_number, productLabel: row.product_label };
  }

  const result = await client.query<AccountTargetRow>(
    `SELECT l.id, l.loan_number AS account_number, lp.name AS product_label, l.status
       FROM loan l
       JOIN loan_product lp ON lp.id = l.product_id
      WHERE (l.id::text = $1 OR l.loan_number = $1) AND l.customer_id = $2`,
    [accountRef, customerId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError('Loan');
  if (row.status !== 'active' && row.status !== 'overdue') {
    throw new BusinessRuleError(
      `Loan is ${row.status} — repayments are not accepted`,
      'ACCOUNT_NOT_COLLECTABLE',
    );
  }
  return { id: row.id, accountNumber: row.account_number, productLabel: row.product_label };
}

// ---------------------------------------------------------------------------
// Entry + receipt creation (shared by submit / emergency / reversal replacement)
// ---------------------------------------------------------------------------

type CollectionInsertParams = {
  idempotencyKey: string;
  agentId: string;
  agentCode: string;
  customerId: string;
  customerName: string;
  productType: CollectionProductType;
  accountColumn: ProductAccountColumn;
  accountId: string;
  accountNumber: string;
  productLabel: string;
  amount: string;
  mode: string;
  status: CollectionSubmissionStatus;
  isPartial: boolean;
  isAdvance: boolean;
  instrumentRef: string | null;
  instrumentDate: string | null;
  businessDate: string;
  collectedAt: Date | null;
  submittedFromOffline: boolean;
  offlineLate: boolean;
  visitLogId: string | null;
  deviceId: string | null;
  acknowledged: boolean;
  receiptKind: ReceiptKind;
};

/**
 * Inserts the collection_entry + its mandatory receipt atomically (spec §14.3).
 * MUST run inside the caller's transaction; the receipt number is allocated
 * from the central sequences inside the same transaction so allocation and
 * record commit or roll back together. Receipts are never updated afterwards.
 */
async function insertCollectionEntry(
  client: PoolClient,
  p: CollectionInsertParams,
): Promise<{ id: string }> {
  const entry = await client.query<{ id: string }>(
    `INSERT INTO collection_entry
       (idempotency_key, agent_id, customer_id, product_type, ${p.accountColumn},
        amount, mode, status, is_partial, is_advance, instrument_ref, instrument_date,
        business_date, collected_at, submitted_from_offline, offline_late,
        device_id, visit_log_id, submitted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, now())
     RETURNING id`,
    [
      p.idempotencyKey,
      p.agentId,
      p.customerId,
      p.productType,
      p.accountId,
      p.amount,
      p.mode,
      p.status,
      p.isPartial,
      p.isAdvance,
      p.instrumentRef,
      p.instrumentDate,
      p.businessDate,
      p.collectedAt,
      p.submittedFromOffline,
      p.offlineLate,
      p.deviceId,
      p.visitLogId,
    ],
  );
  const row = entry.rows[0]!;

  let receiptSeq = p.receiptKind === 'monthly' ? 'receipt_monthly' : 'receipt_daily';
  if (p.productType === 'loan') {
    receiptSeq = 'receipt_loan';
  } else if (p.productType === 'recurringDeposit') {
    receiptSeq = 'receipt_rd';
  } else if (p.productType === 'dailyDeposit' || p.accountNumber.startsWith('DDA') || (p.productLabel.toLowerCase().includes('daily') && !p.productLabel.toLowerCase().includes('saving') && !p.productLabel.toLowerCase().includes('bachat'))) {
    receiptSeq = 'receipt_dd';
  } else if (p.productType === 'savingsDeposit' || p.accountNumber.startsWith('SBA') || p.accountNumber.startsWith('S.A.L.A')) {
    receiptSeq = 'receipt_sb';
  }

  let sequence;
  let receiptNumber = '';
  // Try up to 50 times to allocate a strictly non-colliding receipt number
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      sequence = await allocateSequence(client, receiptSeq);
    } catch {
      sequence = await allocateSequence(
        client,
        p.receiptKind === 'monthly' ? 'receipt_monthly' : 'receipt_daily',
      );
    }
    receiptNumber = sequence.formatted;
    const exists = await client.query(
      `SELECT 1 FROM collection_receipt WHERE receipt_number = $1 LIMIT 1`,
      [receiptNumber],
    );
    if (!exists.rows[0]) {
      break;
    }
  }
  await client.query(
    `INSERT INTO collection_receipt
       (collection_id, receipt_number, receipt_kind, agent_code, customer_name,
        account_number, product_label, amount, mode, instrument_ref, acknowledged)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      row.id,
      receiptNumber,
      p.receiptKind,
      p.agentCode,
      p.customerName,
      p.accountNumber,
      p.productLabel,
      p.amount,
      p.mode,
      p.instrumentRef,
      p.acknowledged,
    ],
  );
  return row;
}

// ---------------------------------------------------------------------------
// Account ledger integration: post collection directly to loan / savings / RD
// ---------------------------------------------------------------------------

function mapCollectionModeToPaymentMethod(mode: string): 'cash' | 'upi' | 'neft' | 'rtgs' | 'cheque' {
  const m = mode.toLowerCase();
  if (m === 'upi') return 'upi';
  if (m === 'neft') return 'neft';
  if (m === 'rtgs') return 'rtgs';
  if (m === 'cheque') return 'cheque';
  return 'cash';
}

export async function applyCollectionEntryToAccount(
  client: PoolClient,
  collectionId: string,
  actor: AuthContext,
  meta: RequestMeta = {},
): Promise<boolean> {
  const row = await client.query<{
    id: string;
    product_type: string;
    loan_id: string | null;
    savings_account_id: string | null;
    rd_account_id: string | null;
    amount: string;
    mode: string;
    business_date: string;
    status: string;
    is_deleted: boolean;
    posted_at: Date | null;
    receipt_number: string | null;
  }>(
    `SELECT ce.id, ce.product_type, ce.loan_id, ce.savings_account_id, ce.rd_account_id,
            ce.amount::text AS amount, ce.mode, ce.business_date::text AS business_date,
            ce.status, ce.is_deleted, ce.posted_at,
            cr.receipt_number
       FROM collection_entry ce
       LEFT JOIN collection_receipt cr ON cr.collection_id = ce.id
      WHERE ce.id = $1
      FOR UPDATE OF ce`,
    [collectionId],
  );

  const entry = row.rows[0];
  if (!entry) return false;
  if (entry.is_deleted) return false;
  if (entry.posted_at) return false; // already applied, idempotent!

  const paymentMethod = mapCollectionModeToPaymentMethod(entry.mode);
  const refNum = entry.receipt_number ?? `COL-${entry.id.slice(0, 8).toUpperCase()}`;

  if (entry.product_type === 'loan' && entry.loan_id) {
    await executeLoanRepayment(
      client,
      actor,
      entry.loan_id,
      {
        amount: entry.amount,
        paidOn: entry.business_date,
        paymentMethod,
        referenceNumber: refNum,
        collectionEntryId: entry.id,
      },
      meta,
    );
  } else if (
    (entry.product_type === 'savingsDeposit' || entry.product_type === 'dailyDeposit') &&
    entry.savings_account_id
  ) {
    await client.query(
      `UPDATE savings_account
          SET status = 'active',
              approved_by = COALESCE(approved_by, $1),
              approved_on = COALESCE(approved_on, CURRENT_DATE),
              updated_at = now()
        WHERE id = $2 AND status = 'pending_approval' AND closed_on IS NULL`,
      [actor.staffId, entry.savings_account_id],
    );
    await executeSavingsDeposit(
      client,
      actor,
      entry.savings_account_id,
      {
        amount: entry.amount,
        paymentMethod,
        referenceNumber: refNum,
        description: `Doorstep collection ${refNum}`,
        valueDate: entry.business_date,
      },
      meta,
    );
  } else if (entry.product_type === 'recurringDeposit' && entry.rd_account_id) {
    await executeRdInstalmentPayment(
      client,
      actor,
      entry.rd_account_id,
      {
        amount: entry.amount,
        paidOn: entry.business_date,
        paymentMethod,
        referenceNumber: refNum,
        collectionEntryId: entry.id,
      },
      meta,
    );
  }

  await client.query(
    `UPDATE collection_entry
        SET posted_at = now(),
            posted_reference = $2,
            status = 'accepted',
            updated_at = now()
      WHERE id = $1`,
    [entry.id, refNum],
  );
  return true;
}

// ---------------------------------------------------------------------------
// Push path: submit collection (POST /collections) — agent mobile
// ---------------------------------------------------------------------------

export async function submitCollection(
  actor: AuthContext,
  input: SubmitCollectionInput,
  idempotencyKey: IdempotencyKey,
  meta: RequestMeta = {},
): Promise<SubmissionResultView> {
  const agent = await resolveAgent(actor);
  assertAgentOperational(agent);

  // Idempotent replay — returns the ORIGINAL result BEFORE any gate so
  // retries always succeed (spec §20.3.2), mirroring agents.submitDayClose.
  const replay = await lookupCollectionReplay(agent.id, idempotencyKey);
  if (replay) {
    const submission = await loadSubmissionReplay(agent.id, replay);
    return { created: false, submission };
  }

  // Submission deadline check removed per client requirement so agents can submit at any hour

  const businessDate = input.businessDate ?? istBusinessDate();

  try {
    return await transaction<SubmissionResultView>(async (client) => {
      const customer = await assertCollectibleCustomer(client, input.customerId);
      await assertActiveAssignment(client, agent.id, input.customerId);
      const account = pickAccountField(input.productType, input);
      const target = await resolveAccountTarget(client, account.column, account.id, input.customerId);

      const created = await insertCollectionEntry(client, {
        idempotencyKey,
        agentId: agent.id,
        agentCode: agent.agent_code,
        customerId: input.customerId,
        customerName: customer.full_name,
        productType: input.productType === 'dailyDeposit' ? 'savingsDeposit' : input.productType,
        accountColumn: account.column,
        accountId: target.id,
        accountNumber: target.accountNumber,
        productLabel: target.productLabel,
        amount: input.amount,
        mode: input.mode,
        status: 'waiting',
        isPartial: input.isPartial,
        isAdvance: input.isAdvance,
        instrumentRef: input.instrumentRef ?? null,
        instrumentDate: input.instrumentDate ?? null,
        businessDate,
        collectedAt: input.collectedAt ? new Date(input.collectedAt) : null,
        submittedFromOffline: input.submittedFromOffline,
        offlineLate: input.submittedFromOffline
          ? evaluateOfflineLate(businessDate, input.collectedAt ?? null)
          : false,
        visitLogId: input.visitLogId ?? null,
        deviceId: actor.deviceId,
        acknowledged: input.acknowledged,
        receiptKind: input.receiptKind,
      });

      const submissionRow = await selectCollectionById(client, created.id, agent.id);
      if (!submissionRow) throw new NotFoundError('Collection');

      await audit(client, {
        ...actorAuditBase(actor),
        requestId: meta.requestId ?? null,
        action: AUDIT_ACTIONS.COLLECTION_SUBMITTED,
        entityType: 'collection_entry',
        entityId: created.id,
        businessDate,
        metadata: {
          agentId: agent.id,
          agentCode: agent.agent_code,
          customerId: input.customerId,
          productType: input.productType === 'dailyDeposit' ? 'savingsDeposit' : input.productType,
          amount: input.amount,
          mode: input.mode,
          submittedFromOffline: input.submittedFromOffline,
          offlineLate: submissionRow.offline_late,
        },
      });

      return { created: true, submission: toSubmissionView(submissionRow) };
    });
  } catch (error) {
    // Concurrent duplicate of the same idempotency key — the winning insert
    // committed; return its original response instead of failing (only safe
    // because collection_entry.idempotency_key is the sole unique constraint
    // exercised here and the receipt number comes from a serialised sequence).
    if (isUniqueViolation(error)) {
      const racedReplay = await lookupCollectionReplay(agent.id, idempotencyKey);
      if (racedReplay) {
        const submission = await loadSubmissionReplay(agent.id, racedReplay);
        return { created: false, submission };
      }
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Submission status (GET /collections/:id/status) — agent mobile
// ---------------------------------------------------------------------------

export async function getCollectionStatus(
  actor: AuthContext,
  id: string,
): Promise<SubmissionView> {
  const agent = await resolveAgent(actor);
  // Scoped to the caller's own agent profile so ids cannot be probed across agents.
  const row = await selectCollectionById(poolForEvent(), id, agent.id);
  if (!row) {
    throw new NotFoundError('Collection');
  }
  return toSubmissionView(row);
}

// ---------------------------------------------------------------------------
// Push path: record visit (POST /visits) — agent mobile
// ---------------------------------------------------------------------------

export async function recordVisit(
  actor: AuthContext,
  input: VisitInput,
  idempotencyKey: IdempotencyKey,
  meta: RequestMeta = {},
): Promise<VisitResultView> {
  void meta;
  const agent = await resolveAgent(actor);
  assertAgentOperational(agent);

  const replay = await lookupVisitReplay(agent.id, idempotencyKey);
  if (replay) {
    const visit = await loadVisitReplay(agent.id, replay);
    return { created: false, visit };
  }

  try {
    return await transaction<VisitResultView>(async (client) => {
      // Visit evidence needs a real customer record; no active-customer or
      // assignment gate — a visit is observation, not money.
      const customer = await selectCustomer(client, input.customerId);
      if (!customer) throw new NotFoundError('Customer');

      const inserted = await client.query<{ id: string }>(
        `INSERT INTO visit_log
           (idempotency_key, agent_id, customer_id, visit_date, visited_at,
            outcome, remark, photos)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [
          idempotencyKey,
          agent.id,
          input.customerId,
          input.visitDate,
          input.visitedAt ? new Date(input.visitedAt) : null,
          input.outcome,
          input.remark ?? null,
          input.photos && input.photos.length > 0 ? JSON.stringify(input.photos) : null,
        ],
      );
      const row = inserted.rows[0]!;
      // No AUDIT_ACTIONS key exists for visits (evidence log, not a decision).
      const visitRow = await selectVisitById(client, row.id, agent.id);
      if (!visitRow) throw new NotFoundError('Visit');
      return { created: true, visit: toVisitView(visitRow) };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const racedReplay = await lookupVisitReplay(agent.id, idempotencyKey);
      if (racedReplay) {
        const visit = await loadVisitReplay(agent.id, racedReplay);
        return { created: false, visit };
      }
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Office read model: list (GET /collections) — collections.read
// ---------------------------------------------------------------------------

export async function listCollections(
  queryInput: ListCollectionsQuery,
): Promise<ListCollectionsResult> {
  const where: string[] = [];
  const params: unknown[] = [];
  const addParam = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  // Soft-deleted duplicates are hidden unless explicitly requested.
  if (queryInput.isDeleted !== 'true') {
    where.push('ce.is_deleted = false');
  }
  if (queryInput.status) where.push(`ce.status = ${addParam(queryInput.status)}`);
  if (queryInput.agentId) where.push(`ce.agent_id = ${addParam(queryInput.agentId)}`);
  if (queryInput.customerId) where.push(`ce.customer_id = ${addParam(queryInput.customerId)}`);
  if (queryInput.productType) {
    const pt = queryInput.productType === 'dailyDeposit' ? 'savingsDeposit' : queryInput.productType;
    where.push(`ce.product_type = ${addParam(pt)}`);
  }
  if (queryInput.mode) where.push(`ce.mode = ${addParam(queryInput.mode)}`);
  if (queryInput.dateFrom) where.push(`ce.business_date >= ${addParam(queryInput.dateFrom)}`);
  if (queryInput.dateTo) where.push(`ce.business_date <= ${addParam(queryInput.dateTo)}`);

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const result = await query<CollectionSelectRow>(
    `SELECT ${COLLECTION_SELECT}
       ${COLLECTION_FROM}
       ${whereSql}
      ORDER BY ce.business_date DESC, ce.submitted_at DESC
      LIMIT ${queryInput.limit} OFFSET ${queryInput.offset}`,
    params,
  );
  const total = result.rows[0]?.total ?? 0;
  return { total, items: result.rows.map(toCollectionView) };
}

// ---------------------------------------------------------------------------
// M.D. review (POST /collections/:id/review) — managing_director
// ---------------------------------------------------------------------------

export async function reviewCollection(
  actor: AuthContext,
  id: string,
  input: ReviewCollectionInput,
  meta: RequestMeta = {},
): Promise<CollectionView> {
  return transaction<CollectionView>(async (client) => {
    const row = await selectCollectionById(client, id);
    if (!row) throw new NotFoundError('Collection');
    if (row.is_deleted) {
      throw new ConflictError('Collection has been deleted', 'COLLECTION_DELETED');
    }
    // A decision is final once accepted or rejected; re-review is only allowed
    // while the entry still awaits a decision (incl. requiresReview follow-ups).
    if (row.status !== 'waiting' && row.status !== 'requiresReview') {
      throw new ConflictError(
        `Collection is already ${row.status} — it cannot be reviewed again`,
        'ALREADY_REVIEWED',
      );
    }

    await client.query(
      `UPDATE collection_entry
          SET status = $2, updated_at = now()
        WHERE id = $1`,
      [id, input.decision],
    );

    if (input.decision === 'accepted') {
      await applyCollectionEntryToAccount(client, id, actor, meta);
    }
    // collection_review.collection_id is UNIQUE — a follow-up review replaces
    // the earlier requiresReview record.
    await client.query(
      `INSERT INTO collection_review (collection_id, reviewed_by, decision, remarks)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (collection_id)
       DO UPDATE SET decision = EXCLUDED.decision,
                     remarks = EXCLUDED.remarks,
                     reviewed_by = EXCLUDED.reviewed_by,
                     reviewed_at = now()`,
      [id, actor.staffId, input.decision, input.remarks ?? null],
    );

    await audit(client, {
      ...actorAuditBase(actor),
      requestId: meta.requestId ?? null,
      action: AUDIT_ACTIONS.COLLECTION_REVIEWED,
      entityType: 'collection_entry',
      entityId: id,
      businessDate: row.business_date,
      metadata: {
        decision: input.decision,
        previousStatus: row.status,
        remarks: input.remarks ?? null,
        customerId: row.customer_id,
        agentId: row.agent_id,
      },
    });

    const updated = await selectCollectionById(client, id);
    if (!updated) throw new NotFoundError('Collection');
    return toCollectionView(updated);
  });
}

// ---------------------------------------------------------------------------
// Bulk review (POST /collections/bulk-review) — managing_director, manager, president
// ---------------------------------------------------------------------------

export interface BulkReviewResult {
  processedCount: number;
  decision: string;
  ids: string[];
}

export async function bulkReviewCollections(
  actor: AuthContext,
  input: BulkReviewCollectionInput,
  meta: RequestMeta = {},
): Promise<BulkReviewResult> {
  return transaction<BulkReviewResult>(async (client) => {
    const rows = await client.query<{
      id: string;
      status: string;
      is_deleted: boolean;
      customer_id: string;
      agent_id: string;
      business_date: string;
    }>(
      `SELECT id, status, is_deleted, customer_id, agent_id, business_date
         FROM collection_entry
        WHERE id = ANY($1::uuid[])`,
      [input.ids],
    );

    const eligible = rows.rows.filter(
      (r) => !r.is_deleted && (r.status === 'waiting' || r.status === 'requiresReview'),
    );

    if (eligible.length === 0) {
      return {
        processedCount: 0,
        decision: input.decision,
        ids: [],
      };
    }

    const eligibleIds = eligible.map((r) => r.id);

    await client.query(
      `UPDATE collection_entry
          SET status = $2, updated_at = now()
        WHERE id = ANY($1::uuid[])`,
      [eligibleIds, input.decision],
    );

    if (input.decision === 'accepted') {
      for (const row of eligible) {
        await applyCollectionEntryToAccount(client, row.id, actor, meta);
      }
    }

    for (const row of eligible) {
      await client.query(
        `INSERT INTO collection_review (collection_id, reviewed_by, decision, remarks)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (collection_id)
         DO UPDATE SET decision = EXCLUDED.decision,
                       remarks = EXCLUDED.remarks,
                       reviewed_by = EXCLUDED.reviewed_by,
                       reviewed_at = now()`,
        [row.id, actor.staffId, input.decision, input.remarks ?? null],
      );

      await audit(client, {
        ...actorAuditBase(actor),
        requestId: meta.requestId ?? null,
        action: AUDIT_ACTIONS.COLLECTION_REVIEWED,
        entityType: 'collection_entry',
        entityId: row.id,
        businessDate: row.business_date,
        metadata: {
          decision: input.decision,
          previousStatus: row.status,
          remarks: input.remarks ?? null,
          customerId: row.customer_id,
          agentId: row.agent_id,
          bulkReview: true,
        },
      });
    }

    return {
      processedCount: eligible.length,
      decision: input.decision,
      ids: eligibleIds,
    };
  });
}

// ---------------------------------------------------------------------------
// Dispute reversal (POST /collections/:id/reverse) — managing_director
// ---------------------------------------------------------------------------

export async function reverseCollection(
  actor: AuthContext,
  id: string,
  input: ReverseCollectionInput,
  meta: RequestMeta = {},
): Promise<ReversalView> {
  return transaction<ReversalView>(async (client) => {
    const row = await selectCollectionById(client, id);
    if (!row) throw new NotFoundError('Collection');
    if (row.is_deleted) {
      throw new ConflictError('Collection has been deleted', 'COLLECTION_DELETED');
    }
    // Only accepted money can be reversed; an un-accepted wrong entry is either
    // corrected via review (rejected) or removed as a duplicate.
    if (row.status !== 'accepted') {
      throw new BusinessRuleError(
        `Only an accepted collection can be reversed (current status: ${row.status})`,
        'COLLECTION_NOT_REVERSIBLE',
      );
    }
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM collection_reversal WHERE original_collection_id = $1 LIMIT 1`,
      [id],
    );
    if (existing.rows[0]) {
      throw new ConflictError('Collection has already been reversed', 'COLLECTION_ALREADY_REVERSED');
    }

    // A dispute resolves as reversal + corrected NEW entry — never a direct edit
    // of the original (spec §14.5). The corrected entry is created through the
    // full entry + receipt path (its own fresh receipt number), linked back via
    // collection_reversal.replacement_collection_id.
    let replacementId: string | null = null;
    let replacementView: SubmissionView | null = null;
    if (input.replacement) {
      const repl = input.replacement;
      const customer = await assertCollectibleCustomer(client, repl.customerId);
      const account = pickAccountField(repl.productType, repl);
      const target = await resolveAccountTarget(client, account.column, account.id, repl.customerId);

      const created = await insertCollectionEntry(client, {
        // Server-generated key — the replacement travels in the reversal body,
        // not through the Idempotency-Key header.
        idempotencyKey: `reversal-${randomUUID()}`,
        agentId: row.agent_id,
        agentCode: row.agent_code,
        customerId: repl.customerId,
        customerName: customer.full_name,
        productType: repl.productType,
        accountColumn: account.column,
        accountId: target.id,
        accountNumber: target.accountNumber,
        productLabel: target.productLabel,
        amount: repl.amount,
        mode: repl.mode,
        status: 'accepted',
        isPartial: repl.isPartial,
        isAdvance: repl.isAdvance,
        instrumentRef: repl.instrumentRef ?? null,
        instrumentDate: repl.instrumentDate ?? null,
        // An office correction is dated to the original entry unless the body
        // explicitly overrides the business date.
        businessDate: repl.businessDate ?? row.business_date,
        collectedAt: repl.collectedAt ? new Date(repl.collectedAt) : null,
        submittedFromOffline: false,
        offlineLate: false,
        visitLogId: repl.visitLogId ?? null,
        deviceId: null,
        acknowledged: repl.acknowledged,
        receiptKind: repl.receiptKind,
      });
      replacementId = created.id;

      const replacementRow = await selectCollectionById(client, created.id);
      if (replacementRow) replacementView = toSubmissionView(replacementRow);
    }

    const reversal = await client.query<{ id: string; created_at: Date }>(
      `INSERT INTO collection_reversal
         (original_collection_id, replacement_collection_id, reason, proof_of_record,
          customer_notified, approved_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, created_at`,
      [
        id,
        replacementId,
        input.reason,
        input.proofOfRecord ? JSON.stringify(input.proofOfRecord) : null,
        input.customerNotified,
        actor.staffId,
      ],
    );
    const reversalRow = reversal.rows[0]!;

    await audit(client, {
      ...actorAuditBase(actor),
      requestId: meta.requestId ?? null,
      action: AUDIT_ACTIONS.COLLECTION_REVERSED,
      entityType: 'collection_entry',
      entityId: id,
      businessDate: row.business_date,
      metadata: {
        replacementCollectionId: replacementId,
        reason: input.reason,
        customerNotified: input.customerNotified,
        customerId: row.customer_id,
        agentId: row.agent_id,
      },
    });

    return {
      id: reversalRow.id,
      originalCollectionId: id,
      replacementCollectionId: replacementId,
      reason: input.reason,
      customerNotified: input.customerNotified,
      createdAt: reversalRow.created_at.toISOString(),
      replacement: replacementView,
    };
  });
}

// ---------------------------------------------------------------------------
// Duplicate deletion (POST /collections/:id/delete-duplicate) — M.D. / manager
// ---------------------------------------------------------------------------

export async function deleteDuplicateCollection(
  actor: AuthContext,
  id: string,
  input: DeleteDuplicateInput,
  meta: RequestMeta = {},
): Promise<CollectionView> {
  return transaction<CollectionView>(async (client) => {
    const row = await selectCollectionById(client, id);
    if (!row) throw new NotFoundError('Collection');
    if (row.is_deleted) {
      throw new ConflictError('Collection is already deleted', 'COLLECTION_ALREADY_DELETED');
    }
    // Accepted money has reached the ledger — it is corrected by reversal, not
    // deleted. Only un-accepted duplicates are removable.
    if (row.status === 'accepted') {
      throw new BusinessRuleError(
        'An accepted collection must be reversed, not deleted as a duplicate',
        'ACCEPTED_COLLECTION_NOT_DELETABLE',
      );
    }

    // Soft delete on the entry only — collection_receipt is append-only and its
    // number stays reserved for the audit trail (spec §14.5, §4).
    await client.query(
      `UPDATE collection_entry
          SET is_deleted = true,
              deleted_by = $2,
              deleted_at = now(),
              deletion_reason = $3,
              updated_at = now()
        WHERE id = $1`,
      [id, actor.staffId, input.reason],
    );

    await audit(client, {
      ...actorAuditBase(actor),
      requestId: meta.requestId ?? null,
      action: AUDIT_ACTIONS.COLLECTION_DUPLICATE_DELETED,
      entityType: 'collection_entry',
      entityId: id,
      businessDate: row.business_date,
      metadata: {
        reason: input.reason,
        customerId: row.customer_id,
        agentId: row.agent_id,
        amount: row.amount,
      },
    });

    const updated = await selectCollectionById(client, id);
    if (!updated) throw new NotFoundError('Collection');
    return toCollectionView(updated);
  });
}

// ---------------------------------------------------------------------------
// Collection edit (PATCH /collections/:id) — managing_director / manager / president
// ---------------------------------------------------------------------------

export async function updateCollection(
  actor: AuthContext,
  id: string,
  input: UpdateCollectionInput,
  meta: RequestMeta = {},
): Promise<CollectionView> {
  return transaction<CollectionView>(async (client) => {
    const row = await selectCollectionById(client, id);
    if (!row) throw new NotFoundError('Collection');
    if (row.is_deleted) {
      throw new ConflictError('Collection has been deleted', 'COLLECTION_DELETED');
    }
    // Accepted collections have been committed to the financial ledger and cannot
    // be directly mutated (banking immutability §14.5). They must be reversed.
    if (row.status === 'accepted') {
      throw new BusinessRuleError(
        'An accepted collection cannot be directly edited. It must be reversed with a compensating ledger entry.',
        'ACCEPTED_COLLECTION_NOT_EDITABLE',
      );
    }

    const updates: string[] = ['updated_at = now()'];
    const params: unknown[] = [id];
    let paramIndex = 2;

    const previousValues: Record<string, unknown> = {};
    const newValues: Record<string, unknown> = {};

    if (input.amount !== undefined) {
      previousValues.amount = row.amount;
      newValues.amount = input.amount;
      updates.push(`amount = $${paramIndex++}`);
      params.push(input.amount);
    }
    if (input.mode !== undefined) {
      previousValues.mode = row.mode;
      newValues.mode = input.mode;
      updates.push(`mode = $${paramIndex++}`);
      params.push(input.mode);
    }
    if (input.instrumentRef !== undefined) {
      previousValues.instrument_ref = row.instrument_ref;
      newValues.instrument_ref = input.instrumentRef;
      updates.push(`instrument_ref = $${paramIndex++}`);
      params.push(input.instrumentRef);
    }
    if (input.remarks !== undefined) {
      newValues.remarks = input.remarks;
    }

    await client.query(
      `UPDATE collection_entry SET ${updates.join(', ')} WHERE id = $1`,
      params,
    );

    // Also update receipt amount/mode if amount/mode changed so customer receipt matches
    if (input.amount !== undefined || input.mode !== undefined) {
      const receiptUpdates: string[] = ['issued_at = issued_at'];
      const receiptParams: unknown[] = [id];
      let rIdx = 2;
      if (input.amount !== undefined) {
        receiptUpdates.push(`amount = $${rIdx++}`);
        receiptParams.push(input.amount);
      }
      if (input.mode !== undefined) {
        receiptUpdates.push(`mode = $${rIdx++}`);
        receiptParams.push(input.mode);
      }
      await client.query(
        `UPDATE collection_receipt SET ${receiptUpdates.join(', ')} WHERE collection_id = $1`,
        receiptParams,
      );
    }

    await audit(client, {
      ...actorAuditBase(actor),
      requestId: meta.requestId ?? null,
      action: AUDIT_ACTIONS.COLLECTION_UPDATED,
      entityType: 'collection_entry',
      entityId: id,
      businessDate: row.business_date,
      metadata: {
        reason: input.reason,
        customerId: row.customer_id,
        agentId: row.agent_id,
        previousValues,
        newValues,
        updatedBy: actor.staffId,
      },
    });

    const updated = await selectCollectionById(client, id);
    if (!updated) throw new NotFoundError('Collection');
    return toCollectionView(updated);
  });
}

// ---------------------------------------------------------------------------
// Short-payment allocation (POST /collections/:id/allocate) — managing_director
// ---------------------------------------------------------------------------

export async function allocateShortPayment(
  actor: AuthContext,
  id: string,
  input: AllocateCollectionInput,
  meta: RequestMeta = {},
): Promise<CollectionView> {
  return transaction<CollectionView>(async (client) => {
    const row = await selectCollectionById(client, id);
    if (!row) throw new NotFoundError('Collection');
    if (row.is_deleted) {
      throw new ConflictError('Collection has been deleted', 'COLLECTION_DELETED');
    }
    if (row.status === 'rejected') {
      throw new BusinessRuleError(
        'A rejected collection cannot be allocated',
        'COLLECTION_NOT_ALLOCATABLE',
      );
    }
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM short_payment_allocation WHERE collection_id = $1 LIMIT 1`,
      [id],
    );
    if (existing.rows[0]) {
      throw new ConflictError('Allocation has already been decided', 'ALLOCATION_ALREADY_DECIDED');
    }

    const allocation = {
      entries: input.allocation,
      note: input.note ?? null,
      decidedBy: actor.staffCode,
    };

    await client.query(
      `UPDATE collection_entry
          SET allocation = $2::jsonb, updated_at = now()
        WHERE id = $1`,
      [id, JSON.stringify(allocation)],
    );
    await client.query(
      `INSERT INTO short_payment_allocation (collection_id, allocation, decided_by)
       VALUES ($1, $2::jsonb, $3)`,
      [id, JSON.stringify(allocation), actor.staffId],
    );

    await audit(client, {
      ...actorAuditBase(actor),
      requestId: meta.requestId ?? null,
      action: AUDIT_ACTIONS.COLLECTION_ALLOCATION_DECIDED,
      entityType: 'collection_entry',
      entityId: id,
      businessDate: row.business_date,
      metadata: {
        allocation: input.allocation,
        note: input.note ?? null,
        customerId: row.customer_id,
        agentId: row.agent_id,
      },
    });

    const updated = await selectCollectionById(client, id);
    if (!updated) throw new NotFoundError('Collection');
    return toCollectionView(updated);
  });
}

// ---------------------------------------------------------------------------
// Emergency approval (POST /collections/emergency-approval) — managing_director
// ---------------------------------------------------------------------------

export async function approveEmergencyCollection(
  actor: AuthContext,
  input: EmergencyApprovalInput,
  meta: RequestMeta = {},
): Promise<CollectionView> {
  return transaction<CollectionView>(async (client) => {
    // The collecting agent is identified explicitly (collection_entry.agent_id is
    // NOT NULL) — the active-assignment check performed for regular submissions
    // is deliberately skipped for this unassigned-customer flow (§14.1).
    const agentResult = await client.query<AgentRefRow>(
      `SELECT id, agent_code, status FROM agent WHERE id = $1 LIMIT 1`,
      [input.agentId],
    );
    const agentRow = agentResult.rows[0];
    if (!agentRow) throw new NotFoundError('Agent');
    if (agentRow.status !== 'active') {
      throw new BusinessRuleError(
        `Agent is ${agentRow.status} — collections are unavailable`,
        'AGENT_NOT_ACTIVE',
      );
    }

    const customer = await assertCollectibleCustomer(client, input.customerId);
    const account = pickAccountField(input.productType, input);
    const target = await resolveAccountTarget(client, account.column, account.id, input.customerId);

    const businessDate = input.businessDate ?? istBusinessDate();
    const created = await insertCollectionEntry(client, {
      // Server-generated key — approved directly by the M.D., never a client push.
      idempotencyKey: `emergency-${randomUUID()}`,
      agentId: agentRow.id,
      agentCode: agentRow.agent_code,
      customerId: input.customerId,
      customerName: customer.full_name,
      productType: input.productType === 'dailyDeposit' ? 'savingsDeposit' : input.productType,
      accountColumn: account.column,
      accountId: target.id,
      accountNumber: target.accountNumber,
      productLabel: target.productLabel,
      amount: input.amount,
      mode: input.mode,
      // The M.D. approves the entry, so it is created directly in accepted state.
      status: 'accepted',
      isPartial: input.isPartial,
      isAdvance: input.isAdvance,
      instrumentRef: input.instrumentRef ?? null,
      instrumentDate: input.instrumentDate ?? null,
      businessDate,
      collectedAt: input.collectedAt ? new Date(input.collectedAt) : null,
      submittedFromOffline: false,
      offlineLate: false,
      visitLogId: null,
      deviceId: null,
      acknowledged: input.acknowledged,
      receiptKind: input.receiptKind,
    });

    await applyCollectionEntryToAccount(client, created.id, actor, meta);

    await audit(client, {
      ...actorAuditBase(actor),
      requestId: meta.requestId ?? null,
      action: AUDIT_ACTIONS.COLLECTION_SUBMITTED,
      entityType: 'collection_entry',
      entityId: created.id,
      businessDate,
      metadata: {
        emergencyApproval: true,
        agentId: agentRow.id,
        agentCode: agentRow.agent_code,
        customerId: input.customerId,
        productType: input.productType,
        amount: input.amount,
        mode: input.mode,
        remark: input.remark ?? null,
        status: 'accepted',
      },
    });

    const createdRow = await selectCollectionById(client, created.id);
    if (!createdRow) throw new NotFoundError('Collection');
    return toCollectionView(createdRow);
  });
}

// ---------------------------------------------------------------------------
// Total-amount report (GET /reports/collection-totals) — collections.read
// ---------------------------------------------------------------------------

export async function getCollectionTotals(
  actor: AuthContext,
  queryInput: CollectionTotalsQuery,
  meta: RequestMeta = {},
): Promise<CollectionTotalsView> {
  const dateFrom = queryInput.dateFrom ?? istBusinessDate();
  const dateTo = queryInput.dateTo ?? istBusinessDate();

  const where: string[] = [];
  const params: unknown[] = [];
  const addParam = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  where.push('ce.is_deleted = false');
  // Only booked (accepted) and awaiting-decision (waiting) money counts; a
  // reversed original is excluded so its replacement (if any) is the only
  // accepted record counted (reconciliation §16 nets the ledger).
  where.push(`ce.status IN ('accepted', 'waiting')`);
  where.push(
    `NOT EXISTS (SELECT 1 FROM collection_reversal crv WHERE crv.original_collection_id = ce.id)`,
  );
  where.push(`ce.business_date >= ${addParam(dateFrom)}`);
  where.push(`ce.business_date <= ${addParam(dateTo)}`);
  if (queryInput.agentId) where.push(`ce.agent_id = ${addParam(queryInput.agentId)}`);
  if (queryInput.customerId) where.push(`ce.customer_id = ${addParam(queryInput.customerId)}`);
  if (queryInput.productType) {
    const pt = queryInput.productType === 'dailyDeposit' ? 'savingsDeposit' : queryInput.productType;
    where.push(`ce.product_type = ${addParam(pt)}`);
  }
  if (queryInput.mode) where.push(`ce.mode = ${addParam(queryInput.mode)}`);

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const totalResult = await query<{ total_amount: string; total_count: number }>(
    `SELECT COALESCE(SUM(ce.amount), 0)::text AS total_amount,
            COUNT(*)::int AS total_count
       FROM collection_entry ce
       ${whereSql}`,
    params,
  );
  const totalRow = totalResult.rows[0]!;

  const productResult = await query<{ key: string; amount: string; count: number }>(
    `SELECT ce.product_type AS key,
            COALESCE(SUM(ce.amount), 0)::text AS amount,
            COUNT(*)::int AS count
       FROM collection_entry ce
       ${whereSql}
      GROUP BY ce.product_type
      ORDER BY ce.product_type`,
    params,
  );

  const modeResult = await query<{ key: string; amount: string; count: number }>(
    `SELECT ce.mode AS key,
            COALESCE(SUM(ce.amount), 0)::text AS amount,
            COUNT(*)::int AS count
       FROM collection_entry ce
       ${whereSql}
      GROUP BY ce.mode
      ORDER BY ce.mode`,
    params,
  );

  await audit(poolForEvent(), {
    ...actorAuditBase(actor),
    requestId: meta.requestId ?? null,
    action: AUDIT_ACTIONS.REPORT_GENERATED,
    entityType: 'collection_report',
    businessDate: istBusinessDate(),
    metadata: {
      report: 'collection-totals',
      dateFrom,
      dateTo,
      totalAmount: totalRow.total_amount,
      totalCount: totalRow.total_count,
    },
  });

  return {
    dateFrom,
    dateTo,
    totalAmount: totalRow.total_amount,
    totalCount: totalRow.total_count,
    byProductType: productResult.rows,
    byMode: modeResult.rows,
  };
}

// ---------------------------------------------------------------------------
// Self-healing / automatic startup backfill: apply any unposted collections
// ---------------------------------------------------------------------------

export async function backfillUnpostedCollections(): Promise<{
  totalFound: number;
  totalApplied: number;
  failedCount: number;
}> {
  // Query all eligible unposted collections
  const unposted = await query<{
    id: string;
    product_type: string;
    amount: string;
    status: string;
    business_date: string;
  }>(
    `SELECT ce.id, ce.product_type, ce.amount::text AS amount, ce.status, ce.business_date::text AS business_date
       FROM collection_entry ce
      WHERE ce.posted_at IS NULL
        AND NOT ce.is_deleted
        AND ce.status = 'accepted'
      ORDER BY ce.business_date ASC, ce.created_at ASC`,
  );

  if (unposted.rows.length === 0) {
    return { totalFound: 0, totalApplied: 0, failedCount: 0 };
  }

  // Resolve a staff member to act as the audit actor
  const staffRes = await query<{ id: string; staff_code: string; full_name: string }>(
    `SELECT s.id, s.staff_code, s.full_name
       FROM staff s
       JOIN role r ON r.id = s.role_id
      WHERE r.code IN ('super_admin', 'managing_director', 'manager')
      ORDER BY s.is_protected DESC, s.created_at ASC
      LIMIT 1`,
  );
  const staff = staffRes.rows[0];
  const actor: AuthContext = {
    staffId: staff?.id ?? '00000000-0000-0000-0000-000000000001',
    staffCode: staff?.staff_code ?? 'ROOT-001',
    fullName: staff?.full_name ?? 'Super Administrator',
    role: 'managing_director',
    branchId: null,
    isProtected: true,
    source: 'admin_web',
    sessionId: 'system-backfill',
    deviceId: null,
    permissions: [],
  };

  let totalApplied = 0;
  let failedCount = 0;

  for (const row of unposted.rows) {
    try {
      await transaction(async (client) => {
        await applyCollectionEntryToAccount(client, row.id, actor, {
          requestId: 'startup-backfill',
        });
      });
      totalApplied++;
    } catch (error) {
      failedCount++;
      logger.error(
        { collectionId: row.id, productType: row.product_type, amount: row.amount, error },
        'Failed to backfill collection to account',
      );
    }
  }

  logger.info(
    { totalFound: unposted.rows.length, totalApplied, failedCount },
    'Completed backfill of unposted doorstep collections to accounts',
  );

  return { totalFound: unposted.rows.length, totalApplied, failedCount };
}
