import { useState, useRef, useEffect } from "react";
import { Router } from "wouter";
import { useHashLocation } from "wouter/use-hash-location";
import { useForm } from "react-hook-form";
import { Form } from "@/components/ui/form";
import { QueryClientProvider,useQuery } from "@tanstack/react-query";
import { ShieldCheck, ArrowUpRight, LockKeyhole, Check, X, FileText } from "lucide-react";
import { apiRequest,queryClient,setToken,preview } from "@/lib/queryClient";
import type { DraftView } from "@shared/schema";
import { UnipileStatus } from "./UnipileStatus";
import {ArchiveView} from "./ArchiveView";

const labels:Record<string,string>={pending:"Ждёт подтверждения",sent:"Отправлено",cancelled:"Отменено",expired:"Срок истёк",sending:"Отправляется",unknown:"Результат неизвестен",failed:"Не отправлено",purged:"Удалено по сроку хранения"};
const errors:Record<string,string>={LOGIN_FAILED:"Ключ не подошёл. Проверьте ADMIN_SECRET.",LOGIN_LIMIT:"Слишком много попыток. Подождите 15 минут.",
  SELECT_KNOWN_CHAT:"Выберите существующий чат из списка.",SELF_CHAT_NOT_AVAILABLE:"«Избранное» пока не найдено среди доступных переписок.",
  RECIPIENT_CHANGED:"Данные адресата изменились. Создайте новый черновик и проверьте получателя заново.",
  RECIPIENT_ID_UNVERIFIED:"Не удалось однозначно проверить ID адресата. Отправка заблокирована.",
  RECIPIENT_NAME_UNVERIFIED:"Не удалось проверить имя адресата. Отправка заблокирована.",
  CHAT_READ_ONLY:"В этот чат сейчас нельзя отправлять сообщения.",READ_CHECK_FAILED:"Не удалось проверить аккаунт или чат. Сообщение не отправлялось.",
  EXACT_CONFIRMATION_REQUIRED:"Получатель или текст не совпали с подтверждённым черновиком. Откройте проверку заново.",
  TELEGRAM_NOT_READY:"Сначала подключите Telegram.",RECIPIENT_UNAVAILABLE:"Не удалось найти доступный личный чат.",
  PRIVATE_CHATS_ONLY:"В пилоте поддерживаются только личные чаты.",REGULAR_USERS_ONLY:"Адресат должен быть пользователем, не ботом.",
  RECIPIENT_FORMAT:"Укажите self, @username или числовой ID известного чата.",
  AUTH_VALUE_REJECTED:"Telegram отклонил значение. Проверьте код или пароль.",AUTH_STATE_UNSUPPORTED:"Этот этап входа пока не поддерживается. Нужна проверка настройки.",
  SELF_ONLY:"Пилот разрешает отправку только в «Избранное».",SENDING_DISABLED:"Отправка выключена в настройках сервера.",
  REVIEW_REQUIRED:"Подтверждение устарело. Откройте проверку сообщения заново.",NOT_PENDING:"Этот черновик уже обработан или устарел.",
  INVALID_INPUT:"Проверьте поля: сообщение должно содержать от 1 до 4000 символов.",DAILY_LIMIT:"Достигнут дневной лимит.",
  UNAUTHORIZED:"Сессия завершена. Выйдите и войдите снова.",ADMIN_REQUIRED:"Требуется действующая сессия владельца.",
  SEND_IN_PROGRESS:"Дождитесь завершения предыдущей отправки.",NETWORK_ERROR:"Нет связи с сервисом. Попробуйте обновить статус."};
