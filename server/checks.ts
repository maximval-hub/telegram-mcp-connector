import Database from "better-sqlite3";
import {join} from "node:path";
import {createHmac} from "node:crypto";
import type {Store} from "./storage";
import type {ArchiveWorker} from "./archive";

const MIN=60000,DAY=86400000;
export const CADENCE={availability:30*MIN,progress:5*MIN,search:15*MIN,pipeline:15*MIN,integrity:DAY} as const;
type Kind=keyof typeof CADENCE;
type Outcome="ok"|"pending"|"warn"|"fail"|"not_observed";
type Result={status:Outcome;code:string;[key:string]:unknown};
type Control={id:string;name:string;providerId:string|null;kind:string};
type Sample={chatId:string;id:string;at:number;observedAt:number;versionAt:number;hash:string;
  newSinceStart:boolean;verifiedAt?:number;lagMs?:number;counted?:boolean};
const fold=(v:string)=>v.normalize("NFKC").toLocaleLowerCase("ru-RU");
export function searchChats(chats:any[],q:string){
  const needle=fold(q);
  const items=chats.filter(c=>fold(c.name||"").includes(needle)||c.id===q||c.providerId===q);
  return {items,ambiguous:items.length>1};
}
export function progressResult(status:any,now:number,started:number):Result{
  if(!status.enabled||!status.configured)return {status:"fail",code:"ARCHIVE_DISABLED"};
  if(status.providerBackoffUntil>now)return {status:"warn",code:"PROVIDER_BACKOFF",until:status.providerBackoffUntil};
  const last=status.lastMessageProgressAt??(status.messages===0?status.lastDiscovery:null)??started;
  const ageMs=Math.max(0,now-last);
  if(ageMs>=30*MIN)return {status:"fail",code:"NO_PROGRESS_30M",ageMs};
  if(ageMs>=15*MIN)return {status:"warn",code:"NO_PROGRESS_15M",ageMs};
  if(status.state==="ERROR")return {status:"warn",code:"ARCHIVE_ERROR",error:status.error,ageMs};
  if(status.failedChats?.length)return {status:"warn",code:"ISOLATED_CHAT_ERRORS",failedChatCount:status.failedChats.length,ageMs};
  return {status:"ok",code:"PROGRESSING",ageMs};
}
// Canonical representation intentionally includes content and direction, not just IDs.
function canonical(m:any,provider:boolean){
  return {id:provider?(m.id||m.message_id):m.id,chatId:provider?m.chat_id:m.chatId,
    timestamp:provider?Date.parse(m.timestamp):m.timestamp,text:m.text||"",
    outgoing:provider?m.is_sender===1:m.outgoing,
    attachments:(m.attachments||[]).map((a:any)=>({id:a.id??null,type:a.type??null,
      name:provider?(a.file_name??null):(a.fileName??null),
      mime:provider?(a.mimetype??null):(a.mime??null),
      bytes:provider?(a.file_size??null):(a.bytes??null),unavailable:!!a.unavailable}))
      .sort((a:any,b:any)=>String(a.id).localeCompare(String(b.id)))};
}
export class ScheduledChecks {
  private db:Database.Database;
  private timer?:NodeJS.Timeout;
  private running?:Promise<void>;
  private stopped=false;
  private startup=true;
  readonly startedAt:number;
  constructor(private archive:ArchiveWorker,private cipher:Store,private env:NodeJS.ProcessEnv,
    private fetcher:typeof fetch=fetch,private now:()=>number=Date.now){
    this.db=new Database(join(env.DATA_DIR||"/var/data","telegram-checks.sqlite"));
    this.db.pragma("journal_mode = WAL");this.db.pragma("synchronous = FULL");
    this.db.exec(`CREATE TABLE IF NOT EXISTS state(k TEXT PRIMARY KEY,sealed TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs(id INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,
        at INTEGER NOT NULL,status TEXT NOT NULL,code TEXT NOT NULL,sealed TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS runs_at ON runs(at);
      CREATE TABLE IF NOT EXISTS incidents(kind TEXT PRIMARY KEY,code TEXT NOT NULL,first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,occurrences INTEGER NOT NULL,good_runs INTEGER NOT NULL DEFAULT 0,closed_at INTEGER);`);
    this.startedAt=this.get("startedAt",this.now());
    this.set("startedAt",this.startedAt);
    const previous=this.get("lastTickAt",0);
    if(previous&&this.now()-previous>4*MIN){
      const gaps=this.get<any[]>("observationGaps",[]).slice(-99);
      gaps.push({from:previous,to:this.now(),reason:"NO_SCHEDULER_OBSERVATION"});
      this.set("observationGaps",gaps);
    }
  }
  private get<T>(key:string,fallback:T):T{
    const r=this.db.prepare("SELECT sealed FROM state WHERE k=?").get(key) as any;
    return r?this.cipher.open("checks:"+key,r.sealed):fallback;
  }
  private set(key:string,value:unknown){
    this.db.prepare("INSERT OR REPLACE INTO state(k,sealed) VALUES(?,?)").run(key,this.cipher.seal("checks:"+key,value));
  }
  private hash(m:any,provider:boolean){return createHmac("sha256",this.cipher.key).update(JSON.stringify(canonical(m,provider))).digest("hex");}
  private async api(path:string){
    if(!/^\/(?:healthz|api\/(?:unipile\/monitor|archive\/(?:status|chats|search|messages))(?:\?|$))/.test(path))throw Error("UNSAFE_CHECK_PATH");
    const port=Number(this.env.PORT||5000);
    if(!Number.isInteger(port)||port<1||port>65535)throw Error("CHECK_PORT_INVALID");
    const r=await this.fetcher(`http://127.0.0.1:${port}${path}`,{method:"GET",redirect:"error",
      headers:path==="/healthz"?{}:{Authorization:`Bearer ${this.env.ASSISTANT_API_TOKEN}`},signal:AbortSignal.timeout(8000)});
    if(!r.ok){await r.body?.cancel();throw Error(`LOCAL_HTTP_${r.status}`);}
    const body=await r.text();if(body.length>4000000)throw Error("CHECK_RESPONSE_TOO_LARGE");
    return JSON.parse(body);
  }
  private record(kind:Kind,result:Result){
    const at=this.now();
    const row=this.db.prepare("INSERT INTO runs(kind,at,status,code,sealed) VALUES(?,?,?,?,?)")
      .run(kind,at,result.status,result.code,this.cipher.seal("checks:result",result));
    this.set("last:"+kind,at);
    if(result.status==="warn"||result.status==="fail"){
      this.db.prepare(`INSERT INTO incidents(kind,code,first_at,last_at,occurrences,good_runs,closed_at)
        VALUES(?,?,?,?,1,0,NULL) ON CONFLICT(kind) DO UPDATE SET
        first_at=CASE WHEN incidents.closed_at IS NOT NULL OR incidents.code<>excluded.code THEN excluded.first_at ELSE incidents.first_at END,
        occurrences=CASE WHEN incidents.closed_at IS NOT NULL OR incidents.code<>excluded.code THEN 1 ELSE incidents.occurrences+1 END,
        code=excluded.code,last_at=excluded.last_at,good_runs=0,closed_at=NULL`).run(kind,result.code,at,at);
    }else if(result.status==="ok"){
      this.db.prepare("UPDATE incidents SET good_runs=good_runs+1,closed_at=CASE WHEN good_runs>=1 THEN ? ELSE NULL END WHERE kind=? AND closed_at IS NULL").run(at,kind);
    }else{
      this.db.prepare("UPDATE incidents SET good_runs=0 WHERE kind=? AND closed_at IS NULL").run(kind);
    }
    return Number(row.lastInsertRowid);
  }
  private controls():Control[]{
    let selected=this.get<Control[]>("controls",[]);
    if(selected.length===3)return selected;
    const chats=this.archive.store.chats() as any[];
    const vio=chats.find(c=>c.providerId==="1003662391");
    if(!selected.length&&vio)selected.push({id:vio.id,name:"Виолетта",providerId:vio.providerId,kind:"private"});
    const order=this.archive.store.db.prepare(`SELECT chat_id,max(message_at) AS recent
      FROM archive_messages GROUP BY chat_id ORDER BY recent DESC`).all() as any[];
    for(const kind of ["private","group"]){
      if(selected.some(c=>c.kind===kind&&(kind==="group"||c.providerId!=="1003662391")))continue;
      for(const row of order){
        const c=chats.find(x=>x.id===row.chat_id&&x.kind===kind);
        if(c?.name&&!/^-?\d+$/.test(c.name)&&!selected.some(x=>x.id===c.id)){
          selected.push({id:c.id,name:c.name,providerId:c.providerId??null,kind});break;
        }
      }
    }
    selected=selected.slice(0,3);this.set("controls",selected);return selected;
  }
  private async availability():Promise<Result>{
    try{
      const health=await this.api("/healthz"),status=await this.api("/api/archive/status"),account=await this.api("/api/unipile/monitor");
      if(health.ok!==true||typeof status.state!=="string"||typeof account.state!=="string")throw Error("LOCAL_INVALID_RESPONSE");
      this.set("availabilityFailures",0);
      if(account.state!=="RUNNING"||account.stale)return {status:"warn",code:"PROVIDER_CONNECTION_UNHEALTHY",accountState:account.state};
      return {status:"ok",code:"LOOPBACK_API_ACCESSIBLE",vantage:"same_service_loopback",externalUptimeProven:false};
    }catch(e){
      const n=this.get("availabilityFailures",0)+1;this.set("availabilityFailures",n);
      const msg=e instanceof Error?e.message:"";
      return {status:n>=2?"fail":"pending",code:/^LOCAL_HTTP_\d+$/.test(msg)?msg:"LOOPBACK_CHECK_FAILED",consecutiveFailures:n};
    }
  }
  private async search():Promise<Result>{
    const controls=this.controls(),checks:any[]=[];
    if(!controls.length)return {status:"warn",code:"NO_CONTROL_CHATS"};
    for(const c of controls){
      const queries=[c.name,c.providerId==="1003662391"?"Виолет":c.name.slice(0,Math.min(6,c.name.length))];
      for(const q of queries){
        const r=await this.api("/api/archive/search?q="+encodeURIComponent(q));
        if(!Array.isArray(r.items)||!r.items.some((x:any)=>x.id===c.id)||r.ambiguous!==(r.items.length>1))
          return {status:"fail",code:"CONTROL_SEARCH_FAILED",chatId:c.id};
        const found=r.items.find((x:any)=>x.id===c.id);
        if(c.providerId&&found.providerId!==c.providerId)
          return {status:"fail",code:"CONTROL_IDENTITY_CHANGED",chatId:c.id};
      }
      const messages=await this.api("/api/archive/messages?chatId="+encodeURIComponent(c.id));
      if(!Array.isArray(messages.items)||messages.items.some((m:any)=>m.chatId!==c.id))
        return {status:"fail",code:"WRONG_CHAT_READ",chatId:c.id};
      if(!messages.items.length)return {status:"warn",code:"CONTROL_CHAT_EMPTY",chatId:c.id};
      checks.push({chatId:c.id,messagesRead:messages.items.length,ageSeconds:messages.sync?.ageSeconds??null});
    }
    return {status:controls.length===3?"ok":"warn",code:controls.length===3?"SEARCH_AND_READ_OK":"CONTROL_SET_INCOMPLETE",checks};
  }
  private async pipeline():Promise<Result>{
    const now=this.now(),controls=this.controls(),previous=this.get<Sample[]>("samples",[]);
    const expiredUnverified=previous.filter(s=>!s.verifiedAt&&s.observedAt<=now-2*DAY).length;
    const samples=previous.filter(s=>s.verifiedAt?s.at>=now-DAY:s.observedAt>now-2*DAY);
    let newlyObserved=0,newlyVerified=0,alreadyArchived=0,empty=0,providerErrors=0,budgetExceeded=false;
    const lagMs:number[]=[];
    let backoff=this.get("probeBackoffUntil",0);
    if(backoff>now)return {status:"warn",code:"PROBE_BACKOFF",until:backoff};
    if(!controls.length)return {status:"warn",code:"NO_CONTROL_CHATS"};
    for(const c of controls){
      try{
        const page=await this.archive.sampleChat(c.id);
        const raw=page.sort((a:any,b:any)=>Date.parse(b.timestamp)-Date.parse(a.timestamp))[0];
        if(!raw){empty++;continue;}
        const id=raw.id||raw.message_id,hash=this.hash(raw,true);
        let s=samples.find(s=>s.chatId===c.id&&s.id===id);
        if(!s){
          if(samples.length>=300){budgetExceeded=true;continue;}
          s={chatId:c.id,id,at:Date.parse(raw.timestamp),observedAt:now,versionAt:now,hash,
            newSinceStart:Date.parse(raw.timestamp)>=this.startedAt};
          samples.push(s);newlyObserved++;
        }else if(s.hash!==hash){
          s.hash=hash;s.versionAt=now;s.verifiedAt=undefined;s.lagMs=undefined;
        }
      }catch(e){
        providerErrors++;
        const msg=e instanceof Error?e.message:"";
        if(/^HTTP_(401|403|429)$/.test(msg)||msg==="PROVIDER_BACKOFF"){
          backoff=Math.max(now+15*MIN,now+Number((e as any)?.retryAfterMs||0),
            Number(this.archive.status().providerBackoffUntil||0));
          this.set("probeBackoffUntil",backoff);break;
        }
      }
    }
    // Recheck pending samples independently of a newer latest message. Do not
    // silently replace a missing old sample when a new message arrives.
    for(const s of samples.filter(s=>!s.verifiedAt).slice(0,30)){
      const r=await this.api(`/api/archive/messages?chatId=${encodeURIComponent(s.chatId)}&messageId=${encodeURIComponent(s.id)}`);
      const m=r.items?.find((m:any)=>m.id===s.id&&m.chatId===s.chatId);
      if(m&&this.hash(m,false)===s.hash){
        s.verifiedAt=now;s.lagMs=Math.max(0,now-s.observedAt);
        if(s.newSinceStart&&!s.counted){newlyVerified++;lagMs.push(s.lagMs);s.counted=true;}else alreadyArchived++;
      }
    }
    this.set("samples",samples.slice(-300));
    if(backoff>now)this.archive.store.set("providerBackoffUntil",backoff);
    if(expiredUnverified)return {status:"warn",code:"UNVERIFIED_SAMPLES_EXPIRED",expiredUnverified,newlyObserved,newlyVerified,lagMs};
    const overdue=samples.filter(s=>!s.verifiedAt&&now-s.versionAt>=15*MIN);
    if(overdue.length)return {status:"warn",code:"SAMPLES_NOT_VERIFIED_15M",count:overdue.length,
      note:"May include provider edits/deletions; not proof of data corruption",newlyObserved,newlyVerified,lagMs};
    if(providerErrors)return {status:"warn",code:"PROVIDER_SAMPLE_FAILED",providerErrors,newlyObserved,newlyVerified,lagMs};
    if(budgetExceeded)return {status:"warn",code:"SAMPLE_BUDGET_EXCEEDED",newlyObserved,newlyVerified,lagMs};
    const pending=samples.filter(s=>!s.verifiedAt).length;
    return {status:pending?"pending":newlyVerified?"ok":"not_observed",
      code:pending?"AWAITING_NORMAL_SYNC":newlyVerified?"NEW_MESSAGE_VERIFIED":"NO_NEW_PASSAGE_OBSERVED",
      newlyObserved,newlyVerified,alreadyArchived,empty,pending,lagMs};
  }
  private integrity():Result{
    const db=this.archive.store.db;
    const result=db.pragma("quick_check") as any[];
    if(result.some(r=>Object.values(r)[0]!=="ok"))return {status:"fail",code:"ARCHIVE_INTEGRITY_FAILED"};
    const dup=db.prepare("SELECT 1 FROM archive_messages GROUP BY chat_id,message_id HAVING count(*)>1 LIMIT 1").get();
    if(dup)return {status:"fail",code:"DUPLICATE_MESSAGE"};
    const anchor=this.archive.status().initialAnchor;
    const oldAnchor=this.get("archiveAnchor",anchor);
    if(anchor!==oldAnchor)return {status:"fail",code:"ARCHIVE_ANCHOR_CHANGED"};
    this.set("archiveAnchor",anchor);
    const bounds=db.prepare("SELECT id,synced_until FROM archive_chats").all() as any[];
    const previous=this.get<Record<string,number>>("archiveBounds",{});
    if(bounds.some(r=>r.synced_until<(previous[r.id]||0)))return {status:"fail",code:"ARCHIVE_SYNC_BOUNDARY_RESET"};
    this.set("archiveBounds",Object.fromEntries(bounds.map(r=>[r.id,r.synced_until])));
    const cutoff=this.now()-this.archive.retentionDays*DAY;
    const sentinels=this.get<{chatId:string;id:string;at:number}[]>("sentinels",[]);
    for(const s of sentinels.filter(s=>s.at>=cutoff)){
      const m=this.archive.store.message(s.chatId,s.id);
      if(!m)return {status:"fail",code:"CONTROL_RECORD_MISSING",chatId:s.chatId};
    }
    const next=this.controls().flatMap(c=>{
      const m=this.archive.store.messages(c.id,undefined,1).items[0];
      return m?[{chatId:c.id,id:m.id,at:m.timestamp}]:[];
    });
    this.set("sentinels",next);
    return {status:next.length?"ok":"warn",code:next.length?"STORAGE_READ_OK":"NO_STORAGE_SENTINELS",recordsChecked:next.length};
  }
  async tick(force=false){
    if(this.stopped||this.running)return;
    this.running=(async()=>{
      this.set("lastTickAt",this.now());
      for(const kind of Object.keys(CADENCE) as Kind[]){
        if(!force&&!this.startup&&this.now()-this.get("last:"+kind,0)<CADENCE[kind])continue;
        let result:Result;
        try{
          result=kind==="availability"?await this.availability():
            kind==="progress"?progressResult(this.archive.status(),this.now(),this.startedAt):
            kind==="search"?await this.search():kind==="pipeline"?await this.pipeline():this.integrity();
        }catch{result={status:"fail",code:"CHECK_EXECUTION_FAILED"};}
        this.record(kind,result);
      }
      this.startup=false;
      this.db.prepare("DELETE FROM runs WHERE at<?").run(this.now()-30*DAY);
    })();
    try{await this.running;}finally{this.running=undefined;}
  }
  start(){
    if(this.timer||this.stopped)return;
    const run=()=>void this.tick().catch(()=>console.error("CHECKS_JOURNAL_ERROR"));
    run();this.timer=setInterval(run,15000);this.timer.unref();
  }
  status(){
    const now=this.now();
    return {version:1,enabled:!this.stopped,startedAt:this.startedAt,lastTickAt:this.get("lastTickAt",null),
      notificationsEnabled:false,availabilityVantage:"same_service_loopback",independentExternalObserver:false,
      sourceHistoryComplete:false,schedules:Object.fromEntries(Object.entries(CADENCE).map(([k,v])=>[k,
        {intervalSeconds:v/1000,lastRunAt:this.get("last:"+k,null)}])),
      controls:this.get("controls",[]),probeBackoffUntil:this.get("probeBackoffUntil",null),
      incidents:this.db.prepare("SELECT * FROM incidents ORDER BY last_at DESC").all(),
      latest:(Object.keys(CADENCE) as Kind[]).map(kind=>{
        const r=this.db.prepare("SELECT * FROM runs WHERE kind=? ORDER BY id DESC LIMIT 1").get(kind) as any;
        return r?{kind,at:r.at,...this.cipher.open("checks:result",r.sealed)}:{kind,status:"not_observed"};
      }),observationGaps:this.get("observationGaps",[]),generatedAt:now};
  }
  report(hours=24){
    const now=this.now(),since=Math.max(this.startedAt,now-hours*3600000);
    const rows=this.db.prepare("SELECT * FROM runs WHERE at>=? ORDER BY at,id").all(since) as any[];
    const counts=Object.fromEntries((Object.keys(CADENCE) as Kind[]).map(kind=>{
      const part=rows.filter(r=>r.kind===kind);
      const times=part.map(r=>r.at);
      const gaps=times.length?[times[0]-since,...times.slice(1).map((t,i)=>t-times[i]),now-times.at(-1)!]:[now-since];
      const period=CADENCE[kind];
      const missing=times.length?Math.max(0,Math.floor((times[0]-since+15000)/period))+
        times.slice(1).reduce((n,t,i)=>n+Math.max(0,Math.floor((t-times[i]+15000)/period)-1),0)+
        Math.max(0,Math.floor((now-times.at(-1)!-15000)/period)):Math.floor((now-since)/period)+1;
      return [kind,{runs:part.length,statuses:part.reduce((a:any,r)=>{a[r.status]=(a[r.status]||0)+1;return a;},{}),
        inferredMissedIntervals:missing,maximumGapSeconds:Math.max(...gaps)/1000}];
    }));
    const results=rows.filter(r=>r.kind==="pipeline").map(r=>this.cipher.open("checks:result",r.sealed) as any);
    const delays=results.flatMap(r=>r.lagMs||[]);
    return {...this.status(),window:{from:since,to:now,hoursObserved:(now-since)/3600000,requestedHours:hours},
      counts,pipeline:{newMessagesVerified:results.reduce((n,r)=>n+(r.newlyVerified||0),0),
        maximumObservedDelayMs:delays.length?Math.max(...delays):null,
        delayMeaning:"Time from first independent provider observation to first verified archive observation; bounded by probe cadence",
        sampledOnly:true,fullTelegramHistoryProven:false},
      recentIssues:rows.filter(r=>r.status==="warn"||r.status==="fail").slice(-100).map(r=>({kind:r.kind,at:r.at,
        ...this.cipher.open("checks:result",r.sealed)})),
      // Computed live for the owner and never written to the checks journal: which chats the archive cannot sync.
      failedChats:(this.archive.status().failedChats as any[]).map(e=>{
        const meta=this.archive.store.chat(e.chatId);
        return {chatId:e.chatId,name:meta?.name??null,kind:meta?.kind??null,error:e.error,failedAt:e.failedAt,attempts:e.attempts};})};
  }
  async stop(){this.stopped=true;clearInterval(this.timer);await this.running;if(this.db.open)this.db.close();}
}
