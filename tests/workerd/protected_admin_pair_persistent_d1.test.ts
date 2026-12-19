import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { signProtectedAdminPairManifest } from '../../scripts/p0/approvalManifest.ts';
import { openPersistentPairTarget, runModeAProtectedAdminPairEnrollment } from '../../scripts/p0/protectedAdminPairCli.ts';
import { parseProtectedPairLocalArgs } from '../../scripts/p0/runProtectedAdminPairLocal.ts';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const require=createRequire(import.meta.url);
const cli=join(dirname(require.resolve('wrangler/package.json')),'bin','wrangler.js');

test('pair operator arguments require exact targets and default to dry-run',()=>{
  const base=['--isolation-root','C:/tmp/cabms-pair-d1-example','--database','C:/tmp/db.sqlite','--config','C:/tmp/wrangler.json','--binding','DB',
    '--target-id','target-a','--firebase-project-id','cabms-test','--operator-uid','synthetic-operator','--manifest','C:/tmp/manifest.json',
    '--trusted-key-id','test-key','--trusted-public-key','C:/tmp/key.pem'];
  assert.equal(parseProtectedPairLocalArgs(base).mode,'dry-run');
  assert.throws(()=>parseProtectedPairLocalArgs([...base,'--apply']),/confirm-target/);
  assert.equal(parseProtectedPairLocalArgs([...base,'--apply','--confirm-target','target-a']).mode,'apply');
  assert.equal(parseProtectedPairLocalArgs([...base,'--reconcile']).mode,'reconcile');
  assert.throws(()=>parseProtectedPairLocalArgs([...base,'--apply','--confirm-target','target-b']),/confirm-target/);
  assert.throws(()=>parseProtectedPairLocalArgs([...base,'--apply','--confirm-target','target-a','--reconcile']),/Conflicting/);
});

function findSqliteFiles(dir:string):string[]{
  return readdirSync(dir,{withFileTypes:true}).flatMap(entry=>{
    const candidate=join(dir,entry.name);
    if(entry.isDirectory()) return findSqliteFiles(candidate);
    return entry.isFile()&&entry.name.endsWith('.sqlite')?[candidate]:[];
  });
}

function findPairD1File(dir:string):string[]{
  return findSqliteFiles(dir).filter(file=>{
    const sqlite=new DatabaseSync(file,{readOnly:true});
    try{
      const names=new Set((sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{name:string}>).map(row=>row.name));
      return names.has('g01_environment_identity')&&names.has('g01_protected_admin_pair_operations')&&names.has('d1_migrations');
    }catch{return false;}finally{sqlite.close();}
  });
}

async function unusedPort():Promise<number>{
  const server=createServer(); server.listen(0,'127.0.0.1');
  await new Promise<void>(resolveListen=>server.once('listening',resolveListen));
  const port=(server.address() as {port:number}).port;
  await new Promise<void>(resolveClose=>server.close(()=>resolveClose()));
  return port;
}

