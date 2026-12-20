import {useQuery} from "@tanstack/react-query";
type Snapshot={state:string;checkedAt:number|null;lastHealthyAt:number|null;checkError:string|null;
  pollSeconds:number;events:{at:number;state:string;checkError:string|null}[]};
const labels:Record<string,string>={RUNNING:"Подключение работает",STOPPED:"Подключение остановлено",
  ERROR:"Ошибка подключения",CREDENTIALS:"Нужно обновить авторизацию Telegram",PERMISSIONS:"Не хватает разрешений",
  CONNECTING:"Подключение устанавливается",CHECK_FAILED:"Не удалось проверить Unipile",STALE:"Данные устарели",
  STARTING:"Ожидаем первую проверку",DISABLED:"Мониторинг выключен",NOT_CONFIGURED:"Нужны настройки и ключ Unipile",
  CONFIG_ERROR:"Некорректные настройки Unipile"};
const date=(v:number|null)=>v?new Date(v).toLocaleString("ru-RU"):"Ещё не выполнялась";
export function UnipileStatus(){
  const query=useQuery<Snapshot>({queryKey:["/api/unipile/monitor"],refetchInterval:10000});
  const s=query.data;
  return <section className="setup monitor" data-testid="unipile-monitor">
    <h2>Состояние Unipile</h2>
    <p className="muted">Только состояние подключения. Монитор не читает переписку, не отправляет сообщения и не выполняет Restart.</p>
    {query.isError?<p className="error" role="alert">Не удалось получить состояние монитора. Без свежей проверки не считаем подключение исправным.</p>
      :!s?<p aria-busy="true">Загружаем состояние…</p>:<>
        <p role="status" data-testid="monitor-state" className={s.state==="RUNNING"?"success":"note"}>
          <strong>{labels[s.state]||"Неизвестное состояние"}</strong></p>
        {s.checkError&&<p className="error">Ошибка проверки: {s.checkError}</p>}
        <dl className="monitor-facts">
          <dt>Последняя проверка</dt><dd data-testid="monitor-checked">{date(s.checkedAt)}</dd>
          <dt>Последний исправный статус</dt><dd>{date(s.lastHealthyAt)}</dd>
          <dt>Период проверки</dt><dd>{s.pollSeconds} секунд, с паузами при ошибках</dd>
          <dt>Автоперезапуск</dt><dd>Выключен</dd>
          <dt>Уведомления</dt><dd>В панели и журнале сервера. Push и сообщения не настроены.</dd>
        </dl>
        <h3>Журнал изменений</h3>
        {!s.events.length?<p className="muted">Изменений пока нет. История начнёт записываться после подключения монитора.</p>:
          <ul className="monitor-events">{s.events.map((e,i)=><li key={`${e.at}-${i}`}>
            <time>{date(e.at)}</time><span>{labels[e.state]||"Неизвестное состояние"}{e.checkError?` · ${e.checkError}`:""}</span>
          </li>)}</ul>}
      </>}
  </section>;
}
