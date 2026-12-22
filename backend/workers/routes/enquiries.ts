/**
 * CABMS Worker Route Handlers: Persistent Website Enquiries
 *
 * Implements:
 * - POST /api/v1/public/enquiries (public website intake with workspace routing, spam/auth guard, idempotency, ack email hook)
 * - GET  /api/v1/workspaces/:workspaceId/enquiries (list enquiries + counts, office/admin RBAC)
 * - POST /api/v1/workspaces/:workspaceId/enquiries (staff manual enquiry intake)
 * - POST /api/v1/workspaces/:workspaceId/enquiries/:enquiryId/convert (atomic enquiry-to-customer/job conversion)
 * - POST /api/v1/workspaces/:workspaceId/enquiries/:enquiryId/dismiss (atomic enquiry dismissal)
 */

import type { D1Database, D1PreparedStatement } from '../../db/d1.ts';
import type { AuthContext, Env } from '../../types.ts';
import { authorizeWorkspaceAccess, productionAuthenticationService, type AuthenticationService } from '../auth.ts';
import { approvedMembership } from '../privilegedApproval.ts';
import {
  accessDeniedResponse,
  authenticationRequiredResponse,
  createProblemResponse,
  resourceNotFoundResponse,
  validationErrorResponse,
} from '../problem.ts';
import { billingStorageReady } from '../../modules/accounting/billingCustomer.ts';
import { StructuredLogger } from '../logger.ts';
import { prepareEmailDelivery, type EmailDeliveryRecord } from '../../services/emailService.ts';

const EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

const DOMAIN_WORKSPACE_MAP: Record<string, string> = {
  'solarcell.com.au': 'solarcell',
  'www.solarcell.com.au': 'solarcell',
  // Legacy Solarcell domain retained for existing plugin configurations.
  'solarcell.au': 'solarcell',
  'www.solarcell.au': 'solarcell',
  // Current Smart Home domain plus legacy aliases.
  'goldcoastsmarthomesolutions.com.au': 'smart_home',
  'www.goldcoastsmarthomesolutions.com.au': 'smart_home',
  'smarthomesolutions.com.au': 'smart_home',
  'www.smarthomesolutions.com.au': 'smart_home',
  // Current CCTV domain plus legacy aliases.
  'goldcoastcctvsecurity.com.au': 'cctv',
  'www.goldcoastcctvsecurity.com.au': 'cctv',
  'goldcoastcctv.com.au': 'cctv',
  'www.goldcoastcctv.com.au': 'cctv',
};

const ALLOWED_INTAKE_KEYS = new Set([
  'workspace_id',
  'brand_id',
  'source_website',
  'customer_name',
  'email',
  'phone',
  'site_address',
  'suburb',
  'postcode',
  'service_requested',
  'notes',
  'idempotency_key',
  'website_hp',
]);

const ALLOWED_CONVERT_KEYS = new Set([
  'workflow_kind',
  'customer_mode',
  'customer_id',
  'job_type_id',
  'job_title',
  'site_address',
]);

const ALLOWED_STAFF_SQL = `EXISTS (
  SELECT 1 FROM workspace_memberships wm
  JOIN users u ON u.id = wm.user_id AND u.disabled = 0
  JOIN user_identity_mappings im ON im.user_id = u.id AND im.provider_id = 'firebase'
  WHERE wm.workspace_id = ? AND wm.user_id = ? AND im.provider_subject_id = ?
    AND wm.role IN ('super_admin', 'owner_admin', 'office_staff') AND ${approvedMembership}
)`;

export interface WebsiteEnquiryRow {
  id: string;
  workspace_id: string;
  source_website: string;
  customer_name: string;
  email: string;
  phone: string;
  site_address: string | null;
  service_requested: string;
  notes: string | null;
  status: 'PENDING_REVIEW' | 'CONVERTED_TO_JOB' | 'DISMISSED' | 'SPAM_BLOCKED';
  intake_channel: 'PUBLIC_FORM' | 'STAFF_MANUAL' | 'SIMULATED';
  idempotency_key: string | null;
  dedup_fingerprint: string;
  matched_customer_id: string | null;
  converted_job_id: string | null;
  converted_job_type_id: string | null;
  acknowledgement_status: 'PENDING' | 'SENT' | 'SANDBOX_SIMULATED' | 'FAILED' | 'SKIPPED';
  acknowledgement_message_id: string | null;
  acknowledgement_error: string | null;
  acknowledgement_operation_state?: AcknowledgementState | null;
  spam_score: number;
  spam_reason: string | null;
  created_by_user_id: string | null;
  reviewed_by_user_id: string | null;
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface EnquiryEmailPayload {
  workspaceId: string;
  to: string;
  customerName: string;
  enquiryId: string;
  serviceRequested: string;
  subject: string;
  text: string;
  html?: string;
}

export interface EnquiryEmailDispatchResult {
  status: 'SENT' | 'SANDBOX_SIMULATED' | 'FAILED' | 'SKIPPED' | 'UNCERTAIN';
  messageId?: string;
  error?: string;
}

export interface PublicEnquiryReceipt {
  id: string;
  status: WebsiteEnquiryRow['status'];
  created_at: string;
  acknowledgement_status: WebsiteEnquiryRow['acknowledgement_status'];
}

function toPublicEnquiryReceipt(row: WebsiteEnquiryRow): PublicEnquiryReceipt {
  return {
    id: row.id,
    status: row.status,
    created_at: row.created_at,
    acknowledgement_status: row.acknowledgement_status,
  };
}

export type EnquiryEmailHook = (
  payload: EnquiryEmailPayload,
  env: Env
) => Promise<EnquiryEmailDispatchResult>;

export type EnquiriesEnv = Env & {
  ENQUIRY_INTAKE_TOKEN?: string;
  ENQUIRY_INTAKE_TOKEN_SOLARCELL?: string;
  ENQUIRY_INTAKE_TOKEN_SMART_HOME?: string;
  ENQUIRY_INTAKE_TOKEN_CCTV?: string;
};

type AcknowledgementState = EnquiryEmailDispatchResult['status'] | 'QUEUED' | 'CLAIMED';
const ACKNOWLEDGEMENT_CLAIM_TIMEOUT_MS = 5 * 60_000;

function staffBindings(workspaceId: string, auth: AuthContext): [string, string, string] {
  return [workspaceId, auth.userId, auth.providerSubjectId];
}

function jsonReply(data: unknown, requestId: string, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { 'X-Request-Id': requestId },
  });
}

async function sha256Hex(parts: unknown[]): Promise<string> {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(parts))
  );
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function tableExists(db: D1Database, tableName: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .bind(tableName)
    .first<{ ok: number }>();
  return !!row;
}

interface EnquiryAuditEvent {
    workspaceId: string;
    enquiryId: string;
    eventType:
      | 'INTAKE_CREATED'
      | 'INTAKE_DUPLICATE_REPLAYED'
      | 'INTAKE_SPAM_BLOCKED'
      | 'ENQUIRY_CONVERTED'
      | 'ENQUIRY_DISMISSED'
      | 'ACK_EMAIL_DISPATCHED'
      | 'ACK_EMAIL_FAILED';
    actorUserId: string | null;
    requestId: string;
    details?: Record<string, unknown>;
}

function prepareAuditEvent(db: D1Database, params: EnquiryAuditEvent, afterTransition = false) {
  // In a D1 batch this must immediately follow the mutation being audited.
  return db
    .prepare(
      `INSERT INTO website_enquiry_audit_events
       (id, workspace_id, enquiry_id, event_type, actor_user_id, request_id, details_json)
       SELECT ?, ?, ?, ?, ?, ?, ?${afterTransition ? ' WHERE changes() = 1' : ''}`
    )
    .bind(
      `eaud_${crypto.randomUUID()}`,
      params.workspaceId,
      params.enquiryId,
      params.eventType,
      params.actorUserId,
      params.requestId,
      JSON.stringify(params.details ?? {})
    );
}

async function recordAuditEvent(db: D1Database, params: EnquiryAuditEvent): Promise<void> {
  await prepareAuditEvent(db, params).run();
}

async function requireOfficeStaff(
  request: Request,
  env: Env,
  workspaceId: string,
  requestId: string,
  authentication: AuthenticationService
): Promise<{ auth: AuthContext } | { response: Response }> {
  const auth = await authentication.authenticateRequest(env.DB, request, env);
  if (!auth) {
    return {
      response: authenticationRequiredResponse('Valid staff authentication token is required', requestId),
    };
  }
  const membership = await authorizeWorkspaceAccess(env.DB, workspaceId, auth);
  if (!membership || membership.role === 'technician') {
    return {
      response: accessDeniedResponse('Office staff or admin access is required for website enquiries', requestId),
    };
  }
  return { auth };
}

