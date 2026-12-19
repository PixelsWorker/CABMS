/** Exact-target bootstrap operator for this workstation's local cabms-dev D1 only. */
import { createHash, createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  activeLocalDevTargetId,
  hashActiveDevDatabaseFiles,
  openActiveLocalDevPairTarget,
  runModeAProtectedAdminPairEnrollment,
  type ActiveLocalDevPairTargetConfig,
} from './protectedAdminPairCli.ts';
import { LocalD1Database } from '../../backend/db/d1.ts';
import { signProtectedAdminPairManifest, type ProtectedAdminPairManifest, type SignedProtectedAdminPairManifest } from './approvalManifest.ts';

const OPERATOR_HOME=path.resolve('D:/Projects/CABMS/worktree/scratch/cabms-dev-protected-pair-20261216');

interface ActiveDevPairOperatorConfig extends ActiveLocalDevPairTargetConfig {
  mode:'active-local-development-only';
  trusted_key_id:string;
  trusted_public_key_path:string;
  private_key_path:string;
  signed_manifest_path:string;
  operator_uid:string;
  slot_1_user_id:string;
  slot_1_uid:string;
  slot_2_user_id:string;
  slot_2_uid:string;
}

export function parseActiveDevPairArgs(args:readonly string[]):{configPath:string;mode:'dry-run'|'apply';confirmedTargetId?:string}{
  const values=new Map<string,string>();let mode:'dry-run'|'apply'='dry-run';
  for(let i=0;i<args.length;i++){
    const arg=args[i];
    if(arg==='--dry-run'){if(values.has('--mode'))throw new Error('Conflicting active-dev pair modes');values.set('--mode','dry-run');continue;}
    if(arg==='--apply'){if(values.has('--mode'))throw new Error('Conflicting active-dev pair modes');mode='apply';values.set('--mode','apply');continue;}
    if(!arg.startsWith('--')||i+1>=args.length||args[i+1].startsWith('--')||values.has(arg))throw new Error('Malformed active-dev pair arguments');
    values.set(arg,args[++i]);
  }
  const configPath=values.get('--config');if(!configPath)throw new Error('Missing --config');
  if(mode==='apply'&&!values.get('--confirm-target'))throw new Error('Active-dev apply requires exact --confirm-target');
  if(mode==='dry-run'&&values.has('--confirm-target'))throw new Error('--confirm-target is valid only with --apply');
  return {configPath,mode,confirmedTargetId:values.get('--confirm-target')};
}

