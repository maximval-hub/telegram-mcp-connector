import {useState} from "react";
import {useQuery,useInfiniteQuery} from "@tanstack/react-query";
import {apiRequest} from "./lib/queryClient";
const date=(v:number|null)=>v?new Date(v).toLocaleString("ru-RU"):"Нет данных";
const labels:Record<string,string>={DISABLED:"Загрузка выключена",NOT_CONFIGURED:"Нужен ключ чтения сообщений",
  STARTING:"Ожидаем первый запуск",SYNCING:"Загрузка выполняется",READY_AVAILABLE_HISTORY:"Доступные сообщения сохранены",
  WAITING_PROVIDER_HISTORY:"Провайдер пока не вернул историю",ERROR:"Ошибка загрузки"};
export function ArchiveView(){
  const [chatId,setChatId]=useState("");
  const status=useQuery<any>({queryKey:["/api/archive/status"],refetchInterval:15000});
  const chats=useQuery<any[]>({queryKey:["/api/archive/chats"],refetchInterval:30000});
  const messages=useInfiniteQuery<{items:any[];nextCursor:string|null}>({queryKey:["archive-messages",chatId],
    initialPageParam:null as string|null,
    queryFn:async({pageParam})=>(await apiRequest("GET","/api/archive/messages?"+new URLSearchParams({
      ...(chatId?{chatId}:{}),...(pageParam?{cursor:String(pageParam)}:{})}))).json(),
    getNextPageParam:last=>last.nextCursor||undefined});
  const s=status.data,items=messages.data?.pages.flatMap(p=>p.items)||[];
  return <section className="setup archive-view">
    <h2>Личные чаты и группы</h2>
    <p className="muted">Каналы исключены. Вложения сохраняются как сведения о файле, без скачивания. Отправка из архива недоступна.</p>
    {status.isError?<p className="error">Не удалось проверить архив.</p>:!s?<p>Загружаем состояние…</p>:<>
      <p className="note" data-testid="archive-state"><strong>{labels[s.state]||s.state}</strong>{s.error?` · ${s.error}`:""}</p>
      <dl><dt>Первоначальная загрузка</dt><dd>{s.initialImportDays} дней</dd>
        <dt>Хранение нашей копии</dt><dd>{s.retentionDays} дней от даты сообщения</dd>
        <dt>Сохранено сообщений</dt><dd data-testid="archive-count">{s.messages}</dd>
        <dt>Личные / группы</dt><dd>{s.privateChats} / {s.groupChats}</dd>
        <dt>Последний цикл</dt><dd>{date(s.lastCheck)}</dd></dl>
      <p className="note">Полнота истории за 30 дней пока не подтверждена провайдером. Здесь показаны только фактически полученные данные; пустой ответ не означает отсутствия переписки.</p>
    </>}
    <label>Переписка<select data-testid="archive-chat" value={chatId} onChange={e=>setChatId(e.target.value)}>
      <option value="">Все сохранённые переписки</option>{chats.data?.map(c=><option key={c.id} value={c.id}>{c.name||"Без названия"} · {c.kind==="group"?"группа":"личный чат"}</option>)}
    </select></label>
    {chats.isError&&<p className="error">Не удалось загрузить список переписок.</p>}
    {messages.isError?<p className="error">Не удалось прочитать сообщения.</p>:messages.isPending?<p>Загружаем сообщения…</p>:
      !items.length?<p className="muted" data-testid="archive-empty">Сохранённых сообщений пока нет.</p>:
      <ul className="archive-messages">{items.map(m=><li key={`${m.chatId}-${m.id}`}>
        <div className="muted">{chats.data?.find(c=>c.id===m.chatId)?.name||"Переписка"} · {date(m.timestamp)} · {m.outgoing?"Исходящее":"Входящее"}</div>
        <p className="exact-text">{m.text||"(Без текста)"}</p>
        {!!m.attachments?.length&&<small>Вложений: {m.attachments.length}. Файлы не загружались.</small>}
      </li>)}</ul>}
    {messages.hasNextPage&&<button className="secondary" disabled={messages.isFetchingNextPage} onClick={()=>messages.fetchNextPage()}>Ещё 50 сообщений</button>}
  </section>;
}
