import test from "node:test";
import assert from "node:assert/strict";
import {UnipileSender} from "../server/unipile-sender";
const owner={id:"account",type:"TELEGRAM",name:"Owner",sources:[{status:"OK"}],connection_params:{im:{user_id:"123",username:"owner"}}};
function fixture(){
  let readOnly:unknown=undefined,posts=0,kind=0,peer="456",chatName="Alice",account="account",status=201,throwPost=false,returnedText="Exact\ntext <x>",responseId:string|null="message";
  let outgoing:any,outgoingFiles:any[]=[],identityRace=false,postError:unknown;
  let invalidJson=false,responsePayload:unknown,overridePayload=false;
  let messageReads=0,readStatuses:(number|"network")[]=[],messageFields:Record<string,unknown>={};
  const pauses:number[]=[];
  const body=(v:unknown,code=200)=>new Response(JSON.stringify(v),{status:code});
  const env={UNIPILE_BASE_URL:"https://api47.unipile.com:17757",UNIPILE_ACCOUNT_ID:"account",
    UNIPILE_API_KEY:"account-read",UNIPILE_ARCHIVE_API_KEY:"message-read",UNIPILE_SEND_API_KEY:"message-write"};
  const fetcher:typeof fetch=async(input,init)=>{
    const u=new URL(String(input));assert.equal(init?.redirect,"error");
    if(init?.method==="POST"){
      posts++;assert.equal((init.headers as any)["X-API-KEY"],"message-write");
      assert.equal(u.pathname,"/api/v1/chats/known/messages");
      outgoing={text:(init.body as FormData).get("text"),account:(init.body as FormData).get("account_id")};
      outgoingFiles=(init.body as FormData).getAll("attachments");
      if(postError)throw postError;
      if(throwPost)throw Error("network failure private body");
      if(invalidJson)return new Response("private invalid response",{status});
      if(overridePayload)return body(responsePayload,status);
      return body({object:"MessageSent",message_id:responseId},status);
    }
    if(u.pathname.includes("/accounts/")){
      assert.equal((init?.headers as any)["X-API-KEY"],"account-read");
      if(identityRace){tg.me={...tg.me!,id:987};return body({...owner,connection_params:{im:{user_id:"987",username:"other"}}});}
      return body(owner);
    }
    assert.equal((init?.headers as any)["X-API-KEY"],"message-read");
    if(u.pathname.endsWith("/attendees"))return body({items:[{provider_id:peer,account_id:account,name:chatName}]});
    if(u.pathname==="/api/v1/chats/known")return body({id:"known",account_id:account,account_type:"TELEGRAM",provider_id:peer,type:kind,name:chatName,...(readOnly===undefined?{}:{read_only:readOnly})});
    if(u.pathname==="/api/v1/messages/message"){
      messageReads++;const status=readStatuses.shift()??200;
      if(status==="network")throw Error("temporary transport failure");
      if(status!==200)return body({object:"Error"},status);
      return body({id:"message",chat_id:"known",account_id:"account",is_sender:1,sender_id:"123",text:returnedText,...messageFields});
    }
    throw Error("UNEXPECTED_REQUEST");
  };
  const tg=new UnipileSender(env,{chats:()=>[{id:"known",name:"Alice",kind:"private"}]} as any,fetcher,async(ms)=>{pauses.push(ms);});
  return {tg,env,posts:()=>posts,outgoing:()=>outgoing,outgoingFiles:()=>outgoingFiles,messageReads:()=>messageReads,pauses,
    change:(v:any)=>{if("readOnly"in v)readOnly=v.readOnly;if("kind"in v)kind=v.kind;if("peer"in v)peer=v.peer;if("name"in v)chatName=v.name;
      if("account"in v)account=v.account;if("status"in v)status=v.status;if("throwPost"in v)throwPost=v.throwPost;
      if("text"in v)returnedText=v.text;if("responseId"in v)responseId=v.responseId;if("identityRace"in v)identityRace=v.identityRace;
      if("readStatuses"in v)readStatuses=v.readStatuses;if("messageFields"in v)messageFields=v.messageFields;
      if("postError"in v)postError=v.postError;if("invalidJson"in v)invalidJson=v.invalidJson;
      if("responsePayload"in v){overridePayload=true;responsePayload=v.responsePayload;}}};
}
test("Unipile sends the exact text once, binds account, verifies outgoing message",async()=>{
  const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");let pending="";
  assert.equal(await f.tg.send(r,"Exact\ntext <x>",id=>pending=id),"message");
  assert.equal(pending,"message");assert.equal(f.posts(),1);
  assert.deepEqual(f.outgoing(),{text:"Exact\ntext <x>",account:"account"});await f.tg.close();
});
test("unknown chat, guessed username, channels and wrong account fail before POST",async()=>{
  const f=fixture();await f.tg.refresh();
  await assert.rejects(()=>f.tg.resolve("chat:unknown"));await assert.rejects(()=>f.tg.resolve("@someone"));
  f.change({kind:2});await assert.rejects(()=>f.tg.resolve("chat:known"));
  f.change({kind:2,readOnly:1});await assert.rejects(()=>f.tg.resolve("chat:known"));
  f.change({kind:2,readOnly:true});await assert.rejects(()=>f.tg.resolve("chat:known"));
  f.change({kind:0,account:"other"});await assert.rejects(()=>f.tg.resolve("chat:known"));assert.equal(f.posts(),0);
});
test("a bare known chat ID resolves like chat:<id>; usernames, user IDs and unknown IDs still fail before POST",async()=>{
  const f=fixture();await f.tg.refresh();
  const a=await f.tg.resolve("known"),b=await f.tg.resolve("chat:known");
  assert.deepEqual(a,b);
  await assert.rejects(()=>f.tg.resolve("unknown"));await assert.rejects(()=>f.tg.resolve("@known"));
  await assert.rejects(()=>f.tg.resolve("163855240"));await assert.rejects(()=>f.tg.resolve("chat:"));
  await assert.rejects(()=>f.tg.resolve("known chat"));assert.equal(f.posts(),0);await f.tg.close();
});
test("writable supergroup (type 2, read_only 0) is accepted as a group recipient",async()=>{
  const f=fixture();await f.tg.refresh();f.change({kind:2,readOnly:0});
  const r=await f.tg.resolve("chat:known");assert.equal(r.kind,"group");assert.equal(f.posts(),0);await f.tg.close();
});
test("recipient name or ID changing after review fails before POST",async()=>{
  for(const change of [{name:"Different recipient"},{peer:"999"}]){
    const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");f.change(change);
    await assert.rejects(()=>f.tg.send(r,"Exact\ntext <x>",()=>{}),{code:"RECIPIENT_CHANGED"});assert.equal(f.posts(),0);
  }
});
test("timeouts, server errors and verification mismatch are unknown, with one POST only",async()=>{
  for(const change of [{throwPost:true},{status:503},{text:"different"}]){
    const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");f.change(change);
    await assert.rejects(()=>f.tg.send(r,"Exact\ntext <x>",()=>{}),(e:any)=>e.definite===false);
    assert.equal(f.posts(),1);
  }
});
test("definitive provider rejection does not retry",async()=>{
  const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");f.change({status:403});
  await assert.rejects(()=>f.tg.send(r,"Exact\ntext <x>",()=>{}),(e:any)=>e.definite===true);assert.equal(f.posts(),1);
});
test("group uses the reviewed stable ID, no channel or new chat creation",async()=>{
  const f=fixture();await f.tg.refresh();f.change({kind:1,peer:"-100456",name:"Known group"});
  const r=await f.tg.resolve("chat:known");assert.equal(r.kind,"group");assert.equal(r.chatId,-100456);
  await f.tg.send(r,"Exact\ntext <x>",()=>{});assert.equal(f.posts(),1);
});
test("background identity refresh cannot change the sender during send preflight",async()=>{
  const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");f.change({identityRace:true});
  await assert.rejects(()=>f.tg.send(r,"Exact\ntext <x>",()=>{}),{code:"SENDER_CHANGED"});assert.equal(f.posts(),0);
});
test("temporary read errors retry only GET and retain exactly one sending POST",async()=>{
  for(const readStatuses of [[404,404,200],["network",503,200]]){
    const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");f.change({readStatuses});
    assert.equal(await f.tg.send(r,"Exact\ntext <x>",()=>{}),"message");
    assert.equal(f.posts(),1);assert.equal(f.messageReads(),3);assert.deepEqual(f.pauses,[500,1500]);
  }
});
test("exhausted read retries leave unknown, without a second POST",async()=>{
  const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");
  f.change({readStatuses:[404,503,"network",404]});
  await assert.rejects(()=>f.tg.send(r,"Exact\ntext <x>",()=>{}),{code:"VERIFICATION_PENDING",definite:false});
  assert.equal(f.posts(),1);assert.equal(f.messageReads(),4);assert.deepEqual(f.pauses,[500,1500,3000]);
});
test("explicit verification of an existing message is GET-only",async()=>{
  const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");
  assert.equal(await f.tg.verifySent(r,"Exact\ntext <x>","message",123),"message");
  assert.equal(f.posts(),0);assert.equal(f.messageReads(),1);
});
test("wrong message ID, chat, account, sender, direction and text never verify",async()=>{
  for(const messageFields of [{id:"other"},{chat_id:"other"},{account_id:"other"},{sender_id:"999"},{is_sender:0},{text:"other"}]){
    const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");f.change({messageFields});
    await assert.rejects(()=>f.tg.verifySent(r,"Exact\ntext <x>","message",123),{code:"VERIFICATION_MISMATCH"});
    assert.equal(f.posts(),0);assert.equal(f.messageReads(),1);assert.equal(f.pauses.length,0);
  }
});
test("read access denial and rate limit stop without retries or credential escalation",async()=>{
  for(const status of [401,403,429]){
    const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");f.change({readStatuses:[status]});
    await assert.rejects(()=>f.tg.verifySent(r,"Exact\ntext <x>","message",123),
      {code:status===429?"VERIFICATION_RATE_LIMIT":"VERIFICATION_ACCESS_DENIED"});
    assert.equal(f.posts(),0);assert.equal(f.messageReads(),1);
  }
});

