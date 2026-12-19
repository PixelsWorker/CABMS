import { buildApiUrl } from './g01Client.ts';

export type GoogleCalendarReadEvent=
 |{id:string;title:string;all_day:true;start_date:string;end_date:string}
 |{id:string;title:string;starts_at:string;ends_at:string};
export type GoogleCalendarReadResult={status:'available'|'disabled'|'error';events:GoogleCalendarReadEvent[]};

const validDate=(value:unknown):value is string=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&
 Number.isFinite(Date.parse(`${value}T00:00:00.000Z`))&&new Date(`${value}T00:00:00.000Z`).toISOString().slice(0,10)===value;

/** Read-only display transport. It stores no tokens, state, or provider credentials. */
export async function readGoogleCalendar(workspace:string,from:string,to:string,getToken:()=>Promise<string>):Promise<GoogleCalendarReadResult>{
 const token=await getToken();
 const query=new URLSearchParams({source:'google',from,to});
 const response=await fetch(buildApiUrl(`/api/v1/workspaces/${encodeURIComponent(workspace)}/visits?${query}`),{
  method:'GET',cache:'no-store',signal:AbortSignal.timeout(12000),headers:{Authorization:`Bearer ${token}`},
 });
 if(!response.ok)throw new Error('Google Calendar read unavailable');
 const result=await response.json() as {status?:unknown;events?:unknown};
 if(!['available','disabled','error'].includes(typeof result.status==='string'?result.status:'')||!Array.isArray(result.events))throw new Error('Google Calendar response invalid');
 const events:GoogleCalendarReadEvent[]=result.events.flatMap((raw:unknown):GoogleCalendarReadEvent[]=>{
  if(!raw||typeof raw!=='object')return [];
  const event=raw as Record<string,unknown>;
  if(typeof event.id!=='string'||typeof event.title!=='string')return [];
  if(event.all_day===true&&validDate(event.start_date)&&validDate(event.end_date)&&event.end_date>event.start_date)
   return [{id:event.id,title:event.title,all_day:true,start_date:event.start_date,end_date:event.end_date}];
  if(event.all_day!==true&&typeof event.starts_at==='string'&&typeof event.ends_at==='string'&&
   Number.isFinite(Date.parse(event.starts_at))&&Number.isFinite(Date.parse(event.ends_at))&&Date.parse(event.ends_at)>Date.parse(event.starts_at))
   return [{id:event.id,title:event.title,starts_at:event.starts_at,ends_at:event.ends_at}];
  return [];
 });
 return {status:result.status as GoogleCalendarReadResult['status'],events};
}
