/**
 * CABMS Worker Route Handlers: Quotations, Immutable Terms Snapshots & Follow-Up Scheduling
 *
 * Implements workspace-scoped quotation lifecycle:
 * - GET    /api/v1/workspaces/:workspaceId/quotations
 * - POST   /api/v1/workspaces/:workspaceId/quotations
 * - GET    /api/v1/workspaces/:workspaceId/quotations/:quoteId
 * - PATCH  /api/v1/workspaces/:workspaceId/quotations/:quoteId
 * - POST   /api/v1/workspaces/:workspaceId/quotations/:quoteId/send
 * - POST   /api/v1/workspaces/:workspaceId/quotations/:quoteId/accept
 * - POST   /api/v1/workspaces/:workspaceId/quotations/:quoteId/refuse
 * - POST   /api/v1/workspaces/:workspaceId/quotations/:quoteId/revoke
 * - POST   /api/v1/workspaces/:workspaceId/quotations/:quoteId/revise
 * - POST   /api/v1/workspaces/:workspaceId/quotations/:quoteId/follow-ups/dispatch
 *
 * And token-verified recipient portal handlers:
 * - GET    /api/v1/public/quotations/:token
 * - POST   /api/v1/public/quotations/:token/accept
 * - POST   /api/v1/public/quotations/:token/refuse
 */

import type { D1Database, D1PreparedStatement } from '../../db/d1.ts';
import { billingStorageReady } from '../../modules/accounting/billingCustomer.ts';
import type { Env, WorkspaceAuthContext } from '../../types.ts';
import {
  authorizeWorkspaceAccess,
  productionAuthenticationService,
  type AuthenticationService,
} from '../auth.ts';
import {
  accessDeniedResponse,
  authenticationRequiredResponse,
  createProblemResponse,
  resourceNotFoundResponse,
  validationErrorResponse,
  internalErrorResponse,
} from '../problem.ts';
import { StructuredLogger } from '../logger.ts';
import { approvedMembership } from '../privilegedApproval.ts';
import { isValidEmailAddress } from '../../services/emailService.ts';

const currentQuotePrivilege = `EXISTS (SELECT 1 FROM workspace_memberships wm
  JOIN users u ON u.id=wm.user_id AND u.disabled=0
  JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
  WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=?
    AND wm.role IN ('office_staff','owner_admin','super_admin') AND ${approvedMembership})`;
const currentQuoteAdmin = currentQuotePrivilege.replace("'office_staff','owner_admin','super_admin'", "'owner_admin','super_admin'");

export interface QuoteEmailDispatchRequest {
  workspaceId: string;
  to: string;
  subject: string;
  textBody: string;
  htmlBody?: string;
  category:
    | 'QUOTE_SENT'
    | 'QUOTE_FOLLOW_UP_STAGE_1'
    | 'QUOTE_FOLLOW_UP_STAGE_2'
    | 'QUOTE_ACCEPTED'
    | 'QUOTE_REFUSED'
    | 'QUOTE_REVOKED';
  referenceId: string;
  requestId: string;
  /** Atomically fences the last step before provider invocation. */
  beginDispatch?: () => Promise<boolean>;
}

export interface QuoteEmailDispatchResult {
  deliveryId: string;
  status: 'SENT' | 'QUEUED' | 'SANDBOX_LOGGED' | 'FAILED' | 'UNCERTAIN';
  transport: string;
  error?: string;
}

export type QuoteEmailDispatcher = (req: QuoteEmailDispatchRequest) => Promise<QuoteEmailDispatchResult>;

export interface QuotationsHandlerOptions {
  emailDispatcher?: QuoteEmailDispatcher;
  /** The dispatcher must invoke beginDispatch after preparation and before transport. */
  fencedDispatcher?: boolean;
  now?: () => Date;
}

export interface QuotationLineItemInput {
  id?: string;
  description: string;
  quantity: number;
  unit_price: number;
}

export interface QuotationLineItemRecord {
  id: string;
  line_order: number;
  description: string;
  quantity: number;
  unit_price_cents: number;
  unit_price: number;
  total_cents: number;
  total: number;
}

export interface QuotationFollowUpRecord {
  id: string;
  quote_id: string;
  stage: 'STAGE_1_COURTESY' | 'STAGE_2_EXPIRY';
  scheduled_date: string;
  status: 'SCHEDULED' | 'SENT' | 'CANCELLED';
  sent_at: string | null;
  channel: string;
  email_delivery_id: string | null;
}

export interface QuotationEventRecord {
  id: string;
  quote_id: string;
  event_type: string;
  actor_user_id: string | null;
  actor_name: string;
  request_id: string | null;
  details: Record<string, unknown> | null;
  created_at: string;
}

export interface QuotationResponse {
  id: string;
  workspace_id: string;
  job_id: string | null;
  customer_id: string | null;
  brand_id: string;
  external_myob_ref: string | null;
  title: string;
  subtotal_cents: number;
  gst_cents: number;
  total_cents: number;
  subtotal: number;
  gst: number;
  total: number;
  terms_template_id: string | null;
  terms_revision_id: string | null;
  terms_version: string | null;
  terms_content_snapshot: string | null;
  frozen_issuer_snapshot: string | null;
  acceptance_status: 'DRAFT' | 'SENT' | 'ACCEPTED' | 'REFUSED' | 'EXPIRED' | 'REVOKED' | 'SUPERSEDED';
  issued_at: string | null;
  expires_at: string | null;
  accepted_at: string | null;
  accepted_by_name: string | null;
  refused_at: string | null;
  refusal_reason: string | null;
  revoked_at: string | null;
  revocation_reason: string | null;
  supersedes_quote_id: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  line_items: QuotationLineItemRecord[];
  follow_ups: QuotationFollowUpRecord[];
  events: QuotationEventRecord[];
}

const BUSINESS_OFFSET_MS = 10 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const QLD_STATEWIDE_HOLIDAYS = new Set<string>([
  // 2026
  '2026-01-01', '2026-01-26', '2026-04-03', '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-04-25', '2026-05-04', '2026-10-05', '2026-12-25', '2026-12-26', '2026-12-28',
  // 2027
  '2027-01-01', '2027-01-26', '2027-03-26', '2027-03-27', '2027-03-28', '2027-03-29',
  '2027-04-25', '2027-04-26', '2027-05-03', '2027-10-04', '2027-12-25', '2027-12-26', '2027-12-27', '2027-12-28',
  // 2028
  '2028-01-01', '2028-01-03', '2028-01-26', '2028-04-14', '2028-04-15', '2028-04-16', '2028-04-17',
  '2028-04-25', '2028-05-01', '2028-10-02', '2028-12-25', '2028-12-26',
]);

const REGIONAL_SHOW_HOLIDAYS: Record<string, Set<string>> = {
  brisbane: new Set(['2026-08-12', '2027-08-11', '2028-08-16']),
  gold_coast: new Set(['2026-08-28', '2027-08-27', '2028-09-01']),
};

export const sandboxQuoteEmailDispatcher: QuoteEmailDispatcher = async req => ({
  deliveryId: `sandbox_email_${crypto.randomUUID()}`,
  status: 'SANDBOX_LOGGED',
  transport: `sandbox_simulated:${req.category}`,
});

function serializeBusinessInstant(date: Date): string {
  return new Date(date.getTime() + BUSINESS_OFFSET_MS).toISOString().replace(/Z$/, '+10:00');
}

function addDaysInstant(isoWithOffset: string, days: number): string {
  const ts = Date.parse(isoWithOffset);
  return serializeBusinessInstant(new Date(ts + days * DAY_MS));
}

function isBusinessDay(ymd: string, region: string): boolean {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const dow = dt.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  if (QLD_STATEWIDE_HOLIDAYS.has(ymd)) return false;
  return !(REGIONAL_SHOW_HOLIDAYS[region]?.has(ymd));
}

function addBusinessDays(startYmd: string, days: number, region: string): string {
  let [year, month, day] = startYmd.split('-').map(Number);
  let added = 0;
  let current = startYmd;
  while (added < days) {
    const next = new Date(Date.UTC(year, month - 1, day + 1, 12, 0, 0));
    year = next.getUTCFullYear();
    month = next.getUTCMonth() + 1;
    day = next.getUTCDate();
    current = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (isBusinessDay(current, region)) added++;
  }
  return current;
}

function calculateFollowUpDates(issuedAt: string, expiresAt: string, region: string): { stage1Date: string; stage2Date: string } {
  const issuedYmd = issuedAt.split('T', 1)[0];
  const expiresYmd = expiresAt.split('T', 1)[0];
  const stage1Date = addBusinessDays(issuedYmd, 3, region);
  let stage2Date = addBusinessDays(issuedYmd, 7, region);
  if (stage2Date >= expiresYmd) {
    let prev = expiresYmd;
    for (let i = 0; i < 7; i++) {
      const [y, m, d] = prev.split('-').map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d - 1, 12, 0, 0));
      prev = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
      if (isBusinessDay(prev, region)) {
        stage2Date = prev;
        break;
      }
    }
  }
  return { stage1Date, stage2Date };
}

function amountToCents(amount: number): bigint {
  if (!Number.isFinite(amount) || amount < 0 || amount > 1e11) {
    throw new RangeError('Amount out of supported currency range');
  }
  const scaled = Math.round(amount * 100);
  if (Math.abs(scaled - amount * 100) > 1e-6) {
    throw new RangeError('Amount must have at most 2 decimal places');
  }
  return BigInt(scaled);
}

function roundedLineTotalCents(quantity: number, unitPriceCents: bigint): bigint {
  // Support fractional quantities up to 4 decimal places with half-up rounding
  const qtyScaled = BigInt(Math.round(quantity * 10000));
  if (qtyScaled <= 0n || Math.abs(Number(qtyScaled) - quantity * 10000) > 1e-4) {
    throw new RangeError('Quantity must be positive with at most 4 decimal places');
  }
  const numerator = qtyScaled * unitPriceCents;
  return (numerator + 5000n) / 10000n;
}

function validateAndComputeLineItems(rawItems: unknown): {
  valid: boolean;
  error?: string;
  items?: Array<{ id: string; description: string; quantity: number; unitPriceCents: number; totalCents: number }>;
  subtotalCents?: number;
  gstCents?: number;
  totalCents?: number;
} {
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 200) {
    return { valid: false, error: 'At least one line item (up to 200) is required' };
  }

  const computed: Array<{ id: string; description: string; quantity: number; unitPriceCents: number; totalCents: number }> = [];
  let subtotalBig = 0n;

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { valid: false, error: `Line item ${i + 1} must be an object` };
    }
    const rec = item as Record<string, unknown>;
    const description = typeof rec.description === 'string' ? rec.description.trim() : '';
    const quantity = typeof rec.quantity === 'number' ? rec.quantity : Number.NaN;
    const unitPrice = typeof rec.unit_price === 'number' ? rec.unit_price : (typeof rec.unitPrice === 'number' ? rec.unitPrice : Number.NaN);

    if (!description || description.length > 500) {
      return { valid: false, error: `Line item ${i + 1} description must be 1..500 characters` };
    }
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return { valid: false, error: `Line item ${i + 1} quantity must be a positive number` };
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      return { valid: false, error: `Line item ${i + 1} unit_price must be a non-negative number` };
    }

    try {
      const unitPriceCents = amountToCents(unitPrice);
      const totalCents = roundedLineTotalCents(quantity, unitPriceCents);
      subtotalBig += totalCents;
      const itemId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim().slice(0, 64) : `ITEM-${String(i + 1).padStart(2, '0')}`;
      computed.push({
        id: itemId,
        description,
        quantity,
        unitPriceCents: Number(unitPriceCents),
        totalCents: Number(totalCents),
      });
    } catch (err) {
      return { valid: false, error: err instanceof Error ? err.message : 'Invalid line item pricing' };
    }
  }

  // Half-up 10% GST on integer cents
  const gstBig = (subtotalBig + 5n) / 10n;
  const totalBig = subtotalBig + gstBig;
  if (totalBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { valid: false, error: 'Quotation total exceeds maximum representable currency range' };
  }

  return {
    valid: true,
    items: computed,
    subtotalCents: Number(subtotalBig),
    gstCents: Number(gstBig),
    totalCents: Number(totalBig),
  };
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

async function recordQuotationEvent(
  db: D1Database,
  workspaceId: string,
  quoteId: string,
  eventType: string,
  actorUserId: string | null,
  actorName: string,
  requestId: string,
  details: Record<string, unknown> | null,
  createdAt: string
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      `qevt_${crypto.randomUUID()}`,
      workspaceId,
      quoteId,
      eventType,
      actorUserId,
      actorName,
      requestId,
      details ? JSON.stringify(details) : null,
      createdAt
    )
    .run();
}

function classifyDispatchFailure(_err: unknown): { status: 'FAILED' | 'UNCERTAIN'; error: string } {
  // An exception does not establish whether the provider accepted the message.
  return { status: 'UNCERTAIN', error: 'Dispatcher failed; delivery outcome is uncertain.' };
}

