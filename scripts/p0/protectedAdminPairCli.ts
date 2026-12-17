/** Target-bound Mode A wrapper for the owner-signed protected-admin pair action. */
import type { D1Database } from '../../backend/db/d1.ts';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { isDisposableInMemoryD1, LocalD1Database } from '../../backend/db/d1.ts';
import {
  verifyProtectedAdminPairManifest,
  type PairVerificationExpectations,
  type SignedProtectedAdminPairManifest,
  type TrustedApprovalSigningKeys,
} from './approvalManifest.ts';
import { bootstrapProtectedAdminPair, inspectBootstrapMappings } from './protectedAdminPairEnrollment.ts';

export type PairBootstrapReceipt =
  | { status:'DRY_RUN'; targetId:string; firebaseProjectId:string; operationId:string; adminUserIds:readonly [string,string]; workspaceScope:readonly string[] }
  | { status:'SUCCESS'; targetId:string; firebaseProjectId:string; operationId:string; adminUserIds:readonly [string,string]; workspaceScope:readonly string[] };

export interface PersistentPairTarget {
  readonly db:D1Database;
  readonly targetId:string;
  readonly firebaseProjectId:string;
  close():void;
}

const persistentPairTargets = new WeakMap<D1Database, {targetId:string;firebaseProjectId:string}>();

const ACTIVE_DEV_PROJECT='cabms-dev';
const ACTIVE_DEV_DB_NAME='cabms-d1-dev';
const ACTIVE_DEV_DB_CONFIG_ID='cabms-d1-dev-local';
const ACTIVE_DEV_WORKER_PORT=8788;
const ACTIVE_DEV_PERSISTENCE_ROOT=path.resolve('D:/Projects/CABMS/worktree/scratch/full-uiux-completion-runtime-20261214');
const ACTIVE_DEV_DATABASE_PATH=path.join(ACTIVE_DEV_PERSISTENCE_ROOT,'v3/d1/miniflare-D1DatabaseObject/6a8d1842713795abb9329b2450df812b24d9e39538311b83c3e2088e14e09f70.sqlite');
const ACTIVE_DEV_ENV_FILE=path.resolve('D:/Projects/CABMS/dev.env');
const ACTIVE_DEV_WRANGLER_CONFIG=path.resolve('D:/Projects/CABMS/worktree/full-uiux-completion/wrangler.jsonc');

export interface ActiveLocalDevPairTargetConfig {
  persistenceRoot:string; databasePath:string; wranglerConfigPath:string; devEnvFile:string;
  databaseBinding:string; databaseName:string; configuredDatabaseId:string; firebaseProjectId:string; workerPort:number;
}

export function activeLocalDevTargetId(databasePath:string,fileSha256:string):string {
  const normalized=path.resolve(databasePath).replaceAll('\\','/').toLowerCase();
  const pathFingerprint=createHash('sha256').update(normalized,'utf8').digest('hex');
  if(!/^[a-f0-9]{64}$/.test(fileSha256)) throw new Error('ACTIVE_DEV_DATABASE_FINGERPRINT_INVALID');
  return `active-local-d1:${pathFingerprint}:${fileSha256}`;
}

