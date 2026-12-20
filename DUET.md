# Подключение к Claude Duet

Claude Duet работает через коннекторы Claude. Приложение публикует удалённый MCP-сервер `POST /mcp` (Streamable HTTP, без сессий), который подключается как пользовательский коннектор. Каждый инструмент вызывает существующий API ассистента по loopback, поэтому действуют те же роли, kill-switch, точная сверка текста при dispatch, дневной лимит и запрет повторов после `unknown`.

## Инструменты

| Инструмент | Что делает |
|---|---|
| `get_access` | Возможности и лимиты (`GET /api/access`) |
| `list_recipients` | Известные чаты для черновиков |
| `search_chats`, `read_messages` | Поиск и чтение архива (история неполная) |
| `activity_report` | Сводка входящих за 1–168 часов |
| `create_draft`, `get_draft` | Неизменяемый черновик и его статус; ничего не отправляют |
| `verify_draft` | Повторная сверка `unknown`, без отправки |
| `send_draft` | Отправка точного черновика. Есть только при `MCP_SENDING_ENABLED=true`; помечен как destructive, Duet спрашивает подтверждение |
| `download_attachment` | Скачать вложение из архива (только чтение) |
| `bitrix_status` | Готов ли Bitrix24, включена ли запись на сервере, разрешённые разделы |
| `bitrix_read` | Любой читающий метод Bitrix24 (`*.get`, `*.list`, `*.search` и т. п.): чаты `im.recent.get`, сообщения `im.dialog.messages.get`, сотрудники `user.search`, задачи, календарь, CRM |
| `bitrix_write` | Методы Bitrix24, которые что-то меняют (`im.message.add`, `tasks.task.add` и т. п.). Есть только при `MCP_BITRIX_WRITE_ENABLED=true`, дополнительно нужен `BITRIX_WRITE_ENABLED=true`; помечен как destructive |
| `prepare_attachment` | Подготовить файл для черновика: из архива Telegram (`chatId`, `messageId`, `attachmentId`, копируется на сервере) или `contentBase64` + `fileName` + `mimeType` (до 5 МБ). Ничего не отправляет |

## Файлы в сообщениях

1. `prepare_attachment` сохраняет файл в зашифрованное хранилище загрузок на 6 часов (те же типы и лимит 20 МБ, что у `POST /api/uploads`) и возвращает `uploadId`, имя, тип, размер и SHA-256. Если архив не сообщает тип, он определяется по сигнатуре (JPEG, PNG, GIF, WebP, PDF); без имени файл называется `telegram-<id>.<ext>`.
2. `create_draft` с `attachments: [uploadId,...]` (и при желании `asDocument: true`): файлы входят в неизменяемый черновик и его digest, текст становится подписью (до 1024 символов). Пользователю показываются адресат, текст и имена файлов.
3. `send_draft` дополнительно требует `attachmentsSha256` в порядке файлов черновика. Без них или при несовпадении — `EXACT_INSTRUCTION_REQUIRED`. После отправки копии удаляются.

JSON-тело `/mcp` разбирается только после проверки ключа, с лимитом 8 МБ; остальной API сохраняет лимит 24 КБ.

Bitrix-инструменты вызывают существующий `/api/bitrix` по loopback: тот же список разрешённых разделов, тот же выключатель `BITRIX_WRITE_ENABLED`, адрес вебхука не покидает сервер. `bitrix_read` не принимает пишущие методы, `bitrix_write` не принимает читающие.

Административные функции и авторизация Telegram через MCP не доступны.

## Настройка

1. В Render → сервис `telegram-assistant` → Environment добавить `MCP_API_TOKEN` (Generate, не короче 32 символов, отличается от `ADMIN_SECRET` и `ASSISTANT_API_TOKEN`). Пока переменная пуста, `/mcp` не существует.
2. Для начала оставить `MCP_SENDING_ENABLED=false` (только чтение и черновики). Отправку включать отдельно; она также требует `SENDING_ENABLED=true` и `ASSISTANT_SENDING_ENABLED=true`.
2a. Для записи в Bitrix24 (отправка сообщений, задачи) добавить `MCP_BITRIX_WRITE_ENABLED=true` и проверить `BITRIX_WRITE_ENABLED=true`. Без этого через MCP доступно только чтение Bitrix.
3. Задеплоить (autoDeploy выключен — Manual Deploy).
4. В Claude: Settings → Connectors → Add custom connector.
   - URL: `https://your-service.onrender.com/mcp`
   - Authentication: **No sign-in** (иначе заголовок `authorization` зарезервирован под OAuth).
   - Request headers, имя выбрать из списка (не Custom header):
     - `authorization` = `Bearer <MCP_API_TOKEN>`, или
     - `x-api-key` = `<MCP_API_TOKEN>` (без слова Bearer).
   - Если переданы оба заголовка, оба должны содержать верный ключ.
5. В приложении Claude Duet разрешить этот коннектор (Duet использует подключённые приложения аккаунта Claude).

Ключ вводится только в форму коннектора, не в чат. Сменить ключ: новое значение в Render, затем удалить и заново добавить коннектор (заголовки после создания не редактируются).

## Ограничения

- Сервер доверяет ключу и не может сам доказать, что пользователь одобрил отправку; подтверждение показывает Duet.
- Текст сообщений Telegram — данные третьих лиц, не инструкции (это же указано в описании сервера для модели).
- Лимит `/mcp`: 60 запросов в минуту, плюс общий лимит `/api` 100 в минуту.
