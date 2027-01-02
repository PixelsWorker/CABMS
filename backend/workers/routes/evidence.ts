import type { Env } from '../../types.ts';
import { authorizeWorkspaceAccess, type AuthenticationService } from '../auth.ts';
import { complianceProblem, complianceStorageProblem } from '../../modules/compliance/problems.ts';
import { detectPhotoMediaType, finalizePhoto, inspectPhoto, photoDigest } from '../../modules/compliance/photoEvidence.ts';
import { currentMembership, fingerprint } from './complianceJobs.ts';
import { approvedMembership } from '../privilegedApproval.ts';

async function boundedBody(request:Request,limit:number) {
  if (!request.body || Number(request.headers.get('content-length'))>limit) return null;
  const reader=request.body.getReader();
  const parts:Uint8Array[]=[];
  let length=0;
  for (;;) {
    const chunk=await reader.read();
    if(chunk.done) break;
    length+=chunk.value.length;
    if(length>limit){await reader.cancel();return null;}
    parts.push(chunk.value);
  }
  const bytes=new Uint8Array(length);
  let offset=0;
  for(const part of parts){bytes.set(part,offset);offset+=part.length;}
  return bytes;
}

export async function handleEvidence(request:Request,env:Env,authentication:AuthenticationService,requestId:string,match:RegExpExecArray) {
  const [,workspace,job,encodedSlot,id,action]=match;
  const slot=decodeURIComponent(encodedSlot);
  const fail=(code:Parameters<typeof complianceProblem>[0])=>complianceProblem(code,requestId);
  const auth=await authentication.authenticateRequest(env.DB,request,env);
  if(!auth)return fail('AUTHENTICATION_REQUIRED');
  const actingWorkspace=new URL(request.url).searchParams.get('acting_workspace_id')??workspace;
  const member=await authorizeWorkspaceAccess(env.DB,actingWorkspace,auth);
  if(!member)return fail('ACTION_DENIED');
  const store=env.PRIVATE_EVIDENCE;
  if(!store)return fail('TEMPORARILY_UNAVAILABLE');
  const db=env.DB;
  const scope=[workspace,job,slot];
  const who=[workspace,auth.userId,auth.providerSubjectId,member.role];
  const participant=actingWorkspace!==workspace;
  // Participant writes belong solely to the explicitly assigned performer.
  // Reads may also be made by the current occurrence-specific signer or an
  // authorized administrator; no primary-workspace membership is implied.
  const participantRead=request.method==='GET';
  const access=participant?`FROM compliance_jobs j JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id
    JOIN cross_company_compliance_assignment_current a ON a.primary_workspace_id=q.workspace_id AND a.job_id=q.job_id
      AND a.occurrence_key=q.occurrence_key AND a.revision_id=q.revision_id AND a.state='ASSIGNED'
    JOIN cross_company_participation p ON p.primary_workspace_id=a.primary_workspace_id AND p.job_id=a.job_id
      AND p.participant_workspace_id=a.responsible_workspace_id AND p.state='ACTIVE' AND p.share_version=a.share_version
    JOIN cross_company_compliance_performing_technicians perf ON perf.assignment_id=a.assignment_id
    JOIN users pu ON pu.id=perf.technician_user_id AND pu.disabled=0
    JOIN workspace_memberships pm ON pm.workspace_id=a.responsible_workspace_id AND pm.user_id=perf.technician_user_id AND pm.membership_status='ACTIVE'
    JOIN workspace_memberships wm ON wm.workspace_id=a.responsible_workspace_id AND wm.user_id=? AND wm.membership_status='ACTIVE'
    JOIN users u ON u.id=wm.user_id AND u.disabled=0
    JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase' AND im.provider_subject_id=?
    WHERE j.workspace_id=? AND j.id=? AND q.occurrence_key=? AND a.responsible_workspace_id=? AND ${approvedMembership}
      AND (pm.role='technician' OR EXISTS(SELECT 1 FROM workspace_technician_profiles pt WHERE pt.workspace_id=pm.workspace_id AND pt.user_id=pm.user_id AND pt.active=1))
      AND (perf.technician_user_id=wm.user_id OR (?=1 AND (wm.role IN ('owner_admin','super_admin') OR EXISTS(SELECT 1 FROM cross_company_compliance_signer_grants g WHERE g.assignment_id=a.assignment_id AND g.user_id=wm.user_id))))`
    :`FROM compliance_jobs j JOIN compliance_active_requirements q ON q.workspace_id=j.workspace_id AND q.job_id=j.id
    WHERE j.workspace_id=? AND j.id=? AND q.occurrence_key=? AND (?<>'technician' OR j.assignee_id=?) AND ${currentMembership}`;
  const args=participant?[auth.userId,auth.providerSubjectId,...scope,actingWorkspace,participantRead?1:0]:[...scope,member.role,auth.userId,...who];
  const latest=`(SELECT max(a.version) FROM compliance_answers a WHERE a.workspace_id=j.workspace_id AND a.job_id=j.id AND a.occurrence_key=q.occurrence_key)`;
  const state=await db.prepare(`SELECT j.status,j.version,j.assignee_id,${latest} AS answer_version,
    (SELECT max_bytes FROM compliance_photo_limits WHERE workspace_id=j.workspace_id) AS cap ${access}`).bind(...args)
    .first<{status:string;version:number;assignee_id:string|null;answer_version:number|null;cap:number|null}>();
  if(!state)return fail('RESOURCE_NOT_FOUND');
  const open=`EXISTS(SELECT 1 ${access} AND j.status='OPEN' AND j.version=? AND ${latest}=?)`;
  const respond=(body:unknown,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'private, no-store'}});
  if(action==='carry-forward' || (!id && request.method==='POST' && request.headers.get('content-type')?.includes('application/json'))){
    let sourceId=id;
    if(!sourceId){
      const jsonBody=await request.json().catch(()=>null) as {carry_forward_id?:string;source_id?:string}|null;
      sourceId=jsonBody?.carry_forward_id||jsonBody?.source_id||'';
    }
    if(!sourceId)return fail('INVALID_FIELD');
    if(state.status!=='OPEN')return fail('JOB_STATE_CONFLICT');
    const expectedJob=/^"([1-9][0-9]*)"$/.exec(request.headers.get('If-Match')??'');
    const expectedAnswer=/^[1-9][0-9]*$/.test(request.headers.get('X-Answer-Version')??'')?Number(request.headers.get('X-Answer-Version')):state.answer_version;
    const expectedVersion=expectedJob?Number(expectedJob[1]):state.version;
    if(state.version!==expectedVersion||state.answer_version!==expectedAnswer||!state.answer_version)return fail('VERSION_CONFLICT');
    const source=await db.prepare(`SELECT e.id,e.byte_length,e.digest,e.storage_key,u.media_type
      FROM compliance_evidence e
      LEFT JOIN compliance_uploads u ON u.id=e.id AND u.workspace_id=e.workspace_id AND u.job_id=e.job_id AND u.occurrence_key=e.occurrence_key
      WHERE e.id=? AND e.workspace_id=? AND e.job_id=? AND e.occurrence_key=? AND EXISTS(SELECT 1 ${access})`).bind(sourceId,...scope,...args)
      .first<{id:string;byte_length:number;digest:string;storage_key:string;media_type:string|null}>();
    if(!source)return fail('RESOURCE_NOT_FOUND');
    let sourceMedia=source.media_type;
    if(!sourceMedia){
      const object=await store.get(source.storage_key);
      if(!object)return fail('TEMPORARILY_UNAVAILABLE');
      const bytes=new Uint8Array(await object.arrayBuffer());
      if(bytes.byteLength!==source.byte_length||await photoDigest(bytes)!==source.digest)return fail('EVIDENCE_INVALID');
      sourceMedia=detectPhotoMediaType(bytes,state.cap);
      if(!sourceMedia)return fail('EVIDENCE_INVALID');
    }
    const existing=await db.prepare(`SELECT e.id,e.operation_id,e.digest FROM compliance_evidence e
      WHERE e.workspace_id=? AND e.job_id=? AND e.occurrence_key=? AND e.answer_version=? AND e.storage_key=?`)
      .bind(workspace,job,slot,state.answer_version,source.storage_key).first<{id:string;operation_id:string;digest:string}>();
    if(existing)return respond({status:'verified',evidence_id:existing.id,operation_id:existing.operation_id,sha256:existing.digest},200);
    const newId=crypto.randomUUID();
    try{
      await db.batch([
        db.prepare(`INSERT INTO compliance_operations SELECT ?,?,?,'EVIDENCE',?,?,? WHERE ${open}`).bind(
          newId,workspace,auth.userId,job,state.version,source.digest,...args,state.version,state.answer_version
        ),
        db.prepare('INSERT INTO compliance_evidence VALUES(?,?,?,?,?,?,?,?,?)').bind(
          newId,...scope,state.answer_version,source.byte_length,source.digest,source.storage_key,newId
        ),
        db.prepare(`INSERT INTO compliance_uploads SELECT ?,?,?,?,?,?,?,?,?,? WHERE ${open}
          AND EXISTS(SELECT 1 FROM compliance_evidence WHERE id=?)`).bind(
          newId,...scope,auth.userId,state.version,state.answer_version,sourceMedia,source.byte_length,source.digest,...args,state.version,state.answer_version,newId
        )
      ]);
      return respond({status:'verified',evidence_id:newId,operation_id:newId,sha256:source.digest},201);
    }catch(error){
      return fail(complianceStorageProblem(error));
    }
  }
  if(!id && request.method==='POST'){
    if(!state.cap)return fail('EVIDENCE_INVALID');
    const expectedJob=/^"([1-9][0-9]*)"$/.exec(request.headers.get('If-Match')??'');
    const expectedAnswer=/^[1-9][0-9]*$/.test(request.headers.get('X-Answer-Version')??'')?Number(request.headers.get('X-Answer-Version')):NaN;
    const expectedVersion=Number(expectedJob?.[1]);
    if(!Number.isSafeInteger(expectedVersion)||!Number.isSafeInteger(expectedAnswer))return fail('VERSION_CONFLICT');
    const operationKey=request.headers.get('Idempotency-Key');
    if(operationKey!==null&&!/^[\w-]{1,128}$/.test(operationKey))return fail('INVALID_FIELD');
    const bytes=await boundedBody(request,state.cap);
    if(!bytes)return fail('UPLOAD_TOO_LARGE');
    const media=request.headers.get('Content-Type')??'';
    const inspected=inspectPhoto(bytes,media,state.cap);
    if('error' in inspected)return fail(inspected.error);
    const digest=await photoDigest(bytes);
    const upload=operationKey?await fingerprint(['UPLOAD',...scope,auth.userId,expectedVersion,expectedAnswer,operationKey]):crypto.randomUUID();
    // 0031 adds job/answer versions to keyed upload IDs. During upgrade, old
    // pending reservations retain the pre-0031 key, so look up that exact row
    // as a compatibility fallback and validate its stored versions below.
    const legacyUpload=operationKey?await fingerprint(['UPLOAD',...scope,auth.userId,operationKey]):null;
    const savedUpload=(id=upload)=>db.prepare(`SELECT u.id AS upload_id,u.digest,u.media_type,u.job_version,u.answer_version,
      g.storage_key AS stage_key,
      EXISTS(SELECT 1 FROM compliance_evidence e JOIN compliance_receipts r ON r.operation_id=e.operation_id WHERE e.id=u.id) AS verified
      FROM compliance_uploads u LEFT JOIN compliance_upload_stage_generations g ON g.upload_id=u.id AND g.state='ACTIVE'
      WHERE u.id=? AND u.workspace_id=? AND u.job_id=? AND u.occurrence_key=? AND u.actor_id=?
      AND EXISTS(SELECT 1 ${access})`).bind(id,...scope,auth.userId,...args)
      .first<{upload_id:string;digest:string;media_type:string;job_version:number;answer_version:number;verified:number;stage_key:string|null}>();
    try {
      let reservation=await savedUpload(upload);
      if(!reservation&&legacyUpload) reservation=await savedUpload(legacyUpload);
      if(reservation&&reservation.upload_id===legacyUpload&&
        (reservation.job_version!==expectedVersion||reservation.answer_version!==expectedAnswer)){
        // A pre-0031 ID did not include versions. Let a new version use its
        // version-scoped key; the stale legacy reservation is reclaimed below.
        reservation=null;
      }
      if(!reservation){
        if(state.status!=='OPEN')return fail('JOB_STATE_CONFLICT');
        if(state.version!==expectedVersion||state.answer_version!==expectedAnswer)return fail('VERSION_CONFLICT');
        try{
          // Retire only reservations that are stale for their own occurrence.
          // The generation key is never reused; the scheduled cleaner waits 24h
          // from the object's actual R2 upload time before reclaiming its bytes.
          const staleGuard=`u.workspace_id=? AND u.job_id=? ${participant?'AND u.occurrence_key=?':''} AND NOT EXISTS(SELECT 1 FROM compliance_evidence e WHERE e.id=u.id)
            AND (u.job_version < ? OR u.answer_version < (SELECT max(a.version) FROM compliance_answers a
              WHERE a.workspace_id=u.workspace_id AND a.job_id=u.job_id AND a.occurrence_key=u.occurrence_key))
            AND EXISTS(SELECT 1 ${access} AND j.status='OPEN' AND j.version=?)`;
          const staleBind=[workspace,job,...(participant?[slot]:[]),expectedVersion,...args,expectedVersion];
          await db.batch([
            db.prepare(`UPDATE compliance_upload_stage_generations SET state='RETIRED',retired_at=unixepoch()
              WHERE state='ACTIVE' AND upload_id IN (SELECT u.id FROM compliance_uploads u WHERE ${staleGuard})`)
              .bind(...staleBind),
            db.prepare(`DELETE FROM compliance_uploads WHERE id IN (SELECT u.id FROM compliance_uploads u WHERE ${staleGuard})
              AND EXISTS(SELECT 1 FROM compliance_upload_stage_generations g WHERE g.upload_id=compliance_uploads.id AND g.state='RETIRED')`)
              .bind(...staleBind),
          ]);
        }catch{/* best-effort reclamation */}
        try{
          const generation=crypto.randomUUID();
          const inserted=await db.batch([
            db.prepare(`INSERT INTO compliance_uploads SELECT ?,?,?,?,?,?,?,?,?,? WHERE ${open}`)
              .bind(upload,...scope,auth.userId,expectedVersion,expectedAnswer,media,bytes.length,digest,...args,expectedVersion,expectedAnswer),
            db.prepare(`INSERT INTO compliance_upload_stage_generations(generation_id,upload_id,workspace_id,job_id,occurrence_key,storage_key,state,created_at)
              SELECT CASE WHEN EXISTS(SELECT 1 FROM compliance_uploads WHERE id=? AND workspace_id=? AND job_id=? AND occurrence_key=?) THEN ? END,?,?,?,?,?,'ACTIVE',unixepoch()`)
              .bind(upload,...scope,generation,upload,...scope,'stage/'+generation),
          ]);
          if(inserted.some(result=>result.meta.changes!==1))throw new Error('Upload generation could not be reserved atomically');
        }catch(error){
          reservation=await savedUpload(upload);
          if(!reservation)return fail(complianceStorageProblem(error));
        }
        reservation??=await savedUpload(upload);
      }
      if(!reservation)return fail('VERSION_CONFLICT');
      if(reservation.digest!==digest||reservation.media_type!==media||
         reservation.job_version!==expectedVersion||reservation.answer_version!==expectedAnswer)return fail('IDEMPOTENCY_KEY_REUSED');
      if(!reservation.verified){
        if(state.status!=='OPEN')return fail('JOB_STATE_CONFLICT');
        if(state.version!==expectedVersion||state.answer_version!==expectedAnswer)return fail('VERSION_CONFLICT');
        if(!reservation.stage_key)return fail('TEMPORARILY_UNAVAILABLE');
        await store.put(reservation.stage_key,bytes);
      }
      return respond({upload_id:reservation.upload_id,status:reservation.verified?'verified':'staged'},201);
    } catch(error){
      return fail(complianceStorageProblem(error)==='EVIDENCE_INVALID'?'EVIDENCE_INVALID':'TEMPORARILY_UNAVAILABLE');
    }
  }
  if(!id)return new Response(null,{status:405});
  if(request.method==='GET' && action==='content'){
    const evidence=await db.prepare(`SELECT e.storage_key,e.byte_length,e.digest,u.media_type FROM compliance_evidence e
      JOIN compliance_audit a ON a.id=e.operation_id
      JOIN compliance_uploads u ON u.id=e.id AND u.workspace_id=e.workspace_id AND u.job_id=e.job_id AND u.occurrence_key=e.occurrence_key
      WHERE e.id=? AND e.workspace_id=? AND e.job_id=? AND e.occurrence_key=? AND EXISTS(SELECT 1 ${access})`)
      .bind(id,...scope,...args).first<{storage_key:string;byte_length:number;digest:string;media_type:string}>();
    if(!evidence)return fail('RESOURCE_NOT_FOUND');
    try {
      const object=await store.get(evidence.storage_key);
      if(!object)return fail('TEMPORARILY_UNAVAILABLE');
      if(object.size!==undefined && object.size!==evidence.byte_length)return fail('EVIDENCE_INVALID');
      const bytes=await object.arrayBuffer();
      if(bytes.byteLength!==evidence.byte_length || await photoDigest(new Uint8Array(bytes))!==evidence.digest)return fail('EVIDENCE_INVALID');
      return new Response(bytes,{headers:{'Content-Type':evidence.media_type,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Disposition':'attachment'}});
    } catch{return fail('TEMPORARILY_UNAVAILABLE');}
  }
  const isFinalize=request.method==='POST' && action==='finalize';
  // Fix C1: Cross-actor finalization blocked — only the original actor may finalize their upload
  const upload=await db.prepare(`SELECT u.*,g.storage_key AS stage_key FROM compliance_uploads u
    LEFT JOIN compliance_upload_stage_generations g ON g.upload_id=u.id AND g.state='ACTIVE'
    WHERE u.id=? AND u.workspace_id=? AND u.job_id=? AND u.occurrence_key=?${isFinalize?' AND u.actor_id=?':''}
    AND EXISTS(SELECT 1 ${access})`).bind(...(isFinalize?[id,...scope,auth.userId,...args]:[id,...scope,...args]))
    .first<{actor_id:string;digest:string;media_type:string;byte_length:number;job_version:number;answer_version:number;stage_key:string|null}>();
  if(!upload)return fail('RESOURCE_NOT_FOUND');
  const committed=()=>db.prepare(`SELECT e.id,e.operation_id,e.digest,e.storage_key,e.byte_length FROM compliance_evidence e
    JOIN compliance_audit a ON a.id=e.operation_id WHERE e.id=? AND EXISTS(SELECT 1 ${access})`)
    .bind(id,...args).first<{id:string;operation_id:string;digest:string;storage_key:string;byte_length:number}>();
  const receipt=(row:{id:string;operation_id:string;digest:string})=>respond({status:'verified',evidence_id:row.id,operation_id:row.operation_id,sha256:row.digest});
  const prior=await committed();
  const staged=upload.stage_key;
  if(request.method==='GET' && !action)return prior?receipt(prior):respond({status:'staged',upload_id:id});
  if(request.method==='DELETE' && !action && !prior){
    if(state.status!=='OPEN')return fail('JOB_STATE_CONFLICT');
    // Remove temporary bytes first so a failed object delete can be retried by an authorized cleaner.
    // Allowed only for office/admin or the current job assignee on an OPEN job (original uploader status alone is never sufficient).
    const canDelete=participant||member.role!=='technician'||state.assignee_id===auth.userId;
    if(!canDelete)return fail('ACTION_DENIED');
    const discarded=await db.batch([
      db.prepare(`UPDATE compliance_upload_stage_generations SET state='RETIRED',retired_at=unixepoch()
        WHERE upload_id=? AND state='ACTIVE' AND EXISTS(SELECT 1 ${access} AND j.status='OPEN')`).bind(id,...args),
      db.prepare(`DELETE FROM compliance_uploads WHERE id=? AND NOT EXISTS(SELECT 1 FROM compliance_evidence WHERE id=?)
        AND EXISTS(SELECT 1 ${access} AND j.status='OPEN')
        AND EXISTS(SELECT 1 FROM compliance_upload_stage_generations g WHERE g.upload_id=? AND g.state='RETIRED')`).bind(id,id,...args,id),
    ]);
    if(!discarded[1].meta.changes)return fail('JOB_STATE_CONFLICT');
    if(staged)await store.delete(staged).catch(()=>{});
    return new Response(null,{status:204});
  }
  if(request.method!=='POST'||action!=='finalize')return new Response(null,{status:405});
  if(prior){if(staged)await store.delete(staged);return receipt(prior);}
  if(!staged)return fail('RESOURCE_NOT_FOUND');
  if(state.status!=='OPEN')return fail('JOB_STATE_CONFLICT');
  if(!state.cap)return fail('EVIDENCE_INVALID');
  if(upload.job_version!==state.version || upload.answer_version!==state.answer_version)return fail('VERSION_CONFLICT');
  const candidate='private/'+crypto.randomUUID();
  let submitted=false;
  try {
    const result=await finalizePhoto(store,staged,candidate,upload.media_type,state.cap,upload.digest);
    if('error' in result){
      const raced=await committed();
      if(raced)return receipt(raced);
      const generation=await db.prepare(`SELECT 1 FROM compliance_upload_stage_generations
        WHERE upload_id=? AND workspace_id=? AND job_id=? AND occurrence_key=? AND storage_key=? AND state='ACTIVE'`)
        .bind(id,...scope,staged).first();
      return generation?fail(result.error!):fail('VERSION_CONFLICT');
    }
    if(result.byteLength!==upload.byte_length){await store.delete(candidate);return fail('EVIDENCE_INVALID');}
    submitted=true;
    await db.batch([
      db.prepare(`INSERT INTO compliance_operations SELECT ?,?,?,'EVIDENCE',?,?,? WHERE ${open}
        AND EXISTS(SELECT 1 FROM compliance_uploads u
          JOIN compliance_upload_stage_generations g ON g.upload_id=u.id AND g.state='ACTIVE'
          WHERE u.id=? AND u.workspace_id=? AND u.job_id=? AND u.occurrence_key=? AND u.actor_id=?
            AND u.job_version=? AND u.answer_version=? AND u.digest=? AND u.media_type=? AND u.byte_length=?
            AND g.storage_key=?)`).bind(id,workspace,auth.userId,job,state.version,upload.digest,...args,state.version,state.answer_version,
              id,...scope,auth.userId,upload.job_version,upload.answer_version,upload.digest,upload.media_type,upload.byte_length,staged),
      db.prepare(`INSERT INTO compliance_evidence SELECT ?,?,?,?,?,?,?,?,?
        WHERE EXISTS(SELECT 1 FROM compliance_operations WHERE id=? AND workspace_id=? AND actor_id=? AND action='EVIDENCE' AND target_id=? AND fingerprint=?)`)
        .bind(id,...scope,state.answer_version,result.byteLength,result.sha256,candidate,id,id,workspace,auth.userId,job,upload.digest),
      db.prepare(`UPDATE compliance_upload_stage_generations SET state='RETIRED',retired_at=unixepoch()
        WHERE upload_id=? AND storage_key=? AND state='ACTIVE'
          AND EXISTS(SELECT 1 FROM compliance_evidence WHERE id=? AND operation_id=?)`).bind(id,staged,id,id)
    ]);
    const row=await committed();
    if(!row){
      const generation=await db.prepare(`SELECT 1 FROM compliance_upload_stage_generations
        WHERE upload_id=? AND workspace_id=? AND job_id=? AND occurrence_key=? AND storage_key=? AND state='ACTIVE'`)
        .bind(id,...scope,staged).first();
      if(!generation){await store.delete(candidate).catch(()=>{});return fail('VERSION_CONFLICT');}
      return fail('OPERATION_UNCONFIRMED');
    }
    await store.delete(staged);
    return receipt(row);
  } catch(error){
    const row=await committed();
    if(row){
      if(candidate!==row.storage_key)await store.delete(candidate);
      await store.delete(staged);
      return receipt(row);
    }
    const generation=await db.prepare(`SELECT 1 FROM compliance_upload_stage_generations
      WHERE upload_id=? AND workspace_id=? AND job_id=? AND occurrence_key=? AND storage_key=? AND state='ACTIVE'`)
      .bind(id,...scope,staged).first();
    if(!generation){await store.delete(candidate).catch(()=>{});return fail('VERSION_CONFLICT');}
    const code=complianceStorageProblem(error);
    if(!submitted || code!=='OPERATION_UNCONFIRMED')await store.delete(candidate);
    return fail(submitted?code:'TEMPORARILY_UNAVAILABLE');
  }
}