function validateAndNormalizeIntake(
  raw: unknown,
  headerIdempotencyKey: string | null,
  forcedWorkspaceId?: string
):
  | {
      ok: true;
      data: {
        workspaceHint: string;
        sourceWebsite: string;
        customerName: string;
        email: string;
        phone: string;
        siteAddress: string | null;
        serviceRequested: string;
        notes: string | null;
        idempotencyKey: string | null;
      };
    }
  | { ok: false; detail: string; errors: Array<{ pointer: string; code: string; message: string }> } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      detail: 'Enquiry payload must be a JSON object.',
      errors: [{ pointer: '/', code: 'INVALID_BODY', message: 'Expected JSON object' }],
    };
  }

  const body = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(body).filter(k => !ALLOWED_INTAKE_KEYS.has(k));
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      detail: `Unsupported field(s): ${unknownKeys.join(', ')}`,
      errors: unknownKeys.map(k => ({ pointer: `/${k}`, code: 'UNKNOWN_FIELD', message: 'Unsupported field' })),
    };
  }

  const errors: Array<{ pointer: string; code: string; message: string }> = [];

  if (typeof body.website_hp === 'string' && body.website_hp.trim().length > 0) {
    return {
      ok: false,
      detail: 'Enquiry submission rejected by spam protection.',
      errors: [{ pointer: '/website_hp', code: 'SPAM_DETECTED', message: 'Automated submission rejected' }],
    };
  }

  const customerName = typeof body.customer_name === 'string' ? body.customer_name.trim() : '';
  if (!customerName || customerName.length > 120) {
    errors.push({ pointer: '/customer_name', code: 'INVALID_CUSTOMER_NAME', message: 'Customer name must be 1-120 characters' });
  }

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!email || email.length > 254 || !EMAIL_REGEX.test(email)) {
    errors.push({ pointer: '/email', code: 'INVALID_EMAIL', message: 'A valid email address is required' });
  }

  const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
  if (phone.length < 4 || phone.length > 40) {
    errors.push({ pointer: '/phone', code: 'INVALID_PHONE', message: 'Phone number must be 4-40 characters' });
  }

  const serviceRequested = typeof body.service_requested === 'string' ? body.service_requested.trim() : '';
  if (!serviceRequested || serviceRequested.length > 500) {
    errors.push({ pointer: '/service_requested', code: 'INVALID_SERVICE', message: 'Requested service must be 1-500 characters' });
  }

  if (body.site_address !== undefined && body.site_address !== null && typeof body.site_address !== 'string') {
    errors.push({ pointer: '/site_address', code: 'INVALID_ADDRESS', message: 'Site address must be text' });
  }
  const siteAddress = typeof body.site_address === 'string' && body.site_address.trim().length > 0
    ? body.site_address.trim()
    : null;
  if (siteAddress && siteAddress.length > 500) {
    errors.push({ pointer: '/site_address', code: 'INVALID_ADDRESS', message: 'Site address must be at most 500 characters' });
  }

  const readAddressPart = (key: 'suburb' | 'postcode', maxLength: number) => {
    if (body[key] === undefined || body[key] === null || body[key] === '') return null;
    if (typeof body[key] !== 'string') {
      errors.push({ pointer: `/${key}`, code: 'INVALID_ADDRESS_PART', message: `${key} must be text` });
      return null;
    }
    const value = body[key].trim();
    if (!value) return null;
    if (value.length > maxLength) {
      errors.push({ pointer: `/${key}`, code: 'INVALID_ADDRESS_PART', message: `${key} must be at most ${maxLength} characters` });
      return null;
    }
    return value;
  };
  const suburb = readAddressPart('suburb', 120);
  const postcode = readAddressPart('postcode', 10);
  if (postcode && !/^\d{4}$/.test(postcode)) {
    errors.push({ pointer: '/postcode', code: 'INVALID_POSTCODE', message: 'Postcode must contain four digits' });
  }
  const addressParts = [
    ...(siteAddress ? [`Street: ${siteAddress}`] : []),
    ...(suburb ? [`Suburb: ${suburb}`] : []),
    ...(postcode ? [`Postcode: ${postcode}`] : []),
  ];
  const persistedSiteAddress = suburb || postcode
    ? addressParts.join('; ')
    : siteAddress;
  if (persistedSiteAddress && persistedSiteAddress.length > 500) {
    errors.push({ pointer: '/site_address', code: 'INVALID_ADDRESS', message: 'Composed site address must be at most 500 characters' });
  }

  const notes = typeof body.notes === 'string' && body.notes.trim().length > 0 ? body.notes.trim() : null;
  if (notes && notes.length > 2000) {
    errors.push({ pointer: '/notes', code: 'INVALID_NOTES', message: 'Notes must be at most 2000 characters' });
  }

  if (notes) {
    const urlMatches = notes.match(/https?:\/\//gi) ?? [];
    if (urlMatches.length > 3) {
      errors.push({ pointer: '/notes', code: 'SPAM_DETECTED', message: 'Too many links in enquiry notes' });
    }
  }

  const rawKey = headerIdempotencyKey ?? (typeof body.idempotency_key === 'string' ? body.idempotency_key : null);
  const idempotencyKey = rawKey ? rawKey.trim() : null;
  if (idempotencyKey !== null && !IDEMPOTENCY_KEY_REGEX.test(idempotencyKey)) {
    errors.push({ pointer: '/idempotency_key', code: 'INVALID_IDEMPOTENCY_KEY', message: 'Invalid idempotency key format' });
  }

  const sourceWebsite = typeof body.source_website === 'string' && body.source_website.trim().length > 0
    ? body.source_website.trim().slice(0, 200)
    : 'website_form';

  const workspaceHint =
    forcedWorkspaceId ||
    (typeof body.workspace_id === 'string' && body.workspace_id.trim()) ||
    (typeof body.brand_id === 'string' && body.brand_id.trim()) ||
    DOMAIN_WORKSPACE_MAP[sourceWebsite.toLowerCase()] ||
    '';

  if (!workspaceHint) {
    errors.push({ pointer: '/workspace_id', code: 'WORKSPACE_ROUTING_REQUIRED', message: 'Valid workspace_id or mapped source_website is required' });
  }

  if (errors.length > 0) {
    return { ok: false, detail: 'Enquiry validation failed.', errors };
  }

  return {
    ok: true,
    data: {
      workspaceHint,
      sourceWebsite,
      customerName,
      email,
      phone,
      siteAddress: persistedSiteAddress,
      serviceRequested,
      notes,
      idempotencyKey,
    },
  };
}

async function resolveWorkspaceId(db: D1Database, hint: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT id FROM workspaces WHERE id = ? OR slug = ? LIMIT 1')
    .bind(hint, hint)
    .first<{ id: string }>();
  return row?.id ?? null;
}

async function findMatchingCustomerId(
  db: D1Database,
  workspaceId: string,
  email: string,
  phone: string
): Promise<string | null> {
  if (!(await tableExists(db, 'customers'))) return null;
  try {
    const rows = await db
      .prepare(
        `SELECT id FROM customers
         WHERE workspace_id = ? AND (lower(email) = lower(?) OR phone = ?)
         LIMIT 2`
      )
      .bind(workspaceId, email, phone)
      .all<{ id: string }>();
    return rows.results.length === 1 ? rows.results[0].id : null;
  } catch {
    return null;
  }
}

async function settleAcknowledgement(
  db: D1Database,
  enquiry: WebsiteEnquiryRow,
  claim: string,
  requestId: string,
  result: EnquiryEmailDispatchResult,
) {
  let persistedStatus: WebsiteEnquiryRow['acknowledgement_status'];
  let persistedError: string | null;
  let eventType: 'ACK_EMAIL_DISPATCHED' | 'ACK_EMAIL_FAILED';

  if (result.status === 'UNCERTAIN') {
    // 0023 schema CHECK allows PENDING/SENT/SANDBOX_SIMULATED/FAILED/SKIPPED; keep PENDING (never coerce to SENT)
    persistedStatus = 'PENDING';
    persistedError = result.error
      ? (result.error.toUpperCase().includes('UNCERTAIN') ? result.error : `Delivery outcome UNCERTAIN: ${result.error}`)
      : 'Delivery outcome UNCERTAIN; reconcile in email_deliveries';
    eventType = 'ACK_EMAIL_FAILED';
  } else if (result.status === 'FAILED') {
    persistedStatus = 'FAILED';
    persistedError = result.error ?? 'Acknowledgement email dispatch failed';
    eventType = 'ACK_EMAIL_FAILED';
  } else if (result.status === 'SENT' || result.status === 'SANDBOX_SIMULATED' || result.status === 'SKIPPED') {
    persistedStatus = result.status;
    persistedError = result.error ?? null;
    eventType = 'ACK_EMAIL_DISPATCHED';
  } else {
    persistedStatus = 'PENDING';
    persistedError = 'Delivery outcome UNCERTAIN; reconcile in email_deliveries';
    eventType = 'ACK_EMAIL_FAILED';
  }

  const now = new Date().toISOString();
  const settleOperation = db.prepare(`UPDATE website_enquiry_acknowledgement_operations SET state = ?, updated_at = ?
    WHERE workspace_id = ? AND enquiry_id = ? AND claim_id = ?
      AND (state = 'CLAIMED' OR (state = 'UNCERTAIN' AND ? <> 'UNCERTAIN'))`)
    .bind(result.status, now, enquiry.workspace_id, enquiry.id, claim, result.status);
  const updateAcknowledgement = db
    .prepare(
      `UPDATE website_enquiries
       SET acknowledgement_status = ?,
           acknowledgement_message_id = ?,
           acknowledgement_error = ?,
           updated_at = ?
       WHERE workspace_id = ? AND id = ? AND changes() = 1`
    )
    .bind(
      persistedStatus,
      result.messageId ?? null,
      persistedError,
      now,
      enquiry.workspace_id,
      enquiry.id
    );
  await db.batch([settleOperation, updateAcknowledgement, prepareAuditEvent(db, {
    workspaceId: enquiry.workspace_id,
    enquiryId: enquiry.id,
    eventType,
    actorUserId: enquiry.created_by_user_id,
    requestId,
    details: {
      acknowledgement_status: persistedStatus,
      outcome: result.status,
      message_id: result.messageId ?? null,
      ...(persistedError ? { error: persistedError } : {}),
    },
  }, true)]);
}

