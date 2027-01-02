import type { D1Database } from '../../db/d1.ts';
import { approvedMembership } from '../../workers/privilegedApproval.ts';

export type IntegrationProvider = 'google_calendar' | 'gmail';
export type MappingKind = 'calendar_target' | 'sender_identity';
export interface IntegrationMapping {
  workspace_id: string;
  provider: IntegrationProvider;
  mapping_kind: MappingKind;
  provider_resource_id: string;
  display_label: string | null;
  connection_id: string;
  enabled: boolean;
  connection_state: 'ACTIVE'|'REAUTH_REQUIRED'|'DISCONNECTED';
  provider_operation_status: 'IN_FLIGHT_OR_UNCERTAIN'|'NONE';
  provider_operation_id: string | null;
  provider_operation_claimed_at_ms: number | null;
  version: number;
  updated_at_ms: number;
}
export interface IntegrationConnection {
  connection_id: string; provider: 'google_calendar'|'gmail'|'smtp';
  display_label: string|null; authorized_workspace_id:string; state: 'ACTIVE'|'REAUTH_REQUIRED'|'DISCONNECTED'; revision: number;
  created_at_ms: number; updated_at_ms: number;
  provider_operation_status: 'IN_FLIGHT_OR_UNCERTAIN'|'NONE';
  provider_operation_id: string|null;
  provider_operation_claimed_at_ms: number|null;
}

export async function listIntegrationConnections(db: D1Database, input:{workspaceId:string;actorUserId:string;actorSubjectId:string}): Promise<IntegrationConnection[]> {
  const selectedActor = `EXISTS (SELECT 1 FROM workspace_memberships wm
    JOIN users u ON u.id=wm.user_id AND u.disabled=0
    JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
    WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=?
      AND wm.role='super_admin' AND ${approvedMembership})`;
  const rows = await db.prepare(`SELECT c.connection_id,c.provider,c.display_label,c.authorized_workspace_id,c.state,c.revision,c.created_at_ms,c.updated_at_ms,
      p.operation_id AS provider_operation_id,p.claimed_at_ms AS provider_operation_claimed_at_ms,
      CASE WHEN p.operation_id IS NOT NULL THEN 'IN_FLIGHT_OR_UNCERTAIN' ELSE 'NONE' END AS provider_operation_status
    FROM integration_connections c LEFT JOIN integration_provider_operation_claims p ON p.connection_id=c.connection_id
    WHERE ${selectedActor} AND (c.authorized_workspace_id=? OR EXISTS (
      SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
      JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
      WHERE wm.workspace_id=c.authorized_workspace_id AND wm.user_id=? AND im.provider_subject_id=?
        AND wm.role='super_admin' AND ${approvedMembership}))
    ORDER BY c.provider,c.created_at_ms DESC`).bind(input.workspaceId,input.actorUserId,input.actorSubjectId,input.workspaceId,input.actorUserId,input.actorSubjectId).all<IntegrationConnection>();
  return rows.results || [];
}

export async function createIntegrationConnection(db: D1Database, input: {
  connectionId:string; provider:'google_calendar'|'gmail'|'smtp'; label:string|null; workspaceId:string; actorUserId:string;
  actorSubjectId:string; nowMs:number;
}): Promise<boolean> {
  const guard = `EXISTS (SELECT 1 FROM workspace_memberships wm
    JOIN users u ON u.id=wm.user_id AND u.disabled=0
    JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
    WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role='super_admin' AND ${approvedMembership})`;
  const result = await db.prepare(`INSERT INTO integration_connections
    (connection_id,provider,display_label,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
    SELECT ?,?,?,'REAUTH_REQUIRED',1,?,?,?,?,? WHERE ${guard} RETURNING connection_id`)
    .bind(input.connectionId,input.provider,input.label,input.nowMs,input.nowMs,input.workspaceId,input.actorUserId,input.actorUserId,
      input.workspaceId,input.actorUserId,input.actorSubjectId).first<{connection_id:string}>();
  return result?.connection_id === input.connectionId;
}

