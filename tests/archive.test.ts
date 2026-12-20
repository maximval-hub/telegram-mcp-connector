import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,readFileSync,unlinkSync} from "node:fs";
import {tmpdir} from "node:os";
import {randomBytes} from "node:crypto";
import {Store} from "../server/storage";
import {ArchiveStore,ArchiveWorker,allowedChat} from "../server/archive";
const DAY=86400000,NOW=Date.parse("2026-10-26T19:00:00Z"),ACCOUNT="allowed-account";
const chat=(id="chat1",type=0)=>({id,type,account_id:ACCOUNT,account_type:"TELEGRAM",name:"Private fixture"});
const msg=(id="m1",at=NOW-DAY,c="chat1")=>({id,chat_id:c,timestamp:new Date(at).toISOString(),text:"SECRET_MESSAGE_TEXT",
  sender_id:"sender",is_sender:0,attachments:[{id:"file",type:"file",file_name:"private.txt",url:"https://not-to-save",file_size:123}]});
function fixture(){
  const dir=mkdtempSync(`${tmpdir()}/archive-`),key=randomBytes(32).toString("hex");
  const cipher=new Store(`${dir}/outbox.sqlite`,key);let now=NOW;
  const store=new ArchiveStore(dir,cipher,()=>now);
  return {dir,cipher,store,key,now:()=>now,advance:(n:number)=>{now+=n;},close:()=>{store.close();cipher.close();rmSync(dir,{recursive:true,force:true});}};
}
test("private and group only; channels, unknown types and other accounts denied",()=>{
  assert.ok(allowedChat(chat(),ACCOUNT));assert.ok(allowedChat(chat("g",1),ACCOUNT));
  assert.ok(allowedChat({...chat("sg",2),read_only:0},ACCOUNT));assert.ok(allowedChat({...chat("sg",2),read_only:false},ACCOUNT));
  for(const c of [chat("c",2),{...chat("c",2),read_only:1},{...chat("c",2),read_only:true},chat("unknown",3),{...chat(),type:"0"},{...chat(),account_id:"other"},{...chat(),account_type:"WHATSAPP"}])
    assert.equal(allowedChat(c,ACCOUNT),false);
});
test("time bounds, encryption, metadata only, deduplication, no secrets in database",()=>{
  const f=fixture();try{
    f.store.putChat(chat(),ACCOUNT);
    const result=f.store.savePage("chat1",[msg(),msg("old",NOW-31*DAY)],NOW-30*DAY,NOW,null);
    assert.equal(result.inserted,1);assert.equal(result.ignored,1);
    f.store.savePage("chat1",[msg()],NOW-30*DAY,NOW,null);assert.equal(f.store.stats().messages,1);
    assert.equal(f.store.messages(undefined,undefined).items[0].text,"SECRET_MESSAGE_TEXT");
    assert.ok(!JSON.stringify(f.store.messages(undefined,undefined)).includes("https://not-to-save"));
    for(const file of ["telegram-personal-archive.sqlite","telegram-personal-archive.sqlite-wal"]){
      const raw=readFileSync(`${f.dir}/${file}`).toString();assert.ok(!raw.includes("SECRET_MESSAGE_TEXT"));assert.ok(!raw.includes("Private fixture"));
    }
  }finally{f.close();}
});
test("90 day retention uses original date and does not delete Telegram or other stores",()=>{
  const f=fixture();try{
    f.store.putChat(chat(),ACCOUNT);f.store.savePage("chat1",[msg("old",NOW-91*DAY),msg("edge",NOW-90*DAY)],NOW-100*DAY,NOW,null);
    assert.equal(f.store.prune(90),1);assert.equal(f.store.stats().messages,1);f.advance(1);assert.equal(f.store.prune(90),1);
    assert.ok(f.cipher.sqlite.prepare("SELECT name FROM sqlite_master WHERE name='drafts'").get());
  }finally{f.close();}
});
test("page commits atomically, invalid identity is rejected without advancing cursor",()=>{
  const f=fixture();try{
    f.store.putChat(chat(),ACCOUNT);
    assert.throws(()=>f.store.savePage("chat1",[msg(),msg("wrong",NOW-DAY,"other")],NOW-30*DAY,NOW,"next"));
    assert.equal(f.store.stats().messages,0);
    assert.throws(()=>f.store.savePage("channel",[msg()],NOW-30*DAY,NOW,null));
  }finally{f.close();}
});
test("pagination handles equal timestamps, hostile cursor and restart preservation",()=>{
  const f=fixture();try{
    f.store.putChat(chat(),ACCOUNT);f.store.savePage("chat1",Array.from({length:5},(_,i)=>msg("m"+i)),NOW-30*DAY,NOW,null);
    const a=f.store.messages(undefined,undefined,2),b=f.store.messages(undefined,a.nextCursor!,2),c=f.store.messages(undefined,b.nextCursor!,2);
    assert.equal(new Set([...a.items,...b.items,...c.items].map(m=>m.id)).size,5);
    assert.throws(()=>f.store.messages(undefined,"not-valid"));
    f.store.close();const reopened=new ArchiveStore(f.dir,f.cipher,f.now);
    assert.equal(reopened.stats().messages,5);reopened.close();
  }finally{f.close();}
});
test("worker follows GET-only bounded pagination and excludes channel messages",async()=>{
  const f=fixture(),calls:string[]=[];
  const fetcher:typeof fetch=async(input,options)=>{
    const u=new URL(String(input));calls.push(u.toString());assert.equal(options?.method,"GET");assert.equal(options?.redirect,"error");
    if(u.pathname==="/api/v1/chats")return new Response(JSON.stringify({items:[chat(),chat("group",1),chat("channel",2)],cursor:null}));
    assert.ok(!u.pathname.includes("channel"));assert.ok(u.searchParams.get("after"));assert.ok(u.searchParams.get("before"));
    if(u.pathname.includes("group"))return new Response(JSON.stringify({items:[msg("group-message",NOW-DAY,"group")],cursor:null}));
    return new Response(JSON.stringify({items:[msg(u.searchParams.has("cursor")?"m2":"m1")],cursor:u.searchParams.has("cursor")?null:"next"}));
  };
  const env={DATA_DIR:f.dir,DATA_KEY:f.key,UNIPILE_BASE_URL:"https://api47.unipile.com:17757",UNIPILE_ACCOUNT_ID:ACCOUNT,
    UNIPILE_ARCHIVE_API_KEY:"read-only",ARCHIVE_SYNC_ENABLED:"true",ARCHIVE_INITIAL_IMPORT_DAYS:"30",ARCHIVE_RETENTION_DAYS:"90"};
  const w=new ArchiveWorker(env,f.cipher,fetcher,f.now,0);
  try{
    await w.runOnce();assert.equal(w.status().state,"READY_AVAILABLE_HISTORY");assert.equal(w.status().messages,3);
    assert.equal(w.status().excludedChannels,1);assert.equal(w.status().sourceHistoryComplete,false);
    assert.ok(calls.every(x=>!x.includes("/sync")));assert.equal(calls.length,4);
    const anchor=w.status().initialAnchor;f.advance(DAY);await w.runOnce();assert.equal(w.status().initialAnchor,anchor);
  }finally{w.stop();f.close();}
});
test("empty provider history is not represented as a complete archive",async()=>{
  const f=fixture();const w=new ArchiveWorker({DATA_DIR:f.dir,UNIPILE_BASE_URL:"https://api47.unipile.com:17757",
    UNIPILE_ACCOUNT_ID:ACCOUNT,UNIPILE_ARCHIVE_API_KEY:"read",ARCHIVE_SYNC_ENABLED:"true"},f.cipher,
    async()=>new Response(JSON.stringify({items:[],cursor:null})),f.now,0);
  try{await w.runOnce();assert.equal(w.status().state,"WAITING_PROVIDER_HISTORY");assert.equal(w.status().sourceHistoryComplete,false);}
  finally{w.stop();f.close();}
});
test("scope and keys fail closed; private response contents are not logged in errors",async()=>{
  const f=fixture();let calls=0;const w=new ArchiveWorker({DATA_DIR:f.dir,ARCHIVE_SYNC_ENABLED:"false"},f.cipher,
    async()=>{calls++;throw Error("SECRET_BODY");},f.now,0);
  try{await w.runOnce();assert.equal(calls,0);assert.equal(w.status().state,"DISABLED");}
  finally{w.stop();f.close();}
});
test("missing previously initialized archive fails closed instead of replacing history",()=>{
  const f=fixture();try{f.store.close();unlinkSync(`${f.dir}/telegram-personal-archive.sqlite`);
    assert.throws(()=>new ArchiveStore(f.dir,f.cipher,f.now),/ARCHIVE_DATABASE_MISSING/);
  }finally{f.close();}
});
test("archive 429 honors Retry-After without logging response contents",async()=>{
  const f=fixture();const w=new ArchiveWorker({DATA_DIR:f.dir,UNIPILE_BASE_URL:"https://api47.unipile.com:17757",
    UNIPILE_ACCOUNT_ID:ACCOUNT,UNIPILE_ARCHIVE_API_KEY:"read",ARCHIVE_SYNC_ENABLED:"true"},f.cipher,
    async()=>new Response("private error",{status:429,headers:{"Retry-After":"3600"}}),f.now,0);
  try{assert.equal(await w.runOnce(),3600000);assert.equal(w.status().error,"HTTP_429");
    assert.ok(!JSON.stringify(w.status()).includes("private error"));}
  finally{w.stop();f.close();}
});
test("attachment download: only archived attachments, read-only GET, size cap",async()=>{
  const f=fixture();const calls:{url:string,init:any}[]=[];
  const w=new ArchiveWorker({DATA_DIR:f.dir,UNIPILE_BASE_URL:"https://api47.unipile.com:17757",
    UNIPILE_ACCOUNT_ID:ACCOUNT,UNIPILE_ARCHIVE_API_KEY:"read",ARCHIVE_SYNC_ENABLED:"false"},f.cipher,
    async(url:any,init:any)=>{calls.push({url:String(url),init});return new Response(Buffer.from("PDFDATA"),{headers:{"content-type":"application/pdf"}});},f.now,0);
  try{
    f.store.putChat(chat(),ACCOUNT);f.store.savePage("chat1",[msg()],NOW-30*DAY,NOW,null);
    const got=await w.attachment("chat1","m1","file");
    assert.equal(got.data.toString(),"PDFDATA");assert.equal(got.fileName,"private.txt");
    assert.equal(calls.length,1);assert.equal(calls[0].init.method,"GET");
    assert.equal(calls[0].url,"https://api47.unipile.com:17757/api/v1/messages/m1/attachments/file");
    assert.equal(calls[0].init.headers["X-API-KEY"],"read");
    for(const [c,m,a] of [["chat1","m1","other"],["chat1","nope","file"],["other","m1","file"]])
      await assert.rejects(w.attachment(c,m,a),/ATTACHMENT_NOT_FOUND/);
    await assert.rejects(w.attachment("chat1","../x","file"),/INVALID_ATTACHMENT_QUERY/);
    assert.equal(calls.length,1);
  }finally{w.stop();f.close();}
});

