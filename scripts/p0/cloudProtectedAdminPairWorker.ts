/** Local-only operator Worker. It is never registered in the application Worker. */
import type { D1Database } from '../../backend/db/d1.ts';
import { verifyProtectedAdminPairManifest, type SignedProtectedAdminPairManifest } from './approvalManifest.ts';
import { bootstrapProtectedAdminPair, inspectBootstrapMappings } from './protectedAdminPairEnrollment.ts';

interface CloudPairEnv {
  DB: D1Database;
  OPERATOR_SECRET: string;
  OPERATOR_HOST: string;
  PAIR_ENVIRONMENT: string;
  PAIR_ACCOUNT_ID: string;
  PAIR_DATABASE_ID: string;
  FIREBASE_PROJECT_ID: string;
}

interface OperationRequest {
  mode: 'dry-run' | 'apply' | 'reconcile';
  confirmedTarget?: string;
  operatorUid: string;
  signed: SignedProtectedAdminPairManifest;
  trustedKeyId: string;
  trustedPublicKey: string;
}

const encoder = new TextEncoder();

export default {
  async fetch(request: Request, env: CloudPairEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') return new Response('Not found', { status: 404 });
    if (request.headers.get('host') !== env.OPERATOR_HOST) return new Response('Not found', { status: 404 });
    if (url.pathname === '/health' && request.method === 'GET') return new Response('ready');
    if (url.pathname !== '/operate' || request.method !== 'POST') return new Response('Not found', { status: 404 });

    const authorization = request.headers.get('authorization') ?? '';
    if (!(await safeSecretEqual(authorization, `Bearer ${env.OPERATOR_SECRET}`))) return new Response('Forbidden', { status: 403 });
    if (Number(request.headers.get('content-length') ?? '0') > 64_000) return new Response('Request too large', { status: 413 });

    let body: OperationRequest;
    try {
      body = await request.json() as OperationRequest;
      if (!body || !['dry-run', 'apply', 'reconcile'].includes(body.mode) || typeof body.operatorUid !== 'string' ||
        typeof body.trustedKeyId !== 'string' || typeof body.trustedPublicKey !== 'string' || !body.signed) throw new Error('invalid');
      if (body.signed.signing_key_id !== body.trustedKeyId) throw new Error('invalid');
    } catch {
      return Response.json({ error: 'INVALID_OPERATOR_REQUEST' }, { status: 400 });
    }

    const expected = {
      targetId: env.PAIR_DATABASE_ID,
      firebaseProjectId: env.FIREBASE_PROJECT_ID,
      operatorUid: body.operatorUid,
    };
    try {
      const manifest = verifyProtectedAdminPairManifest(body.signed, { [body.trustedKeyId]: body.trustedPublicKey }, expected);
      if (!env.PAIR_ENVIRONMENT.trim() || manifest.target_id !== env.PAIR_DATABASE_ID || manifest.firebase_project_id !== env.FIREBASE_PROJECT_ID) {
        return Response.json({ error: 'TARGET_BINDING_MISMATCH' }, { status: 409 });
      }
      if (body.mode === 'dry-run') {
        await inspectRemotePairPreconditions(env.DB, manifest);
        return Response.json({ status: 'DRY_RUN', environment: env.PAIR_ENVIRONMENT, target_id: manifest.target_id,
          firebase_project_id: manifest.firebase_project_id, operation_id: manifest.operation_id });
      }
      if (body.mode === 'reconcile') {
        const receipt = await reconcileRemotePair(env.DB, body.signed, { [body.trustedKeyId]: body.trustedPublicKey }, expected);
        if (receipt.status !== 'COMMITTED') return Response.json({ error: `RECONCILIATION_${receipt.status}` }, { status: 409 });
        return Response.json({ status: 'SUCCESS', environment: env.PAIR_ENVIRONMENT, target_id: manifest.target_id,
          firebase_project_id: manifest.firebase_project_id, operation_id: receipt.operationId });
      }
      const expectedConfirmation = `${env.PAIR_ENVIRONMENT}/${env.PAIR_ACCOUNT_ID}/${env.PAIR_DATABASE_ID}/${env.FIREBASE_PROJECT_ID}`;
      if (body.confirmedTarget !== expectedConfirmation) return Response.json({ error: 'TARGET_CONFIRMATION_MISMATCH' }, { status: 409 });
      const result = await bootstrapProtectedAdminPair(env.DB, body.signed, { [body.trustedKeyId]: body.trustedPublicKey }, expected,
        new Date().toISOString(), { allowExactUnpinnedMappings: true });
      const reconciled = await reconcileRemotePair(env.DB, body.signed, { [body.trustedKeyId]: body.trustedPublicKey }, expected);
      if (reconciled.status !== 'COMMITTED') return Response.json({ error: `POSTCONDITION_${reconciled.status}` }, { status: 500 });
      return Response.json({ status: 'SUCCESS', environment: env.PAIR_ENVIRONMENT, target_id: manifest.target_id,
        firebase_project_id: manifest.firebase_project_id, operation_id: result.operationId });
    } catch (error) {
      const code = error instanceof Error && /^[A-Z0-9_:-]{1,120}$/.test(error.message) ? error.message : 'PAIR_OPERATION_FAILED';
      return Response.json({ error: code }, { status: 409 });
    }
  },
};