/** Read non-secret connection status only within the authorized workspace. */
export async function getIntegrationConnectionStatus(db: D1Database, connectionId:string, workspaceId:string): Promise<IntegrationConnection|null> {
  return db.prepare(`SELECT c.connection_id,c.provider,c.display_label,c.authorized_workspace_id,c.state,c.revision,c.created_at_ms,c.updated_at_ms,
      p.operation_id AS provider_operation_id,p.claimed_at_ms AS provider_operation_claimed_at_ms,
      CASE WHEN p.operation_id IS NOT NULL THEN 'IN_FLIGHT_OR_UNCERTAIN' ELSE 'NONE' END AS provider_operation_status
    FROM integration_connections c LEFT JOIN integration_provider_operation_claims p ON p.connection_id=c.connection_id
    WHERE c.connection_id=? AND c.authorized_workspace_id=?`)
    .bind(connectionId,workspaceId).first<IntegrationConnection>();
}

/** State-only disconnect. Encrypted history is intentionally retained; no secret is returned. */
export async function disconnectIntegrationConnection(db:D1Database,input:{connectionId:string;workspaceId:string;actorUserId:string;actorSubjectId:string;nowMs:number}):Promise<boolean> {
  const guard=`EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
    JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
    WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role='super_admin' AND ${approvedMembership})`;
  const result=await db.prepare(`UPDATE integration_connections SET state='DISCONNECTED',revision=revision+1,updated_at_ms=?,updated_by_user_id=?
    WHERE connection_id=? AND authorized_workspace_id=? AND state<>'DISCONNECTED' AND ${guard} RETURNING connection_id`)
    .bind(input.nowMs,input.actorUserId,input.connectionId,input.workspaceId,input.workspaceId,input.actorUserId,input.actorSubjectId).first<{connection_id:string}>();
  return result?.connection_id===input.connectionId;
}

/** Reconnect requires a fresh OAuth consent; it never reactivates old credentials. */
export async function prepareIntegrationReconnect(db:D1Database,input:{connectionId:string;workspaceId:string;actorUserId:string;actorSubjectId:string;nowMs:number;keyId?:string;retiredEnvelope?:string;requestId:string}):Promise<boolean> {
  const guard=`EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
    JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
    WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role='super_admin' AND ${approvedMembership})`;
  const prior=await db.prepare(`SELECT revision FROM integration_credentials WHERE connection_id=? AND purpose='oauth-token'`).bind(input.connectionId).first<{revision:number}>();
  if(prior&&(!input.keyId||!input.retiredEnvelope))return false;
  const retire=prior?db.prepare(`UPDATE integration_credentials SET revision=revision+1,key_id=?,envelope=?,request_id=?,updated_at_ms=?,updated_by_user_id=?
    WHERE connection_id=? AND purpose='oauth-token' AND revision=? AND ${guard}
      AND EXISTS(SELECT 1 FROM integration_connections c WHERE c.connection_id=? AND c.authorized_workspace_id=? AND c.state='DISCONNECTED') RETURNING connection_id`)
    .bind(input.keyId,input.retiredEnvelope,input.requestId,input.nowMs,input.actorUserId,input.connectionId,prior.revision,input.workspaceId,input.actorUserId,input.actorSubjectId,input.connectionId,input.workspaceId):null;
  const reconnect=!prior?db.prepare(`UPDATE integration_connections SET state='REAUTH_REQUIRED',provider_account_id=NULL,revision=revision+1,updated_at_ms=?,updated_by_user_id=?
    WHERE connection_id=? AND authorized_workspace_id=? AND state='DISCONNECTED' AND ${guard}
      AND NOT EXISTS (SELECT 1 FROM integration_credentials c WHERE c.connection_id=? AND c.purpose='oauth-token') RETURNING connection_id`)
    .bind(input.nowMs,input.actorUserId,input.connectionId,input.workspaceId,input.workspaceId,input.actorUserId,input.actorSubjectId,input.connectionId):null;
  try{if(prior){const result=await retire!.first<{connection_id:string}>();return result?.connection_id===input.connectionId;}
    return (await reconnect!.first<{connection_id:string}>())?.connection_id===input.connectionId;}catch{return false;}
}

