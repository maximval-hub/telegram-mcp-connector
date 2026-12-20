import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const SOURCE_STATES=new Set(["OK","STOPPED","ERROR","CREDENTIALS","PERMISSIONS","CONNECTING"]);
export type MonitorConfig={enabled:boolean;baseUrl:string;accountId:string;apiKey:string;intervalMs:number;timeoutMs:number;dataDir:string};
type Observation={state:string;checkedAt:number|null;lastSuccessAt:number|null;lastHealthyAt:number|null;sourceStatuses:string[];checkError:string|null;httpStatus:number|null;consecutiveFailures:number};
export function monitorConfig(env:NodeJS.ProcessEnv):MonitorConfig{
  const seconds=Number(env.UNIPILE_POLL_SECONDS||60);
  return {enabled:env.UNIPILE_MONITOR_ENABLED==="true",baseUrl:env.UNIPILE_BASE_URL||"",
    accountId:env.UNIPILE_ACCOUNT_ID||"",apiKey:env.UNIPILE_API_KEY||"",
    intervalMs:Math.max(60,Math.min(900,Number.isFinite(seconds)?seconds:60))*1000,
    timeoutMs:10000,dataDir:env.DATA_DIR||"/var/data"};
}
export function validMonitorTarget(c:MonitorConfig){
  try{const u=new URL(c.baseUrl);return u.protocol==="https:"&&/^api\d+\.unipile\.com$/.test(u.hostname)
    &&!u.username&&!u.password&&!u.search&&!u.hash&&u.pathname==="/"
    &&/^[A-Za-z0-9_-]{1,128}$/.test(c.accountId);}catch{return false;}
}
export function parseAccountStatus(body:unknown,id:string){
  const v=body as {id?:unknown;type?:unknown;sources?:unknown};
  if(!v||v.id!==id||v.type!=="TELEGRAM"||!Array.isArray(v.sources)||!v.sources.length||v.sources.length>32)
    throw Error("UNEXPECTED_ACCOUNT_RESPONSE");
  const statuses=v.sources.map((s:unknown)=>{
    const status=(s as {status?:unknown}|null)?.status;
    if(typeof status!=="string"||!SOURCE_STATES.has(status))throw Error("UNEXPECTED_SOURCE_STATUS");
    return status;
  });
  return {state:["CREDENTIALS","PERMISSIONS","ERROR","STOPPED","CONNECTING"].find(s=>statuses.includes(s))||"RUNNING",
    sourceStatuses:[...new Set(statuses)].sort()};
}
// Deliberately no chat, message, restart or auth API methods. One GET-only provider path.
export class UnipileMonitor{
  private db:Database.Database;
  private current:Observation;
  private timer?:NodeJS.Timeout;
  private controller?:AbortController;
  private nextCheckAt:number|null=null;
  private inFlight=false;
  private closed=false;
  private configured:boolean;
  constructor(private config:MonitorConfig,private fetcher:typeof fetch=fetch,private now:()=>number=Date.now,
    private logger:(value:Record<string,unknown>)=>void=v=>console.info(JSON.stringify(v))){
    mkdirSync(config.dataDir,{recursive:true,mode:0o700});
    this.db=new Database(join(config.dataDir,"unipile-monitor.sqlite"));
    this.db.pragma("journal_mode = WAL");
    // New dedicated database; existing encrypted drafts and TDLib schema are not changed.
    this.db.exec(`CREATE TABLE IF NOT EXISTS monitor_events(
      id INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,state TEXT NOT NULL,
      check_error TEXT,http_status INTEGER,source_statuses TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS monitor_latest(id INTEGER PRIMARY KEY CHECK(id=1),value TEXT NOT NULL);`);
    this.configured=!!config.apiKey&&validMonitorTarget(config);
    const invalid=!!(config.baseUrl&&config.accountId)&&!validMonitorTarget(config);
    this.current={state:!config.enabled?"DISABLED":invalid?"CONFIG_ERROR":this.configured?"STARTING":"NOT_CONFIGURED",
      checkedAt:null,lastSuccessAt:null,lastHealthyAt:null,sourceStatuses:[],checkError:null,httpStatus:null,consecutiveFailures:0};
  }
  snapshot(){
    const stale=this.config.enabled&&this.configured&&(this.current.checkedAt===null||
      this.now()-this.current.checkedAt>this.config.intervalMs*3+this.config.timeoutMs);
    return {...this.current,state:stale&&this.current.state==="RUNNING"?"STALE":this.current.state,stale,
      enabled:this.config.enabled,configured:this.configured,accountId:this.config.accountId||null,
      pollSeconds:this.config.intervalMs/1000,nextCheckAt:this.nextCheckAt,readOnly:true,autoRestart:false,
      notifications:"panel_and_server_log",events:this.db.prepare(`SELECT at,state,check_error AS checkError,
        http_status AS httpStatus FROM monitor_events ORDER BY id DESC LIMIT 50`).all()};
  }
  start(){if(this.closed||this.timer||this.inFlight||!this.config.enabled||!this.configured)return;void this.tick();}
  private async tick(){
    this.timer=undefined;
    let delay:number;
    try{delay=await this.checkOnce();}
    catch{
      // Storage failure cannot become an unhandled rejection or a false green state.
      this.current={...this.current,state:"CHECK_FAILED",checkedAt:this.now(),checkError:"JOURNAL_ERROR"};
      this.logger({event:"unipile_status",state:"CHECK_FAILED",checkError:"JOURNAL_ERROR"});
      delay=900000;
    }
    if(this.closed)return;
    this.nextCheckAt=this.now()+delay;
    this.timer=setTimeout(()=>void this.tick(),delay);this.timer.unref();
  }
  async checkOnce():Promise<number>{
    if(this.closed||this.inFlight||!this.config.enabled||!this.configured)return this.config.intervalMs;
    this.inFlight=true;this.controller=new AbortController();
    const controller=this.controller,timeout=setTimeout(()=>controller.abort(),this.config.timeoutMs);timeout.unref();
    let httpStatus:number|null=null,retryAfterMs=0,next:Observation;
    try{
      const url=`${this.config.baseUrl.replace(/\/$/,"")}/api/v1/accounts/${encodeURIComponent(this.config.accountId)}`;
      const response=await this.fetcher(url,{method:"GET",headers:{"X-API-KEY":this.config.apiKey,Accept:"application/json"},
        signal:controller.signal,redirect:"error"});
      httpStatus=response.status;
      if(!response.ok){
        const h=response.headers.get("retry-after");
        if(h)retryAfterMs=/^\d+$/.test(h)?Number(h)*1000:Math.max(0,Date.parse(h)-this.now())||0;
        await response.body?.cancel();throw Error(`HTTP_${response.status}`);
      }
      const reader=response.body?.getReader();if(!reader)throw Error("INVALID_RESPONSE");
      const chunks:Uint8Array[]=[];let size=0;
      while(true){const part=await reader.read();if(part.done)break;size+=part.value.length;
        if(size>1000000){await reader.cancel();throw Error("RESPONSE_TOO_LARGE");}chunks.push(part.value);}
      let body:unknown;try{body=JSON.parse(Buffer.concat(chunks).toString("utf8"));}catch{throw Error("INVALID_JSON");}
      const parsed=parseAccountStatus(body,this.config.accountId),at=this.now();
      next={...parsed,checkedAt:at,lastSuccessAt:at,lastHealthyAt:parsed.state==="RUNNING"?at:this.current.lastHealthyAt,
        checkError:null,httpStatus,consecutiveFailures:0};
    }catch(e){
      const msg=e instanceof Error?e.message:"";
      const safe=/^HTTP_\d{3}$/.test(msg)||["INVALID_RESPONSE","INVALID_JSON","RESPONSE_TOO_LARGE",
        "UNEXPECTED_ACCOUNT_RESPONSE","UNEXPECTED_SOURCE_STATUS"].includes(msg)?msg:controller.signal.aborted?"TIMEOUT":"NETWORK_ERROR";
      next={...this.current,state:"CHECK_FAILED",checkedAt:this.now(),sourceStatuses:[],checkError:safe,httpStatus,
        consecutiveFailures:this.current.consecutiveFailures+1};
    }finally{clearTimeout(timeout);this.inFlight=false;}
    if(this.closed)return this.config.intervalMs;
    const changed=next.state!==this.current.state||next.checkError!==this.current.checkError
      ||JSON.stringify(next.sourceStatuses)!==JSON.stringify(this.current.sourceStatuses);
    this.db.transaction(()=>{
      this.db.prepare("INSERT OR REPLACE INTO monitor_latest(id,value) VALUES(1,?)").run(JSON.stringify(next));
      if(changed)this.db.prepare("INSERT INTO monitor_events(at,state,check_error,http_status,source_statuses) VALUES(?,?,?,?,?)")
        .run(next.checkedAt,next.state,next.checkError,next.httpStatus,JSON.stringify(next.sourceStatuses));
      this.db.prepare("DELETE FROM monitor_events WHERE at < ?").run(this.now()-30*24*3600000);
    })();
    this.current=next;
    if(changed)this.logger({event:"unipile_status",state:next.state,checkError:next.checkError,httpStatus,at:next.checkedAt});
    const delay=next.consecutiveFailures?Math.min(900000,this.config.intervalMs*2**Math.min(next.consecutiveFailures-1,5)):this.config.intervalMs;
    return Math.max(delay,httpStatus===401||httpStatus===403?900000:0,Math.min(retryAfterMs,24*3600000));
  }
  stop(){if(this.closed)return;this.closed=true;clearTimeout(this.timer);this.controller?.abort();this.db.close();}
}
