import type {Identity,Recipient} from "../shared/schema";
import {type ArchiveStore,supergroupChat} from "./archive";
import {TelegramError,type Telegram,type OutgoingFile} from "./telegram";
import {MAX_ATTACHMENTS,MAX_CAPTION,MAX_UPLOAD_BYTES,validMime,validName} from "./uploads";
import {monitorConfig,validMonitorTarget} from "./unipile-monitor";
import {setTimeout as wait} from "node:timers/promises";

// Never log exception messages, stacks, URLs, headers, recipients or message bodies.
const SAFE_TRANSPORT_CODES=new Set(["ECONNRESET","ECONNREFUSED","ENOTFOUND","EAI_AGAIN",
  "ETIMEDOUT","EPIPE","UND_ERR_CONNECT_TIMEOUT","UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT","UND_ERR_SOCKET","UND_ERR_REQ_CONTENT_LENGTH_MISMATCH"]);
function diagnosticError(code:string,definite=false,details:Record<string,string|number|boolean>={}){
  console.warn(JSON.stringify({event:"unipile_send_failure",code,...details}));
  return new TelegramError(code,definite);
}
function transportCode(error:unknown){
  const e=error as {name?:unknown;code?:unknown;cause?:{code?:unknown}};
  if(e?.name==="TimeoutError"||e?.name==="AbortError")return "TIMEOUT";
  const code=e?.cause?.code??e?.code;
  return typeof code==="string"&&SAFE_TRANSPORT_CODES.has(code)?code:"UNCLASSIFIED";
}

