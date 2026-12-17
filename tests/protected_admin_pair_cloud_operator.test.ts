import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cloudWorker from '../scripts/p0/cloudProtectedAdminPairWorker.ts';
import { buildCloudPairWranglerConfig, parseProtectedPairCloudArgs, removeCloudPairScratchWithRetry } from '../scripts/p0/runProtectedAdminPairCloud.ts';
import { signProtectedAdminPairManifest } from '../scripts/p0/approvalManifest.ts';

const args = [
  '--environment','cabms-dev','--account-id','cf-account-1','--database-name','cabms-dev-db','--database-id','db-id-123','--firebase-project-id','cabms-dev',
  '--operator-uid','synthetic-operator','--manifest','manifest.json','--trusted-key-id','owner-test-key','--trusted-public-key','owner.pub',
];

test('cloud pair operator requires explicit database and Firebase target and defaults to dry-run', () => {
  const parsed = parseProtectedPairCloudArgs(args);
  assert.equal(parsed.mode, 'dry-run');
  assert.equal(parsed.environment, 'cabms-dev');
  assert.equal(parsed.databaseId, 'db-id-123');
  assert.equal(parsed.firebaseProjectId, 'cabms-dev');
  assert.throws(() => parseProtectedPairCloudArgs(args.filter(value => value !== 'cf-account-1' && value !== '--account-id')), /Missing required argument --account-id/);
});

test('apply requires exact environment/database/project confirmation; reconcile cannot carry confirmation', () => {
  const target = 'cabms-dev/cf-account-1/db-id-123/cabms-dev';
  assert.throws(() => parseProtectedPairCloudArgs([...args, '--apply']), /confirm-target/);
  assert.equal(parseProtectedPairCloudArgs([...args, '--apply', '--confirm-target', target]).mode, 'apply');
  assert.throws(() => parseProtectedPairCloudArgs([...args, '--apply', '--confirm-target', 'cabms-dev/cf-account-1/db-id-123/other']), /confirm-target/);
  assert.throws(() => parseProtectedPairCloudArgs([...args, '--reconcile', '--confirm-target', target]), /valid only with --apply/);
  assert.throws(() => parseProtectedPairCloudArgs([...args, '--dry-run', '--reconcile']), /Conflicting/);
});

test('generated local Wrangler config pins one remote D1 binding and local-only worker variables', () => {
  const input = parseProtectedPairCloudArgs(args);
  const config = buildCloudPairWranglerConfig(input, { main: 'C:/tmp/worker.ts', secret: 'random-local-secret', host: '127.0.0.1:49200' }) as {
    account_id: string; d1_databases: Array<Record<string, unknown>>; main: string; vars: Record<string, string>;
  };
  assert.equal(config.main, 'C:/tmp/worker.ts');
  assert.equal(config.account_id, 'cf-account-1');
  assert.deepEqual(config.d1_databases, [{ binding: 'DB', database_name: 'cabms-dev-db', database_id: 'db-id-123', remote: true }]);
  assert.equal(config.vars.PAIR_DATABASE_ID, 'db-id-123');
  assert.equal(config.vars.FIREBASE_PROJECT_ID, 'cabms-dev');
  assert.equal(config.vars.OPERATOR_HOST, '127.0.0.1:49200');
});

test('operator Worker rejects non-loopback hosts and unauthorized local calls before touching D1', async () => {
  const env = { DB: {} as never, OPERATOR_SECRET: 'a'.repeat(64), OPERATOR_HOST: '127.0.0.1:49200',
    PAIR_ENVIRONMENT: 'cabms-dev', PAIR_ACCOUNT_ID: 'cf-account-1', PAIR_DATABASE_ID: 'db-id-123', FIREBASE_PROJECT_ID: 'cabms-dev' };
  const external = await cloudWorker.fetch(new Request('https://example.com/operate', { method: 'POST' }), env);
  assert.equal(external.status, 404);
  const unauthorized = await cloudWorker.fetch(new Request('http://127.0.0.1:49200/operate', {
    method: 'POST', headers: { host: '127.0.0.1:49200', authorization: 'Bearer wrong' }, body: '{}',
  }), env);
  assert.equal(unauthorized.status, 403);
});