async function safeSecretEqual(received: string, expected: string): Promise<boolean> {
  const left = encoder.encode(received), right = encoder.encode(expected);
  if (left.length !== right.length) return false;
  const digestLeft = new Uint8Array(await crypto.subtle.digest('SHA-256', left));
  const digestRight = new Uint8Array(await crypto.subtle.digest('SHA-256', right));
  let mismatch = 0;
  for (let index = 0; index < digestLeft.length; index++) mismatch |= digestLeft[index] ^ digestRight[index];
  return mismatch === 0;
}

async function inspectRemotePairPreconditions(db: D1Database, manifest: ReturnType<typeof verifyProtectedAdminPairManifest>): Promise<void> {
  const state = await db.prepare(`SELECT (SELECT count(*) FROM g01_protected_admin_pair_operations) AS operations,
    (SELECT count(*) FROM g01_protected_admin_pair_completions) AS completions,
    (SELECT count(*) FROM g01_environment_identity) AS identity`).first<{operations:number;completions:number;identity:number}>();
  if (!state || state.operations || state.completions || state.identity) throw new Error('PAIR_BOOTSTRAP_TARGET_NOT_EMPTY');
  const ids = [manifest.slot_1_user_id, manifest.slot_2_user_id];
  for (const [uid, userId] of [[manifest.slot_1_uid, ids[0]], [manifest.slot_2_uid, ids[1]]] as const) {
    const user = await db.prepare('SELECT disabled FROM users WHERE id=?').bind(userId).first<{disabled:number}>();
    if (!user || user.disabled !== 0) throw new Error('PAIR_BOOTSTRAP_IDENTITY_UNAVAILABLE');
    const memberships = await db.prepare('SELECT workspace_id FROM workspace_memberships WHERE user_id=?').bind(userId).all<{workspace_id:string}>();
    const scope = JSON.parse(manifest.workspace_scope) as string[];
    if (memberships.results.some(row => !scope.includes(row.workspace_id))) throw new Error('PAIR_BOOTSTRAP_HAS_OUT_OF_SCOPE_MEMBERSHIPS');
  }
  await inspectBootstrapMappings(db, manifest, true, new Date().toISOString());
}

async function reconcileRemotePair(db: D1Database, signed: SignedProtectedAdminPairManifest,
  keys: Readonly<Record<string, string>>, expected: {targetId:string;firebaseProjectId:string;operatorUid:string}) {
  const manifest = verifyProtectedAdminPairManifest(signed, keys, expected);
  const completion = await db.prepare(`SELECT c.target_database_id,c.firebase_project_id,c.owner_authorization_reference,
    e.database_target_id,e.firebase_project_id AS pinned_project FROM g01_protected_admin_pair_completions c
    LEFT JOIN g01_environment_identity e ON e.operation_id=c.operation_id WHERE c.operation_id=?`)
    .bind(manifest.operation_id).first<Record<string,string|null>>();
  if (!completion) return {status:'NOT_COMMITTED' as const,operationId:manifest.operation_id};
  if (completion.target_database_id !== manifest.target_id || completion.database_target_id !== manifest.target_id ||
    completion.firebase_project_id !== manifest.firebase_project_id || completion.pinned_project !== manifest.firebase_project_id ||
    completion.owner_authorization_reference !== manifest.owner_authorization_reference) {
    return {status:'INCONSISTENT' as const,operationId:manifest.operation_id};
  }
  const admins = await db.prepare(`SELECT slot,user_id,provider_subject_id FROM g01_protected_firebase_admins
    WHERE operation_id=? AND generation=1 ORDER BY slot`).bind(manifest.operation_id)
    .all<{slot:number;user_id:string;provider_subject_id:string}>();
  if (admins.results.length !== 2 || admins.results[0].user_id !== manifest.slot_1_user_id ||
    admins.results[0].provider_subject_id !== manifest.slot_1_uid || admins.results[1].user_id !== manifest.slot_2_user_id ||
    admins.results[1].provider_subject_id !== manifest.slot_2_uid) {
    return {status:'INCONSISTENT' as const,operationId:manifest.operation_id};
  }
  return {status:'COMMITTED' as const,operationId:manifest.operation_id};
}