async function dispatchQuoteEmail(params: {
  db: D1Database;
  emailDispatcher: QuoteEmailDispatcher;
  workspaceId: string;
  quoteId: string;
  externalMyobRef: string | null;
  title: string;
  expiresAt: string;
  recipientEmail: string;
  rawToken: string;
  reqOrigin: string;
  actorUserId: string;
  actorName: string;
  requestId: string;
  nowIso: string;
  beginDispatch?: () => Promise<boolean>;
}): Promise<QuoteEmailDispatchResult | null> {
  const portalUrl = `${params.reqOrigin}/?quote_token=${encodeURIComponent(params.rawToken)}`;
  const apiUrl = `${params.reqOrigin}/api/v1/public/quotations/${encodeURIComponent(params.rawToken)}`;

  let dispatch: QuoteEmailDispatchResult;
  try {
    dispatch = await params.emailDispatcher({
      workspaceId: params.workspaceId,
      to: params.recipientEmail,
      subject: `Quotation ${params.externalMyobRef || params.quoteId}: ${params.title}`,
      textBody: [
        `Please review and accept or refuse your quotation (${params.title}) before ${params.expiresAt}.`,
        `Customer Acceptance Link: ${portalUrl}`,
        `Public Quotation API: ${apiUrl}`,
      ].join('\n'),
      category: 'QUOTE_SENT',
      referenceId: params.quoteId,
      requestId: params.requestId,
      ...(params.beginDispatch ? {beginDispatch: params.beginDispatch} : {}),
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'QuoteDispatchFenceRejected') return null;
    const classified = classifyDispatchFailure(err);
    dispatch = {
      deliveryId: '',
      status: classified.status,
      transport: 'dispatcher_error',
      error: classified.error,
    };
  }

  if (dispatch.error) dispatch = { ...dispatch, error: 'Delivery provider reported an error.' };

  const eventType =
    dispatch.status === 'FAILED'
      ? 'EMAIL_DISPATCH_FAILED'
      : dispatch.status === 'UNCERTAIN'
        ? 'EMAIL_DISPATCH_UNCERTAIN'
        : 'EMAIL_DISPATCHED';

  await recordQuotationEvent(
    params.db,
    params.workspaceId,
    params.quoteId,
    eventType,
    params.actorUserId,
    params.actorName,
    params.requestId,
    {
      category: 'QUOTE_SENT',
      delivery_id: dispatch.deliveryId || null,
      status: dispatch.status,
      transport: dispatch.transport,
      recipient_email: params.recipientEmail,
      ...(dispatch.error ? { error: dispatch.error } : {}),
    },
    params.nowIso
  );

  return dispatch;
}

async function inspectQuoteEmailHistory(
  db: D1Database,
  workspaceId: string,
  quoteId: string
): Promise<{
  hasSucceededDispatch: boolean;
  lastFailedOrUncertainRecipient: string | null;
  hasFailedOrUncertain: boolean;
  latestUnresolved: boolean;
}> {
  const rows = await db
    .prepare(
      `SELECT event_type, details_json
       FROM quotation_events
       WHERE quote_id = ? AND workspace_id = ?
         AND event_type IN ('EMAIL_DISPATCHED', 'EMAIL_DISPATCH_FAILED', 'EMAIL_DISPATCH_UNCERTAIN')
       ORDER BY created_at DESC, rowid DESC`
    )
    .bind(quoteId, workspaceId)
    .all<{ event_type: string; details_json: string | null }>();

  let hasSucceededDispatch = false;
  let hasFailedOrUncertain = false;
  let lastFailedOrUncertainRecipient: string | null = null;

  for (const row of rows.results) {
    let details: Record<string, unknown> | null = null;
    try {
      details = row.details_json ? (JSON.parse(row.details_json) as Record<string, unknown>) : null;
    } catch {
      details = null;
    }
    const status = typeof details?.status === 'string' ? details.status : '';
    if (
      row.event_type === 'EMAIL_DISPATCHED' &&
      (status === 'SENT' || status === 'SANDBOX_LOGGED' || status === 'QUEUED')
    ) {
      hasSucceededDispatch = true;
    } else if (
      row.event_type === 'EMAIL_DISPATCH_FAILED' ||
      row.event_type === 'EMAIL_DISPATCH_UNCERTAIN' ||
      status === 'FAILED' ||
      status === 'UNCERTAIN'
    ) {
      hasFailedOrUncertain = true;
      if (!lastFailedOrUncertainRecipient && typeof details?.recipient_email === 'string') {
        lastFailedOrUncertainRecipient = details.recipient_email;
      }
    }
  }

  let latestUnresolved = false;
  if (rows.results.length) {
    const latest = rows.results[0];
    let status = '';
    try { status = String(JSON.parse(latest.details_json || '{}').status || ''); } catch { /* unknown is not proof of failure */ }
    latestUnresolved = latest.event_type === 'EMAIL_DISPATCH_UNCERTAIN' || status === 'UNCERTAIN' || status === 'QUEUED';
  }
  return { hasSucceededDispatch, hasFailedOrUncertain, lastFailedOrUncertainRecipient, latestUnresolved };
}

async function commitQuotationTerminalTransition(
  db: D1Database,
  update: D1PreparedStatement,
  event: {
    quoteId: string;
    workspaceId: string;
    type: 'ACCEPTED' | 'EXPIRED';
    actorId: string | null;
    actorName: string;
    requestId: string;
    details: Record<string, unknown>;
    now: string;
  },
): Promise<boolean> {
  const eventId = `qevt_${crypto.randomUUID()}`;
  const [transition] = await db.batch([
    update,
    db.prepare(
      `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`
    ).bind(eventId, event.workspaceId, event.quoteId, event.type, event.actorId, event.actorName, event.requestId, JSON.stringify(event.details), event.now),
    db.prepare(
      `UPDATE quotation_follow_ups SET status = 'CANCELLED', updated_at = ?
       WHERE quote_id = ? AND workspace_id = ? AND status = 'SCHEDULED'
         AND EXISTS (SELECT 1 FROM quotation_events WHERE id = ?)`
    ).bind(event.now, event.quoteId, event.workspaceId, eventId),
  ]);
  return transition.meta.changes === 1;
}

async function expireQuoteIfNeeded(
  db: D1Database,
  row: Record<string, unknown>,
  nowIso: string,
  requestId: string
): Promise<Record<string, unknown>> {
  if (
    row.acceptance_status === 'SENT' &&
    typeof row.expires_at === 'string' &&
    Date.parse(nowIso) >= Date.parse(row.expires_at)
  ) {
    const update = db.prepare(
      `UPDATE quotations
       SET acceptance_status = 'EXPIRED', version = version + 1, updated_at = ?
       WHERE id = ? AND workspace_id = ? AND acceptance_status = 'SENT' AND expires_at = ?`
    ).bind(nowIso, row.id, row.workspace_id, row.expires_at);
    await commitQuotationTerminalTransition(db, update, {
      quoteId: String(row.id), workspaceId: String(row.workspace_id), type: 'EXPIRED', actorId: null,
      actorName: 'System', requestId, details: { expires_at: row.expires_at }, now: nowIso,
    });
    const latest = await db
      .prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`)
      .bind(row.id, row.workspace_id)
      .first<Record<string, unknown>>();
    if (latest) return latest;
  }
  return row;
}

// Register resend links by their digest before delivery. All links resolve to the same quotation lifecycle.
const RESEND_LINK_EVENT = 'ACCEPTANCE_LINK_REGISTERED';
const resendLinkId = (tokenHash: string) => `q-link:${tokenHash}`;

async function hydrateQuotation(db: D1Database, row: Record<string, unknown>): Promise<QuotationResponse> {
  const quoteId = String(row.id);
  const workspaceId = String(row.workspace_id);

  const [itemsRes, followUpsRes, eventsRes] = await Promise.all([
    db
      .prepare(
        `SELECT id, line_order, description, quantity, unit_price_cents, total_cents
         FROM quotation_line_items
         WHERE quote_id = ? AND workspace_id = ?
         ORDER BY line_order ASC`
      )
      .bind(quoteId, workspaceId)
      .all<{
        id: string;
        line_order: number;
        description: string;
        quantity: number;
        unit_price_cents: number;
        total_cents: number;
      }>(),
    db
      .prepare(
        `SELECT id, quote_id, stage, scheduled_date, status, sent_at, channel, email_delivery_id
         FROM quotation_follow_ups
         WHERE quote_id = ? AND workspace_id = ?
         ORDER BY stage ASC`
      )
      .bind(quoteId, workspaceId)
      .all<QuotationFollowUpRecord>(),
    db
      .prepare(
        `SELECT id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at
         FROM quotation_events
         WHERE quote_id = ? AND workspace_id = ? AND event_type <> ?
         ORDER BY created_at ASC`
      )
      .bind(quoteId, workspaceId, RESEND_LINK_EVENT)
      .all<{
        id: string;
        quote_id: string;
        event_type: string;
        actor_user_id: string | null;
        actor_name: string;
        request_id: string | null;
        details_json: string | null;
        created_at: string;
      }>(),
  ]);

  const subtotalCents = Number(row.subtotal_cents);
  const gstCents = Number(row.gst_cents);
  const totalCents = Number(row.total_cents);

  return {
    id: quoteId,
    workspace_id: workspaceId,
    job_id: row.job_id == null ? null : String(row.job_id),
    customer_id: (row.customer_id as string | null) ?? null,
    brand_id: String(row.brand_id),
    external_myob_ref: (row.external_myob_ref as string | null) ?? null,
    title: String(row.title),
    subtotal_cents: subtotalCents,
    gst_cents: gstCents,
    total_cents: totalCents,
    subtotal: subtotalCents / 100,
    gst: gstCents / 100,
    total: totalCents / 100,
    terms_template_id: (row.terms_template_id as string | null) ?? null,
    terms_revision_id: (row.terms_revision_id as string | null) ?? null,
    terms_version: (row.terms_version as string | null) ?? null,
    terms_content_snapshot: (row.terms_content_snapshot as string | null) ?? null,
    frozen_issuer_snapshot: (row.frozen_issuer_snapshot as string | null) ?? null,
    acceptance_status: row.acceptance_status as QuotationResponse['acceptance_status'],
    issued_at: (row.issued_at as string | null) ?? null,
    expires_at: (row.expires_at as string | null) ?? null,
    accepted_at: (row.accepted_at as string | null) ?? null,
    accepted_by_name: (row.accepted_by_name as string | null) ?? null,
    refused_at: (row.refused_at as string | null) ?? null,
    refusal_reason: (row.refusal_reason as string | null) ?? null,
    revoked_at: (row.revoked_at as string | null) ?? null,
    revocation_reason: (row.revocation_reason as string | null) ?? null,
    supersedes_quote_id: (row.supersedes_quote_id as string | null) ?? null,
    version: Number(row.version),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    line_items: itemsRes.results.map(item => ({
      ...item,
      unit_price: item.unit_price_cents / 100,
      total: item.total_cents / 100,
    })),
    follow_ups: followUpsRes.results,
    events: eventsRes.results.map(evt => ({
      id: evt.id,
      quote_id: evt.quote_id,
      event_type: evt.event_type,
      actor_user_id: evt.actor_user_id,
      actor_name: evt.actor_name,
      request_id: evt.request_id,
      details: evt.details_json ? (JSON.parse(evt.details_json) as Record<string, unknown>) : null,
      created_at: evt.created_at,
    })),
  };
}

function quoteTerminalConflict(status: string, requestId: string): Response {
  const map: Record<string, { code: string; detail: string }> = {
    DRAFT: { code: 'QUOTE_NOT_SENT', detail: 'Quotation must be sent before customer acceptance or refusal' },
    ACCEPTED: { code: 'ALREADY_ACCEPTED', detail: 'Quotation has already been accepted' },
    REFUSED: { code: 'QUOTE_REFUSED', detail: 'Quotation has already been refused' },
    REVOKED: { code: 'QUOTE_REVOKED', detail: 'Quotation link has been revoked by the office' },
    SUPERSEDED: { code: 'QUOTE_SUPERSEDED', detail: 'Quotation has been superseded by a newer revision' },
    EXPIRED: { code: 'QUOTE_EXPIRED', detail: 'Quotation has expired past its 14-day validity period' },
  };
  const info = map[status] ?? { code: 'CONFLICT', detail: `Action not permitted in ${status} state` };
  return createProblemResponse(409, info.code, 'conflict', 'Conflict', info.detail, requestId);
}

async function authorizeQuoteRole(
  db: D1Database,
  workspaceId: string,
  auth: WorkspaceAuthContext | { userId: string; email: string; displayName: string | null; providerId: string; providerSubjectId: string }
): Promise<WorkspaceAuthContext | null> {
  const membership = await authorizeWorkspaceAccess(db, workspaceId, auth);
  if (!membership || membership.role === 'technician') return null;
  return membership;
}

async function parseJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

async function parseOptionalJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  let raw: string;
  try { raw = await request.clone().text(); } catch { return null; }
  if (!raw.trim()) return {};
  return parseJsonObject(request);
}

function replyJson(value: unknown, requestId: string, status = 200): Response {
  return Response.json(value, { status, headers: { 'X-Request-Id': requestId } });
}

async function quotationJob(db: D1Database, workspaceId: string, jobId: string) {
  if (await billingStorageReady(db)) {
    return db.prepare(`SELECT brand_id,customer_id,customer_id AS matched_customer_id
      FROM accounting_job_billing_customer WHERE workspace_id=? AND job_id=? AND state IN ('UNLINKED','LINKED')`)
      .bind(workspaceId,jobId).first<{brand_id:string;customer_id:string|null;matched_customer_id:string|null}>();
  }
  const { results } = await db.prepare(`
    SELECT t.brand_id, c.id AS customer_id, e.matched_customer_id
    FROM compliance_jobs j
    JOIN job_types t ON t.workspace_id=j.workspace_id AND t.id=j.job_type_id
    LEFT JOIN website_enquiries e ON e.workspace_id=j.workspace_id AND e.converted_job_id=j.id AND e.status='CONVERTED_TO_JOB'
    LEFT JOIN customers c ON c.workspace_id=j.workspace_id AND c.id=e.matched_customer_id
    WHERE j.workspace_id=? AND j.id=?
    LIMIT 2
  `).bind(workspaceId, jobId).all<{ brand_id: string; customer_id: string | null; matched_customer_id: string | null }>();
  return results.length === 1 ? results[0] : null;
}

function invalidQuotationCustomer(requestId: string): Response {
  return validationErrorResponse('Customer must match the selected job', [
    { pointer: '/customer_id', code: 'INVALID', message: 'Choose the customer associated with the job' },
  ], requestId);
}

async function quotationHasCurrentJob(db: D1Database, workspaceId: string, quote: Record<string, unknown>) {
  if (quote.job_id == null) return false;
  const job = await quotationJob(db, workspaceId, String(quote.job_id));
  return job !== null && job.brand_id === quote.brand_id &&
    job.matched_customer_id === job.customer_id && job.customer_id === quote.customer_id;
}

async function quotationHasValidJobIntent(db: D1Database, workspaceId: string, quote: Record<string, unknown>) {
  if (quote.job_id != null) return quotationHasCurrentJob(db, workspaceId, quote);
  if (quote.customer_id == null) return false;
  const status = String(quote.acceptance_status ?? '');
  if (!['DRAFT', 'SENT', 'EXPIRED', 'REFUSED'].includes(status)) return false;
  return Boolean(await db.prepare(`SELECT 1 FROM quotation_job_intents i
    JOIN quotations q ON q.id=i.quote_id AND q.workspace_id=i.workspace_id AND q.customer_id=i.customer_id AND q.brand_id=?
    JOIN job_types t ON t.workspace_id=i.workspace_id AND t.id=i.job_type_id AND t.brand_id=q.brand_id AND t.status='ACTIVE'
    JOIN job_type_compliance_policies p ON p.id=i.policy_id AND p.job_type_id=t.id AND p.status='PUBLISHED' AND t.current_policy_version_id=p.id
    JOIN customers c ON c.workspace_id=i.workspace_id AND c.id=i.customer_id AND c.name=i.customer_name
    JOIN customer_brand_affiliations a ON a.workspace_id=c.workspace_id AND a.customer_id=c.id AND a.brand_id=t.brand_id
    WHERE i.workspace_id=? AND i.quote_id=? AND i.converted_job_id IS NULL AND q.job_id IS NULL AND q.acceptance_status=?`)
    .bind(quote.brand_id,workspaceId,quote.id,status).first());
}

export async function handleQuotations(
  request: Request,
  env: Env,
  workspaceId: string,
  quoteId: string | undefined,
  action: string | undefined,
  requestId: string,
  authentication: AuthenticationService = productionAuthenticationService,
  options: QuotationsHandlerOptions = {}
): Promise<Response> {
  const logger = new StructuredLogger(requestId, workspaceId);
  const nowFn = options.now ?? (() => new Date());
  const nowIso = serializeBusinessInstant(nowFn());
  const emailDispatcher = options.emailDispatcher ?? sandboxQuoteEmailDispatcher;

  const auth = await authentication.authenticateRequest(env.DB, request, env);
  if (!auth) {
    return authenticationRequiredResponse('Valid staff authentication token is required', requestId);
  }

  const membership = await authorizeQuoteRole(env.DB, workspaceId, auth);
  if (!membership) {
    logger.warn('ACCESS_DENIED', 'Quotation access denied for user or role', { fields: { user_id: auth.userId } });
    return accessDeniedResponse('You do not have permission to manage quotations in this workspace', requestId);
  }

  const actorName = auth.displayName || auth.email;
  const url = new URL(request.url);

  try {
    // Collection routes: /quotations
    if (!quoteId) {
      if (request.method === 'GET') {
        const jobIdFilter = url.searchParams.get('job_id');
        const statusFilter = url.searchParams.get('status');
        let sql = `SELECT * FROM quotations WHERE workspace_id = ?`;
        const params: unknown[] = [workspaceId];
        if (jobIdFilter) {
          sql += ` AND job_id = ?`;
          params.push(jobIdFilter);
        }
        if (statusFilter) {
          sql += ` AND acceptance_status = ?`;
          params.push(statusFilter);
        }
        sql += ` ORDER BY created_at DESC, CASE WHEN acceptance_status = 'SUPERSEDED' THEN 1 ELSE 0 END ASC, rowid DESC`;
        const rows = await env.DB.prepare(sql).bind(...params).all<Record<string, unknown>>();
        const hydrated: QuotationResponse[] = [];
        for (const r of rows.results) {
          const updated = await expireQuoteIfNeeded(env.DB, r, nowIso, requestId);
          hydrated.push(await hydrateQuotation(env.DB, updated));
        }
        return replyJson({ quotations: hydrated }, requestId);
      }

      if (request.method === 'POST') {
        const body = await parseJsonObject(request);
        if (!body) return validationErrorResponse('Invalid JSON payload', [], requestId);

        const jobId = typeof body.job_id === 'string' ? body.job_id.trim() : '';
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        if (body.customer_id != null && typeof body.customer_id !== 'string') {
          return invalidQuotationCustomer(requestId);
        }
        if (body.brand_id != null && typeof body.brand_id !== 'string') {
          return validationErrorResponse('Invalid brand', [
            { pointer: '/brand_id', code: 'INVALID', message: 'Brand must be a string' },
          ], requestId);
        }
        const requestedCustomerId = typeof body.customer_id === 'string' && body.customer_id.trim() ? body.customer_id.trim() : null;
        const requestedBrandId = typeof body.brand_id === 'string' ? body.brand_id.trim() : '';
        const externalMyobRef =
          typeof body.external_myob_ref === 'string' && body.external_myob_ref.trim()
            ? body.external_myob_ref.trim()
            : `MYOB-Q-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

        if (!title || title.length > 200) {
          return validationErrorResponse('title is required (1..200 chars)', [{ pointer: '/title', code: 'INVALID', message: 'title is required' }], requestId);
        }

        const calc = validateAndComputeLineItems(body.line_items);
        if (!calc.valid || !calc.items) {
          return validationErrorResponse(calc.error || 'Invalid line items', [{ pointer: '/line_items', code: 'INVALID', message: calc.error || 'Invalid line items' }], requestId);
        }

        let customerId: string | null;
        let brandId: string;
        let jobIntent: { jobTypeId: string; policyId: string; customerName: string; jobTitle: string; siteAddress: string } | null = null;
        if (jobId) {
          const job = await quotationJob(env.DB, workspaceId, jobId);
          if (!job) {
            return validationErrorResponse('Choose a job in this workspace', [
              { pointer: '/job_id', code: 'INVALID', message: 'Job not found in this workspace' },
            ], requestId);
          }
          if (requestedBrandId && requestedBrandId !== job.brand_id) {
            return validationErrorResponse('Brand must match the selected job', [
              { pointer: '/brand_id', code: 'INVALID', message: 'Brand does not match the job' },
            ], requestId);
          }
          if ((job.matched_customer_id && !job.customer_id) ||
              (requestedCustomerId && requestedCustomerId !== job.customer_id)) return invalidQuotationCustomer(requestId);
          customerId = job.customer_id;
          brandId = job.brand_id;
        } else {
          const jobTypeId = typeof body.job_type_id === 'string' ? body.job_type_id.trim() : '';
          const siteAddress = typeof body.site_address === 'string' ? body.site_address.trim() : '';
          const customerName = typeof body.customer_name === 'string' ? body.customer_name.trim() : '';
          const jobTitle = typeof body.job_title === 'string' && body.job_title.trim() ? body.job_title.trim() : title;
          if (!requestedCustomerId || !requestedBrandId || !jobTypeId || !customerName || customerName.length > 200 || !siteAddress || siteAddress.length > 500 || jobTitle.length > 500) {
            return validationErrorResponse('Quote-first requires customer_id, brand_id, job_type_id, customer_name, site_address and a valid job_title.', [], requestId);
          }
          const type = await env.DB.prepare(`SELECT t.id,t.brand_id,p.id AS policy_id,
              (SELECT COUNT(*) FROM job_type_required_forms l LEFT JOIN compliance_legacy_mappings m ON m.legacy_rule_id=l.id AND m.workspace_id=t.workspace_id
               WHERE l.policy_version_id=p.id AND l.required=1 AND m.legacy_rule_id IS NULL) AS missing_count
            FROM job_types t JOIN job_type_compliance_policies p ON p.id=t.current_policy_version_id AND p.job_type_id=t.id
            WHERE t.workspace_id=? AND t.id=? AND t.status='ACTIVE' AND p.status='PUBLISHED'`).bind(workspaceId,jobTypeId)
            .first<{id:string;brand_id:string;policy_id:string;missing_count:number}>();
          const customer = await env.DB.prepare(`SELECT c.id,c.name FROM customers c JOIN customer_brand_affiliations a
            ON a.workspace_id=c.workspace_id AND a.customer_id=c.id WHERE c.workspace_id=? AND c.id=? AND a.brand_id=?`)
            .bind(workspaceId,requestedCustomerId,requestedBrandId).first<{id:string;name:string}>();
          if (!type || type.brand_id !== requestedBrandId || !customer || customer.name !== customerName || type.missing_count > 0) {
            return validationErrorResponse('Choose a customer affiliated with the brand and an active published job type with complete form mappings.', [], requestId);
          }
          customerId = customer.id;
          brandId = requestedBrandId;
          jobIntent = { jobTypeId: type.id, policyId: type.policy_id, customerName, jobTitle, siteAddress };
        }

        // Re-verify membership right before write
        if (!(await authorizeQuoteRole(env.DB, workspaceId, auth))) {
          return accessDeniedResponse('Permission changed', requestId);
        }

        const newQuoteId = `QUOTE-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
        const stmts = [
          env.DB.prepare(
            `INSERT INTO quotations (
              id, workspace_id, job_id, customer_id, brand_id, external_myob_ref, title,
              subtotal_cents, gst_cents, total_cents, acceptance_status, version,
              created_by, updated_by, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', 1, ?, ?, ?, ?)`
            ).bind(
            newQuoteId,
            workspaceId,
            jobId || null,
            customerId,
            brandId,
            externalMyobRef,
            title,
            calc.subtotalCents!,
            calc.gstCents!,
            calc.totalCents!,
            auth.userId,
            auth.userId,
            nowIso,
            nowIso
          ),
          ...(jobIntent ? [env.DB.prepare(`INSERT INTO quotation_job_intents
            (quote_id,workspace_id,job_type_id,policy_id,customer_id,customer_name,job_title,site_address,created_by,created_at)
            SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM quotations WHERE id=? AND workspace_id=? AND job_id IS NULL AND acceptance_status='DRAFT')`)
            .bind(newQuoteId,workspaceId,jobIntent.jobTypeId,jobIntent.policyId,customerId,jobIntent.customerName,jobIntent.jobTitle,jobIntent.siteAddress,auth.userId,nowIso,newQuoteId,workspaceId)] : []),
          ...calc.items.map((item, idx) =>
            env.DB.prepare(
              `INSERT INTO quotation_line_items (
                id, workspace_id, quote_id, line_order, description, quantity, unit_price_cents, total_cents
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              `${newQuoteId}:${item.id}:${idx}`,
              workspaceId,
              newQuoteId,
              idx,
              item.description,
              item.quantity,
              item.unitPriceCents,
              item.totalCents
            )
          ),
          env.DB.prepare(
            `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at)
             VALUES (?, ?, ?, 'CREATED', ?, ?, ?, ?, ?)`
          ).bind(
            `qevt_${crypto.randomUUID()}`,
            workspaceId,
            newQuoteId,
            auth.userId,
            actorName,
            requestId,
            JSON.stringify({ job_id: jobId || null, quote_first: !jobId, total_cents: calc.totalCents }),
            nowIso
          ),
        ];

        await env.DB.batch(stmts);
        const created = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(newQuoteId, workspaceId).first<Record<string, unknown>>();
        return replyJson({ quotation: await hydrateQuotation(env.DB, created!) }, requestId, 201);
      }

      return createProblemResponse(405, 'METHOD_NOT_ALLOWED', 'method-not-allowed', 'Method Not Allowed', 'Only GET and POST are supported on quotations collection', requestId, undefined, undefined, { Allow: 'GET, POST' });
    }

    // Single quotation routes: /quotations/:quoteId[/action]
    const existingRow = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<Record<string, unknown>>();
    if (!existingRow) {
      return resourceNotFoundResponse('Quotation not found', requestId);
    }
    const currentRow = await expireQuoteIfNeeded(env.DB, existingRow, nowIso, requestId);

    if (action === 'create-job' && request.method === 'POST') {
      if (!(await authorizeQuoteRole(env.DB, workspaceId, auth))) return accessDeniedResponse('Permission changed', requestId);
      if (currentRow.acceptance_status === 'ACCEPTED' && currentRow.accepted_at != null && currentRow.job_id != null) {
        const converted = await env.DB.prepare(`SELECT converted_job_id FROM quotation_job_intents WHERE workspace_id=? AND quote_id=?`)
          .bind(workspaceId,quoteId).first<{converted_job_id:string|null}>();
        if (converted?.converted_job_id === currentRow.job_id) return replyJson({job_id:currentRow.job_id,quote_id:quoteId,already_converted:true},requestId);
      }
      if (currentRow.acceptance_status !== 'ACCEPTED' || currentRow.accepted_at == null || currentRow.job_id != null) {
        return createProblemResponse(409, 'QUOTE_NOT_CONVERTIBLE', 'conflict', 'Conflict', 'Only an accepted quote-first quotation can be converted to a job.', requestId);
      }
      const intent = await env.DB.prepare(`SELECT i.*,t.brand_id FROM quotation_job_intents i
        JOIN job_types t ON t.workspace_id=i.workspace_id AND t.id=i.job_type_id
        WHERE i.workspace_id=? AND i.quote_id=?`)
        .bind(workspaceId, quoteId).first<{job_type_id:string;policy_id:string;customer_id:string;customer_name:string;job_title:string;site_address:string;converted_job_id:string|null;brand_id:string}>();
      if (!intent) return createProblemResponse(409, 'QUOTE_INTENT_MISSING', 'conflict', 'Conflict', 'Quotation has no quote-first job intent.', requestId);
      if (intent.converted_job_id) return replyJson({ job_id: intent.converted_job_id, quote_id: quoteId, already_converted: true }, requestId);

      const jobId = `JOB-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
      const operationId = `quote-convert-${crypto.randomUUID()}`;
      const fingerprint = await sha256Hex(JSON.stringify([quoteId, workspaceId, intent.job_type_id, intent.policy_id,
        intent.customer_id, intent.customer_name, intent.job_title, intent.site_address]));
      const hasBrand = Boolean(await env.DB.prepare("SELECT 1 FROM pragma_table_info('compliance_jobs') WHERE name='brand_id'").first());
      try {
        const results = await env.DB.batch([
          env.DB.prepare(`INSERT INTO compliance_operations(id,workspace_id,actor_id,action,target_id,expected_version,fingerprint)
            SELECT ?,?,?,'CREATE',?,0,? WHERE EXISTS (SELECT 1 FROM quotations WHERE id=? AND workspace_id=? AND job_id IS NULL AND acceptance_status='ACCEPTED')`)
            .bind(operationId,workspaceId,auth.userId,jobId,fingerprint,quoteId,workspaceId),
          env.DB.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,assignee_id,operation_id,customer_name,site_address${hasBrand?',brand_id':''})
            SELECT ?,?,?,?,?,NULL,?,?,?${hasBrand?',?':''} WHERE EXISTS (SELECT 1 FROM compliance_operations WHERE id=? AND workspace_id=?)`)
            .bind(jobId,workspaceId,intent.job_type_id,intent.policy_id,intent.job_title,operationId,intent.customer_name,intent.site_address,
              ...(hasBrand?[intent.brand_id]:[]),operationId,workspaceId),
          env.DB.prepare(`UPDATE quotation_job_intents SET converted_job_id=?,converted_by=?,converted_at=?
            WHERE workspace_id=? AND quote_id=? AND converted_job_id IS NULL
              AND EXISTS (SELECT 1 FROM compliance_jobs WHERE workspace_id=? AND id=?)`)
            .bind(jobId,auth.userId,nowIso,workspaceId,quoteId,workspaceId,jobId),
          env.DB.prepare(`UPDATE quotations SET job_id=?,version=version+1,updated_by=?,updated_at=?
            WHERE id=? AND workspace_id=? AND job_id IS NULL AND acceptance_status='ACCEPTED'
              AND EXISTS (SELECT 1 FROM quotation_job_intents WHERE workspace_id=? AND quote_id=? AND converted_job_id=?)`)
            .bind(jobId,auth.userId,nowIso,quoteId,workspaceId,workspaceId,quoteId,jobId),
        ]);
        if (results[1]?.meta.changes !== 1 || results[2]?.meta.changes !== 1 || results[3]?.meta.changes !== 1) {
          const latest = await env.DB.prepare(`SELECT converted_job_id FROM quotation_job_intents WHERE workspace_id=? AND quote_id=?`).bind(workspaceId,quoteId).first<{converted_job_id:string|null}>();
          if (latest?.converted_job_id) return replyJson({job_id:latest.converted_job_id,quote_id:quoteId,already_converted:true},requestId);
          return createProblemResponse(409, 'QUOTE_CONVERSION_CONFLICT', 'conflict', 'Conflict', 'Quotation changed during job conversion; reload and retry.', requestId);
        }
        return replyJson({ job_id: jobId, quote_id: quoteId, already_converted: false }, requestId, 201);
      } catch (error) {
        logger.error('QUOTE_JOB_CONVERSION_FAILED', 'Accepted quotation could not be converted', { fields: { error: error instanceof Error ? error.message : String(error) } });
        return internalErrorResponse('Unable to convert accepted quotation to a job.', requestId);
      }
    }

    if (!action) {
      if (request.method === 'GET') {
        return replyJson({ quotation: await hydrateQuotation(env.DB, currentRow) }, requestId);
      }

      if (request.method === 'PATCH') {
        if (currentRow.acceptance_status !== 'DRAFT') {
          return createProblemResponse(
            409,
            'QUOTE_IMMUTABLE',
            'conflict',
            'Conflict',
            `Cannot edit quotation in ${currentRow.acceptance_status} state; create a revision instead.`,
            requestId
          );
        }

        const body = await parseJsonObject(request);
        if (!body) return validationErrorResponse('Invalid JSON payload', [], requestId);

        const nextTitle = typeof body.title === 'string' ? body.title.trim() : String(currentRow.title);
        if (!nextTitle || nextTitle.length > 200) {
          return validationErrorResponse('title must be 1..200 chars', [{ pointer: '/title', code: 'INVALID', message: 'Invalid title' }], requestId);
        }

        let nextCustomerId = currentRow.customer_id as string | null;
        if (body.customer_id !== undefined) {
          const requestedCustomerId = typeof body.customer_id === 'string' ? body.customer_id.trim() || null : body.customer_id;
          if (currentRow.job_id == null) {
            // Quote-first customer identity is part of the immutable job intent;
            // changing it requires a new quotation rather than a partial relink.
            if (requestedCustomerId !== currentRow.customer_id) return invalidQuotationCustomer(requestId);
          } else {
            const job = await quotationJob(env.DB, workspaceId, String(currentRow.job_id));
            if (!job || job.matched_customer_id !== job.customer_id || requestedCustomerId !== job.customer_id) {
              return invalidQuotationCustomer(requestId);
            }
            nextCustomerId = job.customer_id;
          }
        }
        const nextMyobRef = body.external_myob_ref !== undefined
          ? (typeof body.external_myob_ref === 'string' && body.external_myob_ref.trim() ? body.external_myob_ref.trim() : null)
          : (currentRow.external_myob_ref as string | null);

        let calc: ReturnType<typeof validateAndComputeLineItems> | null = null;
        if (body.line_items !== undefined) {
          calc = validateAndComputeLineItems(body.line_items);
          if (!calc.valid || !calc.items) {
            return validationErrorResponse(calc.error || 'Invalid line items', [{ pointer: '/line_items', code: 'INVALID', message: calc.error || 'Invalid line items' }], requestId);
          }
        }

        if (!(await authorizeQuoteRole(env.DB, workspaceId, auth))) {
          return accessDeniedResponse('Permission changed', requestId);
        }

        const expectedVersion = Number(currentRow.version);
        const editEventId = `qevt_${crypto.randomUUID()}`;
        // The event acts as a transaction-local guard for every dependent write.
        const stmts = [
          env.DB.prepare(`INSERT INTO quotation_events
            (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at)
            SELECT ?, ?, ?, 'EDITED', ?, ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM quotations WHERE id=? AND workspace_id=? AND acceptance_status='DRAFT' AND version=?)
              AND ${currentQuotePrivilege}`)
            .bind(editEventId, workspaceId, quoteId, auth.userId, actorName, requestId,
              JSON.stringify({ updated_line_items: Boolean(calc?.items) }), nowIso,
              quoteId, workspaceId, expectedVersion, workspaceId, auth.userId, auth.providerSubjectId),
          env.DB.prepare(`UPDATE quotations
            SET title=?, customer_id=?, external_myob_ref=?, subtotal_cents=COALESCE(?,subtotal_cents),
                gst_cents=COALESCE(?,gst_cents), total_cents=COALESCE(?,total_cents),
                version=version+1, updated_by=?, updated_at=?
            WHERE id=? AND workspace_id=? AND acceptance_status='DRAFT' AND version=?
              AND EXISTS (SELECT 1 FROM quotation_events WHERE id=?)`)
            .bind(nextTitle, nextCustomerId, nextMyobRef, calc ? calc.subtotalCents! : null,
              calc ? calc.gstCents! : null, calc ? calc.totalCents! : null, auth.userId, nowIso,
              quoteId, workspaceId, expectedVersion, editEventId),
        ];

        if (calc?.items) {
          stmts.push(env.DB.prepare(`DELETE FROM quotation_line_items WHERE quote_id=? AND workspace_id=?
            AND EXISTS (SELECT 1 FROM quotation_events WHERE id=?)`).bind(quoteId, workspaceId, editEventId));
          for (let idx = 0; idx < calc.items.length; idx++) {
            const item = calc.items[idx];
            stmts.push(env.DB.prepare(`INSERT INTO quotation_line_items
              (id, workspace_id, quote_id, line_order, description, quantity, unit_price_cents, total_cents)
              SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM quotation_events WHERE id=?)`)
              .bind(`${quoteId}:${item.id}:${idx}`, workspaceId, quoteId, idx, item.description, item.quantity, item.unitPriceCents, item.totalCents, editEventId));
          }
        }

        const editResults = await env.DB.batch(stmts);
        if (editResults[0]?.meta.changes !== 1 || editResults[1]?.meta.changes !== 1) {
          return createProblemResponse(409, 'QUOTE_EDIT_CONFLICT', 'conflict', 'Conflict', 'Quotation or permission changed; reload before editing.', requestId);
        }
        const refreshed = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<Record<string, unknown>>();
        return replyJson({ quotation: await hydrateQuotation(env.DB, refreshed!) }, requestId);
      }

      return createProblemResponse(405, 'METHOD_NOT_ALLOWED', 'method-not-allowed', 'Method Not Allowed', 'Only GET and PATCH are supported on quotation resource', requestId, undefined, undefined, { Allow: 'GET, PATCH' });
    }

    if (action === 'dispatch-recovery' && request.method === 'GET') {
      if (membership.role !== 'owner_admin' && membership.role !== 'super_admin') return accessDeniedResponse('Administrator permission required', requestId);
      const scope = [workspaceId,auth.userId,auth.providerSubjectId];
      const operations = await env.DB.prepare(`SELECT operation_id,action,phase,created_at,updated_at FROM quotation_dispatch_operations
        WHERE workspace_id=? AND quote_id=? AND phase IN ('CLAIMED','DISPATCHING','UNCERTAIN') AND ${currentQuoteAdmin} ORDER BY created_at DESC`)
        .bind(workspaceId,quoteId,...scope).all();
      const investigations = await env.DB.prepare(`SELECT operation_id,historical_reference,outcome,evidence_reference,created_at FROM quotation_dispatch_reconciliations
        WHERE workspace_id=? AND quote_id=? AND ${currentQuoteAdmin} ORDER BY created_at DESC`)
        .bind(workspaceId,quoteId,...scope).all();
      const historical = await env.DB.prepare(`SELECT e.request_id,e.event_type,e.created_at FROM quotation_events e
        WHERE e.workspace_id=? AND e.quote_id=? AND e.request_id IS NOT NULL AND e.event_type IN ('EMAIL_DISPATCH_CLAIM','EMAIL_DISPATCH_UNCERTAIN')
        AND NOT EXISTS (SELECT 1 FROM quotation_dispatch_operations o WHERE o.workspace_id=e.workspace_id AND o.quote_id=e.quote_id AND o.request_id=e.request_id)
        AND NOT EXISTS (SELECT 1 FROM quotation_events resolved WHERE resolved.workspace_id=e.workspace_id AND resolved.quote_id=e.quote_id
          AND resolved.event_type='EMAIL_DISPATCHED' AND json_valid(resolved.details_json) AND json_extract(resolved.details_json,'$.reconciled_request_id')=e.request_id)
        AND ${currentQuoteAdmin} ORDER BY e.created_at DESC`).bind(workspaceId,quoteId,...scope).all();
      const followUps = await env.DB.prepare(`SELECT stage,status,CASE WHEN email_delivery_id IS NULL THEN 0 ELSE 1 END AS has_claim FROM quotation_follow_ups
        WHERE workspace_id=? AND quote_id=? AND status<>'SENT' AND email_delivery_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM quotation_events e WHERE e.workspace_id=quotation_follow_ups.workspace_id
          AND e.quote_id=quotation_follow_ups.quote_id AND e.id='qfu-reconciled:'||quotation_follow_ups.id||':'||quotation_follow_ups.email_delivery_id) AND ${currentQuoteAdmin}`)
        .bind(workspaceId,quoteId,...scope).all();
      if (!(await authorizeQuoteRole(env.DB,workspaceId,auth)) || !(await env.DB.prepare(`SELECT 1 WHERE ${currentQuoteAdmin}`).bind(...scope).first())) return accessDeniedResponse('Permission changed',requestId);
      return replyJson({operations:operations.results,historical:historical.results,investigations:investigations.results,follow_ups:followUps.results},requestId);
    }

    if (request.method !== 'POST') {
      return createProblemResponse(405, 'METHOD_NOT_ALLOWED', 'method-not-allowed', 'Method Not Allowed', 'Only POST is supported for quotation actions', requestId, undefined, undefined, { Allow: 'POST' });
    }

    const body = await parseOptionalJsonObject(request);
    if (!body) return validationErrorResponse('Invalid JSON payload', [], requestId);
    const decisionNow = serializeBusinessInstant(nowFn());
    if (action === 'accept' || action === 'refuse') {
      const latest = await expireQuoteIfNeeded(env.DB, currentRow, decisionNow, requestId);
      if (latest.acceptance_status !== 'SENT') return quoteTerminalConflict(String(latest.acceptance_status), requestId);
    }

    if (action === 'recover-link') {
      if (membership.role !== 'owner_admin' && membership.role !== 'super_admin') return accessDeniedResponse('Administrator permission required', requestId);
      const rawToken = `qtok_${crypto.randomUUID().replace(/-/g, '')}`;
      const tokenHash = await sha256Hex(rawToken);
      const recovered = await env.DB.prepare(`INSERT INTO quotation_events(id,workspace_id,quote_id,event_type,actor_user_id,actor_name,request_id,details_json,created_at)
        SELECT ?,?,?,?, ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM quotations WHERE id=? AND workspace_id=? AND acceptance_status='SENT' AND julianday(expires_at)>julianday(?)) AND ${currentQuoteAdmin}`)
        .bind(resendLinkId(tokenHash),workspaceId,quoteId,RESEND_LINK_EVENT,auth.userId,actorName,requestId,JSON.stringify({reason:'manual_link_recovery'}),nowIso,
          quoteId,workspaceId,serializeBusinessInstant(nowFn()),workspaceId,auth.userId,auth.providerSubjectId).run();
      if (recovered.meta.changes !== 1) return createProblemResponse(409,'QUOTE_NOT_RECOVERABLE','conflict','Conflict','Quotation or permission changed',requestId);
      const refreshed = await env.DB.prepare('SELECT * FROM quotations WHERE id=? AND workspace_id=?').bind(quoteId,workspaceId).first<Record<string,unknown>>();
      return replyJson({quotation:await hydrateQuotation(env.DB,refreshed!),acceptance_token:rawToken},requestId);
    }

    if (action === 'reconcile-dispatch') {
      if (!(await authorizeQuoteRole(env.DB, workspaceId, auth))) return accessDeniedResponse('Permission changed', requestId);
      if (typeof body.operation_id === 'string') {
        if (membership.role !== 'owner_admin' && membership.role !== 'super_admin') return accessDeniedResponse('Administrator permission required', requestId);
        const operation = body.operation_id.trim();
        const outcome = body.outcome;
        const evidence = typeof body.evidence_reference === 'string' ? body.evidence_reference.trim() : '';
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(operation) || !['SENT','FAILED','UNRESOLVED'].includes(String(outcome)) ||
            !/^[A-Za-z0-9._:/-]{1,200}$/.test(evidence) || /qtok_/i.test(evidence)) {
          return validationErrorResponse('A valid operation, outcome and evidence reference are required', [], requestId);
        }
        const auditId = `qrec_${crypto.randomUUID()}`;
        if (outcome === 'UNRESOLVED') {
          const saved = await env.DB.prepare(`INSERT INTO quotation_dispatch_reconciliations(id,workspace_id,quote_id,operation_id,actor_user_id,outcome,evidence_reference,request_id,created_at)
            SELECT ?,workspace_id,quote_id,operation_id,?,'UNRESOLVED',?,?,? FROM quotation_dispatch_operations
            WHERE workspace_id=? AND quote_id=? AND operation_id=? AND phase IN ('CLAIMED','DISPATCHING','UNCERTAIN') AND ${currentQuoteAdmin}`)
            .bind(auditId,auth.userId,evidence,requestId,nowIso,workspaceId,quoteId,operation,workspaceId,auth.userId,auth.providerSubjectId).run();
          if (saved.meta.changes !== 1) return createProblemResponse(409,'DISPATCH_UNCERTAIN','conflict','Conflict','Operation or permission changed',requestId);
          return replyJson({reconciled:false,operation_id:operation,status:'UNRESOLVED'},requestId,202);
        }
        const eventId = `qevt_${crypto.randomUUID()}`;
        const [audit, updated] = await env.DB.batch([
          env.DB.prepare(`INSERT INTO quotation_dispatch_reconciliations(id,workspace_id,quote_id,operation_id,actor_user_id,outcome,evidence_reference,request_id,created_at)
            SELECT ?,workspace_id,quote_id,operation_id,?,?,?,?,? FROM quotation_dispatch_operations
            WHERE workspace_id=? AND quote_id=? AND operation_id=? AND phase='CLAIMED' AND ?='FAILED' AND ${currentQuoteAdmin}
              AND EXISTS (SELECT 1 FROM quotation_events e WHERE e.workspace_id=quotation_dispatch_operations.workspace_id AND e.quote_id=quotation_dispatch_operations.quote_id
                AND e.request_id=quotation_dispatch_operations.request_id AND e.event_type='EMAIL_DISPATCH_FENCE_V1')`)
            .bind(auditId,auth.userId,outcome,evidence,requestId,nowIso,workspaceId,quoteId,operation,outcome,workspaceId,auth.userId,auth.providerSubjectId),
          env.DB.prepare(`UPDATE quotation_dispatch_operations SET phase=?,updated_at=? WHERE workspace_id=? AND quote_id=? AND operation_id=?
            AND phase IN ('CLAIMED','UNCERTAIN') AND EXISTS (SELECT 1 FROM quotation_dispatch_reconciliations WHERE id=?)`)
            .bind(outcome,nowIso,workspaceId,quoteId,operation,auditId),
          env.DB.prepare(`UPDATE email_deliveries SET status='FAILED',error_code='DISPATCH_NOT_STARTED',
            error_message='Cancelled before provider invocation',updated_at=? WHERE workspace_id=? AND category='QUOTE' AND status='QUEUED'
            AND request_id=(SELECT request_id FROM quotation_dispatch_operations WHERE workspace_id=? AND quote_id=? AND operation_id=?)
            AND EXISTS (SELECT 1 FROM quotation_dispatch_reconciliations WHERE id=?)`)
            .bind(nowIso,workspaceId,workspaceId,quoteId,operation,auditId),
          env.DB.prepare(`INSERT INTO quotation_events(id,workspace_id,quote_id,event_type,actor_user_id,actor_name,request_id,details_json,created_at)
            SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM quotation_dispatch_reconciliations WHERE id=?)`)
            .bind(eventId,workspaceId,quoteId,outcome === 'SENT' ? 'EMAIL_DISPATCHED' : 'EMAIL_DISPATCH_FAILED',auth.userId,actorName,requestId,
              JSON.stringify({status:outcome,operation_id:operation,reconciliation:'operator_attested',evidence_reference:evidence}),nowIso,auditId),
          env.DB.prepare(`DELETE FROM quotation_events WHERE id=? AND workspace_id=? AND quote_id=? AND request_id=(SELECT request_id FROM quotation_dispatch_operations WHERE workspace_id=? AND quote_id=? AND operation_id=?)
            AND EXISTS (SELECT 1 FROM quotation_dispatch_reconciliations WHERE id=?)`)
            .bind(`qclaim:${quoteId}`,workspaceId,quoteId,workspaceId,quoteId,operation,auditId),
        ]);
        if (audit.meta.changes !== 1 || updated.meta.changes !== 1) return createProblemResponse(409, 'DISPATCH_UNCERTAIN', 'conflict', 'Conflict', 'Operation or permission changed', requestId);
        return replyJson({reconciled:true,operation_id:operation,status:outcome,evidence_reference:evidence,attested:true}, requestId);
      }
      if (typeof body.historical_reference === 'string') {
        if (membership.role !== 'owner_admin' && membership.role !== 'super_admin') return accessDeniedResponse('Administrator permission required', requestId);
        const historical = body.historical_reference.trim();
        const outcome = body.outcome;
        const evidence = typeof body.evidence_reference === 'string' ? body.evidence_reference.trim() : '';
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(historical) || !['SENT','FAILED','UNRESOLVED'].includes(String(outcome)) ||
            !/^[A-Za-z0-9._:/-]{1,200}$/.test(evidence) || /qtok_/i.test(evidence)) {
          return validationErrorResponse('A valid historical reference, outcome and evidence reference are required', [], requestId);
        }
        if (outcome !== 'UNRESOLVED') return createProblemResponse(409,'DISPATCH_UNCERTAIN','conflict','Conflict','Provider evidence is required before resolving a historical dispatch',requestId);
        const auditId = `qrec_${crypto.randomUUID()}`;
        const saved = await env.DB.prepare(`INSERT INTO quotation_dispatch_reconciliations(id,workspace_id,quote_id,historical_reference,actor_user_id,outcome,evidence_reference,request_id,created_at)
          SELECT ?,?,?,?,?,'UNRESOLVED',?,?,? WHERE EXISTS (SELECT 1 FROM quotation_events WHERE workspace_id=? AND quote_id=? AND request_id=? AND event_type IN ('EMAIL_DISPATCH_CLAIM','EMAIL_DISPATCH_UNCERTAIN')) AND ${currentQuoteAdmin}`)
          .bind(auditId,workspaceId,quoteId,historical,auth.userId,evidence,requestId,nowIso,workspaceId,quoteId,historical,workspaceId,auth.userId,auth.providerSubjectId).run();
        if (saved.meta.changes !== 1) return createProblemResponse(409,'DISPATCH_UNCERTAIN','conflict','Conflict','Historical record or permission changed',requestId);
        return replyJson({reconciled:false,historical_reference:historical,status:'UNRESOLVED'},requestId,202);
      }
      const claimId = `qclaim:${quoteId}`;
      const claim = await env.DB.prepare(`SELECT request_id FROM quotation_events WHERE id=? AND workspace_id=? AND quote_id=? AND event_type='EMAIL_DISPATCH_CLAIM'`)
        .bind(claimId, workspaceId, quoteId).first<{request_id:string}>();
      if (!claim) return createProblemResponse(409, 'NO_DISPATCH_CLAIM', 'conflict', 'Conflict', 'No dispatch claim is awaiting reconciliation', requestId);
      const deliveries = await env.DB.prepare(`SELECT id, status, transport_mode FROM email_deliveries WHERE workspace_id=? AND category='QUOTE' AND request_id=?`)
        .bind(workspaceId, claim.request_id).all<{id:string; status:string;transport_mode:string}>();
      if (deliveries.results.length !== 1 || deliveries.results[0].status !== 'SENT') {
        return createProblemResponse(409, 'DISPATCH_UNCERTAIN', 'conflict', 'Conflict', 'Delivery is not conclusively resolved', requestId);
      }
      const delivery = deliveries.results[0];
      const eventId = `qevt_${crypto.randomUUID()}`;
      const [recorded, , , released] = await env.DB.batch([
        env.DB.prepare(`INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM quotation_events WHERE id=? AND workspace_id=? AND request_id=?)
          AND (SELECT COUNT(*) FROM email_deliveries WHERE workspace_id=? AND category='QUOTE' AND request_id=?)=1
          AND EXISTS (SELECT 1 FROM email_deliveries WHERE id=? AND workspace_id=? AND request_id=? AND status=?) AND ${currentQuotePrivilege}`)
          .bind(eventId, workspaceId, quoteId, delivery.status === 'SENT' ? 'EMAIL_DISPATCHED' : 'EMAIL_DISPATCH_FAILED', auth.userId, actorName, requestId,
            JSON.stringify({ status: delivery.status, delivery_id: delivery.id, transport:delivery.transport_mode, is_synthetic:delivery.transport_mode==='SANDBOX_SYNTHETIC', reconciled_request_id: claim.request_id }), nowIso,
            claimId, workspaceId, claim.request_id, workspaceId, claim.request_id, delivery.id, workspaceId, claim.request_id, delivery.status, workspaceId, auth.userId, auth.providerSubjectId),
        env.DB.prepare(`INSERT INTO quotation_dispatch_reconciliations(id,workspace_id,quote_id,operation_id,actor_user_id,outcome,evidence_reference,request_id,created_at)
          SELECT ?,workspace_id,quote_id,operation_id,?,?,?, ?,? FROM quotation_dispatch_operations
          WHERE workspace_id=? AND quote_id=? AND request_id=? AND phase IN ('CLAIMED','DISPATCHING','UNCERTAIN')
          AND EXISTS (SELECT 1 FROM quotation_events WHERE id=?)`)
          .bind(`qrec_${crypto.randomUUID()}`,auth.userId,delivery.status,`delivery:${delivery.id}`,requestId,nowIso,workspaceId,quoteId,claim.request_id,eventId),
        env.DB.prepare(`UPDATE quotation_dispatch_operations SET phase=?,delivery_id=?,updated_at=?
          WHERE workspace_id=? AND quote_id=? AND request_id=? AND phase IN ('CLAIMED','DISPATCHING','UNCERTAIN')
          AND EXISTS (SELECT 1 FROM quotation_events WHERE id=?)`)
          .bind(delivery.status,delivery.id,nowIso,workspaceId,quoteId,claim.request_id,eventId),
        env.DB.prepare(`DELETE FROM quotation_events WHERE id=? AND workspace_id=? AND request_id=? AND EXISTS (SELECT 1 FROM quotation_events WHERE id=?)`)
          .bind(claimId, workspaceId, claim.request_id, eventId),
      ]);
      if (recorded.meta.changes !== 1 || released.meta.changes !== 1) return createProblemResponse(409, 'DISPATCH_UNCERTAIN', 'conflict', 'Conflict', 'Delivery changed during reconciliation', requestId);
      const resolvedOperation=await env.DB.prepare(`SELECT operation_id FROM quotation_dispatch_operations
        WHERE workspace_id=? AND quote_id=? AND request_id=? AND delivery_id=? AND phase=?`)
        .bind(workspaceId,quoteId,claim.request_id,delivery.id,delivery.status).first<{operation_id:string}>();
      return replyJson({ reconciled: true, operation_id:resolvedOperation?.operation_id, status: delivery.status, delivery_id: delivery.id, transport:delivery.transport_mode, is_synthetic:delivery.transport_mode==='SANDBOX_SYNTHETIC' }, requestId);
    }

    // Action: send (freezes immutable Terms snapshot + Issuer snapshot + schedules follow-ups + generates token)
    // and Action: resend (recoverable email re-dispatch for an already-SENT quote)
    if (action === 'send' || action === 'resend') {
      const hasRecipientField = Object.prototype.hasOwnProperty.call(body, 'recipient_email');
      const recipientEmailInput = typeof body.recipient_email === 'string' ? body.recipient_email.trim() : '';
      if (hasRecipientField && (!recipientEmailInput || !isValidEmailAddress(recipientEmailInput))) {
        return validationErrorResponse('Invalid recipient_email', [{ pointer: '/recipient_email', code: 'INVALID', message: 'Invalid email address' }], requestId);
      }

      const operationId = typeof body.operation_id === 'string' ? body.operation_id.trim() : '';
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(operationId)) {
        return validationErrorResponse('A valid operation_id is required', [{ pointer: '/operation_id', code: 'INVALID', message: 'Use a stable opaque operation identifier' }], requestId);
      }
      const payloadHash = await sha256Hex(JSON.stringify([action, recipientEmailInput, typeof body.terms_revision_id === 'string' ? body.terms_revision_id.trim() : null]));
      const prior = await env.DB.prepare(`SELECT action,payload_hash,phase,delivery_id,transport FROM quotation_dispatch_operations
        WHERE workspace_id=? AND quote_id=? AND operation_id=?`).bind(workspaceId, quoteId, operationId)
        .first<{action:string;payload_hash:string;phase:string;delivery_id:string|null;transport:string|null}>();
      if (prior) {
        if (prior.payload_hash !== payloadHash || prior.action !== action.toUpperCase()) return createProblemResponse(409, 'IDEMPOTENCY_KEY_REUSED', 'conflict', 'Conflict', 'Operation ID was used with a different request', requestId);
        if (!['SENT', 'FAILED'].includes(prior.phase)) return createProblemResponse(409, 'DISPATCH_UNCERTAIN', 'conflict', 'Conflict', 'Operation requires reconciliation', requestId);
        return replyJson({ quotation: await hydrateQuotation(env.DB, currentRow), operation_id: operationId, replayed: true,
          email_dispatch: prior.transport ? { deliveryId: prior.delivery_id || '', status: prior.phase, transport: prior.transport } : null }, requestId);
      }

      if (['DRAFT', 'SENT'].includes(String(currentRow.acceptance_status)) &&
          !(await quotationHasValidJobIntent(env.DB, workspaceId, currentRow))) {
        return invalidQuotationCustomer(requestId);
      }

      if (currentRow.acceptance_status === 'DRAFT') {
        if (action === 'resend') {
          return quoteTerminalConflict('DRAFT', requestId);
        }

        const requestedRevisionId = typeof body.terms_revision_id === 'string' && body.terms_revision_id.trim()
          ? body.terms_revision_id.trim()
          : null;

        const termsRow = requestedRevisionId
          ? await env.DB.prepare(
              `SELECT dt.id AS template_id, tr.id AS revision_id, tr.version, tr.content
               FROM template_revisions tr
               JOIN document_templates dt ON dt.id = tr.template_id
               WHERE dt.workspace_id = ? AND dt.template_type = 'QUOTE_TERMS' AND tr.id = ? AND tr.status = 'PUBLISHED'`
            ).bind(workspaceId, requestedRevisionId).first<{ template_id: string; revision_id: string; version: string; content: string }>()
          : await env.DB.prepare(
              `SELECT dt.id AS template_id, tr.id AS revision_id, tr.version, tr.content
               FROM document_templates dt
               JOIN template_revisions tr ON tr.id = dt.current_revision_id OR (tr.template_id = dt.id AND tr.status = 'PUBLISHED')
               WHERE dt.workspace_id = ? AND dt.template_type = 'QUOTE_TERMS' AND tr.status = 'PUBLISHED'
               ORDER BY tr.approved_at DESC, tr.created_at DESC
               LIMIT 1`
            ).bind(workspaceId).first<{ template_id: string; revision_id: string; version: string; content: string }>();

        if (!termsRow) {
          return validationErrorResponse(
            'A published QUOTE_TERMS template revision is required before sending a quotation',
            [{ pointer: '/terms_revision_id', code: 'TERMS_REVISION_REQUIRED', message: 'No published QUOTE_TERMS revision found for workspace' }],
            requestId
          );
        }

        const issuerRow = await env.DB.prepare(
          `SELECT li.legal_issuer_name, li.abn, li.electrical_licence, li.qbcc_licence, ws.holiday_region, ws.trading_name
           FROM workspaces w
           LEFT JOIN legal_issuers li ON li.workspace_id = w.id
           LEFT JOIN workspace_settings ws ON ws.workspace_id = w.id
           WHERE w.id = ?`
        ).bind(workspaceId).first<{
          legal_issuer_name: string | null;
          abn: string | null;
          electrical_licence: string | null;
          qbcc_licence: string | null;
          holiday_region: string | null;
          trading_name: string | null;
        }>();

        const issuerParts = [
          issuerRow?.legal_issuer_name || issuerRow?.trading_name || workspaceId,
          issuerRow?.abn ? `ABN ${issuerRow.abn}` : null,
          issuerRow?.electrical_licence ? `Elec Lic ${issuerRow.electrical_licence}` : null,
          issuerRow?.qbcc_licence ? `QBCC ${issuerRow.qbcc_licence}` : null,
        ].filter(Boolean);
        const frozenIssuerSnapshot = issuerParts.join(' • ');
        const holidayRegion = issuerRow?.holiday_region === 'gold_coast' ? 'gold_coast' : 'brisbane';

        const expiresAt = addDaysInstant(nowIso, 14);
        const { stage1Date, stage2Date } = calculateFollowUpDates(nowIso, expiresAt, holidayRegion);

        const rawToken = `qtok_${crypto.randomUUID().replace(/-/g, '')}`;
        const tokenHash = await sha256Hex(rawToken);

        if (!(await authorizeQuoteRole(env.DB, workspaceId, auth))) {
          return accessDeniedResponse('Permission changed', requestId);
        }

        const expectedVersion = Number(currentRow.version);
        const nextVersion = expectedVersion + 1;

        const batchRes = await env.DB.batch([
          env.DB.prepare(
            `UPDATE quotations
             SET acceptance_status = 'SENT',
                 terms_template_id = ?,
                 terms_revision_id = ?,
                 terms_version = ?,
                 terms_content_snapshot = ?,
                 frozen_issuer_snapshot = ?,
                 acceptance_token_hash = ?,
                 issued_at = ?,
                 expires_at = ?,
                 version = version + 1,
                 updated_by = ?,
                 updated_at = ?
             WHERE id = ? AND workspace_id = ? AND acceptance_status = 'DRAFT' AND version = ? AND ${currentQuotePrivilege}
               AND NOT EXISTS (SELECT 1 FROM quotation_dispatch_operations WHERE workspace_id=? AND quote_id=? AND (operation_id=? OR phase IN ('CLAIMED','DISPATCHING','UNCERTAIN')))`
          ).bind(
            termsRow.template_id,
            termsRow.revision_id,
            termsRow.version,
            termsRow.content,
            frozenIssuerSnapshot,
            tokenHash,
            nowIso,
            expiresAt,
            auth.userId,
            nowIso,
            quoteId,
            workspaceId,
            expectedVersion, workspaceId, auth.userId, auth.providerSubjectId, workspaceId, quoteId, operationId
          ),
          env.DB.prepare(
            `INSERT INTO quotation_follow_ups (id, workspace_id, quote_id, stage, scheduled_date, status, channel, created_at, updated_at)
             SELECT ?, ?, ?, 'STAGE_1_COURTESY', ?, 'SCHEDULED', 'EMAIL_SIMULATED', ?, ?
             WHERE EXISTS (SELECT 1 FROM quotations WHERE id = ? AND workspace_id = ? AND version = ? AND acceptance_status = 'SENT')
               AND NOT EXISTS (SELECT 1 FROM quotation_follow_ups WHERE quote_id = ? AND stage = 'STAGE_1_COURTESY')`
          ).bind(`qfu_${quoteId}_1`, workspaceId, quoteId, stage1Date, nowIso, nowIso, quoteId, workspaceId, nextVersion, quoteId),
          env.DB.prepare(
            `INSERT INTO quotation_follow_ups (id, workspace_id, quote_id, stage, scheduled_date, status, channel, created_at, updated_at)
             SELECT ?, ?, ?, 'STAGE_2_EXPIRY', ?, 'SCHEDULED', 'EMAIL_SIMULATED', ?, ?
             WHERE EXISTS (SELECT 1 FROM quotations WHERE id = ? AND workspace_id = ? AND version = ? AND acceptance_status = 'SENT')
               AND NOT EXISTS (SELECT 1 FROM quotation_follow_ups WHERE quote_id = ? AND stage = 'STAGE_2_EXPIRY')`
          ).bind(`qfu_${quoteId}_2`, workspaceId, quoteId, stage2Date, nowIso, nowIso, quoteId, workspaceId, nextVersion, quoteId),
          env.DB.prepare(
            `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at)
             SELECT ?, ?, ?, 'SENT', ?, ?, ?, ?, ?
             WHERE EXISTS (SELECT 1 FROM quotations WHERE id = ? AND workspace_id = ? AND version = ? AND acceptance_status = 'SENT')
               AND NOT EXISTS (SELECT 1 FROM quotation_events WHERE quote_id = ? AND event_type = 'SENT')`
          ).bind(
            `qevt_${crypto.randomUUID()}`,
            workspaceId,
            quoteId,
            auth.userId,
            actorName,
            requestId,
            JSON.stringify({ terms_version: termsRow.version, terms_revision_id: termsRow.revision_id, expires_at: expiresAt }),
            nowIso,
            quoteId,
            workspaceId,
            nextVersion,
            quoteId
          ),
          env.DB.prepare(`INSERT INTO quotation_dispatch_operations(workspace_id,quote_id,operation_id,action,payload_hash,actor_user_id,request_id,phase,created_at,updated_at)
            SELECT ?,?,?,'SEND',?,?,?,CASE WHEN ?='' THEN 'SENT' ELSE 'CLAIMED' END,?,?
            WHERE EXISTS (SELECT 1 FROM quotation_events WHERE workspace_id=? AND quote_id=? AND event_type='SENT' AND request_id=?)`)
            .bind(workspaceId,quoteId,operationId,payloadHash,auth.userId,requestId,recipientEmailInput,nowIso,nowIso,workspaceId,quoteId,requestId),
          env.DB.prepare(
            `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, created_at)
             SELECT ?, ?, ?, 'EMAIL_DISPATCH_CLAIM', ?, ?, ?, ?
             WHERE ? <> '' AND EXISTS (SELECT 1 FROM quotation_events WHERE quote_id = ? AND workspace_id = ? AND event_type = 'SENT' AND request_id = ?)`
          ).bind(`qclaim:${quoteId}`, workspaceId, quoteId, auth.userId, actorName, requestId, nowIso, recipientEmailInput, quoteId, workspaceId, requestId),
          ...(options.fencedDispatcher && recipientEmailInput ? [env.DB.prepare(`INSERT INTO quotation_events(id,workspace_id,quote_id,event_type,actor_user_id,actor_name,request_id,created_at)
            SELECT ?,?,?, 'EMAIL_DISPATCH_FENCE_V1',?,?,?,? WHERE EXISTS (SELECT 1 FROM quotation_dispatch_operations WHERE workspace_id=? AND quote_id=? AND operation_id=? AND phase='CLAIMED')`)
            .bind(`qfence:${quoteId}:${operationId}`,workspaceId,quoteId,auth.userId,actorName,requestId,nowIso,workspaceId,quoteId,operationId)] : []),
        ]);

        if (batchRes[0].meta.changes !== 1) {
          return createProblemResponse(409, 'QUOTE_ALREADY_SENT', 'conflict', 'Conflict', 'Quotation is no longer in DRAFT state', requestId);
        }

        let emailDispatch: QuoteEmailDispatchResult | null = null;
        if (recipientEmailInput) {
          const beginDispatch = async () => {
            const start = await env.DB.prepare(`UPDATE quotation_dispatch_operations SET phase='DISPATCHING',updated_at=? WHERE workspace_id=? AND quote_id=? AND operation_id=? AND phase='CLAIMED'
              AND EXISTS (SELECT 1 FROM quotations q WHERE q.id=? AND q.workspace_id=? AND q.acceptance_status='SENT' AND julianday(q.expires_at)>julianday(?)) AND ${currentQuotePrivilege}`)
              .bind(nowIso, workspaceId, quoteId, operationId,quoteId,workspaceId,serializeBusinessInstant(nowFn()),workspaceId,auth.userId,auth.providerSubjectId).run();
            return start.meta.changes === 1;
          };
          if (!options.fencedDispatcher && !await beginDispatch()) return createProblemResponse(409, 'DISPATCH_UNCERTAIN', 'conflict', 'Conflict', 'Dispatch was not initiated; reconciliation is required', requestId);
          emailDispatch = await dispatchQuoteEmail({
            db: env.DB,
            emailDispatcher,
            workspaceId,
            quoteId,
            externalMyobRef: (currentRow.external_myob_ref as string | null) ?? null,
            title: String(currentRow.title),
            expiresAt,
            recipientEmail: recipientEmailInput,
            rawToken,
            reqOrigin: new URL(request.url).origin,
            actorUserId: auth.userId,
            actorName,
            requestId,
            nowIso,
            ...(options.fencedDispatcher ? {beginDispatch} : {}),
          });
          if (!emailDispatch) return createProblemResponse(409, 'DISPATCH_FENCED', 'conflict', 'Conflict', 'Dispatch was cancelled before provider invocation', requestId);
          const phase = emailDispatch.status === 'SENT' || emailDispatch.status === 'SANDBOX_LOGGED' ? 'SENT' : emailDispatch.status === 'FAILED' ? 'FAILED' : 'UNCERTAIN';
          await env.DB.batch([
            env.DB.prepare(`UPDATE quotation_dispatch_operations SET phase=?,transport=?,delivery_id=(SELECT id FROM email_deliveries WHERE id=? AND workspace_id=? AND request_id=? AND category='QUOTE'),updated_at=? WHERE workspace_id=? AND quote_id=? AND operation_id=? AND phase='DISPATCHING'`)
              .bind(phase,emailDispatch.transport,emailDispatch.deliveryId,workspaceId,requestId,nowIso,workspaceId,quoteId,operationId),
            env.DB.prepare(`DELETE FROM quotation_events WHERE id=? AND workspace_id=? AND quote_id=? AND request_id=? AND EXISTS
              (SELECT 1 FROM quotation_dispatch_operations WHERE workspace_id=? AND quote_id=? AND operation_id=? AND request_id=? AND phase IN ('SENT','FAILED'))`)
              .bind(`qclaim:${quoteId}`,workspaceId,quoteId,requestId,workspaceId,quoteId,operationId,requestId),
          ]);
        }

        const refreshed = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<Record<string, unknown>>();
        return replyJson({
          quotation: await hydrateQuotation(env.DB, refreshed!),
          operation_id: operationId,
          acceptance_token: rawToken,
          email_dispatch: emailDispatch,
        }, requestId);
      }

      if (currentRow.acceptance_status === 'SENT') {
        const emailHistory = await inspectQuoteEmailHistory(env.DB, workspaceId, quoteId);
        if (emailHistory.latestUnresolved) {
          return createProblemResponse(409, 'DISPATCH_UNCERTAIN', 'conflict', 'Conflict', 'Previous delivery requires reconciliation', requestId);
        }

        if (action === 'send') {
          if (emailHistory.hasSucceededDispatch) {
            return createProblemResponse(409, 'QUOTE_ALREADY_SENT', 'conflict', 'Conflict', 'Quotation in SENT state has already been dispatched', requestId);
          }
          if (!emailHistory.hasFailedOrUncertain && !recipientEmailInput) {
            return createProblemResponse(409, 'QUOTE_ALREADY_SENT', 'conflict', 'Conflict', 'Quotation in SENT state cannot be sent again', requestId);
          }
        }

        const targetRecipient = recipientEmailInput || emailHistory.lastFailedOrUncertainRecipient || '';
        if (!targetRecipient || !isValidEmailAddress(targetRecipient)) {
          return validationErrorResponse(
            'A valid recipient_email is required to resend this quotation',
            [{ pointer: '/recipient_email', code: 'INVALID', message: 'Valid recipient_email is required' }],
            requestId
          );
        }

        if (!(await authorizeQuoteRole(env.DB, workspaceId, auth))) {
          return accessDeniedResponse('Permission changed', requestId);
        }

        const rawToken = `qtok_${crypto.randomUUID().replace(/-/g, '')}`;
        const tokenHash = await sha256Hex(rawToken);
        const expectedVersion = Number(currentRow.version);

        const linkId = resendLinkId(tokenHash);
        const [claim] = await env.DB.batch([
          env.DB.prepare(
            `UPDATE quotations SET version = version + 1, updated_by = ?, updated_at = ?
             WHERE id = ? AND workspace_id = ? AND acceptance_status = 'SENT' AND version = ?
               AND NOT EXISTS (SELECT 1 FROM quotation_events WHERE id = ? AND workspace_id = ?)
               AND julianday(expires_at)>julianday(?) AND ${currentQuotePrivilege}
               AND NOT EXISTS (SELECT 1 FROM quotation_dispatch_operations WHERE workspace_id=? AND quote_id=? AND (operation_id=? OR phase IN ('CLAIMED','DISPATCHING','UNCERTAIN')))`
          ).bind(auth.userId, nowIso, quoteId, workspaceId, expectedVersion, `qclaim:${quoteId}`, workspaceId, serializeBusinessInstant(nowFn()), workspaceId, auth.userId, auth.providerSubjectId,workspaceId,quoteId,operationId),
          env.DB.prepare(
            `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, created_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`
          ).bind(linkId, workspaceId, quoteId, RESEND_LINK_EVENT, auth.userId, actorName, requestId, nowIso),
          env.DB.prepare(
            `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, created_at)
             SELECT ?, ?, ?, 'EMAIL_DISPATCH_CLAIM', ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM quotation_events WHERE id = ? AND workspace_id = ?)`
          ).bind(`qclaim:${quoteId}`, workspaceId, quoteId, auth.userId, actorName, requestId, nowIso, linkId, workspaceId),
          env.DB.prepare(`INSERT INTO quotation_dispatch_operations(workspace_id,quote_id,operation_id,action,payload_hash,actor_user_id,request_id,phase,created_at,updated_at)
            SELECT ?,?,?,?,?,?,?,'CLAIMED',?,? WHERE EXISTS (SELECT 1 FROM quotation_events WHERE id=? AND workspace_id=? AND request_id=?)`)
            .bind(workspaceId,quoteId,operationId,action.toUpperCase(),payloadHash,auth.userId,requestId,nowIso,nowIso,`qclaim:${quoteId}`,workspaceId,requestId),
          ...(options.fencedDispatcher ? [env.DB.prepare(`INSERT INTO quotation_events(id,workspace_id,quote_id,event_type,actor_user_id,actor_name,request_id,created_at)
            SELECT ?,?,?, 'EMAIL_DISPATCH_FENCE_V1',?,?,?,? WHERE EXISTS (SELECT 1 FROM quotation_dispatch_operations WHERE workspace_id=? AND quote_id=? AND operation_id=? AND phase='CLAIMED')`)
            .bind(`qfence:${quoteId}:${operationId}`,workspaceId,quoteId,auth.userId,actorName,requestId,nowIso,workspaceId,quoteId,operationId)] : []),
        ]);

        if (claim.meta.changes !== 1) {
          const latest = await env.DB.prepare(`SELECT acceptance_status FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<{ acceptance_status: string }>();
          return quoteTerminalConflict(String(latest?.acceptance_status ?? 'CONFLICT'), requestId);
        }

        const beginDispatch = async () => {
          const start = await env.DB.prepare(`UPDATE quotation_dispatch_operations SET phase='DISPATCHING',updated_at=? WHERE workspace_id=? AND quote_id=? AND operation_id=? AND phase='CLAIMED'
            AND EXISTS (SELECT 1 FROM quotations q WHERE q.id=? AND q.workspace_id=? AND q.acceptance_status='SENT' AND julianday(q.expires_at)>julianday(?)) AND ${currentQuotePrivilege}`)
            .bind(nowIso,workspaceId,quoteId,operationId,quoteId,workspaceId,serializeBusinessInstant(nowFn()),workspaceId,auth.userId,auth.providerSubjectId).run();
          return start.meta.changes === 1;
        };
        if (!options.fencedDispatcher && !await beginDispatch()) return createProblemResponse(409, 'DISPATCH_UNCERTAIN', 'conflict', 'Conflict', 'Dispatch was not initiated; reconciliation is required', requestId);
        const emailDispatch = await dispatchQuoteEmail({
          db: env.DB,
          emailDispatcher,
          workspaceId,
          quoteId,
          externalMyobRef: (currentRow.external_myob_ref as string | null) ?? null,
          title: String(currentRow.title),
          expiresAt: String(currentRow.expires_at ?? ''),
          recipientEmail: targetRecipient,
          rawToken,
          reqOrigin: new URL(request.url).origin,
          actorUserId: auth.userId,
          actorName,
          requestId,
          nowIso,
          ...(options.fencedDispatcher ? {beginDispatch} : {}),
        });
        if (!emailDispatch) return createProblemResponse(409, 'DISPATCH_FENCED', 'conflict', 'Conflict', 'Dispatch was cancelled before provider invocation', requestId);

        const phase = emailDispatch.status === 'SENT' || emailDispatch.status === 'SANDBOX_LOGGED' ? 'SENT' : emailDispatch.status === 'FAILED' ? 'FAILED' : 'UNCERTAIN';
        await env.DB.batch([
          env.DB.prepare(`UPDATE quotation_dispatch_operations SET phase=?,transport=?,delivery_id=(SELECT id FROM email_deliveries WHERE id=? AND workspace_id=? AND request_id=? AND category='QUOTE'),updated_at=? WHERE workspace_id=? AND quote_id=? AND operation_id=? AND phase='DISPATCHING'`)
            .bind(phase,emailDispatch.transport,emailDispatch.deliveryId,workspaceId,requestId,nowIso,workspaceId,quoteId,operationId),
          env.DB.prepare(`DELETE FROM quotation_events WHERE id=? AND workspace_id=? AND quote_id=? AND request_id=? AND EXISTS
            (SELECT 1 FROM quotation_dispatch_operations WHERE workspace_id=? AND quote_id=? AND operation_id=? AND request_id=? AND phase IN ('SENT','FAILED'))`)
            .bind(`qclaim:${quoteId}`,workspaceId,quoteId,requestId,workspaceId,quoteId,operationId,requestId),
        ]);

        if (emailDispatch.status === 'FAILED') {
          await env.DB.prepare('DELETE FROM quotation_events WHERE id = ? AND workspace_id = ? AND quote_id = ? AND event_type = ?')
            .bind(linkId, workspaceId, quoteId, RESEND_LINK_EVENT).run();
        }

        const refreshed = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<Record<string, unknown>>();
        return replyJson({
          quotation: await hydrateQuotation(env.DB, refreshed!),
          operation_id: operationId,
          ...(emailDispatch.status !== 'FAILED' ? { acceptance_token: rawToken } : {}),
          email_dispatch: emailDispatch,
        }, requestId);
      }

      if (action === 'send') {
        return createProblemResponse(409, 'QUOTE_ALREADY_SENT', 'conflict', 'Conflict', `Quotation in ${currentRow.acceptance_status} state cannot be sent`, requestId);
      }
      return quoteTerminalConflict(String(currentRow.acceptance_status), requestId);
    }

    // Action: accept
    if (action === 'accept') {
      if (currentRow.acceptance_status !== 'SENT') {
        return quoteTerminalConflict(String(currentRow.acceptance_status), requestId);
      }
      const acceptedByName = typeof body.accepted_by_name === 'string' && body.accepted_by_name.trim()
        ? body.accepted_by_name.trim().slice(0, 120)
        : actorName;

      if (!(await authorizeQuoteRole(env.DB, workspaceId, auth))) {
        return accessDeniedResponse('Permission changed', requestId);
      }

      const expectedVersion = Number(currentRow.version);
      const update = env.DB.prepare(
        `UPDATE quotations
         SET acceptance_status = 'ACCEPTED', accepted_at = ?, accepted_by_name = ?, version = version + 1, updated_by = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ? AND acceptance_status = 'SENT' AND version = ? AND (expires_at IS NULL OR julianday(expires_at) > julianday(COALESCE(?, 'now'))) AND ${currentQuotePrivilege}`
      ).bind(decisionNow, acceptedByName, auth.userId, decisionNow, quoteId, workspaceId, expectedVersion, options.now ? decisionNow : null, workspaceId, auth.userId, auth.providerSubjectId);
      const changed = await commitQuotationTerminalTransition(env.DB, update, {
        workspaceId, quoteId, type: 'ACCEPTED', actorId: auth.userId, actorName: acceptedByName,
        requestId, details: { accepted_by_name: acceptedByName }, now: decisionNow,
      });
      if (!changed) {
        const latest = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<Record<string, unknown>>();
        const effective = latest ? await expireQuoteIfNeeded(env.DB, latest, serializeBusinessInstant(nowFn()), requestId) : null;
        return quoteTerminalConflict(effective?.acceptance_status === 'SENT' ? 'CONFLICT' : String(effective?.acceptance_status ?? 'CONFLICT'), requestId);
      }

      const refreshed = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<Record<string, unknown>>();
      return replyJson({ quotation: await hydrateQuotation(env.DB, refreshed!) }, requestId);
    }

    // Action: refuse
    if (action === 'refuse') {
      if (currentRow.acceptance_status !== 'SENT') {
        return quoteTerminalConflict(String(currentRow.acceptance_status), requestId);
      }
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (!reason || reason.length > 500) {
        return validationErrorResponse('Refusal reason is required (1..500 chars)', [{ pointer: '/reason', code: 'REQUIRED', message: 'reason is required' }], requestId);
      }

      if (!(await authorizeQuoteRole(env.DB, workspaceId, auth))) {
        return accessDeniedResponse('Permission changed', requestId);
      }

      const expectedVersion = Number(currentRow.version);
      const nextVersion = expectedVersion + 1;
      const batchRes = await env.DB.batch([
        env.DB.prepare(
          `UPDATE quotations
           SET acceptance_status = 'REFUSED', refused_at = ?, refusal_reason = ?, version = version + 1, updated_by = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ? AND acceptance_status = 'SENT' AND version = ? AND (expires_at IS NULL OR julianday(expires_at) > julianday(COALESCE(?, 'now'))) AND ${currentQuotePrivilege}`
        ).bind(decisionNow, reason, auth.userId, decisionNow, quoteId, workspaceId, expectedVersion, options.now ? decisionNow : null, workspaceId, auth.userId, auth.providerSubjectId),
        env.DB.prepare(
          `UPDATE quotation_follow_ups SET status = 'CANCELLED', updated_at = ?
           WHERE quote_id = ? AND workspace_id = ? AND status = 'SCHEDULED'
             AND EXISTS (SELECT 1 FROM quotations WHERE id = ? AND workspace_id = ? AND version = ? AND acceptance_status = 'REFUSED')`
        ).bind(decisionNow, quoteId, workspaceId, quoteId, workspaceId, nextVersion),
        env.DB.prepare(
          `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at)
           SELECT ?, ?, ?, 'REFUSED', ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM quotations WHERE id = ? AND workspace_id = ? AND version = ? AND acceptance_status = 'REFUSED')
             AND NOT EXISTS (SELECT 1 FROM quotation_events WHERE quote_id = ? AND workspace_id = ? AND event_type = 'REFUSED')`
        ).bind(`qevt_${crypto.randomUUID()}`, workspaceId, quoteId, auth.userId, actorName, requestId, JSON.stringify({ reason }), decisionNow, quoteId, workspaceId, nextVersion, quoteId, workspaceId),
      ]);

      if (batchRes[0].meta.changes !== 1) {
        const latest = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<Record<string, unknown>>();
        const effective = latest ? await expireQuoteIfNeeded(env.DB, latest, serializeBusinessInstant(nowFn()), requestId) : null;
        return quoteTerminalConflict(String(effective?.acceptance_status ?? 'CONFLICT'), requestId);
      }

      const refreshed = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<Record<string, unknown>>();
      return replyJson({ quotation: await hydrateQuotation(env.DB, refreshed!) }, requestId);
    }

    // Action: revoke
    if (action === 'revoke') {
      if (currentRow.acceptance_status !== 'DRAFT' && currentRow.acceptance_status !== 'SENT') {
        return quoteTerminalConflict(String(currentRow.acceptance_status), requestId);
      }
      const reason = typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim().slice(0, 500)
        : 'Revoked by office administration';

      if (!(await authorizeQuoteRole(env.DB, workspaceId, auth))) {
        return accessDeniedResponse('Permission changed', requestId);
      }

      const expectedVersion = Number(currentRow.version);
      const nextVersion = expectedVersion + 1;
      const batchRes = await env.DB.batch([
        env.DB.prepare(
          `UPDATE quotations
           SET acceptance_status = 'REVOKED', revoked_at = ?, revocation_reason = ?, version = version + 1, updated_by = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ? AND acceptance_status IN ('DRAFT', 'SENT') AND version = ?`
        ).bind(nowIso, reason, auth.userId, nowIso, quoteId, workspaceId, expectedVersion),
        env.DB.prepare(
          `UPDATE quotation_follow_ups SET status = 'CANCELLED', updated_at = ?
           WHERE quote_id = ? AND workspace_id = ? AND status = 'SCHEDULED'
             AND EXISTS (SELECT 1 FROM quotations WHERE id = ? AND workspace_id = ? AND version = ? AND acceptance_status = 'REVOKED')`
        ).bind(nowIso, quoteId, workspaceId, quoteId, workspaceId, nextVersion),
        env.DB.prepare(
          `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at)
           SELECT ?, ?, ?, 'REVOKED', ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM quotations WHERE id = ? AND workspace_id = ? AND version = ? AND acceptance_status = 'REVOKED')
             AND NOT EXISTS (SELECT 1 FROM quotation_events WHERE quote_id = ? AND workspace_id = ? AND event_type = 'REVOKED')`
        ).bind(`qevt_${crypto.randomUUID()}`, workspaceId, quoteId, auth.userId, actorName, requestId, JSON.stringify({ reason }), nowIso, quoteId, workspaceId, nextVersion, quoteId, workspaceId),
      ]);

      if (batchRes[0].meta.changes !== 1) {
        const latest = await env.DB.prepare(`SELECT acceptance_status FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<{ acceptance_status: string }>();
        return quoteTerminalConflict(String(latest?.acceptance_status ?? 'CONFLICT'), requestId);
      }

      const refreshed = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<Record<string, unknown>>();
      return replyJson({ quotation: await hydrateQuotation(env.DB, refreshed!) }, requestId);
    }

    // Action: revise (supersedes SENT/EXPIRED/REFUSED quote and opens a new DRAFT)
    if (action === 'revise') {
      if (!['SENT', 'EXPIRED', 'REFUSED'].includes(String(currentRow.acceptance_status))) {
        return quoteTerminalConflict(String(currentRow.acceptance_status), requestId);
      }

      const existingItems = await env.DB
        .prepare(`SELECT id, description, quantity, unit_price_cents, total_cents FROM quotation_line_items WHERE quote_id = ? AND workspace_id = ? ORDER BY line_order ASC`)
        .bind(quoteId, workspaceId)
        .all<{ id: string; description: string; quantity: number; unit_price_cents: number; total_cents: number }>();

      const newTitle = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : String(currentRow.title);
      const calc = body.line_items !== undefined
        ? validateAndComputeLineItems(body.line_items)
        : validateAndComputeLineItems(
            existingItems.results.map(i => ({
              id: i.id,
              description: i.description,
              quantity: i.quantity,
              unit_price: i.unit_price_cents / 100,
            }))
          );

      if (!calc.valid || !calc.items) {
        return validationErrorResponse(calc.error || 'Invalid line items', [], requestId);
      }

      if (!(await quotationHasValidJobIntent(env.DB, workspaceId, currentRow))) {
        return invalidQuotationCustomer(requestId);
      }

      if (!(await authorizeQuoteRole(env.DB, workspaceId, auth))) {
        return accessDeniedResponse('Permission changed', requestId);
      }

      const expectedVersion = Number(currentRow.version);
      const nextVersion = expectedVersion + 1;
      const revisedQuoteId = `QUOTE-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;

      const batchRes = await env.DB.batch([
        env.DB.prepare(
          `UPDATE quotations
           SET acceptance_status = 'SUPERSEDED', version = version + 1, updated_by = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ? AND version = ? AND acceptance_status IN ('SENT', 'EXPIRED', 'REFUSED')`
        ).bind(auth.userId, nowIso, quoteId, workspaceId, expectedVersion),
        env.DB.prepare(
          `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at)
           SELECT ?, ?, ?, 'SUPERSEDED', ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM quotations WHERE id = ? AND workspace_id = ? AND version = ? AND acceptance_status = 'SUPERSEDED')
             AND NOT EXISTS (SELECT 1 FROM quotation_events WHERE quote_id = ? AND workspace_id = ? AND event_type = 'SUPERSEDED')`
        ).bind(
          `qevt_${crypto.randomUUID()}`,
          workspaceId,
          quoteId,
          auth.userId,
          actorName,
          requestId,
          JSON.stringify({ superseded_by: revisedQuoteId }),
          nowIso,
          quoteId,
          workspaceId,
          nextVersion,
          quoteId,
          workspaceId
        ),
        env.DB.prepare(
          `UPDATE quotation_follow_ups SET status = 'CANCELLED', updated_at = ?
           WHERE quote_id = ? AND workspace_id = ? AND status = 'SCHEDULED'
             AND EXISTS (SELECT 1 FROM quotation_events WHERE quote_id = ? AND workspace_id = ? AND request_id = ? AND event_type = 'SUPERSEDED')`
        ).bind(nowIso, quoteId, workspaceId, quoteId, workspaceId, requestId),
        env.DB.prepare(
          `INSERT INTO quotations (
            id, workspace_id, job_id, customer_id, brand_id, external_myob_ref, title,
            subtotal_cents, gst_cents, total_cents, acceptance_status, supersedes_quote_id,
            version, created_by, updated_by, created_at, updated_at
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, 1, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM quotations WHERE id = ? AND workspace_id = ? AND version = ? AND acceptance_status = 'SUPERSEDED')
            AND EXISTS (SELECT 1 FROM quotation_events WHERE quote_id = ? AND workspace_id = ? AND request_id = ? AND event_type = 'SUPERSEDED')`
        ).bind(
          revisedQuoteId,
          workspaceId,
          currentRow.job_id,
          currentRow.customer_id,
          currentRow.brand_id,
          currentRow.external_myob_ref,
          newTitle,
          calc.subtotalCents!,
          calc.gstCents!,
          calc.totalCents!,
          quoteId,
          auth.userId,
          auth.userId,
          nowIso,
          nowIso,
          quoteId,
          workspaceId,
          nextVersion,
          quoteId,
          workspaceId,
          requestId
        ),
        ...calc.items.map((item, idx) =>
          env.DB.prepare(
            `INSERT INTO quotation_line_items (
              id, workspace_id, quote_id, line_order, description, quantity, unit_price_cents, total_cents
            )
            SELECT ?, ?, ?, ?, ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM quotations WHERE id = ? AND workspace_id = ? AND version = ? AND acceptance_status = 'SUPERSEDED')
              AND EXISTS (SELECT 1 FROM quotation_events WHERE quote_id = ? AND workspace_id = ? AND request_id = ? AND event_type = 'SUPERSEDED')`
          ).bind(
            `${revisedQuoteId}:${item.id}:${idx}`,
            workspaceId,
            revisedQuoteId,
            idx,
            item.description,
            item.quantity,
            item.unitPriceCents,
            item.totalCents,
            quoteId,
            workspaceId,
            nextVersion,
            quoteId,
            workspaceId,
            requestId
          )
        ),
        env.DB.prepare(
          `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at)
           SELECT ?, ?, ?, 'CREATED', ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM quotations WHERE id = ? AND workspace_id = ? AND version = ? AND acceptance_status = 'SUPERSEDED')
             AND EXISTS (SELECT 1 FROM quotation_events WHERE quote_id = ? AND workspace_id = ? AND request_id = ? AND event_type = 'SUPERSEDED')`
        ).bind(
          `qevt_${crypto.randomUUID()}`,
          workspaceId,
          revisedQuoteId,
          auth.userId,
          actorName,
          requestId,
          JSON.stringify({ supersedes_quote_id: quoteId }),
          nowIso,
          quoteId,
          workspaceId,
          nextVersion,
          quoteId,
          workspaceId,
          requestId
        ),
      ]);

      if (batchRes[0].meta.changes !== 1) {
        const latest = await env.DB.prepare(`SELECT acceptance_status FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<{ acceptance_status: string }>();
        return quoteTerminalConflict(String(latest?.acceptance_status ?? 'CONFLICT'), requestId);
      }

      const revised = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(revisedQuoteId, workspaceId).first<Record<string, unknown>>();
      return replyJson({ quotation: await hydrateQuotation(env.DB, revised!) }, requestId, 201);
    }

    if (action === 'follow-ups/reconcile') {
      if (!(await authorizeQuoteRole(env.DB, workspaceId, auth))) return accessDeniedResponse('Permission changed', requestId);
      if (body.stage !== 'STAGE_1_COURTESY' && body.stage !== 'STAGE_2_EXPIRY') return validationErrorResponse('Valid stage required', [], requestId);
      const fu = await env.DB.prepare(`SELECT * FROM quotation_follow_ups WHERE quote_id=? AND workspace_id=? AND stage=?`)
        .bind(quoteId, workspaceId, body.stage).first<QuotationFollowUpRecord>();
      if (!fu?.email_delivery_id) return createProblemResponse(409, 'NO_FOLLOW_UP_CLAIM', 'conflict', 'Conflict', 'No follow-up delivery awaits reconciliation', requestId);
      const ref = fu.email_delivery_id;
      if (body.outcome === 'UNRESOLVED') {
        if (membership.role !== 'owner_admin' && membership.role !== 'super_admin') return accessDeniedResponse('Administrator permission required', requestId);
        const evidence = typeof body.evidence_reference === 'string' ? body.evidence_reference.trim() : '';
        if (!/^[A-Za-z0-9._:/-]{1,200}$/.test(evidence) || /qtok_/i.test(evidence)) return validationErrorResponse('A valid evidence reference is required', [], requestId);
        const saved = await env.DB.prepare(`INSERT INTO quotation_dispatch_reconciliations(id,workspace_id,quote_id,historical_reference,actor_user_id,outcome,evidence_reference,request_id,created_at)
          SELECT ?,?,?,?,?,'UNRESOLVED',?,?,? WHERE EXISTS (SELECT 1 FROM quotation_follow_ups WHERE id=? AND workspace_id=? AND quote_id=? AND email_delivery_id=?) AND ${currentQuoteAdmin}`)
          .bind(`qrec_${crypto.randomUUID()}`,workspaceId,quoteId,`followup:${fu.id}:${ref}`,auth.userId,evidence,requestId,nowIso,fu.id,workspaceId,quoteId,ref,workspaceId,auth.userId,auth.providerSubjectId).run();
        if (saved.meta.changes !== 1) return createProblemResponse(409,'DISPATCH_UNCERTAIN','conflict','Conflict','Follow-up or permission changed',requestId);
        return replyJson({reconciled:false,status:'UNRESOLVED'},requestId,202);
      }
      const rows = await env.DB.prepare(`SELECT id, status, transport_mode FROM email_deliveries WHERE workspace_id=? AND category='QUOTE' AND (id=? OR request_id=?)`)
        .bind(workspaceId, ref, /^(CLAIM|UNCERTAIN|QUEUED):/.test(ref) ? ref.slice(ref.indexOf(':') + 1) : '').all<{id:string;status:string;transport_mode:string}>();
      if (rows.results.length !== 1 || rows.results[0].status !== 'SENT') return createProblemResponse(409, 'DISPATCH_UNCERTAIN', 'conflict', 'Conflict', 'Delivery is not conclusively resolved', requestId);
      const delivery = rows.results[0];
      const eventId = `qfu-reconciled:${fu.id}:${delivery.id}`;
      const [recorded] = await env.DB.batch([
        env.DB.prepare(`INSERT OR IGNORE INTO quotation_events (id,workspace_id,quote_id,event_type,actor_user_id,actor_name,request_id,details_json,created_at)
          SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM quotation_follow_ups WHERE id=? AND workspace_id=? AND email_delivery_id=?)
          AND EXISTS (SELECT 1 FROM email_deliveries WHERE id=? AND workspace_id=? AND status=?) AND ${currentQuotePrivilege}`)
          .bind(eventId,workspaceId,quoteId,'FOLLOW_UP_RECONCILED',auth.userId,actorName,requestId,JSON.stringify({stage:body.stage,delivery_id:delivery.id,status:delivery.status,transport:delivery.transport_mode,is_synthetic:delivery.transport_mode==='SANDBOX_SYNTHETIC'}),nowIso,fu.id,workspaceId,ref,delivery.id,workspaceId,delivery.status,workspaceId,auth.userId,auth.providerSubjectId),
        env.DB.prepare(`UPDATE quotation_follow_ups SET status=CASE WHEN status='SCHEDULED' AND ?='SENT' THEN 'SENT' ELSE status END,
          sent_at=CASE WHEN status='SCHEDULED' AND ?='SENT' THEN ? ELSE sent_at END,
          email_delivery_id=CASE WHEN status='SCHEDULED' AND ?='FAILED' THEN NULL ELSE ? END, updated_at=?
          WHERE id=? AND workspace_id=? AND email_delivery_id=? AND EXISTS (SELECT 1 FROM quotation_events WHERE id=?)`)
          .bind(delivery.status,delivery.status,nowIso,delivery.status,delivery.id,nowIso,fu.id,workspaceId,ref,eventId),
      ]);
      if (recorded.meta.changes !== 1) return createProblemResponse(409, 'DISPATCH_UNCERTAIN', 'conflict', 'Conflict', 'Follow-up has already been reconciled or changed', requestId);
      return replyJson({ reconciled: true, status: delivery.status, delivery_id: delivery.id, transport:delivery.transport_mode, is_synthetic:delivery.transport_mode==='SANDBOX_SYNTHETIC' }, requestId);
    }

    // Action: follow-ups/dispatch
    if (action === 'follow-ups/dispatch') {
      if (currentRow.acceptance_status !== 'SENT') {
        return quoteTerminalConflict(String(currentRow.acceptance_status), requestId);
      }
      const stage = body.stage === 'STAGE_2_EXPIRY' ? 'STAGE_2_EXPIRY' : 'STAGE_1_COURTESY';

      if (!(await authorizeQuoteRole(env.DB, workspaceId, auth))) {
        return accessDeniedResponse('Permission changed', requestId);
      }

      const fu = await env.DB
        .prepare(`SELECT * FROM quotation_follow_ups WHERE quote_id = ? AND workspace_id = ? AND stage = ?`)
        .bind(quoteId, workspaceId, stage)
        .first<QuotationFollowUpRecord>();

      if (!fu) return resourceNotFoundResponse('Follow-up stage not found', requestId);
      if (fu.status !== 'SCHEDULED') {
        return createProblemResponse(409, 'FOLLOW_UP_NOT_SCHEDULED', 'conflict', 'Conflict', `Follow-up ${stage} is already ${fu.status}`, requestId);
      }

      // Follow-up dates are stored as Brisbane business dates. Use the same
      // serialized business instant as quote issuance so UTC midnight cannot
      // make an early dispatch eligible (or delay an eligible one).
      const businessDate = serializeBusinessInstant(nowFn()).slice(0, 10);
      if (fu.scheduled_date > businessDate) {
        return createProblemResponse(409, 'FOLLOW_UP_NOT_DUE', 'conflict', 'Conflict',
          `Follow-up ${stage} is scheduled for ${fu.scheduled_date}`, requestId);
      }

      // The caller cannot redirect a scheduled quote communication. Use one
      // unique successful initial quote-send event as the persisted address
      // source, and fail closed if history is missing or ambiguous.
      const successfulSends = await env.DB.prepare(`SELECT e.details_json FROM quotation_events e
        JOIN quotation_dispatch_operations d ON d.workspace_id=e.workspace_id AND d.quote_id=e.quote_id
          AND d.request_id=e.request_id AND d.action='SEND' AND d.phase='SENT'
        WHERE e.workspace_id=? AND e.quote_id=? AND e.event_type='EMAIL_DISPATCHED'
          AND json_valid(e.details_json) AND json_extract(e.details_json,'$.category')='QUOTE_SENT'
          AND json_extract(e.details_json,'$.status') IN ('SENT','SANDBOX_LOGGED')
        ORDER BY e.created_at,e.rowid`)
        .bind(workspaceId, quoteId).all<{ details_json: string }>();
      if (successfulSends.results.length !== 1) {
        return createProblemResponse(409, 'FOLLOW_UP_RECIPIENT_UNAVAILABLE', 'conflict', 'Conflict',
          'A unique successful initial quote delivery is required', requestId);
      }
      let recipientEmail = '';
      try {
        const details = JSON.parse(successfulSends.results[0].details_json) as Record<string, unknown>;
        recipientEmail = typeof details.recipient_email === 'string' ? details.recipient_email.trim().toLowerCase() : '';
      } catch { /* malformed persisted history fails closed */ }
      if (!isValidEmailAddress(recipientEmail)) {
        return createProblemResponse(409, 'FOLLOW_UP_RECIPIENT_UNAVAILABLE', 'conflict', 'Conflict',
          'The successful initial quote delivery has no valid recipient', requestId);
      }

      const claimToken = `CLAIM:${requestId}`;
      const claimRes = await env.DB
        .prepare(
          `UPDATE quotation_follow_ups
           SET email_delivery_id = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ? AND status = 'SCHEDULED' AND email_delivery_id IS NULL
             AND EXISTS (SELECT 1 FROM quotations q WHERE q.id=quotation_follow_ups.quote_id AND q.workspace_id=quotation_follow_ups.workspace_id
               AND q.acceptance_status='SENT' AND julianday(q.expires_at)>julianday(?)) AND ${currentQuotePrivilege}`
        )
        .bind(claimToken, nowIso, fu.id, workspaceId, serializeBusinessInstant(nowFn()), workspaceId, auth.userId, auth.providerSubjectId)
        .run();

      if (claimRes.meta.changes !== 1) {
        return createProblemResponse(
          409,
          'FOLLOW_UP_NOT_SCHEDULED',
          'conflict',
          'Conflict',
          `Follow-up ${stage} is already claimed, awaiting reconciliation, or no longer SCHEDULED`,
          requestId
        );
      }

      let dispatch: QuoteEmailDispatchResult;
      try {
        dispatch = await emailDispatcher({
          workspaceId,
          to: recipientEmail,
          subject:
            stage === 'STAGE_1_COURTESY'
              ? `Courtesy Follow-Up: Quotation ${currentRow.external_myob_ref || quoteId}`
              : `Expiry Warning: Quotation ${currentRow.external_myob_ref || quoteId} expires ${currentRow.expires_at}`,
          textBody: `Reminder regarding quotation "${currentRow.title}" (valid until ${currentRow.expires_at}).`,
          category: stage === 'STAGE_1_COURTESY' ? 'QUOTE_FOLLOW_UP_STAGE_1' : 'QUOTE_FOLLOW_UP_STAGE_2',
          referenceId: fu.id,
          requestId,
        });
      } catch (err) {
        const classified = classifyDispatchFailure(err);
        dispatch = {
          deliveryId: '',
          status: classified.status,
          transport: 'dispatcher_error',
          error: classified.error,
        };
      }

      if (dispatch.error) dispatch = { ...dispatch, error: 'Delivery provider reported an error.' };

      if (dispatch.status === 'SENT' || dispatch.status === 'SANDBOX_LOGGED') {
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE quotation_follow_ups
             SET status = 'SENT', sent_at = ?, email_delivery_id = ?, updated_at = ?
             WHERE id = ? AND workspace_id = ? AND status = 'SCHEDULED' AND email_delivery_id = ?`
          ).bind(nowIso, dispatch.deliveryId, nowIso, fu.id, workspaceId, claimToken),
          env.DB.prepare(
            `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at)
             VALUES (?, ?, ?, 'FOLLOW_UP_SENT', ?, ?, ?, ?, ?)`
          ).bind(
            `qevt_${crypto.randomUUID()}`,
            workspaceId,
            quoteId,
            auth.userId,
            actorName,
            requestId,
            JSON.stringify({ stage, delivery_id: dispatch.deliveryId, status: dispatch.status, transport: dispatch.transport, recipient_email: recipientEmail }),
            nowIso
          ),
        ]);
      } else if (dispatch.status === 'FAILED') {
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE quotation_follow_ups
             SET status = 'SCHEDULED', sent_at = NULL, email_delivery_id = NULL, updated_at = ?
             WHERE id = ? AND workspace_id = ? AND status = 'SCHEDULED' AND email_delivery_id = ?`
          ).bind(nowIso, fu.id, workspaceId, claimToken),
          env.DB.prepare(
            `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at)
             VALUES (?, ?, ?, 'FOLLOW_UP_FAILED', ?, ?, ?, ?, ?)`
          ).bind(
            `qevt_${crypto.randomUUID()}`,
            workspaceId,
            quoteId,
            auth.userId,
            actorName,
            requestId,
            JSON.stringify({
              stage,
              delivery_id: dispatch.deliveryId || null,
              status: 'FAILED',
              transport: dispatch.transport,
              recipient_email: recipientEmail,
              ...(dispatch.error ? { error: dispatch.error } : {}),
            }),
            nowIso
          ),
        ]);
      } else {
        // UNCERTAIN or QUEUED: keep status = 'SCHEDULED' and preserve deliveryId/lock so it cannot double-send
        const nonNullRef = dispatch.deliveryId || `${dispatch.status}:${requestId}`;
        const eventType = dispatch.status === 'UNCERTAIN' ? 'FOLLOW_UP_UNCERTAIN' : 'FOLLOW_UP_QUEUED';
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE quotation_follow_ups
             SET status = 'SCHEDULED', sent_at = NULL, email_delivery_id = ?, updated_at = ?
             WHERE id = ? AND workspace_id = ? AND status = 'SCHEDULED' AND email_delivery_id = ?`
          ).bind(nonNullRef, nowIso, fu.id, workspaceId, claimToken),
          env.DB.prepare(
            `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            `qevt_${crypto.randomUUID()}`,
            workspaceId,
            quoteId,
            eventType,
            auth.userId,
            actorName,
            requestId,
            JSON.stringify({
              stage,
              delivery_id: dispatch.deliveryId || null,
              status: dispatch.status,
              transport: dispatch.transport,
              recipient_email: recipientEmail,
              ...(dispatch.error ? { error: dispatch.error } : {}),
            }),
            nowIso
          ),
        ]);
      }

      const refreshed = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<Record<string, unknown>>();
      return replyJson({ quotation: await hydrateQuotation(env.DB, refreshed!), email_dispatch: dispatch }, requestId);
    }

    return resourceNotFoundResponse('Unsupported quotation action', requestId);
  } catch (error) {
    logger.error('QUOTATIONS_ERROR', 'Unexpected error handling quotation request', {
      fields: { error: error instanceof Error ? error.message : String(error) },
    });
    return internalErrorResponse('An unexpected error occurred while processing the quotation request', requestId);
  }
}

async function hydratePublicQuotation(db: D1Database, row: Record<string, unknown>) {
  const quote = await hydrateQuotation(db, row);
  return {
    id: quote.id,
    job_id: quote.job_id,
    brand_id: quote.brand_id,
    title: quote.title,
    subtotal: quote.subtotal,
    gst: quote.gst,
    total: quote.total,
    terms_version: quote.terms_version,
    terms_content_snapshot: quote.terms_content_snapshot,
    frozen_issuer_snapshot: quote.frozen_issuer_snapshot,
    acceptance_status: quote.acceptance_status,
    issued_at: quote.issued_at,
    expires_at: quote.expires_at,
    accepted_at: quote.accepted_at,
    accepted_by_name: quote.accepted_by_name,
    refused_at: quote.refused_at,
    refusal_reason: quote.refusal_reason,
    revoked_at: quote.revoked_at,
    line_items: quote.line_items.map(({ id, line_order, description, quantity, unit_price, total }) => ({
      id, line_order, description, quantity, unit_price, total,
    })),
    simulated_delivery: quote.follow_ups.some(f => f.channel === 'EMAIL_SIMULATED') ||
      quote.events.some(e => /sandbox|simulated/i.test(String(e.details?.transport ?? ''))),
  };
}

export async function handlePublicQuotationToken(
  request: Request,
  env: Env,
  token: string,
  action: 'accept' | 'refuse' | undefined,
  requestId: string,
  options: QuotationsHandlerOptions = {}
): Promise<Response> {
  const nowFn = options.now ?? (() => new Date());
  const nowIso = serializeBusinessInstant(nowFn());

  if (!token || token.length < 12) {
    return resourceNotFoundResponse('Invalid acceptance token', requestId);
  }

  const tokenHash = await sha256Hex(token);
  const existing = await env.DB
    .prepare(`SELECT * FROM quotations WHERE acceptance_token_hash = ?
      UNION ALL
      SELECT q.* FROM quotation_events e
      JOIN quotations q ON q.id = e.quote_id AND q.workspace_id = e.workspace_id
      WHERE e.id = ? AND e.event_type = ?
      LIMIT 1`)
    .bind(tokenHash, resendLinkId(tokenHash), RESEND_LINK_EVENT)
    .first<Record<string, unknown>>();

  if (!existing) {
    return resourceNotFoundResponse('Invalid or unknown acceptance token', requestId);
  }

  const current = await expireQuoteIfNeeded(env.DB, existing, nowIso, requestId);
  const workspaceId = String(current.workspace_id);
  const quoteId = String(current.id);

  if (!action) {
    if (request.method !== 'GET') {
      return createProblemResponse(405, 'METHOD_NOT_ALLOWED', 'method-not-allowed', 'Method Not Allowed', 'Only GET is supported', requestId, undefined, undefined, { Allow: 'GET' });
    }
    return replyJson({ quotation: await hydratePublicQuotation(env.DB, current) }, requestId);
  }

  if (request.method !== 'POST') {
    return createProblemResponse(405, 'METHOD_NOT_ALLOWED', 'method-not-allowed', 'Method Not Allowed', 'Only POST is supported', requestId, undefined, undefined, { Allow: 'POST' });
  }

  if (current.acceptance_status !== 'SENT') {
    return quoteTerminalConflict(String(current.acceptance_status), requestId);
  }

  const body = await parseOptionalJsonObject(request);
  if (!body) return validationErrorResponse('Invalid JSON payload', [], requestId);
  const decisionNow = serializeBusinessInstant(nowFn());
  const latest = await expireQuoteIfNeeded(env.DB, current, decisionNow, requestId);
  if (latest.acceptance_status !== 'SENT') return quoteTerminalConflict(String(latest.acceptance_status), requestId);

  if (action === 'accept') {
    if (body.confirmed !== true) {
      return validationErrorResponse('Customer acceptance confirmation is required', [{ pointer: '/confirmed', code: 'REQUIRED', message: 'confirmed must be true' }], requestId);
    }
    const acceptedByName = typeof body.accepted_by_name === 'string' && body.accepted_by_name.trim()
      ? body.accepted_by_name.trim().slice(0, 120)
      : 'Customer (Recipient Portal)';

    const expectedVersion = Number(current.version);
    const update = env.DB.prepare(
      `UPDATE quotations
       SET acceptance_status = 'ACCEPTED', accepted_at = ?, accepted_by_name = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND workspace_id = ? AND acceptance_status = 'SENT' AND version = ? AND (expires_at IS NULL OR julianday(expires_at) > julianday(COALESCE(?, 'now')))`
    ).bind(decisionNow, acceptedByName, decisionNow, quoteId, workspaceId, expectedVersion, options.now ? decisionNow : null);
    const changed = await commitQuotationTerminalTransition(env.DB, update, {
      workspaceId, quoteId, type: 'ACCEPTED', actorId: null, actorName: acceptedByName,
      requestId, details: { via: 'public_token' }, now: decisionNow,
    });
    if (!changed) {
      const latest = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<Record<string, unknown>>();
      const effective = latest ? await expireQuoteIfNeeded(env.DB, latest, serializeBusinessInstant(nowFn()), requestId) : null;
      return quoteTerminalConflict(effective?.acceptance_status === 'SENT' ? 'CONFLICT' : String(effective?.acceptance_status ?? 'CONFLICT'), requestId);
    }

    const refreshed = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<Record<string, unknown>>();
    return replyJson({ quotation: await hydratePublicQuotation(env.DB, refreshed!) }, requestId);
  }

  if (action === 'refuse') {
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!reason || reason.length > 500) {
      return validationErrorResponse('Refusal reason is required (1..500 chars)', [{ pointer: '/reason', code: 'REQUIRED', message: 'reason is required' }], requestId);
    }

    const expectedVersion = Number(current.version);
    const nextVersion = expectedVersion + 1;
    const batchRes = await env.DB.batch([
      env.DB.prepare(
        `UPDATE quotations
         SET acceptance_status = 'REFUSED', refused_at = ?, refusal_reason = ?, version = version + 1, updated_at = ?
         WHERE id = ? AND workspace_id = ? AND acceptance_status = 'SENT' AND version = ? AND (expires_at IS NULL OR julianday(expires_at) > julianday(COALESCE(?, 'now')))`
      ).bind(decisionNow, reason, decisionNow, quoteId, workspaceId, expectedVersion, options.now ? decisionNow : null),
      env.DB.prepare(
        `UPDATE quotation_follow_ups SET status = 'CANCELLED', updated_at = ?
         WHERE quote_id = ? AND workspace_id = ? AND status = 'SCHEDULED'
           AND EXISTS (SELECT 1 FROM quotations WHERE id = ? AND workspace_id = ? AND version = ? AND acceptance_status = 'REFUSED')`
      ).bind(decisionNow, quoteId, workspaceId, quoteId, workspaceId, nextVersion),
      env.DB.prepare(
        `INSERT INTO quotation_events (id, workspace_id, quote_id, event_type, actor_user_id, actor_name, request_id, details_json, created_at)
         SELECT ?, ?, ?, 'REFUSED', NULL, 'Customer (Recipient Portal)', ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM quotations WHERE id = ? AND workspace_id = ? AND version = ? AND acceptance_status = 'REFUSED')
           AND NOT EXISTS (SELECT 1 FROM quotation_events WHERE quote_id = ? AND workspace_id = ? AND event_type = 'REFUSED')`
      ).bind(`qevt_${crypto.randomUUID()}`, workspaceId, quoteId, requestId, JSON.stringify({ via: 'public_token', reason }), decisionNow, quoteId, workspaceId, nextVersion, quoteId, workspaceId),
    ]);

    if (batchRes[0].meta.changes !== 1) {
      const latest = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<Record<string, unknown>>();
      const effective = latest ? await expireQuoteIfNeeded(env.DB, latest, serializeBusinessInstant(nowFn()), requestId) : null;
      return quoteTerminalConflict(String(effective?.acceptance_status ?? 'CONFLICT'), requestId);
    }

    const refreshed = await env.DB.prepare(`SELECT * FROM quotations WHERE id = ? AND workspace_id = ?`).bind(quoteId, workspaceId).first<Record<string, unknown>>();
    return replyJson({ quotation: await hydratePublicQuotation(env.DB, refreshed!) }, requestId);
  }

  return resourceNotFoundResponse('Unsupported action', requestId);
}
