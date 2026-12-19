import type { Env } from '../../types.ts';
import { authorizeWorkspaceAccess, type AuthenticationService } from '../auth.ts';
import { accessDeniedResponse, authenticationRequiredResponse, validationErrorResponse } from '../problem.ts';
import { ProductionMyobError } from '../../modules/accounting/myob/production.ts';

const roles = new Set(['office_staff','technician','owner_admin']);

async function jsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const length = Number(request.headers.get('Content-Length') ?? 0);
  if (length > 8192) return null;
  const body = await request.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

/** A verified Firebase identity can request access; this creates no CABMS user or membership. */
export async function requestWorkspaceAccess(
  request: Request,
  env: Env,
  authentication: AuthenticationService,
  requestId: string,
): Promise<Response> {
  const denied = (status: number, code: string, detail: string) => Response.json(
    { type: `https://cabms.invalid/problems/${code.toLowerCase()}`, title: code, status, code, detail, request_id: requestId },
    { status, headers: { 'X-Request-Id': requestId, 'Content-Type': 'application/problem+json' } },
  );
  const body = await jsonBody(request);
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get('Authorization') ?? '');
  const token = match?.[1]?.trim();
  if (!body || !token || typeof body.workspace_id !== 'string' || !/^[\w-]{1,128}$/.test(body.workspace_id) ||
      (body.requested_role !== undefined && !['office_staff','technician'].includes(String(body.requested_role)))) {
    return denied(400, 'INVALID_ACCESS_REQUEST', 'A valid Firebase sign-in and workspace are required.');
  }
  try {
    const identity = await authentication.decodeAndValidateToken(token, env);
    if (!identity || !identity.emailVerified || !identity.email?.trim()) {
      return denied(401, 'FIREBASE_IDENTITY_UNVERIFIED', 'A verified Firebase account is required to request access.');
    }
    if (env.FIREBASE_API_KEY) {
      const live = await authentication.checkFirebaseAccountStatus(token, identity.authTime, env.FIREBASE_API_KEY, identity.uid);
      if (!live.valid) return denied(401, 'FIREBASE_ACCOUNT_INACTIVE', 'The Firebase account is inactive or its sign-in has been revoked.');
    } else if (env.ENVIRONMENT === 'production') {
      return denied(503, 'FIREBASE_STATUS_UNAVAILABLE', 'Live Firebase account verification is not configured.');
    }
    const environment = await env.DB.prepare(`SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1`)
      .first<{firebase_project_id:string}>();
    if (!environment || environment.firebase_project_id !== env.FIREBASE_PROJECT_ID || identity.aud !== environment.firebase_project_id) {
      return denied(503, 'IDENTITY_PROJECT_MISMATCH', 'This environment is not ready to accept access requests.');
    }
    const workspace = await env.DB.prepare('SELECT id FROM workspaces WHERE id=?').bind(body.workspace_id).first();
    if (!workspace) return denied(404, 'WORKSPACE_NOT_FOUND', 'The requested workspace is unavailable.');
    const existing = await env.DB.prepare(`SELECT user_id FROM user_identity_mappings
      WHERE provider_id='firebase' AND provider_subject_id=?`).bind(identity.uid).first<{user_id:string}>();
    if (existing) return denied(409, 'IDENTITY_ALREADY_ENROLLED', 'This Firebase identity is already linked to CABMS.');
    const id = `enr_${crypto.randomUUID()}`;
    const result = await env.DB.prepare(`INSERT INTO user_enrollment_requests
      (request_id,firebase_project_id,provider_id,provider_subject_id,email,display_name,workspace_id,requested_role,status,created_at)
      VALUES(?,?,'firebase',?,?,?,?,?,'PENDING',?)`)
      .bind(id, environment.firebase_project_id, identity.uid, identity.email.trim(), identity.name?.trim() || null,
        body.workspace_id, body.requested_role === 'technician' ? 'technician' : 'office_staff', new Date().toISOString()).run();
    if (!result.meta.changes) return denied(409, 'ACCESS_REQUEST_NOT_RECORDED', 'The access request could not be recorded.');
    return Response.json({ request_id: id, status: 'PENDING', business_access: false }, { status: 202, headers: { 'X-Request-Id': requestId } });
  } catch (error) {
    if (error instanceof Error && error.name === 'AuthenticationUnavailable') return denied(503, 'FIREBASE_STATUS_UNAVAILABLE', 'Firebase identity verification is temporarily unavailable.');
    if (String(error).includes('USER_ENROLLMENT_REQUEST_INVALID_OR_DUPLICATE')) return denied(409, 'ACCESS_REQUEST_EXISTS', 'An access request for this identity and workspace already exists.');
    throw error;
  }
}