test("files go in the single multipart POST and verification requires an attachment",async()=>{
  const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");
  f.change({messageFields:{attachments:[{id:"a1",type:"file"}]}});
  const files=[{name:"deck.pdf",mime:"application/pdf",data:Buffer.from("%PDF test")}];
  assert.equal(await f.tg.send(r,"Exact\ntext <x>",()=>{},files),"message");assert.equal(f.posts(),1);
  const sent=f.outgoingFiles();assert.equal(sent.length,1);assert.equal(sent[0].name,"deck.pdf");
  assert.equal(Buffer.from(await sent[0].arrayBuffer()).toString(),"%PDF test");
  const g=fixture();await g.tg.refresh();const r2=await g.tg.resolve("chat:known");
  await assert.rejects(()=>g.tg.send(r2,"Exact\ntext <x>",()=>{},files),(e:any)=>e.definite===false);assert.equal(g.posts(),1);
});
test("bad files and long captions fail before POST",async()=>{
  const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");
  for(const files of [[{name:"a.exe",mime:"application/x-msdownload",data:Buffer.from("x")}],
    [{name:"a.pdf",mime:"application/pdf",data:Buffer.alloc(0)}]])
    await assert.rejects(()=>f.tg.send(r,"Exact",()=>{},files as any),{code:"INVALID_INPUT"});
  await assert.rejects(()=>f.tg.send(r,"x".repeat(1025),()=>{},[{name:"a.pdf",mime:"application/pdf",data:Buffer.from("x")}]),{code:"INVALID_INPUT"});
  assert.equal(f.posts(),0);
});