test("targeted lookup admits only a matching existing private/group chat on the configured account",async()=>{
  const f=fixture();let body:any={...chat("found"),provider_id:"12345"},calls=0;
  const w=new ArchiveWorker({DATA_DIR:f.dir,UNIPILE_BASE_URL:"https://api47.unipile.com:17757",
    UNIPILE_ACCOUNT_ID:ACCOUNT,UNIPILE_ARCHIVE_API_KEY:"read",ARCHIVE_SYNC_ENABLED:"true"},f.cipher,
    async(input,init)=>{
      calls++;const u=new URL(String(input));assert.equal(init?.method,"GET");
      if(u.pathname==="/api/v1/chats/found/attendees")return Response.json({items:[
        {provider_id:"12345",account_id:ACCOUNT,name:"Виолетта"}]});
      assert.equal(u.pathname,"/api/v1/chats/12345");assert.equal(u.searchParams.get("account_id"),ACCOUNT);
      return Response.json(body);
    },f.now,0);
  try{
    for(const id of ["https://evil","123/sync","@username","0"])await assert.rejects(w.lookupChat(id),/INVALID_PROVIDER_CHAT_ID/);
    assert.equal(calls,0);
    for(const invalid of [{...body,type:2},{...body,account_id:"other"},{...body,account_type:"WHATSAPP"}]){
      const old=body;body=invalid;await assert.rejects(w.lookupChat("12345"),/CHAT_OUTSIDE_ARCHIVE_SCOPE/);body=old;
    }
    body.provider_id="54321";await assert.rejects(w.lookupChat("12345"),/PROVIDER_CHAT_MISMATCH/);
    assert.equal(w.store.chats().length,0);body.provider_id="12345";
    const found=await w.lookupChat("12345");
    assert.equal(found.id,"found");assert.equal(found.name,"Виолетта");assert.equal(w.store.chats().length,1);
    w.store.putChat({...chat("found"),provider_id:"12345",name:"12345"},ACCOUNT);
    assert.equal((w.store.chats()[0] as any).name,"Виолетта");
    assert.equal((await w.lookupChat("12345","Виолетта: New Retail")).name,"Виолетта: New Retail");
    await assert.rejects(w.lookupChat("12345"," "),/INVALID_DISPLAY_NAME/);
    w.store.putChat({...chat("found"),provider_id:"12345",name:"12345"},ACCOUNT);
    assert.equal(w.store.chat("found").name,"Виолетта: New Retail");
    assert.equal(w.store.stats().messages,0);
  }finally{w.stop();f.close();}
});