async function advanceAcknowledgement(
  env: EnquiriesEnv,
  enquiry: WebsiteEnquiryRow,
  requestId: string,
  emailHook?: EnquiryEmailHook,
  staffAuth?: AuthContext,
): Promise<WebsiteEnquiryRow> {
  const { DB: db } = env;
  const scope = [enquiry.workspace_id, enquiry.id] as const;
  const lookup = () => db.prepare(`SELECT e.*, a.state AS acknowledgement_operation_state FROM website_enquiries e
    JOIN website_enquiry_acknowledgement_operations a ON a.workspace_id = e.workspace_id AND a.enquiry_id = e.id
    WHERE e.workspace_id = ? AND e.id = ?`).bind(...scope).first<WebsiteEnquiryRow>();
  const op = await db.prepare(`SELECT state, claim_id, claimed_at, delivery_id
    FROM website_enquiry_acknowledgement_operations WHERE workspace_id = ? AND enquiry_id = ?`)
    .bind(...scope).first<{
      state: AcknowledgementState; claim_id: string | null; claimed_at: string | null; delivery_id: string | null;
    }>();
  if (!op) return enquiry;

  if (op.claim_id && (op.state === 'CLAIMED' || op.state === 'UNCERTAIN')) {
    const delivery = await db.prepare(`SELECT id, status, transport_mode FROM email_deliveries
      WHERE workspace_id = ? AND id = ? AND category = 'ENQUIRY_REPLY' AND recipient_email = ?`)
      .bind(enquiry.workspace_id, op.delivery_id, enquiry.email)
      .first<Pick<EmailDeliveryRecord, 'id' | 'status' | 'transport_mode'>>();
    const expired = Date.now() - Date.parse(op.claimed_at ?? '') >= ACKNOWLEDGEMENT_CLAIM_TIMEOUT_MS;
    if (op.state === 'CLAIMED' && expired && delivery?.status === 'QUEUED') {
      // Atomically release only an attempt whose dispatch-start marker was never
      // written. A late original request cannot start after losing this claim.
      const [released] = await db.batch([
        db.prepare(`UPDATE website_enquiry_acknowledgement_operations
          SET state='QUEUED', claim_id=NULL, claimed_at=NULL, delivery_id=NULL, updated_at=?
          WHERE workspace_id=? AND enquiry_id=? AND state='CLAIMED' AND claim_id=? AND claimed_at=? AND delivery_id=?
            AND EXISTS (SELECT 1 FROM email_delivery_audit_events WHERE workspace_id=? AND id=?)
            AND NOT EXISTS (SELECT 1 FROM email_delivery_audit_events WHERE workspace_id=? AND id=?)`)
          .bind(new Date().toISOString(), ...scope, op.claim_id, op.claimed_at, op.delivery_id,
            enquiry.workspace_id, `ackclaim-v2:${op.claim_id}`, enquiry.workspace_id, `ackstart:${op.claim_id}`),
        db.prepare(`UPDATE email_deliveries SET status='FAILED', error_code='DISPATCH_NOT_STARTED',
          error_message='Expired before provider invocation', updated_at=?
          WHERE workspace_id=? AND id=? AND status='QUEUED' AND changes()=1`)
          .bind(new Date().toISOString(), enquiry.workspace_id, op.delivery_id),
      ]);
      if (released.meta.changes === 1) return advanceAcknowledgement(env, enquiry, requestId, emailHook, staffAuth);
    }
    if (delivery?.status === 'SENT') {
      await settleAcknowledgement(db, enquiry, op.claim_id, requestId, {
        status: delivery.transport_mode === 'SANDBOX_SYNTHETIC' ? 'SANDBOX_SIMULATED' : 'SENT', messageId: delivery.id,
      });
    } else if (delivery?.status === 'FAILED' && delivery.transport_mode === 'SANDBOX_SYNTHETIC') {
      await settleAcknowledgement(db, enquiry, op.claim_id, requestId, { status: 'FAILED', messageId: delivery.id });
    } else if (op.state === 'CLAIMED' && (delivery?.status === 'UNCERTAIN' ||
      expired)) {
      await settleAcknowledgement(db, enquiry, op.claim_id, requestId, { status: 'UNCERTAIN', messageId: delivery?.id });
    }
    return (await lookup()) ?? enquiry;
  }
  if (op.state !== 'QUEUED') return { ...enquiry, acknowledgement_operation_state: op.state };

  const payload: EnquiryEmailPayload = {
    workspaceId: enquiry.workspace_id,
    to: enquiry.email,
    customerName: enquiry.customer_name,
    enquiryId: enquiry.id,
    serviceRequested: enquiry.service_requested,
    subject: `We received your enquiry (${enquiry.id})`,
    text: `Hi ${enquiry.customer_name},\n\nThank you for contacting us regarding "${enquiry.service_requested}". Your enquiry reference is ${enquiry.id}.\n\nOur office team will review your request and follow up shortly.`,
  };
  const prepared = await prepareEmailDelivery(db, env, {
    workspaceId: payload.workspaceId, category: 'ENQUIRY_REPLY', toEmail: payload.to,
    toName: payload.customerName, subject: payload.subject, bodyText: payload.text,
    actorUserId: staffAuth?.userId, requestId,
  }, true);
  const token = crypto.randomUUID();
  const now = new Date().toISOString();
  const [claimed, inserted, linked] = await db.batch([
    db.prepare(`UPDATE website_enquiry_acknowledgement_operations
      SET state = 'CLAIMED', claim_id = ?, claimed_at = ?, updated_at = ?
      WHERE workspace_id = ? AND enquiry_id = ? AND state = 'QUEUED'
        ${staffAuth ? `AND ${ALLOWED_STAFF_SQL}` : ''}`)
      .bind(token, now, now, ...scope, ...(staffAuth ? staffBindings(enquiry.workspace_id, staffAuth) : [])),
    prepared.insert,
    db.prepare(`UPDATE website_enquiry_acknowledgement_operations SET delivery_id = ?
      WHERE workspace_id = ? AND enquiry_id = ? AND claim_id = ? AND delivery_id IS NULL
        AND EXISTS (SELECT 1 FROM email_deliveries WHERE workspace_id = ? AND id = ? AND category = 'ENQUIRY_REPLY')`)
      .bind(prepared.deliveryId, ...scope, token, enquiry.workspace_id, prepared.deliveryId),
    db.prepare(`INSERT INTO email_delivery_audit_events
      (id, workspace_id, delivery_id, event_type, transport_mode, actor_user_id, request_id, details_json, created_at)
      SELECT ?, workspace_id, id, 'EMAIL_QUEUED', transport_mode, ?, ?, ?, ?
      FROM email_deliveries WHERE workspace_id = ? AND id = ? AND category = 'ENQUIRY_REPLY' AND changes() = 1`)
      .bind(`eau_${crypto.randomUUID()}`, staffAuth?.userId ?? null, requestId, JSON.stringify({ enquiry_id: enquiry.id }),
        now, enquiry.workspace_id, prepared.deliveryId),
    // Distinguish new protocol claims from pre-upgrade claims. A missing start
    // marker on a legacy claim does not prove that dispatch never began.
    db.prepare(`INSERT INTO email_delivery_audit_events
      (id, workspace_id, delivery_id, event_type, transport_mode, actor_user_id, request_id, details_json, created_at)
      SELECT ?, d.workspace_id, d.id, 'EMAIL_QUEUED', d.transport_mode, ?, ?, ?, ?
      FROM email_deliveries d JOIN website_enquiry_acknowledgement_operations a
        ON a.workspace_id=d.workspace_id AND a.delivery_id=d.id
      WHERE a.workspace_id=? AND a.enquiry_id=? AND a.state='CLAIMED' AND a.claim_id=?`)
      .bind(`ackclaim-v2:${token}`, staffAuth?.userId ?? null, requestId,
        JSON.stringify({enquiry_id:enquiry.id, phase:'claim_recorded_v2'}), now, ...scope, token),
  ]);
  if (claimed.meta.changes !== 1 || inserted.meta.changes !== 1 || linked.meta.changes !== 1) {
    return (await lookup()) ?? enquiry;
  }
  // This durable marker is the conservative boundary before invoking the
  // transport. If it exists, timeout recovery must never assume no send occurred.
  const started = await db.prepare(`INSERT INTO email_delivery_audit_events
    (id, workspace_id, delivery_id, event_type, transport_mode, actor_user_id, request_id, details_json, created_at)
    SELECT ?, d.workspace_id, d.id, 'EMAIL_QUEUED', d.transport_mode, ?, ?, ?, ?
    FROM email_deliveries d JOIN website_enquiry_acknowledgement_operations a
      ON a.workspace_id=d.workspace_id AND a.delivery_id=d.id
    WHERE a.workspace_id=? AND a.enquiry_id=? AND a.state='CLAIMED' AND a.claim_id=? AND d.status='QUEUED'`)
    .bind(`ackstart:${token}`, staffAuth?.userId ?? null, requestId, JSON.stringify({enquiry_id:enquiry.id, phase:'dispatch_started'}),
      new Date().toISOString(), ...scope, token).run();
  if (started.meta.changes !== 1) return (await lookup()) ?? enquiry;
  let result: EnquiryEmailDispatchResult;
  try {
    if (emailHook) {
      result = await emailHook(payload, env);
    } else {
      const { delivery, is_synthetic } = await prepared.dispatch();
      result = {
        status: delivery.status === 'SENT' ? (is_synthetic ? 'SANDBOX_SIMULATED' : 'SENT')
          : delivery.status === 'FAILED' ? 'FAILED' : 'UNCERTAIN',
        messageId: delivery.id,
        error: delivery.error_message ?? undefined,
      };
    }
  } catch {
    result = { status: 'UNCERTAIN', messageId: prepared.deliveryId };
  }
  await settleAcknowledgement(db, enquiry, token, requestId, result);
  return (await lookup()) ?? enquiry;
}

const MAX_ENQUIRY_BODY_BYTES = 64 * 1024;

