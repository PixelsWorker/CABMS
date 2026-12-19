import type { D1Database, D1PreparedStatement } from '../../db/d1.ts';
import type { Env } from '../../types.ts';
import { isValidEmailAddress, prepareEmailDelivery, resolveSenderIdentity } from '../../services/emailService.ts';
import { approvedMembership } from '../../workers/privilegedApproval.ts';

export type CommunicationKind = 'REVIEW' | 'REMINDER' | 'CERTIFICATE';

// Validate the template before substitution so literal braces in customer data
// are never mistaken for unresolved template syntax.
const availableCommunicationFields: Record<CommunicationKind, readonly string[]> = {
  REVIEW: ['customer_name', 'job_title', 'review_url'],
  REMINDER: ['customer_name', 'job_title', 'review_url', 'visit_start'],
  CERTIFICATE: ['customer_name', 'job_title', 'review_url', 'artifact_reference'],
};
export function invalidCommunicationField(kind: CommunicationKind, content: string): string | null {
  if (!content.trim()) return 'content';
  let cursor = 0;
  const tokens = /\{\{([^{}]*)\}\}/g;
  for (const match of content.matchAll(tokens)) {
    const preceding = content.slice(cursor, match.index);
    if (preceding.includes('{{') || preceding.includes('}}')) return 'template syntax';
    const field = match[1].trim();
    if (!availableCommunicationFields[kind].includes(field)) return field || 'template syntax';
    cursor = match.index! + match[0].length;
  }
  const rest = content.slice(cursor);
  return rest.includes('{{') || rest.includes('}}') ? 'template syntax' : null;
}
export function renderCommunicationTemplate(kind: CommunicationKind, content: string, values: Record<string, string>): string | null {
  if (invalidCommunicationField(kind, content)) return null;
  return content.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_token, key: string) => values[key] ?? '');
}
export function configuredCommunicationReviewUrl(value: string | null): string | null {
  if (!value || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.hash) return null;
    return url.toString();
  } catch { return null; }
}
type Outcome = 'SENT' | 'FAILED' | 'UNCERTAIN';
export interface SyntheticCommunications {
  now(): number;
  consent(workspace: string, recipient: string): 'GRANTED' | 'SUPPRESSED' | 'UNKNOWN';
  outcome(operationId: string): Outcome;
  afterClaim?(operationId: string): Promise<void>;
  afterDelivery?(operationId: string): Promise<void>;
}

const hour = 3_600_000;
const claimTimeout = 5 * 60_000;
const templateScope = `JOIN template_revisions r ON r.id=p.template_revision_id AND r.status='PUBLISHED'
  JOIN document_templates t ON t.id=r.template_id AND t.workspace_id=p.workspace_id
    AND t.status='ACTIVE' AND t.template_type='EMAIL_COVER'`;
const contactScope = `JOIN website_enquiries e ON e.workspace_id=j.workspace_id AND e.converted_job_id=j.id
  AND e.status='CONVERTED_TO_JOB'
  JOIN customers c ON c.workspace_id=e.workspace_id AND c.id=e.matched_customer_id`;
const legacyReview = `NOT EXISTS (SELECT 1 FROM review_requests r
  WHERE r.workspace_id=o.workspace_id AND r.job_id=o.job_id
  AND (r.status<>'NOT_SENT' OR r.delivery_id IS NOT NULL OR r.attempt_count>0 OR r.uncertain_reconciliation_needed<>0))`;
const completion = `EXISTS (SELECT 1 FROM compliance_jobs j JOIN compliance_operations c
  ON c.id=j.operation_id AND c.workspace_id=j.workspace_id AND c.target_id=j.id AND c.action='COMPLETE'
  WHERE j.workspace_id=o.workspace_id AND j.id=o.job_id AND j.status='COMPLETED' AND c.id=o.completion_operation_id)`;