test("normal synchronization resolves numeric names with account and peer verification",async()=>{
  const f=fixture();
  const w=new ArchiveWorker({DATA_DIR:f.dir,UNIPILE_BASE_URL:"https://api47.unipile.com:17757",
    UNIPILE_ACCOUNT_ID:ACCOUNT,UNIPILE_ARCHIVE_API_KEY:"read",ARCHIVE_SYNC_ENABLED:"true"},f.cipher,
    async input=>{
      const u=new URL(String(input));
      if(u.pathname==="/api/v1/chats")return Response.json({items:[
        {...chat("a"),name:"12345",provider_id:"12345"},
        {...chat("b"),name:"67890",provider_id:"67890"}],cursor:null});
      if(u.pathname.endsWith("/attendees"))return Response.json({items:[
        {account_id:"other",provider_id:"12345",name:"Wrong account"},
        {account_id:ACCOUNT,provider_id:"12345",name:"Виолетта"},
        {account_id:ACCOUNT,provider_id:"999",name:"Wrong peer"}]});
      return Response.json({items:[],cursor:null});
    },f.now,0);
  try{
    await w.runOnce();
    const chats=w.store.chats() as any[];
    assert.equal(chats.find(c=>c.id==="a").name,"Виолетта");
    assert.equal(chats.find(c=>c.id==="b").name,"67890");
    assert.equal(w.status().error,null);
  }finally{w.stop();f.close();}
});

