import type { D1Database } from '../../db/d1.ts';
import type { Env } from '../../types.ts';
import { isValidEmailAddress, sendEmail, type EmailEnv } from '../../services/emailService.ts';

type FollowUpStage = 'STAGE_1_COURTESY' | 'STAGE_2_EXPIRY';
type Result = { status: 'SANDBOX_LOGGED' | 'FAILED' | 'UNCERTAIN'; deliveryId?: string; transport: string };
type Candidate = { id: string; workspace_id: string; quote_id: string; stage: FollowUpStage; title: string; external_myob_ref: string | null; expires_at: string };
type Dispatcher = (message: { workspaceId: string; to: string; stage: FollowUpStage; quoteId: string; followUpId: string; title: string; reference: string | null; expiresAt: string; requestId: string }) => Promise<Result>;

const BUSINESS_OFFSET_MS = 10 * 60 * 60 * 1000;
const businessDate = (now: Date) => new Date(now.getTime() + BUSINESS_OFFSET_MS).toISOString().slice(0, 10);

function enabled(env: Env): boolean {
  return env.QUOTE_FOLLOWUP_AUTOMATION_ENABLED === 'true' && env.EMAIL_SANDBOX_ONLY === 'true';
}

const sandboxDispatcher = (env: Env): Dispatcher => async message => {
  const subject = message.stage === 'STAGE_1_COURTESY'
    ? `Courtesy Follow-Up: Quotation ${message.reference || message.quoteId}`
    : `Expiry Warning: Quotation ${message.reference || message.quoteId} expires ${message.expiresAt}`;
  const sent = await sendEmail(env.DB, { ...env, EMAIL_SANDBOX_ONLY: 'true' } as EmailEnv, {
    workspaceId: message.workspaceId,
    category: 'QUOTE',
    toEmail: message.to,
    subject,
    bodyText: `Reminder regarding quotation "${message.title}" (valid until ${message.expiresAt}).`,
    requestId: message.requestId,
  });
  const status: Result['status'] = sent.delivery.status === 'FAILED'
    ? (sent.is_synthetic ? 'FAILED' : 'UNCERTAIN')
    : sent.delivery.status === 'UNCERTAIN' ? 'UNCERTAIN' : sent.is_synthetic ? 'SANDBOX_LOGGED' : 'UNCERTAIN';
  return { status, deliveryId: sent.delivery.id, transport: sent.transport_mode };
};

/**
 * Dispatches only persisted due follow-ups, with synthetic recipients and a
 * forced-sandbox runtime gate. No caller-provided recipient or cadence exists.
 */