export async function saveEncryptedCredential(db: D1Database, input: {
  connectionId:string; provider:'google_calendar'|'gmail'|'smtp'; purpose:'oauth-token'|'api-key'|'refresh-token'; revision:number; keyId:string;
  envelope:string; requestId:string; actorUserId:string; actorSubjectId:string; workspaceId:string; nowMs:number;
}): Promise<boolean> {
  const guard = `EXISTS (SELECT 1 FROM workspace_memberships wm
    JOIN users u ON u.id=wm.user_id AND u.disabled=0
    JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
    WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role='super_admin' AND ${approvedMembership})`;
  const result = await db.prepare(`INSERT INTO integration_credentials
      (connection_id,purpose,revision,key_id,envelope,request_id,created_at_ms,updated_at_ms,updated_by_user_id)
    SELECT ?,?,?,?,?,?,?,?,? WHERE ${guard}
      AND EXISTS (SELECT 1 FROM integration_connections c WHERE c.connection_id=? AND c.authorized_workspace_id=? AND c.provider=? AND c.state<>'DISCONNECTED')
      AND (?=1 OR EXISTS (SELECT 1 FROM integration_credentials current_credential WHERE current_credential.connection_id=? AND current_credential.purpose=? AND current_credential.revision=?))
    ON CONFLICT(connection_id,purpose) DO UPDATE SET revision=excluded.revision,key_id=excluded.key_id,
      envelope=excluded.envelope,request_id=excluded.request_id,updated_at_ms=excluded.updated_at_ms,
      updated_by_user_id=excluded.updated_by_user_id
    WHERE integration_credentials.revision=? AND ${guard} RETURNING connection_id`)
    .bind(input.connectionId,input.purpose,input.revision,input.keyId,input.envelope,input.requestId,input.nowMs,input.nowMs,input.actorUserId,
      input.workspaceId,input.actorUserId,input.actorSubjectId,input.connectionId,input.workspaceId,input.provider,input.revision,
      input.connectionId,input.purpose,input.revision-1,input.revision-1,
      input.workspaceId,input.actorUserId,input.actorSubjectId).first<{connection_id:string}>();
  return result?.connection_id === input.connectionId;
}

/** One D1 statement returns availability and any mappings from the same read snapshot. */
export async function readIntegrationMappings(db: D1Database, input: {workspaceId:string;actorUserId:string;actorSubjectId:string}): Promise<{
  authorityAvailable:boolean; mappings:IntegrationMapping[];
}> {
  type ReadRow={authority_available:number;workspace_id:string|null;provider:IntegrationProvider|null;mapping_kind:MappingKind|null;
    provider_resource_id:string|null;display_label:string|null;connection_id:string|null;enabled:number|null;version:number|null;
    updated_at_ms:number|null;connection_state:IntegrationMapping['connection_state']|null;
    provider_operation_status:IntegrationMapping['provider_operation_status']|null;provider_operation_id:string|null;
    provider_operation_claimed_at_ms:number|null};
  const rows=await db.prepare(`
    WITH target_authority AS (SELECT EXISTS(SELECT 1 FROM workspace_memberships wm
      JOIN users u ON u.id=wm.user_id AND u.disabled=0
      JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
      WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=?
        AND wm.role='super_admin' AND ${approvedMembership}) AS allowed),
    owner_authority AS (SELECT NOT EXISTS(SELECT 1 FROM integration_workspace_mappings m
      JOIN integration_connections c ON c.connection_id=m.connection_id AND c.provider=m.provider
      WHERE m.workspace_id=? AND NOT EXISTS(
        SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
        JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
        WHERE wm.workspace_id=c.authorized_workspace_id AND wm.user_id=? AND im.provider_subject_id=?
          AND wm.role='super_admin' AND ${approvedMembership})) AS allowed),
    access AS (SELECT target_authority.allowed AND owner_authority.allowed AS authority_available
      FROM target_authority CROSS JOIN owner_authority)
    SELECT access.authority_available,
      m.workspace_id,m.provider,m.mapping_kind,m.provider_resource_id,m.display_label,
      m.connection_id,m.enabled,m.version,m.updated_at_ms,
      CASE WHEN p.operation_id IS NOT NULL AND c.state='ACTIVE' THEN 'REAUTH_REQUIRED' ELSE c.state END AS connection_state,
      CASE WHEN p.operation_id IS NOT NULL THEN 'IN_FLIGHT_OR_UNCERTAIN' ELSE 'NONE' END AS provider_operation_status,
      p.operation_id AS provider_operation_id,p.claimed_at_ms AS provider_operation_claimed_at_ms
    FROM access LEFT JOIN integration_workspace_mappings m
      ON access.authority_available=1 AND m.workspace_id=?
    LEFT JOIN integration_connections c ON c.connection_id=m.connection_id AND c.provider=m.provider
    LEFT JOIN integration_provider_operation_claims p ON p.connection_id=c.connection_id
    ORDER BY m.provider,m.mapping_kind
  `).bind(input.workspaceId,input.actorUserId,input.actorSubjectId,input.workspaceId,input.actorUserId,input.actorSubjectId,input.workspaceId).all<ReadRow>();
  const first=rows.results?.[0];
  const authorityAvailable=first?.authority_available===1;
  const mappings=authorityAvailable?(rows.results??[]).filter(row=>row.workspace_id!==null).map(row=>({
    workspace_id:row.workspace_id!,provider:row.provider!,mapping_kind:row.mapping_kind!,
    provider_resource_id:row.provider_resource_id!,display_label:row.display_label,connection_id:row.connection_id!,
    enabled:row.enabled===1,version:row.version!,updated_at_ms:row.updated_at_ms!,
    connection_state:row.connection_state!,provider_operation_status:row.provider_operation_status!,
    provider_operation_id:row.provider_operation_id,provider_operation_claimed_at_ms:row.provider_operation_claimed_at_ms,
  })):[];
  return {authorityAvailable,mappings};
}

