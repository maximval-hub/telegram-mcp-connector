import * as tdl from "tdl";
import { getTdjson } from "prebuilt-tdlib";
import type { Identity, Recipient } from "../shared/schema";

export type OutgoingFile = { name: string; mime: string; data: Buffer; document?: boolean };
export interface Telegram {
  state: string; connection: string; me?: Identity;
  authenticate(value: string): Promise<void>;
  resolve(value: string): Promise<Recipient>;
  supportsAttachments?: boolean;
  send(recipient: Recipient, text: string, onPending: (id: string)=>void, files?: OutgoingFile[]): Promise<string>;
  verifySent?(recipient:Recipient,text:string,messageId:string,senderId:number,attachmentCount?:number):Promise<string>;
  close(): Promise<void>;
}
export class TelegramError extends Error {
  constructor(public code: string, public definite = false) { super(code); }
}
// Only stable error classes, never server-provided messages containing personal data.
function safeCode(e: any) {
  if (e?.code === 429) return "TELEGRAM_RATE_LIMIT";
  return "TELEGRAM_REJECTED";
}
export class TdTelegram implements Telegram {
  state = "notConfigured"; connection = "disconnected"; me?: Identity;
  private client?: ReturnType<typeof tdl.createClient>;
  private results = new Map<string, {ok:boolean; id?:string}>();
  private pending = new Map<string, {resolve:(v:string)=>void; reject:(e:Error)=>void}>();
  constructor(env: NodeJS.ProcessEnv, dataDir: string) {
    if (!env.TELEGRAM_API_ID || !env.TELEGRAM_API_HASH) return;
    tdl.configure({tdjson:getTdjson(),verbosityLevel:0});
    this.state = "starting";
    this.client = tdl.createClient({
      apiId:Number(env.TELEGRAM_API_ID),apiHash:env.TELEGRAM_API_HASH,
      databaseDirectory:`${dataDir}/tdlib`,filesDirectory:`${dataDir}/files`,
      databaseEncryptionKey: env.TDLIB_DATABASE_KEY!,
      tdlibParameters:{use_message_database:false,use_secret_chats:false,
        use_file_database:false,use_chat_info_database:true,
        system_language_code:"ru",device_model:"Personal Assistant on Render",application_version:"1.0.0"},
    });
    this.client.on("error",()=>{this.connection="error";});
    this.client.on("update",(u:any)=>{
      if(u._==="updateConnectionState") this.connection=u.state._;
      if(u._==="updateAuthorizationState"){
        this.state=u.authorization_state._;
        if(this.state==="authorizationStateReady"){
          void this.client!.invoke({_: "getMe"}).then((m:any)=>{
            this.me={id:m.id,name:[m.first_name,m.last_name].filter(Boolean).join(" "),
              username:m.usernames?.active_usernames?.[0] || ""};
          }).catch(()=>{this.connection="identityError";});
        } else this.me=undefined;
      }
      if(u._==="updateMessageSendSucceeded" || u._==="updateMessageSendFailed"){
        const key=`${u.message.chat_id}:${u.old_message_id}`;
        const result={ok:u._==="updateMessageSendSucceeded",id:String(u.message.id)};
        this.results.set(key,result);
        if(this.results.size>500) this.results.delete(this.results.keys().next().value!);
        const p=this.pending.get(key);
        if(p){this.pending.delete(key);result.ok?p.resolve(result.id):p.reject(new TelegramError("SEND_FAILED",true));}
      }
    });
  }
  async authenticate(value:string) {
    const methods:Record<string,any> = {
      authorizationStateWaitPhoneNumber:{_:"setAuthenticationPhoneNumber",phone_number:value},
      authorizationStateWaitCode:{_:"checkAuthenticationCode",code:value},
      authorizationStateWaitPassword:{_:"checkAuthenticationPassword",password:value},
      authorizationStateWaitEmailAddress:{_:"setAuthenticationEmailAddress",email_address:value},
      authorizationStateWaitEmailCode:{_:"checkAuthenticationEmailCode",code:{_:"emailAddressAuthenticationCode",code:value}},
    };
    const query=methods[this.state];
    if(!this.client || !query) throw new TelegramError("AUTH_STATE_UNSUPPORTED",true);
    try { await this.client.invoke(query); } catch { throw new TelegramError("AUTH_VALUE_REJECTED",true); }
  }
  async resolve(value:string):Promise<Recipient> {
    if(!this.me || !this.client) throw new TelegramError("TELEGRAM_NOT_READY",true);
    try {
      let chat:any;
      if(value==="self") chat=await this.client.invoke({_:"createPrivateChat",user_id:this.me.id,force:false});
      else if(/^@[A-Za-z0-9_]{5,32}$/.test(value)) chat=await this.client.invoke({_:"searchPublicChat",username:value.slice(1)});
      else if(/^-?\d+$/.test(value) && Number.isSafeInteger(Number(value))) chat=await this.client.invoke({_:"getChat",chat_id:Number(value)});
      else throw new TelegramError("RECIPIENT_FORMAT",true);
      if(chat.type._!=="chatTypePrivate") throw new TelegramError("PRIVATE_CHATS_ONLY",true);
      const user:any=await this.client.invoke({_:"getUser",user_id:chat.type.user_id});
      if(user.type._!=="userTypeRegular") throw new TelegramError("REGULAR_USERS_ONLY",true);
      return {chatId:chat.id,userId:user.id,name:chat.title,username:user.usernames?.active_usernames?.[0]||""};
    } catch(e) { if(e instanceof TelegramError)throw e;throw new TelegramError("RECIPIENT_UNAVAILABLE",true); }
  }
  async send(recipient:Recipient,text:string,onPending:(id:string)=>void,files?:OutgoingFile[]):Promise<string> {
    if(files?.length) throw new TelegramError("ATTACHMENTS_UNSUPPORTED",true);
    if(!this.me || !this.client) throw new TelegramError("TELEGRAM_NOT_READY",true);
    let message:any;
    try {
      message=await this.client.invoke({
        _:"sendMessage",chat_id:recipient.chatId,
        options:{_:"messageSendOptions",paid_message_star_count:0},
        input_message_content:{_:"inputMessageText",text:{_:"formattedText",text,entities:[]},
          link_preview_options:{_:"linkPreviewOptions",is_disabled:true},clear_draft:false},
      });
    } catch(e:any) {
      throw new TelegramError(safeCode(e),typeof e?.code==="number");
    }
    onPending(String(message.id));
    if(!message.sending_state)return String(message.id);
    if(message.sending_state._==="messageSendingStateFailed")throw new TelegramError("SEND_FAILED",true);
    const key=`${recipient.chatId}:${message.id}`, early=this.results.get(key);
    if(early){if(early.ok)return early.id!;throw new TelegramError("SEND_FAILED",true);}
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(key);reject(new TelegramError("RESULT_UNKNOWN"));},45_000);
      this.pending.set(key,{resolve:v=>{clearTimeout(timer);resolve(v);},
        reject:e=>{clearTimeout(timer);reject(e);}});
    });
  }
  async close(){ await this.client?.close(); }
}
