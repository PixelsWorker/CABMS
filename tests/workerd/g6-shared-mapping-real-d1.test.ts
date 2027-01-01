import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { D1Database } from '../../backend/db/d1.ts';
import { loadVerifiedMigrations } from '../../backend/db/migrate.ts';
import { handleIntegrations } from '../../backend/workers/routes/integrations.ts';
import { G01_TEST_AUTH, installG01TestAuthFixtures } from '../support/g01SyntheticFixtures.ts';

const { createTestHarness } = createRequire(import.meta.url)('wrangler');

test('G6 shared mapping authority, disconnected disable, and version fencing on disposable Workerd/D1', { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cabms-g6-mapping-d1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const migrationsDir = join(dir, 'migrations'); mkdirSync(migrationsDir);
  for (const migration of loadVerifiedMigrations()) writeFileSync(join(migrationsDir, migration.name), migration.bytes);
  const fixture = await import('../support/firebaseTokens.ts').then(m => m.createFirebaseFixture());
  const name = `g6-mapping-${randomUUID()}`;
  const config = join(dir, 'wrangler.json');
  writeFileSync(config, JSON.stringify({
    name, main: resolve('tests/support/worker.ts'), compatibility_date: '2026-10-28', compatibility_flags: ['nodejs_compat'],
    d1_databases: [{ binding: 'DB', database_name: 'g6-mapping-disposable', database_id: randomUUID(), migrations_dir: migrationsDir }],
    vars: { ENVIRONMENT: 'test', TEST_PUBLIC_JWKS: JSON.stringify(fixture.jwks()), TEST_RUN_ID: randomUUID(), TEST_SETUP_SECRET: randomUUID() },
  }));
  const harness = createTestHarness({ workers: [{ configPath: config }] });
  try {
    await harness.listen();
    const worker = harness.getWorker(name); await worker.applyD1Migrations('DB');
    const db: D1Database = (await worker.getEnv()).DB;
    await installG01TestAuthFixtures(db);
    type TestAdmin = typeof G01_TEST_AUTH.superAdmin | typeof G01_TEST_AUTH.superAdminSecond;
    const adminA: TestAdmin = G01_TEST_AUTH.superAdmin;
    const adminB: TestAdmin = G01_TEST_AUTH.superAdminSecond;
    const authFor = (actor: TestAdmin) => ({ authenticateRequest: async () => ({ userId: actor.userId, providerSubjectId: actor.uid }) }) as any;
    const env = { DB: db, ENVIRONMENT: 'test' } as any;
    const putMapping = (actor: TestAdmin, workspace: string, version: number, connectionId: string, enabled = true) => handleIntegrations(
      new Request('https://local.invalid/api', { method: 'PUT', headers: { 'If-Match': `"${version}"`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider_resource_id: 'calendar-shared', display_label: 'Shared', connection_id: connectionId, enabled }) }),
      env, workspace, ['mappings', 'google_calendar', 'calendar_target'], `req-map-${randomUUID()}`, authFor(actor));

    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES('shared-connection','google_calendar','ACTIVE',1,1,1,'solarcell',?,?)`).bind(adminA.userId, adminA.userId).run();

    const dualAuthority = await db.prepare(`SELECT wm.workspace_id,wm.role,wm.membership_status,a.revoked_at,im.provider_subject_id,
      EXISTS(SELECT 1 FROM g01_protected_firebase_admins p JOIN g01_protected_admin_pair_completions c ON c.generation=p.generation AND c.operation_id=p.operation_id AND c.firebase_project_id=p.firebase_project_id WHERE p.user_id=wm.user_id AND p.provider_subject_id=im.provider_subject_id AND p.generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions)) AS protected
      FROM workspace_memberships wm JOIN user_identity_mappings im ON im.user_id=wm.user_id AND im.provider_id='firebase'
      LEFT JOIN privileged_identity_approvals a ON a.user_id=wm.user_id AND a.workspace_id=wm.workspace_id AND a.role=wm.role AND a.provider_id=im.provider_id AND a.provider_subject_id=im.provider_subject_id
      WHERE wm.user_id=? AND wm.workspace_id IN ('solarcell','smart_home') ORDER BY wm.workspace_id`).bind(adminB.userId).all();
    assert.equal(dualAuthority.results.length, 2, `seeded dual authority missing: ${JSON.stringify(dualAuthority.results)}`);
    const ownerPredicate = await db.prepare(`SELECT EXISTS(SELECT 1 FROM integration_connections c WHERE c.connection_id='shared-connection' AND c.provider='google_calendar' AND c.state<>'DISCONNECTED' AND EXISTS(SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase' WHERE wm.workspace_id=c.authorized_workspace_id AND wm.user_id=? AND im.provider_subject_id=? AND wm.role='super_admin' AND wm.membership_status='ACTIVE' AND im.firebase_project_id='cabms-test' AND EXISTS(SELECT 1 FROM privileged_identity_approvals a WHERE a.user_id=wm.user_id AND a.workspace_id=wm.workspace_id AND a.role=wm.role AND a.provider_id=im.provider_id AND a.provider_subject_id=im.provider_subject_id AND a.revoked_at IS NULL AND EXISTS(SELECT 1 FROM g01_protected_firebase_admins p JOIN g01_protected_admin_pair_completions c2 ON c2.generation=p.generation AND c2.operation_id=p.operation_id AND c2.firebase_project_id=p.firebase_project_id WHERE p.user_id=wm.user_id AND p.provider_subject_id=im.provider_subject_id AND p.generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions))))) AS allowed`).bind(adminB.userId, adminB.uid).first();
    assert.deepEqual(ownerPredicate, { allowed: 1 }, `connection-owner predicate diagnostic ${JSON.stringify(ownerPredicate)}`);
    const authPredicates = await db.prepare(`SELECT
      EXISTS(SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase' WHERE wm.workspace_id='smart_home' AND wm.user_id=? AND im.provider_subject_id=? AND wm.role='super_admin' AND ${'wm.membership_status=\'ACTIVE\' AND im.firebase_project_id=(SELECT firebase_project_id FROM g01_environment_identity WHERE singleton=1) AND EXISTS(SELECT 1 FROM privileged_identity_approvals a WHERE a.user_id=wm.user_id AND a.workspace_id=wm.workspace_id AND a.role=wm.role AND a.provider_id=im.provider_id AND a.provider_subject_id=im.provider_subject_id AND a.revoked_at IS NULL AND EXISTS(SELECT 1 FROM g01_protected_firebase_admins p JOIN g01_protected_admin_pair_completions c ON c.generation=p.generation AND c.operation_id=p.operation_id AND c.firebase_project_id=p.firebase_project_id WHERE p.user_id=wm.user_id AND p.provider_id=im.provider_id AND p.provider_subject_id=im.provider_subject_id AND p.generation=(SELECT max(generation) FROM g01_protected_admin_pair_completions)))'}) AS map_workspace,
      EXISTS(SELECT 1 FROM integration_connections c JOIN workspace_memberships wm ON wm.workspace_id=c.authorized_workspace_id AND wm.user_id=? JOIN users u ON u.id=wm.user_id AND u.disabled=0 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase' WHERE c.connection_id='shared-connection' AND im.provider_subject_id=? AND wm.role='super_admin' AND wm.membership_status='ACTIVE') AS owner_workspace`).bind(adminB.userId, adminB.uid, adminB.userId, adminB.uid).first();
    assert.deepEqual(authPredicates, { map_workspace: 1, owner_workspace: 1 }, `predicate diagnostic: ${JSON.stringify(authPredicates)}`);

    assert.equal((await putMapping(adminA, 'smart_home', 0, 'shared-connection')).status, 204,
      `a second protected Super Admin with authority in both workspaces can map the shared connection: ${JSON.stringify(dualAuthority.results)}`);
    assert.equal((await db.prepare("SELECT version FROM integration_workspace_mappings WHERE workspace_id='smart_home'").first<{version:number}>())?.version, 1);
    await db.prepare(`INSERT INTO integration_credentials(connection_id,purpose,revision,key_id,envelope,request_id,created_at_ms,updated_at_ms,updated_by_user_id)
      VALUES('shared-connection','oauth-token',1,'synthetic-key','synthetic-original-envelope','seed',1,1,?)`).bind(adminA.userId).run();

    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES('target-owned-connection','google_calendar','ACTIVE',1,1,1,'smart_home',?,?)`).bind(adminB.userId,adminB.userId).run();
    await db.prepare("UPDATE privileged_identity_approvals SET revoked_at='2026-12-31',revoked_by='fixture-existing-owner' WHERE user_id=? AND workspace_id='solarcell' AND role='super_admin'").bind(adminA.userId).run();
    const existingOwnerDenied=await putMapping(adminA,'smart_home',1,'target-owned-connection');
    assert.equal(existingOwnerDenied.status,403,'existing mapping owner authority is required even when target and proposed owner authorize the actor');
    assert.match((await existingOwnerDenied.json() as {detail?:string}).detail??'',/Mapping unavailable/);
    assert.deepEqual(await db.prepare("SELECT connection_id,provider_resource_id,display_label,enabled,version FROM integration_workspace_mappings WHERE workspace_id='smart_home'").first(),
      {connection_id:'shared-connection',provider_resource_id:'calendar-shared',display_label:'Shared',enabled:1,version:1},
      'existing-owner denial preserves all mapping metadata');
    assert.deepEqual(await db.prepare("SELECT revision,envelope FROM integration_credentials WHERE connection_id='shared-connection' AND purpose='oauth-token'").first(),
      {revision:1,envelope:'synthetic-original-envelope'},'existing-owner denial preserves the stored credential envelope');

    // Protected pair members cannot be revoked through ordinary membership
    // events. Use a valid connection owned by a workspace the target admin
    // does not belong to, preserving the dual-workspace denial check.
    await db.prepare("INSERT INTO workspaces(id,name,slug,created_at,updated_at) VALUES('g6-unrelated','G6 unrelated','g6-unrelated',datetime('now'),datetime('now'))").run();
    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES('unrelated-connection','google_calendar','ACTIVE',1,1,1,'g6-unrelated',?,?)`).bind(adminA.userId,adminA.userId).run();
    const deniedReplacement = await putMapping(adminB, 'smart_home', 1, 'unrelated-connection');
    assert.equal(deniedReplacement.status, 403,
      'workspace-B Super Admin without authority in the connection-owning workspace cannot use it');
    assert.match((await deniedReplacement.json() as {detail?:string}).detail ?? '', /Mapping unavailable — owner-business authorization required\./);
    assert.deepEqual(await db.prepare("SELECT connection_id,provider_resource_id,display_label,enabled,version FROM integration_workspace_mappings WHERE workspace_id='smart_home'").first(),
      { connection_id: 'shared-connection', provider_resource_id: 'calendar-shared', display_label: 'Shared', enabled: 1, version: 1 },
      'unauthorized replacement must preserve existing mapping metadata');
    assert.deepEqual(await db.prepare("SELECT revision,envelope FROM integration_credentials WHERE connection_id='shared-connection' AND purpose='oauth-token'").first(),
      { revision: 1, envelope: 'synthetic-original-envelope' }, 'mapping denial must not alter owner credentials');

    await db.prepare("UPDATE integration_connections SET state='DISCONNECTED',revision=revision+1 WHERE connection_id='shared-connection'").run();
    assert.equal((await putMapping(adminB, 'smart_home', 1, 'shared-connection', false)).status, 204,
      'the existing shared mapping can be disabled after its connection is disconnected');
    assert.equal((await db.prepare("SELECT enabled,connection_id,version FROM integration_workspace_mappings WHERE workspace_id='smart_home'").first<{enabled:number;connection_id:string;version:number}>())?.enabled, 0);
    assert.equal((await db.prepare("SELECT connection_id,version FROM integration_workspace_mappings WHERE workspace_id='smart_home'").first<{connection_id:string;version:number}>())?.version, 2);
    assert.equal((await putMapping(adminB, 'smart_home', 2, 'shared-connection', true)).status, 412,
      'disconnected mapping cannot be re-enabled');
    assert.equal((await putMapping(adminB, 'cctv', 0, 'shared-connection', false)).status, 412,
      'a disconnected connection cannot be introduced as a new disabled mapping');

    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES('replacement-connection','google_calendar','ACTIVE',1,2,2,'solarcell',?,?)`).bind(adminA.userId, adminA.userId).run();
    assert.equal((await putMapping(adminB, 'smart_home', 2, 'replacement-connection', true)).status, 204,
      'active replacement succeeds with the current version');
    assert.equal((await putMapping(adminB, 'smart_home', 2, 'replacement-connection', true)).status, 412,
      'stale version is fenced after replacement');
    const mapping = await db.prepare("SELECT connection_id,enabled,version FROM integration_workspace_mappings WHERE workspace_id='smart_home'").first<{connection_id:string;enabled:number;version:number}>();
    assert.deepEqual(mapping, { connection_id: 'replacement-connection', enabled: 1, version: 3 });
    assert.deepEqual((await db.prepare("SELECT mapping_version FROM integration_mapping_events WHERE workspace_id='smart_home' ORDER BY mapping_version").all<{mapping_version:number}>()).results.map(row => row.mapping_version), [1, 2, 3]);

    // Competing updates with the same exact version must create one winner and
    // one durable mapping event, not two sequential-looking successes.
    const concurrent = await Promise.all([
      putMapping(adminB, 'smart_home', 3, 'replacement-connection'),
      putMapping(adminB, 'smart_home', 3, 'replacement-connection'),
    ]);
    assert.deepEqual(concurrent.map(response => response.status).sort(), [204, 412]);
    assert.deepEqual((await db.prepare("SELECT mapping_version FROM integration_mapping_events WHERE workspace_id='smart_home' ORDER BY mapping_version").all<{mapping_version:number}>()).results.map(row => row.mapping_version), [1, 2, 3, 4]);

    await db.prepare(`INSERT INTO integration_credentials(connection_id,purpose,revision,key_id,envelope,request_id,created_at_ms,updated_at_ms,updated_by_user_id)
      VALUES('replacement-connection','oauth-token',1,'synthetic-key','replacement-original-envelope','seed',3,3,?)`).bind(adminA.userId).run();

    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES('proposal-race-connection','google_calendar','ACTIVE',1,3,3,'cctv',?,?)`).bind(adminB.userId,adminB.userId).run();
    let proposedOwnerLost=false;
    const proposedRaceEnv={...env,DB:{prepare:(sql:string)=>{
      const statement=db.prepare(sql);
      return {bind:(...params:unknown[])=>{
        const bound=statement.bind(...params as never[]);
        if(!sql.includes('FROM integration_connections c WHERE c.connection_id=? AND EXISTS('))return bound;
        return {first:async()=>{
          const result=await bound.first<{allowed:number}>();
          if(result?.allowed===1&&!proposedOwnerLost){proposedOwnerLost=true;
            await db.prepare("UPDATE privileged_identity_approvals SET revoked_at='2026-12-31',revoked_by='fixture-proposed-owner' WHERE user_id=? AND workspace_id='cctv' AND role='super_admin' AND revoked_at IS NULL").bind(adminB.userId).run();}
          return result;
        }};
      }};
    }}} as any;
    const proposedRace=await handleIntegrations(new Request('https://local.invalid/api',{method:'PUT',headers:{'If-Match':'"4"','Content-Type':'application/json'},
      body:JSON.stringify({provider_resource_id:'proposal-race',display_label:'Attempt',connection_id:'proposal-race-connection',enabled:true})}),
      proposedRaceEnv,'smart_home',['mappings','google_calendar','calendar_target'],'req-proposed-owner-race',authFor(adminB));
    assert.equal(proposedOwnerLost,true,'proposed-owner approval is revoked after successful preflight');
    assert.equal(proposedRace.status,403,'proposed-owner race returns generic unavailable');
    assert.match((await proposedRace.json() as {detail?:string}).detail??'',/Mapping unavailable/);
    assert.deepEqual(await db.prepare("SELECT connection_id,provider_resource_id,display_label,enabled,version FROM integration_workspace_mappings WHERE workspace_id='smart_home'").first(),
      {connection_id:'replacement-connection',provider_resource_id:'calendar-shared',display_label:'Shared',enabled:1,version:4});
    assert.deepEqual(await db.prepare("SELECT revision,envelope FROM integration_credentials WHERE connection_id='replacement-connection' AND purpose='oauth-token'").first(),
      {revision:1,envelope:'replacement-original-envelope'},'proposed-owner race preserves existing credential envelope');

    let targetAuthorityLost=false;
    const targetRaceEnv={...env,DB:{prepare:(sql:string)=>{
      const statement=db.prepare(sql);
      return {bind:(...params:unknown[])=>{
        const bound=statement.bind(...params as never[]);
        if(!sql.includes('INSERT INTO integration_workspace_mappings'))return bound;
        return {all:async()=>{
          if(!targetAuthorityLost){targetAuthorityLost=true;
            await db.prepare("UPDATE privileged_identity_approvals SET revoked_at='2026-12-31',revoked_by='fixture-target' WHERE user_id=? AND workspace_id='smart_home' AND role='super_admin' AND revoked_at IS NULL").bind(adminB.userId).run();}
          return bound.all();
        }};
      }};
    }}} as any;
    const targetRace=await handleIntegrations(new Request('https://local.invalid/api',{method:'PUT',headers:{'If-Match':'"4"','Content-Type':'application/json'},
      body:JSON.stringify({provider_resource_id:'target-race',display_label:'Attempt',connection_id:'replacement-connection',enabled:true})}),
      targetRaceEnv,'smart_home',['mappings','google_calendar','calendar_target'],'req-target-authority-race',authFor(adminB));
    assert.equal(targetAuthorityLost,true,'target approval is revoked immediately before the guarded mapping write');
    assert.equal(targetRace.status,403,'target-authority race returns generic unavailable');
    assert.match((await targetRace.json() as {detail?:string}).detail??'',/Mapping unavailable/);
    assert.deepEqual(await db.prepare("SELECT connection_id,provider_resource_id,display_label,enabled,version FROM integration_workspace_mappings WHERE workspace_id='smart_home'").first(),
      {connection_id:'replacement-connection',provider_resource_id:'calendar-shared',display_label:'Shared',enabled:1,version:4});
    assert.deepEqual(await db.prepare("SELECT revision,envelope FROM integration_credentials WHERE connection_id='replacement-connection' AND purpose='oauth-token'").first(),
      {revision:1,envelope:'replacement-original-envelope'},'target-authority race preserves existing credential envelope');
  } finally { await harness.close(); }
});

