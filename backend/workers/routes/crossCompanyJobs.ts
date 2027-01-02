import type { Env } from '../../types.ts';
import { authorizeWorkspaceAccess, type AuthenticationService } from '../auth.ts';
import { approvedMembership } from '../privilegedApproval.ts';

type Action = 'add' | 'reactivate' | 'revoke';
type ParticipationReceipt = {
  primary_workspace_id: string; job_id: string; participant_workspace_id: string;
  state: 'ACTIVE' | 'REVOKED'; version: number; operation_id: string;
};

const keyPattern = /^[A-Za-z0-9_-]{1,128}$/;
const adminRoles = ['owner_admin', 'super_admin'] as const;
const noStore = { 'Cache-Control': 'no-store' };
const problem = (status: number, code: string, requestId: string) => Response.json({ error: code }, {
  status, headers: { ...noStore, 'X-Request-Id': requestId },
});
const receiptResponse = (value: ParticipationReceipt, requestId: string, status = 200) => Response.json(value, {
  status, headers: { ...noStore, 'X-Request-Id': requestId, ETag: `"${value.version}"` },
});
const digest = async (value: unknown) => {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
};
const safeReceipt = (row: ParticipationReceipt & { fingerprint: string }) => ({
  primary_workspace_id: row.primary_workspace_id, job_id: row.job_id,
  participant_workspace_id: row.participant_workspace_id, state: row.state,
  version: row.version, operation_id: row.operation_id,
});

/**
 * Handles one canonical job participation command. `primaryWorkspaceId` is a
 * locator, not authority: both it and participant workspace are checked against
 * the stored job and the actor's current authenticated memberships in SQL.
 */