/** Compatibility read API; callers receive only authorized rows from the same guarded snapshot. */
export async function listIntegrationMappings(db:D1Database,input:{workspaceId:string;actorUserId:string;actorSubjectId:string}):Promise<IntegrationMapping[]> {
  return (await readIntegrationMappings(db,input)).mappings;
}

/** Current protected Super Admin authority in the destination workspace. */
export async function hasIntegrationMappingTargetAuthority(db:D1Database,input:{workspaceId:string;actorUserId:string;actorSubjectId:string}):Promise<boolean>{
  const result=await db.prepare(`SELECT EXISTS(SELECT 1 FROM workspace_memberships wm
    JOIN users u ON u.id=wm.user_id AND u.disabled=0
    JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
    WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=?
      AND wm.role='super_admin' AND ${approvedMembership}) AS allowed`)
    .bind(input.workspaceId,input.actorUserId,input.actorSubjectId).first<{allowed:number}>();
  return result?.allowed===1;
}

/** Check current owner-business authority without revealing connection metadata. */
export async function hasIntegrationConnectionOwnerAuthority(db:D1Database,input:{connectionId:string;actorUserId:string;actorSubjectId:string}):Promise<boolean>{
  const result=await db.prepare(`SELECT EXISTS(
    SELECT 1 FROM integration_connections c WHERE c.connection_id=? AND EXISTS(
      SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
      JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
      WHERE wm.workspace_id=c.authorized_workspace_id AND wm.user_id=? AND im.provider_subject_id=?
        AND wm.role='super_admin' AND ${approvedMembership})) AS allowed`)
    .bind(input.connectionId,input.actorUserId,input.actorSubjectId).first<{allowed:number}>();
  return result?.allowed===1;
}

export async function hasIntegrationMappingOwnerAuthority(db:D1Database,input:{workspaceId:string;provider:IntegrationProvider;kind:MappingKind;actorUserId:string;actorSubjectId:string}):Promise<boolean>{
  const result=await db.prepare(`SELECT NOT EXISTS(SELECT 1 FROM integration_workspace_mappings m
    JOIN integration_connections c ON c.connection_id=m.connection_id AND c.provider=m.provider
    WHERE m.workspace_id=? AND m.provider=? AND m.mapping_kind=? AND NOT EXISTS(
      SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
      JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
      WHERE wm.workspace_id=c.authorized_workspace_id AND wm.user_id=? AND im.provider_subject_id=?
        AND wm.role='super_admin' AND ${approvedMembership})) AS allowed`)
    .bind(input.workspaceId,input.provider,input.kind,input.actorUserId,input.actorSubjectId).first<{allowed:number}>();
  return result?.allowed===1;
}

/**
 * Mutates only mapping metadata. The membership/identity/approval predicate is
 * repeated in the INSERT/UPDATE statement to close the authorization race.
 * expectedVersion=0 is create-only; otherwise it is an exact version CAS.
 */
