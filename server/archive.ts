import Database from "better-sqlite3";
import {mkdirSync,statfsSync,existsSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {setTimeout as wait} from "node:timers/promises";
import {validMonitorTarget,monitorConfig} from "./unipile-monitor";
import type {Store} from "./storage";
const DAY=86400000;
type Cipher=Pick<Store,"seal"|"open">;
// Telegram supergroups are technically channels and arrive from Unipile as type 2.
// Accept type 2 only when the account can write to it (read_only explicitly 0/false);
// broadcast channels are read-only for subscribers and remain excluded.
export function supergroupChat(c:any){
  return c?.type===2&&(c.read_only===0||c.read_only===false);
}
export function allowedChat(c:any,account:string){
  return c?.account_id===account&&c?.account_type==="TELEGRAM"&&(c.type===0||c.type===1||supergroupChat(c))&&typeof c.id==="string"&&c.id.length>0;
}
export class ArchiveStore{
  db:Database.Database;
  constructor(dir:string,private cipher:Cipher,readonly now:()=>number=Date.now){
    mkdirSync(dir,{recursive:true,mode:0o700});
    const marker=join(dir,".personal-archive-initialized");
    if(existsSync(marker)&&!existsSync(join(dir,"telegram-personal-archive.sqlite")))throw Error("ARCHIVE_DATABASE_MISSING");
    this.db=new Database(join(dir,"telegram-personal-archive.sqlite"));
    this.db.pragma("journal_mode = WAL");this.db.pragma("synchronous = FULL");this.db.pragma("secure_delete = ON");
    this.db.exec(`CREATE TABLE IF NOT EXISTS archive_meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS archive_chats(id TEXT PRIMARY KEY,kind INTEGER NOT NULL,sealed TEXT NOT NULL,
        seen_at INTEGER NOT NULL,synced_until INTEGER NOT NULL DEFAULT 0,
        page_cursor TEXT,page_after INTEGER,page_before INTEGER);
      CREATE TABLE IF NOT EXISTS archive_messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,chat_id TEXT NOT NULL,
        message_id TEXT NOT NULL,message_at INTEGER NOT NULL,sealed TEXT NOT NULL,UNIQUE(chat_id,message_id));
      CREATE INDEX IF NOT EXISTS archive_date ON archive_messages(message_at DESC,seq DESC);
      CREATE INDEX IF NOT EXISTS archive_chat_date ON archive_messages(chat_id,message_at DESC,seq DESC);
      CREATE TABLE IF NOT EXISTS archive_sync_errors(chat_id TEXT PRIMARY KEY,error TEXT NOT NULL,
        failed_at INTEGER NOT NULL,retry_at INTEGER NOT NULL,attempts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS archive_progress(chat_id TEXT PRIMARY KEY,page_at INTEGER NOT NULL);`);
    // Backfill columns: synced_from is the oldest bound already covered for a chat.
    const cols=(this.db.prepare("PRAGMA table_info(archive_chats)").all() as any[]).map(c=>c.name);
    if(!cols.includes("synced_from")){
      this.db.transaction(()=>{
        this.db.exec(`ALTER TABLE archive_chats ADD COLUMN synced_from INTEGER;
          ALTER TABLE archive_chats ADD COLUMN back_cursor TEXT;
          ALTER TABLE archive_chats ADD COLUMN back_after INTEGER;
          ALTER TABLE archive_chats ADD COLUMN back_before INTEGER;`);
        // Chats synchronized before this version were imported with the former 30 day policy.
        const anchor=this.get("initialAnchor",0);
        if(anchor)this.db.prepare("UPDATE archive_chats SET synced_from=? WHERE synced_until>0").run(anchor-30*DAY);
      })();
    }
    const sentinel=this.get("key_check",null);
    if(sentinel){try{cipher.open("archive:key_check",sentinel);}catch(e){this.db.close();throw e;}}
    else this.set("key_check",cipher.seal("archive:key_check",{ok:true}));
    if(!existsSync(marker))writeFileSync(marker,"1\n",{mode:0o600,flag:"wx"});
  }
  get<T>(k:string,fallback:T):T{const r=this.db.prepare("SELECT v FROM archive_meta WHERE k=?").get(k) as any;return r?JSON.parse(r.v):fallback;}
  set(k:string,v:unknown){this.db.prepare("INSERT OR REPLACE INTO archive_meta(k,v) VALUES(?,?)").run(k,JSON.stringify(v));}
  putChat(c:any,account:string){
    if(!allowedChat(c,account))return false;
    const old=this.db.prepare("SELECT sealed FROM archive_chats WHERE id=?").get(c.id) as any;
    const previous=old?this.cipher.open("archive:chat:"+c.id,old.sealed) as any:null;
    const supplied=typeof c.name==="string"?c.name:null;
    // Provider discovery sometimes returns the numeric peer ID as a name.
    // Never overwrite a previously resolved human-readable name with that placeholder.
    const name=(!supplied||/^-?\d+$/.test(supplied))&&previous?.name&&!/^-?\d+$/.test(previous.name)?previous.name:supplied;
    const payload={id:c.id,name,kind:c.type===0?"private":"group",
      providerId:typeof c.provider_id==="string"?c.provider_id:previous?.providerId??null};
    this.db.prepare(`INSERT INTO archive_chats(id,kind,sealed,seen_at) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,sealed=excluded.sealed,seen_at=excluded.seen_at`)
      .run(c.id,c.type,this.cipher.seal("archive:chat:"+c.id,payload),this.now());
    return true;
  }
  private insertItems(chatId:string,items:any[],after:number,before:number){
    let inserted=0,ignored=0;
    for(const m of items){
        const at=typeof m.timestamp==="string"?Date.parse(m.timestamp):NaN;
        const id=m.id||m.message_id;
        if(m.chat_id!==chatId||typeof id!=="string"||!id||!Number.isFinite(at))throw Error("INVALID_MESSAGE_RESPONSE");
        if(at<after||at>before||at>this.now()+DAY){ignored++;continue;}
        if(m.text!==null&&m.text!==undefined&&typeof m.text!=="string")throw Error("INVALID_MESSAGE_TEXT");
        const payload={id,chatId,timestamp:at,text:m.text||"",senderId:typeof m.sender_id==="string"?m.sender_id:null,
          outgoing:m.is_sender===1,attachments:Array.isArray(m.attachments)?m.attachments.map((a:any)=>({
            id:typeof a.id==="string"?a.id:null,type:typeof a.type==="string"?a.type:null,
            fileName:typeof a.file_name==="string"?a.file_name:null,mime:typeof a.mimetype==="string"?a.mimetype:null,
            bytes:typeof a.file_size==="number"?a.file_size:null,unavailable:!!a.unavailable,
          })):[]};
        const exists=this.db.prepare("SELECT seq FROM archive_messages WHERE chat_id=? AND message_id=?").get(chatId,id);
        this.db.prepare(`INSERT INTO archive_messages(chat_id,message_id,message_at,sealed) VALUES(?,?,?,?)
          ON CONFLICT(chat_id,message_id) DO UPDATE SET message_at=excluded.message_at,sealed=excluded.sealed`)
          .run(chatId,id,at,this.cipher.seal("archive:message:"+chatId+":"+id,payload));
        if(!exists)inserted++;
      }
    return {inserted,ignored};
  }
  savePage(chatId:string,items:any[],after:number,before:number,cursor:string|null){
    const chat=this.db.prepare("SELECT id FROM archive_chats WHERE id=?").get(chatId);
    if(!chat)throw Error("UNKNOWN_ARCHIVE_CHAT");
    let r={inserted:0,ignored:0};
    this.db.transaction(()=>{
      r=this.insertItems(chatId,items,after,before);
      // A provider ignoring the time bound must not cause unbounded history traversal.
      if(r.ignored){cursor=null;this.set("coverageWarning","PROVIDER_DATE_FILTER_NOT_STRICT");}
      this.db.prepare(`UPDATE archive_chats SET page_cursor=?,page_after=?,page_before=?,
        synced_until=CASE WHEN ? IS NULL THEN ? ELSE synced_until END,
        synced_from=CASE WHEN ? IS NULL AND synced_from IS NULL THEN ? ELSE synced_from END WHERE id=?`)
        .run(cursor,cursor?after:null,cursor?before:null,cursor,before,cursor,after,chatId);
      this.set("lastMessageProgressAt",this.now());
      this.db.prepare("INSERT OR REPLACE INTO archive_progress(chat_id,page_at) VALUES(?,?)").run(chatId,this.now());
    })();
    return r;
  }
  // Older history below synced_from. Never moves synced_until, so forward freshness is unaffected.
  saveBackfillPage(chatId:string,items:any[],after:number,before:number,cursor:string|null){
    const chat=this.db.prepare("SELECT id FROM archive_chats WHERE id=?").get(chatId);
    if(!chat)throw Error("UNKNOWN_ARCHIVE_CHAT");
    let r={inserted:0,ignored:0};
    this.db.transaction(()=>{
      r=this.insertItems(chatId,items,after,before);
      if(r.ignored){cursor=null;this.set("coverageWarning","PROVIDER_DATE_FILTER_NOT_STRICT");}
      this.db.prepare(`UPDATE archive_chats SET back_cursor=?,back_after=?,back_before=?,
        synced_from=CASE WHEN ? IS NULL THEN MIN(COALESCE(synced_from,?),?) ELSE synced_from END WHERE id=?`)
        .run(cursor,cursor?after:null,cursor?before:null,cursor,after,after,chatId);
      this.set("lastMessageProgressAt",this.now());
    })();
    return r;
  }
  backfillPending(floor:number){
    return (this.db.prepare(`SELECT count(*) AS n FROM archive_chats WHERE synced_until>0 AND
      (back_cursor IS NOT NULL OR synced_from IS NULL OR synced_from>?)`).get(floor+DAY) as any).n as number;
  }
  prune(days:number){
    const changes=this.db.prepare("DELETE FROM archive_messages WHERE message_at < ?").run(this.now()-days*DAY).changes;
    this.db.prepare(`DELETE FROM archive_chats WHERE seen_at < ? AND NOT EXISTS
      (SELECT 1 FROM archive_messages WHERE chat_id=archive_chats.id)`).run(this.now()-days*DAY);
    if(changes)this.db.pragma("wal_checkpoint(TRUNCATE)");
    return changes;
  }
  stats(){
    return this.db.prepare(`SELECT count(*) AS messages,min(message_at) AS oldest,max(message_at) AS newest,
      (SELECT count(*) FROM archive_chats WHERE kind=0) AS privateChats,
      (SELECT count(*) FROM archive_chats WHERE kind IN (1,2)) AS groupChats FROM archive_messages`).get() as any;
  }
  chats(){return this.db.prepare("SELECT id,sealed FROM archive_chats ORDER BY seen_at DESC,id LIMIT 5000").all()
    .map((c:any)=>this.cipher.open("archive:chat:"+c.id,c.sealed));}
  chat(id:string){const r=this.db.prepare("SELECT sealed FROM archive_chats WHERE id=?").get(id) as any;
    return r?this.cipher.open("archive:chat:"+id,r.sealed) as any:null;}
  message(chatId:string,id:string){
    const r=this.db.prepare("SELECT sealed FROM archive_messages WHERE chat_id=? AND message_id=?").get(chatId,id) as any;
    return r?this.cipher.open("archive:message:"+chatId+":"+id,r.sealed) as any:null;
  }
  freshness(chatId:string){
    const p=this.db.prepare("SELECT page_at FROM archive_progress WHERE chat_id=?").get(chatId) as any;
    const e=this.db.prepare("SELECT error,retry_at AS retryAt FROM archive_sync_errors WHERE chat_id=?").get(chatId) as any;
    return {checkedAt:p?.page_at??null,ageSeconds:p?Math.max(0,Math.floor((this.now()-p.page_at)/1000)):null,
      error:e?.error??null,retryAt:e?.retryAt??null,historyComplete:false};
  }
  syncErrors(){return this.db.prepare(`SELECT chat_id AS chatId,error,failed_at AS failedAt,
    retry_at AS retryAt,attempts FROM archive_sync_errors ORDER BY failed_at DESC`).all();}
  chatFailed(id:string,error:string,delay:number){
    this.db.prepare(`INSERT INTO archive_sync_errors(chat_id,error,failed_at,retry_at,attempts) VALUES(?,?,?,?,1)
      ON CONFLICT(chat_id) DO UPDATE SET error=excluded.error,failed_at=excluded.failed_at,
        retry_at=excluded.retry_at,attempts=attempts+1`).run(id,error,this.now(),this.now()+delay);
  }
  chatRecovered(id:string){this.db.prepare("DELETE FROM archive_sync_errors WHERE chat_id=?").run(id);}
  messages(chatId:string|undefined,cursor:string|undefined,limit=50){
    let at=Number.MAX_SAFE_INTEGER,seq=Number.MAX_SAFE_INTEGER;
    if(cursor){try{const v=JSON.parse(Buffer.from(cursor,"base64url").toString());[at,seq]=v;
      if(!Number.isSafeInteger(at)||!Number.isSafeInteger(seq)||at<0||seq<0)throw Error();}catch{throw Error("INVALID_CURSOR");}}
    limit=Math.min(100,Math.max(1,limit));
    const rows=this.db.prepare(`SELECT seq,chat_id,message_id,message_at,sealed FROM archive_messages
      WHERE (? IS NULL OR chat_id=?) AND (message_at < ? OR (message_at=? AND seq < ?))
      ORDER BY message_at DESC,seq DESC LIMIT ?`).all(chatId||null,chatId||null,at,at,seq,limit+1) as any[];
    const page=rows.slice(0,limit),last=page[page.length-1];
    return {items:page.map(r=>this.cipher.open("archive:message:"+r.chat_id+":"+r.message_id,r.sealed)),
      nextCursor:rows.length>limit?Buffer.from(JSON.stringify([last.message_at,last.seq])).toString("base64url"):null};
  }
  // Only attachments already recorded in the archived private/group chats can be requested.
  findAttachment(chatId:string,messageId:string,attachmentId:string){
    const r=this.db.prepare("SELECT chat_id,message_id,sealed FROM archive_messages WHERE chat_id=? AND message_id=?").get(chatId,messageId) as any;
    if(!r)return null;
    const m=this.cipher.open("archive:message:"+r.chat_id+":"+r.message_id,r.sealed) as any;
    const a=(m.attachments||[]).find((x:any)=>x&&x.id===attachmentId);
    return a&&!a.unavailable?a as {id:string;type:string|null;fileName:string|null;mime:string|null;bytes:number|null}:null;
  }
  close(){if(this.db.open)this.db.close();}
}
export const ATTACHMENT_MAX_BYTES=60*1024*1024;
export class ArchiveWorker{
  readonly store:ArchiveStore;
  private enabled:boolean;private configured:boolean;private intervalMs=300000;
  private state="DISABLED";private error:string|null=null;private lastCheck:number|null=null;
  private phase:"idle"|"discovery"|"messages"="idle";private activeChatId:string|null=null;
  private timer?:NodeJS.Timeout;private abort=new AbortController();private busy=false;private closed=false;
  readonly importDays:number;readonly retentionDays:number;private anchor:number;
  private base:string;private id:string;private key:string;private dir:string;
  /** Chat ids the owner excluded from synchronization (ARCHIVE_IGNORE_CHATS, comma separated). */
  private ignored:Set<string>;
  constructor(private env:NodeJS.ProcessEnv,cipher:Cipher,private fetcher:typeof fetch=fetch,private now:()=>number=Date.now,private pauseMs=1000){
    this.importDays=Number(env.ARCHIVE_INITIAL_IMPORT_DAYS||30);this.retentionDays=Number(env.ARCHIVE_RETENTION_DAYS||90);
    if(!Number.isInteger(this.importDays)||this.importDays<1||this.importDays>365||
      !Number.isInteger(this.retentionDays)||this.retentionDays<this.importDays||this.retentionDays>3650)throw Error("INVALID_ARCHIVE_POLICY");
    this.dir=env.DATA_DIR||"/var/data";this.base=env.UNIPILE_BASE_URL||"";this.id=env.UNIPILE_ACCOUNT_ID||"";
    this.key=env.UNIPILE_ARCHIVE_API_KEY||"";this.enabled=env.ARCHIVE_SYNC_ENABLED==="true";
    // Malformed entries are dropped instead of refusing startup: this setting only narrows synchronization.
    this.ignored=new Set((env.ARCHIVE_IGNORE_CHATS||"").split(",").map(x=>x.trim()).filter(x=>/^[A-Za-z0-9_-]{1,200}$/.test(x)));
    this.configured=!!this.key&&validMonitorTarget(monitorConfig(env));
    this.store=new ArchiveStore(this.dir,cipher,now);
    this.anchor=this.store.get("initialAnchor",0);
    if(this.enabled&&this.configured&&!this.anchor){this.anchor=now();this.store.set("initialAnchor",this.anchor);}
    this.state=!this.enabled?"DISABLED":this.configured?"STARTING":"NOT_CONFIGURED";
  }
  private failedChats(){return this.store.syncErrors().filter((e:any)=>!this.ignored.has(e.chatId));}
  status(){return {state:this.state,error:this.error,lastCheck:this.lastCheck,enabled:this.enabled,configured:this.configured,
    initialImportDays:this.importDays,retentionDays:this.retentionDays,scope:["private","group","supergroup"],channelsExcluded:true,
    initialAnchor:this.anchor||null,initialCutoff:this.anchor?this.anchor-this.importDays*DAY:null,
    ...this.store.stats(),lastDiscovery:this.store.get("lastDiscovery",null),
    syncVersion:6,lastCompleted:this.store.get("lastCompleted",null),phase:this.phase,activeChatId:this.activeChatId,
    lastMessageProgressAt:this.store.get("lastMessageProgressAt",null),
    providerBackoffUntil:this.store.get("providerBackoffUntil",null),
    failedChats:this.failedChats(),ignoredChatCount:this.ignored.size,lastFailure:this.store.get("lastFailure",null),
    excludedChannels:this.store.get("excludedChannels",0),unknownChatTypes:this.store.get("unknownChatTypes",0),
    sourceHistoryComplete:false,coverageWarning:this.store.get("coverageWarning","PROVIDER_HISTORY_NOT_VERIFIED"),
    backfillPending:this.anchor?this.store.backfillPending(this.cutoff()):null,
    attachments:"metadata_and_download",sendingEnabled:false};}
  private cutoff(){return Math.max(this.anchor-this.importDays*DAY,this.now()-this.retentionDays*DAY);}
  private async readProvider(path:string,params:Record<string,string>={}){
    if(!/^\/api\/v1\/chats(?:\/[A-Za-z0-9_-]+(?:\/(?:messages|attendees))?)?$/.test(path))throw Error("UNSAFE_ARCHIVE_ENDPOINT");
    const url=new URL(path,this.base);for(const [k,v] of Object.entries(params))url.searchParams.set(k,v);
    const response=await this.fetcher(url.toString(),{method:"GET",headers:{"X-API-KEY":this.key,Accept:"application/json"},
      signal:AbortSignal.any([this.abort.signal,AbortSignal.timeout(15000)]),redirect:"error"});
    if(!response.ok){
      const header=response.headers.get("retry-after");
      const delay=header?(/^\d+$/.test(header)?Number(header)*1000:Math.max(0,Date.parse(header)-this.now())||0):0;
      await response.body?.cancel();throw Object.assign(Error(`HTTP_${response.status}`),{retryAfterMs:Math.min(delay,24*3600000)});
    }
    const reader=response.body?.getReader();if(!reader)throw Error("INVALID_RESPONSE");
    const parts:Uint8Array[]=[];let size=0;
    while(true){const p=await reader.read();if(p.done)break;size+=p.value.length;
      if(size>4000000){await reader.cancel();throw Error("RESPONSE_TOO_LARGE");}parts.push(p.value);}
    let body:any;try{body=JSON.parse(Buffer.concat(parts).toString());}catch{throw Error("INVALID_RESPONSE");}
    return body;
  }
  private async get(path:string,params:Record<string,string>={}){
    const body=await this.readProvider(path,params);
    if(!body||!Array.isArray(body.items)||body.items.length>250||
      !(body.cursor==null||typeof body.cursor==="string"))throw Error("INVALID_RESPONSE");
    return body as {items:any[];cursor:string|null};
  }
  // Lookup only an existing Telegram conversation. Never creates a chat,
  // sends a message or requests unbounded provider history.
  async lookupChat(providerId:string,displayName?:string){
    if(!this.configured||!this.enabled)throw Error("ARCHIVE_NOT_CONFIGURED");
    if(!/^-?[1-9][0-9]{0,19}$/.test(providerId))throw Error("INVALID_PROVIDER_CHAT_ID");
    if(displayName!==undefined&&(!displayName.trim()||displayName.length>200))throw Error("INVALID_DISPLAY_NAME");
    const c=await this.readProvider(`/api/v1/chats/${providerId}`,{account_id:this.id});
    if(!allowedChat(c,this.id))throw Error("CHAT_OUTSIDE_ARCHIVE_SCOPE");
    if(c.provider_id!==providerId)throw Error("PROVIDER_CHAT_MISMATCH");
    if(displayName!==undefined)c.name=displayName.trim();
    else if(c.type===0)c.name=await this.peerName(c.id,providerId)||c.name;
    this.store.putChat(c,this.id);
    return this.store.chat(c.id);
  }
  private async peerName(chatId:string,providerId:string){
    const p=await this.get(`/api/v1/chats/${encodeURIComponent(chatId)}/attendees`,{limit:"100"});
    const people=p.items.filter((a:any)=>a.account_id===this.id&&String(a.provider_id)===providerId);
    return people.length===1&&typeof people[0].name==="string"&&people[0].name.trim()?people[0].name:null;
  }
  // Independent bounded observation. Never saves messages or advances a cursor.
  async sampleChat(chatId:string){
    if(!this.configured||!this.enabled)throw Error("ARCHIVE_NOT_CONFIGURED");
    if(!/^[A-Za-z0-9_-]{1,200}$/.test(chatId)||!this.store.chat(chatId))throw Error("UNKNOWN_ARCHIVE_CHAT");
    if(this.now()<this.store.get("providerBackoffUntil",0))throw Error("PROVIDER_BACKOFF");
    const result=await this.get(`/api/v1/chats/${chatId}/messages`,
      {after:new Date(this.now()-DAY).toISOString(),before:new Date(this.now()).toISOString(),limit:"50"});
    if(result.items.some((m:any)=>m.chat_id!==chatId||typeof(m.id||m.message_id)!=="string"||
      !Number.isFinite(Date.parse(m.timestamp))))throw Error("INVALID_MESSAGE_RESPONSE");
    return result.items.filter((m:any)=>Date.parse(m.timestamp)>=this.now()-DAY&&Date.parse(m.timestamp)<=this.now());
  }
  // Read-only download of one archived attachment through Unipile; no other provider path is reachable.
  async attachment(chatId:string,messageId:string,attachmentId:string){
    if(!this.configured)throw Object.assign(Error("ARCHIVE_NOT_CONFIGURED"),{status:503});
    const ok=/^[A-Za-z0-9_-]{1,200}$/;
    if(!ok.test(chatId)||!ok.test(messageId)||!ok.test(attachmentId))throw Object.assign(Error("INVALID_ATTACHMENT_QUERY"),{status:400});
    const meta=this.store.findAttachment(chatId,messageId,attachmentId);
    if(!meta)throw Object.assign(Error("ATTACHMENT_NOT_FOUND"),{status:404});
    const url=new URL(`/api/v1/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,this.base);
    const response=await this.fetcher(url.toString(),{method:"GET",headers:{"X-API-KEY":this.key,Accept:"*/*"},
      signal:AbortSignal.timeout(120000),redirect:"error"});
    if(!response.ok){await response.body?.cancel();throw Object.assign(Error(`PROVIDER_HTTP_${response.status}`),{status:502});}
    const reader=response.body?.getReader();if(!reader)throw Object.assign(Error("INVALID_RESPONSE"),{status:502});
    const parts:Uint8Array[]=[];let size=0;
    while(true){const p=await reader.read();if(p.done)break;size+=p.value.length;
      if(size>ATTACHMENT_MAX_BYTES){await reader.cancel();throw Object.assign(Error("ATTACHMENT_TOO_LARGE"),{status:413});}parts.push(p.value);}
    const provided=(response.headers.get("content-type")||"").split(";")[0].trim();
    return {data:Buffer.concat(parts),mime:meta.mime||provided||"application/octet-stream",fileName:meta.fileName,providerType:provided};
  }
  private isolate(chatId:string,e:unknown){
    if(this.closed)throw e;
          const code=e instanceof Error?e.message:"";
          // Isolate unavailable chats and transient provider failures. Authentication,
          // rate limits, invalid responses and storage failures still stop the worker.
          const isolated=/^HTTP_(404|410|5\d\d)$/.test(code)||(e instanceof Error&&e.name==="TimeoutError");
          if(!isolated)throw e;
          const error=e instanceof Error&&e.name==="TimeoutError"?"PROVIDER_TIMEOUT":code;
          const delay=Math.max(/^HTTP_(404|410)$/.test(error)?3600000:this.intervalMs,
            typeof (e as any)?.retryAfterMs==="number"?(e as any).retryAfterMs:0);
          this.store.chatFailed(chatId,error,delay);
          this.store.set("lastFailure",{phase:"messages",chatId:chatId,error,at:this.now()});
          // No message text, chat name, provider body or credentials in logs.
          console.info(JSON.stringify({event:"archive_chat_error",error,at:this.now()}));
        }
  start(){if(this.closed||this.busy||this.timer||!this.enabled||!this.configured)return;void this.tick();}
  private async tick(){
    this.timer=undefined;let delay=this.intervalMs;
    try{delay=await this.runOnce();}
    catch{this.state="ERROR";this.error="ARCHIVE_STORAGE_ERROR";}
    if(this.closed)return;
    this.timer=setTimeout(()=>void this.tick(),delay);this.timer.unref();
  }
  async runOnce(){
    if(this.busy||this.closed||!this.enabled||!this.configured)return this.intervalMs;
    const until=this.store.get("providerBackoffUntil",0);
    if(until>this.now()){this.state="BACKOFF";return until-this.now();}
    this.busy=true;this.state="SYNCING";this.error=null;let requests=0;
    try{
      this.store.prune(this.retentionDays);
      const free=statfsSync(this.dir);if(free.bavail*free.bsize<400*1024*1024)throw Error("LOW_DISK_SPACE");
      const last=this.store.get("lastDiscovery",0);
      if(this.now()-last>=this.intervalMs){
        this.phase="discovery";this.activeChatId=null;
        let cursor=this.store.get<string|null>("discoveryCursor",null),done=false;
        let channels=cursor?this.store.get("excludedChannels",0):0,unknown=cursor?this.store.get("unknownChatTypes",0):0;
        const seen=new Set<string>();
        for(let page=0;page<10;page++){
          const result=await this.get("/api/v1/chats",{account_id:this.id,account_type:"TELEGRAM",limit:"100",...(cursor?{cursor}:{})});requests++;
          this.store.db.transaction(()=>{
            for(const c of result.items){if(c.account_id!==this.id||c.account_type!=="TELEGRAM")throw Error("WRONG_ACCOUNT_RESPONSE");
              if(c.type===2&&!supergroupChat(c)){channels++;continue;}if(!this.store.putChat(c,this.id))unknown++;}
            this.store.set("excludedChannels",channels);this.store.set("unknownChatTypes",unknown);
            this.store.set("discoveryCursor",result.cursor||null);
          })();
          cursor=result.cursor||null;
          if(!cursor){this.store.set("lastDiscovery",this.now());done=true;break;}
          if(seen.has(cursor))throw Error("REPEATED_CURSOR");seen.add(cursor);
          await wait(this.pauseMs,undefined,{signal:this.abort.signal});
        }
        if(!done){this.state="SYNCING";return 5000;}
      }
      const cutoff=this.cutoff();
      const cycleBefore=this.store.get("messageCycleBefore",0)||this.now();
      this.store.set("messageCycleBefore",cycleBefore);
      const chats=this.store.db.prepare(`SELECT c.* FROM archive_chats c
        LEFT JOIN archive_sync_errors e ON e.chat_id=c.id WHERE e.retry_at IS NULL OR e.retry_at<=?
        ORDER BY CASE WHEN page_cursor IS NOT NULL THEN 0 ELSE 1 END,synced_until,id`).all(this.now())
        .filter((c:any)=>!this.ignored.has(c.id)&&(c.page_cursor||c.synced_until<cycleBefore)) as any[];
      this.phase="messages";
      for(const chat of chats){
        if(requests>=60){this.state="SYNCING";return 5000;}
        const after=chat.page_cursor?chat.page_after:Math.max(cutoff,chat.synced_until?chat.synced_until-DAY:cutoff);
        const before=chat.page_cursor?chat.page_before:cycleBefore,seen=new Set<string>();
        let cursor=chat.page_cursor as string|null;
        this.activeChatId=chat.id;
        try{
        const meta=this.store.chat(chat.id);
        if(chat.kind===0&&meta?.providerId&&(!meta.name||/^-?\d+$/.test(meta.name))){
          await wait(this.pauseMs,undefined,{signal:this.abort.signal});requests++;
          const name=await this.peerName(chat.id,meta.providerId);
          if(name)this.store.putChat({id:chat.id,type:0,account_type:"TELEGRAM",account_id:this.id,
            provider_id:meta.providerId,name},this.id);
        }
        do{
          if(requests>=60){this.state="SYNCING";return 5000;}
          await wait(this.pauseMs,undefined,{signal:this.abort.signal});
          requests++;
          const result=await this.get(`/api/v1/chats/${encodeURIComponent(chat.id)}/messages`,
            {after:new Date(after-1).toISOString(),before:new Date(before+1).toISOString(),limit:"100",...(cursor?{cursor}:{})});
          const saved=this.store.savePage(chat.id,result.items,Math.max(after,this.now()-this.retentionDays*DAY),before,result.cursor||null);
          cursor=saved.ignored?null:result.cursor||null;
          if(cursor&&seen.has(cursor))throw Error("REPEATED_CURSOR");if(cursor)seen.add(cursor);
        }while(cursor);
        this.store.chatRecovered(chat.id);
        }catch(e){this.isolate(chat.id,e);}
      }
      // Backfill older history down to the current policy floor, after forward sync of every chat.
      const backlog=this.store.db.prepare(`SELECT c.* FROM archive_chats c
        LEFT JOIN archive_sync_errors e ON e.chat_id=c.id WHERE (e.retry_at IS NULL OR e.retry_at<=?)
        AND c.page_cursor IS NULL AND c.synced_until>0 AND c.synced_from IS NOT NULL
        AND (c.back_cursor IS NOT NULL OR c.synced_from>?)
        ORDER BY CASE WHEN c.back_cursor IS NOT NULL THEN 0 ELSE 1 END,c.id`).all(this.now(),cutoff+DAY)
        .filter((c:any)=>!this.ignored.has(c.id)) as any[];
      for(const chat of backlog){
        if(requests>=60){this.state="SYNCING";return 5000;}
        const after=chat.back_cursor?chat.back_after:cutoff;
        const before=chat.back_cursor?chat.back_before:chat.synced_from+DAY,seen=new Set<string>();
        let cursor=chat.back_cursor as string|null;
        this.activeChatId=chat.id;
        try{
          do{
            if(requests>=60){this.state="SYNCING";return 5000;}
            await wait(this.pauseMs,undefined,{signal:this.abort.signal});
            requests++;
            const result=await this.get(`/api/v1/chats/${encodeURIComponent(chat.id)}/messages`,
              {after:new Date(after-1).toISOString(),before:new Date(before+1).toISOString(),limit:"100",...(cursor?{cursor}:{})});
            const saved=this.store.saveBackfillPage(chat.id,result.items,Math.max(after,this.now()-this.retentionDays*DAY),before,result.cursor||null);
            cursor=saved.ignored?null:result.cursor||null;
            if(cursor&&seen.has(cursor))throw Error("REPEATED_CURSOR");if(cursor)seen.add(cursor);
          }while(cursor);
          this.store.chatRecovered(chat.id);
        }catch(e){this.isolate(chat.id,e);}
      }
      this.lastCheck=this.now();
      this.state=this.failedChats().length?"DEGRADED":
        this.store.stats().messages?"READY_AVAILABLE_HISTORY":"WAITING_PROVIDER_HISTORY";
      this.store.set("lastCompleted",this.lastCheck);
      this.store.set("messageCycleBefore",0);
      this.phase="idle";this.activeChatId=null;
      console.info(JSON.stringify({event:"archive_cycle",state:this.state,messages:this.store.stats().messages,at:this.lastCheck}));
      return this.intervalMs;
    }catch(e){
      if(this.closed)return this.intervalMs;
      const msg=e instanceof Error?e.message:"";
      this.error=/^HTTP_\d{3}$/.test(msg)||["INVALID_RESPONSE","RESPONSE_TOO_LARGE","LOW_DISK_SPACE",
        "WRONG_ACCOUNT_RESPONSE","REPEATED_CURSOR","INVALID_MESSAGE_RESPONSE","INVALID_MESSAGE_TEXT","UNSAFE_ARCHIVE_ENDPOINT"].includes(msg)?msg:"PROVIDER_OR_STORAGE_ERROR";
      this.state="ERROR";this.lastCheck=this.now();
      this.store.set("lastFailure",{phase:this.phase,chatId:this.activeChatId,error:this.error,at:this.lastCheck});
      console.info(JSON.stringify({event:"archive_error",error:this.error,at:this.lastCheck}));
      const delay=Math.max(this.error==="HTTP_401"||this.error==="HTTP_403"||this.error==="HTTP_429"?900000:this.intervalMs,
        typeof (e as any)?.retryAfterMs==="number"?(e as any).retryAfterMs:0);
      if(/^HTTP_(401|403|429)$/.test(this.error))this.store.set("providerBackoffUntil",this.now()+delay);
      return delay;
    }finally{this.busy=false;}
  }
  stop(){if(this.closed)return;this.closed=true;clearTimeout(this.timer);this.abort.abort();
    // In-flight GET checks the abort signal before it can write. Closing is delayed until it exits.
    if(!this.busy)this.store.close();else{const t=setInterval(()=>{if(!this.busy){clearInterval(t);this.store.close();}},50);t.unref();}}
}
