import type { Express, Request, Response, NextFunction } from "express";
import type { Server } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { newDraftSchema,dispatchSchema,type DraftView } from "../shared/schema";
import { Store, digest } from "./storage";
import { TdTelegram, TelegramError, type Telegram } from "./telegram";
import { UnipileMonitor, monitorConfig } from "./unipile-monitor";
import {ArchiveWorker} from "./archive";
import {UnipileSender} from "./unipile-sender";
import {ScheduledChecks,searchChats} from "./checks";
import express from "express";
import {setupBitrix} from "./bitrix";
import {setupMcp,loopbackApi,loopbackBinary,loopbackUpload} from "./mcp";
import {UploadStore,UploadError,MAX_UPLOAD_BYTES,MAX_ATTACHMENTS,MAX_CAPTION,type UploadFile} from "./uploads";

type Review = { draftId:string; digest:string; until:number; session:string };
const eqSecret=(a:string,b:string)=>timingSafeEqual(createHash("sha256").update(a).digest(),createHash("sha256").update(b).digest());
export function setupRoutes(app:Express, store:Store, telegram:Telegram, env:NodeJS.ProcessEnv, monitor?:Pick<UnipileMonitor,"snapshot">,archive?:ArchiveWorker,uploads?:UploadStore,checks?:ScheduledChecks) {
  const adminSecret=env.ADMIN_SECRET || "", assistant=env.ASSISTANT_API_TOKEN || "";
  if(adminSecret.length<32 || assistant.length<32 || eqSecret(adminSecret,assistant))throw Error("Separate secrets of at least 32 characters are required");
  const origin=env.APP_ORIGIN || env.RENDER_EXTERNAL_URL;
  if(!origin || (new URL(origin).protocol!=="https:" && env.ALLOW_LOCAL_HTTP!=="true"))throw Error("APP_ORIGIN must be HTTPS");
  const dailySendLimit=env.DAILY_SEND_LIMIT===undefined?200:Number(env.DAILY_SEND_LIMIT);
  if(!Number.isSafeInteger(dailySendLimit)||dailySendLimit<1)throw Error("DAILY_SEND_LIMIT must be a positive safe integer");
  const sessions=new Map<string,number>(), reviews=new Map<string,Review>();
  const verifying=new Set<string>();
  let busy=false;
  const wrap=(fn:(req:Request,res:Response)=>Promise<any>|any)=>(req:Request,res:Response,next:NextFunction)=>Promise.resolve(fn(req,res)).catch(next);
  const auth=(admin=false)=>(req:Request,res:Response,next:NextFunction)=>{
    const key=(req.headers.authorization||"").replace(/^Bearer /,"");
    const expiry=sessions.get(key);
    if(expiry && expiry>Date.now()){res.locals.session=key;res.locals.role="admin";return next();}
    if(!admin && key && eqSecret(key,assistant)){res.locals.role="assistant";return next();}
    res.status(admin?403:401).json({error:admin?"ADMIN_REQUIRED":"UNAUTHORIZED"});
  };
  // One sending path for both owner UI and explicitly enabled Computer commands.
  const performSend=async(d:DraftView,res:Response,onClaim:()=>void)=>{
    if(env.SENDING_ENABLED!=="true")return res.status(403).json({error:"SENDING_DISABLED"});
    if(!telegram.me || telegram.me.id!==d.sender.id)return res.status(409).json({error:"SENDER_CHANGED"});
    if(env.SELF_ONLY!=="false" && d.recipient.userId!==telegram.me.id)return res.status(403).json({error:"SELF_ONLY"});
    if(busy)return res.status(409).json({error:"SEND_IN_PROGRESS"});
    // Files are re-read and re-hashed before the claim; a missing or altered file blocks the POST.
    let files:UploadFile[]=[];
    if(d.attachments?.length){
      if(!uploads||!telegram.supportsAttachments)return res.status(409).json({error:"ATTACHMENTS_UNSUPPORTED"});
      try{files=d.attachments.map(a=>{const f=uploads.get(a.uploadId);
        if(f.sha256!==a.sha256||f.size!==a.size||f.name!==a.name||f.mime!==a.mime)throw new UploadError("ATTACHMENT_CHANGED",409);return f;});}
      catch(e){return res.status(409).json({error:e instanceof UploadError?e.code:"ATTACHMENT_UNAVAILABLE"});}
    }
    const recent=store.sqlite.prepare("SELECT COUNT(DISTINCT draft_id) AS n FROM audit WHERE action='transition' AND state='sending' AND at>?").get(Date.now()-24*3600_000) as any;
    if(recent.n>=dailySendLimit)return res.status(429).json({error:"DAILY_LIMIT"});
    if(!store.claim(d.id))return res.status(409).json({error:"NOT_PENDING"});
    onClaim();store.audit("transition",d.id,"sending");busy=true;
    try{
      const mid=await telegram.send(d.recipient,d.text,id=>store.set(d.id,"sending",null,id),
        files.length?files.map(f=>({name:f.name,mime:f.mime,data:f.data,...(d.asDocument?{document:true}:{})})):undefined);
      // Empty id: provider accepted the message (201 MessageSent) but did not return its number.
      store.set(d.id,"sent",mid?null:"ACCEPTED_WITHOUT_MESSAGE_ID",mid||null);
    }catch(e){
      const safe=e instanceof TelegramError?e:new TelegramError("RESULT_UNKNOWN");
      store.set(d.id,safe.definite?"failed":"unknown",safe.code,store.get(d.id)?.messageId||null);
    }finally{busy=false;for(const a of d.attachments||[])uploads?.remove(a.uploadId);}
    return res.json(store.get(d.id));
  };
  app.use("/api",rateLimit({windowMs:60_000,limit:100,standardHeaders:true,legacyHeaders:false,
    keyGenerator:()=> "single-owner",message:{error:"REQUEST_LIMIT"}}));
  app.use("/api",(req,res,next)=>{
    res.setHeader("Cache-Control","no-store");
    if(req.headers.origin && req.headers.origin!==origin)return res.status(403).json({error:"ORIGIN_DENIED"});
    if(req.method==="POST"&&req.path==="/uploads"){
      if(!req.is("application/octet-stream"))return res.status(415).json({error:"OCTET_STREAM_REQUIRED"});
      return next();
    }
    if(req.method!=="GET" && !req.is("application/json"))return res.status(415).json({error:"JSON_REQUIRED"});
    next();
  });
  app.get("/healthz",(_req,res)=>{try{store.healthy();res.json({ok:true});}catch{res.status(503).json({ok:false});}});
  app.post("/api/login",rateLimit({windowMs:15*60_000,limit:8,keyGenerator:()=>"login",message:{error:"LOGIN_LIMIT"}}),(req,res)=>{
    const parsed=z.object({secret:z.string().max(512)}).strict().safeParse(req.body);
    if(!parsed.success || !eqSecret(parsed.data.secret,adminSecret))return res.status(401).json({error:"LOGIN_FAILED"});
    for(const [s,t] of sessions)if(t<Date.now())sessions.delete(s);
    if(sessions.size>=10)return res.status(429).json({error:"SESSION_LIMIT"});
    const token=randomBytes(32).toString("hex");sessions.set(token,Date.now()+30*60_000);res.json({token});
  });
  app.post("/api/logout",auth(true),(_req,res)=>{sessions.delete(res.locals.session);res.json({ok:true});});
  app.get("/api/unipile/monitor",auth(),(_req,res)=>monitor
    ?res.json(monitor.snapshot()):res.status(503).json({error:"MONITOR_NOT_CONFIGURED"}));
  app.get("/api/archive/status",auth(),(_req,res)=>archive?res.json(archive.status()):res.status(503).json({error:"ARCHIVE_NOT_CONFIGURED"}));
  app.get("/api/archive/chats",auth(),(_req,res)=>archive?res.json(archive.store.chats()):res.status(503).json({error:"ARCHIVE_NOT_CONFIGURED"}));
  app.get("/api/archive/search",auth(),(req,res)=>{
    if(!archive)return res.status(503).json({error:"ARCHIVE_NOT_CONFIGURED"});
    const q=typeof req.query.q==="string"?req.query.q:"";
    if(q.length>200)return res.status(400).json({error:"QUERY_TOO_LONG"});
    res.json({...searchChats(archive.store.chats(),q),historyComplete:false,
      archiveState:archive.status().state});
  });
  app.get("/api/checks/status",auth(),(_req,res)=>checks?res.json(checks.status()):res.status(503).json({error:"CHECKS_NOT_CONFIGURED"}));
  app.get("/api/checks/report",auth(),(req,res)=>{
    const hours=Number(req.query.hours??24);
    if(!Number.isFinite(hours)||hours<1||hours>168)return res.status(400).json({error:"INVALID_REPORT_WINDOW"});
    return checks?res.json(checks.report(hours)):res.status(503).json({error:"CHECKS_NOT_CONFIGURED"});
  });
  app.post("/api/archive/lookup-chat",auth(),rateLimit({windowMs:60_000,limit:5,keyGenerator:()=>"archive-lookup",
    message:{error:"LOOKUP_LIMIT"}}),wrap(async(req,res)=>{
    if(!archive)return res.status(503).json({error:"ARCHIVE_NOT_CONFIGURED"});
    const parsed=z.object({providerId:z.string().regex(/^-?[1-9][0-9]{0,19}$/),
      displayName:z.string().trim().min(1).max(200).optional()}).strict().safeParse(req.body);
    if(!parsed.success)return res.status(400).json({error:"INVALID_PROVIDER_CHAT_ID"});
    try{return res.json({chat:await archive.lookupChat(parsed.data.providerId,parsed.data.displayName)});}
    catch(e){
      const code=e instanceof Error?e.message:"";
      const safe=/^HTTP_\d{3}$/.test(code)||["CHAT_OUTSIDE_ARCHIVE_SCOPE","PROVIDER_CHAT_MISMATCH",
        "ARCHIVE_NOT_CONFIGURED","INVALID_RESPONSE","RESPONSE_TOO_LARGE"].includes(code)?code:"PROVIDER_LOOKUP_FAILED";
      return res.status(code==="HTTP_404"?404:502).json({error:safe});
    }
  }));
  app.get("/api/archive/messages",auth(),(req,res)=>{
    if(!archive)return res.status(503).json({error:"ARCHIVE_NOT_CONFIGURED"});
    const chatId=typeof req.query.chatId==="string"?req.query.chatId:undefined;
    try{
      if(req.query.messageId!==undefined){
        if(!chatId||typeof req.query.messageId!=="string"||chatId.length>200||req.query.messageId.length>200)
          return res.status(400).json({error:"INVALID_ARCHIVE_QUERY"});
        const m=archive.store.message(chatId,req.query.messageId);
        return res.json({items:m?[m]:[],nextCursor:null,sync:archive.store.freshness(chatId)});
      }
      return res.json({...archive.store.messages(chatId,typeof req.query.cursor==="string"?req.query.cursor:undefined),
        ...(chatId?{sync:archive.store.freshness(chatId)}:{historyComplete:false})});
    }
    catch{return res.status(400).json({error:"INVALID_ARCHIVE_QUERY"});}
  });
  app.get("/api/archive/attachment",auth(),wrap(async(req,res)=>{
    if(!archive)return res.status(503).json({error:"ARCHIVE_NOT_CONFIGURED"});
    const q=(k:string)=>typeof req.query[k]==="string"?req.query[k] as string:"";
    try{
      const f=await archive.attachment(q("chatId"),q("messageId"),q("attachmentId"));
      const name=(f.fileName||`attachment-${q("attachmentId")}`).replace(/[\r\n"]/g,"_");
      res.setHeader("Content-Type",f.mime);res.setHeader("X-Content-Type-Options","nosniff");
      res.setHeader("Content-Disposition",`attachment; filename="${name.replace(/[^\x20-\x7e]/g,"_")}"; filename*=UTF-8''${encodeURIComponent(name)}`);
      res.setHeader("X-Provider-Content-Type",f.providerType||"none");
      return res.send(f.data);
    }catch(e:any){return res.status(e?.status||502).json({error:e?.status?e.message:"ATTACHMENT_UNAVAILABLE"});}
  }));
  // Upload one file for a later draft. Upload alone never sends anything.
  app.post("/api/uploads",auth(),express.raw({type:"application/octet-stream",limit:MAX_UPLOAD_BYTES,inflate:false}),(req,res)=>{
    if(!uploads||!telegram.supportsAttachments)return res.status(503).json({error:"ATTACHMENTS_UNSUPPORTED"});
    let name="";try{name=decodeURIComponent(String(req.headers["x-file-name"]||""));}catch{return res.status(400).json({error:"INVALID_FILE_NAME"});}
    const mime=String(req.headers["x-file-type"]||"").toLowerCase();
    try{return res.status(201).json(uploads.put(name,mime,Buffer.isBuffer(req.body)?req.body:Buffer.alloc(0)));}
    catch(e){return res.status(e instanceof UploadError?e.status:500).json({error:e instanceof UploadError?e.code:"INTERNAL_ERROR"});}
  });
  app.get("/api/status",auth(true),(_req,res)=>res.json({
    state:telegram.state,connection:telegram.connection,me:telegram.me,
    transport:telegram instanceof UnipileSender?"unipile":"tdlib",
    sendingEnabled:env.SENDING_ENABLED==="true",assistantSendingEnabled:env.ASSISTANT_SENDING_ENABLED==="true",
    selfOnly:env.SELF_ONLY!=="false",busy,
  }));
  app.get("/api/access",auth(),(_req,res)=>res.json({
    role:res.locals.role,canRead:true,canCreateDrafts:true,
    directSendEnabled:env.ASSISTANT_SENDING_ENABLED==="true"&&env.SENDING_ENABLED==="true",
    canDispatch:res.locals.role==="assistant"&&env.ASSISTANT_SENDING_ENABLED==="true"&&env.SENDING_ENABLED==="true",
    requiresExplicitUserInstruction:true,telegramReady:!!telegram.me,canVerifySent:typeof telegram.verifySent==="function",
    canSendAttachments:!!uploads&&!!telegram.supportsAttachments,
    dailySendLimit,
    attachmentLimits:{maxFiles:MAX_ATTACHMENTS,maxBytesPerFile:MAX_UPLOAD_BYTES,maxCaption:MAX_CAPTION},
  }));
  app.get("/api/recipients",auth(),(_req,res)=>res.json(telegram instanceof UnipileSender?telegram.recipients():[]));
  app.post("/api/telegram/auth",auth(true),rateLimit({windowMs:60_000,limit:5,keyGenerator:()=>"telegram-auth",message:{error:"AUTH_RATE_LIMIT"}}),
    wrap(async(req,res)=>{
      const body=z.object({value:z.string().min(1).max(512)}).strict().parse(req.body);
      await telegram.authenticate(body.value);res.json({ok:true});
    }));
  app.get("/api/drafts",auth(true),(_req,res)=>res.json(store.list()));
  app.post("/api/drafts",auth(),wrap(async(req,res)=>{
    const body=newDraftSchema.parse(req.body), hash=digest({recipient:body.recipient,text:body.text,attachments:body.attachments,...(body.asDocument?{asDocument:true}:{})});
    const prior=store.existing(body.idempotencyKey,hash);
    if(prior)return res.json(prior);
    const count=store.sqlite.prepare("SELECT COUNT(*) AS n FROM drafts WHERE state='pending' AND expires_at>?").get(Date.now()) as any;
    if(count.n>=50)return res.status(429).json({error:"PENDING_LIMIT"});
    if(!telegram.me)return res.status(409).json({error:"TELEGRAM_NOT_READY"});
    let attachments;
    if(body.attachments){
      if(!uploads||!telegram.supportsAttachments)return res.status(409).json({error:"ATTACHMENTS_UNSUPPORTED"});
      if(new Set(body.attachments).size!==body.attachments.length)return res.status(400).json({error:"INVALID_INPUT"});
      if(body.text.length>MAX_CAPTION)return res.status(400).json({error:"CAPTION_TOO_LONG"});
      try{attachments=body.attachments.map(id=>uploads.meta(id));}
      catch(e){return res.status(409).json({error:e instanceof UploadError?e.code:"ATTACHMENT_UNAVAILABLE"});}
    }
    if(body.asDocument&&!attachments)return res.status(400).json({error:"AS_DOCUMENT_REQUIRES_ATTACHMENTS"});
    const recipient=await telegram.resolve(body.recipient);
    res.status(201).json(store.create({sender:telegram.me,recipient,text:body.text,...(attachments?{attachments}:{}),
      ...(body.asDocument?{asDocument:true as const}:{})},body.idempotencyKey,hash));
  }));
  app.get("/api/drafts/:id",auth(),(req,res)=>{
    const d=store.get(String(req.params.id));if(!d)return res.status(404).json({error:"NOT_FOUND"});res.json(d);
  });
  app.post("/api/drafts/:id/verify",auth(),wrap(async(req,res)=>{
    z.object({}).strict().parse(req.body);
    const d=store.get(String(req.params.id));
    if(!d)return res.status(404).json({error:"NOT_FOUND"});
    if(d.state==="sent")return res.json(d);
    if(d.state!=="unknown"||!d.messageId||d.recipient.transport!=="unipile")
      return res.status(409).json({error:"VERIFICATION_NOT_READY"});
    if(!telegram.verifySent)return res.status(409).json({error:"VERIFICATION_UNAVAILABLE"});
    if(verifying.has(d.id))return res.status(409).json({error:"VERIFICATION_IN_PROGRESS"});
    verifying.add(d.id);
    try{
      const mid=await telegram.verifySent(d.recipient,d.text,d.messageId,d.sender.id,d.attachments?.length||0);
      if(mid!==d.messageId)throw new TelegramError("VERIFICATION_MISMATCH");
      const current=store.get(d.id);
      if(current?.state==="unknown"&&current.messageId===d.messageId)store.set(d.id,"sent",null,mid);
    }catch(e){
      const current=store.get(d.id);
      if(current?.state==="unknown"&&current.messageId===d.messageId)
        store.set(d.id,"unknown",e instanceof TelegramError?e.code:"VERIFICATION_UNAVAILABLE",d.messageId);
    }finally{verifying.delete(d.id);}
    return res.json(store.get(d.id));
  }));
  app.post("/api/drafts/:id/dispatch",auth(),wrap(async(req,res)=>{
    if(res.locals.role!=="assistant")return res.status(403).json({error:"ASSISTANT_KEY_REQUIRED"});
    if(env.ASSISTANT_SENDING_ENABLED!=="true")return res.status(403).json({error:"ASSISTANT_SENDING_DISABLED"});
    if(env.SENDING_ENABLED!=="true")return res.status(403).json({error:"SENDING_DISABLED"});
    const b=dispatchSchema.parse(req.body),d=store.get(String(req.params.id));
    if(!d)return res.status(404).json({error:"NOT_FOUND"});
    if(d.recipient.transport!=="unipile")return res.status(409).json({error:"DIRECT_SEND_UNSUPPORTED"});
    const files=(d.attachments||[]).map(a=>a.sha256), confirmed=b.attachmentsSha256||[];
    if(b.digest!==d.digest||b.recipientId!==d.recipient.unipileChatId||b.text!==d.text||
      files.length!==confirmed.length||files.some((h,i)=>h!==confirmed[i]))
      return res.status(403).json({error:"EXACT_INSTRUCTION_REQUIRED"});
    const used=store.sqlite.prepare("SELECT draft_id FROM audit WHERE action=? LIMIT 1")
      .get("assistant_dispatch:"+b.userRequestId) as {draft_id:string}|undefined;
    if(used&&used.draft_id!==d.id)return res.status(409).json({error:"USER_REQUEST_ALREADY_USED",existingDraftId:used.draft_id});
    // Never revive expired/failed/unknown/sending/sent drafts on a repeated call.
    if(d.state!=="pending")return res.json(d);
    return performSend(d,res,()=>store.audit("assistant_dispatch:"+b.userRequestId,d.id,"sending"));
  }));
  app.post("/api/drafts/:id/review",auth(true),(req,res)=>{
    const d=store.get(String(req.params.id));if(!d)return res.status(404).json({error:"NOT_FOUND"});
    for(const [k,v] of reviews)if(v.until<Date.now())reviews.delete(k);
    if(reviews.size>=100)return res.status(429).json({error:"REVIEW_LIMIT"});
    const reviewToken=randomBytes(32).toString("hex");
    reviews.set(reviewToken,{draftId:d.id,digest:d.digest,until:Date.now()+5*60_000,session:res.locals.session});
    res.json({...d,reviewToken});
  });
  app.post("/api/drafts/:id/cancel",auth(true),(req,res)=>{
    const d=store.get(String(req.params.id));if(!d)return res.status(404).json({error:"NOT_FOUND"});
    if(d.state!=="pending")return res.status(409).json({error:"NOT_PENDING"});
    store.set(d.id,"cancelled");res.json(store.get(d.id));
  });
  app.post("/api/drafts/:id/send",auth(true),wrap(async(req,res)=>{
    const b=z.object({reviewToken:z.string(),digest:z.string(),confirmed:z.literal(true),
      confirmedRecipient:z.string().optional(),confirmedText:z.string().optional()}).strict().parse(req.body);
    const review=reviews.get(b.reviewToken), d=store.get(String(req.params.id));
    if(!d || !review || review.session!==res.locals.session || review.draftId!==d.id ||
      review.digest!==b.digest || b.digest!==d.digest || review.until<Date.now())
      return res.status(403).json({error:"REVIEW_REQUIRED"});
    // The owner panel does not display files yet, so file drafts go only through explicit Computer dispatch.
    if(d.attachments?.length)return res.status(409).json({error:"ATTACHMENTS_REQUIRE_DISPATCH"});
    if(d.recipient.transport==="unipile"&&(b.confirmedRecipient!==d.recipient.unipileChatId||b.confirmedText!==d.text))
      return res.status(403).json({error:"EXACT_CONFIRMATION_REQUIRED"});
    return performSend(d,res,()=>reviews.delete(b.reviewToken));
  }));
  setupBitrix(app,env,auth());
  app.use("/api",(_req,res)=>res.status(404).json({error:"NOT_FOUND"}));
  app.use((err:any,_req:Request,res:Response,_next:NextFunction)=>{
    const status=err instanceof z.ZodError?400:err instanceof TelegramError?409:err.status||500;
    const error=err instanceof z.ZodError?"INVALID_INPUT":err instanceof TelegramError?err.code:
      err.message==="IDEMPOTENCY_CONFLICT"?"IDEMPOTENCY_CONFLICT":err.type==="entity.too.large"?"FILE_TOO_LARGE":"INTERNAL_ERROR";
    // Never log request bodies, raw Telegram exceptions, secrets or text.
    res.status(status).json({error});
  });
}
export async function registerRoutes(server:Server,app:Express){
  const env=process.env, dir=resolve(env.DATA_DIR||"/var/data");
  if(env.RENDER && (env.DEMO_MODE || env.ALLOW_LOCAL_HTTP))throw Error("Unsafe mode on Render");
  if(!env.TDLIB_DATABASE_KEY || env.TDLIB_DATABASE_KEY.length<32)throw Error("TDLIB_DATABASE_KEY required");
  if(!env.DATA_KEY)throw Error("DATA_KEY required");
  mkdirSync(dir,{recursive:true,mode:0o700});process.umask(0o077);
  const store=new Store(`${dir}/outbox.sqlite`,env.DATA_KEY);
  const prune=()=>{try{store.prunePayloads(Number(env.ARCHIVE_RETENTION_DAYS||90));}catch{console.error("OUTBOX_RETENTION_CHECK_FAILED");}};
  prune();const retentionTimer=setInterval(prune,3600000);retentionTimer.unref();
  const monitor=new UnipileMonitor({...monitorConfig(env),dataDir:dir});
  const archive=new ArchiveWorker({...env,DATA_DIR:dir},store);
  const telegram=env.TELEGRAM_TRANSPORT==="unipile"?new UnipileSender(env,archive.store):new TdTelegram(env,dir);
  const uploads=new UploadStore(`${dir}/uploads`,store.key);
  const checks=env.ARCHIVE_SYNC_ENABLED==="true"?new ScheduledChecks(archive,store,{...env,DATA_DIR:dir}):undefined;
  const uploadPrune=setInterval(()=>{try{uploads.prune();}catch{console.error("UPLOAD_PRUNE_FAILED");}},300000);uploadPrune.unref();
  setupRoutes(app,store,telegram,env,monitor,archive,uploads,checks);
  setupMcp(app,env,loopbackApi(env),loopbackBinary(env),loopbackUpload(env));
  server.once("listening",()=>checks?.start());
  monitor.start();
  archive.start();
  if(telegram instanceof UnipileSender)void telegram.start();
  const shutdown=async()=>{clearInterval(retentionTimer);clearInterval(uploadPrune);await checks?.stop();
    server.close();monitor.stop();archive.stop();await telegram.close();store.close();process.exit(0);};
  process.once("SIGTERM",()=>void shutdown());process.once("SIGINT",()=>void shutdown());
  return server;
}
