import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import { randomBytes,randomUUID } from "node:crypto";
import { mkdtempSync,rmSync,readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Store,digest } from "../server/storage";
import { setupRoutes } from "../server/routes";
import { UploadStore } from "../server/uploads";
import { createHash } from "node:crypto";
import { TelegramError, type Telegram } from "../server/telegram";
class FakeTelegram implements Telegram {
  state="authorizationStateReady";connection="test";me={id:123,name:"Test Owner",username:"owner_test"};
  calls=0;fail?:TelegramError;supportsAttachments?:boolean;lastFiles?:any[];
  verifySent?:Telegram["verifySent"];
  async authenticate(_v:string){}
  async resolve(v:string){return {chatId:v==="self"?123:456,userId:v==="self"?123:456,name:"Test Recipient",username:"test_user"};}
  async send(_r:any,_t:string,p:(id:string)=>void,files?:any[]){this.calls++;this.lastFiles=files;p("temporary");if(this.fail)throw this.fail;return "confirmed-42";}
  async close(){}
}
function fixture(enabled=true,selfOnly=true,assistantEnabled=false,withUploads=false,dailySendLimit?:string){
  const path=mkdtempSync(`${tmpdir()}/tg-test-`),key=randomBytes(32).toString("hex");
  const env={ADMIN_SECRET:randomBytes(32).toString("hex"),ASSISTANT_API_TOKEN:randomBytes(32).toString("hex"),
    APP_ORIGIN:"https://test.example",SENDING_ENABLED:String(enabled),SELF_ONLY:String(selfOnly),ASSISTANT_SENDING_ENABLED:String(assistantEnabled),
    ...(dailySendLimit===undefined?{}:{DAILY_SEND_LIMIT:dailySendLimit})};
  const store=new Store(`${path}/test.sqlite`,key),tg=new FakeTelegram(),app=express();
  app.use(express.json({limit:"24kb"}));const uploads=withUploads?new UploadStore(`${path}/uploads`,Buffer.from(key,"hex")):undefined;
  if(withUploads)tg.supportsAttachments=true;
  setupRoutes(app,store,tg,env,{snapshot:()=>({state:"DISABLED",readOnly:true,autoRestart:false})} as any,undefined,uploads);
  const agent=request(app);
  const login=async()=>{const r=await agent.post("/api/login").send({secret:env.ADMIN_SECRET});assert.equal(r.status,200);return r.body.token as string;};
  const create=async(recipient="self",text="Точный текст\nБез изменений <script>x</script>",idempotencyKey=randomUUID())=>{
    const r=await agent.post("/api/drafts").auth(env.ASSISTANT_API_TOKEN,{type:"bearer"}).send({recipient,text,idempotencyKey});return r;};
  const review=async(id:string,token:string)=>(await agent.post(`/api/drafts/${id}/review`).auth(token,{type:"bearer"}).send({})).body;
  const send=async(d:any,token:string)=>
    agent.post(`/api/drafts/${d.id}/send`).auth(token,{type:"bearer"}).send({reviewToken:d.reviewToken,digest:d.digest,confirmed:true});
  const close=()=>{store.close();rmSync(path,{recursive:true,force:true});};
  return {env,store,tg,app,agent,login,create,review,send,close,path,key,uploads};
}
test("anonymous access denied; health contains no private data",async()=>{
  const f=fixture();try{assert.equal((await f.agent.get("/api/drafts")).status,403);
    assert.equal((await f.agent.get("/api/unipile/monitor")).status,401);
    for(const path of ["/api/archive/status","/api/archive/chats","/api/archive/messages",
      "/api/archive/search","/api/checks/status","/api/checks/report"])
      assert.equal((await f.agent.get(path)).status,401);
    assert.equal((await f.agent.get("/api/unipile/monitor").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"})).body.readOnly,true);
    const monitorToken=await f.login();
    assert.equal((await f.agent.get("/api/unipile/monitor").auth(monitorToken,{type:"bearer"})).body.autoRestart,false);
    assert.equal((await f.agent.post("/api/unipile/restart").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"}).send({})).status,404);
    assert.deepEqual((await f.agent.get("/healthz")).body,{ok:true});}finally{f.close();}
});
test("check reports are authenticated, bounded and read-only; search exposes ambiguity and message freshness",async()=>{
  const f=fixture();let reports=0;
  const checks={status:()=>({notificationsEnabled:false}),report:(hours:number)=>{reports++;return {hours};}} as any;
  const chats=[{id:"c1",name:"Виолетта",providerId:"123"},{id:"c2",name:"Виолетта Новая",providerId:"456"}];
  const message={id:"m",chatId:"c1",text:"private"};
  const archive={store:{chats:()=>chats,message:(id:string,mid:string)=>id==="c1"&&mid==="m"?message:null,
    freshness:()=>({ageSeconds:0,historyComplete:false})},status:()=>({state:"READY_AVAILABLE_HISTORY"})} as any;
  const app=express();app.use(express.json());setupRoutes(app,f.store,f.tg,f.env,undefined,archive,undefined,checks);
  try{
    await request(app).get("/api/checks/report").expect(401);
    await request(app).get("/api/checks/report?hours=999").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"}).expect(400);
    const r=await request(app).get("/api/checks/report?hours=24").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"}).expect(200);
    assert.equal(r.body.hours,24);assert.equal(reports,1);
    const search=await request(app).get("/api/archive/search").query({q:"виолет"}).auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"}).expect(200);
    assert.equal(search.body.ambiguous,true);assert.equal(search.body.items.length,2);
    const m=await request(app).get("/api/archive/messages?chatId=c1&messageId=m").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"}).expect(200);
    assert.equal(m.body.items[0].id,"m");assert.equal(m.body.sync.ageSeconds,0);
    const wrong=await request(app).get("/api/archive/messages?chatId=c2&messageId=m").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"}).expect(200);
    assert.equal(wrong.body.items.length,0);assert.equal(f.tg.calls,0);
  }finally{f.close();}
});
test("targeted archive lookup requires auth, validates input and never sends",async()=>{
  const f=fixture();let called=0;
  const archive={async lookupChat(id:string){called++;return {id:"found",name:"Test",kind:"private"};}} as any;
  const app=express();app.use(express.json());
  setupRoutes(app,f.store,f.tg,f.env,undefined,archive);
  try{
    await request(app).post("/api/archive/lookup-chat").send({providerId:"12345"}).expect(401);
    await request(app).post("/api/archive/lookup-chat").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"}).send({providerId:"../sync"}).expect(400);
    const r=await request(app).post("/api/archive/lookup-chat").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"}).send({providerId:"12345"}).expect(200);
    assert.equal(r.body.chat.id,"found");assert.equal(called,1);assert.equal(f.tg.calls,0);
  }finally{f.close();}
});

test("wrong admin secret and cross-origin login rejected",async()=>{
  const f=fixture();try{assert.equal((await f.agent.post("/api/login").send({secret:"wrong"})).status,401);
    assert.equal((await f.agent.post("/api/login").set("Origin","https://evil.example").send({secret:f.env.ADMIN_SECRET})).status,403);}finally{f.close();}
});
test("assistant cannot authenticate Telegram, review, cancel or send",async()=>{
  const f=fixture();try{const d=(await f.create()).body;
    for(const url of ["/api/telegram/auth",`/api/drafts/${d.id}/review`,`/api/drafts/${d.id}/send`,`/api/drafts/${d.id}/cancel`])
      assert.equal((await f.agent.post(url).auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"}).send({})).status,403);
    assert.equal(f.tg.calls,0);}finally{f.close();}
});
test("exact reviewed text sent once; status confirms Telegram outcome",async()=>{
  const f=fixture();try{const token=await f.login(),d=(await f.create()).body,r=await f.review(d.id,token);
    assert.equal(r.text,d.text);assert.equal(d.state,"pending");assert.equal(f.tg.calls,0);
    assert.equal((await f.send(r,token)).body.state,"sent");
    assert.equal((await f.send(r,token)).status,403);assert.equal(f.tg.calls,1);}finally{f.close();}
});
test("missing review and changed digest fail closed",async()=>{
  const f=fixture();try{const token=await f.login(),d=(await f.create()).body;
    assert.equal((await f.send({...d,reviewToken:"fake"},token)).status,403);
    const r=await f.review(d.id,token);assert.equal((await f.send({...r,digest:"changed"},token)).status,403);assert.equal(f.tg.calls,0);}finally{f.close();}
});
test("Unipile confirmation must include the exact recipient and complete text",async()=>{
  const f=fixture();try{
    f.tg.resolve=async()=>({chatId:123,userId:123,name:"Self",username:"",transport:"unipile",unipileChatId:"known",accountId:"account"} as any);
    const token=await f.login(),d=(await f.create()).body,r=await f.review(d.id,token);
    assert.equal((await f.send(r,token)).body.error,"EXACT_CONFIRMATION_REQUIRED");
    for(const wrong of [{confirmedRecipient:"other",confirmedText:d.text},{confirmedRecipient:"known",confirmedText:d.text+"!"}]){
      const q=await f.agent.post(`/api/drafts/${d.id}/send`).auth(token,{type:"bearer"}).send({
        reviewToken:r.reviewToken,digest:r.digest,confirmed:true,...wrong});
      assert.equal(q.status,403);assert.equal(f.tg.calls,0);
    }
    const approved=await f.agent.post(`/api/drafts/${d.id}/send`).auth(token,{type:"bearer"}).send({
      reviewToken:r.reviewToken,digest:r.digest,confirmed:true,confirmedRecipient:"known",confirmedText:d.text});
    assert.equal(approved.body.state,"sent");assert.equal(f.tg.calls,1);
  }finally{f.close();}
});
test("90-day outbox retention removes payload but preserves idempotency and prevents replay",async()=>{
  const f=fixture();try{
    const d=(await f.create()).body;
    const row=f.store.sqlite.prepare("SELECT idempotency_key,request_digest FROM drafts WHERE id=?").get(d.id) as any;
    f.store.sqlite.prepare("UPDATE drafts SET created_at=? WHERE id=?").run(Date.now()-91*86400000,d.id);
    assert.equal(f.store.prunePayloads(90),1);assert.equal(f.store.get(d.id)?.text,"");
    assert.equal(f.store.existing(row.idempotency_key,row.request_digest)?.state,"purged");
    assert.equal(f.store.claim(d.id),false);assert.equal(f.store.prunePayloads(90),0);
  }finally{f.close();}
});
test("review token bound to admin session",async()=>{
  const f=fixture();try{const a=await f.login(),b=await f.login(),d=(await f.create()).body;
    assert.equal((await f.send(await f.review(d.id,a),b)).status,403);}finally{f.close();}
});
test("expired draft cannot send",async()=>{
  const f=fixture();try{const token=await f.login(),d=(await f.create()).body,r=await f.review(d.id,token);
    f.store.sqlite.prepare("UPDATE drafts SET expires_at=0 WHERE id=?").run(d.id);
    assert.equal((await f.send(r,token)).status,409);assert.equal(f.tg.calls,0);}finally{f.close();}
});
test("cancelled draft cannot send",async()=>{
  const f=fixture();try{const token=await f.login(),d=(await f.create()).body,r=await f.review(d.id,token);
    await f.agent.post(`/api/drafts/${d.id}/cancel`).auth(token,{type:"bearer"}).send({});
    assert.equal((await f.send(r,token)).status,409);assert.equal(f.tg.calls,0);}finally{f.close();}
});
test("sending disabled by configuration",async()=>{
  const f=fixture(false);try{const token=await f.login(),d=(await f.create()).body;
    assert.equal((await f.send(await f.review(d.id,token),token)).body.error,"SENDING_DISABLED");assert.equal(f.tg.calls,0);}finally{f.close();}
});
test("self-only rejects another recipient even with approval",async()=>{
  const f=fixture();try{const token=await f.login(),d=(await f.create("@someone")).body;
    assert.equal((await f.send(await f.review(d.id,token),token)).body.error,"SELF_ONLY");assert.equal(f.tg.calls,0);}finally{f.close();}
});
test("changing sender invalidates existing draft",async()=>{
  const f=fixture();try{const token=await f.login(),d=(await f.create()).body;
    const r=await f.review(d.id,token);f.tg.me.id=999;
    assert.equal((await f.send(r,token)).body.error,"SENDER_CHANGED");}finally{f.close();}
});
test("retry creation deduplicates; key with changed body conflicts",async()=>{
  const f=fixture();try{const k=randomUUID(),a=await f.create("self","same",k),b=await f.create("self","same",k);
    assert.equal(a.body.id,b.body.id);assert.equal((await f.create("self","changed",k)).status,409);}finally{f.close();}
});
test("plaintext not stored; wrong key rejected",async()=>{
  const f=fixture();try{const secret="Unique secret message XYZ123";await f.create("self",secret);
    f.store.sqlite.pragma("wal_checkpoint(TRUNCATE)");
    assert.equal(readFileSync(`${f.path}/test.sqlite`).includes(Buffer.from(secret)),false);
    assert.throws(()=>new Store(`${f.path}/test.sqlite`,randomBytes(32).toString("hex")));}finally{f.close();}
});
test("unknown result is not silently retried",async()=>{
  const f=fixture();try{const token=await f.login(),d=(await f.create()).body;f.tg.fail=new TelegramError("RESULT_UNKNOWN");
    const r=await f.review(d.id,token);assert.equal((await f.send(r,token)).body.state,"unknown");
    assert.equal((await f.send(await f.review(d.id,token),token)).status,409);assert.equal(f.tg.calls,1);}finally{f.close();}
});
test("definite rejection marked failed, never sent",async()=>{
  const f=fixture();try{const token=await f.login(),d=(await f.create()).body;f.tg.fail=new TelegramError("SEND_FAILED",true);
    assert.equal((await f.send(await f.review(d.id,token),token)).body.state,"failed");}finally{f.close();}
});
test("restart expires pending approvals and quarantines sending",async()=>{
  const f=fixture();try{const a=(await f.create("self","first")).body,b=(await f.create("self","second")).body;
    f.store.claim(a.id);f.store.close();f.store=new Store(`${f.path}/test.sqlite`,f.key);
    assert.equal(f.store.get(a.id)?.state,"unknown");assert.equal(f.store.get(b.id)?.state,"expired");f.store.close();
  }finally{rmSync(f.path,{recursive:true,force:true});}
});
test("whitespace, oversized message and extra fields rejected",async()=>{
  const f=fixture();try{assert.equal((await f.create("self"," ")).status,400);assert.equal((await f.create("self","x".repeat(4001))).status,400);
    assert.equal((await f.agent.post("/api/drafts").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"})
      .send({recipient:"self",text:"x",idempotencyKey:randomUUID(),autoSend:true})).status,400);}finally{f.close();}
});
test("logout invalidates session",async()=>{
  const f=fixture();try{const token=await f.login();await f.agent.post("/api/logout").auth(token,{type:"bearer"}).send({});
    assert.equal((await f.agent.get("/api/status").auth(token,{type:"bearer"})).status,403);}finally{f.close();}
});
test("review token from another draft is rejected",async()=>{
  const f=fixture();try{const token=await f.login(),a=(await f.create("self","a")).body,b=(await f.create("self","b")).body;
    const r=await f.review(a.id,token);assert.equal((await f.send({...r,id:b.id,digest:b.digest},token)).status,403);}finally{f.close();}
});
test("base64 generated key works and payload tampering is rejected",()=>{
  const path=mkdtempSync(`${tmpdir()}/tg-key-`),s=new Store(`${path}/test.sqlite`,randomBytes(32).toString("base64"));
  try{const sealed=s.seal("id",{a:1});assert.deepEqual(s.open("id",sealed),{a:1});assert.throws(()=>s.open("different-id",sealed));}
  finally{s.close();rmSync(path,{recursive:true,force:true});}
});
function directFixture(enabled=true,selfOnly=false,assistantEnabled=true){
  const f=fixture(enabled,selfOnly,assistantEnabled);
  f.tg.resolve=async()=>({chatId:456,userId:456,name:"Known recipient",username:"",transport:"unipile",
    unipileChatId:"known",accountId:"account",kind:"private"} as any);
  return f;
}
function dispatch(f:ReturnType<typeof fixture>,d:any,extra:Record<string,unknown>={}){
  return f.agent.post(`/api/drafts/${d.id}/dispatch`).auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"})
    .send({digest:d.digest,recipientId:"known",text:d.text,instruction:"send",userRequestId:"test-session:human-request",...extra});
}
test("direct dispatch opt-in defaults off and never grants administrative access",async()=>{
  const f=directFixture(true,false,false);try{
    const d=(await f.create()).body;
    assert.equal((await dispatch(f,d)).body.error,"ASSISTANT_SENDING_DISABLED");
    assert.equal((await f.agent.get("/api/access").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"})).body.canDispatch,false);
    f.env.ASSISTANT_SENDING_ENABLED="true";
    assert.equal((await f.agent.get("/api/access").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"})).body.canDispatch,true);
    for(const url of ["/api/telegram/auth",`/api/drafts/${d.id}/review`,`/api/drafts/${d.id}/send`])
      assert.equal((await f.agent.post(url).auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"}).send({})).status,403);
    assert.equal((await f.agent.post(`/api/drafts/${d.id}/dispatch`).send({})).status,401);
    const owner=await f.login();
    assert.equal((await f.agent.post(`/api/drafts/${d.id}/dispatch`).auth(owner,{type:"bearer"}).send({})).body.error,"ASSISTANT_KEY_REQUIRED");
    assert.equal(f.tg.calls,0);
  }finally{f.close();}
});
test("direct user instruction sends once without review token; repeated dispatch reads receipt",async()=>{
  const f=directFixture();try{
    const d=(await f.create("chat:known","Exact\n<b>plain text</b>")).body;
    assert.equal(f.tg.calls,0);
    assert.equal((await dispatch(f,d)).body.state,"sent");
    assert.equal((await dispatch(f,d)).body.state,"sent");assert.equal(f.tg.calls,1);
    const rows=f.store.sqlite.prepare("SELECT action FROM audit WHERE action LIKE 'assistant_dispatch:%'").all();
    assert.equal(rows.length,1);
  }finally{f.close();}
});
test("direct dispatch refuses missing send instruction, wrong digest, recipient or text",async()=>{
  const f=directFixture();try{
    const d=(await f.create()).body;
    for(const extra of [{instruction:"prepare"},{instruction:undefined},{userRequestId:""},{userRequestId:"bad\nid"}])
      assert.equal((await dispatch(f,d,extra)).status,400);
    for(const extra of [{digest:"0".repeat(64)},{recipientId:"other"},{text:d.text+"!"}])
      assert.equal((await dispatch(f,d,extra)).body.error,"EXACT_INSTRUCTION_REQUIRED");
    assert.equal(f.tg.calls,0);
  }finally{f.close();}
});
test("direct dispatch honors global switch, self-only, sender change and shared daily quota",async()=>{
  for(const mode of ["disabled","self","sender","quota"]){
    const f=directFixture(mode!=="disabled",mode==="self");try{
      const d=(await f.create()).body;
      if(mode==="sender")f.tg.me.id=999;
      if(mode==="quota")for(let i=0;i<200;i++)f.store.audit("transition","previous-"+i,"sending");
      const expected={disabled:"SENDING_DISABLED",self:"SELF_ONLY",sender:"SENDER_CHANGED",quota:"DAILY_LIMIT"}[mode];
      assert.equal((await dispatch(f,d)).body.error,expected);assert.equal(f.tg.calls,0);
    }finally{f.close();}
  }
});
test("default quota permits attempt 200, blocks 201, and reports the active limit",async()=>{
  const f=directFixture();try{
    const access=await f.agent.get("/api/access").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"});
    assert.equal(access.body.dailySendLimit,200);
    for(let i=0;i<199;i++)f.store.audit("transition","previous-"+i,"sending");
    const a=(await f.create()).body;
    assert.equal((await dispatch(f,a)).body.state,"sent");
    const b=(await f.create()).body;
    const blocked=await dispatch(f,b,{userRequestId:"next-request"});
    assert.equal(blocked.status,429);assert.equal(blocked.body.error,"DAILY_LIMIT");
    assert.equal(f.store.get(b.id)?.state,"pending");assert.equal(f.tg.calls,1);
    assert.equal((await dispatch(f,a)).body.state,"sent");assert.equal(f.tg.calls,1);
  }finally{f.close();}
});
test("configured quota is shared by owner and assistant and counts failed sends",async()=>{
  const f=fixture(true,false,true,false,"1");try{
    f.tg.resolve=async()=>({chatId:456,userId:456,name:"Known recipient",username:"",transport:"unipile",
      unipileChatId:"known",accountId:"account",kind:"private"} as any);
    assert.equal((await f.agent.get("/api/access").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"})).body.dailySendLimit,1);
    const a=(await f.create()).body;f.tg.fail=new TelegramError("TEST_FAILED",true);
    assert.equal((await dispatch(f,a)).body.state,"failed");
    const b=(await f.create()).body,token=await f.login(),review=await f.review(b.id,token);
    const blocked=await f.agent.post(`/api/drafts/${b.id}/send`).auth(token,{type:"bearer"}).send({
      reviewToken:review.reviewToken,digest:review.digest,confirmed:true,confirmedRecipient:"known",confirmedText:b.text});
    assert.equal(blocked.status,429);assert.equal(blocked.body.error,"DAILY_LIMIT");assert.equal(f.tg.calls,1);
  }finally{f.close();}
});
test("rolling quota ignores old attempts and duplicate audit transitions",async()=>{
  const f=fixture(true,true,false,false,"2");try{
    f.store.audit("transition","old","sending");
    f.store.sqlite.prepare("UPDATE audit SET at=? WHERE draft_id=?").run(Date.now()-25*3600_000,"old");
    f.store.audit("transition","recent","sending");f.store.audit("transition","recent","sending");
    const token=await f.login(),d=(await f.create()).body;
    assert.equal((await f.send(await f.review(d.id,token),token)).body.state,"sent");
    assert.equal(f.tg.calls,1);
    const b=(await f.create()).body;
    assert.equal((await f.send(await f.review(b.id,token),token)).body.error,"DAILY_LIMIT");
  }finally{f.close();}
});
test("invalid configured quotas fail closed at startup",()=>{
  const f=fixture();try{
    for(const value of ["","0","-1","1.5","NaN","Infinity","abc","9007199254740992"]){
      assert.throws(()=>setupRoutes(express(),f.store,f.tg,{...f.env,DAILY_SEND_LIMIT:value}),
        /DAILY_SEND_LIMIT must be a positive safe integer/);
    }
  }finally{f.close();}
});
test("direct dispatch cannot replay a completed user request via another draft",async()=>{
  const f=directFixture();try{
    const a=(await f.create("chat:known","same")).body,b=(await f.create("chat:known","same")).body;
    await dispatch(f,a);
    const r=await dispatch(f,b);assert.equal(r.body.error,"USER_REQUEST_ALREADY_USED");
    assert.equal(r.body.existingDraftId,a.id);assert.equal(f.tg.calls,1);
  }finally{f.close();}
});
test("unknown and failed dispatch outcomes never retry the provider",async()=>{
  for(const definite of [false,true]){
    const f=directFixture();try{
      const d=(await f.create()).body;f.tg.fail=new TelegramError("TEST_OUTCOME",definite);
      const state=definite?"failed":"unknown";
      assert.equal((await dispatch(f,d)).body.state,state);
      assert.equal((await dispatch(f,d)).body.state,state);assert.equal(f.tg.calls,1);
    }finally{f.close();}
  }
});
test("expired/cancelled drafts remain terminal for direct dispatch",async()=>{
  const f=directFixture();try{
    const a=(await f.create()).body,b=(await f.create()).body;
    f.store.sqlite.prepare("UPDATE drafts SET expires_at=0 WHERE id=?").run(a.id);f.store.set(b.id,"cancelled");
    assert.equal((await dispatch(f,a)).body.state,"expired");
    assert.equal((await dispatch(f,b)).body.state,"cancelled");assert.equal(f.tg.calls,0);
  }finally{f.close();}
});
test("concurrent direct requests cannot duplicate or overlap provider sends",async()=>{
  const f=directFixture();try{
    const a=(await f.create()).body,b=(await f.create()).body;
    let enter!:()=>void,release!:()=>void;
    const started=new Promise<void>(r=>enter=r),hold=new Promise<void>(r=>release=r);
    f.tg.send=async()=>{f.tg.calls++;enter();await hold;return "single";};
    const first=dispatch(f,a).then(x=>x);await started;
    assert.equal((await dispatch(f,a)).body.state,"sending");
    assert.equal((await dispatch(f,b,{userRequestId:"different"})).body.error,"SEND_IN_PROGRESS");
    release();assert.equal((await first).body.state,"sent");assert.equal(f.tg.calls,1);
  }finally{f.close();}
});
test("restart retains dispatch receipts, user-request deduplication and expires pending drafts",async()=>{
  const f=directFixture();let reopened:Store|undefined;
  try{
    const sent=(await f.create()).body,pending=(await f.create()).body;
    await dispatch(f,sent);f.store.close();
    reopened=new Store(`${f.path}/test.sqlite`,f.key);
    const app=express();app.use(express.json());setupRoutes(app,reopened,f.tg,f.env);
    const next={...f,store:reopened,agent:request(app)};
    assert.equal((await dispatch(next,sent)).body.state,"sent");
    assert.equal((await dispatch(next,pending,{userRequestId:"another-request"})).body.state,"expired");
    const fresh=(await next.agent.post("/api/drafts").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"})
      .send({recipient:"chat:known",text:"same",idempotencyKey:randomUUID()})).body;
    assert.equal((await dispatch(next,fresh)).body.error,"USER_REQUEST_ALREADY_USED");
    assert.equal(f.tg.calls,1);
  }finally{reopened?.close();rmSync(f.path,{recursive:true,force:true});}
});
test("verify API repairs only a proven unknown receipt, even with sending disabled",async()=>{
  const f=directFixture(false,false,false);try{
    const d=(await f.create()).body;f.store.set(d.id,"unknown","RESULT_UNKNOWN","accepted-id");
    let reads=0;f.tg.verifySent=async(r,text,id,sender)=>{
      reads++;assert.equal(r.unipileChatId,"known");assert.equal(text,d.text);
      assert.equal(id,"accepted-id");assert.equal(sender,d.sender.id);return id;
    };
    const url=`/api/drafts/${d.id}/verify`;
    assert.equal((await f.agent.post(url).send({})).status,401);
    const verify=(body={})=>f.agent.post(url).auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"}).send(body);
    assert.equal((await verify({text:"replacement"})).status,400);
    assert.equal((await verify()).body.state,"sent");
    assert.equal((await verify()).body.state,"sent");
    assert.equal(reads,1);assert.equal(f.tg.calls,0);
  }finally{f.close();}
});
test("verify never treats pending/cancelled/missing-ID receipts as sent",async()=>{
  const f=directFixture();try{
    let reads=0;f.tg.verifySent=async()=>{reads++;return "id";};
    for(const state of ["pending","cancelled","sending","unknown"]){
      const d=(await f.create()).body;f.store.set(d.id,state);
      const r=await f.agent.post(`/api/drafts/${d.id}/verify`).auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"}).send({});
      assert.equal(r.status,409);assert.equal(f.store.get(d.id)?.state,state);
    }
    assert.equal(reads,0);assert.equal(f.tg.calls,0);
  }finally{f.close();}
});
test("failed or mismatched verification preserves unknown and original message ID",async()=>{
  for(const fail of [true,false]){
    const f=directFixture();try{
      const d=(await f.create()).body;f.store.set(d.id,"unknown","RESULT_UNKNOWN","original-id");
      f.tg.verifySent=async()=>{if(fail)throw new TelegramError("VERIFICATION_PENDING");return "different-id";};
      const r=await f.agent.post(`/api/drafts/${d.id}/verify`).auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"}).send({});
      assert.equal(r.body.state,"unknown");assert.equal(r.body.messageId,"original-id");
      assert.equal(r.body.reason,fail?"VERIFICATION_PENDING":"VERIFICATION_MISMATCH");assert.equal(f.tg.calls,0);
    }finally{f.close();}
  }
});
test("concurrent receipt checks do not overlap or call send",async()=>{
  const f=directFixture();try{
    const d=(await f.create()).body;f.store.set(d.id,"unknown","RESULT_UNKNOWN","accepted-id");
    let enter!:()=>void,release!:()=>void;const started=new Promise<void>(r=>enter=r),hold=new Promise<void>(r=>release=r);
    f.tg.verifySent=async()=>{enter();await hold;return "accepted-id";};
    const verify=()=>f.agent.post(`/api/drafts/${d.id}/verify`).auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"}).send({});
    const first=verify().then(r=>r);await started;
    assert.equal((await verify()).body.error,"VERIFICATION_IN_PROGRESS");
    release();assert.equal((await first).body.state,"sent");assert.equal(f.tg.calls,0);
  }finally{f.close();}
});

function fileFixture(){
  const f=fixture(true,false,true,true);
  f.tg.resolve=async()=>({chatId:456,userId:456,name:"Known recipient",username:"",transport:"unipile",
    unipileChatId:"known",accountId:"account",kind:"private"} as any);
  return f;
}
function upload(f:ReturnType<typeof fixture>,data=Buffer.from("%PDF-1.4 test"),name="Презентация.pdf",type="application/pdf"){
  return f.agent.post("/api/uploads").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"})
    .set("Content-Type","application/octet-stream").set("X-File-Name",encodeURIComponent(name)).set("X-File-Type",type).send(data);
}
async function fileDraft(f:ReturnType<typeof fixture>,ids:string[],text="Вот презентация"){
  return f.agent.post("/api/drafts").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"})
    .send({recipient:"chat:known",text,idempotencyKey:randomUUID(),attachments:ids});
}
test("files: upload requires the assistant key, allowed type and stays encrypted at rest",async()=>{
  const f=fileFixture();try{
    assert.equal((await f.agent.post("/api/uploads").set("Content-Type","application/octet-stream").send(Buffer.from("x"))).status,401);
    assert.equal((await upload(f,Buffer.from("x"),"a.exe","application/x-msdownload")).body.error,"UNSUPPORTED_FILE_TYPE");
    assert.equal((await upload(f,Buffer.from("x"),"../a.pdf")).body.error,"INVALID_FILE_NAME");
    assert.equal((await upload(f,Buffer.alloc(0))).body.error,"EMPTY_FILE");
    const u=await upload(f);assert.equal(u.status,201);assert.equal(u.body.name,"Презентация.pdf");
    assert.equal(u.body.sha256,createHash("sha256").update("%PDF-1.4 test").digest("hex"));
    assert.ok(!readFileSync(`${f.path}/uploads/${u.body.uploadId}`).includes(Buffer.from("%PDF")));
    const access=(await f.agent.get("/api/access").auth(f.env.ASSISTANT_API_TOKEN,{type:"bearer"})).body;
    assert.equal(access.canSendAttachments,true);assert.equal(f.tg.calls,0);
  }finally{f.close();}
});
test("files: upload is refused when the transport cannot send files",async()=>{
  const f=fixture(true,false,true);try{assert.equal((await upload(f)).status,503);}finally{f.close();}
});
test("files: draft + exact dispatch sends files once, then removes them",async()=>{
  const f=fileFixture();try{
    const a=(await upload(f)).body,b=(await upload(f,Buffer.from("PK deck"),"deck.pptx","application/vnd.openxmlformats-officedocument.presentationml.presentation")).body;
    const d=(await fileDraft(f,[a.uploadId,b.uploadId])).body;
    assert.deepEqual(d.attachments.map((x:any)=>x.name),["Презентация.pdf","deck.pptx"]);
    assert.equal((await dispatch(f,d)).body.error,"EXACT_INSTRUCTION_REQUIRED");
    assert.equal((await dispatch(f,d,{attachmentsSha256:[b.sha256,a.sha256]})).body.error,"EXACT_INSTRUCTION_REQUIRED");
    assert.equal(f.tg.calls,0);
    const r=await dispatch(f,d,{attachmentsSha256:[a.sha256,b.sha256]});assert.equal(r.body.state,"sent");
    assert.equal(f.tg.calls,1);assert.equal(f.tg.lastFiles!.length,2);
    assert.equal(f.tg.lastFiles![1].data.toString(),"PK deck");assert.equal(f.tg.lastFiles![0].mime,"application/pdf");
    assert.throws(()=>f.uploads!.get(a.uploadId));
    assert.equal((await dispatch(f,d,{attachmentsSha256:[a.sha256,b.sha256]})).body.state,"sent");assert.equal(f.tg.calls,1);
  }finally{f.close();}
});
test("files: text-only dispatch cannot carry hashes; owner panel path refuses file drafts",async()=>{
  const f=fileFixture();try{
    const t=(await f.create("chat:known","Только текст")).body;
    assert.equal((await dispatch(f,t,{attachmentsSha256:["a".repeat(64)]})).body.error,"EXACT_INSTRUCTION_REQUIRED");
    const a=(await upload(f)).body,d=(await fileDraft(f,[a.uploadId])).body,owner=await f.login();
    const reviewed=await f.review(d.id,owner);
    const r=await f.agent.post(`/api/drafts/${d.id}/send`).auth(owner,{type:"bearer"})
      .send({reviewToken:reviewed.reviewToken,digest:reviewed.digest,confirmed:true,confirmedRecipient:"known",confirmedText:d.text});
    assert.equal(r.body.error,"ATTACHMENTS_REQUIRE_DISPATCH");assert.equal(f.tg.calls,0);
  }finally{f.close();}
});
test("files: unknown upload, duplicates, long caption and missing file block before send",async()=>{
  const f=fileFixture();try{
    assert.equal((await fileDraft(f,[randomUUID()])).body.error,"UPLOAD_NOT_FOUND");
    const a=(await upload(f)).body;
    assert.equal((await fileDraft(f,[a.uploadId,a.uploadId])).status,400);
    assert.equal((await fileDraft(f,[a.uploadId],"x".repeat(1025))).body.error,"CAPTION_TOO_LONG");
    const d=(await fileDraft(f,[a.uploadId])).body;f.uploads!.remove(a.uploadId);
    const r=await dispatch(f,d,{attachmentsSha256:[a.sha256]});
    assert.equal(r.status,409);assert.equal(r.body.error,"UPLOAD_NOT_FOUND");assert.equal(f.tg.calls,0);
    assert.equal(f.store.get(d.id)!.state,"pending");
  }finally{f.close();}
});