export async function runActiveDevProtectedAdminPair(args:readonly string[]):Promise<Record<string,unknown>>{
  const parsed=parseActiveDevPairArgs(args);
  const configPath=path.resolve(parsed.configPath);
  assertPathWithin(configPath,OPERATOR_HOME,'ACTIVE_DEV_OPERATOR_CONFIG_OUTSIDE_HOME');
  const config=JSON.parse(readFileSync(configPath,'utf8')) as ActiveDevPairOperatorConfig;
  validateOperatorConfig(config,configPath);
  const privatePem=readFileSync(config.private_key_path);
  const publicPem=readFileSync(config.trusted_public_key_path);
  const privateKey=createPrivateKey(privatePem);const publicKey=createPublicKey(publicPem);
  if(privateKey.asymmetricKeyType!=='ed25519'||publicKey.asymmetricKeyType!=='ed25519')throw new Error('ACTIVE_DEV_OWNER_KEY_MUST_BE_ED25519');
  const derivedPublic=createPublicKey(privateKey).export({type:'spki',format:'der'});
  const trustedPublic=publicKey.export({type:'spki',format:'der'});
  if(!Buffer.from(derivedPublic).equals(Buffer.from(trustedPublic)))throw new Error('ACTIVE_DEV_OWNER_KEYPAIR_MISMATCH');
  const derivedKeyId=`cabms-dev-owner-${createHash('sha256').update(trustedPublic).digest('hex').slice(0,16)}`;
  if(config.trusted_key_id!==derivedKeyId)throw new Error('ACTIVE_DEV_OWNER_KEY_ID_MISMATCH');

  const target=await openActiveLocalDevPairTarget(config);
  try{
    if(!(target.db instanceof LocalD1Database))throw new Error('ACTIVE_DEV_TARGET_MUST_USE_LOCAL_SQLITE_ADAPTER');
    const expected={targetId:target.targetId,firebaseProjectId:'cabms-dev',operatorUid:config.operator_uid};
    let signed:SignedProtectedAdminPairManifest;
    if(existsSync(config.signed_manifest_path)){
      signed=JSON.parse(readFileSync(config.signed_manifest_path,'utf8')) as SignedProtectedAdminPairManifest;
    }else{
      if(parsed.mode==='apply')throw new Error('ACTIVE_DEV_SIGNED_MANIFEST_MISSING');
      const issued=Date.now();const operationId=`op_${randomUUID()}`;
      const manifest:ProtectedAdminPairManifest={
        operation_id:operationId,nonce:randomUUID(),audit_reference:`audit_${randomUUID()}`,operation_kind:'BOOTSTRAP',generation:1,
        target_id:target.targetId,firebase_project_id:'cabms-dev',owner_authorization_reference:`owner-local-dev-approval:${operationId}`,
        operator_uid:config.operator_uid,slot_1_user_id:config.slot_1_user_id,slot_1_uid:config.slot_1_uid,
        slot_2_user_id:config.slot_2_user_id,slot_2_uid:config.slot_2_uid,
        workspace_scope:JSON.stringify(['cctv','smart_home','solarcell']),permitted_action:'bootstrap_protected_admin_pair',
        issued_at:new Date(issued).toISOString(),expires_at:new Date(issued+10*60_000).toISOString(),signing_key_id:config.trusted_key_id,
      };
      signed=signProtectedAdminPairManifest(manifest,privateKey);
      writeFileSync(config.signed_manifest_path,`${JSON.stringify(signed,null,2)}\n`,{flag:'wx',mode:0o600});
    }
    if(signed.signing_key_id!==config.trusted_key_id||signed.manifest.target_id!==target.targetId)
      throw new Error('ACTIVE_DEV_MANIFEST_TARGET_OR_TRUST_MISMATCH');
    const trustedKeys={[config.trusted_key_id]:publicKey};
    if(parsed.mode==='apply'&&parsed.confirmedTargetId!==target.targetId)throw new Error('ACTIVE_DEV_TARGET_CONFIRMATION_MISMATCH');
    const result=await target.db.withImmediateTransaction(async()=>{
      const currentTargetId=activeLocalDevTargetId(config.databasePath,hashActiveDevDatabaseFiles(config.databasePath));
      if(currentTargetId!==target.targetId)throw new Error('ACTIVE_DEV_DATABASE_CHANGED_AFTER_TARGET_IDENTIFICATION');
      const dryRun=await runModeAProtectedAdminPairEnrollment(target.db,signed,trustedKeys,expected,
        {dryRun:true,allowExactUnpinnedMappings:true});
      if(parsed.mode!=='apply')return dryRun;
      return runModeAProtectedAdminPairEnrollment(target.db,signed,trustedKeys,expected,
        {apply:true,confirmedTargetId:parsed.confirmedTargetId,allowExactUnpinnedMappings:true});
    });
    return {status:result.status,target_id:target.targetId,firebase_project_id:'cabms-dev',operation_id:result.operationId,
      user_ids:result.adminUserIds,workspace_scope:result.workspaceScope,manifest_path:config.signed_manifest_path};
  }finally{target.close();}
}

function validateOperatorConfig(config:ActiveDevPairOperatorConfig,configPath:string):void{
  if(config.mode!=='active-local-development-only')throw new Error('ACTIVE_DEV_OPERATOR_MODE_REQUIRED');
  if(config.firebaseProjectId!=='cabms-dev'||config.databaseName!=='cabms-d1-dev'||config.configuredDatabaseId!=='cabms-d1-dev-local'||
    config.databaseBinding!=='DB'||config.workerPort!==8788)throw new Error('ACTIVE_DEV_OPERATOR_TARGET_CONFIGURATION_MISMATCH');
  if(path.resolve(configPath)!==path.resolve(OPERATOR_HOME,'dev-pair-config.json'))throw new Error('ACTIVE_DEV_OPERATOR_CONFIG_PATH_MISMATCH');
  for(const [candidate,label] of [[config.private_key_path,'private key'],[config.trusted_public_key_path,'trusted public key'],
    [config.signed_manifest_path,'signed manifest']] as const)assertPathWithin(candidate,OPERATOR_HOME,`ACTIVE_DEV_${label.toUpperCase().replaceAll(' ','_')}_OUTSIDE_HOME`);
  for(const candidate of [configPath,config.private_key_path,config.trusted_public_key_path]){
    const stat=lstatSync(candidate);if(stat.isSymbolicLink()||realpathSync(candidate)!==path.resolve(candidate))throw new Error('ACTIVE_DEV_OPERATOR_FILE_REDIRECTED');
  }
  const db=lstatSync(config.databasePath);if(!db.isFile()||db.isSymbolicLink()||db.nlink!==1)throw new Error('ACTIVE_DEV_DATABASE_MUST_BE_SINGLE_REGULAR_FILE');
}

function assertPathWithin(candidate:string,root:string,errorCode:string):void{
  const resolved=path.resolve(candidate);const base=path.resolve(root);const rel=path.relative(base,resolved);
  if(!rel||rel==='..'||rel.startsWith(`..${path.sep}`)||path.isAbsolute(rel))throw new Error(errorCode);
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  runActiveDevProtectedAdminPair(process.argv.slice(2)).then(receipt=>process.stdout.write(`${JSON.stringify(receipt)}\n`)).catch(error=>{
    process.stderr.write(`${error instanceof Error?error.message:'Active dev pair operation failed'}\n`);process.exitCode=1;
  });
}
