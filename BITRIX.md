# Bitrix24 relay

Computer reaches the your Bitrix24 portal through this server, so the incoming-webhook secret stays in Render env vars.

## Setup (Render → Environment)

- `BITRIX_WEBHOOK_URL` — full incoming webhook URL, e.g. `https://your-company.bitrix24.ru/rest/<user>/<code>/`. Secret, never commit.
- `BITRIX_WRITE_ENABLED` — `false` by default (read only). Set `true` to allow sending messages and other changes.

## API (Bearer `ASSISTANT_API_TOKEN`)

- `GET /api/bitrix/status` → `{configured, configError, writeEnabled, scopes}`
- `POST /api/bitrix/call/<method>` with a JSON body of Bitrix parameters → Bitrix response as is.

Rules:
- Only methods of scopes `im, imbot, crm, tasks, task, user, department, calendar, disk` and `profile`.
- Methods ending in `get/list/search/fields/counters/current` are reads; everything else is a write and needs `BITRIX_WRITE_ENABLED=true`.
- Computer sends a message only after the owner approves the exact text and recipient in chat.
- Errors never echo the webhook URL.

Examples: `im.recent.list`, `im.dialog.messages.get {DIALOG_ID, LIMIT}`, `im.message.add {DIALOG_ID, MESSAGE, REPLY_ID}`.