const describe=(e:any)=>errors[e.message]||"Операция не выполнена. Обновите статус; не повторяйте отправку автоматически.";
type Review=DraftView & {reviewToken:string};
function Screen(){
  const [logged,setLogged]=useState(false),[tab,setTab]=useState("outbox"),[notice,setNotice]=useState("");
  const [busy,setBusy]=useState(false),[review,setReview]=useState<Review|null>(null),[checked,setChecked]=useState(false);
  const dlg=useRef<HTMLDialogElement>(null);
  const login=useForm({defaultValues:{secret:""}}), compose=useForm({defaultValues:{recipient:"self",text:""}});
  const auth=useForm({defaultValues:{value:""}});
  const status=useQuery<any>({queryKey:["/api/status"],enabled:logged,refetchInterval:logged?5000:false});
  const list=useQuery<DraftView[]>({queryKey:["/api/drafts"],enabled:logged,refetchInterval:logged?5000:false});
  const recipients=useQuery<any[]>({queryKey:["/api/recipients"],enabled:logged&&status.data?.transport==="unipile"});
  useEffect(()=>{if(!preview&&status.data?.transport==="unipile"&&compose.getValues("recipient")==="self")
    compose.setValue("recipient","");},[status.data?.transport]);
  const refresh=()=>{queryClient.invalidateQueries();};
  async function action(fn:()=>Promise<void>){setBusy(true);setNotice("");try{await fn();}catch(e){setNotice(describe(e));}finally{setBusy(false);}}
  useEffect(()=>{if(review&&!dlg.current?.open)dlg.current?.showModal();if(!review)dlg.current?.close();},[review]);
  const s=status.data, ready=s?.state==="authorizationStateReady"&&s.me;
  const authSteps:Record<string,[string,string,string]>={
    authorizationStateWaitPhoneNumber:["Номер Telegram","tel","Укажите номер с кодом страны."],
    authorizationStateWaitCode:["Код входа","password","Введите код, который прислал Telegram."],
    authorizationStateWaitPassword:["Пароль двухэтапной проверки","password","Пароль передаётся Telegram и не сохраняется в журнале."],
    authorizationStateWaitEmailAddress:["Email для входа","email","Telegram запросил подтверждение по электронной почте."],
    authorizationStateWaitEmailCode:["Код из письма","password","Введите код подтверждения email."],
  };
  const astep=authSteps[s?.state];
  const openReview=async(id:string)=>{setChecked(false);setReview(await (await apiRequest("POST",`/api/drafts/${id}/review`,{})).json());};
  return <><a className="skip" href="#main">К содержимому</a>
    {preview&&<div className="demo-banner" data-testid="preview-banner">ДЕМОНСТРАЦИЯ · Без подключения к Telegram. Настоящие коды и пароли здесь не вводите.</div>}
    <header><div className="brand">Personal Assistant <span>Личный аккаунт</span></div><div className="header-right"><ShieldCheck size={18}/><span>Контроль отправки</span>
      {logged&&<button className="quiet" data-testid="logout" onClick={()=>action(async()=>{await apiRequest("POST","/api/logout",{});setToken("");queryClient.clear();setLogged(false);setReview(null);})}>Выйти</button>}</div></header>
    <main id="main">
    {!logged?<section className="login">
      <LockKeyhole size={26}/><h1>Панель владельца</h1><p>Неофициальный клиент Telegram: настройки, история и ручная отправка. При включённом доступе Computer достаточно прямого поручения с адресатом и текстом в чате с ассистентом; заходить сюда для каждой отправки не нужно.</p>
      {preview?<button data-testid="demo-enter" onClick={()=>action(async()=>{setToken("demo-session");setLogged(true);})}>Открыть демонстрацию <ArrowUpRight size={17}/></button>:
      <Form {...login}><form onSubmit={login.handleSubmit(v=>action(async()=>{const r=await(await apiRequest("POST","/api/login",v)).json();setToken(r.token);login.reset();setLogged(true);}))}>
        <label htmlFor="secret">Ключ владельца</label><input id="secret" data-testid="admin-secret" type="password" autoComplete="off" {...login.register("secret",{required:true})}/>
        <small>ADMIN_SECRET из защищённых настроек Render. Сессия действует 30 минут.</small>
        <button disabled={busy} data-testid="login-button">{busy?"Проверяем…":"Войти в панель"}</button>
      </form></Form>}
    </section>:<>
      <div className="page-heading"><div><p className="eyebrow">КОНТРОЛЬ ПЕРЕПИСКИ</p><h1>{tab==="outbox"?"Исходящие сообщения":tab==="monitor"?"Мониторинг Unipile":tab==="archive"?"Архив переписки":"Подключение Telegram"}</h1></div><button className="secondary" data-testid="refresh" onClick={refresh}>Обновить статус</button></div>
      <nav><button className={tab==="outbox"?"active":""} data-testid="tab-outbox" onClick={()=>setTab("outbox")}>Исходящие</button><button className={tab==="connection"?"active":""} data-testid="tab-connection" onClick={()=>setTab("connection")}>Подключение</button><button className={tab==="monitor"?"active":""} data-testid="tab-monitor" onClick={()=>setTab("monitor")}>Мониторинг</button><button className={tab==="archive"?"active":""} data-testid="tab-archive" onClick={()=>setTab("archive")}>Архив</button></nav>
      {(status.error||list.error)&&<p className="error" role="alert">{describe(status.error||list.error)}</p>}
      {!s?<div className="loading" aria-busy="true">Проверяем состояние сервиса…</div>:<>
        <section className="statusbar" data-testid="connection-status"><div><span className={`dot ${ready?"online":""}`}/><strong>{ready?s.me.name:"Канал отправки не подключён"}</strong><small>{ready?`ID ${s.me.id}${s.me.username?" · @"+s.me.username:""} · ${s.transport==="unipile"?"Unipile":"TDLib"}`:s.transport==="unipile"?"Проверяем подключение Unipile и разрешения ключей":"TDLib не авторизован; мониторинг Unipile работает отдельно"}</small></div>
          <span className="mode">{s.sendingEnabled?(s.selfOnly?"Пилот: только «Избранное»":"Отправка разрешена"):"Отправка выключена"}</span></section>
        {s.assistantSendingEnabled&&s.sendingEnabled&&<p className="note" data-testid="computer-sending">Computer отправляет по вашему прямому поручению, без подтверждения в панели. Если вы просите только подготовить текст, он остаётся черновиком. Ручная отправка ниже сохраняет отдельную проверку.</p>}
        {tab==="archive"?<ArchiveView/>:tab==="monitor"?<UnipileStatus/>:tab==="connection"?<section className="setup"><h2>{ready?"Аккаунт подключён":"Вход в ваш аккаунт"}</h2>
          {ready?<><p>Сообщения отправляются от аккаунта выше, не от бота. {s.assistantSendingEnabled?"Для Computer достаточно вашего прямого поручения с адресатом и текстом; дополнительная проверка в панели не нужна.":"В ручном режиме проверьте получателя и полный текст перед отправкой."}</p><p className="muted">Состояние соединения: {s.connection}. Для отключения сессии используйте Telegram → Настройки → Устройства.</p></>:
          astep?<Form {...auth}><form onSubmit={auth.handleSubmit(v=>action(async()=>{await apiRequest("POST","/api/telegram/auth",v);auth.reset();refresh();}))}>
            <label htmlFor="auth-value">{astep[0]}</label><input id="auth-value" data-testid="telegram-auth" type={astep[1]} autoComplete="off" {...auth.register("value",{required:true})}/><small>{astep[2]}</small>
            <button disabled={busy} data-testid="auth-submit">Продолжить</button></form></Form>:
          <><p>{s.transport==="unipile"?"Для отправки нужны активное подключение Unipile и отдельный ключ Messaging Write. Повторный вход в Telegram здесь не требуется.":s.state==="notConfigured"?"В Render ещё не заданы TELEGRAM_API_ID и TELEGRAM_API_HASH. Добавьте их в Environment и перезапустите сервис.":"Ожидается следующий этап Telegram. Если состояние не меняется, требуется проверка настройки."}</p><code>{s.state}</code></>}
          <div className="note"><ShieldCheck size={18}/><p>Номер, код и пароль не отправляются ИИ. Они обрабатываются только этим сервисом и Telegram.</p></div>
        </section>:<div className="workspace">
          <section className="compose"><h2>Новый черновик</h2><p className="muted">Ручной режим: сначала текст, затем проверка и подтверждение.</p>
            <Form {...compose}><form onSubmit={compose.handleSubmit(v=>action(async()=>{const d=await(await apiRequest("POST","/api/drafts",{...v,idempotencyKey:crypto.randomUUID()})).json();compose.reset({...v,text:""});refresh();await openReview(d.id);}))}>
              <label htmlFor="recipient">Получатель</label>
              {s.transport==="unipile"?<>
                <select id="recipient" data-testid="recipient" {...compose.register("recipient",{required:true})}>
                  {preview?<option value="self">Избранное · сообщение самому себе</option>:<option value="" disabled>Выберите адресата из списка</option>}
                  {recipients.data?.map(c=><option key={c.id} value={"chat:"+c.id}>{c.name||"Без названия"} · {c.kind==="group"?"группа":"личный"} · {c.id}</option>)}
                </select>
                <small>Только существующие личные чаты и группы. Точное имя и ID будут повторно проверены перед отправкой.</small>
                {compose.formState.errors.recipient&&<p className="error">Выберите адресата из списка.</p>}
                {recipients.isError&&<p className="error">Не удалось загрузить список адресатов.</p>}
              </>:<><input id="recipient" data-testid="recipient" {...compose.register("recipient",{required:true})}/><small>self = «Избранное»; также @username или ID известного личного чата.</small></>}
              <label htmlFor="text">Полный текст сообщения</label><textarea id="text" data-testid="message-text" rows={7} maxLength={4000} placeholder="Введите текст, который получатель увидит без изменений." {...compose.register("text",{required:true,validate:v=>!!v.trim()})}/>
              <small className="counter">{compose.watch("text").length} / 4000 · Без форматирования и вложений</small>
              <button disabled={busy||!ready} data-testid="create-draft">Перейти к проверке <ArrowUpRight size={17}/></button>
            </form></Form>
          </section>
          <section className="outbox"><div className="section-top"><h2>Последние черновики</h2><span>{list.data?.length||0}</span></div>
            {!list.data?.length?<div className="empty"><FileText size={25}/><h3>История исходящих</h3><p>Здесь появятся черновики и результаты отправки. Computer отправляет только по вашему поручению, не по входящим сообщениям.</p></div>:
            <div>{list.data.map(d=><article key={d.id} className="draft"><div className="draft-top"><strong>{d.recipient.name}</strong><span className={`state ${d.state}`} data-testid={`state-${d.id}`}>{labels[d.state]||d.state}</span></div>
              <p className="snippet">{d.text}</p><div className="draft-bottom"><small>{new Date(d.createdAt).toLocaleString("ru-RU")}</small>
                <button className="quiet" data-testid={`review-${d.id}`} onClick={()=>action(()=>openReview(d.id))}>Проверить</button></div></article>)}</div>}
          </section>
        </div>}
      </>}
      <footer>Текстовые сообщения в известные чаты · До 20 отправок за 24 часа · Без автоматического повтора</footer>
    </>}
    {notice&&<div className="error" role="alert" data-testid="error">{notice}</div>}
    </main>
    <dialog ref={dlg} onCancel={()=>setReview(null)} aria-labelledby="review-title">
      {review&&<><div className="dialog-top"><h2 id="review-title">Проверка перед отправкой</h2><button className="quiet icon" aria-label="Закрыть проверку" data-testid="close-review" onClick={()=>setReview(null)}><X size={20}/></button></div>
        <dl><dt>Отправитель</dt><dd>{review.sender.name} · ID {review.sender.id}</dd><dt>Получатель</dt><dd data-testid="review-recipient">{review.recipient.name} {review.recipient.username&&`· @${review.recipient.username}`}<small>{review.recipient.kind==="group"?"Группа · ":""}Telegram ID {review.recipient.chatId}{review.recipient.unipileChatId&&` · Unipile ID ${review.recipient.unipileChatId}`}</small></dd></dl>
        <div className="exact-text" data-testid="review-text">{review.text}</div>
        <p className="muted">{labels[review.state]} · Черновик до {new Date(review.expiresAt).toLocaleTimeString("ru-RU")}. Подтверждение действует 5 минут.</p>
        {review.state==="unknown"&&<p className="error">Проверьте чат в Telegram вручную. Повторная отправка здесь заблокирована.</p>}
        {review.state==="sent"&&<p className="success" data-testid="send-success"><Check size={18}/>{preview?"Симуляция завершена. В Telegram ничего не отправлено.":review.recipient.transport==="unipile"?"Unipile подтвердил отправку. Прочтение получателем не подтверждено.":"Telegram подтвердил отправку."}</p>}
        {review.reason&&<p className="muted">Код результата: {review.reason}</p>}
        {review.state==="pending"&&<>
          <label className="check"><input type="checkbox" data-testid="confirm-checkbox" checked={checked} onChange={e=>setChecked(e.target.checked)}/>Я проверил аккаунт, адресата и точный текст</label>
          {!s?.sendingEnabled&&<p className="muted">Отправка выключена: администратор должен разрешить её в настройках Render.</p>}
          <div className="actions"><button className="secondary" disabled={busy} data-testid="cancel-draft" onClick={()=>action(async()=>{await apiRequest("POST",`/api/drafts/${review.id}/cancel`,{});setReview(null);refresh();})}>Отменить черновик</button>
            <button disabled={!checked||busy||!s?.sendingEnabled} data-testid="send-draft" onClick={()=>action(async()=>{const d=await(await apiRequest("POST",`/api/drafts/${review.id}/send`,{reviewToken:review.reviewToken,digest:review.digest,confirmed:true,
              ...(review.recipient.transport==="unipile"?{confirmedRecipient:review.recipient.unipileChatId,confirmedText:review.text}:{})})).json();setReview({...d,reviewToken:""});refresh();})}>{busy?"Проверяем результат…":preview?"Смоделировать отправку":"Подтвердить и отправить"}</button></div>
        </>}
        {notice&&<p className="error" role="alert">{notice}</p>}
      </>}
    </dialog>
  </>;
}
export default function App(){return <QueryClientProvider client={queryClient}><Router hook={useHashLocation}><Screen/></Router></QueryClientProvider>;}