export async function handleWorkspaceUserManagement(
  request: Request,
  env: Env,
  authentication: AuthenticationService,
  workspaceId: string,
  action: 'list' | 'pending' | 'audit' | 'review' | 'membership-event' | 'technician-profile',
  requestId: string,
  subjectId?: string,
): Promise<Response> {
  const actor = await authentication.authenticateRequest(env.DB, request, env);
  if (!actor) return authenticationRequiredResponse('Staff sign-in is required', requestId);
  const membership = await authorizeWorkspaceAccess(env.DB, workspaceId, actor);
  if (!membership || !['owner_admin','super_admin'].includes(membership.role)) {
    return accessDeniedResponse('Workspace administrator access is required', requestId);
  }
  if (action === 'technician-profile' && request.method === 'POST' && subjectId) {
    if (membership.role !== 'super_admin') {
      return accessDeniedResponse('Only a Super Admin can configure a workspace technician profile', requestId);
    }
    const body = await jsonBody(request);
    const operation = String(body?.operation ?? '');
    const expectedVersion = body?.expected_version;
    if (!body || !['CREATE','UPDATE','REVOKE'].includes(operation) ||
        !Number.isSafeInteger(expectedVersion) || Number(expectedVersion) < 0) {
      return validationErrorResponse('A profile operation and current profile version are required.', [], requestId);
    }
    const target = await env.DB.prepare(`SELECT u.disabled,wm.membership_status
      FROM users u JOIN workspace_memberships wm ON wm.user_id=u.id
      WHERE u.id=? AND wm.workspace_id=?`).bind(subjectId,workspaceId)
      .first<{disabled:number;membership_status:string}>();
    if (!target || target.disabled || target.membership_status !== 'ACTIVE') {
      return validationErrorResponse('The profile target must be an enabled user with active workspace membership.', [], requestId);
    }
    const current = await env.DB.prepare(`SELECT display_name,active,version FROM workspace_technician_profiles
      WHERE workspace_id=? AND user_id=?`).bind(workspaceId,subjectId)
      .first<{display_name:string;active:number;version:number}>();
    const expected = Number(expectedVersion);
    if ((current?.version ?? 0) !== expected) {
      return Response.json({code:'TECHNICIAN_PROFILE_VERSION_CONFLICT',current_version:current?.version ?? 0},
        {status:409,headers:{'X-Request-Id':requestId}});
    }
    if (operation === 'CREATE' && current) {
      return Response.json({code:'TECHNICIAN_PROFILE_ALREADY_EXISTS',current_version:current.version},
        {status:409,headers:{'X-Request-Id':requestId}});
    }
    if (operation !== 'CREATE' && !current) {
      return Response.json({code:'TECHNICIAN_PROFILE_NOT_FOUND'}, {status:404,headers:{'X-Request-Id':requestId}});
    }
    if (operation === 'REVOKE') {
      const settings = await env.DB.prepare(`SELECT default_technician_user_id FROM workspace_settings WHERE workspace_id=?`)
        .bind(workspaceId).first<{default_technician_user_id:string|null}>();
      if (settings?.default_technician_user_id === subjectId) {
        return Response.json({code:'CLEAR_DEFAULT_BEFORE_REVOKE'}, {status:409,headers:{'X-Request-Id':requestId}});
      }
    }
    const displayName = operation === 'REVOKE' ? current!.display_name :
      (typeof body.display_name === 'string' ? body.display_name.trim() : '');
    if (operation !== 'REVOKE' && (!displayName || displayName.length > 100)) {
      return validationErrorResponse('Enter a profile-local display name of 1–100 characters.', [
        {pointer:'/display_name',code:'INVALID_DISPLAY_NAME',message:'Display name must contain 1–100 characters.'},
      ], requestId);
    }
    const now = new Date().toISOString();
    const nextVersion = expected + 1;
    const eventId = `tpe_${crypto.randomUUID()}`;
    const nextActive = operation === 'REVOKE' ? 0 : 1;
    const revokeDefaultGuard = operation === 'REVOKE'
      ? ` AND NOT EXISTS (
          SELECT 1 FROM workspace_settings s
          WHERE s.workspace_id=? AND s.default_technician_user_id=?
        )`
      : '';
    const mutate = operation === 'CREATE'
      ? env.DB.prepare(`INSERT INTO workspace_technician_profiles
          (workspace_id,user_id,display_name,active,version,created_by,updated_by,created_at,updated_at)
          SELECT ?,?,?,1,1,?,?,?,? WHERE EXISTS (
            SELECT 1 FROM users u JOIN workspace_memberships wm ON wm.user_id=u.id
            WHERE u.id=? AND u.disabled=0 AND wm.workspace_id=? AND wm.membership_status='ACTIVE'
          )`)
          .bind(workspaceId,subjectId,displayName,actor.userId,actor.userId,now,now,subjectId,workspaceId)
      : env.DB.prepare(`UPDATE workspace_technician_profiles SET
          display_name=?,active=?,version=version+1,updated_by=?,updated_at=?
          WHERE workspace_id=? AND user_id=? AND version=? AND EXISTS (
            SELECT 1 FROM users u JOIN workspace_memberships wm ON wm.user_id=u.id
            WHERE u.id=workspace_technician_profiles.user_id AND u.disabled=0 AND wm.workspace_id=? AND wm.membership_status='ACTIVE'
          )${revokeDefaultGuard}`)
          .bind(displayName,nextActive,actor.userId,now,workspaceId,subjectId,expected,workspaceId,
            ...(revokeDefaultGuard ? [workspaceId,subjectId] : []));
    const audit = env.DB.prepare(`INSERT INTO workspace_technician_profile_events
      (event_id,request_id,workspace_id,user_id,actor_user_id,operation,previous_display_name,new_display_name,
       previous_active,new_active,version,occurred_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,? FROM workspace_technician_profiles
      WHERE workspace_id=? AND user_id=? AND version=? AND updated_by=?`)
      .bind(eventId,requestId,workspaceId,subjectId,actor.userId,operation,current?.display_name ?? null,displayName,
        current?.active ?? null,nextActive,nextVersion,now,workspaceId,subjectId,nextVersion,actor.userId);
    try {
      const results = await env.DB.batch([mutate,audit]);
      if ((results[0]?.meta?.changes ?? 0) !== 1 || (results[1]?.meta?.changes ?? 0) !== 1) {
        if (operation === 'REVOKE' && (await env.DB.prepare(`SELECT 1 AS selected FROM workspace_settings
            WHERE workspace_id=? AND default_technician_user_id=?`).bind(workspaceId,subjectId).first())) {
          return Response.json({code:'CLEAR_DEFAULT_BEFORE_REVOKE'}, {status:409,headers:{'X-Request-Id':requestId}});
        }
        return Response.json({code:'TECHNICIAN_PROFILE_VERSION_CONFLICT'}, {status:409,headers:{'X-Request-Id':requestId}});
      }
    } catch (error) {
      if (String(error).includes('TECHNICIAN_PROFILE')) {
        return Response.json({code:'TECHNICIAN_PROFILE_VERSION_CONFLICT'}, {status:409,headers:{'X-Request-Id':requestId}});
      }
      throw error;
    }
    return Response.json({user_id:subjectId,workspace_id:workspaceId,display_name:displayName,active:nextActive===1,version:nextVersion,event_id:eventId},
      {headers:{'X-Request-Id':requestId}});
  }
  if (action === 'list' && request.method === 'GET') {
    const rows = await env.DB.prepare(`SELECT u.id AS user_id,u.email,u.display_name,u.disabled,wm.role,wm.membership_status,
        wm.membership_status_updated_at,tp.display_name AS technician_display_name,tp.active AS technician_profile_active,
        tp.version AS technician_profile_version,
        CASE WHEN u.disabled=0 AND wm.membership_status='ACTIVE' AND (wm.role='technician' OR tp.active=1) THEN 1 ELSE 0 END AS technician_eligible
      FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id
      LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id=wm.workspace_id AND tp.user_id=wm.user_id
      WHERE wm.workspace_id=? ORDER BY u.display_name,u.email,u.id`).bind(workspaceId).all();
    return Response.json({ members: rows.results }, { headers: { 'X-Request-Id': requestId } });
  }
  if (action === 'pending' && request.method === 'GET') {
    const rows = await env.DB.prepare(`SELECT request_id,email,display_name,requested_role,created_at
      FROM user_enrollment_requests WHERE workspace_id=? AND status='PENDING' ORDER BY created_at,request_id`)
      .bind(workspaceId).all();
    return Response.json({ requests: rows.results }, { headers: { 'X-Request-Id': requestId } });
  }
  if (action === 'audit' && request.method === 'GET') {
    const rows = await env.DB.prepare(`SELECT event_id,event_type,actor_user_id,target_user_id,target_email,
        target_firebase_project_id,workspace_id,old_role,new_role,new_status,occurred_at
      FROM user_management_audit_events WHERE workspace_id=? ORDER BY occurred_at DESC,event_id DESC LIMIT 100`)
      .bind(workspaceId).all();
    return Response.json({ events: rows.results }, { headers: { 'X-Request-Id': requestId } });
  }
  if (action === 'review' && request.method === 'POST' && subjectId) {
    const body = await jsonBody(request);
    if (!body || !['approve','reject'].includes(String(body.decision))) {
      return validationErrorResponse('Choose approve or reject.', [], requestId);
    }
    const pending = await env.DB.prepare(`SELECT * FROM user_enrollment_requests
      WHERE request_id=? AND workspace_id=? AND status='PENDING'`).bind(subjectId,workspaceId).first<Record<string,unknown>>();
    if (!pending) return Response.json({ code:'REQUEST_NOT_FOUND_OR_REVIEWED' }, { status:404, headers:{'X-Request-Id':requestId} });
    if (String(pending.provider_subject_id) === actor.providerSubjectId) {
      return accessDeniedResponse('A requester cannot approve their own access', requestId);
    }
    const now = new Date().toISOString();
    if (body.decision === 'reject') {
      await env.DB.prepare(`UPDATE user_enrollment_requests SET status='REJECTED',reviewed_by=?,reviewed_at=?,approved_workspace_id=?
        WHERE request_id=? AND status='PENDING'`).bind(actor.userId,now,workspaceId,subjectId).run();
      return Response.json({ request_id:subjectId,status:'REJECTED' }, { headers:{'X-Request-Id':requestId} });
    }
    const role = typeof body.role === 'string' && roles.has(body.role) ? body.role : String(pending.requested_role);
    if (role === 'owner_admin' && membership.role !== 'super_admin') {
      return accessDeniedResponse('Only a Super Admin can grant Owner Admin access', requestId);
    }
    const email = String(pending.email);
    const uid = String(pending.provider_subject_id);
    const existingByEmail = await env.DB.prepare('SELECT id,email,disabled FROM users WHERE lower(email)=lower(?)').bind(email)
      .first<{id:string;email:string;disabled:number}>();
    const existingMapping = await env.DB.prepare(`SELECT user_id FROM user_identity_mappings WHERE provider_id='firebase' AND provider_subject_id=?`)
      .bind(uid).first<{user_id:string}>();
    let userId: string;
    const statements = [] as ReturnType<typeof env.DB.prepare>[];
    if (existingByEmail) {
      if (existingByEmail.disabled || (body.link_existing_user !== true) ||
          (existingMapping && existingMapping.user_id !== existingByEmail.id)) {
        return accessDeniedResponse('Linking an existing account requires explicit owner review and an unused verified Firebase UID', requestId);
      }
      const privileged = await env.DB.prepare(`SELECT 1 AS found FROM workspace_memberships
        WHERE user_id=? AND role IN ('owner_admin','super_admin')`).bind(existingByEmail.id).first();
      if (privileged) return accessDeniedResponse('Privileged identities cannot be linked through ordinary enrollment',requestId);
      userId = existingByEmail.id;
    } else {
      if (existingMapping) return Response.json({code:'IDENTITY_ALREADY_ENROLLED'},{status:409,headers:{'X-Request-Id':requestId}});
      userId = `usr_${crypto.randomUUID()}`;
      statements.push(env.DB.prepare(`INSERT INTO users(id,email,display_name,created_at,updated_at,disabled)
        VALUES(?,?,?,?,?,0)`).bind(userId,email,String(pending.display_name ?? ''),now,now));
    }
    if (!existingMapping) statements.push(env.DB.prepare(`INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at,firebase_project_id)
      VALUES(?,?,'firebase',?,?,?)`).bind(`map_${crypto.randomUUID()}`,userId,uid,now,String(pending.firebase_project_id)));
    const duplicateMembership = await env.DB.prepare('SELECT 1 FROM workspace_memberships WHERE workspace_id=? AND user_id=?')
      .bind(workspaceId,userId).first();
    if (duplicateMembership) return Response.json({code:'MEMBERSHIP_ALREADY_EXISTS'},{status:409,headers:{'X-Request-Id':requestId}});
    statements.push(env.DB.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status)
      VALUES(?,?,?,?,?,?,'ACTIVE')`).bind(`mem_${crypto.randomUUID()}`,workspaceId,userId,role,now,now));
    if (role === 'owner_admin') statements.push(env.DB.prepare(`INSERT INTO privileged_identity_approvals
      (id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by)
      VALUES(?,?,'firebase',?,?,'owner_admin',?,?)`).bind(`appr_${crypto.randomUUID()}`,userId,uid,workspaceId,now,actor.userId));
    statements.push(env.DB.prepare(`UPDATE user_enrollment_requests SET status='APPROVED',target_user_id=?,approved_role=?,
        approved_workspace_id=?,reviewed_by=?,reviewed_at=? WHERE request_id=? AND workspace_id=? AND status='PENDING'`)
      .bind(userId,role,workspaceId,actor.userId,now,subjectId,workspaceId));
    try {
      const results = await env.DB.batch(statements);
      if (results.some(result => !result.success)) throw new Error('ENROLLMENT_BATCH_FAILED');
    } catch (error) {
      if (String(error).includes('USER_ENROLLMENT_REVIEW_INVALID') || String(error).includes('USER_MANAGEMENT_AUDIT')) {
        return Response.json({code:'ENROLLMENT_REVIEW_CONFLICT'},{status:409,headers:{'X-Request-Id':requestId}});
      }
      throw error;
    }
    return Response.json({ request_id:subjectId,user_id:userId,workspace_id:workspaceId,role,status:'APPROVED' }, { headers:{'X-Request-Id':requestId} });
  }
  if (action === 'membership-event' && request.method === 'POST' && subjectId) {
    if (subjectId === actor.userId) return accessDeniedResponse('You cannot change your own role or membership status',requestId);
    const body = await jsonBody(request);
    if (body && ['ACCOUNT_SUSPEND','ACCOUNT_ACTIVATE'].includes(String(body.operation))) {
      if (membership.role !== 'super_admin') return accessDeniedResponse('Only a protected Super Admin can suspend or reactivate an account globally',requestId);
      const target = await env.DB.prepare(`SELECT u.disabled,
        EXISTS(SELECT 1 FROM g01_protected_firebase_admins p WHERE p.user_id=u.id) AS protected
        FROM users u WHERE u.id=?`).bind(subjectId).first<{disabled:number;protected:number}>();
      if (!target || target.protected) return accessDeniedResponse('Protected identities cannot be changed through ordinary account management',requestId);
      const activate = body.operation === 'ACCOUNT_ACTIVATE';
      const expected = activate ? 1 : 0;
      if (target.disabled !== expected || body.expected_disabled !== expected) {
        return Response.json({code:'ACCOUNT_STATE_CONFLICT'},{status:409,headers:{'X-Request-Id':requestId}});
      }
      const eventId=`uae_${crypto.randomUUID()}`;
      try {
        await env.DB.prepare(`INSERT INTO user_account_events(event_id,workspace_id,user_id,actor_user_id,operation,
          expected_disabled,next_disabled,occurred_at) VALUES(?,?,?,?,?,?,?,?)`)
          .bind(eventId,workspaceId,subjectId,actor.userId,activate?'ACTIVATE':'SUSPEND',expected,activate?0:1,new Date().toISOString()).run();
      } catch (error) {
        if (String(error).includes('USER_ACCOUNT_CHANGE') || String(error).includes('USER_ACCOUNT_EVENT')) {
          return Response.json({code:'ACCOUNT_STATE_CONFLICT'},{status:409,headers:{'X-Request-Id':requestId}});
        }
        throw error;
      }
      return Response.json({event_id:eventId,user_id:subjectId,account_status:activate?'ACTIVE':'SUSPENDED'},
        {headers:{'X-Request-Id':requestId}});
    }
    if (!body || !['ROLE_CHANGE','SUSPEND','REACTIVATE','REVOKE'].includes(String(body.operation)) ||
        !['owner_admin','office_staff','technician'].includes(String(body.expected_role)) ||
        !['owner_admin','office_staff','technician'].includes(String(body.next_role)) ||
        !['ACTIVE','SUSPENDED','REVOKED'].includes(String(body.expected_status)) ||
        !['ACTIVE','SUSPENDED','REVOKED'].includes(String(body.next_status))) {
      return validationErrorResponse('The membership change is invalid.', [], requestId);
    }
    if (membership.role !== 'super_admin' && body.next_role === 'owner_admin') {
      return accessDeniedResponse('Only a Super Admin can grant Owner Admin access', requestId);
    }
    if (membership.role !== 'super_admin' && body.expected_role === 'owner_admin') {
      return accessDeniedResponse('Only a Super Admin can change an Owner Admin membership', requestId);
    }
    const eventId=`ume_${crypto.randomUUID()}`;
    try {
      await env.DB.prepare(`INSERT INTO user_admin_membership_events(event_id,workspace_id,user_id,actor_user_id,operation,
        expected_role,next_role,expected_status,next_status,occurred_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .bind(eventId,workspaceId,subjectId,actor.userId,body.operation,body.expected_role,body.next_role,
          body.expected_status,body.next_status,new Date().toISOString()).run();
    } catch (error) {
      if (String(error).includes('USER_MEMBERSHIP_CHANGE')) return Response.json({code:'MEMBERSHIP_CHANGE_CONFLICT'},{status:409,headers:{'X-Request-Id':requestId}});
      throw error;
    }
    return Response.json({event_id:eventId,user_id:subjectId,role:body.next_role,status:body.next_status},{headers:{'X-Request-Id':requestId}});
  }
  return new Response('Method Not Allowed',{status:405,headers:{'X-Request-Id':requestId}});
}
