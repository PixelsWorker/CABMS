import type { D1Database } from '../../db/d1.ts';

type ListedStageObject = { key:string; uploaded:Date };
export type StagedEvidenceBucket = {
  list(options:{prefix:string;cursor?:string;limit:number}):Promise<{objects:ListedStageObject[];truncated:boolean;cursor?:string}>;
  delete(key:string):Promise<void>;
};

const GRACE_MS=24*60*60*1000;
const PAGE_SIZE=1000;
const MAX_PAGES=5;
const MAX_STALE_ROWS=20;

/** Retire at most one aggregate staging quota per run, using each row's own occurrence version. */
export async function retireStaleUploadReservations(db:D1Database):Promise<number> {
  const stale=await db.prepare(`SELECT u.id FROM compliance_uploads u JOIN compliance_jobs j
      ON j.workspace_id=u.workspace_id AND j.id=u.job_id
    WHERE NOT EXISTS(SELECT 1 FROM compliance_evidence e WHERE e.id=u.id)
      AND (j.status<>'OPEN' OR u.job_version<j.version OR u.answer_version<coalesce((
        SELECT max(a.version) FROM compliance_answers a WHERE a.workspace_id=u.workspace_id
          AND a.job_id=u.job_id AND a.occurrence_key=u.occurrence_key),0))
    LIMIT ${MAX_STALE_ROWS}`).all<{id:string}>();
  const ids=stale.results.map(row=>row.id);
  if(!ids.length)return 0;
  const marks=ids.map(()=>'?').join(',');
  const predicate=`u.id IN (${marks}) AND NOT EXISTS(SELECT 1 FROM compliance_evidence e WHERE e.id=u.id)
    AND EXISTS(SELECT 1 FROM compliance_jobs j WHERE j.workspace_id=u.workspace_id AND j.id=u.job_id
      AND (j.status<>'OPEN' OR u.job_version<j.version OR u.answer_version<coalesce((
        SELECT max(a.version) FROM compliance_answers a WHERE a.workspace_id=u.workspace_id
          AND a.job_id=u.job_id AND a.occurrence_key=u.occurrence_key),0)))`;
  const retired=await db.batch([
    db.prepare(`UPDATE compliance_upload_stage_generations SET state='RETIRED',retired_at=unixepoch()
      WHERE state='ACTIVE' AND upload_id IN (SELECT u.id FROM compliance_uploads u WHERE ${predicate})`).bind(...ids),
    db.prepare(`DELETE FROM compliance_uploads WHERE id IN (SELECT u.id FROM compliance_uploads u WHERE ${predicate})
      AND EXISTS(SELECT 1 FROM compliance_upload_stage_generations g WHERE g.upload_id=compliance_uploads.id AND g.state='RETIRED')`).bind(...ids),
  ]);
  return retired[1].meta.changes;
}

/** Delete only aged stage objects with no active upload or committed evidence reference. */
export async function cleanStagedEvidence(
  db:D1Database,
  bucket:StagedEvidenceBucket,
  now=Date.now(),
):Promise<{listed:number;retained:number;deleted:number;truncated:boolean}> {
  await retireStaleUploadReservations(db);
  const cutoff=now-GRACE_MS;
  let cursor:string|undefined;
  let listed=0,retained=0,deleted=0,truncated=false;
  for(let page=0;page<MAX_PAGES;page++){
    const result=await bucket.list({prefix:'stage/',...(cursor?{cursor}:{}),limit:PAGE_SIZE});
    listed+=result.objects.length;
    for(const object of result.objects){
      if(!object.key.startsWith('stage/') || !(object.uploaded instanceof Date) || object.uploaded.getTime()>cutoff){retained++;continue;}
      // Any D1 failure aborts before another delete. A missing D1 binding/row is
      // not evidence that an object is safe to remove.
      const reference=await db.prepare(`SELECT 1 AS present WHERE
        EXISTS(SELECT 1 FROM compliance_upload_stage_generations g
          JOIN compliance_uploads u ON u.id=g.upload_id AND u.workspace_id=g.workspace_id
            AND u.job_id=g.job_id AND u.occurrence_key=g.occurrence_key
          WHERE g.storage_key=? AND g.state='ACTIVE'
            AND NOT EXISTS(SELECT 1 FROM compliance_evidence e WHERE e.id=u.id))
        OR EXISTS(SELECT 1 FROM compliance_evidence e WHERE e.storage_key=?)`)
        .bind(object.key,object.key).first<{present:number}>();
      if(reference){retained++;continue;}
      await bucket.delete(object.key);
      deleted++;
    }
    if(!result.truncated){truncated=false;break;}
    if(!result.cursor)throw new Error('R2 stage cleanup returned a truncated page without a cursor');
    cursor=result.cursor;
    truncated=page===MAX_PAGES-1;
  }
  // Retired generation metadata is only a cleanup tombstone. Keep it for 30d,
  // then prune it once no evidence row names its stage key. R2 objects remain
  // independently discoverable by prefix and upload age if a late PUT appears.
  await db.prepare(`DELETE FROM compliance_upload_stage_generations
    WHERE state='RETIRED' AND retired_at < unixepoch()-2592000
      AND NOT EXISTS(SELECT 1 FROM compliance_evidence e WHERE e.storage_key=compliance_upload_stage_generations.storage_key)`)
    .run();
  return {listed,retained,deleted,truncated};
}
