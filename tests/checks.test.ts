import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {randomBytes} from "node:crypto";
import {Store} from "../server/storage";
import {ArchiveWorker} from "../server/archive";
import {ScheduledChecks,progressResult,searchChats,CADENCE} from "../server/checks";
const MIN=60000,DAY=86400000,NOW=Date.parse("2026-10-30T16:00:00Z"),ACCOUNT="account";
function fixture(){
  const dir=mkdtempSync(`${tmpdir()}/telegram-checks-`),key=randomBytes(32).toString("hex");
  const cipher=new Store(`${dir}/outbox.sqlite`,key);let at=NOW;
  const env={DATA_DIR:dir,UNIPILE_BASE_URL:"https://api47.unipile.com:17757",UNIPILE_ACCOUNT_ID:ACCOUNT,
    UNIPILE_ARCHIVE_API_KEY:"provider-secret",ARCHIVE_SYNC_ENABLED:"true",ASSISTANT_API_TOKEN:"local-secret"};
  const initial=[
    {id:"vio",provider_id:"1003662391",name:"Виолетта",type:0},
    {id:"person",provider_id:"200",name:"Личный собеседник",type:0},
    {id:"group",provider_id:"300",name:"Контрольная группа",type:1}];
  let sourceMessage:any=null,failHttp=false,providerStatus=200,providerCalls=0;
  const w=new ArchiveWorker(env,cipher,async(input,init)=>{
    providerCalls++;assert.equal(init?.method,"GET");const u=new URL(String(input));
    assert.ok(!u.pathname.includes("/sync"));
    if(providerStatus!==200)return new Response("PRIVATE_PROVIDER_ERROR",{status:providerStatus,headers:{"Retry-After":"3600"}});
    assert.ok(u.searchParams.get("after"));assert.equal(u.searchParams.get("limit"),"50");
    const id=u.pathname.split("/")[4];
    return Response.json({items:sourceMessage?.chat_id===id?[sourceMessage]:[],cursor:null});
  },()=>at,0);
  for(const c of initial){
    w.store.putChat({...c,account_type:"TELEGRAM",account_id:ACCOUNT},ACCOUNT);
    w.store.savePage(c.id,[{id:"old-"+c.id,chat_id:c.id,timestamp:new Date(NOW-MIN).toISOString(),
      text:"PRIVATE_ARCHIVE_TEXT",is_sender:0,attachments:[]}],NOW-DAY,NOW,null);
  }
  const fetcher:typeof fetch=async(input,init)=>{
    const u=new URL(String(input));assert.equal(u.hostname,"127.0.0.1");assert.equal(init?.method,"GET");
    if(failHttp)return new Response("unavailable",{status:503});
    if(u.pathname==="/healthz")return Response.json({ok:true});
    assert.equal((init?.headers as any).Authorization,"Bearer local-secret");
    if(u.pathname.endsWith("/monitor"))return Response.json({state:"RUNNING",stale:false});
    if(u.pathname.endsWith("/status"))return Response.json(w.status());
    if(u.pathname.endsWith("/search"))return Response.json(searchChats(w.store.chats(),u.searchParams.get("q")||""));
    if(u.pathname.endsWith("/messages")){
      const id=u.searchParams.get("chatId")!,mid=u.searchParams.get("messageId");
      const m=mid?w.store.message(id,mid):null;
      return Response.json({...mid?{items:m?[m]:[],nextCursor:null}:w.store.messages(id,undefined),sync:w.store.freshness(id)});
    }
    throw Error("Unexpected path");
  };
  const checks=new ScheduledChecks(w,cipher,env,fetcher,()=>at);
  return {dir,cipher,w,checks,env,fetcher,now:()=>at,advance:(n:number)=>at+=n,
    setMessage:(m:any)=>sourceMessage=m,failHttp:(v:boolean)=>failHttp=v,
    providerStatus:(v:number)=>providerStatus=v,calls:()=>providerCalls,
    msg:(id="new")=>({id,chat_id:"vio",timestamp:new Date(at).toISOString(),text:"PRIVATE_NEW_MESSAGE",
      is_sender:0,attachments:[]}),close:async()=>{await checks.stop();w.stop();cipher.close();rmSync(dir,{recursive:true,force:true});}};
}
test("report names chats the archive cannot synchronize, live and without storing them",async()=>{
  const f=fixture();
  try{
    assert.deepEqual(f.checks.report().failedChats,[]);
    f.w.store.chatFailed("person","HTTP_404",DAY);
    const r=f.checks.report().failedChats;
    assert.equal(r.length,1);
    assert.equal(r[0].chatId,"person");assert.equal(r[0].name,"Личный собеседник");
    assert.equal(r[0].kind,"private");assert.equal(r[0].error,"HTTP_404");
    await f.checks.tick();
    assert.ok(!readFileSync(`${f.dir}/telegram-checks.sqlite`).includes("Личный собеседник"));
  }finally{await f.close();}
});
test("progress uses successful pages, not age of latest message; retry-after is explicit",()=>{
  const s={enabled:true,configured:true,lastMessageProgressAt:NOW,state:"READY_AVAILABLE_HISTORY",newest:NOW-7*DAY};
  assert.equal(progressResult(s,NOW,NOW).status,"ok");
  assert.equal(progressResult(s,NOW+15*MIN,NOW).code,"NO_PROGRESS_15M");
  assert.equal(progressResult(s,NOW+30*MIN,NOW).status,"fail");
  assert.equal(progressResult({...s,providerBackoffUntil:NOW+DAY},NOW+30*MIN,NOW).code,"PROVIDER_BACKOFF");
  assert.equal(progressResult({...s,failedChats:[{}]},NOW,NOW).code,"ISOLATED_CHAT_ERRORS");
});
test("search matches Cyrillic and IDs; same-name matches remain ambiguous",()=>{
  const chats=[{id:"1",providerId:"100",name:"Виолетта"},{id:"2",name:"Виолетта Новая"}];
  assert.equal(searchChats(chats,"виОлет").items.length,2);
  assert.equal(searchChats(chats,"Виолет").ambiguous,true);
  assert.equal(searchChats(chats,"100").items[0].id,"1");
  assert.equal(searchChats(chats,"absent").items.length,0);
});
test("five schedules start immediately and follow 30/5/15/1440 minute cadences",async()=>{
  const f=fixture();try{
    await f.checks.tick();
    assert.equal(f.checks.report().counts.availability.runs,1);
    assert.equal(f.checks.report().counts.pipeline.runs,1);
    assert.equal(f.checks.status().latest.find(x=>x.kind==="search")!.code,"SEARCH_AND_READ_OK");
    f.advance(MIN);await f.checks.tick();assert.equal(f.checks.report().counts.availability.runs,1);
    f.advance(MIN);await f.checks.tick();assert.equal(f.checks.report().counts.availability.runs,1);
    f.advance(3*MIN);await f.checks.tick();assert.equal(f.checks.report().counts.progress.runs,2);
    assert.equal(f.checks.report().counts.integrity.runs,1);
    f.advance(25*MIN);await f.checks.tick();assert.equal(f.checks.report().counts.availability.runs,2);
    assert.equal(CADENCE.integrity,DAY);
    assert.equal(f.checks.status().notificationsEnabled,false);
    assert.equal(f.checks.status().independentExternalObserver,false);
  }finally{await f.close();}
});
test("independent sample cannot fill the archive; missing sample survives a newer message",async()=>{
  const f=fixture();try{
    const first=f.msg();f.setMessage(first);await f.checks.tick(true);
    assert.equal(f.w.store.message("vio","new"),null);
    assert.equal(f.checks.status().latest.find(x=>x.kind==="pipeline")!.code,"AWAITING_NORMAL_SYNC");
    f.advance(16*MIN);f.setMessage(f.msg("newer"));await f.checks.tick(true);
    assert.equal(f.checks.status().latest.find(x=>x.kind==="pipeline")!.code,"SAMPLES_NOT_VERIFIED_15M");
    f.w.store.savePage("vio",[first],NOW-DAY,f.now(),null);
    f.advance(MIN);await f.checks.tick(true);
    assert.equal(f.checks.report().pipeline.newMessagesVerified,1);
    assert.equal(f.checks.report().pipeline.maximumObservedDelayMs,17*MIN);
    await f.checks.tick(true);assert.equal(f.checks.report().pipeline.newMessagesVerified,1);
    for(const file of ["telegram-checks.sqlite","telegram-checks.sqlite-wal"]){
      const raw=readFileSync(`${f.dir}/${file}`).toString();
      assert.ok(!raw.includes("PRIVATE_NEW_MESSAGE"));assert.ok(!raw.includes("local-secret"));
      assert.ok(!raw.includes("Виолетта"));assert.ok(!raw.includes("PRIVATE_PROVIDER_ERROR"));
    }
  }finally{await f.close();}
});
test("no new messages is not a successful fresh-message test",async()=>{
  const f=fixture();try{
    await f.checks.tick(true);
    assert.equal(f.checks.status().latest.find(x=>x.kind==="pipeline")!.status,"not_observed");
    assert.equal(f.checks.report().pipeline.newMessagesVerified,0);
    assert.equal(f.checks.report().pipeline.maximumObservedDelayMs,null);
  }finally{await f.close();}
});
test("HTTP failures deduplicate, two successes close incident, restart preserves history and records unknown gap",async()=>{
  const f=fixture();try{
    f.failHttp(true);await f.checks.tick(true);
    assert.equal(f.checks.status().latest.find(x=>x.kind==="availability")!.status,"pending");
    f.advance(2*MIN);await f.checks.tick(true);
    assert.equal(f.checks.status().latest.find(x=>x.kind==="availability")!.status,"fail");
    f.advance(2*MIN);await f.checks.tick(true);
    const incident=(f.checks.status().incidents as any[]).find(x=>x.kind==="availability");
    assert.equal(incident.occurrences,2);
    f.failHttp(false);await f.checks.tick(true);
    assert.equal((f.checks.status().incidents as any[]).find(x=>x.kind==="availability").closed_at,null);
    await f.checks.tick(true);
    assert.ok((f.checks.status().incidents as any[]).find(x=>x.kind==="availability").closed_at);
    await f.checks.stop();f.advance(10*MIN);
    const reopened=new ScheduledChecks(f.w,f.cipher,f.env,f.fetcher,f.now);
    assert.equal(reopened.startedAt,NOW);
    assert.equal((reopened.status().observationGaps as any[])[0].reason,"NO_SCHEDULER_OBSERVATION");
    assert.ok(reopened.report().counts.availability.runs>0);
    await reopened.stop();
  }finally{await f.close();}
});
test("provider rate-limit pauses checks and worker without retry storm",async()=>{
  const f=fixture();try{
    f.providerStatus(429);await f.checks.tick(true);const calls=f.calls();
    f.advance(15*MIN);await f.checks.tick(true);assert.equal(f.calls(),calls);
    assert.equal(f.checks.status().latest.find(x=>x.kind==="pipeline")!.code,"PROBE_BACKOFF");
    assert.ok(await f.w.runOnce()>0);assert.equal(f.calls(),calls);
  }finally{await f.close();}
});
test("integrity detects missing in-retention sentinel and reset sync boundary",async()=>{
  const f=fixture();try{
    await f.checks.tick(true);
    f.w.store.db.prepare("UPDATE archive_chats SET synced_until=0 WHERE id='vio'").run();
    await f.checks.tick(true);
    assert.equal(f.checks.status().latest.find(x=>x.kind==="integrity")!.code,"ARCHIVE_SYNC_BOUNDARY_RESET");
    f.w.store.db.prepare("UPDATE archive_chats SET synced_until=? WHERE id='vio'").run(NOW);
    f.w.store.db.prepare("DELETE FROM archive_messages WHERE chat_id='vio'").run();
    await f.checks.tick(true);
    assert.equal(f.checks.status().latest.find(x=>x.kind==="integrity")!.code,"CONTROL_RECORD_MISSING");
  }finally{await f.close();}
});
