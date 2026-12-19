/** Explicit target-bound local protected-pair operator adapter. No remote D1 support. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPersistentPairTarget, runModeAProtectedAdminPairEnrollment } from './protectedAdminPairCli.ts';
import type { SignedProtectedAdminPairManifest } from './approvalManifest.ts';

interface CliInput {
  isolationRoot:string; databasePath:string; wranglerConfigPath:string; databaseBinding:string;
  targetId:string; firebaseProjectId:string; operatorUid:string; manifestPath:string;
  trustedKeyId:string; trustedPublicKeyPath:string; mode:'dry-run'|'apply'|'reconcile'; confirmedTargetId?:string;
}

export function parseProtectedPairLocalArgs(args:readonly string[]):CliInput {
  const values=new Map<string,string>();
  let mode:CliInput['mode']='dry-run';
  for(let i=0;i<args.length;i++){
    const arg=args[i];
    if(arg==='--dry-run'){if(mode!=='dry-run'||values.has('--mode'))throw new Error('Conflicting pair operation modes');values.set('--mode','dry-run');continue;}
    if(arg==='--apply'||arg==='--reconcile'){
      if(values.has('--mode'))throw new Error('Conflicting pair operation modes');
      mode=arg.slice(2) as 'apply'|'reconcile'; values.set('--mode',mode); continue;
    }
    if(!arg.startsWith('--')||i+1>=args.length||args[i+1].startsWith('--'))throw new Error('Malformed protected-pair arguments');
    if(values.has(arg))throw new Error(`Duplicate argument ${arg}`);
    values.set(arg,args[++i]);
  }
  const required=['--isolation-root','--database','--config','--binding','--target-id','--firebase-project-id','--operator-uid','--manifest','--trusted-key-id','--trusted-public-key'];
  for(const name of required)if(!values.get(name)?.trim())throw new Error(`Missing required argument ${name}`);
  if(mode==='apply'&&values.get('--confirm-target')!==values.get('--target-id'))throw new Error('Apply requires --confirm-target matching --target-id');
  if(mode!=='apply'&&values.has('--confirm-target'))throw new Error('--confirm-target is valid only with --apply');
  return {isolationRoot:values.get('--isolation-root')!,databasePath:values.get('--database')!,wranglerConfigPath:values.get('--config')!,databaseBinding:values.get('--binding')!,
    targetId:values.get('--target-id')!,firebaseProjectId:values.get('--firebase-project-id')!,operatorUid:values.get('--operator-uid')!,manifestPath:values.get('--manifest')!,
    trustedKeyId:values.get('--trusted-key-id')!,trustedPublicKeyPath:values.get('--trusted-public-key')!,mode,confirmedTargetId:values.get('--confirm-target')};
}

export async function runProtectedAdminPairLocal(args:readonly string[]):Promise<Record<string,unknown>> {
  const input=parseProtectedPairLocalArgs(args);
  const signed=JSON.parse(readFileSync(input.manifestPath,'utf8')) as SignedProtectedAdminPairManifest;
  if(signed.signing_key_id!==input.trustedKeyId)throw new Error('Manifest signing key ID does not match trusted key selection');
  const publicKey=readFileSync(input.trustedPublicKeyPath,'utf8');
  const target=openPersistentPairTarget({databasePath:input.databasePath,isolationRoot:input.isolationRoot,wranglerConfigPath:input.wranglerConfigPath,
    databaseBinding:input.databaseBinding,targetId:input.targetId,firebaseProjectId:input.firebaseProjectId});
  try{
    const receipt=await runModeAProtectedAdminPairEnrollment(target.db,signed,{[input.trustedKeyId]:publicKey},
      {targetId:input.targetId,firebaseProjectId:input.firebaseProjectId,operatorUid:input.operatorUid},
      input.mode==='dry-run'?{dryRun:true}:input.mode==='reconcile'?{reconcile:true}:{apply:true,confirmedTargetId:input.confirmedTargetId});
    return {status:receipt.status,target_id:receipt.targetId,firebase_project_id:receipt.firebaseProjectId,operation_id:receipt.operationId,
      workspace_scope:receipt.workspaceScope};
  }finally{target.close();}
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  runProtectedAdminPairLocal(process.argv.slice(2)).then(receipt=>process.stdout.write(`${JSON.stringify(receipt)}\n`)).catch(error=>{
    process.stderr.write(`${error instanceof Error?error.message:'Protected pair operation failed'}\n`); process.exitCode=1;
  });
}