/** Exact-target dev-only path. The disposable-persistence adapter remains the only other local target. */
export async function openActiveLocalDevPairTarget(input:ActiveLocalDevPairTargetConfig):Promise<PersistentPairTarget>{
  const exacts:Array<[unknown,unknown,string]>=[
    [input.firebaseProjectId,ACTIVE_DEV_PROJECT,'Firebase project'],
    [input.persistenceRoot,ACTIVE_DEV_PERSISTENCE_ROOT,'persistence root'],
    [input.databasePath,ACTIVE_DEV_DATABASE_PATH,'database file'],
    [input.devEnvFile,ACTIVE_DEV_ENV_FILE,'dev environment file'],
    [input.wranglerConfigPath,ACTIVE_DEV_WRANGLER_CONFIG,'Wrangler configuration'],
    [input.databaseBinding,'DB','database binding'],[input.databaseName,ACTIVE_DEV_DB_NAME,'database name'],
    [input.configuredDatabaseId,ACTIVE_DEV_DB_CONFIG_ID,'configured local database ID'],
    [input.workerPort,ACTIVE_DEV_WORKER_PORT,'Worker port'],
  ];
  for(const [actual,expected,label] of exacts) if(actual!==expected) throw new Error(`ACTIVE_DEV_${label.toUpperCase().replaceAll(' ','_')}_MISMATCH`);
  assertUnredirectedPath(input.persistenceRoot,'ACTIVE_DEV_PERSISTENCE_ROOT_REDIRECTED');
  assertUnredirectedPath(input.databasePath,'ACTIVE_DEV_DATABASE_PATH_REDIRECTED');
  assertUnredirectedPath(input.devEnvFile,'ACTIVE_DEV_ENV_FILE_REDIRECTED');
  assertUnredirectedPath(input.wranglerConfigPath,'ACTIVE_DEV_WRANGLER_CONFIG_REDIRECTED');
  const dbRel=path.relative(realpathSync(input.persistenceRoot),realpathSync(input.databasePath));
  if(!dbRel||dbRel==='..'||dbRel.startsWith(`..${path.sep}`)||path.isAbsolute(dbRel)) throw new Error('ACTIVE_DEV_DATABASE_OUTSIDE_PERSISTENCE_ROOT');
  const wrangler=JSON.parse(readFileSync(input.wranglerConfigPath,'utf8')) as {
    vars?:Record<string,string>;env?:{dev?:{vars?:Record<string,string>;d1_databases?:Array<{binding?:string;database_name?:string;database_id?:string}>}};
  };
  const dev=wrangler.env?.dev;
  const binding=dev?.d1_databases?.find(item=>item.binding===input.databaseBinding);
  if(dev?.vars?.ENVIRONMENT!=='development'||dev.vars.FIREBASE_PROJECT_ID!==ACTIVE_DEV_PROJECT||
    binding?.database_name!==ACTIVE_DEV_DB_NAME||binding.database_id!==ACTIVE_DEV_DB_CONFIG_ID)
    throw new Error('ACTIVE_DEV_WRANGLER_BINDING_MISMATCH');
  const stat=lstatSync(input.databasePath);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1) throw new Error('ACTIVE_DEV_DATABASE_MUST_BE_SINGLE_REGULAR_FILE');
  const sqlite=new DatabaseSync(input.databasePath);
  try{
    sqlite.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    const journal=(sqlite.prepare('PRAGMA journal_mode').get() as {journal_mode?:string}|undefined)?.journal_mode;
    if(journal!=='wal')throw new Error('ACTIVE_DEV_D1_REQUIRES_WAL_FOR_LIVE_OPERATOR');
    const integrity=(sqlite.prepare('PRAGMA integrity_check').get() as {integrity_check?:string}|undefined)?.integrity_check;
    const fk=sqlite.prepare('PRAGMA foreign_key_check').all();
    if(integrity!=='ok'||fk.length) throw new Error('ACTIVE_DEV_D1_INTEGRITY_CHECK_FAILED');
    const migration=sqlite.prepare("SELECT 1 AS ok FROM d1_migrations WHERE name='0037_protected_user_management.sql'").get();
    if(!migration) throw new Error('ACTIVE_DEV_D1_REQUIRED_MIGRATION_MISSING');
    const db=new LocalD1Database(sqlite);
    const targetId=await db.withImmediateTransaction(async()=>activeLocalDevTargetId(input.databasePath,hashActiveDevDatabaseFiles(input.databasePath)));
    persistentPairTargets.set(db,{targetId,firebaseProjectId:ACTIVE_DEV_PROJECT});
    let closed=false;
    return {db,targetId,firebaseProjectId:ACTIVE_DEV_PROJECT,close(){if(!closed){closed=true;sqlite.close();}}};
  }catch(error){sqlite.close();throw error;}
}

export function hashActiveDevDatabaseFiles(databasePath:string):string{
  const hash=createHash('sha256');
  const main=readFileSync(databasePath);hash.update('main\0');hash.update(String(main.byteLength));hash.update('\0');hash.update(main);
  const walPath=`${databasePath}-wal`;
  if(existsSync(walPath)){const wal=readFileSync(walPath);hash.update('wal\0');hash.update(String(wal.byteLength));hash.update('\0');hash.update(wal);}
  else hash.update('wal-absent\0');
  return hash.digest('hex');
}

function assertUnredirectedPath(candidate:string,errorCode:string):void{
  const resolved=path.resolve(candidate);
  const real=path.resolve(realpathSync(candidate));
  if(resolved.toLowerCase()!==real.toLowerCase()) throw new Error(errorCode);
}


/**
 * Opens only an explicitly selected disposable Wrangler D1 file under a unique
 * CABMS test directory in the OS temp root. The Worker must be stopped while
 * this adapter holds the SQLite file; close it before restarting Wrangler.
 */