test('G6 existing-owner preflight race is fenced and GET hides owner-unavailable mappings on isolated disposable D1', { timeout: 90_000 }, async t => {
  const dir=mkdtempSync(join(tmpdir(),'cabms-g6-owner-race-d1-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const migrationsDir=join(dir,'migrations');mkdirSync(migrationsDir);
  for(const migration of loadVerifiedMigrations())writeFileSync(join(migrationsDir,migration.name),migration.bytes);
  const fixture=await import('../support/firebaseTokens.ts').then(m=>m.createFirebaseFixture());
  const name=`g6-owner-race-${randomUUID()}`;
  const config=join(dir,'wrangler.json');
  writeFileSync(config,JSON.stringify({name,main:resolve('tests/support/worker.ts'),compatibility_date:'2026-10-28',compatibility_flags:['nodejs_compat'],
    d1_databases:[{binding:'DB',database_name:'g6-owner-race-disposable',database_id:randomUUID(),migrations_dir:migrationsDir}],
    vars:{ENVIRONMENT:'test',TEST_PUBLIC_JWKS:JSON.stringify(fixture.jwks()),TEST_RUN_ID:randomUUID(),TEST_SETUP_SECRET:randomUUID()}}));
  const harness=createTestHarness({workers:[{configPath:config}]});
  try{
    await harness.listen();
    const worker=harness.getWorker(name);await worker.applyD1Migrations('DB');
    const db:D1Database=(await worker.getEnv()).DB;
    await installG01TestAuthFixtures(db);
    const actor=G01_TEST_AUTH.superAdminSecond;
    const auth={authenticateRequest:async()=>({userId:actor.userId,providerSubjectId:actor.uid})} as any;
    const env={DB:db,ENVIRONMENT:'test'} as any;
    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES('race-existing-owner','google_calendar','ACTIVE',1,1,1,'solarcell',?,?),
            ('race-proposed-owner','google_calendar','ACTIVE',1,1,1,'smart_home',?,?)`)
      .bind(G01_TEST_AUTH.superAdmin.userId,G01_TEST_AUTH.superAdmin.userId,actor.userId,actor.userId).run();
    const put=(connectionId:string,version:number)=>handleIntegrations(new Request('https://local.invalid/api',{method:'PUT',
      headers:{'If-Match':`"${version}"`,'Content-Type':'application/json'},
      body:JSON.stringify({provider_resource_id:'race-resource',display_label:'Race target',connection_id:connectionId,enabled:true})}),
      env,'smart_home',['mappings','google_calendar','calendar_target'],'req-existing-owner-race',auth);
    assert.equal((await put('race-existing-owner',0)).status,204,'actor initially maps a connection from the Solarcell owner workspace');
    await db.prepare(`INSERT INTO integration_credentials(connection_id,purpose,revision,key_id,envelope,request_id,created_at_ms,updated_at_ms,updated_by_user_id)
      VALUES('race-existing-owner','oauth-token',1,'synthetic-key','owner-race-envelope','seed',1,1,?)`).bind(actor.userId).run();

    // A second, independently authorized mapping must not leak when the first owner is unavailable.
    await db.prepare(`INSERT INTO integration_connections(connection_id,provider,state,revision,created_at_ms,updated_at_ms,authorized_workspace_id,authorized_by_user_id,updated_by_user_id)
      VALUES('race-accessible-gmail','gmail','ACTIVE',1,1,1,'smart_home',?,?)`).bind(actor.userId,actor.userId).run();
    await db.prepare(`INSERT INTO integration_workspace_mappings(workspace_id,provider,mapping_kind,provider_resource_id,display_label,connection_id,enabled,version,updated_by_user_id,updated_at_ms)
      VALUES('smart_home','gmail','sender_identity','synthetic-sender','Visible before revocation','race-accessible-gmail',1,1,?,1)`).bind(actor.userId).run();
    const available=await handleIntegrations(new Request('https://local.invalid/api'),env,'smart_home',[],'req-two-mappings',auth);
    const availableBody=await available.json() as {mappings:unknown[]};
    assert.equal(availableBody.mappings.length,2,'both authorized mappings are visible before authority loss');

    let lostExistingOwner=false;
    const racingEnv={...env,DB:{prepare:(sql:string)=>{
      const statement=db.prepare(sql);
      return {bind:(...params:unknown[])=>{
        const bound=statement.bind(...params as never[]);
        if(!sql.includes('FROM integration_workspace_mappings m')||!sql.includes('JOIN integration_connections c')||!sql.includes('AS allowed'))return bound;
        return {first:async()=>{
          const result=await bound.first<{allowed:number}>();
          if(result?.allowed===1&&!lostExistingOwner){lostExistingOwner=true;
            await db.prepare("UPDATE privileged_identity_approvals SET revoked_at='2026-12-31',revoked_by='fixture-existing-owner-race' WHERE user_id=? AND workspace_id='solarcell' AND role='super_admin' AND revoked_at IS NULL").bind(actor.userId).run();}
          return result;
        }};
      }};
    }}} as any;
    const race=await handleIntegrations(new Request('https://local.invalid/api',{method:'PUT',headers:{'If-Match':'"1"','Content-Type':'application/json'},
      body:JSON.stringify({provider_resource_id:'attempted-race',display_label:'Attempt',connection_id:'race-proposed-owner',enabled:true})}),
      racingEnv,'smart_home',['mappings','google_calendar','calendar_target'],'req-existing-owner-race',auth);
    assert.equal(lostExistingOwner,true,'existing-owner authority is removed after its positive preflight');
    assert.equal(race.status,403,'existing-owner write race is generically denied');
    assert.match((await race.json() as {detail?:string}).detail??'',/Mapping unavailable/);
    assert.deepEqual(await db.prepare("SELECT connection_id,provider_resource_id,display_label,enabled,version FROM integration_workspace_mappings WHERE workspace_id='smart_home' AND provider='google_calendar'").first(),
      {connection_id:'race-existing-owner',provider_resource_id:'race-resource',display_label:'Race target',enabled:1,version:1},
      'guarded write preserves the existing mapping metadata');
    assert.deepEqual(await db.prepare("SELECT revision,envelope FROM integration_credentials WHERE connection_id='race-existing-owner' AND purpose='oauth-token'").first(),
      {revision:1,envelope:'owner-race-envelope'},'guarded write preserves owner credential envelope');

    const unavailable=await handleIntegrations(new Request('https://local.invalid/api'),env,'smart_home',[],'req-owner-unavailable-read',auth);
    assert.deepEqual(await unavailable.json(),{mappings:[],provider_status:'NOT_VERIFIED',mapping_status:'UNAVAILABLE_OWNER_AUTHORITY'},
      'GET after owner authority loss does not reveal mapping metadata');
  }finally{await harness.close();}
});