const currentVisit = `EXISTS (SELECT 1 FROM compliance_visit_events v JOIN compliance_jobs j
  ON j.workspace_id=v.workspace_id AND j.id=v.job_id AND j.status='OPEN' AND j.assignee_id=v.technician_id
  WHERE v.workspace_id=o.workspace_id AND v.job_id=o.job_id AND v.visit_id=o.visit_id AND v.version=o.visit_version
    AND v.status='SCHEDULED' AND v.starts_at=json_extract(o.frozen_input_json,'$.visitStart')
    AND NOT EXISTS (SELECT 1 FROM compliance_visit_events n
      WHERE n.workspace_id=v.workspace_id AND n.visit_id=v.visit_id AND n.version>v.version))`;
const currentArtifact = `EXISTS (SELECT 1 FROM communication_certificate_artifacts a
  JOIN compliance_jobs j ON j.workspace_id=a.workspace_id AND j.id=a.job_id AND j.status='COMPLETED'
  JOIN compliance_signoffs s ON s.workspace_id=a.workspace_id AND s.job_id=a.job_id
    AND s.occurrence_key=a.occurrence_key AND s.answer_version=a.answer_version
  JOIN document_type_catalog d ON d.workspace_id=a.workspace_id AND d.id=a.document_type_id AND d.status='PUBLISHED'
  WHERE a.workspace_id=o.workspace_id AND a.job_id=o.job_id AND a.artifact_id=o.artifact_id
    AND a.sha256=json_extract(o.frozen_input_json,'$.artifactDigest')
    AND a.private_object_key=json_extract(o.frozen_input_json,'$.artifactKey')
    AND a.document_type_id=json_extract(o.frozen_input_json,'$.artifactType') AND a.approved_at_ms>0
    AND EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
      JOIN user_identity_mappings im ON im.user_id=wm.user_id AND im.provider_id='firebase'
      WHERE wm.workspace_id=a.workspace_id AND wm.user_id=a.approved_by
        AND wm.role IN ('owner_admin','super_admin') AND ${approvedMembership})
    AND NOT EXISTS (SELECT 1 FROM compliance_decisions x WHERE x.workspace_id=s.workspace_id AND x.job_id=s.job_id
      AND x.occurrence_key=s.occurrence_key AND x.kind='WITHDRAW')
    AND NOT EXISTS (SELECT 1 FROM compliance_signoffs newer
      WHERE newer.workspace_id=s.workspace_id AND newer.job_id=s.job_id AND newer.occurrence_key=s.occurrence_key
        AND newer.answer_version>s.answer_version))`;
const sourceGuard = `((o.kind='REVIEW' AND ${completion} AND ${legacyReview})
  OR (o.kind='REMINDER' AND ${currentVisit}) OR (o.kind='CERTIFICATE' AND ${currentArtifact}))`;
const policyGuard = `EXISTS (SELECT 1 FROM communication_policies p ${templateScope}
  WHERE p.workspace_id=o.workspace_id AND p.kind=o.kind AND p.enabled=1 AND p.version=o.policy_version
    AND p.template_revision_id=o.template_revision_id)`;
const contactGuard = `EXISTS (SELECT 1 FROM compliance_jobs j ${contactScope}
  WHERE j.workspace_id=o.workspace_id AND j.id=o.job_id AND lower(trim(c.email))=o.recipient_email
  AND 1=(SELECT count(*) FROM website_enquiries x WHERE x.workspace_id=j.workspace_id AND x.converted_job_id=j.id
    AND x.status='CONVERTED_TO_JOB'))`;

export async function communicationStorageReady(db: D1Database) {
  return !!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='communication_operations'").first();
}

interface VisitSource { id: string; version: number; startsAt: string }
interface SavedArtifact { artifact_id: string; job_id: string; sha256: string; private_object_key: string; document_type_id: string }
interface Source {
  workspace: string;
  job: string;
  kind: CommunicationKind;
  actor: string;
  now: number;
  completionId?: string;
  visit?: VisitSource;
  artifactId?: string;
}

async function artifactMatches(env: Env, artifact: { key: string; digest: string }) {
  if (!env.PRIVATE_EVIDENCE || !/^[a-f0-9]{64}$/.test(artifact.digest)) return false;
  const object = await env.PRIVATE_EVIDENCE.get(artifact.key);
  if (!object || (object.size !== undefined && (object.size <= 0 || object.size > 10 * 1024 * 1024))) return false;
  const bytes = await object.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > 10 * 1024 * 1024) return false;
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  return digest === artifact.digest;
}