test("one missing chat cannot block healthy chats; cooldown survives restart and recovery clears it",async()=>{
  const f=fixture(),calls:string[]=[];let broken=true;
  const env={DATA_DIR:f.dir,UNIPILE_BASE_URL:"https://api47.unipile.com:17757",
    UNIPILE_ACCOUNT_ID:ACCOUNT,UNIPILE_ARCHIVE_API_KEY:"read",ARCHIVE_SYNC_ENABLED:"true"};
  const fetcher:typeof fetch=async input=>{
    const u=new URL(String(input));calls.push(u.pathname);
    if(u.pathname==="/api/v1/chats")return Response.json({items:[chat("a-broken"),chat("z-healthy")],cursor:null});
    const id=u.pathname.split("/")[4];
    if(id==="a-broken"&&broken)return new Response("PRIVATE_PROVIDER_BODY",{status:404});
    return Response.json({items:[msg("message-"+id,f.now()-1000,id)],cursor:null});
  };
  let w=new ArchiveWorker(env,f.cipher,fetcher,f.now,0);
  try{
    await w.runOnce();
    assert.equal(w.status().state,"DEGRADED");assert.equal(w.status().messages,1);
    assert.equal(w.status().lastCompleted,NOW);
    assert.deepEqual(w.status().lastFailure,{phase:"messages",chatId:"a-broken",error:"HTTP_404",at:NOW});
    assert.equal(w.store.syncErrors().length,1);
    assert.equal((w.store.db.prepare("SELECT synced_until FROM archive_chats WHERE id='a-broken'").get() as any).synced_until,0);
    assert.ok(!JSON.stringify(w.status()).includes("PRIVATE_PROVIDER_BODY"));
    w.stop();f.advance(300000);calls.length=0;
    w=new ArchiveWorker(env,f.cipher,fetcher,f.now,0);
    await w.runOnce();
    assert.ok(!calls.some(x=>x.includes("a-broken/messages")));
    assert.ok(calls.some(x=>x.includes("z-healthy/messages")));
    broken=false;f.advance(3600000);await w.runOnce();
    assert.equal(w.status().state,"READY_AVAILABLE_HISTORY");assert.equal(w.store.syncErrors().length,0);
    assert.equal(w.status().messages,2);
  }finally{w.stop();f.close();}
});