export async function saveIntegrationMapping(
  db: D1Database,
  input: { workspaceId: string; actorUserId: string; actorSubjectId: string; provider: IntegrationProvider;
    kind: MappingKind; resourceId: string; label: string | null; connectionId: string; enabled: boolean;
    expectedVersion: number; nowMs: number },
): Promise<boolean> {
  const rolePredicate = `EXISTS (
    SELECT 1 FROM workspace_memberships wm
    JOIN users u ON u.id=wm.user_id AND u.disabled=0
    JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
    WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=?
      AND wm.role='super_admin' AND ${approvedMembership}
  )`;
  const version = input.expectedVersion + 1;
  const guardParams = [input.workspaceId,input.actorUserId,input.actorSubjectId,input.workspaceId,input.actorUserId,input.actorSubjectId];
  const existingOwnerGuard=`NOT EXISTS(SELECT 1 FROM integration_workspace_mappings x WHERE x.workspace_id=? AND x.provider=? AND x.mapping_kind=?) OR EXISTS(
    SELECT 1 FROM integration_workspace_mappings x JOIN integration_connections oc ON oc.connection_id=x.connection_id AND oc.provider=x.provider
    WHERE x.workspace_id=? AND x.provider=? AND x.mapping_kind=? AND EXISTS(
      SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
      JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
      WHERE wm.workspace_id=oc.authorized_workspace_id AND wm.user_id=? AND im.provider_subject_id=?
        AND wm.role='super_admin' AND ${approvedMembership}))`;
  const row = await db.prepare(`
    INSERT INTO integration_workspace_mappings
      (workspace_id,provider,mapping_kind,provider_resource_id,display_label,connection_id,enabled,version,updated_by_user_id,updated_at_ms)
    SELECT ?,?,?,?,?,?,?,?, ?, ?
    WHERE ${rolePredicate}
      AND (${existingOwnerGuard})
      AND EXISTS (SELECT 1 FROM integration_connections c WHERE c.connection_id=? AND c.provider=?
        AND (c.state<>'DISCONNECTED' OR (?=0 AND EXISTS (SELECT 1 FROM integration_workspace_mappings x
          WHERE x.workspace_id=? AND x.provider=? AND x.mapping_kind=? AND x.connection_id=?)))
        AND EXISTS (SELECT 1 FROM workspace_memberships wm
          JOIN users u ON u.id=wm.user_id AND u.disabled=0
          JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
          WHERE wm.workspace_id=c.authorized_workspace_id AND wm.user_id=? AND im.provider_subject_id=?
            AND wm.role='super_admin' AND ${approvedMembership}))
      AND ((?=0 AND NOT EXISTS(SELECT 1 FROM integration_workspace_mappings x WHERE x.workspace_id=? AND x.provider=? AND x.mapping_kind=?))
        OR (? > 0 AND EXISTS(SELECT 1 FROM integration_workspace_mappings x WHERE x.workspace_id=? AND x.provider=? AND x.mapping_kind=? AND x.version=?)))
    ON CONFLICT(workspace_id,provider,mapping_kind) DO UPDATE SET
      provider_resource_id=excluded.provider_resource_id, display_label=excluded.display_label,
      connection_id=excluded.connection_id, enabled=excluded.enabled, version=excluded.version,
      updated_by_user_id=excluded.updated_by_user_id, updated_at_ms=excluded.updated_at_ms
    WHERE integration_workspace_mappings.version=? AND ${rolePredicate} AND (${existingOwnerGuard})
    RETURNING workspace_id
  `).bind(
    input.workspaceId,input.provider,input.kind,input.resourceId,input.label,input.connectionId,input.enabled?1:0,version,
    input.actorUserId,input.nowMs,
    ...guardParams.slice(0,3),
    // Existing mapping owner guard precedes the proposed-connection guard in
    // the SQL. Keep these bindings separate: otherwise a replacement mapping
    // could bind the candidate connection values into the existing-owner test.
    input.workspaceId,input.provider,input.kind,input.workspaceId,input.provider,input.kind,input.actorUserId,input.actorSubjectId,
    input.connectionId,input.provider,input.enabled?1:0,input.workspaceId,input.provider,input.kind,input.connectionId,input.actorUserId,input.actorSubjectId,
    input.expectedVersion,input.workspaceId,input.provider,input.kind,input.expectedVersion,input.workspaceId,input.provider,input.kind,input.expectedVersion,
    input.expectedVersion,
    ...guardParams.slice(3),
    input.workspaceId,input.provider,input.kind,input.workspaceId,input.provider,input.kind,input.actorUserId,input.actorSubjectId,
  ).all<{ workspace_id: string }>();
  // Workerd/D1 can persist this guarded INSERT ... SELECT while reporting
  // meta.changes=0. The explicit RETURNING row is the reliable CAS result.
  return row.results.length === 1;
}

/** Explicitly fail closed until a reviewed key binding and compatible vault exist. */
export function credentialWriteUnavailable(): never {
  throw new Error('INTEGRATION_CREDENTIAL_VAULT_UNAVAILABLE');
}
