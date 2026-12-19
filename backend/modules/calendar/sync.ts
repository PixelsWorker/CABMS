import type { Env } from '../../types.ts';
import { CalendarProviderError, calendarProviderEnabled, googleCalendarRequest } from './googleCalendarAdapter.ts';

const BRISBANE = 'Australia/Brisbane';
const MAX_BACKOFF_MS = 60 * 60 * 1000;

type OutboxRow = {
  workspace_id: string;
  visit_id: string;
  visit_version: number;
  action: 'UPSERT' | 'CANCEL';
  state: string;
  attempt_count: number;
  provider_event_id: string | null;
  starts_at: string;
  duration_minutes: number;
};

export type CalendarSyncSummary = { considered: number; delivered: number; uncertain: number; failed: number };

function base32hex(bytes: Uint8Array): string {
  const alphabet = '0123456789abcdefghijklmnopqrstuv';
  let bits = 0;
  let value = 0;
  let result = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      result += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits) result += alphabet[(value << (5 - bits)) & 31];
  return result;
}

/** Stable, opaque Google event ID for a workspace visit; contains no visit/customer data. */
export async function calendarEventId(workspaceId: string, visitId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${workspaceId}\u001f${visitId}`));
  return `cabms${base32hex(new Uint8Array(digest).slice(0, 20))}`;
}

function eventPayload(row: OutboxRow) {
  const start = Date.parse(row.starts_at);
  if (!Number.isFinite(start) || !Number.isInteger(row.duration_minutes) || row.duration_minutes < 1 || row.duration_minutes > 1440) {
    throw new Error('INVALID_EVENT_TIME');
  }
  return {
    id: row.provider_event_id,
    summary: 'CABMS appointment',
    visibility: 'private',
    start: { dateTime: new Date(start).toISOString(), timeZone: BRISBANE },
    end: { dateTime: new Date(start + row.duration_minutes * 60_000).toISOString(), timeZone: BRISBANE },
  };
}

// Enqueue triggers may replace the outbox row (even at the same visit version).
// An unfinished receipt is a durable reservation independent of that mutable row.
// Its unique, never-reused attempt key identifies the owner. Never expire it by
// age: an interrupted owner requires verified quiescence before operator recovery.
const noOpenAttempt = `NOT EXISTS (SELECT 1 FROM calendar_sync_receipts r
  WHERE r.workspace_id=o.workspace_id AND r.visit_id=o.visit_id AND r.completed_at_ms IS NULL)`;
const optedIn = `EXISTS (SELECT 1 FROM workspace_provider_configs p WHERE p.workspace_id=o.workspace_id
  AND p.calendar_provider='google_calendar_sandbox')`;
const owned = "workspace_id=? AND visit_id=? AND visit_version=? AND attempt_count=? AND state='CLAIMED' AND claim_token=?";
const openReceipt = 'workspace_id=? AND visit_id=? AND visit_version=? AND attempt=? AND completed_at_ms IS NULL';
const maxRounds = 4;
type Key = Pick<OutboxRow, 'workspace_id' | 'visit_id'>;
type Outcome = 'DELIVERED' | 'FAILED' | 'UNCERTAIN';

async function acquire(env: Env, key: Key, eventId: string, token: string, now: number) {
  const ids = [key.workspace_id, key.visit_id];
  const results = await env.DB.batch<OutboxRow>([
    env.DB.prepare(`UPDATE calendar_sync_outbox AS o SET state='CLAIMED',claim_token=?,provider_event_id=?,
      visit_version=v.version,action=CASE WHEN v.status='CANCELLED' OR j.status IN ('COMPLETED','CANCELLED') THEN 'CANCEL' ELSE 'UPSERT' END,
      attempt_count=1+MAX(CASE WHEN o.visit_version=v.version THEN o.attempt_count ELSE 0 END,COALESCE((SELECT MAX(attempt) FROM calendar_sync_receipts r
        WHERE r.workspace_id=o.workspace_id AND r.visit_id=o.visit_id AND r.visit_version=v.version),0)),
      updated_at_ms=? FROM compliance_visit_events v JOIN compliance_jobs j ON j.workspace_id=v.workspace_id AND j.id=v.job_id
      WHERE o.workspace_id=? AND o.visit_id=? AND v.workspace_id=o.workspace_id AND v.visit_id=o.visit_id
      AND v.version=(SELECT MAX(h.version) FROM compliance_visit_events h WHERE h.workspace_id=o.workspace_id AND h.visit_id=o.visit_id)
      AND o.state IN ('QUEUED','UNCERTAIN')
      AND available_at_ms<=? AND ${noOpenAttempt} AND ${optedIn}`).bind(token, eventId, now, ...ids, now),
    env.DB.prepare(`INSERT INTO calendar_sync_receipts(workspace_id,visit_id,visit_version,attempt,outcome,provider_event_id,attempted_at_ms)
      SELECT workspace_id,visit_id,visit_version,attempt_count,'UNCERTAIN',provider_event_id,? FROM calendar_sync_outbox
      WHERE workspace_id=? AND visit_id=? AND state='CLAIMED' AND claim_token=?`).bind(now, ...ids, token),
    env.DB.prepare(`SELECT o.*,v.starts_at,v.duration_minutes FROM calendar_sync_outbox o JOIN compliance_visit_events v
      ON v.workspace_id=o.workspace_id AND v.visit_id=o.visit_id AND v.version=o.visit_version
      WHERE o.workspace_id=? AND o.visit_id=? AND o.claim_token=?`).bind(...ids, token),
  ]);
  if (!results[0].meta.changes) return null;
  if (results[0].meta.changes !== 1 || results[1].meta.changes !== 1 || results[2].results.length !== 1) {
    throw new Error('CALENDAR_CLAIM_INCONSISTENT');
  }
  return results[2].results[0];
}

async function synchronizeOne(env: Env, row: OutboxRow, token: string, transport: typeof fetch) {
  // Check after OAuth, immediately before the actual provider mutation. A later
  // enqueue is handled by the guarded completion; it cannot start a second writer.
  const checked: typeof fetch = async (input, init) => {
    if (String(input).startsWith('https://www.googleapis.com/') && init?.method !== 'GET') {
      const current = await env.DB.prepare(`SELECT 1 AS ok FROM calendar_sync_outbox o
        WHERE ${owned} AND action=? AND ${optedIn}`)
        .bind(row.workspace_id, row.visit_id, row.visit_version, row.attempt_count, token, row.action).first('ok');
      if (!current) throw new Error('CALENDAR_INTENT_CHANGED');
    }
    return transport(input, init);
  };
  const request = (path: string, init: RequestInit) => googleCalendarRequest(env, row.workspace_id, path, init, checked);
  const path = `events/${encodeURIComponent(row.provider_event_id!)}`;
  const existing = await request(path, { method: 'GET' });
  if (existing.status === 404) {
    if (row.action === 'CANCEL') return;
    const created = await request('events', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(eventPayload(row)) });
    if (created.status === 409) throw new CalendarProviderError('PROVIDER_FAILED', 409);
    return;
  }
  const event = await existing.json() as { etag?: unknown };
  const etag = existing.headers.get('etag') ?? event.etag;
  if (typeof etag !== 'string' || !/^"[^"\s]*"$/.test(etag)) throw new Error('CALENDAR_ETAG_MISSING');
  if (row.action === 'CANCEL') {
    await request(path, { method: 'DELETE', headers: { 'If-Match': etag } });
  } else {
    const { id: _id, ...payload } = eventPayload(row);
    await request(path, { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'If-Match': etag },
      body: JSON.stringify(payload) });
  }
}

async function finish(env: Env, row: OutboxRow, token: string, outcome: Outcome, code: string | null, now: number, due: number) {
  const key = [row.workspace_id, row.visit_id, row.visit_version, row.attempt_count];
  const owner = [...key, token];
  const [receipt, update, superseded] = await env.DB.batch([
    env.DB.prepare(`UPDATE calendar_sync_receipts SET outcome=?,error_code=?,completed_at_ms=?
      WHERE ${openReceipt} AND EXISTS (SELECT 1 FROM calendar_sync_outbox WHERE ${owned})`)
      .bind(outcome, code, now, ...key, ...owner),
    env.DB.prepare(`UPDATE calendar_sync_outbox SET state=?,claim_token=NULL,last_error_code=?,updated_at_ms=?,available_at_ms=?
      WHERE ${owned} AND EXISTS (SELECT 1 FROM calendar_sync_receipts WHERE workspace_id=? AND visit_id=?
        AND visit_version=? AND attempt=? AND outcome=? AND completed_at_ms=?)`)
      .bind(outcome, code, now, due, ...owner, ...key, outcome, now),
    // Trigger replaced our outbox claim. Release only our own reservation,
    // never touch the replacement's token, state, receipt or retry schedule.
    env.DB.prepare(`UPDATE calendar_sync_receipts SET error_code='SUPERSEDED',completed_at_ms=?
      WHERE ${openReceipt} AND NOT EXISTS (SELECT 1 FROM calendar_sync_outbox WHERE ${owned})`)
      .bind(now, ...key, ...owner),
  ]);
  if (receipt.meta.changes === 1 && update.meta.changes === 1) return true;
  if (!receipt.meta.changes && !update.meta.changes && superseded.meta.changes === 1) return false;
  throw new Error('CALENDAR_COMPLETION_INCONSISTENT');
}

export async function dispatchCalendarOutbox(
  env: Env, transport: typeof fetch = fetch, clock = Date.now, limit = 25,
): Promise<CalendarSyncSummary> {
  const summary: CalendarSyncSummary = { considered: 0, delivered: 0, uncertain: 0, failed: 0 };
  if (!calendarProviderEnabled(env) || env.GOOGLE_CALENDAR_WRITES_ENABLED !== 'true' ||
      !env.GOOGLE_OAUTH_CLIENT_ID || !env.GOOGLE_OAUTH_CLIENT_SECRET || !env.GOOGLE_OAUTH_REFRESH_TOKEN ||
      !env.GOOGLE_CALENDAR_OAUTH_SCOPE || !env.GOOGLE_CALENDAR_IDS_JSON) return summary;
  if (!await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_provider_configs'").first()) return summary;
  if (!await env.DB.prepare("SELECT 1 FROM workspace_provider_configs WHERE calendar_provider='google_calendar_sandbox' LIMIT 1").first()) return summary;

  const due = await env.DB.prepare(`SELECT workspace_id,visit_id,provider_event_id FROM calendar_sync_outbox o
    WHERE state IN ('QUEUED','UNCERTAIN') AND available_at_ms<=? AND ${optedIn} AND ${noOpenAttempt}
    ORDER BY available_at_ms,workspace_id,visit_id LIMIT ?`).bind(clock(), Math.max(1, Math.min(100, limit))).all<OutboxRow>();
  for (const key of due.results) {
    summary.considered++;
    const eventId = key.provider_event_id ?? await calendarEventId(key.workspace_id, key.visit_id);
    for (let round = 1; round <= maxRounds; round++) {
      const token = crypto.randomUUID();
      const row = await acquire(env, key, eventId, token, clock());
      if (!row) break;
      let outcome: Outcome = 'DELIVERED';
      let code: string | null = null;
      let reconcile = false;
      try {
        await synchronizeOne(env, row, token, transport);
      } catch (error) {
        code = error instanceof CalendarProviderError ? error.code :
          error instanceof Error && error.message === 'INVALID_EVENT_TIME' ? error.message : 'PROVIDER_UNCERTAIN';
        const status = error instanceof CalendarProviderError && code === 'PROVIDER_FAILED' ? error.providerStatus : undefined;
        reconcile = (status === 412 || status === 409) && round < maxRounds;
        const permanent = code === 'INVALID_EVENT_TIME' || (status !== undefined && status >= 400 && status < 500 && ![409, 412, 429].includes(status));
        outcome = permanent ? 'FAILED' : 'UNCERTAIN';
      }
      const now = clock();
      const delay = outcome === 'UNCERTAIN' && !reconcile ? Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(row.attempt_count, 12)) : 0;
      if (!await finish(env, row, token, outcome, code, now, now + delay) || reconcile) continue;
      if (outcome === 'DELIVERED') summary.delivered++;
      else if (outcome === 'FAILED') summary.failed++;
      else summary.uncertain++;
      break;
    }
  }
  return summary;
}