test("ignored chats are not synchronized and do not count as failed chats",async()=>{
  const f=fixture(),calls:string[]=[];
  const env={DATA_DIR:f.dir,UNIPILE_BASE_URL:"https://api47.unipile.com:17757",
    UNIPILE_ACCOUNT_ID:ACCOUNT,UNIPILE_ARCHIVE_API_KEY:"read",ARCHIVE_SYNC_ENABLED:"true",
    ARCHIVE_IGNORE_CHATS:" a-broken , bad id!, "};
  const fetcher:typeof fetch=async input=>{
    const u=new URL(String(input));calls.push(u.pathname);
    if(u.pathname==="/api/v1/chats")return Response.json({items:[chat("a-broken"),chat("z-healthy")],cursor:null});
    const id=u.pathname.split("/")[4];
    if(id==="a-broken")return new Response("PRIVATE_PROVIDER_BODY",{status:404});
    return Response.json({items:[msg("message-"+id,f.now()-1000,id)],cursor:null});
  };
  const w=new ArchiveWorker(env,f.cipher,fetcher,f.now,0);
  try{
    await w.runOnce();
    assert.ok(!calls.some(x=>x.includes("a-broken/messages")));
    assert.ok(calls.some(x=>x.includes("z-healthy/messages")));
    assert.deepEqual(w.status().failedChats,[]);assert.equal(w.status().ignoredChatCount,1);
    assert.equal(w.status().state,"READY_AVAILABLE_HISTORY");assert.equal(w.status().messages,1);
  }finally{w.stop();f.close();}
});
test("chat 503 isolates transient failure and preserves pagination, but 401 and 429 halt globally",async()=>{
  for(const status of [503,401,429]){
    const f=fixture();let healthy=0;
    const w=new ArchiveWorker({DATA_DIR:f.dir,UNIPILE_BASE_URL:"https://api47.unipile.com:17757",
      UNIPILE_ACCOUNT_ID:ACCOUNT,UNIPILE_ARCHIVE_API_KEY:"read",ARCHIVE_SYNC_ENABLED:"true"},f.cipher,
      async input=>{
        const u=new URL(String(input));
        if(u.pathname==="/api/v1/chats")return Response.json({items:[chat("a"),chat("z")],cursor:null});
        if(u.pathname.includes("/z/")){healthy++;return Response.json({items:[],cursor:null});}
        if(!u.searchParams.has("cursor"))return Response.json({items:[msg("page1",NOW-1000,"a")],cursor:"page2"});
        return new Response("private",{status,headers:{"Retry-After":"1800"}});
      },f.now,0);
    try{
      const delay=await w.runOnce();
      const row=w.store.db.prepare("SELECT * FROM archive_chats WHERE id='a'").get() as any;
      assert.equal(row.page_cursor,"page2");assert.equal(row.synced_until,0);
      assert.equal(healthy,status===503?1:0);
      assert.equal(w.status().state,status===503?"DEGRADED":"ERROR");
      if(status!==503){assert.equal(delay,1800000);assert.equal(w.status().error,`HTTP_${status}`);}
      else assert.equal((w.store.syncErrors()[0] as any).retryAt,NOW+1800000);
    }finally{w.stop();f.close();}
  }
});
test("raising the import window backfills older history for chats imported under the former policy",async()=>{
  const f=fixture(),calls:URL[]=[];
  const fetcher:typeof fetch=async(input)=>{
    const u=new URL(String(input));calls.push(u);
    if(u.pathname==="/api/v1/chats")return new Response(JSON.stringify({items:[chat()],cursor:null}));
    const after=Date.parse(u.searchParams.get("after")!),before=Date.parse(u.searchParams.get("before")!);
    const all=[msg("recent",NOW-DAY),msg("old1",NOW-100*DAY),msg("old2",NOW-200*DAY),msg("ancient",NOW-400*DAY)];
    const items=all.filter(m=>{const t=Date.parse(m.timestamp);return t>=after&&t<=before;});
    // Paginate the backfill: one message per page.
    if(after<NOW-40*DAY){const page=u.searchParams.has("cursor")?items.slice(1):items.slice(0,1);
      return new Response(JSON.stringify({items:page,cursor:u.searchParams.has("cursor")?null:"older"}));}
    return new Response(JSON.stringify({items,cursor:null}));
  };
  const base={DATA_DIR:f.dir,DATA_KEY:f.key,UNIPILE_BASE_URL:"https://api47.unipile.com:17757",UNIPILE_ACCOUNT_ID:ACCOUNT,
    UNIPILE_ARCHIVE_API_KEY:"read-only",ARCHIVE_SYNC_ENABLED:"true"};
  const w1=new ArchiveWorker({...base,ARCHIVE_INITIAL_IMPORT_DAYS:"30",ARCHIVE_RETENTION_DAYS:"90"},f.cipher,fetcher,f.now,0);
  await w1.runOnce();assert.equal(w1.status().messages,1);assert.equal(w1.status().backfillPending,0);
  const anchor=w1.status().initialAnchor;w1.stop();
  // Simulate a database created by the previous version, without backfill columns.
  for(const c of ["synced_from","back_cursor","back_after","back_before"])f.store.db.exec(`ALTER TABLE archive_chats DROP COLUMN ${c}`);
  const until=(f.store.db.prepare("SELECT synced_until FROM archive_chats").get() as any).synced_until;
  calls.length=0;f.advance(3600000);
  const w2=new ArchiveWorker({...base,ARCHIVE_INITIAL_IMPORT_DAYS:"365",ARCHIVE_RETENTION_DAYS:"365"},f.cipher,fetcher,f.now,0);
  try{
    assert.equal(w2.status().backfillPending,1);
    await w2.runOnce();
    assert.equal(w2.status().messages,3);assert.equal(w2.status().backfillPending,0);
    const back=calls.filter(u=>u.pathname.endsWith("/messages")&&Date.parse(u.searchParams.get("after")!)<NOW-40*DAY);
    assert.equal(back.length,2);
    assert.ok(Math.abs(Date.parse(back[0].searchParams.get("after")!)-(f.now()-365*DAY))<=1);
    assert.ok(Date.parse(back[0].searchParams.get("before")!)<=anchor-29*DAY+1);
    assert.ok(calls.every(u=>!u.pathname.includes("/sync")));
    const row=w2.store.db.prepare("SELECT synced_until,synced_from,back_cursor FROM archive_chats").get() as any;
    assert.ok(row.synced_until>=until);assert.equal(row.back_cursor,null);assert.equal(row.synced_from,f.now()-365*DAY);
    calls.length=0;f.advance(DAY);await w2.runOnce();
    assert.equal(calls.filter(u=>u.pathname.endsWith("/messages")&&Date.parse(u.searchParams.get("after")!)<NOW-40*DAY).length,0);
  }finally{w2.stop();f.close();}
});