test('signed protected pair enrollment is dry-run, atomic, replay-safe and visible after Wrangler restart', {timeout:120000}, async t=>{
  const tempRoot=realpathSync(tmpdir());
  const isolation=mkdtempSync(join(tempRoot,'cabms-pair-d1-'));
  const persistence=join(isolation,'state');
  const migrationDir=join(isolation,'migrations'); mkdirSync(migrationDir);
  const config=join(isolation,'wrangler.json');
  const secret=randomUUID(); const targetId='pair-test-disposable-id'; const firebaseProjectId='cabms-test';
  const port=await unusedPort(); let worker:ChildProcess|undefined; let diagnostics='';
  const base=`http://127.0.0.1:${port}`;
  const request=(path:string)=>fetch(base+path,{headers:{'X-Test-Secret':secret}});
  for(const migration of loadVerifiedMigrations()) writeFileSync(join(migrationDir,migration.name),migration.bytes);
  writeFileSync(config,JSON.stringify({name:'cabms-pair-persistent-test',main:resolve(root,'tests/support/protectedPairRestartWorker.ts'),
    compatibility_date:'2026-10-28',compatibility_flags:['nodejs_compat'],
    d1_databases:[{binding:'DB',database_name:'pair-test-db',database_id:'pair-test-disposable-id',migrations_dir:migrationDir}],
    vars:{TEST_SECRET:secret,FIREBASE_PROJECT_ID:firebaseProjectId}}));

  const runWrangler=(args:string[])=>execFileSync(process.execPath,[cli,...args,'--config',config],{cwd:root,encoding:'utf8',timeout:60000,stdio:'pipe'});
  const start=async()=>{
    worker=spawn(process.execPath,[cli,'dev','--local','--persist-to',persistence,'--config',config,'--port',String(port),'--ip','127.0.0.1','--show-interactive-dev-session','false'],
      {cwd:root,stdio:['ignore','pipe','pipe'],detached:process.platform!=='win32',windowsHide:true});
    const capture=(chunk:unknown)=>{diagnostics=(diagnostics+String(chunk).replaceAll(secret,'[REDACTED]')).slice(-5000);};
    worker.stdout?.on('data',capture); worker.stderr?.on('data',capture);
    const until=Date.now()+25000;
    while(Date.now()<until){
      if(worker.exitCode!==null) throw new Error(`Wrangler exited: ${diagnostics}`);
      try{if((await request('/health')).status===200)return;}catch{}
      await new Promise(r=>setTimeout(r,200));
    }
    throw new Error(`Wrangler did not start: ${diagnostics}`);
  };
  const stop=async()=>{
    if(!worker?.pid||worker.exitCode!==null)return;
    const current=worker,pid=worker.pid;
    if(pid===undefined)return;
    if(process.platform==='win32'){
      try{execFileSync('taskkill',['/PID',String(pid),'/T'],{stdio:'ignore'});}catch{/* already exited */}
    }else{
      try{process.kill(-pid,'SIGTERM');}catch{/* already exited */}
    }
    let exited=await waitForExit(current,8000);
    if(!exited){
      if(process.platform==='win32') execFileSync('taskkill',['/PID',String(pid),'/T','/F'],{stdio:'ignore'});
      else process.kill(-pid,'SIGKILL');
      exited=await waitForExit(current,5000);
    }
    if(!exited) throw new Error('Wrangler process tree did not exit cleanly');
    // Allow D1's last WAL/SHM close to complete before opening the file adapter.
    await new Promise(r=>setTimeout(r,300));
    worker=undefined;
  };
  t.after(async()=>{
    await stop();
    const real=realpathSync(isolation);
    const rel=relative(tempRoot,real);
    const normalizedReal=real.replace(/^\\\\\?\\/,'');
    if(pathIsIsolated(rel)&&resolve(normalizedReal)===resolve(isolation)) rmSync(isolation,{recursive:true,force:true});
  });

  runWrangler(['d1','migrations','apply','pair-test-db','--local','--persist-to',persistence]);
  runWrangler(['d1','execute','pair-test-db','--local','--persist-to',persistence,'--command',
    "INSERT INTO users(id,email,display_name,disabled,created_at,updated_at) VALUES('pair_test_admin_1','pair-one@example.invalid','Pair One',0,datetime('now'),datetime('now')),('pair_test_admin_2','pair-two@example.invalid','Pair Two',0,datetime('now'),datetime('now')); INSERT INTO user_identity_mappings(id,user_id,provider_id,provider_subject_id,created_at) VALUES('legacy_map_1','pair_test_admin_1','firebase','synthetic-firebase-uid-1',datetime('now')),('legacy_map_2','pair_test_admin_2','firebase','synthetic-firebase-uid-2',datetime('now')); INSERT INTO privileged_identity_approvals(id,user_id,provider_id,provider_subject_id,workspace_id,role,granted_at,granted_by) VALUES('legacy_owner_approval_1','pair_test_admin_1','firebase','synthetic-firebase-uid-1','solarcell','owner_admin',datetime('now'),'fixture'),('legacy_owner_approval_2','pair_test_admin_2','firebase','synthetic-firebase-uid-2','solarcell','owner_admin',datetime('now'),'fixture');" ]);

  const key=generateKeyPairSync('ed25519'),now=Date.now();
  const manifest={operation_id:`op_${randomUUID()}`,nonce:randomUUID(),audit_reference:`audit_${randomUUID()}`,operation_kind:'BOOTSTRAP' as const,generation:1 as const,
    target_id:targetId,firebase_project_id:firebaseProjectId,owner_authorization_reference:'synthetic-owner-authorization',operator_uid:'synthetic-offline-operator',
    slot_1_user_id:'pair_test_admin_1',slot_1_uid:'synthetic-firebase-uid-1',slot_2_user_id:'pair_test_admin_2',slot_2_uid:'synthetic-firebase-uid-2',
    workspace_scope:JSON.stringify(['cctv','smart_home','solarcell']),permitted_action:'bootstrap_protected_admin_pair' as const,
    issued_at:new Date(now-30000).toISOString(),expires_at:new Date(now+5*60000).toISOString(),signing_key_id:'synthetic-owner-key'};
  const signed=signProtectedAdminPairManifest(manifest,key.privateKey);
  const trusted={'synthetic-owner-key':key.publicKey};
  const expected={targetId,firebaseProjectId,operatorUid:manifest.operator_uid,nowMs:now};

  await start();
  assert.deepEqual(await (await request('/state')).json(),{operations:[],completions:[],admins:[]});
  await stop();

  const d1File=findPairD1File(persistence);
  assert.equal(d1File.length,1,'the selected file must be the sole Wrangler D1 with the expected migration schema');
  assert.throws(()=>openPersistentPairTarget({databasePath:d1File[0],isolationRoot:isolation,wranglerConfigPath:config,databaseBinding:'DB',targetId:'wrong-database-id',firebaseProjectId}),/WRANGLER_TARGET_BINDING_MISMATCH/);
  assert.throws(()=>openPersistentPairTarget({databasePath:d1File[0],isolationRoot:isolation,wranglerConfigPath:config,databaseBinding:'DB',targetId,firebaseProjectId:'wrong-project'}),/WRANGLER_TARGET_BINDING_MISMATCH/);
  const target=openPersistentPairTarget({databasePath:d1File[0],isolationRoot:isolation,wranglerConfigPath:config,databaseBinding:'DB',targetId,firebaseProjectId});
  try{
    await assert.rejects(()=>runModeAProtectedAdminPairEnrollment(target.db,signed,trusted,expected,{dryRun:true}),/REFUSES_UNPINNED_OR_REUSED_IDENTITY_MAPPING/);
    const preview=await runModeAProtectedAdminPairEnrollment(target.db,signed,trusted,expected,{dryRun:true,allowExactUnpinnedMappings:true});
    assert.equal(preview.status,'DRY_RUN');
    assert.equal(preview.targetId,targetId);
    await assert.rejects(()=>runModeAProtectedAdminPairEnrollment(target.db,signed,trusted,{...expected,targetId:'wrong-database-id'},{dryRun:true}),/PAIR_TARGET_BINDING_MISMATCH/);
    await assert.rejects(()=>runModeAProtectedAdminPairEnrollment(target.db,signed,trusted,{...expected,firebaseProjectId:'wrong-project'},{dryRun:true}),/PAIR_TARGET_BINDING_MISMATCH/);
    await assert.rejects(()=>runModeAProtectedAdminPairEnrollment(target.db,signed,trusted,expected,{apply:true,confirmedTargetId:'wrong-target'}),/TARGET_CONFIRMATION_MISMATCH/);
    await target.db.exec(`CREATE TRIGGER synthetic_pair_test_rollback BEFORE INSERT ON g01_protected_firebase_admins
      WHEN NEW.slot=2 BEGIN SELECT RAISE(ABORT,'synthetic pair rollback proof'); END;`);
    await assert.rejects(()=>runModeAProtectedAdminPairEnrollment(target.db,signed,trusted,expected,{apply:true,confirmedTargetId:targetId,allowExactUnpinnedMappings:true}),/synthetic pair rollback proof/);
    assert.equal((await target.db.prepare('SELECT count(*) AS n FROM g01_protected_admin_pair_operations').first<{n:number}>())?.n,0);
    assert.equal((await target.db.prepare('SELECT count(*) AS n FROM user_identity_mappings WHERE firebase_project_id=?').bind(firebaseProjectId).first<{n:number}>())?.n,0);
    assert.equal((await target.db.prepare("SELECT count(*) AS n FROM user_identity_mappings WHERE id IN ('legacy_map_1','legacy_map_2') AND firebase_project_id IS NULL").first<{n:number}>())?.n,2);
    await target.db.exec('DROP TRIGGER synthetic_pair_test_rollback;');
    const applied=await runModeAProtectedAdminPairEnrollment(target.db,signed,trusted,expected,{apply:true,confirmedTargetId:targetId,allowExactUnpinnedMappings:true});
    assert.equal(applied.status,'SUCCESS');
    assert.equal((await target.db.prepare('SELECT count(*) AS n FROM g01_protected_admin_pair_operations WHERE operation_id=?').bind(manifest.operation_id).first<{n:number}>())?.n,1);
    assert.equal((await target.db.prepare("SELECT count(*) AS n FROM user_identity_mappings WHERE id IN ('legacy_map_1','legacy_map_2') AND firebase_project_id=?").bind(firebaseProjectId).first<{n:number}>())?.n,2);
    assert.equal((await target.db.prepare("SELECT count(*) AS n FROM privileged_identity_approvals WHERE id IN ('legacy_owner_approval_1','legacy_owner_approval_2') AND revoked_at IS NOT NULL").first<{n:number}>())?.n,2);
    assert.equal((await target.db.prepare("SELECT count(*) AS n FROM privileged_identity_approvals WHERE user_id IN ('pair_test_admin_1','pair_test_admin_2') AND role='super_admin' AND revoked_at IS NULL").first<{n:number}>())?.n,6);
    await assert.rejects(()=>runModeAProtectedAdminPairEnrollment(target.db,signed,trusted,expected,{apply:true,confirmedTargetId:targetId}),/TARGET_NOT_EMPTY/);
  }finally{target.close();}

  await start();
  const persisted=await (await request('/state')).json() as {operations:Array<Record<string,string>>;completions:Array<Record<string,string>>;admins:Array<Record<string,string|number>>};
  assert.equal(persisted.operations.length,1); assert.equal(persisted.completions.length,1); assert.equal(persisted.admins.length,2);
  assert.equal(persisted.operations[0].target_database_id,targetId); assert.equal(persisted.operations[0].firebase_project_id,firebaseProjectId);
  assert.equal(persisted.operations[0].audit_reference,manifest.audit_reference);
  assert.equal(persisted.completions[0].owner_authorization_reference,manifest.owner_authorization_reference);
  assert.deepEqual(persisted.admins.map(admin=>[admin.slot,admin.user_id,admin.provider_subject_id,admin.firebase_project_id]),[
    [1,manifest.slot_1_user_id,manifest.slot_1_uid,firebaseProjectId],[2,manifest.slot_2_user_id,manifest.slot_2_uid,firebaseProjectId],
  ]);
  await stop();
  const reconciler=openPersistentPairTarget({databasePath:d1File[0],isolationRoot:isolation,wranglerConfigPath:config,databaseBinding:'DB',targetId,firebaseProjectId});
  try{
    const receipt=await runModeAProtectedAdminPairEnrollment(reconciler.db,signed,trusted,expected,{reconcile:true});
    assert.equal(receipt.status,'SUCCESS'); assert.equal(receipt.operationId,manifest.operation_id);
  }finally{reconciler.close();}
});

function pathIsIsolated(relativePath:string):boolean{return !!relativePath&&!relativePath.startsWith(`..${sep}`)&&relativePath!=='..'&&!relativePath.includes(`${sep}..${sep}`);}

function waitForExit(child:ChildProcess,timeoutMs:number):Promise<boolean>{
  if(child.exitCode!==null||child.signalCode!==null)return Promise.resolve(true);
  return new Promise(resolveWait=>{
    const timer=setTimeout(()=>{child.off('exit',onExit);resolveWait(false);},timeoutMs);
    const onExit=()=>{clearTimeout(timer);resolveWait(true);};
    child.once('exit',onExit);
  });
}
