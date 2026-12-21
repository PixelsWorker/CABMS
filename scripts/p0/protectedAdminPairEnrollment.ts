/** Applies a verified owner-signed pair bootstrap to the exact local D1 target. */
import type { D1Database, D1PreparedStatement } from '../../backend/db/d1.ts';
import { verifyProtectedAdminPairManifest, type PairVerificationExpectations, type SignedProtectedAdminPairManifest, type TrustedApprovalSigningKeys } from './approvalManifest.ts';

export async function bootstrapProtectedAdminPair(
  db: D1Database,
  signed: SignedProtectedAdminPairManifest,
  trustedKeys: TrustedApprovalSigningKeys,
  expected: PairVerificationExpectations,
  now = new Date().toISOString(),
  options: { allowExactUnpinnedMappings?: boolean } = {},
): Promise<{ operationId: string; adminUserIds: readonly [string, string]; workspaceScope: readonly string[] }> {
  const manifest = verifyProtectedAdminPairManifest(signed, trustedKeys, expected);
  const scope = JSON.parse(manifest.workspace_scope) as string[];
  const state = await db.prepare(`SELECT
    (SELECT count(*) FROM g01_protected_firebase_admins) AS pair_count,
    (SELECT count(*) FROM g01_environment_identity) AS identity_count,
    (SELECT count(*) FROM g01_protected_admin_pair_operations) AS operation_count`).first<{
      pair_count:number;identity_count:number;operation_count:number;
    }>();
  if (!state || state.pair_count || state.identity_count || state.operation_count) throw new Error('PAIR_BOOTSTRAP_TARGET_NOT_EMPTY');
  const userIds = [manifest.slot_1_user_id,manifest.slot_2_user_id] as const;
  const users = await Promise.all(userIds.map(userId => db.prepare('SELECT id,disabled FROM users WHERE id=?')
    .bind(userId).first<{id:string;disabled:number}>()));
  if (!users[0] || !users[1] || users[0].id === users[1].id || users.some(user => user!.disabled !== 0)) {
    throw new Error('PAIR_BOOTSTRAP_IDENTITIES_MUST_BE_EXISTING_ENABLED_USERS');
  }
  const mappingPlan = await inspectBootstrapMappings(db, manifest, options.allowExactUnpinnedMappings === true, now);
  for (const userId of userIds) {
    const memberships = await db.prepare('SELECT workspace_id FROM workspace_memberships WHERE user_id=?').bind(userId).all<{workspace_id:string}>();
    if (memberships.results.some(row => !scope.includes(row.workspace_id))) throw new Error('PAIR_BOOTSTRAP_HAS_OUT_OF_SCOPE_MEMBERSHIPS');
  }
  const statements: D1PreparedStatement[] = [];
  for (const mapping of mappingPlan) {
    if (mapping.existing) {
      statements.push(db.prepare(`DELETE FROM user_identity_mappings WHERE id=? AND user_id=? AND provider_id='firebase'
        AND provider_subject_id=? AND firebase_project_id IS NULL`)
        .bind(mapping.id, mapping.userId, mapping.uid));
    }
  }
  const slot1Role = manifest.slot_1_role ?? 'super_admin';
  const slot2Role = manifest.slot_2_role ?? 'super_admin';
  statements.push(db.prepare(`INSERT INTO g01_protected_admin_pair_operations(
    operation_id,nonce,audit_reference,operation_kind,generation,target_database_id,firebase_project_id,authorized_workspace_id,
    authorized_by,owner_authorization_reference,slot_1_user_id,slot_1_firebase_uid,slot_1_role,slot_2_user_id,slot_2_firebase_uid,slot_2_role,
    workspace_scope_json,signature_algorithm,signing_key_id,signature_bytes,canonical_manifest_json,created_at)
    VALUES(?,?,?,'BOOTSTRAP',1,?,?,NULL,NULL,?,?,?,?,?,?,?,?, 'Ed25519',?,?,?,?)`).bind(
      manifest.operation_id,manifest.nonce,manifest.audit_reference,manifest.target_id,manifest.firebase_project_id,
      manifest.owner_authorization_reference,userIds[0],manifest.slot_1_uid,slot1Role,userIds[1],manifest.slot_2_uid,slot2Role,
      manifest.workspace_scope,signed.signing_key_id,signed.signature_bytes,signed.canonical_manifest_json,now));
  for (const mapping of mappingPlan) {
    statements.push(db.prepare(`INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at,firebase_project_id)
      VALUES(?,?,'firebase',?,?,?)`).bind(mapping.id,mapping.userId,mapping.uid,mapping.createdAt,manifest.firebase_project_id));
  }
  for (const [index,userId] of userIds.entries()) {
    const uid=index===0?manifest.slot_1_uid:manifest.slot_2_uid;
    statements.push(db.prepare(`INSERT INTO g01_protected_firebase_admins(slot,generation,operation_id,user_id,provider_id,
      provider_subject_id,firebase_project_id,established_at) VALUES(?,1,?,?,'firebase',?,?,?)`)
      .bind(index+1,manifest.operation_id,userId,uid,manifest.firebase_project_id,now));
  }
  for (const [slotIdx, userId] of userIds.entries()) {
    const slotRole = slotIdx === 0 ? slot1Role : slot2Role;
    const slotUid = slotIdx === 0 ? manifest.slot_1_uid : manifest.slot_2_uid;
    statements.push(db.prepare(`UPDATE privileged_identity_approvals SET revoked_at=?,revoked_by='owner-authorized-pair-bootstrap'
      WHERE user_id=? AND role IN ('owner_admin','super_admin') AND revoked_at IS NULL`).bind(now,userId));
    for (const workspaceId of scope) {
      statements.push(db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at,membership_status)
        VALUES(?,?,?,?,?,?, 'ACTIVE') ON CONFLICT(workspace_id,user_id) DO UPDATE SET
        role=excluded.role,membership_status='ACTIVE',membership_status_updated_at=NULL,membership_status_updated_by=NULL,updated_at=excluded.updated_at`)
        .bind(`pair_mem_${manifest.generation}_${slotIdx}_${workspaceId}`,workspaceId,userId,slotRole,now,now));
      statements.push(db.prepare(`INSERT INTO privileged_identity_approvals(id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by)
        VALUES(?,?,'firebase',?,?,?,?, 'owner-authorized-pair-bootstrap')`)
        .bind(`pair_approval_${manifest.operation_id}_${userId}_${workspaceId}`,userId,
          slotUid,workspaceId,slotRole,now));
    }
  }
  statements.push(db.prepare(`INSERT INTO g01_protected_admin_pair_completions(generation,operation_id,target_database_id,
    firebase_project_id,workspace_scope_json,completed_by,owner_authorization_reference,completed_at)
    VALUES(1,?,?,?, ?,NULL,?,?)`).bind(manifest.operation_id,manifest.target_id,manifest.firebase_project_id,
      manifest.workspace_scope,manifest.owner_authorization_reference,now));
  statements.push(db.prepare(`INSERT INTO g01_environment_identity(singleton,operation_id,firebase_project_id,database_target_id,
    established_by,established_workspace_id,owner_authorization_reference,established_at)
    VALUES(1,?,?,?,NULL,NULL,?,?)`).bind(manifest.operation_id,manifest.firebase_project_id,manifest.target_id,
      manifest.owner_authorization_reference,now));
  const results=await db.batch(statements);
  if(results.length!==statements.length||results.some(result=>!result.success)) throw new Error('PAIR_BOOTSTRAP_ATOMIC_BATCH_FAILED');
  return { operationId:manifest.operation_id,adminUserIds:userIds,workspaceScope:scope };
}

function indexOf(values: readonly string[], value: string): number { return values.indexOf(value)+1; }

export interface BootstrapMapping { id:string;userId:string;uid:string;createdAt:string;existing:boolean; }

export async function inspectBootstrapMappings(
  db:D1Database,
  manifest:ReturnType<typeof verifyProtectedAdminPairManifest>,
  allowExactUnpinnedMappings:boolean,
  createdAt:string,
):Promise<BootstrapMapping[]> {
  const pairs=[
    {userId:manifest.slot_1_user_id,uid:manifest.slot_1_uid,index:1},
    {userId:manifest.slot_2_user_id,uid:manifest.slot_2_uid,index:2},
  ] as const;
  if(!allowExactUnpinnedMappings){
    const collision=await db.prepare(`SELECT 1 AS found FROM user_identity_mappings WHERE provider_id='firebase'
      AND (provider_subject_id IN (?,?) OR (user_id IN (?,?) AND firebase_project_id=?)) LIMIT 1`)
      .bind(pairs[0].uid,pairs[1].uid,pairs[0].userId,pairs[1].userId,manifest.firebase_project_id).first();
    if(collision)throw new Error('PAIR_BOOTSTRAP_REFUSES_UNPINNED_OR_REUSED_IDENTITY_MAPPING');
    return pairs.map(pair=>({id:`pair_map_${manifest.operation_id}_${pair.index}`,userId:pair.userId,uid:pair.uid,createdAt,existing:false}));
  }
  const rows=await db.prepare(`SELECT id,user_id,provider_subject_id,firebase_project_id,created_at FROM user_identity_mappings
    WHERE provider_id='firebase' AND (provider_subject_id IN (?,?) OR user_id IN (?,?))`)
    .bind(pairs[0].uid,pairs[1].uid,pairs[0].userId,pairs[1].userId)
    .all<{id:string;user_id:string;provider_subject_id:string;firebase_project_id:string|null;created_at:string}>();
  const plan:BootstrapMapping[]=[];
  for(const pair of pairs){
    const matches=rows.results.filter(row=>row.user_id===pair.userId||row.provider_subject_id===pair.uid);
    if(matches.length>1) throw new Error('PAIR_BOOTSTRAP_IDENTITY_COLLISION');
    const row=matches[0];
    if(row){
      if(!allowExactUnpinnedMappings||row.user_id!==pair.userId||row.provider_subject_id!==pair.uid||row.firebase_project_id!==null)
        throw new Error('PAIR_BOOTSTRAP_REFUSES_UNPINNED_OR_REUSED_IDENTITY_MAPPING');
      plan.push({id:row.id,userId:pair.userId,uid:pair.uid,createdAt:row.created_at,existing:true});
    }else{
      plan.push({id:`pair_map_${manifest.operation_id}_${pair.index}`,userId:pair.userId,uid:pair.uid,createdAt,existing:false});
    }
  }
  return plan;
}