async function readBoundedJsonBody(
  request: Request,
  requestId: string,
  allowEmpty = false
): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
  const lenHeader = request.headers.get('Content-Length');
  if (lenHeader !== null) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > MAX_ENQUIRY_BODY_BYTES) {
      return {
        ok: false,
        response: createProblemResponse(413, 'PAYLOAD_TOO_LARGE', 'payload-too-large', 'Payload Too Large', `Request body exceeds ${MAX_ENQUIRY_BODY_BYTES} bytes.`, requestId),
      };
    }
  }
  if (!request.body) {
    return allowEmpty
      ? { ok: true, data: {} }
      : { ok: false, response: validationErrorResponse('Invalid JSON payload.', [], requestId) };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_ENQUIRY_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          return {
            ok: false,
            response: createProblemResponse(413, 'PAYLOAD_TOO_LARGE', 'payload-too-large', 'Payload Too Large', `Request body exceeds ${MAX_ENQUIRY_BODY_BYTES} bytes.`, requestId),
          };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { merged.set(c, offset); offset += c.byteLength; }
  const text = new TextDecoder().decode(merged);
  if (allowEmpty && !text.trim()) return { ok: true, data: {} };
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, response: validationErrorResponse('Invalid JSON payload.', [], requestId) };
  }
}

async function createEnquiryInternal(
  request: Request,
  env: EnquiriesEnv,
  requestId: string,
  options: {
    forcedWorkspaceId?: string;
    intakeChannel: 'PUBLIC_FORM' | 'STAFF_MANUAL';
    actorUserId: string | null;
    emailHook?: EnquiryEmailHook;
    staffAuth?: AuthContext;
    parsedBody?: unknown;
  }
): Promise<Response> {
  let raw: unknown;
  if (options.parsedBody !== undefined) {
    raw = options.parsedBody;
  } else {
    const read = await readBoundedJsonBody(request, requestId);
    if (!read.ok) return read.response;
    raw = read.data;
  }

  const parsed = validateAndNormalizeIntake(
    raw,
    request.headers.get('Idempotency-Key'),
    options.forcedWorkspaceId
  );
  if (!parsed.ok) {
    return validationErrorResponse(parsed.detail, parsed.errors, requestId);
  }

  const { data } = parsed;
  const workspaceId = await resolveWorkspaceId(env.DB, data.workspaceHint);
  if (!workspaceId) {
    return validationErrorResponse(
      'Target workspace could not be resolved.',
      [{ pointer: '/workspace_id', code: 'WORKSPACE_NOT_FOUND', message: 'Unknown workspace' }],
      requestId
    );
  }
  if (!await tableExists(env.DB, 'website_enquiry_acknowledgement_operations')) {
    return createProblemResponse(503, 'ENQUIRY_STORAGE_NOT_READY', 'unavailable', 'Service Unavailable',
      'Durable enquiry intake storage is unavailable.', requestId);
  }

  const dedupFingerprint = await sha256Hex([
    workspaceId,
    data.email,
    data.serviceRequested.toLowerCase(),
    data.customerName.toLowerCase(),
  ]);

  const { intakeChannel, actorUserId, emailHook, staffAuth } = options;
  const requestHash = (row: Pick<WebsiteEnquiryRow, 'customer_name' | 'email' | 'phone' | 'site_address' |
    'service_requested' | 'notes' | 'source_website'>) => sha256Hex([
    row.customer_name, row.email, row.phone, row.site_address, row.service_requested, row.notes, row.source_website,
  ]);
  const payloadHash = await requestHash({
    customer_name: data.customerName, email: data.email, phone: data.phone, site_address: data.siteAddress,
    service_requested: data.serviceRequested, notes: data.notes, source_website: data.sourceWebsite,
  });
  const duplicate = async (row: WebsiteEnquiryRow) => {
    const enquiry = await advanceAcknowledgement(env, row, requestId, emailHook, staffAuth);
    return jsonReply({
      enquiry: intakeChannel === 'PUBLIC_FORM' ? toPublicEnquiryReceipt(enquiry) : enquiry,
      deduplicated: true,
    }, requestId, 200);
  };

  const keyReplay = async (audit = true): Promise<Response | null> => {
    if (!data.idempotencyKey) return null;
    // New writes never populate the legacy workspace-wide unique column.
    // Historical keys remain valid only in their original intake channel.
    const existing = await env.DB.prepare(`SELECT e.*, k.request_hash FROM website_enquiry_intake_keys k
      JOIN website_enquiries e ON e.workspace_id = k.workspace_id AND e.id = k.enquiry_id
      WHERE k.workspace_id = ? AND k.intake_channel = ? AND k.idempotency_key = ?`)
      .bind(workspaceId, intakeChannel, data.idempotencyKey).first<WebsiteEnquiryRow & { request_hash?: string }>()
      ?? await env.DB.prepare(`SELECT * FROM website_enquiries
        WHERE workspace_id = ? AND intake_channel = ? AND idempotency_key = ?`)
        .bind(workspaceId, intakeChannel, data.idempotencyKey).first<WebsiteEnquiryRow & { request_hash?: string }>();
    if (!existing) return null;

    if ((existing.request_hash ?? await requestHash(existing)) !== payloadHash) {
      return createProblemResponse(
        409, 'IDEMPOTENCY_KEY_REUSED', 'idempotency-key-reused', 'Conflict',
        'Idempotency key was already used for a different enquiry payload.', requestId
      );
    }
    if (audit) await recordAuditEvent(env.DB, {
      workspaceId,
      enquiryId: existing.id,
      eventType: 'INTAKE_DUPLICATE_REPLAYED',
      actorUserId: options.actorUserId,
      requestId,
      details: { reason: 'idempotency_key' },
    });
    const { request_hash: _requestHash, ...enquiry } = existing;
    return duplicate(enquiry);
  };

  const existingReceipt = await keyReplay();
  if (existingReceipt) return existingReceipt;

  const matchedCustomerId = await findMatchingCustomerId(env.DB, workspaceId, data.email, data.phone);
  const id = `ENQ-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const now = new Date().toISOString();

  const recent = `workspace_id = ? AND dedup_fingerprint = ? AND status = 'PENDING_REVIEW'
    AND lower(trim(COALESCE(site_address,''))) = lower(trim(COALESCE(?,'')))
    AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-24 hours')`;
  const scope = [workspaceId, dedupFingerprint, data.siteAddress] as const;
  const keyBindings = [workspaceId, intakeChannel, data.idempotencyKey] as const;
  const insertEnquiry = env.DB
    .prepare(
      `INSERT INTO website_enquiries (
        id, workspace_id, source_website, customer_name, email, phone,
        site_address, service_requested, notes, status, intake_channel,
        idempotency_key, dedup_fingerprint, matched_customer_id,
        acknowledgement_status, created_by_user_id, created_at, updated_at
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_REVIEW', ?, NULL, ?, ?, 'PENDING', ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM website_enquiries WHERE ${recent})
        AND NOT EXISTS (SELECT 1 FROM website_enquiry_intake_keys
                        WHERE workspace_id = ? AND intake_channel = ? AND idempotency_key = ?)
        ${staffAuth ? `AND ${ALLOWED_STAFF_SQL}` : ''}`
    )
    .bind(
      id,
      workspaceId,
      data.sourceWebsite,
      data.customerName,
      data.email,
      data.phone,
      data.siteAddress,
      data.serviceRequested,
      data.notes,
      intakeChannel,
      dedupFingerprint,
      matchedCustomerId,
      actorUserId,
      now,
      now,
      ...scope, ...keyBindings, ...(staffAuth ? staffBindings(workspaceId, staffAuth) : []),
    );
  const writes = [insertEnquiry, prepareAuditEvent(env.DB, {
      workspaceId,
      enquiryId: id,
      eventType: 'INTAKE_CREATED',
      actorUserId: options.actorUserId,
      requestId,
      details: { intake_channel: options.intakeChannel, source_website: data.sourceWebsite },
    }, true), env.DB.prepare(`INSERT INTO website_enquiry_acknowledgement_operations (workspace_id, enquiry_id, state)
      SELECT workspace_id, id, 'QUEUED' FROM website_enquiries WHERE workspace_id = ? AND id = ? AND changes() = 1`)
    .bind(workspaceId, id)];
  if (data.idempotencyKey) {
    // The selected enquiry and its accepted alternate key are bound before another transaction
    // can dismiss or convert the winner. An existing scoped key is never replaced.
    writes.push(env.DB.prepare(`INSERT INTO website_enquiry_intake_keys
      (workspace_id, intake_channel, idempotency_key, enquiry_id, request_hash)
      SELECT ?, ?, ?, id, ? FROM website_enquiries
      WHERE workspace_id = ? AND (id = ? OR (${recent}))
        ${staffAuth ? `AND ${ALLOWED_STAFF_SQL}` : ''}
      ORDER BY (id = ?) DESC, created_at DESC, id DESC LIMIT 1
      ON CONFLICT(workspace_id, intake_channel, idempotency_key) DO NOTHING`)
      .bind(...keyBindings, payloadHash, workspaceId, id, ...scope,
        ...(staffAuth ? staffBindings(workspaceId, staffAuth) : []), id));
    writes.push(env.DB.prepare(`INSERT INTO website_enquiry_audit_events
      (id, workspace_id, enquiry_id, event_type, actor_user_id, request_id, details_json)
      SELECT ?, workspace_id, enquiry_id, 'INTAKE_DUPLICATE_REPLAYED', ?, ?, ?
      FROM website_enquiry_intake_keys WHERE workspace_id = ? AND intake_channel = ? AND idempotency_key = ?
        AND enquiry_id <> ? AND changes() = 1`)
      .bind(`eaud_${crypto.randomUUID()}`, actorUserId, requestId, '{"reason":"recent_fingerprint"}', ...keyBindings, id));
  }
  writes.push(env.DB.prepare(`SELECT * FROM website_enquiries WHERE workspace_id = ? AND (id = ? OR (${recent}))
    ${staffAuth ? `AND ${ALLOWED_STAFF_SQL}` : ''} ORDER BY (id = ?) DESC, created_at DESC, id DESC LIMIT 1`)
    .bind(workspaceId, id, ...scope, ...(staffAuth ? staffBindings(workspaceId, staffAuth) : []), id));
  const results = await env.DB.batch<WebsiteEnquiryRow>(writes);
  const winner = results.at(-1)?.results[0];

  if (results[0].meta.changes === 0) {
    if (data.idempotencyKey) {
      const replay = await keyReplay(results[3].meta.changes !== 1);
      if (replay) return replay;
    }
    if (!winner) {
      return createProblemResponse(409, 'INTAKE_UNCONFIRMED', 'conflict', 'Conflict',
        'The matching enquiry could not be confirmed. Retry with the same idempotency key.', requestId);
    }
    await recordAuditEvent(env.DB, {
      workspaceId,
      enquiryId: winner.id,
      eventType: 'INTAKE_DUPLICATE_REPLAYED',
      actorUserId: options.actorUserId,
      requestId,
      details: { reason: 'recent_fingerprint' },
    });
    return duplicate(winner);
  }

  if (!winner || winner.id !== id) throw new Error('Created enquiry could not be read');
  const enquiry = await advanceAcknowledgement(env, winner, requestId, emailHook, staffAuth);
  const state = enquiry.acknowledgement_operation_state;

  return jsonReply(
    {
      enquiry: intakeChannel === 'PUBLIC_FORM' ? toPublicEnquiryReceipt(enquiry) : enquiry,
      ...(state && state !== 'QUEUED' && state !== 'CLAIMED' ? { acknowledgement_outcome: state } : {}),
      deduplicated: false,
    },
    requestId,
    201
  );
}

