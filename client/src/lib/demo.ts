// Browser-only, isolated simulation. This module never calls Telegram or any backend.
let items:any[]=[];
const me={id:1000001,name:"Демо-аккаунт",username:"demo_account",transport:"unipile",accountId:"demo"};
const recipients=[
  {id:"demo-private",name:"Тестовый адресат",kind:"private"},
  {id:"demo-group",name:"Тестовая группа",kind:"group"},
];
export async function demoRequest(method:string,path:string,data:any={}):Promise<Response>{
  const reply=(v:any,status=200)=>new Response(JSON.stringify(v),{status,headers:{"Content-Type":"application/json"}});
  if(path==="/api/login")return reply({token:"demo-session"});
  if(path==="/api/logout")return reply({ok:true});
  if(path==="/api/status")return reply({state:"authorizationStateReady",connection:"Демонстрация",me,transport:"unipile",sendingEnabled:true,assistantSendingEnabled:true,selfOnly:false,busy:false});
  if(path==="/api/recipients")return reply(recipients);
  if(path==="/api/unipile/monitor")return reply({state:"DISABLED",checkedAt:null,lastHealthyAt:null,
    checkError:null,pollSeconds:60,events:[],autoRestart:false,readOnly:true});
  if(path==="/api/archive/status")return reply({state:"DISABLED",initialImportDays:30,retentionDays:90,messages:0,
    privateChats:0,groupChats:0,lastCheck:null,sourceHistoryComplete:false});
  if(path==="/api/archive/chats")return reply([]);
  if(path.startsWith("/api/archive/messages"))return reply({items:[],nextCursor:null});
  if(path==="/api/drafts"&&method==="GET")return reply(items);
  if(path==="/api/drafts"&&method==="POST"){
    if(!data.text?.trim() || data.text.length>4000)return reply({error:"INVALID_INPUT"},400);
    const target=data.recipient==="self"?{id:"demo-self",name:"Избранное",kind:"private"}:recipients.find(r=>"chat:"+r.id===data.recipient);
    if(!target)return reply({error:"SELECT_KNOWN_CHAT"},403);
    const d={id:crypto.randomUUID(),digest:crypto.randomUUID(),state:"pending",createdAt:Date.now(),
      expiresAt:Date.now()+900000,sender:me,recipient:{chatId:target.kind==="group"?-1000003:target.id==="demo-self"?1000001:1000002,
        userId:target.kind==="group"?0:target.id==="demo-self"?1000001:1000002,name:target.name,username:"",
        transport:"unipile",accountId:"demo",unipileChatId:target.id,kind:target.kind},text:data.text};
    items=[d,...items];return reply(d,201);
  }
  const m=path.match(/^\/api\/drafts\/([^/]+)(?:\/(review|send|cancel))?$/);
  const d=items.find(x=>x.id===m?.[1]);
  if(!d)return reply({error:"NOT_FOUND"},404);
  if(m?.[2]==="review")return reply({...d,reviewToken:"demo-review"});
  if(m?.[2]==="send"){
    if(d.state!=="pending")return reply({error:"NOT_PENDING"},409);
    if(data.confirmed!==true||data.confirmedRecipient!==d.recipient.unipileChatId||data.confirmedText!==d.text||data.digest!==d.digest)
      return reply({error:"EXACT_CONFIRMATION_REQUIRED"},403);
    d.state="sent";d.messageId="demo-not-a-telegram-message";
  }
  if(m?.[2]==="cancel")d.state="cancelled";
  return reply(d);
}