export async function dispatchDueQuotationFollowUps(
  env: Env,
  now = new Date(),
  dispatcher?: Dispatcher,
): Promise<{ considered: number; sent: number; failed: number; uncertain: number }> {
  if (!enabled(env)) return { considered: 0, sent: 0, failed: 0, uncertain: 0 };
  const db = env.DB;
  const dispatch = dispatcher ?? sandboxDispatcher(env);
  const date = businessDate(now);
  const nowIso = now.toISOString();
  const rows = await db.prepare(`SELECT f.id,f.workspace_id,f.quote_id,f.stage,q.title,q.external_myob_ref,q.expires_at
    FROM quotation_follow_ups f JOIN quotations q ON q.workspace_id=f.workspace_id AND q.id=f.quote_id
    WHERE f.status='SCHEDULED' AND f.email_delivery_id IS NULL AND f.scheduled_date<=?
      AND q.acceptance_status='SENT' AND julianday(q.expires_at)>julianday(?)
    ORDER BY f.scheduled_date,f.workspace_id,f.id LIMIT 100`).bind(date, nowIso).all<Candidate>();
  let sent = 0, failed = 0, uncertain = 0;
  for (const followUp of rows.results) {
    const initial = await db.prepare(`SELECT e.details_json FROM quotation_events e
      JOIN quotation_dispatch_operations d ON d.workspace_id=e.workspace_id AND d.quote_id=e.quote_id
        AND d.request_id=e.request_id AND d.action='SEND' AND d.phase='SENT'
      WHERE e.workspace_id=? AND e.quote_id=? AND e.event_type='EMAIL_DISPATCHED'
        AND json_valid(e.details_json) AND json_extract(e.details_json,'$.category')='QUOTE_SENT'
        AND json_extract(e.details_json,'$.status') IN ('SENT','SANDBOX_LOGGED')
      ORDER BY e.created_at,e.rowid`).bind(followUp.workspace_id, followUp.quote_id).all<{ details_json: string }>();
    if (initial.results.length !== 1) continue;
    let recipient = '';
    try {
      const details = JSON.parse(initial.results[0].details_json) as Record<string, unknown>;
      recipient = typeof details.recipient_email === 'string' ? details.recipient_email.trim().toLowerCase() : '';
    } catch { continue; }
    if (!isValidEmailAddress(recipient) || !recipient.endsWith('.invalid')) continue;

    const requestId = `auto_qfu_${crypto.randomUUID()}`;
    const claim = `CLAIM:${requestId}`;
    const claimed = await db.prepare(`UPDATE quotation_follow_ups SET email_delivery_id=?,updated_at=?
      WHERE id=? AND workspace_id=? AND status='SCHEDULED' AND email_delivery_id IS NULL AND scheduled_date<=?
        AND EXISTS (SELECT 1 FROM quotations q WHERE q.id=quotation_follow_ups.quote_id AND q.workspace_id=quotation_follow_ups.workspace_id
          AND q.acceptance_status='SENT' AND julianday(q.expires_at)>julianday(?))`)
      .bind(claim, nowIso, followUp.id, followUp.workspace_id, date, nowIso).run();
    if (claimed.meta.changes !== 1) continue;

    let result: Result;
    try {
      result = await dispatch({ workspaceId: followUp.workspace_id, to: recipient, stage: followUp.stage, quoteId: followUp.quote_id, followUpId: followUp.id,
        title: followUp.title, reference: followUp.external_myob_ref, expiresAt: followUp.expires_at, requestId });
    } catch {
      // Production dispatch is forcibly sandbox-only, so a local exception is
      // a retryable failed attempt and cannot represent an external acceptance.
      result = { status: 'FAILED', transport: 'sandbox_dispatcher_error' };
    }
    const eventType = result.status === 'SANDBOX_LOGGED' ? 'FOLLOW_UP_SENT' : result.status === 'FAILED' ? 'FOLLOW_UP_FAILED' : 'FOLLOW_UP_UNCERTAIN';
    const finalRef = result.status === 'FAILED' ? null : (result.deliveryId ?? (result.status === 'UNCERTAIN' ? `UNCERTAIN:${requestId}` : claim));
    const nextStatus = result.status === 'SANDBOX_LOGGED' ? 'SENT' : 'SCHEDULED';
    await db.batch([
      db.prepare(`UPDATE quotation_follow_ups SET status=?,sent_at=?,email_delivery_id=?,updated_at=?
        WHERE id=? AND workspace_id=? AND status='SCHEDULED' AND email_delivery_id=?`)
        .bind(nextStatus, result.status === 'SANDBOX_LOGGED' ? nowIso : null, finalRef, nowIso, followUp.id, followUp.workspace_id, claim),
      db.prepare(`INSERT INTO quotation_events(id,workspace_id,quote_id,event_type,actor_user_id,actor_name,request_id,details_json,created_at)
        VALUES(?,?,?,?,NULL,'SYSTEM (sandbox scheduler)',?,?,?)`)
        .bind(`qevt_${crypto.randomUUID()}`, followUp.workspace_id, followUp.quote_id, eventType, requestId,
          JSON.stringify({ stage: followUp.stage, status: result.status, transport: result.transport, recipient_email: recipient, delivery_id: result.deliveryId ?? null }), nowIso),
    ]);
    if (result.status === 'SANDBOX_LOGGED') sent++;
    else if (result.status === 'FAILED') failed++;
    else uncertain++;
  }
  return { considered: rows.results.length, sent, failed, uncertain };
}

export const quotationFollowUpSchedulerEnabled = enabled;