test("safe diagnostics distinguish failures, never expose bodies or retry POST",async()=>{
  const cases=[
    {change:{postError:new DOMException("private timeout","TimeoutError")},code:"SEND_TRANSPORT_TIMEOUT"},
    {change:{postError:Object.assign(new Error("private network"),{cause:{code:"ECONNRESET"}})},code:"SEND_TRANSPORT_ECONNRESET"},
    {change:{postError:Object.assign(new Error("private network"),{cause:{code:"private-secret"}})},code:"SEND_TRANSPORT_UNCLASSIFIED"},
    {change:{invalidJson:true},code:"SEND_RESPONSE_UNREADABLE"},
    {change:{responsePayload:null},code:"SEND_RESPONSE_INVALID"},
    {change:{responsePayload:{object:"private-object",message_id:null}},code:"SEND_RESPONSE_INVALID"},
    {change:{status:503},code:"SEND_HTTP_503"},
    {change:{status:403},code:"SEND_HTTP_403",definite:true},
  ];
  const logs:string[]=[];const original=console.warn;
  console.warn=(line:unknown)=>{logs.push(String(line));};
  try{
    for(const c of cases){
      const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");f.change(c.change);
      await assert.rejects(()=>f.tg.send(r,"Exact\ntext <x>",()=>{}),
        {code:c.code,definite:c.definite??false});
      assert.equal(f.posts(),1);await f.tg.close();
    }
  }finally{console.warn=original;}
  assert.equal(logs.length,cases.length);
  assert.doesNotMatch(logs.join("\n"),/private|message-write|account-read|message-read|Exact|Alice/);
  for(const line of logs)assert.equal(JSON.parse(line).event,"unipile_send_failure");
});

test("201 MessageSent without message_id is an accepted send: no retry, no verification reads",async()=>{
  for(const payload of [{object:"MessageSent"},{object:"MessageSent",message_id:null},{object:"MessageSent",message_id:""},
    {object:"MessageSent",message_id:{id:"x"}},{object:"MessageSent",message_id:true},{object:"MessageSent",message_id:"bad id/../"}]){
    const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");f.change({responsePayload:payload});
    let pending:string|undefined;
    assert.equal(await f.tg.send(r,"Exact\ntext <x>",id=>pending=id),"");
    assert.equal(pending,undefined);assert.equal(f.posts(),1);assert.equal(f.messageReads(),0);await f.tg.close();
  }
});
test("document mode sends the file as binary to avoid photo compression",async()=>{
  const f=fixture();await f.tg.refresh();const r=await f.tg.resolve("chat:known");
  f.change({messageFields:{attachments:[{id:"a1",type:"file"}]},text:"Подпись"});
  await f.tg.send(r,"Подпись",()=>{},[{name:"val.jpg",mime:"image/jpeg",data:Buffer.from([1,2,3]),document:true}]);
  const [file]=f.outgoingFiles();assert.equal(file.type,"application/octet-stream");assert.equal(file.name,"val.jpg");
  const g=fixture();await g.tg.refresh();const r2=await g.tg.resolve("chat:known");
  g.change({messageFields:{attachments:[{id:"a1",type:"img"}]},text:"Подпись"});
  await g.tg.send(r2,"Подпись",()=>{},[{name:"val.jpg",mime:"image/jpeg",data:Buffer.from([1,2,3])}]);
  assert.equal(g.outgoingFiles()[0].type,"image/jpeg");await f.tg.close();await g.tg.close();
});
