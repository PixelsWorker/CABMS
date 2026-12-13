/**
 * CABMS Worker Route Handlers: Communications, Email Delivery & Review Lifecycle
 *
 * Implements workspace-scoped routes under /api/v1/workspaces/:workspaceId/communications:
 * - GET  /status
 * - POST /test-email
 * - GET  /deliveries
 * - POST /deliveries
 * - POST /deliveries/:deliveryId/retry
 * - GET  /reviews
 * - POST /reviews
 * - POST /reviews/:jobId/retry
 * - POST /reviews/:jobId/reconcile
 */

import type { Env } from '../../types.ts';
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
} from '../problem.ts';
import {
  emailService,
  type EmailCategory,
  type EmailDeliveryStatus,
  type EmailEnv,
} from '../../services/emailService.ts';
import { communicationStorageReady, prepareCommunication, invalidCommunicationField } from '../../modules/communications/operations.ts';
import { currentMembership } from './complianceJobs.ts';

const VALID_CATEGORIES = new Set<EmailCategory>([
  'TEST_EMAIL',
  'REVIEW_REQUEST',
  'CERTIFICATE',
  'REMINDER',
  'QUOTE',
  'ENQUIRY_REPLY',
  'GENERAL',
]);
const VALID_STATUSES = new Set<EmailDeliveryStatus>(['QUEUED', 'SENT', 'FAILED', 'UNCERTAIN']);
const VALID_SIMULATE_OUTCOMES = new Set(['SENT', 'FAILED', 'UNCERTAIN']);

function jsonResponse(data: unknown, status: number, requestId: string): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'X-Request-Id': requestId,
    },
  });
}

function decodePathIdentifier(value:string):string|null {
  try { const decoded=decodeURIComponent(value); return decoded && !/[\u0000-\u001f\u007f]/.test(decoded) ? decoded : null; }
  catch { return null; }
}