/**
 * Public website enquiry intake handler (POST /api/v1/public/enquiries).
 * Enforces optional ENQUIRY_INTAKE_TOKEN header, spam/honeypot validation,
 * workspace routing, duplicate/idempotency guard, and acknowledgement email hook.
 */
export async function handlePublicEnquiryIntake(
  request: Request,
  env: EnquiriesEnv,
  requestId: string,
  emailHook?: EnquiryEmailHook
): Promise<Response> {
  if (request.method !== 'POST') {
    return createProblemResponse(
      405,
      'METHOD_NOT_ALLOWED',
      'method-not-allowed',
      'Method Not Allowed',
      'Only POST is supported for public enquiry intake.',
      requestId,
      undefined,
      undefined,
      { Allow: 'POST' }
    );
  }

  const identities = [
    {workspace:'solarcell',token:env.ENQUIRY_INTAKE_TOKEN_SOLARCELL},
    {workspace:'smart_home',token:env.ENQUIRY_INTAKE_TOKEN_SMART_HOME},
    {workspace:'cctv',token:env.ENQUIRY_INTAKE_TOKEN_CCTV},
  ];
  const provided = request.headers.get('X-Enquiry-Intake-Token') ?? '';
  const configured = identities.some(identity => Boolean(identity.token));
  let authorizedWorkspace: string | undefined;
  let parsedBody: unknown;
  if (configured || env.ENVIRONMENT !== 'test') {
    const matches=identities.filter(identity=>Boolean(identity.token) && Boolean(provided) && constantTimeEqual(provided,identity.token!));
    if (matches.length !== 1) return authenticationRequiredResponse('Valid enquiry intake identity is required',requestId);
    authorizedWorkspace=matches[0].workspace;
    const read = await readBoundedJsonBody(request, requestId);
    if (!read.ok) return read.response;
    const raw = read.data;
    parsedBody = raw;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return validationErrorResponse('Enquiry payload must be a JSON object.',[],requestId);
    const body=raw as Record<string,unknown>;
    for (const key of ['workspace_id','brand_id']) {
      if (typeof body[key] === 'string' && body[key].trim() && (await resolveWorkspaceId(env.DB,body[key].trim())) !== authorizedWorkspace) return accessDeniedResponse('Intake identity is not authorized for this workspace',requestId);
    }
    if (typeof body.source_website === 'string') {
      const source=body.source_website.trim().toLowerCase();
      let hostname=source; try { hostname=new URL(source).hostname.toLowerCase(); } catch { /* A bare hostname is supported. */ }
      const mapped=DOMAIN_WORKSPACE_MAP[hostname];
      if (mapped && mapped !== authorizedWorkspace) return accessDeniedResponse('Intake identity is not authorized for this website',requestId);
    }
  } else if (env.ENQUIRY_INTAKE_TOKEN && (!provided || !constantTimeEqual(provided,env.ENQUIRY_INTAKE_TOKEN))) {
    return authenticationRequiredResponse('Valid enquiry intake token is required',requestId);
  }

  return createEnquiryInternal(request, env, requestId, {
    forcedWorkspaceId: authorizedWorkspace,
    intakeChannel: 'PUBLIC_FORM',
    actorUserId: null,
    emailHook,
    parsedBody,
  });
}

/**
 * Authenticated workspace enquiries route handler:
 * - GET    /api/v1/workspaces/:workspaceId/enquiries
 * - POST   /api/v1/workspaces/:workspaceId/enquiries
 * - POST   /api/v1/workspaces/:workspaceId/enquiries/:enquiryId/convert
 * - POST   /api/v1/workspaces/:workspaceId/enquiries/:enquiryId/dismiss
 */