test('cloud pair dry-run permits only the exact existing unpinned Firebase mapping', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyId = 'owner-test-key';
  const uid1 = 'firebase-primary-synthetic';
  const uid2 = 'firebase-secondary-synthetic';
  const user1 = 'user-primary-synthetic';
  const user2 = 'user-secondary-synthetic';
  const now = Date.now();
  const manifest = {
    operation_id: randomUUID(), nonce: randomUUID(), audit_reference: `audit-${randomUUID()}`,
    operation_kind: 'BOOTSTRAP' as const, generation: 1 as const,
    target_id: 'db-id-123', firebase_project_id: 'cabms-dev', owner_authorization_reference: 'synthetic-owner-approval',
    operator_uid: 'synthetic-operator', slot_1_user_id: user1, slot_1_uid: uid1,
    slot_2_user_id: user2, slot_2_uid: uid2,
    workspace_scope: JSON.stringify(['cctv', 'smart_home', 'solarcell']), permitted_action: 'bootstrap_protected_admin_pair' as const,
    issued_at: new Date(now - 1000).toISOString(), expires_at: new Date(now + 5 * 60_000).toISOString(), signing_key_id: keyId,
  };
  const signed = signProtectedAdminPairManifest(manifest, privateKey);

  const request = (db: FakePairDb) => cloudWorker.fetch(new Request('http://127.0.0.1:49200/operate', {
    method: 'POST', headers: { host: '127.0.0.1:49200', authorization: 'Bearer local-test-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'dry-run', operatorUid: manifest.operator_uid, signed, trustedKeyId: keyId,
      trustedPublicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() }),
  }), {
    DB: db as never, OPERATOR_SECRET: 'local-test-secret', OPERATOR_HOST: '127.0.0.1:49200',
    PAIR_ENVIRONMENT: 'cabms-dev', PAIR_ACCOUNT_ID: 'cf-account-1', PAIR_DATABASE_ID: manifest.target_id,
    FIREBASE_PROJECT_ID: manifest.firebase_project_id,
  });

  const exact = new FakePairDb({
    id: 'mapping-primary', user_id: user1, provider_subject_id: uid1, firebase_project_id: null, created_at: '2026-12-17T00:00:00.000Z',
  });
  const accepted = await request(exact);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json() as { status: string }).status, 'DRY_RUN');
  assert.equal(exact.batchCalls, 0, 'dry-run must not write');

  const wrongUid = new FakePairDb({
    id: 'mapping-primary', user_id: user1, provider_subject_id: 'different-firebase-uid', firebase_project_id: null,
    created_at: '2026-12-17T00:00:00.000Z',
  });
  const rejected = await request(wrongUid);
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json() as { error: string }).error, 'PAIR_BOOTSTRAP_REFUSES_UNPINNED_OR_REUSED_IDENTITY_MAPPING');
  assert.equal(wrongUid.batchCalls, 0, 'rejected preflight must not write');
});

test('cloud pair scratch cleanup retries transient Windows locks and refuses paths outside its temp root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cabms-pair-test-root-'));
  const scratch = mkdtempSync(join(root, 'cabms-pair-cloud-test-'));
  try {
    let attempts = 0;
    await removeCloudPairScratchWithRetry(scratch, root, () => {
      attempts++;
      if (attempts < 3) throw Object.assign(new Error('temporary lock'), { code: 'EPERM' });
    }, async () => {});
    assert.equal(attempts, 3);

    const outside = mkdtempSync(join(tmpdir(), 'cabms-pair-outside-'));
    try {
      await assert.rejects(removeCloudPairScratchWithRetry(outside, root, () => { throw new Error('must not run'); }),
        /PAIR_OPERATOR_TEMP_TARGET_CHECK_FAILED/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

class FakePairDb {
  batchCalls = 0;
  constructor(private readonly existingMapping: Record<string, unknown> | null) {}
  prepare(sql: string) {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => { args = values; return statement; },
      first: async () => {
        if (sql.includes('AS operations')) return { operations: 0, completions: 0, identity: 0 };
        if (sql.startsWith('SELECT disabled FROM users')) return { disabled: 0 };
        return null;
      },
      all: async () => {
        if (sql.startsWith('SELECT id,user_id,provider_subject_id,firebase_project_id,created_at FROM user_identity_mappings')) {
          const matched = this.existingMapping && (this.existingMapping.user_id === args[2] || this.existingMapping.provider_subject_id === args[0]);
          return { results: matched ? [this.existingMapping] : [] };
        }
        if (sql.startsWith('SELECT workspace_id FROM workspace_memberships')) return { results: [] };
        return { results: [] };
      },
    };
    return statement;
  }
  async batch() { this.batchCalls++; return []; }
}
