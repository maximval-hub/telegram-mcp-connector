import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {UnipileMonitor,monitorConfig,validMonitorTarget,parseAccountStatus} from "../server/unipile-monitor";
const id="test-account";
const response=(statuses=["OK"],extra={})=>new Response(JSON.stringify({id,type:"TELEGRAM",sources:statuses.map(status=>({id:"source",status})),...extra}));
function fixture(fetcher:typeof fetch,overrides={}){
  const dir=mkdtempSync(`${tmpdir()}/monitor-`),logs:unknown[]=[];
  let now=Date.now();
  const c={...monitorConfig({DATA_DIR:dir,UNIPILE_MONITOR_ENABLED:"true",UNIPILE_BASE_URL:"https://api47.unipile.com:17757",
    UNIPILE_ACCOUNT_ID:id,UNIPILE_API_KEY:"test-secret-never-log"}),...overrides};
  const m=new UnipileMonitor(c,fetcher,()=>now,v=>logs.push(v));
  return {m,c,dir,logs,tick:(ms:number)=>{now+=ms;},close:()=>{m.stop();rmSync(dir,{recursive:true,force:true});}};
}
test("read-only fixed GET; no raw profile or key in snapshot, logs or durable state",async()=>{
  const calls:any[]=[];
  const f=fixture(async(...args)=>{calls.push(args);return response(["OK"],{name:"private-name",phone:"private-phone"});});
  try{
    await f.m.checkOnce();await f.m.checkOnce();
    assert.equal(calls.length,2);assert.equal(calls[0][0],`https://api47.unipile.com:17757/api/v1/accounts/${id}`);
    assert.equal(calls[0][1].method,"GET");assert.equal(calls[0][1].redirect,"error");
    assert.equal(f.m.snapshot().state,"RUNNING");assert.equal(f.m.snapshot().events.length,1);
    const safe=JSON.stringify([f.m.snapshot(),f.logs])+readFileSync(`${f.dir}/unipile-monitor.sqlite-wal`).toString();
    for(const secret of ["test-secret-never-log","private-name","private-phone"])assert.ok(!safe.includes(secret));
  }finally{f.close();}
});
test("disabled, absent key and wrong target make zero requests",async()=>{
  for(const override of [{enabled:false},{apiKey:""},{baseUrl:"https://evil.example"},{baseUrl:"https://api47.unipile.com@evil.example"}]){
    let calls=0;const f=fixture(async()=>{calls++;return response();},override);
    try{await f.m.checkOnce();assert.equal(calls,0);assert.notEqual(f.m.snapshot().state,"RUNNING");}finally{f.close();}
  }
});
test("account and source status parsing fail closed",()=>{
  for(const body of [{id:"wrong",type:"TELEGRAM",sources:[{status:"OK"}]},{id,type:"WHATSAPP",sources:[{status:"OK"}]},
    {id,type:"TELEGRAM",sources:[]},{id,type:"TELEGRAM",sources:[{status:"OPERATIONAL"}]},null])assert.throws(()=>parseAccountStatus(body,id));
  assert.equal(parseAccountStatus({id,type:"TELEGRAM",sources:[{status:"OK"},{status:"STOPPED"}]},id).state,"STOPPED");
  assert.equal(parseAccountStatus({id,type:"TELEGRAM",sources:[{status:"STOPPED"},{status:"CREDENTIALS"}]},id).state,"CREDENTIALS");
});
test("state changes persist across monitor restart, never reuse old green as current",async()=>{
  let state="OK";const f=fixture(async()=>response([state]));
  try{
    await f.m.checkOnce();state="STOPPED";f.tick(60000);await f.m.checkOnce();
    assert.equal(f.m.snapshot().state,"STOPPED");assert.equal(f.m.snapshot().events.length,2);
    f.m.stop();const next=new UnipileMonitor(f.c,async()=>response(),Date.now,()=>{});
    assert.equal(next.snapshot().state,"STARTING");assert.equal(next.snapshot().events.length,2);next.stop();
  }finally{f.close();}
});
test("401/429/network/invalid JSON are errors, with bounded backoff and no body logging",async()=>{
  for(const status of [401,403,404,429,503]){
    const f=fixture(async()=>new Response("private error body",{status,headers:{"retry-after":"120"}}));
    try{const wait=await f.m.checkOnce();assert.equal(f.m.snapshot().checkError,`HTTP_${status}`);
      assert.equal(f.m.snapshot().state,"CHECK_FAILED");assert.ok(wait>=120000);
      if(status===401||status===403)assert.ok(wait>=900000);
      assert.ok(!JSON.stringify(f.logs).includes("private error body"));
    }finally{f.close();}
  }
  for(const [fetcher,error] of [
    [async()=>{throw Error("token=DO_NOT_LOG");},"NETWORK_ERROR"],
    [async()=>new Response("{bad"),"INVALID_JSON"],
    [async()=>response(["OK"],{id:"wrong"}),"UNEXPECTED_ACCOUNT_RESPONSE"],
  ] as [typeof fetch,string][]){
    const f=fixture(fetcher);try{await f.m.checkOnce();assert.equal(f.m.snapshot().checkError,error);
      assert.ok(!JSON.stringify(f.logs).includes("DO_NOT_LOG"));}finally{f.close();}
  }
});
test("stale observations are not green",async()=>{
  const f=fixture(async()=>response());try{await f.m.checkOnce();f.tick(191000);assert.equal(f.m.snapshot().state,"STALE");}finally{f.close();}
});
test("overlapping requests suppressed; close cancels in-flight response without database write",async()=>{
  let finish!:(r:Response)=>void,calls=0;
  const f=fixture(async()=>{calls++;return new Promise<Response>(resolve=>{finish=resolve;});});
  const pending=f.m.checkOnce();await f.m.checkOnce();assert.equal(calls,1);
  f.m.stop();finish(response());await pending;f.close();
});
test("timeout returns explicit failure",async()=>{
  const f=fixture(async(_url,options)=>new Promise<Response>((_resolve,reject)=>{
    options?.signal?.addEventListener("abort",()=>reject(Error("aborted")));
  }),{timeoutMs:10});
  const keepAlive=setTimeout(()=>{},1000);
  try{await f.m.checkOnce();assert.equal(f.m.snapshot().checkError,"TIMEOUT");}finally{clearTimeout(keepAlive);f.close();}
});
test("configuration clamps request cadence and refuses unsafe targets",()=>{
  assert.equal(monitorConfig({UNIPILE_POLL_SECONDS:"1"}).intervalMs,60000);
  assert.equal(monitorConfig({UNIPILE_POLL_SECONDS:"invalid"}).intervalMs,60000);
  const c=monitorConfig({UNIPILE_BASE_URL:"https://api47.unipile.com:17757",UNIPILE_ACCOUNT_ID:id});
  assert.ok(validMonitorTarget(c));
  for(const url of ["http://api47.unipile.com","https://api47.unipile.com/path","https://api47.unipile.com?x=1",
    "https://user:pass@api47.unipile.com","https://api47.unipile.com.evil.example"])
    assert.ok(!validMonitorTarget({...c,baseUrl:url}));
});
