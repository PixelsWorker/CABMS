import type {Env} from '../../types.ts';
import {authorizeWorkspaceAccess,type AuthenticationService} from '../auth.ts';
import {currentMembership} from './complianceJobs.ts';
import {complianceProblem} from '../../modules/compliance/problems.ts';
import { cancelQueuedReminders, communicationStorageReady, prepareCommunication } from '../../modules/communications/operations.ts';
import { CalendarProviderError, calendarProviderEnabled, googleCalendarListEvents, resolveWorkspaceCalendarId } from '../../modules/calendar/googleCalendarAdapter.ts';
import { calendarEventId } from '../../modules/calendar/sync.ts';

type Visit={visit_id:string;job_id:string;technician_id:string;starts_at:string;duration_minutes:number;status:'SCHEDULED'|'CANCELLED';reason:string;version:number;primary_workspace_id?:string};
const current=`v.version=(SELECT max(h.version) FROM compliance_visit_events h WHERE h.workspace_id=v.workspace_id AND h.visit_id=v.visit_id)`;

export type NormalizedGoogleEvent=
 |{id:string;title:string;all_day:true;start_date:string;end_date:string}
 |{id:string;title:string;starts_at:string;ends_at:string};

function validGoogleDate(value:unknown):value is string{
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
 const time=Date.parse(`${value}T00:00:00.000Z`);
 return Number.isFinite(time)&&new Date(time).toISOString().slice(0,10)===value;
}

function validGoogleDateTime(value:unknown):value is string{
 return typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&
  validGoogleDate(value.slice(0,10))&&Number.isFinite(Date.parse(value));
}

/** Drop malformed provider values and retain Google all-day exclusive-end dates without inventing a clock time. */
export function normalizeGoogleCalendarEvent(raw:unknown,index:number,cabmsIds:ReadonlySet<string>):NormalizedGoogleEvent|null{
 if(!raw||typeof raw!=='object')return null;
 const event=raw as {id?:unknown;summary?:unknown;status?:unknown;start?:{dateTime?:unknown;date?:unknown};end?:{dateTime?:unknown;date?:unknown}};
 if(typeof event.id!=='string'||cabmsIds.has(event.id)||event.status==='cancelled')return null;
 const title=typeof event.summary==='string'?event.summary.slice(0,200)||'Untitled event':'Untitled event';
 if(validGoogleDate(event.start?.date)&&validGoogleDate(event.end?.date)&&event.start?.dateTime===undefined&&event.end?.dateTime===undefined){
  if(event.end.date<=event.start.date)return null;
  return {id:`google-${index}`,title,all_day:true,start_date:event.start.date,end_date:event.end.date};
 }
 if(event.start?.date!==undefined||event.end?.date!==undefined||!validGoogleDateTime(event.start?.dateTime)||!validGoogleDateTime(event.end?.dateTime))return null;
 const start=Date.parse(event.start.dateTime),end=Date.parse(event.end.dateTime);
 if(end<=start)return null;
 return {id:`google-${index}`,title,starts_at:new Date(start).toISOString(),ends_at:new Date(end).toISOString()};
}