export async function handleCrossCompanyJobParticipation(
  request: Request, env: Env, actingWorkspaceId: string, primaryWorkspaceId: string,
  jobId: string, participantWorkspaceId: string, action: Action, requestId: string,
  authentication: AuthenticationService,
): Promise<Response> {
  if (!['add', 'reactivate', 'revoke'].includes(action)) return problem(404, 'RESOURCE_NOT_FOUND', requestId);
  if (![actingWorkspaceId, primaryWorkspaceId, jobId, participantWorkspaceId].every((v) => keyPattern.test(v)) ||
      primaryWorkspaceId === participantWorkspaceId ||
      (actingWorkspaceId !== primaryWorkspaceId && actingWorkspaceId !== participantWorkspaceId)) {
    return problem(404, 'RESOURCE_NOT_FOUND', requestId);
  }
  if (request.method !== 'POST') return problem(405, 'METHOD_NOT_ALLOWED', requestId);
  const auth = await authentication.authenticateRequest(env.DB, request, env);
  if (!auth) return problem(401, 'AUTHENTICATION_REQUIRED', requestId);
  const actingMembership = await authorizeWorkspaceAccess(env.DB, actingWorkspaceId, auth);
  if (!actingMembership || !adminRoles.includes(actingMembership.role as typeof adminRoles[number])) {
    return problem(404, 'RESOURCE_NOT_FOUND', requestId);
  }
  const idempotencyKey = request.headers.get('Idempotency-Key') ?? '';
  const ifMatch = /^"(0|[1-9][0-9]*)"$/.exec(request.headers.get('If-Match') ?? '');
  if (!keyPattern.test(idempotencyKey) || !ifMatch) return problem(428, 'PRECONDITION_REQUIRED', requestId);
  const expectedVersion = Number(ifMatch[1]);
  if (!Number.isSafeInteger(expectedVersion)) return problem(400, 'INVALID_FIELD', requestId);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 0) {
    return problem(400, 'INVALID_FIELD', requestId);
  }
  const fingerprint = await digest([action.toUpperCase(), actingWorkspaceId, primaryWorkspaceId,
    jobId, participantWorkspaceId, auth.userId, expectedVersion]);
  const actionSql = action.toUpperCase() as 'ADD' | 'REACTIVATE' | 'REVOKE';
  const state = actionSql === 'REVOKE' ? 'REVOKED' : 'ACTIVE';
  // These aliases intentionally bind the same authenticated user and Firebase
  // subject in both businesses. A super_admin still needs current approval in
  // each workspace membership; role alone is never a cross-workspace grant.
  // No global super-admin authority is asserted here: the protected approval
  // model is membership-scoped, and any separate global authority remains unresolved.
  const membershipGuard = `EXISTS (
    SELECT 1 FROM workspace_memberships wm_a
    JOIN users u_a ON u_a.id=wm_a.user_id AND u_a.disabled=0
    JOIN user_identity_mappings im_a ON im_a.user_id=u_a.id AND im_a.provider_id='firebase'
    WHERE wm_a.workspace_id=? AND wm_a.user_id=? AND im_a.provider_subject_id=?
      AND wm_a.role IN ('owner_admin','super_admin') AND ${approvedMembership.replaceAll('wm.', 'wm_a.').replaceAll('im.', 'im_a.')}
  )`;
  const bothMemberships = `${membershipGuard} AND ${membershipGuard}`;
  // Revocation also changes shared access for both businesses, so it requires
  // the same dual-workspace authority as activation/reactivation.
  const authGuard = bothMemberships;
  const authBindings = [primaryWorkspaceId, auth.userId, auth.providerSubjectId,
    participantWorkspaceId, auth.userId, auth.providerSubjectId];
  const existing = await env.DB.prepare(`SELECT primary_workspace_id,job_id,participant_workspace_id,state,
      share_version AS version,operation_id,fingerprint
    FROM cross_company_commands WHERE actor_workspace_id=? AND actor_user_id=? AND idempotency_key=?
      AND ${authGuard}`)
    .bind(actingWorkspaceId, auth.userId, idempotencyKey, ...authBindings)
    .first<ParticipationReceipt & { fingerprint: string }>();
  if (existing) return existing.fingerprint === fingerprint
    ? receiptResponse(safeReceipt(existing), requestId)
    : problem(409, 'IDEMPOTENCY_KEY_REUSED', requestId);

  const now = Date.now();
  try {
    const inserted = await env.DB.prepare(`INSERT INTO cross_company_commands
        (operation_id,actor_workspace_id,actor_user_id,idempotency_key,primary_workspace_id,job_id,
         participant_workspace_id,action,expected_version,share_version,state,fingerprint,occurred_at_ms)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?
      WHERE EXISTS(SELECT 1 FROM compliance_jobs j WHERE j.workspace_id=? AND j.id=?)
        AND ${authGuard}
      RETURNING primary_workspace_id,job_id,participant_workspace_id,state,share_version AS version,operation_id,fingerprint`)
      .bind(crypto.randomUUID(), actingWorkspaceId, auth.userId, idempotencyKey, primaryWorkspaceId, jobId,
        participantWorkspaceId, actionSql, expectedVersion, expectedVersion + 1, state, fingerprint, now,
        primaryWorkspaceId, jobId, ...authBindings)
      .first<ParticipationReceipt & { fingerprint: string }>();
    if (!inserted) return problem(409, 'VERSION_OR_AUTHORIZATION_CONFLICT', requestId);
    return receiptResponse(safeReceipt(inserted), requestId, 201);
  } catch {
    // A competing command may have committed this idempotency key. Reconcile
    // from the immutable receipt; never treat a zero-row guarded write as success.
    const reconciled = await env.DB.prepare(`SELECT primary_workspace_id,job_id,participant_workspace_id,state,
        share_version AS version,operation_id,fingerprint
      FROM cross_company_commands WHERE actor_workspace_id=? AND actor_user_id=? AND idempotency_key=?
        AND ${authGuard}`)
      .bind(actingWorkspaceId, auth.userId, idempotencyKey, ...authBindings)
      .first<ParticipationReceipt & { fingerprint: string }>();
    if (reconciled) return reconciled.fingerprint === fingerprint
      ? receiptResponse(safeReceipt(reconciled), requestId)
      : problem(409, 'IDEMPOTENCY_KEY_REUSED', requestId);
    return problem(409, 'VERSION_OR_AUTHORIZATION_CONFLICT', requestId);
  }
}