export async function prepareCommunication(
  env: Env, source: Source, authorization?: { sql: string; bindings: Array<string | number> },
): Promise<{ statements: D1PreparedStatement[]; id: string } | null> {
  const { DB: db } = env;
  const { workspace, job, kind, actor, now, completionId, visit, artifactId } = source;
  if (!await communicationStorageReady(db)) return null;
  const policy = await db.prepare(`SELECT p.version, r.id AS revision, r.content FROM communication_policies p ${templateScope}
    WHERE p.workspace_id=? AND p.kind=? AND p.enabled=1`).bind(workspace, kind)
    .first<{ version: number; revision: string; content: string }>();
  const contacts = await db.prepare(`SELECT lower(trim(c.email)) AS email, c.contact_person AS name, j.title
    FROM compliance_jobs j ${contactScope} WHERE j.workspace_id=? AND j.id=? LIMIT 2`)
    .bind(workspace, job).all<{ email: string; name: string; title: string }>();
  const contact = contacts.results.length === 1 ? contacts.results[0] : null;
  if (!policy || !policy.content.trim() || !contact || !isValidEmailAddress(contact.email) || !contact.email.endsWith('.invalid')) return null;
  const sender = await resolveSenderIdentity(db, workspace);
  const reviewUrl = configuredCommunicationReviewUrl(sender.review_url);
  if (kind === 'REVIEW' && !reviewUrl) return null;
  const artifact = artifactId ? await db.prepare(`SELECT artifact_id, job_id, sha256, private_object_key, document_type_id
    FROM communication_certificate_artifacts WHERE workspace_id=? AND job_id=? AND artifact_id=?`)
    .bind(workspace, job, artifactId).first<SavedArtifact>() : null;
  if (kind === 'CERTIFICATE' && (!artifact || !await artifactMatches(env, { key: artifact.private_object_key, digest: artifact.sha256 }))) return null;
  const starts = visit ? Date.parse(visit.startsAt) : null;
  if (visit && (starts === null || !Number.isFinite(starts))) return null;
  const due = kind === 'REVIEW' ? now + hour : starts !== null ? Math.max(0, starts - 24 * hour) : now;
  const values: Record<string, string> = {
    customer_name: contact.name, job_title: contact.title, visit_start: visit?.startsAt ?? '',
    review_url: reviewUrl ?? '', artifact_reference: artifact?.artifact_id ?? '',
  };
  const body = renderCommunicationTemplate(kind, policy.content, values);
  if (body === null || !body.trim()) return null;
  const escape = (text: string) => text.replace(/[&<>"']/g, char =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
  const frozen = JSON.stringify({
    subject: ({ REVIEW: 'Service review', REMINDER: 'Appointment reminder', CERTIFICATE: 'Certificate available' })[kind],
    body, html: `<p>${escape(body).replace(/\r?\n/g, '<br>')}</p>`, visitStart: visit?.startsAt,
    hold: starts !== null && now > due ? 'LATE_BOOKING' : undefined,
    artifactKey: artifact?.private_object_key, artifactDigest: artifact?.sha256, artifactType: artifact?.document_type_id,
  });
  const id = crypto.randomUUID();
  const insert = db.prepare(`WITH o(workspace_id,operation_id,kind,job_id,completion_operation_id,visit_id,visit_version,
    artifact_id,requested_by,recipient_email,template_revision_id,policy_version,frozen_input_json,due_at_ms) AS
    (VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?))
    INSERT INTO communication_operations(workspace_id,operation_id,kind,job_id,completion_operation_id,visit_id,visit_version,
      artifact_id,requested_by,recipient_email,template_revision_id,policy_version,frozen_input_json,due_at_ms,created_at_ms,updated_at_ms)
    SELECT o.*,?,? FROM o WHERE ${authorization ? `${authorization.sql} AND ` : ''}
      ${sourceGuard} AND ${policyGuard} AND ${contactGuard} ON CONFLICT DO NOTHING`)
    .bind(workspace, id, kind, job, completionId ?? null, visit?.id ?? null, visit?.version ?? null,
      artifactId ?? null, actor, contact.email, policy.revision, policy.version, frozen, due, now, now,
      ...(authorization?.bindings ?? []));
  return { statements: [insert, audit(db, workspace, id, 'QUEUED', now, { reason: 'SOURCE_ACCEPTED' }, actor)], id };
}

function audit(db: D1Database, workspace: string, id: string, event: string, now: number, details: object, actor: string | null = null) {
  return db.prepare(`INSERT INTO communication_audit_events
    (workspace_id,operation_id,event_id,event_type,event_at_ms,actor_id,details_json)
    SELECT ?,?,?,?,?,?,? WHERE changes()=1`)
    .bind(workspace, id, crypto.randomUUID(), event, now, actor, JSON.stringify(details));
}

export function cancelQueuedReminders(db: D1Database, workspace: string, job: string, now: number, sourceGuardSql: string,
  sourceBindings: Array<string | number>, visit?: { id: string; version: number }): D1PreparedStatement[] {
  const where = `workspace_id=? AND job_id=? AND kind='REMINDER' AND state='QUEUED'
    ${visit ? 'AND visit_id=? AND visit_version<?' : ''} AND ${sourceGuardSql}`;
  const bindings = [workspace, job, ...(visit ? [visit.id, visit.version] : []), ...sourceBindings];
  return [
    db.prepare(`INSERT INTO communication_audit_events
      (workspace_id,operation_id,event_id,event_type,event_at_ms,details_json)
      SELECT workspace_id,operation_id,? || operation_id,'CANCELLED',?,'{"reason":"SOURCE_CHANGED"}'
      FROM communication_operations WHERE ${where}`).bind(crypto.randomUUID(), now, ...bindings),
    db.prepare(`UPDATE communication_operations SET state='CANCELLED',updated_at_ms=? WHERE ${where}`).bind(now, ...bindings),
  ];
}

interface Frozen {
  subject: string; body: string; html: string; visitStart?: string; hold?: string; artifactKey?: string; artifactDigest?: string;
}
interface Operation {
  workspace_id: string; operation_id: string; kind: CommunicationKind; recipient_email: string; state: string;
  frozen_input_json: string; due_at_ms: number; active_attempt: number; updated_at_ms: number;
}

async function finalize(db: D1Database, op: Operation, claim: string, now: number, state: 'FAILED' | 'UNCERTAIN' | 'SYNTHETIC_ACCEPTED') {
  const scope = [op.workspace_id, op.operation_id, claim];
  const recovering = op.state === 'UNCERTAIN';
  if (recovering && state === 'UNCERTAIN') return;
  const from = recovering ? 'UNCERTAIN' : 'CLAIMED';
  await db.batch([
    db.prepare(`UPDATE communication_attempts AS a SET disposition=?,finished_at_ms=?
      WHERE workspace_id=? AND operation_id=? AND claim_token=?
        AND ${recovering ? "disposition='UNCERTAIN'" : 'finished_at_ms IS NULL'}
        AND EXISTS (SELECT 1 FROM communication_operations o WHERE o.workspace_id=a.workspace_id
          AND o.operation_id=a.operation_id AND o.active_attempt=a.attempt AND o.state=?)`).bind(state, now, ...scope, from),
    db.prepare(`UPDATE communication_operations SET state=?,updated_at_ms=?
      WHERE workspace_id=? AND operation_id=? AND state=? AND changes()=1
      AND EXISTS(SELECT 1 FROM communication_attempts a WHERE a.workspace_id=communication_operations.workspace_id
        AND a.operation_id=communication_operations.operation_id AND a.attempt=active_attempt AND a.claim_token=?)`)
      .bind(state, now, op.workspace_id, op.operation_id, from, claim),
    audit(db, op.workspace_id, op.operation_id, recovering ? 'RECOVERY_EVIDENCE' : state === 'UNCERTAIN' ? 'UNCERTAIN' : 'FINALIZED', now, { state }),
  ]);
}

const batchSize = 100;
const visitStartMillis = "ROUND(unixepoch(json_extract(frozen_input_json,'$.visitStart'),'subsec')*1000)";
const receiptScope = `d.transport_mode='SANDBOX_SYNTHETIC' AND d.recipient_email=o.recipient_email
  AND d.category=CASE o.kind WHEN 'REVIEW' THEN 'REVIEW_REQUEST' ELSE o.kind END`;

type OperationFailureReason = 'INVALID_INPUT' | 'PREPARATION_FAILED' | 'ARTIFACT_READ_FAILED' | 'DISPATCH_INTERRUPTED';
class OperationFailure extends Error {
  constructor(readonly reason: OperationFailureReason) { super(reason); }
}

function fixtureStep<T>(callback: () => T, reason: OperationFailureReason): T {
  try { return callback(); }
  catch { throw new OperationFailure(reason); }
}

async function interruptionHook(callback: ((operationId: string) => Promise<void>) | undefined, operationId: string) {
  try { await callback?.(operationId); }
  catch { throw new OperationFailure('DISPATCH_INTERRUPTED'); }
}

async function verifyDispatchArtifact(env: Env, frozen: Frozen) {
  if (!frozen.artifactKey || !frozen.artifactDigest) return false;
  try { return await artifactMatches(env, { key: frozen.artifactKey, digest: frozen.artifactDigest }); }
  catch { throw new OperationFailure('ARTIFACT_READ_FAILED'); }
}

async function deferQueued(db: D1Database, op: Operation, now: number, reason?: OperationFailureReason) {
  // Move examined rows behind untouched rows even when multiple ticks share a clock value.
  // The compare-and-swap prevents stale overlapping ticks from rotating a row twice.
  const update = db.prepare(`UPDATE communication_operations SET updated_at_ms=MAX(updated_at_ms+1,?)
    WHERE workspace_id=? AND operation_id=? AND state='QUEUED' AND updated_at_ms=?`)
    .bind(now, op.workspace_id, op.operation_id, op.updated_at_ms);
  if (reason) await db.batch([update, audit(db, op.workspace_id, op.operation_id, 'QUEUED', now, { reason })]);
  else await update.run();
}

async function expireDueReminders(db: D1Database, now: number) {
  const expired = await db.prepare(`SELECT workspace_id,operation_id FROM communication_operations
    WHERE state='QUEUED' AND kind='REMINDER' AND due_at_ms<=? AND ${visitStartMillis}<=?
    ORDER BY due_at_ms,workspace_id,operation_id LIMIT ?`).bind(now, now, batchSize)
    .all<Pick<Operation, 'workspace_id' | 'operation_id'>>();
  for (const row of expired.results) {
    const scope = [row.workspace_id, row.operation_id] as const;
    await db.batch([
      db.prepare(`UPDATE communication_operations SET state='CANCELLED',updated_at_ms=MAX(updated_at_ms,?)
        WHERE workspace_id=? AND operation_id=? AND state='QUEUED'`).bind(now, ...scope),
      audit(db, ...scope, 'CANCELLED', now, { reason: 'EXPIRED' }),
    ]);
  }
}

async function recoverDueCommunications(db: D1Database, now: number) {
  const recoverable = await db.prepare(`SELECT o.*,a.claim_token,d.status AS receipt_status
    FROM communication_operations o JOIN communication_attempts a
      ON a.workspace_id=o.workspace_id AND a.operation_id=o.operation_id AND a.attempt=o.active_attempt
    LEFT JOIN email_deliveries d ON d.workspace_id=a.workspace_id AND d.id=a.delivery_id AND ${receiptScope}
    WHERE o.due_at_ms<=? AND (
      (o.state IN ('CLAIMED','UNCERTAIN') AND d.status IN ('SENT','FAILED'))
      OR (o.state='CLAIMED' AND (d.status='UNCERTAIN' OR a.claimed_at_ms<=?)))
    ORDER BY o.due_at_ms,o.workspace_id,o.operation_id LIMIT ?`).bind(now, now - claimTimeout, batchSize)
    .all<Operation & { claim_token: string; receipt_status: string | null }>();
  for (const op of recoverable.results) {
    const disposition = op.receipt_status === 'SENT' ? 'SYNTHETIC_ACCEPTED'
      : op.receipt_status === 'FAILED' ? 'FAILED' : 'UNCERTAIN';
    await finalize(db, op, op.claim_token, now, disposition);
  }
}

/** Internal, injected synthetic driver. There is no HTTP or Cron entrypoint for this function. */
export async function dispatchDueCommunications(env: Env, fixture: SyntheticCommunications) {
  const { DB: db } = env;
  if (!await communicationStorageReady(db)) return;
  const now = fixture.now();
  await expireDueReminders(db, now);
  await recoverDueCommunications(db, now);
  const pending = await db.prepare(`SELECT o.* FROM communication_operations o
    WHERE state='QUEUED' AND due_at_ms<=? AND json_extract(frozen_input_json,'$.hold') IS NULL
      AND (kind<>'REMINDER' OR ${visitStartMillis}>?)
    ORDER BY updated_at_ms,due_at_ms,workspace_id,operation_id LIMIT ?`)
    .bind(now, now, batchSize).all<Operation>();
  for (const op of pending.results) {
    try {
      if (!await dispatchQueuedOperation(env, fixture, op)) await deferQueued(db, op, now);
    } catch (error) {
      // Scoped failures can be audited without exposing input or infrastructure diagnostics.
      // D1 and other unexpected infrastructure errors propagate to the caller.
      if (!(error instanceof OperationFailure)) throw error;
      await deferQueued(db, op, now, error.reason);
    }
  }
}

async function dispatchQueuedOperation(env: Env, fixture: SyntheticCommunications, op: Operation) {
  const { DB: db } = env;
  const scope = [op.workspace_id, op.operation_id] as const;
  const consentGranted = () => fixtureStep(() => fixture.consent(op.workspace_id, op.recipient_email) === 'GRANTED', 'PREPARATION_FAILED');
  if (!op.recipient_email.endsWith('.invalid') || !consentGranted()) return false;
  const frozen = fixtureStep(() => JSON.parse(op.frozen_input_json) as Frozen, 'INVALID_INPUT');
  if (typeof frozen?.subject !== 'string' || !frozen.subject.trim() || typeof frozen.body !== 'string' || !frozen.body.trim()
    || typeof frozen.html !== 'string' || !isValidEmailAddress(op.recipient_email)) {
    throw new OperationFailure('INVALID_INPUT');
  }
  if (op.kind === 'CERTIFICATE' && !await verifyDispatchArtifact(env, frozen)) return false;
  const prepared = await prepareEmailDelivery(db, { ...env, EMAIL_SANDBOX_ONLY: 'true' }, {
    workspaceId: op.workspace_id, category: category(op.kind), toEmail: op.recipient_email,
    subject: frozen.subject, bodyText: frozen.body, bodyHtml: frozen.html,
    requestId: op.operation_id, simulateOutcome: fixtureStep(() => fixture.outcome(op.operation_id), 'PREPARATION_FAILED'),
  }, true);
  const claim = crypto.randomUUID();
  const claimedAt = fixture.now();
  if (!consentGranted()) return false;
  const [claimResult, delivery, attempt] = await db.batch([
    db.prepare(`UPDATE communication_operations AS o SET state='CLAIMED',active_attempt=active_attempt+1,updated_at_ms=MAX(updated_at_ms,?)
      WHERE workspace_id=? AND operation_id=? AND state='QUEUED' AND due_at_ms<=?
        AND (kind<>'REMINDER' OR ${visitStartMillis}>?)
        AND ${sourceGuard} AND ${policyGuard} AND ${contactGuard}`).bind(claimedAt, ...scope, claimedAt, claimedAt),
    prepared.insert,
    db.prepare(`INSERT INTO communication_attempts(workspace_id,operation_id,attempt,claim_token,claimed_at_ms,delivery_id)
      SELECT workspace_id,operation_id,active_attempt,?,?,? FROM communication_operations
      WHERE workspace_id=? AND operation_id=? AND state='CLAIMED' AND changes()=1`)
      .bind(claim, claimedAt, prepared.deliveryId, ...scope),
    audit(db, ...scope, 'CLAIMED', claimedAt, {}),
  ]);
  if (claimResult.meta.changes !== 1) return false;
  if (delivery.meta.changes !== 1 || attempt.meta.changes !== 1) throw new Error('Communications claim persistence failed.');

  const claimScope = `o.workspace_id=? AND o.operation_id=? AND o.state='CLAIMED' AND a.claim_token=? AND a.delivery_id=?
    AND a.finished_at_ms IS NULL AND d.status='QUEUED' AND ${receiptScope}`;
  try {
    await interruptionHook(fixture.afterClaim, op.operation_id);
    const artifactStillMatches = op.kind !== 'CERTIFICATE' || await verifyDispatchArtifact(env, frozen);
    // Read the persisted guards after the last artifact I/O, including the exact active claim.
    const stillEligible = await db.prepare(`SELECT 1 FROM communication_operations o
      JOIN communication_attempts a ON a.workspace_id=o.workspace_id AND a.operation_id=o.operation_id AND a.attempt=o.active_attempt
      JOIN email_deliveries d ON d.workspace_id=a.workspace_id AND d.id=a.delivery_id
      WHERE ${claimScope} AND ${sourceGuard} AND ${policyGuard} AND ${contactGuard}`)
      .bind(...scope, claim, prepared.deliveryId).first();
    const sendAt = fixture.now();
    if (sendAt - claimedAt >= claimTimeout) return true;
    if (!artifactStillMatches || !stillEligible || (frozen.visitStart && Date.parse(frozen.visitStart) <= sendAt) || !consentGranted()) {
      const stopped = await db.prepare(`UPDATE email_deliveries SET status='FAILED',error_code='ELIGIBILITY_CHANGED'
        WHERE workspace_id=? AND id=? AND status='QUEUED' AND EXISTS (
          SELECT 1 FROM communication_operations o JOIN communication_attempts a
            ON a.workspace_id=o.workspace_id AND a.operation_id=o.operation_id AND a.attempt=o.active_attempt
          WHERE o.workspace_id=? AND o.operation_id=? AND o.state='CLAIMED' AND a.claim_token=?
            AND a.delivery_id=email_deliveries.id AND a.finished_at_ms IS NULL)`)
        .bind(op.workspace_id, prepared.deliveryId, ...scope, claim).run();
      if (stopped.meta.changes === 1) await finalize(db, op, claim, sendAt, 'FAILED');
      return true;
    }
    // No asynchronous eligibility work remains. A future external provider handoff cannot be recalled.
    const result = await prepared.dispatch();
    await interruptionHook(fixture.afterDelivery, op.operation_id);
    const status = result.delivery.status;
    await finalize(db, op, claim, fixture.now(), status === 'SENT' ? 'SYNTHETIC_ACCEPTED' : status === 'FAILED' ? 'FAILED' : 'UNCERTAIN');
  } catch (error) {
    if (!(error instanceof OperationFailure)) throw error;
    // Preserve the attempt and receipt. Recovery alone interprets a receipt or times the claim out.
    await db.prepare(`INSERT INTO communication_audit_events
      (workspace_id,operation_id,event_id,event_type,event_at_ms,details_json)
      SELECT o.workspace_id,o.operation_id,?,'CLAIMED',?,? FROM communication_operations o
      JOIN communication_attempts a ON a.workspace_id=o.workspace_id AND a.operation_id=o.operation_id AND a.attempt=o.active_attempt
      WHERE o.workspace_id=? AND o.operation_id=? AND o.state='CLAIMED' AND a.claim_token=?`)
      .bind(crypto.randomUUID(), fixture.now(), JSON.stringify({ reason: error.reason }), ...scope, claim).run();
  }
  return true;
}



function category(kind: CommunicationKind) {
  return ({ REVIEW: 'REVIEW_REQUEST', REMINDER: 'REMINDER', CERTIFICATE: 'CERTIFICATE' } as const)[kind];
}