export async function handleVisits(request:Request,env:Env,workspace:string,requestId:string,authentication:AuthenticationService,clock=Date.now){
 const problem=(code:Parameters<typeof complianceProblem>[0])=>complianceProblem(code,requestId);
 const reply=(data:unknown)=>Response.json(data,{headers:{'X-Request-Id':requestId,'Cache-Control':'no-store'}});
 const auth=await authentication.authenticateRequest(env.DB,request,env);
 if(!auth)return problem('AUTHENTICATION_REQUIRED');
 const member=await authorizeWorkspaceAccess(env.DB,workspace,auth);
 if(!member)return problem('ACTION_DENIED');
 const who=[workspace,auth.userId,auth.providerSubjectId,member.role];
 if(!await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='compliance_visit_events_no_update'").first())return problem('OPERATIONAL_STORAGE_NOT_READY');
 if(request.method==='GET'&&new URL(request.url).searchParams.get('source')==='google'){
  // This view is deliberately limited to the three configured businesses; labels never choose a target.
  if(!['solarcell','smart_home','cctv'].includes(workspace)||member.role==='technician')return problem('ACTION_DENIED');
  const url=new URL(request.url),from=url.searchParams.get('from')??'',to=url.searchParams.get('to')??'';
  const day=(value:string)=>{if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;const time=Date.parse(`${value}T00:00:00.000Z`);return Number.isFinite(time)&&new Date(time).toISOString().slice(0,10)===value;};
  if(!day(from)||!day(to)||Date.parse(`${to}T00:00:00.000Z`)-Date.parse(`${from}T00:00:00.000Z`)>31*86_400_000||to<=from)return problem('INVALID_FIELD');
  const rangeStart=new Date(`${from}T00:00:00+10:00`).toISOString(),rangeEnd=new Date(`${to}T00:00:00+10:00`).toISOString();
  try{
   // Resolve before any provider I/O so missing/ambiguous maps fail closed.
   resolveWorkspaceCalendarId(env,workspace);
   const [providerEvents,knownVisits]=await Promise.all([
    googleCalendarListEvents(env,workspace,from,to),
    env.DB.prepare(`SELECT DISTINCT v.visit_id FROM compliance_visit_events v WHERE v.workspace_id=? AND v.starts_at>=? AND v.starts_at<?
      AND v.version=(SELECT max(h.version) FROM compliance_visit_events h WHERE h.workspace_id=v.workspace_id AND h.visit_id=v.visit_id)`)
      .bind(workspace,rangeStart,rangeEnd).all<{visit_id:string}>(),
   ]);
   const cabmsIds=new Set(await Promise.all(knownVisits.results.map(row=>calendarEventId(workspace,row.visit_id))));
   const events=providerEvents.map((raw,index)=>normalizeGoogleCalendarEvent(raw,index,cabmsIds)).filter((event):event is NormalizedGoogleEvent=>event!==null);
   return reply({status:'available',events});
  }catch(error){
   if(error instanceof CalendarProviderError&&['DISABLED','NOT_CONFIGURED','WORKSPACE_CALENDAR_MISSING'].includes(error.code))return reply({status:'disabled',events:[]});
   const diagnostic = error instanceof CalendarProviderError
    ? { error_code: error.code, failure_kind: error.failureKind ?? null, provider_status: error.providerStatus ?? null }
    : { error_code: 'INTERNAL_ERROR', failure_kind: null, provider_status: null };
   // The diagnostic is deliberately restricted to allowlisted classifications; never log raw provider errors or payloads.
   console.warn(JSON.stringify({
    event: 'CALENDAR_LIVE_READ_FAILED',
    request_id: requestId,
    workspace_id: workspace,
    ...diagnostic,
   }));
   return reply({status:'error',events:[],...diagnostic});
  }
 }
 const key=request.headers.get('Idempotency-Key');
 const receipt=()=>env.DB.prepare(`SELECT visit_id,job_id,technician_id,starts_at,duration_minutes,status,reason,version FROM compliance_visit_events WHERE workspace_id=? AND actor_id=? AND operation_key=? AND ${currentMembership}`).bind(workspace,auth.userId,key,...who).first<Visit>();
 if(request.method==='GET'){
  if(key){
   if(member.role==='technician')return problem('ACTION_DENIED');
   const requestedPrimary=new URL(request.url).searchParams.get('primary_workspace_id');
   if(requestedPrimary===null){const row=await receipt();return row?reply(row):problem('RESOURCE_NOT_FOUND');}
   if(!/^[a-zA-Z0-9_-]{1,128}$/.test(requestedPrimary)||requestedPrimary===workspace)return problem('INVALID_FIELD');
   const crossReady=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='cross_company_participation'").first())&&
    Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cross_company_record_responsibilities'").first());
   if(!crossReady)return problem('RESOURCE_NOT_FOUND');
   const crossRow=await env.DB.prepare(`SELECT v.workspace_id AS primary_workspace_id,v.visit_id,v.job_id,v.technician_id,v.starts_at,v.duration_minutes,v.status,v.reason,v.version
    FROM compliance_visit_events v JOIN cross_company_record_responsibilities r
     ON r.primary_workspace_id=v.workspace_id AND r.job_id=v.job_id AND r.record_kind='VISIT' AND r.record_key=v.visit_id
    WHERE v.workspace_id=? AND v.actor_id=? AND v.operation_key=? AND r.responsible_workspace_id=? AND ${currentMembership}
     AND EXISTS(SELECT 1 FROM cross_company_participation p WHERE p.primary_workspace_id=v.workspace_id AND p.job_id=v.job_id
       AND p.participant_workspace_id=? AND p.state='ACTIVE')`).bind(requestedPrimary,auth.userId,key,workspace,...who,workspace).first<Visit>();
   return crossRow?reply({...crossRow,communication_status:'NOT_SCHEDULED_CROSS_COMPANY'}):problem('RESOURCE_NOT_FOUND');
  }
  const hasEffectiveDetail=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='job_effective_detail'").first());
  const effectiveTitle=hasEffectiveDetail
   ?`(SELECT d.title FROM job_effective_detail d WHERE d.primary_workspace_id=j.workspace_id AND d.job_id=j.id)`
   :'j.title';
  const rows=await env.DB.prepare(`SELECT v.visit_id,v.job_id,v.starts_at,v.duration_minutes,
   CASE WHEN v.status='SCHEDULED' AND j.status IN ('CANCELLED','COMPLETED') THEN 'CANCELLED' ELSE v.status END AS status,
   v.version,v.technician_id,v.reason,${effectiveTitle} AS title,j.status AS job_status,u.display_name AS technician
   FROM compliance_visit_events v JOIN compliance_jobs j ON j.workspace_id=v.workspace_id AND j.id=v.job_id JOIN users u ON u.id=v.technician_id
   WHERE v.workspace_id=? AND ${current} AND (?<>'technician' OR (v.technician_id=? AND j.assignee_id=?)) AND ${currentMembership}
   ORDER BY v.starts_at,v.visit_id`).bind(workspace,member.role,auth.userId,auth.userId,...who).all();
  const crossReady=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='cross_company_participation'").first())&&
    Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cross_company_record_responsibilities'").first());
  if(!crossReady)return reply(rows.results);
  const crossRows=await env.DB.prepare(`SELECT v.visit_id,v.job_id,v.starts_at,v.duration_minutes,
   CASE WHEN v.status='SCHEDULED' AND j.status IN ('CANCELLED','COMPLETED') THEN 'CANCELLED' ELSE v.status END AS status,
   v.workspace_id AS primary_workspace_id,v.version,v.technician_id,v.reason,${effectiveTitle} AS title,j.status AS job_status,u.display_name AS technician,
   'NOT_SCHEDULED_CROSS_COMPANY' AS communication_status
   FROM compliance_visit_events v JOIN compliance_jobs j ON j.workspace_id=v.workspace_id AND j.id=v.job_id
   JOIN users u ON u.id=v.technician_id JOIN cross_company_record_responsibilities r
    ON r.primary_workspace_id=v.workspace_id AND r.job_id=v.job_id AND r.record_kind='VISIT' AND r.record_key=v.visit_id
   WHERE r.responsible_workspace_id=? AND ${current} AND (?<>'technician' OR v.technician_id=?) AND ${currentMembership}
    AND EXISTS(SELECT 1 FROM cross_company_participation p WHERE p.primary_workspace_id=v.workspace_id AND p.job_id=v.job_id
      AND p.participant_workspace_id=? AND p.state='ACTIVE')
   ORDER BY v.starts_at,v.visit_id`).bind(workspace,member.role,auth.userId,...who,workspace).all();
  return reply([...rows.results,...crossRows.results]);
 }
 if(request.method!=='POST')return new Response(null,{status:405});
 if(member.role==='technician')return problem('ACTION_DENIED');
 const body=await request.json().catch(()=>null) as Visit|null;
 if(!key||key.length>128||!body||typeof body!=='object'||!Number.isSafeInteger(body.version)||body.version<1||
  ![body.visit_id,body.job_id,body.technician_id].every(s=>typeof s==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(s))||
  (body.primary_workspace_id!==undefined&&(typeof body.primary_workspace_id!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(body.primary_workspace_id)||body.primary_workspace_id===workspace))||
  typeof body.starts_at!=='string'||!Number.isFinite(Date.parse(body.starts_at))||new Date(body.starts_at).toISOString()!==body.starts_at||
  !Number.isInteger(body.duration_minutes)||body.duration_minutes<1||body.duration_minutes>1440||
  !['SCHEDULED','CANCELLED'].includes(body.status)||typeof body.reason!=='string'||body.reason.length>1000||
  (body.status==='CANCELLED'&&(!body.reason.trim()||body.version===1)))return problem('INVALID_FIELD');
 if(body.primary_workspace_id){
  const crossReady=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='cross_company_participation'").first())&&
    Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cross_company_record_responsibilities'").first());
  if(!crossReady)return problem('OPERATIONAL_STORAGE_NOT_READY');
  // The URL workspace is the responsible participating business; the job and
  // all event history remain in the single canonical primary workspace.
  const primary=body.primary_workspace_id;
  const crossReply=(row:Visit)=>reply({...row,communication_status:'NOT_SCHEDULED_CROSS_COMPANY'});
  const crossReceipt=()=>env.DB.prepare(`SELECT v.workspace_id AS primary_workspace_id,v.visit_id,v.job_id,v.technician_id,v.starts_at,v.duration_minutes,v.status,v.reason,v.version
   FROM compliance_visit_events v JOIN cross_company_record_responsibilities r
    ON r.primary_workspace_id=v.workspace_id AND r.job_id=v.job_id AND r.record_kind='VISIT' AND r.record_key=v.visit_id
   WHERE v.workspace_id=? AND v.actor_id=? AND v.operation_key=? AND r.responsible_workspace_id=? AND ${currentMembership}
    AND EXISTS(SELECT 1 FROM cross_company_participation p WHERE p.primary_workspace_id=v.workspace_id AND p.job_id=v.job_id
      AND p.participant_workspace_id=? AND p.state='ACTIVE')`)
    .bind(primary,auth.userId,key,workspace,...who,workspace).first<Visit>();
  const reconcileCross=async()=>{const row=await crossReceipt();if(!row)return null;return Object.keys(row).every(k=>row[k as keyof Visit]===body[k as keyof Visit])?crossReply(row):problem('IDEMPOTENCY_KEY_REUSED');};
  try{
   const saved=await reconcileCross();if(saved)return saved;
   const event=env.DB.prepare(`INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,technician_id,starts_at,duration_minutes,status,reason,actor_id,operation_key)
    SELECT ?,?,?,?,?,?,?,?,?,?,? FROM compliance_jobs j
    WHERE j.workspace_id=? AND j.id=? AND (?='CANCELLED' OR j.status='OPEN')
     AND EXISTS(SELECT 1 FROM cross_company_participation p WHERE p.primary_workspace_id=j.workspace_id AND p.job_id=j.id
       AND p.participant_workspace_id=? AND p.state='ACTIVE')
     AND ${currentMembership}
     AND (?='CANCELLED' OR EXISTS(SELECT 1 FROM workspace_memberships tm JOIN users tu ON tu.id=tm.user_id AND tu.disabled=0
       LEFT JOIN workspace_technician_profiles tp ON tp.workspace_id=tm.workspace_id AND tp.user_id=tm.user_id
       WHERE tm.workspace_id=? AND tm.user_id=? AND tm.membership_status='ACTIVE' AND (tm.role='technician' OR tp.active=1)))
     AND ?=1+coalesce((SELECT max(h.version) FROM compliance_visit_events h WHERE h.workspace_id=j.workspace_id AND h.visit_id=?),0)
     AND (?=1 OR EXISTS(SELECT 1 FROM compliance_visit_events v WHERE v.workspace_id=j.workspace_id AND v.job_id=j.id
       AND v.visit_id=? AND v.version=? AND v.status='SCHEDULED'
       AND (?<>'CANCELLED' OR (v.starts_at=? AND v.technician_id=? AND v.duration_minutes=?))))
     AND (?=1 OR EXISTS(SELECT 1 FROM cross_company_record_responsibilities r WHERE r.primary_workspace_id=j.workspace_id
       AND r.job_id=j.id AND r.record_kind='VISIT' AND r.record_key=? AND r.responsible_workspace_id=?))`)
    .bind(primary,body.visit_id,body.version,body.job_id,body.technician_id,body.starts_at,body.duration_minutes,body.status,body.reason,auth.userId,key,
      primary,body.job_id,body.status,workspace,...who,body.status,workspace,body.technician_id,body.version,body.visit_id,body.version,body.visit_id,body.version-1,
      body.status,body.starts_at,body.technician_id,body.duration_minutes,body.version,body.visit_id,workspace);
   const attribution=env.DB.prepare(`INSERT INTO cross_company_record_responsibilities
     (primary_workspace_id,job_id,record_kind,record_key,record_version,responsible_workspace_id,assigned_by_user_id,assigned_at_ms)
     SELECT v.workspace_id,v.job_id,'VISIT',v.visit_id,v.version,?,?,?
     FROM compliance_visit_events v WHERE v.workspace_id=? AND v.visit_id=? AND v.version=1 AND v.actor_id=? AND v.operation_key=?
      AND ${currentMembership}
      AND EXISTS(SELECT 1 FROM cross_company_participation p WHERE p.primary_workspace_id=v.workspace_id AND p.job_id=v.job_id
       AND p.participant_workspace_id=? AND p.state='ACTIVE')`)
    .bind(workspace,auth.userId,clock(),primary,body.visit_id,auth.userId,key,...who,workspace);
   const writes=[event];
   if(body.version===1)writes.push(attribution);
   const [result]=await env.DB.batch(writes);
   const savedAfterWrite=await reconcileCross();if(savedAfterWrite)return savedAfterWrite;
   if(result.meta.changes)return problem('OPERATION_UNCONFIRMED');
   return problem('VERSION_CONFLICT');
  }catch{return await reconcileCross().catch(()=>null)??problem('OPERATION_UNCONFIRMED');}
 }
 const reconcile=async()=>{const row=await receipt();if(!row)return null;return Object.keys(row).every(k=>row[k as keyof Visit]===body[k as keyof Visit])?reply(row):problem('IDEMPOTENCY_KEY_REUSED');};
 try{
  const saved=await reconcile();if(saved)return saved;
  const hasCrossResponsibilities=Boolean(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cross_company_record_responsibilities'").first());
  const primaryOwnerGuard=hasCrossResponsibilities?`AND NOT EXISTS(SELECT 1 FROM cross_company_record_responsibilities r
    WHERE r.primary_workspace_id=j.workspace_id AND r.job_id=j.id AND r.record_kind='VISIT' AND r.record_key=?
      AND r.responsible_workspace_id<>j.workspace_id)`:'';
  const primaryBinds=[workspace,body.visit_id,body.version,body.job_id,body.technician_id,body.starts_at,body.duration_minutes,body.status,body.reason,auth.userId,key,
    workspace,body.job_id,body.status,...who,body.status,body.technician_id,auth.userId,member.role,body.version,body.visit_id,body.version,body.visit_id,body.version-1,body.status,body.starts_at,body.technician_id,body.duration_minutes];
  if(hasCrossResponsibilities)primaryBinds.push(body.visit_id);
  const write=env.DB.prepare(`INSERT INTO compliance_visit_events(workspace_id,visit_id,version,job_id,technician_id,starts_at,duration_minutes,status,reason,actor_id,operation_key)
   SELECT ?,?,?,?,?,?,?,?,?,?,? FROM compliance_jobs j WHERE j.workspace_id=? AND j.id=? AND (?='CANCELLED' OR j.status='OPEN') AND ${currentMembership}
   AND (?='CANCELLED' OR EXISTS(SELECT 1 FROM workspace_memberships m JOIN users u ON u.id=m.user_id
      WHERE m.workspace_id=j.workspace_id AND m.user_id=j.assignee_id AND m.user_id=? AND m.membership_status='ACTIVE' AND u.disabled=0
        AND (m.role='technician' OR (m.user_id=? AND m.role IN ('owner_admin','super_admin') AND m.role=?))))
   AND ?=1+coalesce((SELECT max(version) FROM compliance_visit_events WHERE workspace_id=j.workspace_id AND visit_id=?),0)
   AND (?=1 OR EXISTS(SELECT 1 FROM compliance_visit_events v WHERE v.workspace_id=j.workspace_id AND v.job_id=j.id AND v.visit_id=? AND v.version=? AND v.status='SCHEDULED'
      AND (?<>'CANCELLED' OR (v.starts_at=? AND v.technician_id=? AND v.duration_minutes=?)))) ${primaryOwnerGuard}`).bind(...primaryBinds);
  const writes = [write];
  if (await communicationStorageReady(env.DB)) {
    const now = clock();
    const marker = `EXISTS (SELECT 1 FROM compliance_visit_events
      WHERE workspace_id=? AND visit_id=? AND version=? AND actor_id=? AND operation_key=? AND ${currentMembership})`;
    const bindings = [workspace, body.visit_id, body.version, auth.userId, key, ...who];
    writes.push(...cancelQueuedReminders(env.DB, workspace, body.job_id, now, marker, bindings,
      { id: body.visit_id, version: body.version }));
    if (body.status === 'SCHEDULED') {
      const reminder = await prepareCommunication(env, {
        workspace, job: body.job_id, kind: 'REMINDER', actor: auth.userId, now,
        visit: { id: body.visit_id, version: body.version, startsAt: body.starts_at },
      }, { sql: marker, bindings });
      if (reminder) writes.push(...reminder.statements);
    }
  }
  const [result] = await env.DB.batch(writes);
  const savedAfterWrite=await reconcile();
  if(savedAfterWrite)return savedAfterWrite;
  if(result.meta.changes)return problem('OPERATION_UNCONFIRMED');
  if(body.status==='SCHEDULED' && await env.DB.prepare(`SELECT 1 FROM compliance_jobs j
    WHERE j.workspace_id=? AND j.id=? AND j.status='OPEN' AND j.assignee_id IS NOT ? AND ${currentMembership}`)
    .bind(workspace,body.job_id,body.technician_id,...who).first())return problem('VISIT_ASSIGNEE_MISMATCH');
  return problem('VERSION_CONFLICT');
 }catch{return await reconcile().catch(()=>null)??problem('OPERATION_UNCONFIRMED');}
}

export async function handleCalendarConfig(request:Request,env:Env,workspace:string,requestId:string,authentication:AuthenticationService):Promise<Response>{
 const problem=(code:Parameters<typeof complianceProblem>[0])=>complianceProblem(code,requestId);
 const reply=(data:unknown)=>Response.json(data,{headers:{'X-Request-Id':requestId,'Cache-Control':'no-store'}});
 if(request.method!=='GET')return new Response(null,{status:405,headers:{'X-Request-Id':requestId,'Cache-Control':'no-store','Allow':'GET'}});
 const auth=await authentication.authenticateRequest(env.DB,request,env);
 if(!auth)return problem('AUTHENTICATION_REQUIRED');
 // Match the existing complete-calendar read scope used by the Google visits branch.
 if(!['solarcell','smart_home','cctv'].includes(workspace))return problem('ACTION_DENIED');
 const member=await authorizeWorkspaceAccess(env.DB,workspace,auth);
 if(!member||member.role==='technician')return problem('ACTION_DENIED');
 const syncEnabled=env.CALENDAR_SYNC_ENABLED==='true';
 const liveEnabled=env.GOOGLE_CALENDAR_LIVE_ENABLED==='true';
 const writesEnabled=env.GOOGLE_CALENDAR_WRITES_ENABLED==='true';
 const enabled=calendarProviderEnabled(env);
 let calendarId:string|null=null;
 try{calendarId=resolveWorkspaceCalendarId(env,workspace);}catch{calendarId=null;}
 const calendarUrl=calendarId?`https://calendar.google.com/calendar/u/0/r?src=${encodeURIComponent(calendarId)}`:null;
 const embedUrl=calendarId?`https://calendar.google.com/calendar/embed?src=${encodeURIComponent(calendarId)}&ctz=Australia%2FBrisbane`:null;
 let provider:string|null=null;
 try{
  const row=await env.DB.prepare('SELECT calendar_provider FROM workspace_provider_configs WHERE workspace_id = ?').bind(workspace).first<{calendar_provider:string}>();
  if(row?.calendar_provider==='sandbox_local'||row?.calendar_provider==='google_calendar_sandbox')provider=row.calendar_provider;
 }catch{/* Missing/unavailable optional provider storage is reported as unknown, never inferred local. */}
 return reply({enabled,provider,calendarId,calendarUrl,embedUrl,mapped:calendarId!==null,syncEnabled,liveEnabled,writesEnabled});
}
