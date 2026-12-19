import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createLocalD1Database, type LocalD1Database } from '../backend/db/d1.ts';
import { runLocalMigrations } from '../backend/db/migrate.ts';
import { canonicalizeJson } from '../scripts/p0/approvalManifest.ts';
import { verifyModeBApproval } from '../scripts/p0/modeBContract.ts';
import { buildModeBStatements } from '../scripts/p0/modeBEnrollment.ts';

test('legacy single-admin Mode B statements fail closed after pair migration', async t => {
  const db = createLocalD1Database() as LocalD1Database;
  t.after(() => db.getSqliteHandle().close());
  await runLocalMigrations(db, { disposableTest: true });
  await db.exec("INSERT INTO users(id,email,disabled,created_at,updated_at) VALUES('existing','fixture@example.invalid',0,'2026','2026'); INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at) VALUES('mapping','existing','firebase','fixture-uid','2026');");

  const key = generateKeyPairSync('ed25519');
  const now = Date.now();
  const workspaces = ['solarcell', 'smart_home', 'cctv'];
  const manifest = {
    domain: 'CABMS/MODE-B/v1', operation_id: `op_${randomUUID()}`, nonce: randomUUID(),
    account_id: 'account', target_id: 'database', target_user_id: 'existing',
    operator_email: 'fixture@example.invalid', operator_uid: 'fixture-uid', workspace_scope: workspaces,
    permitted_action: 'bootstrap_super_admin', issued_at: new Date(now - 60_000).toISOString(),
    expires_at: new Date(now + 300_000).toISOString(), signing_key_id: 'fixture-key', approval_identity: 'fixture-approver',
  };
  const canonical = canonicalizeJson(manifest);
  const signature = sign(null, Buffer.from(canonical), key.privateKey).toString('base64url');
  const approval = verifyModeBApproval(JSON.stringify({
    manifest, signature_algorithm: 'Ed25519', signature_bytes: signature,
    signing_key_id: manifest.signing_key_id, canonical_manifest_json: canonical,
  }), key.publicKey, {
    accountId: manifest.account_id, databaseId: manifest.target_id, userId: manifest.target_user_id,
    email: manifest.operator_email, uid: manifest.operator_uid, workspaceIds: workspaces,
    keyId: manifest.signing_key_id,
    publicKeySha256: createHash('sha256').update(key.publicKey.export({ type: 'spki', format: 'der' })).digest('hex'),
    nowMs: now,
  });

  await assert.rejects(() => db.batch(buildModeBStatements(db, approval)), /LEGACY_SINGLETON_BOOTSTRAP_DISABLED/);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM g01_bootstrap_completion').first<{ n: number }>())?.n, 0);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM g01_protected_admin_pair_completions').first<{ n: number }>())?.n, 0);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM workspace_memberships WHERE user_id='existing' AND role='super_admin'").first<{ n: number }>())?.n, 0);
});