export function openPersistentPairTarget(input:{databasePath:string;isolationRoot:string;wranglerConfigPath:string;databaseBinding:string;targetId:string;firebaseProjectId:string}):PersistentPairTarget {
  if(!input.targetId.trim()||!input.firebaseProjectId.trim()) throw new Error('PAIR_TARGET_IDENTITY_REQUIRED');
  const tempRoot=realpathSync(tmpdir());
  const root=path.resolve(input.isolationRoot),file=path.resolve(input.databasePath);
  const config=path.resolve(input.wranglerConfigPath);
  const rootReal=realpathSync(root),fileReal=realpathSync(file),configReal=realpathSync(config);
  const rootRel=path.relative(tempRoot,rootReal),fileRel=path.relative(rootReal,fileReal);
  if(!path.basename(rootReal).startsWith('cabms-pair-d1-')||!rootRel||rootRel==='..'||rootRel.startsWith(`..${path.sep}`)||path.isAbsolute(rootRel))
    throw new Error('PAIR_TARGET_MUST_BE_UNDER_UNIQUE_DISPOSABLE_TEMP_ROOT');
  if(!fileRel||fileRel==='..'||fileRel.startsWith(`..${path.sep}`)||path.isAbsolute(fileRel))
    throw new Error('PAIR_DATABASE_FILE_OUTSIDE_DISPOSABLE_TARGET');
  const configRel=path.relative(rootReal,configReal);
  if(!configRel||configRel==='..'||configRel.startsWith(`..${path.sep}`)||path.isAbsolute(configRel))
    throw new Error('PAIR_WRANGLER_CONFIG_OUTSIDE_DISPOSABLE_TARGET');
  for(const candidate of [root,file,config]){
    const stat=lstatSync(candidate);
    if(stat.isSymbolicLink()||realpathSync(candidate)!==candidate) throw new Error('PAIR_TARGET_PATH_REDIRECTED');
  }
  const wrangler=JSON.parse(readFileSync(config,'utf8')) as {d1_databases?:Array<{binding?:string;database_id?:string}>;vars?:Record<string,string>};
  const binding=wrangler.d1_databases?.find(item=>item.binding===input.databaseBinding);
  if(!binding||binding.database_id!==input.targetId||wrangler.vars?.FIREBASE_PROJECT_ID!==input.firebaseProjectId)
    throw new Error('PAIR_WRANGLER_TARGET_BINDING_MISMATCH');
  const fileStat=lstatSync(file);
  if(!fileStat.isFile()||fileStat.nlink!==1) throw new Error('PAIR_DATABASE_MUST_BE_SINGLE_REGULAR_FILE');
  const sqlite=new DatabaseSync(file);
  sqlite.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const checkpoint=sqlite.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as {busy?:number}|undefined;
  if(checkpoint?.busy!==undefined&&checkpoint.busy!==0){sqlite.close();throw new Error('PAIR_TARGET_WAL_CHECKPOINT_BUSY');}
  const db=new LocalD1Database(sqlite);
  persistentPairTargets.set(db,{targetId:input.targetId,firebaseProjectId:input.firebaseProjectId});
  let closed=false;
  return {db,targetId:input.targetId,firebaseProjectId:input.firebaseProjectId,close(){if(!closed){closed=true;sqlite.close();}}};
}

export async function runModeAProtectedAdminPairEnrollment(
  db:D1Database,
  signed:SignedProtectedAdminPairManifest,
  trustedKeys:TrustedApprovalSigningKeys,
  expected:PairVerificationExpectations,
  options:{dryRun?:boolean;apply?:boolean;reconcile?:boolean;confirmedTargetId?:string;allowExactUnpinnedMappings?:boolean}={},
):Promise<PairBootstrapReceipt>{
  const persistentTarget=db?persistentPairTargets.get(db):undefined;
  if(!db||(!isDisposableInMemoryD1(db)&&!persistentTarget)||typeof db.prepare!=='function')
    throw new Error('PAIR_MODE_A_REQUIRES_VERIFIED_DISPOSABLE_LOCAL_D1_TARGET');
  if(persistentTarget&&(persistentTarget.targetId!==expected.targetId||persistentTarget.firebaseProjectId!==expected.firebaseProjectId))
    throw new Error('PAIR_TARGET_BINDING_MISMATCH');
  const manifest=verifyProtectedAdminPairManifest(signed,trustedKeys,expected);
  if(options.reconcile===true){
    const reconciled=await reconcileProtectedAdminPairBootstrap(db,signed,trustedKeys,expected);
    if(reconciled.status==='COMMITTED') return {status:'SUCCESS',targetId:manifest.target_id,firebaseProjectId:manifest.firebase_project_id,
      operationId:manifest.operation_id,adminUserIds:[manifest.slot_1_user_id,manifest.slot_2_user_id],workspaceScope:JSON.parse(manifest.workspace_scope)};
    throw new Error(`PAIR_BOOTSTRAP_RECONCILIATION_${reconciled.status}`);
  }
  if(options.apply!==true){
    if(options.dryRun!==true) throw new Error('PAIR_BOOTSTRAP_REQUIRES_DRY_RUN_OR_EXPLICIT_APPLY');
    await inspectPairBootstrapPreconditions(db,manifest,options.allowExactUnpinnedMappings===true);
    return {status:'DRY_RUN',targetId:manifest.target_id,firebaseProjectId:manifest.firebase_project_id,
      operationId:manifest.operation_id,adminUserIds:[manifest.slot_1_user_id,manifest.slot_2_user_id],workspaceScope:JSON.parse(manifest.workspace_scope)};
  }
  if(options.confirmedTargetId!==manifest.target_id||expected.targetId!==manifest.target_id)
    throw new Error('PAIR_BOOTSTRAP_TARGET_CONFIRMATION_MISMATCH');
  const result=await bootstrapProtectedAdminPair(db,signed,trustedKeys,expected,new Date().toISOString(),
    {allowExactUnpinnedMappings:options.allowExactUnpinnedMappings===true});
  const reconciled=await reconcileProtectedAdminPairBootstrap(db,signed,trustedKeys,expected);
  if(reconciled.status!=='COMMITTED') throw new Error(`PAIR_BOOTSTRAP_POSTCONDITION_${reconciled.status}`);
  return {status:'SUCCESS',targetId:manifest.target_id,firebaseProjectId:manifest.firebase_project_id,
    operationId:result.operationId,adminUserIds:result.adminUserIds,workspaceScope:result.workspaceScope};
}

