import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanStagedEvidence } from '../backend/modules/compliance/stagedEvidenceCleanup.ts';

function harness(options:{active?:string[];evidence?:string[];failDb?:boolean;objects:Array<{key:string;uploaded:Date}>}){
  const deleted:string[]=[];let page=0;
  const statement=(keys:unknown[])=>({async first(){if(options.failDb)throw new Error('D1 unavailable');const key=String(keys[0]);return options.active?.includes(key)||options.evidence?.includes(key)?{present:1}:null;},async all(){if(options.failDb)throw new Error('D1 unavailable');return {results:[]};},async run(){if(options.failDb)throw new Error('D1 unavailable');return {meta:{changes:0}};}});
  const db={
    prepare(_sql:string){return Object.assign(statement([]),{bind(...keys:unknown[]){return statement(keys);}});},
    async batch(items:Array<{run:()=>Promise<{meta:{changes:number}}>}>){if(options.failDb)throw new Error('D1 unavailable');return Promise.all(items.map(item=>item.run()));},
  };
  const bucket={async list({cursor}:{cursor?:string}){const start=cursor?Number(cursor):0;const objects=options.objects.slice(start,start+1000);const next=start+objects.length;return {objects,truncated:next<options.objects.length,cursor:next<options.objects.length?String(next):undefined};},async delete(key:string){deleted.push(key);}};
  return {db:db as never,bucket,deleted};
}

test('cleanup deletes only old unreferenced stage keys and retains active, evidence and recent objects',async()=>{
  const now=Date.now();
  const h=harness({active:['stage/active'],evidence:['stage/evidence'],objects:[
    {key:'stage/active',uploaded:new Date(now-48*60*60*1000)},
    {key:'stage/evidence',uploaded:new Date(now-48*60*60*1000)},
    {key:'stage/recent',uploaded:new Date(now-23*60*60*1000)},
    {key:'stage/orphan',uploaded:new Date(now-25*60*60*1000)},
    {key:'private/verified',uploaded:new Date(now-48*60*60*1000)},
  ]});
  const result=await cleanStagedEvidence(h.db,h.bucket,now);
  assert.deepEqual(h.deleted,['stage/orphan']);
  assert.equal(result.deleted,1);
  assert.equal(result.retained,4);
});

test('D1 errors fail closed before removing any staged object',async()=>{
  const h=harness({failDb:true,objects:[{key:'stage/orphan',uploaded:new Date(Date.now()-48*60*60*1000)}]});
  await assert.rejects(cleanStagedEvidence(h.db,h.bucket),/D1 unavailable/);
  assert.deepEqual(h.deleted,[]);
});

test('cleanup processes only a bounded number of R2 pages per invocation',async()=>{
  const h=harness({objects:Array.from({length:6001},(_,i)=>({key:`stage/${i}`,uploaded:new Date()}))});
  const result=await cleanStagedEvidence(h.db,h.bucket,Date.now());
  assert.equal(result.listed,5000);
  assert.equal(result.truncated,true);
  assert.equal(result.deleted,0);
});
