const TABLES={Task:'tasks',showTask:'occurrences',favorites:'lists',tomato:'focus'};
const clone=value=>structuredClone(value);
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const invalid=()=>Object.assign(new Error('便单增量记录未完整确认，需要全量核对'),{code:'sync_snapshot_required'});
const authError=error=>error?.status===401||['AUTH_REQUIRED','reauthorization_required'].includes(error?.code);
const cursor=value=>typeof value==='string'&&value.trim().length>0;
function version(value){
  if(typeof value==='number'&&!Number.isSafeInteger(value))return null;
  if(!['number','string'].includes(typeof value)||!/^\d+$/.test(String(value)))return null;
  return BigInt(value);
}
function complete(row,id){return object(row)&&typeof row.id==='string'&&row.id&&(id===undefined||row.id===id)&&object(row.attributes)&&row.version!==undefined&&row.version!==null;}
function checkedSnapshot(value){
  if(!object(value))throw invalid();
  for(const key of Object.values(TABLES)){
    const rows=value[key];
    if(!Array.isArray(rows)||!rows.every(row=>complete(row))||new Set(rows.map(row=>row.id)).size!==rows.length)throw invalid();
  }
  return clone(value);
}
function comparable(snapshot){return Object.values(TABLES).every(key=>snapshot[key].every(row=>version(row.version)!==null));}

/** Optional, memory-only cursor cache. A prepared read has no side effects until
 * its synchronous single-use commit; the coordinator owns the visible view. */
export function createIncrementalSync({client,enabled=false,fullCheckIntervalMs=15*60*1000,now=Date.now}={}){
  if(!client||typeof client.snapshot!=='function'||typeof enabled!=='boolean'||!Number.isFinite(fullCheckIntervalMs)||fullCheckIntervalMs<1||typeof now!=='function')throw new Error('便单增量核对配置无效');
  let generation=0,committed=null;
  function reset(){generation++;committed=null;}
  function setEnabled(value){
    if(typeof value!=='boolean')throw new Error('便单增量开关无效');
    if(enabled===value)return false;
    enabled=value;reset();return true;
  }
  function getState(){return{enabled,hasSnapshot:!!committed,cursor:committed?.cursor??null,lastFullSyncedAt:committed?.lastFullSyncedAt??null,syncMode:committed?.mode??null};}
  async function drain(base,start){
    if(!cursor(start)||!comparable(base))throw invalid();
    let current=start,checkpoint=null,hadEvents=false;
    const cursors=new Set(),events=new Map();
    for(let page=0;page<200;page++){
      if(cursors.has(current))throw invalid();
      cursors.add(current);
      const value=await client.syncChanges(current);
      if(!object(value)||!Array.isArray(value.changes))throw invalid();
      const next=value.nextCursor,end=value.newStartCursor;
      if(next!==undefined&&next!==null&&next!==''&&!cursor(next)||end!==undefined&&end!==null&&end!==''&&!cursor(end))throw invalid();
      for(const event of value.changes){
        if(!object(event)||typeof event.kind!=='string')throw invalid();
        if(!TABLES[event.kind])continue;
        if(typeof event.id!=='string'||!event.id.trim()||typeof event.deleted!=='boolean')throw invalid();
        if(object(event.record)&&event.record.kind!==undefined&&event.record.kind!==event.kind)throw invalid();
        if(object(event.record)&&event.record.id!==undefined&&event.record.id!==event.id)throw invalid();
        hadEvents=true;
        const key=JSON.stringify([event.kind,event.id]),previous=events.get(key);
        events.set(key,{...clone(event),duplicate:!!previous});
      }
      if(next){if(cursors.has(next))throw invalid();current=next;continue;}
      if(!cursor(end)||hadEvents&&end===start)throw invalid();
      checkpoint=end;break;
    }
    if(!checkpoint)throw invalid();
    const result=clone(base),maps=Object.fromEntries(Object.entries(TABLES).map(([kind,key])=>[kind,new Map(result[key].map(row=>[row.id,row]))]));
    let detailCount=0;
    for(const event of events.values()){
      const table=maps[event.kind],old=table.get(event.id),record=event.record;
      const oldVersion=old?version(old.version):null,newVersion=version(record?.version);
      const needsDetail=event.duplicate||event.deleted||!old||!complete(record,event.id)||newVersion===null||
        Object.keys(old.attributes).some(key=>!Object.hasOwn(record?.attributes??{},key))||
        newVersion===oldVersion&&JSON.stringify(record?.attributes)!==JSON.stringify(old.attributes);
      if(!needsDetail){if(newVersion>=oldVersion)table.set(event.id,clone(record));continue;}
      if(++detailCount>100)throw invalid();
      let verified;
      try{verified=await client.get(event.kind,event.id);}
      catch(error){if(error?.status===404){table.delete(event.id);continue;}throw error;}
      if(!complete(verified,event.id)||version(verified.version)===null)throw invalid();
      if(!old||version(verified.version)>=oldVersion)table.set(event.id,clone(verified));
    }
    for(const [kind,key] of Object.entries(TABLES))result[key]=[...maps[kind].values()];
    return{snapshot:result,cursor:checkpoint};
  }
  async function bootstrap(){
    const start=await client.syncStartCursor();
    if(!cursor(start?.startCursor))throw invalid();
    return drain(checkedSnapshot(await client.snapshot()),start.startCursor);
  }
  async function prepare({forceFull=false}={}){
    if(typeof forceFull!=='boolean')throw new Error('便单读取模式无效');
    const origin=generation,previous=committed,wasEnabled=enabled;
    const full=forceFull||!previous?.cursor||previous.lastFullSyncedAt===null||now()-previous.lastFullSyncedAt>=fullCheckIntervalMs;
    let next,mode='full',retryAt=previous?.retryAt??0;
    if(!wasEnabled){next={snapshot:checkedSnapshot(await client.snapshot()),cursor:null};}
    else if(now()<retryAt){next={snapshot:checkedSnapshot(await client.snapshot()),cursor:null};}
    else{
      try{
        if(full)next=await bootstrap();
        else{next=await drain(previous.snapshot,previous.cursor);mode='incremental';}
      }catch(error){
        if(authError(error))throw error;
        // Retry a broken baseline once with a fresh cursor. No failed pages are
        // published. An unavailable stream still permits ordinary full reads.
        try{next=await bootstrap();mode='full';}
        catch(rebuildError){
          if(authError(rebuildError))throw rebuildError;
          next={snapshot:checkedSnapshot(await client.snapshot()),cursor:null};mode='full';
          retryAt=now()+fullCheckIntervalMs;
        }
      }
    }
    const staged=checkedSnapshot(next.snapshot),checkpoint=next.cursor;
    let consumed=false;
    return{snapshot:clone(staged),mode,commit(){
      if(consumed||origin!==generation||wasEnabled!==enabled)return false;
      consumed=true;generation++;
      const at=now();
      committed={snapshot:staged,cursor:checkpoint,mode,lastFullSyncedAt:mode==='full'?at:previous?.lastFullSyncedAt??null,retryAt};
      return true;
    }};
  }
  return{prepare,reset,setEnabled,getState};
}
