import type { Env } from '../../types.ts';
import { authorizeWorkspaceAccess, type AuthenticationService } from '../auth.ts';
import { complianceProblem, complianceStorageProblem } from '../../modules/compliance/problems.ts';
import { inspectPhoto, photoDigest } from '../../modules/compliance/photoEvidence.ts';
import { currentMembership, fingerprint } from './complianceJobs.ts';

type JobScope = {
  status: string;
  owner_version: number;
  title: string;
  site_address: string;
  detail_version: number;
  archived_at: string | null;
  archive_version: number;
};

type EventReceipt = {
  op_id: string;
  fingerprint: string;
  owner_version: number;
};

const keyPattern = /^[A-Za-z0-9_-]{1,128}$/;
const validKey = (value: unknown): value is string => typeof value === 'string' && keyPattern.test(value);
const reply = (data: unknown, requestId: string, status = 200) => Response.json(data, {
  status,
  headers: { 'X-Request-Id': requestId, 'Cache-Control': 'private, no-store' },
});

async function readBoundedBody(request: Request, limit: number): Promise<Uint8Array | null> {
  const length = request.headers.get('content-length');
  if (!request.body || length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function safeFilename(value: string | null): string | null {
  if (!value) return null;
  const name = value.replace(/[\\/]/g, '_').replace(/[^A-Za-z0-9._ ()-]/g, '_').trim();
  return name.length > 0 && name.length <= 255 ? name : null;
}

function inspectAttachment(bytes: Uint8Array, mediaType: string): boolean {
  if (mediaType === 'image/jpeg' || mediaType === 'image/png') {
    const checked = inspectPhoto(bytes, mediaType, 5 * 1024 * 1024);
    return !('error' in checked);
  }
  if (mediaType !== 'application/pdf' || bytes.length < 9 || bytes.length > 5 * 1024 * 1024) return false;
  const prefix = new TextDecoder().decode(bytes.subarray(0, 5));
  const suffix = new TextDecoder().decode(bytes.subarray(Math.max(0, bytes.length - 1024)));
  return prefix === '%PDF-' && suffix.includes('%%EOF');
}

function errorCode(error: unknown) {
  if (error instanceof Error && /(?:OWNER_CHANGED|VERSION_CONFLICT|OPERATION_CONFLICT|JOB_STATE_CONFLICT|FINALIZE_CONFLICT|REMOVE_CONFLICT)/.test(error.message)) {
    return 'VERSION_CONFLICT' as const;
  }
  return complianceStorageProblem(error);
}

export async function handleJobOperationalData(
  request: Request,
  env: Env,
  actingWorkspace: string,
  primaryWorkspace: string,
  jobId: string,
  section: string | undefined,
  itemId: string | undefined,
  action: string | undefined,
  requestId: string,
  authentication: AuthenticationService,
): Promise<Response> {
  const problem = (code: Parameters<typeof complianceProblem>[0]) => complianceProblem(code, requestId);
  if (![actingWorkspace, primaryWorkspace, jobId].every(value => keyPattern.test(value))) return problem('INVALID_FIELD');
  const auth = await authentication.authenticateRequest(env.DB, request, env);
  if (!auth) return problem('AUTHENTICATION_REQUIRED');
  const member = await authorizeWorkspaceAccess(env.DB, actingWorkspace, auth);
  if (!member) return problem('ACTION_DENIED');
  if (member.role === 'technician') return problem('ACTION_DENIED');
  if (actingWorkspace !== primaryWorkspace) return problem('ACTION_DENIED');
  if (section === 'technicians' || section === 'attachments') return new Response(null, {
    status: 405,
    headers: { 'X-Request-Id': requestId, 'Cache-Control': 'no-store' },
  });

  const schema = await env.DB.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='job_data_events'
    AND EXISTS(SELECT 1 FROM sqlite_master WHERE type='view' AND name='job_effective_detail')
    AND EXISTS(SELECT 1 FROM sqlite_master WHERE type='view' AND name='job_archive_state')`).first();
  if (!schema) return problem('OPERATIONAL_STORAGE_NOT_READY');
  const who = [actingWorkspace, auth.userId, auth.providerSubjectId, member.role];
  const ownerAccess = `(?=? AND ?=0)`;
  const scope = await env.DB.prepare(`SELECT j.status,0 AS owner_version,
      d.title,d.site_address,d.detail_version,a.archived_at,a.archive_version
    FROM compliance_jobs j JOIN job_effective_detail d
      ON d.primary_workspace_id=j.workspace_id AND d.job_id=j.id
    JOIN job_archive_state a ON a.workspace_id=j.workspace_id AND a.job_id=j.id
    WHERE j.workspace_id=? AND j.id=? AND ${currentMembership}`)
    .bind(primaryWorkspace, jobId, ...who)
    .first<JobScope>();
  if (!scope) return problem('RESOURCE_NOT_FOUND');
  const ownerAccessBindings = () => [
    actingWorkspace,primaryWorkspace,scope.owner_version,...who,
  ];

  const respondData = async () => {
    const stillAuthorized = await env.DB.prepare(`SELECT 1 WHERE ${ownerAccess} AND ${currentMembership}`)
      .bind(...ownerAccessBindings()).first();
    if (!stillAuthorized) throw new Error('ACTIVE_MEMBERSHIP_REQUIRED');
    const [detail, notes, archive] = await Promise.all([
      env.DB.prepare(`SELECT title,site_address,detail_version FROM job_effective_detail
        WHERE primary_workspace_id=? AND job_id=?`).bind(primaryWorkspace,jobId).first<{
          title:string;site_address:string;detail_version:number;
        }>(),
      env.DB.prepare(`SELECT item_id,body,actor_id,occurred_at FROM job_data_events
        WHERE primary_id=? AND job_id=? AND owner_id=? AND owner_version=? AND kind='NOTE'
          AND ${ownerAccess} AND ${currentMembership}
        ORDER BY occurred_at,item_id`).bind(primaryWorkspace,jobId,actingWorkspace,scope.owner_version,...ownerAccessBindings()).all(),
      env.DB.prepare(`SELECT archived_at,archive_version FROM job_archive_state WHERE workspace_id=? AND job_id=?`)
        .bind(primaryWorkspace,jobId).first<{archived_at:string|null;archive_version:number}>(),
    ]);
    if (!detail) throw new Error('JOB_DETAIL_UNAVAILABLE');
    return {
      primary_workspace_id: primaryWorkspace,
      job_id: jobId,
      owner_workspace_id: actingWorkspace,
      title: detail.title,
      site_address: detail.site_address,
      detail_version: detail.detail_version,
      archived_at: archive?.archived_at ?? null,
      archive_version: archive?.archive_version ?? 0,
      notes: notes.results,
    };
  };

  const openJob = scope.status === 'OPEN';
  const headers = request.headers;
  const idem = headers.get('Idempotency-Key');
  const idempotency = validKey(idem) ? idem : null;
  if (idem !== null && !idempotency) return problem('INVALID_FIELD');
  const receipt = async (key: string): Promise<EventReceipt | null> => env.DB.prepare(`SELECT op_id,fingerprint,owner_version
    FROM job_data_events WHERE primary_id=? AND job_id=? AND owner_id=? AND actor_id=? AND idem=? AND ${ownerAccess} AND ${currentMembership}`)
    .bind(primaryWorkspace,jobId,actingWorkspace,auth.userId,key,...ownerAccessBindings()).first<EventReceipt>();
  const sameReceipt = async (key: string, digest: string) => {
    const saved = await receipt(key);
    if (!saved) return null;
    if (saved.owner_version !== scope.owner_version) return problem('VERSION_CONFLICT');
    return saved.fingerprint === digest ? reply(await respondData(),requestId) : problem('IDEMPOTENCY_KEY_REUSED');
  };
  const archiveReceipt = async (key: string) => env.DB.prepare(`SELECT op_id,fingerprint,version
    FROM job_archive_events WHERE workspace_id=? AND job_id=? AND actor_id=? AND idem=? AND ${currentMembership}`)
    .bind(primaryWorkspace,jobId,auth.userId,key,...who).first<{op_id:string;fingerprint:string;version:number}>();
  const sameArchiveReceipt = async (key:string,digest:string) => {
    const saved=await archiveReceipt(key);
    if(!saved)return null;
    return saved.fingerprint===digest?reply(await respondData(),requestId):problem('IDEMPOTENCY_KEY_REUSED');
  };
  if(request.method==='GET'&&idempotency&&section==='archive'){
    const saved=await archiveReceipt(idempotency);
    if(!saved)return problem('RESOURCE_NOT_FOUND');
    return reply(await respondData(),requestId);
  }
  if (request.method === 'GET' && idempotency && action !== 'content') {
    const saved = await receipt(idempotency);
    if (!saved || saved.owner_version !== scope.owner_version) return problem('RESOURCE_NOT_FOUND');
    return reply(await respondData(),requestId);
  }
  const insert = async (
    kind: 'DETAIL'|'NOTE'|'TECHNICIAN'|'STAGE'|'FINALIZE'|'REMOVE',
    item: string,
    version: number,
    digest: string,
    idemKey: string,
    fields: Record<string, string | number | null> = {},
    opId = crypto.randomUUID(),
  ) => {
    const names = Object.keys(fields);
    const columns = ['op_id','primary_id','job_id','owner_id','actor_id','idem','fingerprint','owner_version','kind','item_id','version','occurred_at',...names];
    const values: unknown[] = [opId,primaryWorkspace,jobId,actingWorkspace,auth.userId,idemKey,digest,scope.owner_version,kind,item,version,new Date().toISOString(),...Object.values(fields)];
    return env.DB.prepare(`INSERT INTO job_data_events(${columns.join(',')})
      SELECT ${columns.map(()=>'?').join(',')} WHERE EXISTS(
        SELECT 1 FROM compliance_jobs WHERE workspace_id=? AND id=? AND status='OPEN'
      ) AND ${currentMembership} RETURNING op_id`)
      .bind(...values,primaryWorkspace,jobId,...who).first<{op_id:string}>();
  };
  const operation = async (
    kind: 'DETAIL'|'NOTE'|'TECHNICIAN',
    item: string,
    version: number,
    digest: string,
    key: string,
    fields: Record<string, string | number | null> = {},
  ) => {
    if (!openJob) return problem('JOB_STATE_CONFLICT');
    const prior = await sameReceipt(key,digest);
    if (prior) return prior;
    try {
      const result = await insert(kind,item,version,digest,key,fields);
      if (!result) return problem('VERSION_CONFLICT');
      return reply(await respondData(),requestId,201);
    } catch (error) {
      const recovered = await sameReceipt(key,digest);
      return recovered ?? problem(errorCode(error));
    }
  };

  if (!section && !itemId && !action && request.method === 'GET') return reply(await respondData(),requestId);

  if (section === 'detail' && !itemId && !action && request.method === 'PUT') {
    if (actingWorkspace !== primaryWorkspace) return problem('ACTION_DENIED');
    const match = /^"(0|[1-9][0-9]*)"$/.exec(headers.get('If-Match') ?? '');
    if (!match) return problem('VERSION_REQUIRED');
    const expected = Number(match[1]);
    const body = await request.json().catch(() => null) as {title?:unknown;site_address?:unknown}|null;
    if (!Number.isSafeInteger(expected) || !body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).sort().join(',') !== 'site_address,title' ||
      typeof body.title !== 'string' || typeof body.site_address !== 'string' ||
      !body.title.trim() || body.title.trim().length > 500 || !body.site_address.trim() || body.site_address.trim().length > 500) {
      return problem('INVALID_FIELD');
    }

    const digest = await fingerprint([primaryWorkspace,jobId,expected,body.title.trim(),body.site_address.trim()]);
    const key = validKey(idempotency) ? idempotency : null;
    if (!key) return problem('INVALID_FIELD');
    const prior = await sameReceipt(key,digest);
    if (prior) return prior;
    if (scope.detail_version !== expected) return problem('VERSION_CONFLICT');
    try {
      const result = await insert('DETAIL','detail',expected+1,digest,key,{title:body.title.trim(),site_address:body.site_address.trim()});
      if (!result) return problem('VERSION_CONFLICT');
      return reply(await respondData(),requestId,200);
    } catch (error) {
      const recovered = await sameReceipt(key,digest);
      return recovered ?? problem(errorCode(error));
    }
  }

  if(section==='archive'&&!itemId&&!action&&request.method==='POST'){
    if(!idempotency)return problem('INVALID_FIELD');
    const match=/^"(0|[1-9][0-9]*)"$/.exec(headers.get('If-Match')??'');
    if(!match)return problem('VERSION_REQUIRED');
    const expected=Number(match[1]);
    const body=await request.json().catch(()=>null) as {action?:unknown}|null;
    if(!Number.isSafeInteger(expected)||!body||typeof body!=='object'||Array.isArray(body)||
      Object.keys(body).join(',')!=='action'||(body.action!=='ARCHIVE'&&body.action!=='RESTORE'))return problem('INVALID_FIELD');
    if(!['CANCELLED','COMPLETED'].includes(scope.status))return problem('JOB_STATE_CONFLICT');
    const actionName=body.action;
    const digest=await fingerprint([primaryWorkspace,jobId,actionName,expected]);
    const prior=await sameArchiveReceipt(idempotency,digest);
    if(prior)return prior;
    if(scope.archive_version!==expected)return problem('VERSION_CONFLICT');
    try{
      const result=await env.DB.prepare(`INSERT INTO job_archive_events
        (op_id,workspace_id,job_id,actor_id,idem,fingerprint,action,expected_version,version,occurred_at)
        SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM compliance_jobs
          WHERE workspace_id=? AND id=? AND status IN ('CANCELLED','COMPLETED')) AND ${currentMembership}
        RETURNING op_id`)
        .bind(crypto.randomUUID(),primaryWorkspace,jobId,auth.userId,idempotency,digest,actionName,expected,expected+1,
          new Date().toISOString(),primaryWorkspace,jobId,...who).first<{op_id:string}>();
      if(!result)return problem('VERSION_CONFLICT');
      return reply(await respondData(),requestId,201);
    }catch(error){
      return await sameArchiveReceipt(idempotency,digest)??problem(errorCode(error));
    }
  }

  if (section === 'notes' && !itemId && !action && request.method === 'POST') {
    const body = await request.json().catch(() => null) as {body?:unknown}|null;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).join(',') !== 'body' ||
      typeof body.body !== 'string' || !body.body.trim() || body.body.trim().length > 5000 || !idempotency) return problem('INVALID_FIELD');
    const digest = await fingerprint(['NOTE',primaryWorkspace,jobId,actingWorkspace,scope.owner_version,body.body.trim()]);
    return operation('NOTE',crypto.randomUUID(),1,digest,idempotency,{body:body.body.trim()});
  }

  if (section === 'technicians' && !itemId && !action && request.method === 'POST') {
    const body = await request.json().catch(() => null) as {name?:unknown;company?:unknown;phone?:unknown}|null;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).sort().join(',') !== 'company,name,phone' ||
      typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 120 ||
      typeof body.company !== 'string' || body.company.trim().length > 120 ||
      typeof body.phone !== 'string' || body.phone.trim().length > 40 || !idempotency) return problem('INVALID_FIELD');
    const digest = await fingerprint(['TECHNICIAN',primaryWorkspace,jobId,actingWorkspace,scope.owner_version,
      body.name.trim(),body.company.trim(),body.phone.trim()]);
    return operation('TECHNICIAN',crypto.randomUUID(),1,digest,idempotency,{
      technician_name:body.name.trim(),technician_company:body.company.trim(),technician_phone:body.phone.trim(),
    });
  }

  if (section === 'attachments' && !itemId && !action && request.method === 'POST') {
    const store = env.PRIVATE_EVIDENCE;
    if (!store) return problem('TEMPORARILY_UNAVAILABLE');
    if (!idempotency) return problem('INVALID_FIELD');
    const bytes = await readBoundedBody(request,5*1024*1024);
    if (!bytes || !bytes.length) return problem('UPLOAD_TOO_LARGE');
    const mediaType = (headers.get('Content-Type') ?? '').toLowerCase();
    if (!inspectAttachment(bytes,mediaType)) return problem('EVIDENCE_INVALID');
    const filename = safeFilename(headers.get('X-File-Name'));
    if (!filename) return problem('INVALID_FIELD');
    const digest = await photoDigest(bytes);
    const operationKey = await fingerprint(['ATTACHMENT',primaryWorkspace,jobId,actingWorkspace,auth.userId,scope.owner_version,idempotency]);
    const item = operationKey;
    const objectKey = `private/job-operational/${item}/${digest}`;
    const stageKey = 'stage-'+operationKey;
    const finalizeKey = 'finalize-'+operationKey;
    const eventDigest = await fingerprint(['ATTACHMENT',primaryWorkspace,jobId,actingWorkspace,scope.owner_version,filename,mediaType,bytes.length,digest]);
    const prior = await sameReceipt(stageKey,eventDigest);
    if (prior) return prior;
    if (!openJob) return problem('JOB_STATE_CONFLICT');
    try {
      const existing = await store.get(objectKey);
      if (existing) {
        const savedBytes = new Uint8Array(await existing.arrayBuffer());
        if (savedBytes.length !== bytes.length || await photoDigest(savedBytes) !== digest) return problem('EVIDENCE_INVALID');
      } else {
        await store.put(objectKey,bytes);
      }
      const stageOp = `stage-${operationKey}`;
      const finalizeOp = `final-${operationKey}`;
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO job_data_events
          (op_id,primary_id,job_id,owner_id,actor_id,idem,fingerprint,owner_version,kind,item_id,version,occurred_at,
           object_key,filename,media_type,byte_length,digest)
          SELECT ?,?,?,?,?,?,?,?,'STAGE',?,1,?,?,?,?,?,? WHERE EXISTS(
            SELECT 1 FROM compliance_jobs WHERE workspace_id=? AND id=? AND status='OPEN'
          ) AND ${currentMembership}`)
          .bind(stageOp,primaryWorkspace,jobId,actingWorkspace,auth.userId,stageKey,eventDigest,scope.owner_version,item,new Date().toISOString(),
            objectKey,filename,mediaType,bytes.length,digest,primaryWorkspace,jobId,...who),
        env.DB.prepare(`INSERT INTO job_data_events
          (op_id,primary_id,job_id,owner_id,actor_id,idem,fingerprint,owner_version,kind,item_id,version,occurred_at)
          SELECT ?,?,?,?,?,?,?,?,'FINALIZE',?,1,? WHERE EXISTS(
            SELECT 1 FROM job_data_events WHERE primary_id=? AND job_id=? AND owner_id=? AND owner_version=?
              AND item_id=? AND kind='STAGE'
          ) AND ${currentMembership}`)
          .bind(finalizeOp,primaryWorkspace,jobId,actingWorkspace,auth.userId,finalizeKey,eventDigest,scope.owner_version,item,new Date().toISOString(),
            primaryWorkspace,jobId,actingWorkspace,scope.owner_version,item,...who),
      ]);
      const confirmed = await receipt(stageKey);
      if (!confirmed || confirmed.fingerprint !== eventDigest || confirmed.owner_version !== scope.owner_version) return problem('OPERATION_UNCONFIRMED');
      return reply(await respondData(),requestId,201);
    } catch (error) {
      const recovered = await sameReceipt(stageKey,eventDigest);
      if (recovered) return recovered;
      return problem(errorCode(error));
    }
  }

  if (section === 'attachments' && itemId && action === 'content' && request.method === 'GET') {
    const store = env.PRIVATE_EVIDENCE;
    if (!store) return problem('TEMPORARILY_UNAVAILABLE');
    const read = () => env.DB.prepare(`SELECT s.object_key,s.filename,s.media_type,s.byte_length,s.digest
      FROM job_data_events s WHERE s.primary_id=? AND s.job_id=? AND s.owner_id=? AND s.owner_version=?
        AND s.item_id=? AND s.kind='STAGE'
        AND ${ownerAccess} AND ${currentMembership}
        AND EXISTS(SELECT 1 FROM job_data_events f WHERE f.primary_id=s.primary_id AND f.job_id=s.job_id
          AND f.owner_id=s.owner_id AND f.owner_version=s.owner_version AND f.item_id=s.item_id AND f.kind='FINALIZE')
        AND NOT EXISTS(SELECT 1 FROM job_data_events r WHERE r.primary_id=s.primary_id AND r.job_id=s.job_id
          AND r.owner_id=s.owner_id AND r.item_id=s.item_id AND r.kind='REMOVE')`)
      .bind(primaryWorkspace,jobId,actingWorkspace,scope.owner_version,itemId,...ownerAccessBindings())
      .first<{object_key:string;filename:string;media_type:string;byte_length:number;digest:string}>();
    const record = await read();
    if (!record) return problem('RESOURCE_NOT_FOUND');
    try {
      const object = await store.get(record.object_key);
      if (!object) return problem('TEMPORARILY_UNAVAILABLE');
      const bytes = new Uint8Array(await object.arrayBuffer());
      if (bytes.length !== record.byte_length || await photoDigest(bytes) !== record.digest ||
        !inspectAttachment(bytes,record.media_type)) return problem('EVIDENCE_INVALID');
      if (!await read()) return problem('RESOURCE_NOT_FOUND');
      return new Response(bytes,{headers:{
        'Content-Type':record.media_type,
        'Cache-Control':'private, no-store',
        'X-Content-Type-Options':'nosniff',
        'Content-Disposition':`attachment; filename="${record.filename.replace(/["\\]/g,'_')}"`,
        'X-Request-Id':requestId,
      }});
    } catch {
      return problem('TEMPORARILY_UNAVAILABLE');
    }
  }

  if (section === 'attachments' && itemId && !action && request.method === 'DELETE') {
    if (!idempotency) return problem('INVALID_FIELD');
    const digest = await fingerprint(['REMOVE',primaryWorkspace,jobId,actingWorkspace,scope.owner_version,itemId]);
    const removeKey = idempotency;
    const prior = await sameReceipt(removeKey,digest);
    if (prior) return prior;
    if (!openJob) return problem('JOB_STATE_CONFLICT');
    try {
      const result = await insert('REMOVE',itemId,1,digest,removeKey);
      if (!result) return problem('VERSION_CONFLICT');
      return reply(await respondData(),requestId);
    } catch (error) {
      const recovered = await sameReceipt(removeKey,digest);
      return recovered ?? problem(errorCode(error));
    }
  }

  return new Response(null,{status:405,headers:{'X-Request-Id':requestId,'Cache-Control':'no-store'}});
}