export async function handleEnquiries(
  request: Request,
  env: EnquiriesEnv,
  workspaceId: string,
  enquiryId: string | undefined,
  action: string | undefined,
  requestId: string,
  authentication: AuthenticationService = productionAuthenticationService,
  emailHook?: EnquiryEmailHook
): Promise<Response> {
  const logger = new StructuredLogger(requestId, workspaceId);
  const access = await requireOfficeStaff(request, env, workspaceId, requestId, authentication);
  if ('response' in access) {
    logger.warn('ACCESS_DENIED', 'Unauthorized or insufficient role for enquiries');
    return access.response;
  }
  const { auth } = access;

  if (!enquiryId && !action && request.method === 'GET') {
    const lifecycleReady = await tableExists(env.DB, 'website_enquiry_lifecycle_state');
    if (!lifecycleReady) return createProblemResponse(503, 'ENQUIRY_STORAGE_NOT_READY', 'unavailable', 'Service Unavailable', 'Enquiry lifecycle storage is unavailable.', requestId);
    const operationsReady = await tableExists(env.DB, 'website_enquiry_acknowledgement_operations');
    const enquiriesSource = operationsReady
      ? `SELECT e.*, a.state AS acknowledgement_operation_state FROM website_enquiries e
         LEFT JOIN website_enquiry_acknowledgement_operations a ON a.workspace_id = e.workspace_id AND a.enquiry_id = e.id`
      : 'SELECT e.* FROM website_enquiries e';
    const statusFilter = new URL(request.url).searchParams.get('status');
    const archivedFilter = new URL(request.url).searchParams.get('archived') ?? 'exclude';
    if (!['exclude','include','only'].includes(archivedFilter)) return validationErrorResponse('archived must be include or only.', [], requestId);
    const validFilter = statusFilter && ['PENDING_REVIEW', 'CONVERTED_TO_JOB', 'DISMISSED', 'SPAM_BLOCKED'].includes(statusFilter)
      ? statusFilter
      : null;

    const rows = validFilter
      ? await env.DB
          .prepare(
            `SELECT e.*, ls.archived_at FROM (${enquiriesSource}) e LEFT JOIN website_enquiry_lifecycle_state ls ON ls.workspace_id=e.workspace_id AND ls.enquiry_id=e.id
             WHERE e.workspace_id = ? AND e.status = ? AND (${archivedFilter==='include'?'1=1':archivedFilter==='only'?'ls.archived_at IS NOT NULL':'ls.archived_at IS NULL'}) AND ${ALLOWED_STAFF_SQL}
             ORDER BY e.created_at DESC, e.id`
          )
          .bind(workspaceId, validFilter, ...staffBindings(workspaceId, auth))
          .all<WebsiteEnquiryRow>()
      : await env.DB
          .prepare(
            `SELECT e.*, ls.archived_at FROM (${enquiriesSource}) e LEFT JOIN website_enquiry_lifecycle_state ls ON ls.workspace_id=e.workspace_id AND ls.enquiry_id=e.id
             WHERE e.workspace_id = ? AND (${archivedFilter==='include'?'1=1':archivedFilter==='only'?'ls.archived_at IS NOT NULL':'ls.archived_at IS NULL'}) AND ${ALLOWED_STAFF_SQL}
             ORDER BY e.created_at DESC, e.id`
          )
          .bind(workspaceId, ...staffBindings(workspaceId, auth))
          .all<WebsiteEnquiryRow>();

    const summary = await env.DB
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'PENDING_REVIEW' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN status = 'CONVERTED_TO_JOB' THEN 1 ELSE 0 END) AS converted,
           SUM(CASE WHEN status = 'DISMISSED' THEN 1 ELSE 0 END) AS dismissed,
           (SELECT COUNT(*) FROM website_enquiry_lifecycle_state ls WHERE ls.workspace_id=? AND ls.archived_at IS NOT NULL AND ${ALLOWED_STAFF_SQL.replaceAll('wm.workspace_id = ?', 'wm.workspace_id = ?')}) AS archived,
           COUNT(*) AS total
         FROM website_enquiries
         WHERE workspace_id = ? AND ${ALLOWED_STAFF_SQL}`
      )
      .bind(workspaceId, ...staffBindings(workspaceId, auth), workspaceId, ...staffBindings(workspaceId, auth))
      .first<{ pending: number | null; converted: number | null; dismissed: number | null; archived:number|null; total: number }>();

    return jsonReply(
      {
        enquiries: rows.results,
        counts: {
          pending: summary?.pending ?? 0,
          converted: summary?.converted ?? 0,
          dismissed: summary?.dismissed ?? 0,
          archived: summary?.archived ?? 0,
          total: summary?.total ?? 0,
        },
      },
      requestId
    );
  }

  if (enquiryId && (action === 'archive' || action === 'restore') && request.method === 'POST') {
    if (!await tableExists(env.DB,'website_enquiry_lifecycle_state') || !await tableExists(env.DB,'website_enquiry_lifecycle_events')) return createProblemResponse(503,'ENQUIRY_STORAGE_NOT_READY','unavailable','Service Unavailable','Enquiry lifecycle storage is unavailable.',requestId);
    const before=await env.DB.prepare(`SELECT e.id,e.workspace_id,e.status,e.matched_customer_id,e.converted_job_id,ls.archived_at FROM website_enquiries e LEFT JOIN website_enquiry_lifecycle_state ls ON ls.workspace_id=e.workspace_id AND ls.enquiry_id=e.id WHERE e.workspace_id=? AND e.id=? AND ${ALLOWED_STAFF_SQL}`).bind(workspaceId,enquiryId,...staffBindings(workspaceId,auth)).first<{id:string;workspace_id:string;status:string;matched_customer_id:string|null;converted_job_id:string|null;archived_at:string|null}>();
    if(!before)return resourceNotFoundResponse('Enquiry not found in this workspace.',requestId);
    if(before.status==='PENDING_REVIEW')return createProblemResponse(409,'CONFLICT','conflict','Conflict','Only processed enquiries can be archived.',requestId);
    const archiving=action==='archive'; if(!!before.archived_at===archiving)return jsonReply({enquiry:{...before}},requestId);
    const now=new Date().toISOString(), eventId=`elc_${crypto.randomUUID()}`;
    const guard=`EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase' WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role IN ('super_admin','owner_admin','office_staff') AND ${approvedMembership})`;
    const state=env.DB.prepare(`INSERT INTO website_enquiry_lifecycle_state(workspace_id,enquiry_id,archived_at,archived_by_user_id) SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM website_enquiries e WHERE e.workspace_id=? AND e.id=? AND e.status=? AND e.status<>'PENDING_REVIEW' AND ${guard}) ON CONFLICT(workspace_id,enquiry_id) DO UPDATE SET archived_at=excluded.archived_at,archived_by_user_id=excluded.archived_by_user_id WHERE website_enquiry_lifecycle_state.archived_at IS ? AND ${guard}`).bind(workspaceId,enquiryId,archiving?now:null,archiving?auth.userId:null,workspaceId,enquiryId,before.status,...staffBindings(workspaceId,auth),before.archived_at,...staffBindings(workspaceId,auth));
    const oldJson=JSON.stringify({status:before.status,archived_at:before.archived_at});const newJson=JSON.stringify({status:before.status,archived_at:archiving?now:null});
    const audit=env.DB.prepare(`INSERT INTO website_enquiry_lifecycle_events(id,workspace_id,enquiry_id,event_type,actor_user_id,request_id,old_state_json,new_state_json,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE changes()=1`).bind(eventId,workspaceId,enquiryId,archiving?'ARCHIVED':'RESTORED',auth.userId,requestId,oldJson,newJson,now);
    const markerId=`${eventId}:assert`;
    const marker=env.DB.prepare('INSERT INTO website_enquiry_lifecycle_batch_assertions(assertion_id) VALUES(?)').bind(markerId);
    const markState=env.DB.prepare('UPDATE website_enquiry_lifecycle_batch_assertions SET state_changed=changes() WHERE assertion_id=?').bind(markerId);
    const auditGuarded=env.DB.prepare(`INSERT INTO website_enquiry_lifecycle_events(id,workspace_id,enquiry_id,event_type,actor_user_id,request_id,old_state_json,new_state_json,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE (SELECT state_changed FROM website_enquiry_lifecycle_batch_assertions WHERE assertion_id=?)=1`).bind(eventId,workspaceId,enquiryId,archiving?'ARCHIVED':'RESTORED',auth.userId,requestId,oldJson,newJson,now,markerId);
    const markAudit=env.DB.prepare('UPDATE website_enquiry_lifecycle_batch_assertions SET audit_inserted=changes() WHERE assertion_id=?').bind(markerId);
    const cleanup=env.DB.prepare('DELETE FROM website_enquiry_lifecycle_batch_assertions WHERE assertion_id=?').bind(markerId);
    const [,changed]=await env.DB.batch([marker,state,markState,auditGuarded,markAudit,cleanup]);
    if(changed.meta.changes!==1)return createProblemResponse(409,'CONFLICT','conflict','Conflict','Enquiry lifecycle state or audit changed; refresh and retry.',requestId);
    return jsonReply({enquiry:{...before,archived_at:archiving?now:null}},requestId);
  }
  if(enquiryId&&action==='lifecycle-audit'&&request.method==='GET'){
    if(!await tableExists(env.DB,'website_enquiry_lifecycle_events'))return createProblemResponse(503,'ENQUIRY_STORAGE_NOT_READY','unavailable','Service Unavailable','Enquiry lifecycle storage is unavailable.',requestId);
    const enquiry=await env.DB.prepare(`SELECT id FROM website_enquiries WHERE workspace_id=? AND id=? AND ${ALLOWED_STAFF_SQL}`).bind(workspaceId,enquiryId,...staffBindings(workspaceId,auth)).first<{id:string}>();
    if(!enquiry)return resourceNotFoundResponse('Enquiry not found in this workspace.',requestId);
    const url=new URL(request.url),limitRaw=Number(url.searchParams.get('limit')??50),limit=Math.max(1,Math.min(100,Number.isFinite(limitRaw)?Math.floor(limitRaw):50)),cursor=url.searchParams.get('cursor');
    let cursorTime:string|null=null,cursorSource:number|null=null,cursorId:string|null=null;
    if(cursor){try{const decoded=JSON.parse(atob(cursor)) as {w:string;e:string;t:string;s:number;i:string};if(decoded.w!==workspaceId||decoded.e!==enquiryId||!Number.isFinite(Date.parse(decoded.t))||![0,1].includes(decoded.s)||!decoded.i)throw new Error();cursorTime=decoded.t;cursorSource=decoded.s;cursorId=decoded.i;}catch{return validationErrorResponse('Invalid audit cursor.',[],requestId);}}
    const auditSql=`SELECT id,event_type,actor_user_id,request_id,created_at,details_json AS detail,0 AS source FROM website_enquiry_audit_events WHERE workspace_id=? AND enquiry_id=? UNION ALL SELECT id,event_type,actor_user_id,request_id,created_at,old_state_json||'~'||new_state_json AS detail,1 AS source FROM website_enquiry_lifecycle_events WHERE workspace_id=? AND enquiry_id=?`;
    const events=await env.DB.prepare(`SELECT * FROM (${auditSql}) WHERE (? IS NULL OR created_at<? OR (created_at=? AND source<?) OR (created_at=? AND source=? AND id<?)) AND ${ALLOWED_STAFF_SQL} ORDER BY created_at DESC,source DESC,id DESC LIMIT ?`).bind(workspaceId,enquiryId,workspaceId,enquiryId,cursorTime,cursorTime,cursorTime,cursorSource,cursorTime,cursorSource,cursorId,workspaceId,auth.userId,auth.providerSubjectId,limit+1).all<{id:string;event_type:string;actor_user_id:string|null;request_id:string;created_at:string;detail:string;source:number}>();
    const hasMore=events.results.length>limit,rows=events.results.slice(0,limit);
    const safe=rows.map(event=>{let state:unknown=null;try{if(event.event_type==='ARCHIVED'||event.event_type==='RESTORED'){const [oldRaw,newRaw]=event.detail.split('~');const pick=(raw:string)=>{const value=JSON.parse(raw) as Record<string,unknown>;return {status:typeof value.status==='string'?value.status:null,archived_at:typeof value.archived_at==='string'?value.archived_at:null};};state={old_state:pick(oldRaw!),new_state:pick(newRaw!)};}else{const raw=JSON.parse(event.detail) as Record<string,unknown>;state=Object.fromEntries(Object.entries(raw).filter(([key,value])=>['reason','customer_id','job_id','job_type_id','status'].includes(key)&&typeof value==='string'));}}catch{state=null;}return {id:event.id,event_type:event.event_type,actor_user_id:event.actor_user_id,request_id:event.request_id,created_at:event.created_at,details:state};});
    const last=rows.at(-1);return jsonReply({events:safe,next_cursor:hasMore&&last?btoa(JSON.stringify({w:workspaceId,e:enquiryId,t:last.created_at,s:last.source,i:last.id})):null},requestId);
  }

  if (!enquiryId && !action && request.method === 'POST') {
    return createEnquiryInternal(request, env, requestId, {
      forcedWorkspaceId: workspaceId,
      intakeChannel: 'STAFF_MANUAL',
      actorUserId: auth.userId,
      emailHook,
      staffAuth: auth,
    });
  }

  if (enquiryId && action === 'check-acknowledgement' && request.method === 'POST') {
    if (!await tableExists(env.DB, 'website_enquiry_acknowledgement_operations')) {
      return createProblemResponse(503, 'ENQUIRY_STORAGE_NOT_READY', 'unavailable', 'Service Unavailable',
        'Durable acknowledgement storage is unavailable.', requestId);
    }
    const enquiry = await env.DB.prepare(`SELECT * FROM website_enquiries
      WHERE workspace_id = ? AND id = ? AND ${ALLOWED_STAFF_SQL}`)
      .bind(workspaceId, enquiryId, ...staffBindings(workspaceId, auth)).first<WebsiteEnquiryRow>();
    if (!enquiry) return resourceNotFoundResponse('Enquiry not found in this workspace.', requestId);
    return jsonReply({ enquiry: await advanceAcknowledgement(env, enquiry, requestId, emailHook, auth) }, requestId);
  }

  if (enquiryId && action === 'convert' && request.method === 'POST') {
    return handleConvertEnquiry(request, env.DB, workspaceId, enquiryId, auth, requestId);
  }

  if (enquiryId && action === 'dismiss' && request.method === 'POST') {
    return handleDismissEnquiry(env.DB, workspaceId, enquiryId, auth, requestId);
  }

  return createProblemResponse(
    405,
    'METHOD_NOT_ALLOWED',
    'method-not-allowed',
    'Method Not Allowed',
    'Method not allowed for enquiries resource.',
    requestId
  );
}

