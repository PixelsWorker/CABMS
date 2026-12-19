import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { LocalD1Database } from '../backend/db/d1.ts';
import { activeLocalDevTargetId, openActiveLocalDevPairTarget } from '../scripts/p0/protectedAdminPairCli.ts';
import { parseActiveDevPairArgs } from '../scripts/p0/runActiveDevProtectedAdminPair.ts';

test('active dev D1 target identity binds both normalized file path and file fingerprint',()=>{
  const file='D:/Projects/CABMS/worktree/scratch/full-uiux-completion-runtime-20261214/db.sqlite';
  const fingerprint='a'.repeat(64);
  const id=activeLocalDevTargetId(file,fingerprint);
  assert.match(id,/^active-local-d1:[a-f0-9]{64}:[a-f0-9]{64}$/);
  assert.notEqual(id,activeLocalDevTargetId(file,'b'.repeat(64)));
  assert.notEqual(id,activeLocalDevTargetId(`${file}.other`,fingerprint));
  assert.throws(()=>activeLocalDevTargetId(file,'bad-fingerprint'),/FINGERPRINT_INVALID/);
});

test('active local dev operator defaults to dry-run and requires exact target confirmation for apply',()=>{
  assert.deepEqual(parseActiveDevPairArgs(['--config','C:/private/dev-pair-config.json']),{
    configPath:'C:/private/dev-pair-config.json',mode:'dry-run',confirmedTargetId:undefined,
  });
  assert.throws(()=>parseActiveDevPairArgs(['--config','C:/private/dev-pair-config.json','--apply']),/exact --confirm-target/);
  assert.equal(parseActiveDevPairArgs(['--config','C:/private/dev-pair-config.json','--apply','--confirm-target','active-local-d1:x']).mode,'apply');
  assert.throws(()=>parseActiveDevPairArgs(['--config','C:/private/dev-pair-config.json','--apply','--confirm-target','a','--dry-run']),/Conflicting/);
});

test('active dev operator refuses any Firebase project except cabms-dev before opening a database',async()=>{
  await assert.rejects(()=>openActiveLocalDevPairTarget({
    persistenceRoot:'unused',databasePath:'unused',wranglerConfigPath:'unused',devEnvFile:'unused',
    databaseBinding:'DB',databaseName:'cabms-d1-dev',configuredDatabaseId:'cabms-d1-dev-local',firebaseProjectId:'cabms-prod',workerPort:8788,
  }),/ACTIVE_DEV_FIREBASE_PROJECT_MISMATCH/);
});

test('local immediate operator transaction keeps nested D1 batches atomic and rolls back failures',async()=>{
  const sqlite=new DatabaseSync(':memory:');const db=new LocalD1Database(sqlite);
  try{
    await db.exec('CREATE TABLE tx_probe(value TEXT NOT NULL)');
    await assert.rejects(()=>db.withImmediateTransaction(async()=>{
      await db.batch([db.prepare('INSERT INTO tx_probe(value) VALUES(?)').bind('rollback')]);
      throw new Error('expected rollback');
    }),/expected rollback/);
    assert.equal((await db.prepare('SELECT count(*) AS n FROM tx_probe').first<{n:number}>())?.n,0);
    await db.withImmediateTransaction(async()=>{
      await db.batch([db.prepare('INSERT INTO tx_probe(value) VALUES(?)').bind('commit')]);
    });
    assert.equal((await db.prepare('SELECT value FROM tx_probe').first<{value:string}>())?.value,'commit');
  }finally{sqlite.close();}
});