async function parseJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw = await request.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return raw as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function handleCommunications(
  request: Request,
  env: Env,
  workspaceId: string,
  subPath: string,
  requestId: string,
  authentication: AuthenticationService = productionAuthenticationService,
  clock = Date.now,
): Promise<Response> {
  const auth = await authentication.authenticateRequest(env.DB, request, env);
  if (!auth) {
    return authenticationRequiredResponse('Valid staff authentication token is required', requestId);
  }

  const membership = await authorizeWorkspaceAccess(env.DB, workspaceId, auth);
  if (!membership) {
    return accessDeniedResponse('You do not have access to this workspace', requestId);
  }

  // Technicians do not dispatch or manage automated customer communications
  if (membership.role === 'technician') {
    return accessDeniedResponse(
      'Technicians do not have permission to manage customer communications or email delivery',
      requestId
    );
  }

  const emailEnv = env as EmailEnv;
  const method = request.method;
  const url = new URL(request.url);
  const normalizedSub = subPath.replace(/^\/+|\/+$/g, '');
  const managed = await communicationStorageReady(env.DB);
  const who = [workspaceId, auth.userId, auth.providerSubjectId, membership.role];
  const canConfigure = membership.role === 'owner_admin' || membership.role === 'super_admin';
  const problem = (detail: string) => createProblemResponse(409, 'COMMUNICATION_NOT_AVAILABLE', 'conflict', 'Conflict', detail, requestId);

  if (normalizedSub === 'operations' && method === 'GET') {
    if (!managed) return jsonResponse({ configured: false }, 200, requestId);
    const [operations, policies, templates, artifacts] = await Promise.all([
      env.DB.prepare(`SELECT o.operation_id,o.job_id,o.kind,o.visit_id,o.visit_version,o.artifact_id,o.template_revision_id,
        o.due_at_ms,o.state,
        CASE WHEN o.state='CANCELLED' AND EXISTS (SELECT 1 FROM communication_audit_events h
          WHERE h.workspace_id=o.workspace_id AND h.operation_id=o.operation_id AND json_extract(h.details_json,'$.reason')='EXPIRED')
          THEN 'EXPIRED'
          WHEN o.state='QUEUED' AND o.kind='REMINDER'
            AND unixepoch(json_extract(o.frozen_input_json,'$.visitStart'),'subsec')*1000<=? THEN 'EXPIRED'
          WHEN o.state='QUEUED' AND (json_extract(o.frozen_input_json,'$.hold')='LATE_BOOKING' OR NOT EXISTS (
            SELECT 1 FROM communication_policies p WHERE p.workspace_id=o.workspace_id AND p.kind=o.kind
              AND p.enabled=1 AND p.version=o.policy_version)) THEN 'HELD'
          WHEN o.state='QUEUED' AND o.due_at_ms>? THEN 'SCHEDULED'
          WHEN o.state='QUEUED' THEN 'HELD'
          WHEN o.state='CLAIMED' THEN 'PENDING' ELSE o.state END AS display_state,
        (SELECT json_group_array(json_object('attempt',a.attempt,'disposition',a.disposition,'claimed_at_ms',a.claimed_at_ms,
          'finished_at_ms',a.finished_at_ms) ORDER BY a.attempt) FROM communication_attempts a
          WHERE a.workspace_id=o.workspace_id AND a.operation_id=o.operation_id) AS attempts
        FROM communication_operations o WHERE o.workspace_id=? AND ${currentMembership}
        ORDER BY o.created_at_ms DESC,o.operation_id LIMIT 100`)
        .bind(clock(), clock(), workspaceId, ...who).all<{ attempts: string }>(),
      env.DB.prepare(`SELECT kind, enabled, template_revision_id, timezone, version FROM communication_policies
        WHERE workspace_id=? AND ${currentMembership}`).bind(workspaceId, ...who).all(),
      env.DB.prepare(`SELECT r.id, t.name, r.version FROM template_revisions r JOIN document_templates t ON t.id=r.template_id
        WHERE t.workspace_id=? AND t.status='ACTIVE' AND t.template_type='EMAIL_COVER' AND r.status='PUBLISHED'
          AND ${currentMembership} ORDER BY t.name,r.version`).bind(workspaceId, ...who).all(),
      env.DB.prepare(`SELECT a.artifact_id,a.job_id,j.title,d.title AS document_title FROM communication_certificate_artifacts a
        JOIN compliance_jobs j ON j.workspace_id=a.workspace_id AND j.id=a.job_id AND j.status='COMPLETED'
        JOIN document_type_catalog d ON d.workspace_id=a.workspace_id AND d.id=a.document_type_id AND d.status='PUBLISHED'
        WHERE a.workspace_id=? AND a.approved_at_ms>0 AND ${currentMembership} ORDER BY j.title,a.artifact_id`).bind(workspaceId, ...who).all(),
    ]);
    return jsonResponse({ configured: true, can_configure: canConfigure, policies: policies.results,
      templates: templates.results, artifacts: artifacts.results,
      operations: operations.results.map(row => ({ ...row, attempts: JSON.parse(row.attempts) })),
    }, 200, requestId);
  }

  if (managed && normalizedSub === 'policy' && method === 'POST') {
    if (!canConfigure) return accessDeniedResponse('Only workspace administrators may change communications policy.', requestId);
    const body = await parseJsonObject(request);
    const kind = body?.kind;
    const enabled = body?.enabled;
    const template = body?.template_revision_id;
    const version = body?.expected_version;
    if ((kind !== 'REVIEW' && kind !== 'REMINDER' && kind !== 'CERTIFICATE') ||
      typeof enabled !== 'boolean' || typeof template !== 'string' || !Number.isSafeInteger(version) ||
      (version as number) < 0 || Object.keys(body ?? {}).some(key => !['kind','enabled','template_revision_id','expected_version'].includes(key))) {
      return validationErrorResponse('Invalid communications policy.', [], requestId);
    }
    if (enabled) {
      const selected = await env.DB.prepare(`SELECT r.content FROM template_revisions r JOIN document_templates t ON t.id=r.template_id
        WHERE r.id=? AND r.status='PUBLISHED' AND t.status='ACTIVE' AND t.template_type='EMAIL_COVER' AND t.workspace_id=?
          AND ${currentMembership}`).bind(template, workspaceId, ...who).first<{content:string}>();
      if (!selected) return problem('Policy changed or the revision is unavailable in this workspace.');
      const invalid = invalidCommunicationField(kind, selected.content);
      if (invalid) return validationErrorResponse(`Unsupported communication template field: ${invalid}`, [{pointer:'/template_revision_id',code:'UNSUPPORTED_FIELD',message:`Unsupported field: ${invalid}`}], requestId);
    }
    const result = await env.DB.prepare(`INSERT INTO communication_policies
      (workspace_id,kind,enabled,delay_seconds,timezone,template_revision_id,updated_by,updated_at_ms)
      SELECT ?,?,?,?,?,?,?,? WHERE ${currentMembership}
        AND ((?=0 AND NOT EXISTS(SELECT 1 FROM communication_policies WHERE workspace_id=? AND kind=?))
          OR EXISTS (SELECT 1 FROM communication_policies WHERE workspace_id=? AND kind=? AND version=?))
        AND ((?=0 AND EXISTS (SELECT 1 FROM communication_policies p WHERE p.workspace_id=? AND p.kind=?
          AND p.template_revision_id=? AND p.version=?)) OR EXISTS
          (SELECT 1 FROM template_revisions r JOIN document_templates t ON t.id=r.template_id
          WHERE r.id=? AND r.status='PUBLISHED' AND t.status='ACTIVE' AND t.template_type='EMAIL_COVER' AND t.workspace_id=?))
      ON CONFLICT(workspace_id,kind) DO UPDATE SET enabled=excluded.enabled,template_revision_id=excluded.template_revision_id,
        updated_by=CASE WHEN communication_policies.enabled<>excluded.enabled OR communication_policies.template_revision_id<>excluded.template_revision_id THEN excluded.updated_by ELSE communication_policies.updated_by END,
        updated_at_ms=CASE WHEN communication_policies.enabled<>excluded.enabled OR communication_policies.template_revision_id<>excluded.template_revision_id THEN excluded.updated_at_ms ELSE communication_policies.updated_at_ms END,
        version=communication_policies.version+CASE WHEN communication_policies.enabled<>excluded.enabled OR communication_policies.template_revision_id<>excluded.template_revision_id THEN 1 ELSE 0 END`)
      .bind(workspaceId, kind, Number(enabled), kind === 'REVIEW' ? 3600 : kind === 'REMINDER' ? 86400 : null,
        'Australia/Brisbane', template, auth.userId, clock(), ...who,
        version, workspaceId, kind, workspaceId, kind, version, Number(enabled), workspaceId, kind, template, version, template, workspaceId).run();
    return result.meta.changes === 1 ? jsonResponse({ saved: true }, 200, requestId)
      : problem('Policy changed or the revision is unavailable in this workspace.');
  }

  if (managed && normalizedSub === 'certificates' && method === 'POST') {
    const body = await parseJsonObject(request);
    if (typeof body?.job_id !== 'string' || typeof body?.artifact_id !== 'string' ||
      !/^[\w:-]{1,128}$/.test(body.job_id) || !/^[\w:-]{1,128}$/.test(body.artifact_id) ||
      Object.keys(body).some(key => key !== 'job_id' && key !== 'artifact_id')) {
      return validationErrorResponse('Choose an approved signed artifact for its job.', [], requestId);
    }
    const prepared = await prepareCommunication(env, {
      workspace: workspaceId, job: body.job_id, artifactId: body.artifact_id,
      kind: 'CERTIFICATE', actor: auth.userId, now: clock(),
    }, { sql: currentMembership, bindings: who });
    if (!prepared) return problem('The signed artifact, synthetic recipient or certificate policy is unavailable.');
    const [result] = await env.DB.batch(prepared.statements);
    return result.meta.changes === 1 ? jsonResponse({ operation_id: prepared.id }, 201, requestId)
      : problem('The certificate operation already exists or the source is no longer eligible.');
  }

  if (managed && method === 'POST' && /^reviews(?:\/|$)/.test(normalizedSub) && !/^reviews\/[^/]+\/reconcile$/.test(normalizedSub)) {
    return problem('Reviews use the persisted completion workflow. Historical entries are available for inspection.');
  }

  // 1. GET /communications/status
  if (normalizedSub === 'status' && method === 'GET') {
    const transport = await emailService.getWorkspaceTransportStatus(env.DB, workspaceId, emailEnv);
    const sender = await emailService.resolveSenderIdentity(env.DB, workspaceId);
    return jsonResponse({ transport_status: transport, sender_identity: sender }, 200, requestId);
  }

  // 2. POST /communications/test-email
  if (normalizedSub === 'test-email' && method === 'POST') {
    const body = await parseJsonObject(request);
    if (!body) {
      return validationErrorResponse(
        'Invalid JSON payload',
        [{ pointer: '/', code: 'INVALID_JSON', message: 'Request body must be a JSON object' }],
        requestId
      );
    }

    const recipientEmail = typeof body.recipient_email === 'string' ? body.recipient_email.trim() : '';
    if (!emailService.isValidEmailAddress(recipientEmail)) {
      return validationErrorResponse(
        'Valid recipient_email is required',
        [{ pointer: '/recipient_email', code: 'INVALID_EMAIL', message: 'Provide a valid recipient email address' }],
        requestId
      );
    }

    const simulateOutcome =
      typeof body.simulate_outcome === 'string' && VALID_SIMULATE_OUTCOMES.has(body.simulate_outcome)
        ? (body.simulate_outcome as 'SENT' | 'FAILED' | 'UNCERTAIN')
        : undefined;

    const result = await emailService.sendTestEmail(env.DB, emailEnv, {
      workspaceId,
      toEmail: recipientEmail,
      toName: typeof body.recipient_name === 'string' ? body.recipient_name.trim() : undefined,
      subject: typeof body.subject === 'string' ? body.subject.trim() : undefined,
      actorUserId: auth.userId,
      requestId,
      simulateOutcome,
    });

    const sender = await emailService.resolveSenderIdentity(env.DB, workspaceId);
    return jsonResponse(
      {
        delivery: result.delivery,
        transport_mode: result.transport_mode,
        ...(result.provider_name ? { provider_name: result.provider_name } : {}),
        is_synthetic: result.is_synthetic,
        audit_event_id: result.audit_event_id,
        sender_identity: sender,
      },
      201,
      requestId
    );
  }

  // 3. GET /communications/deliveries
  if (normalizedSub === 'deliveries' && method === 'GET') {
    const categoryParam = url.searchParams.get('category');
    const statusParam = url.searchParams.get('status');
    const jobIdParam = url.searchParams.get('job_id') || undefined;
    const limitParam = url.searchParams.get('limit');

    const category = categoryParam && VALID_CATEGORIES.has(categoryParam as EmailCategory)
      ? (categoryParam as EmailCategory)
      : undefined;
    const status = statusParam && VALID_STATUSES.has(statusParam as EmailDeliveryStatus)
      ? (statusParam as EmailDeliveryStatus)
      : undefined;
    const limit = limitParam ? Number.parseInt(limitParam, 10) : undefined;

    const [deliveries, auditEvents] = await Promise.all([
      emailService.listEmailDeliveries(env.DB, workspaceId, {
        category,
        status,
        jobId: jobIdParam,
        limit: Number.isFinite(limit) ? limit : undefined,
      }),
      emailService.listEmailAuditEvents(env.DB, workspaceId, undefined, 50),
    ]);

    return jsonResponse(
      {
        deliveries,
        audit_events: auditEvents,
        transport_status: await emailService.getWorkspaceTransportStatus(env.DB, workspaceId, emailEnv),
      },
      200,
      requestId
    );
  }

  // 4. POST /communications/deliveries
  if (normalizedSub === 'deliveries' && method === 'POST') {
    const body = await parseJsonObject(request);
    if (!body) {
      return validationErrorResponse(
        'Invalid JSON payload',
        [{ pointer: '/', code: 'INVALID_JSON', message: 'Request body must be a JSON object' }],
        requestId
      );
    }

    const recipientEmail = typeof body.recipient_email === 'string' ? body.recipient_email.trim() : '';
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const bodyText = typeof body.body_text === 'string' ? body.body_text.trim() : '';
    const category = typeof body.category === 'string' && VALID_CATEGORIES.has(body.category as EmailCategory)
      ? (body.category as EmailCategory)
      : 'GENERAL';
    if (category === 'ENQUIRY_REPLY' || (managed && ['REVIEW_REQUEST', 'REMINDER', 'CERTIFICATE'].includes(category))) {
      return validationErrorResponse('Managed communications must use their source workflow.', [], requestId);
    }

    const errors: Array<{ pointer: string; code: string; message: string }> = [];
    if (!emailService.isValidEmailAddress(recipientEmail)) {
      errors.push({ pointer: '/recipient_email', code: 'INVALID_EMAIL', message: 'Valid recipient_email is required' });
    }
    if (!subject) {
      errors.push({ pointer: '/subject', code: 'REQUIRED', message: 'subject is required' });
    }
    if (!bodyText) {
      errors.push({ pointer: '/body_text', code: 'REQUIRED', message: 'body_text is required' });
    }
    if (errors.length > 0) {
      return validationErrorResponse('Invalid email delivery request', errors, requestId);
    }

    const simulateOutcome =
      typeof body.simulate_outcome === 'string' && VALID_SIMULATE_OUTCOMES.has(body.simulate_outcome)
        ? (body.simulate_outcome as 'SENT' | 'FAILED' | 'UNCERTAIN')
        : undefined;

    const result = await emailService.sendEmail(env.DB, emailEnv, {
      workspaceId,
      category,
      toEmail: recipientEmail,
      toName: typeof body.recipient_name === 'string' ? body.recipient_name.trim() : undefined,
      subject,
      bodyText,
      bodyHtml: typeof body.body_html === 'string' ? body.body_html : undefined,
      jobId: typeof body.job_id === 'string' ? body.job_id.trim() : undefined,
      actorUserId: auth.userId,
      requestId,
      simulateOutcome,
    });

    return jsonResponse(result, 201, requestId);
  }

  // 5. POST /communications/deliveries/:deliveryId/retry
  const retryDeliveryMatch = /^deliveries\/([^/]+)\/retry$/.exec(normalizedSub);
  if (retryDeliveryMatch && method === 'POST') {
    const deliveryId = decodePathIdentifier(retryDeliveryMatch[1]);
    if (!deliveryId) return validationErrorResponse('Invalid delivery identifier',[],requestId);
    if (managed && await env.DB.prepare(`SELECT 1 FROM email_deliveries WHERE workspace_id=? AND id=?
      AND category IN ('REVIEW_REQUEST','REMINDER','CERTIFICATE')`).bind(workspaceId, deliveryId).first()) {
      return problem('Managed deliveries cannot be retried through the generic email endpoint.');
    }
    const body = request.body === null ? {} : await parseJsonObject(request);
    if (!body || (Object.hasOwn(body, 'simulate_outcome') &&
        (typeof body.simulate_outcome !== 'string' || !VALID_SIMULATE_OUTCOMES.has(body.simulate_outcome)))) {
      return validationErrorResponse('Invalid retry payload', [
        { pointer: '/simulate_outcome', code: 'INVALID', message: 'Use SENT, FAILED or UNCERTAIN, or omit this field' },
      ], requestId);
    }
    const simulateOutcome = body.simulate_outcome as 'SENT' | 'FAILED' | 'UNCERTAIN' | undefined;
    const res = await emailService.retryEmailDelivery(
      env.DB,
      emailEnv,
      workspaceId,
      deliveryId,
      auth.userId,
      requestId,
      simulateOutcome ? { simulateOutcome } : undefined
    );
    if (!res.ok) {
      if (res.code === 'NOT_FOUND') {
        return resourceNotFoundResponse(res.message, requestId);
      }
      return createProblemResponse(409, 'CONFLICT', 'conflict', 'Conflict', res.message, requestId);
    }
    return jsonResponse(res.result, 200, requestId);
  }

  // 6. GET /communications/reviews
  if (normalizedSub === 'reviews' && method === 'GET') {
    const jobId = url.searchParams.get('job_id') || undefined;
    const reviews = await emailService.listReviewRequests(env.DB, workspaceId, jobId);
    return jsonResponse({ review_requests: reviews }, 200, requestId);
  }

  // 7. POST /communications/reviews
  if (normalizedSub === 'reviews' && method === 'POST') {
    const body = await parseJsonObject(request);
    if (!body) {
      return validationErrorResponse(
        'Invalid JSON payload',
        [{ pointer: '/', code: 'INVALID_JSON', message: 'Request body must be a JSON object' }],
        requestId
      );
    }

    const jobId = typeof body.job_id === 'string' ? body.job_id.trim() : '';
    const recipientEmail = typeof body.recipient_email === 'string' ? body.recipient_email.trim() : '';
    const errors: Array<{ pointer: string; code: string; message: string }> = [];
    if (!jobId) {
      errors.push({ pointer: '/job_id', code: 'REQUIRED', message: 'job_id is required' });
    }
    if (!emailService.isValidEmailAddress(recipientEmail)) {
      errors.push({ pointer: '/recipient_email', code: 'INVALID_EMAIL', message: 'Valid recipient_email is required' });
    }
    if (errors.length > 0) {
      return validationErrorResponse('Invalid review request payload', errors, requestId);
    }

    const simulateOutcome =
      typeof body.simulate_outcome === 'string' && VALID_SIMULATE_OUTCOMES.has(body.simulate_outcome)
        ? (body.simulate_outcome as 'SENT' | 'FAILED' | 'UNCERTAIN')
        : undefined;

    const result = await emailService.dispatchReviewRequest(env.DB, emailEnv, {
      workspaceId,
      jobId,
      recipientEmail,
      recipientName: typeof body.recipient_name === 'string' ? body.recipient_name.trim() : undefined,
      siteAddress: typeof body.site_address === 'string' ? body.site_address.trim() : undefined,
      technicianName: typeof body.technician_name === 'string' ? body.technician_name.trim() : undefined,
      actorUserId: auth.userId,
      requestId,
      simulateOutcome,
    });

    return jsonResponse(result, result.deduplicated ? 200 : 201, requestId);
  }

  // 8. POST /communications/reviews/:jobId/retry
  const retryReviewMatch = /^reviews\/([^/]+)\/retry$/.exec(normalizedSub);
  if (retryReviewMatch && method === 'POST') {
    const jobId = decodePathIdentifier(retryReviewMatch[1]);
    if (!jobId) return validationErrorResponse('Invalid job identifier',[],requestId);
    const body = request.body === null ? {} : await parseJsonObject(request);
    if (!body || (Object.hasOwn(body, 'simulate_outcome') &&
        (typeof body.simulate_outcome !== 'string' || !VALID_SIMULATE_OUTCOMES.has(body.simulate_outcome)))) {
      return validationErrorResponse('Invalid retry payload', [
        { pointer: '/simulate_outcome', code: 'INVALID', message: 'Use SENT, FAILED or UNCERTAIN, or omit this field' },
      ], requestId);
    }
    const simulateOutcome = body.simulate_outcome as 'SENT' | 'FAILED' | 'UNCERTAIN' | undefined;
    const res = await emailService.retryReviewRequestDelivery(
      env.DB,
      emailEnv,
      workspaceId,
      jobId,
      auth.userId,
      requestId,
      simulateOutcome ? { simulateOutcome } : undefined
    );
    if (!res.ok) {
      if (res.code === 'NOT_FOUND') {
        return resourceNotFoundResponse(res.message, requestId);
      }
      return createProblemResponse(409, 'CONFLICT', 'conflict', 'Conflict', res.message, requestId);
    }
    return jsonResponse(res, 200, requestId);
  }

  // 9. POST /communications/reviews/:jobId/reconcile
  const reconcileReviewMatch = /^reviews\/([^/]+)\/reconcile$/.exec(normalizedSub);
  if (reconcileReviewMatch && method === 'POST') {
    const jobId = decodePathIdentifier(reconcileReviewMatch[1]);
    if (!jobId) return validationErrorResponse('Invalid job identifier',[],requestId);
    const body = await parseJsonObject(request);
    const outcome = body?.outcome;
    if (outcome !== 'SENT' && outcome !== 'FAILED') {
      return validationErrorResponse(
        'Outcome must be SENT or FAILED',
        [{ pointer: '/outcome', code: 'INVALID_ENUM', message: 'outcome must be SENT or FAILED' }],
        requestId
      );
    }

    if (managed) {
      // The legacy row may predate migration 0027. Require an administrator's
      // evidence and keep the review, linked receipt and audit atomic.
      if (!canConfigure) return accessDeniedResponse('Administrator permission required to reconcile a historical review.', requestId);
      const evidence = typeof body?.evidence_reference === 'string' ? body.evidence_reference.trim() : '';
      if (!/^[A-Za-z0-9._:/-]{1,200}$/.test(evidence) || Object.keys(body ?? {}).some(key => key !== 'outcome' && key !== 'evidence_reference')) {
        return validationErrorResponse('A valid evidence_reference is required.', [{pointer:'/evidence_reference',code:'INVALID',message:'Provide a non-sensitive evidence reference.'}], requestId);
      }
      const now = new Date(clock()).toISOString();
      const transport = await emailService.getWorkspaceTransportStatus(env.DB, workspaceId, emailEnv);
      const observed=await env.DB.prepare(`SELECT status,attempt_count,delivery_id,updated_at FROM review_requests
        WHERE workspace_id=? AND job_id=? AND ${currentMembership}`).bind(workspaceId,jobId,...who)
        .first<{status:string;attempt_count:number;delivery_id:string|null;updated_at:string}>();
      if(!observed||!['UNCERTAIN','PENDING'].includes(observed.status))return problem('Historical review is no longer pending reconciliation; reload before proceeding.');
      if(observed.status==='PENDING'&&new Date(clock()).getTime()-Date.parse(observed.updated_at)<5*60*1000)return problem('Review dispatch may still be active; wait for the stale-claim window before reconciling.');
      const auditId = `ema_${crypto.randomUUID()}`;
      const [updated] = await env.DB.batch([
        env.DB.prepare(`UPDATE review_requests SET status=?, uncertain_reconciliation_needed=0, reconciled_by_user_id=?, reconciled_at=?,
          sent_at=CASE WHEN ?='SENT' THEN COALESCE(sent_at,?) ELSE sent_at END, updated_at=?
          WHERE workspace_id=? AND job_id=? AND status=? AND attempt_count=? AND delivery_id IS ? AND ${currentMembership}
          AND (delivery_id IS NULL OR EXISTS (SELECT 1 FROM email_deliveries d WHERE d.id=review_requests.delivery_id
            AND d.workspace_id=review_requests.workspace_id AND d.job_id=review_requests.job_id AND d.category='REVIEW_REQUEST'
            AND d.status IN ('QUEUED','UNCERTAIN',?)))`)
          .bind(outcome,auth.userId,now,outcome,now,now,workspaceId,jobId,observed.status,observed.attempt_count,observed.delivery_id,...who,outcome),
        env.DB.prepare(`INSERT INTO email_delivery_audit_events(id,workspace_id,delivery_id,event_type,transport_mode,actor_user_id,request_id,details_json,created_at)
          SELECT ?,workspace_id,delivery_id,'REVIEW_RECONCILED',?,?,?, ?,? FROM review_requests
          WHERE workspace_id=? AND job_id=? AND status=? AND attempt_count=? AND delivery_id IS ? AND reconciled_by_user_id=? AND reconciled_at=? AND changes()=1`)
          .bind(auditId,transport.mode,auth.userId,requestId,JSON.stringify({job_id:jobId,reconciled_to:outcome,evidence_reference:evidence,observed_attempt_count:observed.attempt_count}),now,workspaceId,jobId,outcome,observed.attempt_count,observed.delivery_id,auth.userId,now),
        env.DB.prepare(`UPDATE email_deliveries SET status=?,sent_at=CASE WHEN ?='SENT' THEN COALESCE(sent_at,?) ELSE sent_at END,updated_at=?
          WHERE workspace_id=? AND id=(SELECT delivery_id FROM review_requests WHERE workspace_id=? AND job_id=? AND attempt_count=? AND delivery_id IS ?)
          AND status IN ('QUEUED','UNCERTAIN',?)
          AND EXISTS (SELECT 1 FROM email_delivery_audit_events WHERE id=?)`)
          .bind(outcome,outcome,now,now,workspaceId,workspaceId,jobId,observed.attempt_count,observed.delivery_id,outcome,auditId),
      ]);
      if (updated.meta.changes !== 1) return problem('Historical review, receipt, or permission changed; reload before reconciling.');
      const review = await env.DB.prepare('SELECT * FROM review_requests WHERE workspace_id=? AND job_id=?').bind(workspaceId,jobId).first();
      return jsonResponse({ok:true,review_request:review},200,requestId);
    }

    const res = await emailService.reconcileReviewRequestStatus(
      env.DB,
      emailEnv,
      workspaceId,
      jobId,
      outcome,
      auth.userId,
      requestId
    );
    if (!res.ok) {
      if (res.code === 'NOT_FOUND') {
        return resourceNotFoundResponse(res.message, requestId);
      }
      return createProblemResponse(409, 'CONFLICT', 'conflict', 'Conflict', res.message, requestId);
    }
    return jsonResponse(res, 200, requestId);
  }

  return resourceNotFoundResponse(`Communications route '${normalizedSub}' not found`, requestId);
}