async function handleConvertEnquiry(
  request: Request,
  db: D1Database,
  workspaceId: string,
  enquiryId: string,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const read = await readBoundedJsonBody(request, requestId, true);
  if (!read.ok) return read.response;
  const raw = read.data;

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return validationErrorResponse('Conversion payload must be a JSON object.', [], requestId);
  }
  const body = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(body).filter(k => !ALLOWED_CONVERT_KEYS.has(k));
  if (unknownKeys.length > 0) {
    return validationErrorResponse(`Unsupported field(s): ${unknownKeys.join(', ')}`, [], requestId);
  }

  const customerMode = typeof body.customer_mode === 'string' ? body.customer_mode : 'new';
  if (!['matched', 'existing', 'new'].includes(customerMode)) {
    return validationErrorResponse('Invalid customer_mode.', [], requestId);
  }
  const requestedCustomerId = typeof body.customer_id === 'string' && body.customer_id.trim() ? body.customer_id.trim() : null;
  const requestedJobTypeId = typeof body.job_type_id === 'string' && body.job_type_id.trim() ? body.job_type_id.trim() : null;
  const requestedJobTitle = typeof body.job_title === 'string' && body.job_title.trim() ? body.job_title.trim().slice(0, 500) : null;

  const manual = body.workflow_kind === 'MANUAL';
  if (body.workflow_kind !== undefined && body.workflow_kind !== 'TYPED' && !manual ||
      manual && body.job_type_id !== undefined) {
    return validationErrorResponse('Invalid job workflow selection.', [], requestId);
  }
  const readEnquiry = () => db
    .prepare(`SELECT * FROM website_enquiries WHERE workspace_id = ? AND id = ? AND ${ALLOWED_STAFF_SQL}`)
    .bind(workspaceId, enquiryId, ...staffBindings(workspaceId, auth)).first<WebsiteEnquiryRow>();
  const converted = (enquiry: WebsiteEnquiryRow, status = 200) => jsonReply({
    enquiry, customer_id: enquiry.matched_customer_id, job_id: enquiry.converted_job_id,
  }, requestId, status);

  const existing = await readEnquiry();
  if (!existing) {
    return resourceNotFoundResponse('Enquiry not found in this workspace.', requestId);
  }
  if (existing.status === 'CONVERTED_TO_JOB' && existing.converted_job_id) return converted(existing);
  if (existing.status !== 'PENDING_REVIEW') {
    return createProblemResponse(
      409,
      'CONFLICT',
      'conflict',
      'Conflict',
      `Enquiry is already ${existing.status.toLowerCase()} and cannot be converted.`,
      requestId
    );
  }

  if (!manual && !requestedJobTypeId) {
    return validationErrorResponse(
      'An active published job_type_id is required to convert an enquiry to a job.',
      [{ pointer: '/job_type_id', code: 'REQUIRED', message: 'Active published job_type_id is required' }],
      requestId
    );
  }

  if (body.site_address !== undefined && (typeof body.site_address !== 'string' || !body.site_address.trim() || body.site_address.trim().length > 500)) {
    return validationErrorResponse('Site address must be 1-500 characters.',
      [{ pointer: '/site_address', code: 'INVALID_ADDRESS', message: 'Site address must be 1-500 characters' }], requestId);
  }
  const siteAddress = existing.site_address?.trim() || (typeof body.site_address === 'string' ? body.site_address.trim() : '');
  if (!siteAddress) {
    return validationErrorResponse('A site address is required before converting this enquiry.',
      [{ pointer: '/site_address', code: 'REQUIRED', message: 'Site address is required' }], requestId);
  }

  const storageChecks = await Promise.all([
    tableExists(db, 'customers'),
    tableExists(db, 'customer_brand_affiliations'),
    tableExists(db, 'compliance_jobs'),
    tableExists(db, 'compliance_operations'),
    tableExists(db, 'job_types'),
    tableExists(db, 'job_type_compliance_policies'),
  ]);
  if (storageChecks.some(ready => !ready)) {
    return createProblemResponse(
      503,
      'OPERATIONAL_STORAGE_NOT_READY',
      'service-unavailable',
      'Service Unavailable',
      'Customer or compliance job storage is not ready for enquiry conversion.',
      requestId
    );
  }

  if (manual && (!await tableExists(db, 'compliance_manual_requirement_baselines') || !await billingStorageReady(db))) {
    return createProblemResponse(503, 'OPERATIONAL_STORAGE_NOT_READY', 'service-unavailable',
      'Service Unavailable', 'Manual job storage is not ready for enquiry conversion.', requestId);
  }
  const baseline = manual ? await db.prepare(`SELECT id,version FROM compliance_manual_requirement_baselines
    WHERE workspace_id=? AND brand_id=? AND context_key='GENERAL' AND configured=1 AND sealed=1
    ORDER BY version DESC LIMIT 1`).bind(workspaceId, workspaceId).first<{id:string;version:number}>() : null;

  const jt = manual ? null : await db
    .prepare(
      `SELECT t.id, t.brand_id, p.id AS policy_id,
         (SELECT COUNT(*)
          FROM job_type_required_forms l
          LEFT JOIN compliance_legacy_mappings m ON m.legacy_rule_id = l.id AND m.workspace_id = t.workspace_id
          WHERE l.policy_version_id = p.id AND l.required = 1 AND m.legacy_rule_id IS NULL) AS missing_count
       FROM job_types t
       JOIN job_type_compliance_policies p ON p.id = t.current_policy_version_id AND p.job_type_id = t.id
       WHERE t.workspace_id = ? AND t.id = ? AND t.status = 'ACTIVE' AND p.status = 'PUBLISHED'`
    )
    .bind(workspaceId, requestedJobTypeId)
    .first<{ id: string; brand_id: string; policy_id: string; missing_count: number }>();

  if (!manual && !jt) {
    return validationErrorResponse(
      'Selected job_type_id is not an active published job type in this workspace.',
      [{ pointer: '/job_type_id', code: 'NOT_FOUND', message: 'Active published job_type_id required' }],
      requestId
    );
  }
  if (jt && jt.missing_count > 0) {
    return validationErrorResponse(
      'Selected job type is missing required legacy form mappings and cannot be used to create a job yet.',
      [{ pointer: '/job_type_id', code: 'LEGACY_MAPPING_REQUIRED', message: 'Job type has unmapped mandatory forms' }],
      requestId
    );
  }

  const now = new Date().toISOString();
  const batchStatements: D1PreparedStatement[] = [];

  let resolvedCustomerId: string;
  if (customerMode === 'matched' || customerMode === 'existing') {
    const candidateId = customerMode === 'matched' ? (requestedCustomerId ?? existing.matched_customer_id) : requestedCustomerId;
    if (!candidateId) {
      return validationErrorResponse('A customer_id is required for existing customer linkage.', [], requestId);
    }
    const cust = await db
      .prepare(`SELECT id FROM customers c WHERE workspace_id = ? AND id = ?
        ${manual ? `AND EXISTS (SELECT 1 FROM customer_brand_affiliations a
          WHERE a.workspace_id=c.workspace_id AND a.customer_id=c.id AND a.brand_id=c.workspace_id)` : ''}`)
      .bind(workspaceId, candidateId)
      .first<{ id: string }>();
    if (!cust) {
      return validationErrorResponse('Selected customer does not exist in this workspace.', [], requestId);
    }
    resolvedCustomerId = candidateId;
  } else {
    resolvedCustomerId = `CUST-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const myobCustomerId = `MYOB-SBX-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    batchStatements.push(
      db
        .prepare(
          `INSERT INTO customers (
             id, workspace_id, myob_customer_id, name, contact_person,
             email, phone, billing_address, sync_status, myob_sandbox_mode,
             version, created_by, created_at, updated_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'SYNCED', 1, 1, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM website_enquiries
             WHERE workspace_id = ? AND id = ? AND status = 'PENDING_REVIEW' AND ${ALLOWED_STAFF_SQL}
           )`
        )
        .bind(
          resolvedCustomerId,
          workspaceId,
          myobCustomerId,
          existing.customer_name,
          existing.customer_name,
          existing.email,
          existing.phone,
          siteAddress,
          auth.userId,
          now,
          now,
          workspaceId,
          enquiryId,
          ...staffBindings(workspaceId, auth)
        ),
      db
        .prepare(
          `INSERT OR IGNORE INTO customer_brand_affiliations (customer_id, workspace_id, brand_id, created_at)
           SELECT ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM website_enquiries
             WHERE workspace_id = ? AND id = ? AND status = 'PENDING_REVIEW' AND ${ALLOWED_STAFF_SQL}
           )
           AND EXISTS (
             SELECT 1 FROM customers WHERE workspace_id = ? AND id = ?
           )`
        )
        .bind(
          resolvedCustomerId,
          workspaceId,
          workspaceId,
          now,
          workspaceId,
          enquiryId,
          ...staffBindings(workspaceId, auth),
          workspaceId,
          resolvedCustomerId
        )
    );
  }

  const jobTitle = requestedJobTitle ?? `${existing.service_requested} — ${existing.customer_name}`.slice(0, 500);
  const convertedJobId = `JOB-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const opId = await sha256Hex(['ENQUIRY_CONVERT', workspaceId, enquiryId, auth.userId, convertedJobId]);
  const opFingerprint = await sha256Hex([enquiryId, jt?.id ?? null, jt?.policy_id ?? null, jobTitle, existing.customer_name, siteAddress]);
  const hasSnapshot = Boolean(
    await db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='compliance_job_site_snapshot_create'").first()
  );
  const hasBrand = Boolean(
    await db.prepare("SELECT 1 FROM pragma_table_info('compliance_jobs') WHERE name='brand_id'").first()
  );

  batchStatements.push(
    db
      .prepare(
        `INSERT INTO compliance_operations (id, workspace_id, actor_id, action, target_id, expected_version, fingerprint)
         SELECT ?, ?, ?, 'CREATE', ?, 0, ?
         WHERE EXISTS (
           SELECT 1 FROM website_enquiries
           WHERE workspace_id = ? AND id = ? AND status = 'PENDING_REVIEW' AND ${ALLOWED_STAFF_SQL}
         )
         AND EXISTS (
           SELECT 1 FROM customers WHERE workspace_id = ? AND id = ?
         )`
      )
      .bind(
        opId,
        workspaceId,
        auth.userId,
        convertedJobId,
        opFingerprint,
        workspaceId,
        enquiryId,
        ...staffBindings(workspaceId, auth),
        workspaceId,
        resolvedCustomerId
      ),
    ...(manual ? [
      db.prepare(`INSERT INTO compliance_jobs(id,workspace_id,job_type_id,policy_id,title,status,version,operation_id,
        customer_name,site_address,workflow_kind,brand_id,manual_context,manual_baseline_id,manual_baseline_version)
        SELECT ?,?,NULL,NULL,?,'DRAFT',1,?,c.name,?,'MANUAL',?,'GENERAL',?,?
        FROM customers c WHERE c.workspace_id=? AND c.id=?
          AND EXISTS(SELECT 1 FROM compliance_operations WHERE id=? AND workspace_id=?)`)
        .bind(convertedJobId, workspaceId, jobTitle, opId, siteAddress, workspaceId,
          baseline?.id ?? null, baseline?.version ?? null, workspaceId, resolvedCustomerId, opId, workspaceId),
      db.prepare(`INSERT INTO accounting_job_billing_events(workspace_id,job_id,version,customer_id,actor_id,reason,occurred_at)
        SELECT ?,?,1,?,?,'Manual job enquiry customer link',?
        WHERE EXISTS(SELECT 1 FROM compliance_jobs WHERE workspace_id=? AND id=?)`)
        .bind(workspaceId, convertedJobId, resolvedCustomerId, auth.userId, now, workspaceId, convertedJobId),
    ] : [
      db
        .prepare(
          `INSERT INTO compliance_jobs (
             id, workspace_id, job_type_id, policy_id, title, assignee_id, operation_id${hasSnapshot ? ', customer_name, site_address' : ''}${hasBrand ? ', brand_id' : ''}
           )
           SELECT ?, ?, ?, ?, ?, NULL, ?${hasSnapshot ? ', ?, ?' : ''}${hasBrand ? ', ?' : ''}
           WHERE EXISTS (
             SELECT 1 FROM compliance_operations WHERE id = ? AND workspace_id = ?
           )`
        )
        .bind(
          convertedJobId,
          workspaceId,
          jt!.id,
          jt!.policy_id,
          jobTitle,
          opId,
          ...(hasSnapshot ? [existing.customer_name, siteAddress] : []),
          ...(hasBrand ? [jt!.brand_id] : []),
          opId,
          workspaceId
        ),
    ]),
    db
      .prepare(
        `UPDATE website_enquiries
         SET status = 'CONVERTED_TO_JOB',
             matched_customer_id = ?,
             converted_job_id = ?,
             converted_job_type_id = ?,
             reviewed_by_user_id = ?,
             reviewed_at = ?,
             updated_at = ?
         WHERE workspace_id = ? AND id = ? AND status = 'PENDING_REVIEW' AND ${ALLOWED_STAFF_SQL}
           AND EXISTS (SELECT 1 FROM customers WHERE workspace_id = ? AND id = ?)
           AND EXISTS (SELECT 1 FROM compliance_jobs WHERE workspace_id = ? AND id = ?)`
      )
      .bind(
        resolvedCustomerId,
        convertedJobId,
        jt?.id ?? null,
        auth.userId,
        now,
        now,
        workspaceId,
        enquiryId,
        ...staffBindings(workspaceId, auth),
        workspaceId,
        resolvedCustomerId,
        workspaceId,
        convertedJobId
      )
  );

  batchStatements.push(prepareAuditEvent(db, {
    workspaceId,
    enquiryId,
    eventType: 'ENQUIRY_CONVERTED',
    actorUserId: auth.userId,
    requestId,
    details: {
      customer_mode: customerMode,
      matched_customer_id: resolvedCustomerId,
      converted_job_id: convertedJobId,
      converted_job_type_id: jt?.id ?? null,
    },
  }, true));
  // A racing conversion can skip all writes, but it must never leave a partial link.
  batchStatements.push(db.prepare(`INSERT INTO g01_security_assertions(value)
    SELECT 1 WHERE (EXISTS(SELECT 1 FROM compliance_operations WHERE id=?)
      OR (?='new' AND EXISTS(SELECT 1 FROM customers WHERE workspace_id=? AND id=?)))
    AND (NOT EXISTS(SELECT 1 FROM website_enquiries WHERE workspace_id=? AND id=? AND converted_job_id=?)
      ${manual ? 'OR NOT EXISTS(SELECT 1 FROM accounting_job_billing_events WHERE workspace_id=? AND job_id=? AND customer_id=?)' : ''})`)
    .bind(opId, customerMode, workspaceId, resolvedCustomerId, workspaceId, enquiryId, convertedJobId,
      ...(manual ? [workspaceId, convertedJobId, resolvedCustomerId] : [])));
  try {
    await db.batch(batchStatements);
  } catch (err) {
    const saved = await readEnquiry();
    if (saved?.status === 'CONVERTED_TO_JOB' && saved.converted_job_id) return converted(saved);
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('POLICY_UNAVAILABLE') || msg.includes('LEGACY_MAPPING_REQUIRED')) {
      return validationErrorResponse(
        'Selected job_type_id is unavailable or missing required form mappings.',
        [{ pointer: '/job_type_id', code: 'POLICY_UNAVAILABLE', message: msg }],
        requestId
      );
    }
    if (msg.includes('ACTION_DENIED')) {
      return accessDeniedResponse('Staff permission is not eligible to convert this enquiry.', requestId);
    }
    throw err;
  }

  const updated = await readEnquiry();
  if (updated?.status === 'CONVERTED_TO_JOB' && updated.converted_job_id) {
    return converted(updated, updated.converted_job_id === convertedJobId ? 201 : 200);
  }
  return createProblemResponse(409, 'CONFLICT', 'conflict', 'Conflict',
    'Enquiry could not be converted.', requestId);
}

async function handleDismissEnquiry(
  db: D1Database,
  workspaceId: string,
  enquiryId: string,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const existing = await db
    .prepare(`SELECT status FROM website_enquiries WHERE workspace_id = ? AND id = ? AND ${ALLOWED_STAFF_SQL}`)
    .bind(workspaceId, enquiryId, ...staffBindings(workspaceId, auth))
    .first<{ status: string }>();

  if (!existing) {
    return resourceNotFoundResponse('Enquiry not found in this workspace.', requestId);
  }
  if (existing.status !== 'PENDING_REVIEW') {
    return createProblemResponse(
      409,
      'CONFLICT',
      'conflict',
      'Conflict',
      `Enquiry is already ${existing.status.toLowerCase()}.`,
      requestId
    );
  }

  const now = new Date().toISOString();
  const dismiss = db
    .prepare(
      `UPDATE website_enquiries
       SET status = 'DISMISSED',
           reviewed_by_user_id = ?,
           reviewed_at = ?,
           updated_at = ?
       WHERE workspace_id = ? AND id = ? AND status = 'PENDING_REVIEW' AND ${ALLOWED_STAFF_SQL}`
    )
    .bind(auth.userId, now, now, workspaceId, enquiryId, ...staffBindings(workspaceId, auth));
  const [transition, , result] = await db.batch<WebsiteEnquiryRow>([
    dismiss,
    prepareAuditEvent(db, {
      workspaceId,
      enquiryId,
      eventType: 'ENQUIRY_DISMISSED',
      actorUserId: auth.userId,
      requestId,
    }, true),
    db.prepare('SELECT * FROM website_enquiries WHERE workspace_id = ? AND id = ?').bind(workspaceId, enquiryId),
  ]);
  const updated = transition.meta.changes === 1 ? result.results[0] : undefined;

  if (!updated) {
    return createProblemResponse(409, 'CONFLICT', 'conflict', 'Conflict', 'Enquiry was already processed.', requestId);
  }

  return jsonReply({ enquiry: updated }, requestId, 200);
}