// Send is called only after the owner review or authorized Computer dispatch claims a draft.
// No retries of POST, no new chats, no channels, no account mutations or paid-message options.
export class UnipileSender implements Telegram {
  state="notConfigured";connection="disconnected";me?:Identity;
  readonly transport="unipile";readonly supportsAttachments=true;
  private timer?:NodeJS.Timeout;private closed=false;private refreshing=false;
  private base:string;private accountId:string;private readKey:string;private accountKey:string;private writeKey:string;
  constructor(private env:NodeJS.ProcessEnv,private archive:Pick<ArchiveStore,"chats">,private fetcher:typeof fetch=fetch,
    private pause:(ms:number)=>Promise<void>=async(ms)=>{await wait(ms);}){
    this.base=env.UNIPILE_BASE_URL||"";this.accountId=env.UNIPILE_ACCOUNT_ID||"";
    this.readKey=env.UNIPILE_ARCHIVE_API_KEY||"";this.accountKey=env.UNIPILE_API_KEY||"";
    this.writeKey=env.UNIPILE_SEND_API_KEY||"";
    if(validMonitorTarget(monitorConfig(env))&&this.readKey&&this.accountKey&&this.writeKey)this.state="starting";
  }
  async start(){if(this.state==="notConfigured"||this.closed)return;await this.refresh();
    this.timer=setInterval(()=>void this.refresh(),60000);this.timer.unref();}
  private async read(path:string,key=this.readKey){
    if(!validMonitorTarget(monitorConfig(this.env)))throw new TelegramError("TELEGRAM_NOT_READY",true);
    try{
      const r=await this.fetcher(new URL(path,this.base),{method:"GET",headers:{"X-API-KEY":key,Accept:"application/json"},
        signal:AbortSignal.timeout(12000),redirect:"error"});
      if(!r.ok){await r.body?.cancel();throw new TelegramError("RECIPIENT_UNAVAILABLE",true);}
      const text=await r.text();if(text.length>2000000)throw new TelegramError("PROVIDER_INVALID_RESPONSE",true);
      return JSON.parse(text);
    }catch(e){if(e instanceof TelegramError)throw e;throw new TelegramError("READ_CHECK_FAILED",true);}
  }
  private async identity():Promise<Identity>{
    const a=await this.read(`/api/v1/accounts/${encodeURIComponent(this.accountId)}`,this.accountKey);
    const uid=a.connection_params?.im?.user_id;
    if(a.id!==this.accountId||a.type!=="TELEGRAM"||!Array.isArray(a.sources)||!a.sources.length||
      !a.sources.every((s:any)=>s.status==="OK")||!/^\d+$/.test(String(uid))||!Number.isSafeInteger(Number(uid))||Number(uid)<=0)
      throw new TelegramError("TELEGRAM_NOT_READY",true);
    return {id:Number(uid),name:typeof a.name==="string"&&a.name?a.name:"Личный аккаунт Telegram",
      username:typeof a.connection_params?.im?.username==="string"?a.connection_params.im.username:"",
      transport:"unipile",accountId:this.accountId};
  }
  async refresh(){
    if(this.closed||this.refreshing)return;this.refreshing=true;
    try{this.me=await this.identity();this.state="authorizationStateReady";this.connection="Unipile · connected";}
    catch{this.me=undefined;this.state="unipileUnavailable";this.connection="Unipile · unavailable";}
    finally{this.refreshing=false;}
  }
  async authenticate(_value:string){throw new TelegramError("AUTH_STATE_UNSUPPORTED",true);}
  recipients(){return this.archive.chats().filter((c:any)=>c.kind==="private"||c.kind==="group");}
  private async checkedChat(id:string):Promise<Recipient>{
    if(!/^[A-Za-z0-9_-]{1,200}$/.test(id)||!this.recipients().some((c:any)=>c.id===id))
      throw new TelegramError("RECIPIENT_UNAVAILABLE",true);
    const c=await this.read(`/api/v1/chats/${encodeURIComponent(id)}`);
    if(c.id!==id||c.account_id!==this.accountId||c.account_type!=="TELEGRAM"||!(c.type===0||c.type===1||supergroupChat(c)))
      throw new TelegramError("RECIPIENT_CHANGED",true);
    if(c.read_only===true||c.read_only===1)throw new TelegramError("CHAT_READ_ONLY",true);
    const peer=String(c.provider_id??"");
    if(!/^-?\d+$/.test(peer)||!Number.isSafeInteger(Number(peer))||Number(peer)===0)
      throw new TelegramError("RECIPIENT_ID_UNVERIFIED",true);
    let name=typeof c.name==="string"&&c.name?c.name:"";
    if(c.type===0){
      const p=await this.read(`/api/v1/chats/${encodeURIComponent(id)}/attendees?limit=100`);
      const people=Array.isArray(p.items)?p.items.filter((a:any)=>a.account_id===this.accountId&&String(a.provider_id)===peer):[];
      if(people.length!==1||typeof people[0].name!=="string"||!people[0].name)
        throw new TelegramError("RECIPIENT_ID_UNVERIFIED",true);
      name=Number(peer)===this.me?.id?"Избранное":people[0].name;
    }
    if(!name)throw new TelegramError("RECIPIENT_NAME_UNVERIFIED",true);
    return {chatId:Number(peer),userId:c.type===0?Number(peer):0,name,username:"",kind:c.type===0?"private":"group",
      transport:"unipile",accountId:this.accountId,unipileChatId:id};
  }
  async resolve(value:string):Promise<Recipient>{
    if(!this.me)throw new TelegramError("TELEGRAM_NOT_READY",true);
    if(value==="self"){
      let cursor:string|null=null;
      for(let i=0;i<10;i++){
        const q=new URLSearchParams({account_id:this.accountId,account_type:"TELEGRAM",limit:"250",...(cursor?{cursor}:{})});
        const p=await this.read("/api/v1/chats?"+q);
        if(!Array.isArray(p.items))throw new TelegramError("PROVIDER_INVALID_RESPONSE",true);
        const c=p.items.find((x:any)=>x.account_id===this.accountId&&x.account_type==="TELEGRAM"&&x.type===0&&String(x.provider_id)===String(this.me!.id));
        if(c){const r=await this.checkedChat(c.id);if(r.userId!==this.me.id)throw new TelegramError("RECIPIENT_CHANGED",true);return r;}
        if(!p.cursor)break;if(typeof p.cursor!=="string"||p.cursor===cursor)break;cursor=p.cursor;
      }
      throw new TelegramError("SELF_CHAT_NOT_AVAILABLE",true);
    }
    // A known chat ID is accepted as "chat:<id>" or bare, exactly as list_recipients and search_chats return it.
    // Usernames and provider user IDs are never guessed; checkedChat admits only chats already in the archive.
    const id=value.startsWith("chat:")?value.slice(5):value;
    if(!/^[A-Za-z0-9_-]{1,200}$/.test(id))throw new TelegramError("SELECT_KNOWN_CHAT",true);
    return this.checkedChat(id);
  }
  async send(recipient:Recipient,text:string,onPending:(id:string)=>void,files:OutgoingFile[]=[]):Promise<string>{
    if(!Array.isArray(files)||files.length>MAX_ATTACHMENTS||files.some(f=>!validName(f.name)||!validMime(f.mime)||
      !Buffer.isBuffer(f.data)||!f.data.length||f.data.length>MAX_UPLOAD_BYTES))throw new TelegramError("INVALID_INPUT",true);
    if(!this.writeKey||recipient.transport!=="unipile"||recipient.accountId!==this.accountId||!recipient.unipileChatId)
      throw new TelegramError("SENDER_CHANGED",true);
    const reviewedOwnerId=this.me?.id;
    const owner=await this.identity();
    if(!reviewedOwnerId||owner.id!==reviewedOwnerId)throw new TelegramError("SENDER_CHANGED",true);
    const fresh=await this.checkedChat(recipient.unipileChatId);
    for(const k of ["chatId","userId","name","kind","accountId","unipileChatId"] as const)
      if(fresh[k]!==recipient[k])throw new TelegramError("RECIPIENT_CHANGED",true);
    if(typeof text!=="string"||!text.trim()||text.length>(files.length?MAX_CAPTION:4000))throw new TelegramError("INVALID_INPUT",true);
    let body:FormData;
    try{
      body=new FormData();body.append("text",text);body.append("account_id",this.accountId);
      // document=true sends the file as a generic binary so Telegram shows it as a file, not a compressed photo.
      for(const f of files)body.append("attachments",new Blob([new Uint8Array(f.data)],{type:f.document?"application/octet-stream":f.mime}),f.name);
    }catch{throw diagnosticError("SEND_BODY_BUILD_FAILED",true);}
    let r:Response;
    try{r=await this.fetcher(new URL(`/api/v1/chats/${encodeURIComponent(recipient.unipileChatId)}/messages`,this.base),{
      method:"POST",headers:{"X-API-KEY":this.writeKey,Accept:"application/json"},body,
      signal:AbortSignal.timeout(files.length?120000:45000),redirect:"error"});}
    catch(e){throw diagnosticError("SEND_TRANSPORT_"+transportCode(e));}
    if(r.status!==201){
      try{await r.body?.cancel();}catch{/* Preserve the authoritative HTTP status. */}
      throw diagnosticError(r.status===429?"TELEGRAM_RATE_LIMIT":"SEND_HTTP_"+r.status,
        [400,401,403,404,415,422,429].includes(r.status),{httpStatus:r.status});
    }
    let result:any;try{result=await r.json();}catch{throw diagnosticError("SEND_RESPONSE_UNREADABLE");}
    // Unipile V1 for Telegram answers 201 MessageSent with a missing or non-string message_id although the
    // message is delivered (owner confirmed val.jpg as photo and as file on 2026-10-28/29). MessageSent is an
    // accepted send: report it, never retry. Only the JS type of message_id is logged, never its value.
    if(result&&result.object==="MessageSent"&&!(typeof result.message_id==="string"&&/^[A-Za-z0-9_-]{1,200}$/.test(result.message_id))){
      const raw=result.message_id;
      const numeric=typeof raw==="number"&&Number.isSafeInteger(raw)&&raw>0?String(raw):"";
      console.warn(JSON.stringify({event:"unipile_send_accepted_without_usable_id",
        messageIdType:raw===null?"null":Array.isArray(raw)?"array":typeof raw,usedNumeric:!!numeric}));
      if(!numeric)return "";
      onPending(numeric);
      try{return await this.verifySent(recipient,text,numeric,owner.id,files.length);}
      catch{return numeric;}
    }
    if(!result||result.object!=="MessageSent")
      throw diagnosticError("SEND_RESPONSE_INVALID",false,{expectedObject:false,hasMessageId:false});
    onPending(result.message_id);
    return this.verifySent(recipient,text,result.message_id,owner.id,files.length);
  }
  // This method can ONLY GET an existing exact message ID. It cannot call send.
  async verifySent(recipient:Recipient,text:string,messageId:string,senderId:number,attachmentCount=0):Promise<string>{
    if(!validMonitorTarget(monitorConfig(this.env))||!this.readKey||
      recipient.transport!=="unipile"||recipient.accountId!==this.accountId||!recipient.unipileChatId||
      !/^[A-Za-z0-9_-]{1,200}$/.test(messageId)||!Number.isSafeInteger(senderId)||senderId<=0)
      throw new TelegramError("VERIFICATION_UNAVAILABLE");
    const delays=[0,500,1500,3000];
    for(let attempt=0;attempt<delays.length;attempt++){
      if(this.closed)throw new TelegramError("VERIFICATION_UNAVAILABLE");
      if(delays[attempt])await this.pause(delays[attempt]);
      if(this.closed)throw new TelegramError("VERIFICATION_UNAVAILABLE");
      try{
        const r=await this.fetcher(new URL("/api/v1/messages/"+encodeURIComponent(messageId),this.base),{
          method:"GET",headers:{"X-API-KEY":this.readKey,Accept:"application/json"},
          signal:AbortSignal.timeout(12000),redirect:"error"});
        if(!r.ok){
          await r.body?.cancel();
          if(r.status===401||r.status===403)throw new TelegramError("VERIFICATION_ACCESS_DENIED");
          if(r.status===429)throw new TelegramError("VERIFICATION_RATE_LIMIT");
          if(r.status!==404&&r.status!==408&&r.status<500)throw new TelegramError("VERIFICATION_UNAVAILABLE");
          // A just-created message may not yet be available on the read endpoint.
          continue;
        }
        const raw=await r.text();
        if(raw.length>2000000)throw new TelegramError("VERIFICATION_INVALID_RESPONSE");
        let m:any;try{m=JSON.parse(raw);}catch{throw new TelegramError("VERIFICATION_INVALID_RESPONSE");}
        if(!m||(m.id||m.message_id)!==messageId||m.chat_id!==recipient.unipileChatId||
          (attachmentCount?(m.text??"")!==text:m.text!==text)||!(m.is_sender===1||m.is_sender===true)||
          (attachmentCount>0&&!(Array.isArray(m.attachments)&&m.attachments.length>=1))||
          (m.account_id!==undefined&&m.account_id!==this.accountId)||
          (m.sender_id!==undefined&&String(m.sender_id)!==String(senderId)))
          throw new TelegramError("VERIFICATION_MISMATCH");
        return messageId;
      }catch(e){
        if(e instanceof TelegramError)throw e;
        // Transport failures can only cause another bounded GET, never a POST.
      }
    }
    throw new TelegramError("VERIFICATION_PENDING");
  }
  async close(){this.closed=true;clearInterval(this.timer);}
}