export async function reconcileProtectedAdminPairBootstrap(
  db:D1Database,signed:SignedProtectedAdminPairManifest,trustedKeys:TrustedApprovalSigningKeys,expected:PairVerificationExpectations,
):Promise<{status:'COMMITTED'|'NOT_COMMITTED'|'INCONSISTENT';operationId:string}>{
  const manifest=verifyProtectedAdminPairManifest(signed,trustedKeys,expected);
  const completion=await db.prepare(`SELECT c.target_database_id,c.firebase_project_id,c.owner_authorization_reference,
    e.database_target_id,e.firebase_project_id AS pinned_project
    FROM g01_protected_admin_pair_completions c LEFT JOIN g01_environment_identity e ON e.operation_id=c.operation_id
    WHERE c.operation_id=?`).bind(manifest.operation_id).first<Record<string,string|null>>();
  if(!completion) return {status:'NOT_COMMITTED',operationId:manifest.operation_id};
  if(completion.target_database_id!==manifest.target_id||completion.database_target_id!==manifest.target_id||
      completion.firebase_project_id!==manifest.firebase_project_id||completion.pinned_project!==manifest.firebase_project_id||
      completion.owner_authorization_reference!==manifest.owner_authorization_reference)
    return {status:'INCONSISTENT',operationId:manifest.operation_id};
  const admins=await db.prepare(`SELECT slot,user_id,provider_subject_id FROM g01_protected_firebase_admins
    WHERE operation_id=? AND generation=1 ORDER BY slot`).bind(manifest.operation_id).all<{slot:number;user_id:string;provider_subject_id:string}>();
  if(admins.results.length!==2||admins.results[0].user_id!==manifest.slot_1_user_id||admins.results[0].provider_subject_id!==manifest.slot_1_uid||
      admins.results[1].user_id!==manifest.slot_2_user_id||admins.results[1].provider_subject_id!==manifest.slot_2_uid)
    return {status:'INCONSISTENT',operationId:manifest.operation_id};
  return {status:'COMMITTED',operationId:manifest.operation_id};
}

async function inspectPairBootstrapPreconditions(db:D1Database,manifest:ReturnType<typeof verifyProtectedAdminPairManifest>,allowExactUnpinnedMappings:boolean):Promise<void>{
  const state=await db.prepare(`SELECT (SELECT count(*) FROM g01_protected_admin_pair_operations) AS operations,
    (SELECT count(*) FROM g01_protected_admin_pair_completions) AS completions,
    (SELECT count(*) FROM g01_environment_identity) AS identity`).first<{operations:number;completions:number;identity:number}>();
  if(!state||state.operations||state.completions||state.identity) throw new Error('PAIR_BOOTSTRAP_TARGET_NOT_EMPTY');
  for(const [uid,userId] of [[manifest.slot_1_uid,manifest.slot_1_user_id],[manifest.slot_2_uid,manifest.slot_2_user_id]] as const){
    const user=await db.prepare('SELECT disabled FROM users WHERE id=?').bind(userId).first<{disabled:number}>();
    if(!user||user.disabled!==0) throw new Error('PAIR_BOOTSTRAP_IDENTITY_UNAVAILABLE');
  }
  await inspectBootstrapMappings(db,manifest,allowExactUnpinnedMappings,new Date().toISOString());
}
