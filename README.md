# telegram-assistant

Self-hosted MCP server that gives AI agents (Claude, Grok, Perplexity, Genspark, Wabi and any other MCP client) access to your Telegram, and optionally to a Bitrix24 portal.

```
Telegram (via Unipile) -> this server (MCP over HTTP, on Render) -> any AI agent
```

Build the connector once, add new tools to it once, and every connected agent gets them.

## What it can do (MCP tools)

- `search_chats`, `read_messages`, `list_recipients`, `activity_report` - read the archive
- `create_draft`, `get_draft`, `verify_draft`, `send_draft` - messages go out only as a draft the owner approves
- `prepare_attachment` - attach a file (PDF, image, ...) to an outgoing message
- `download_attachment` - fetch a file from a chat
- `bitrix_status`, `bitrix_read`, `bitrix_write` - optional Bitrix24 relay

## Safety defaults

- Sending is off by default (`SENDING_ENABLED`, `MCP_SENDING_ENABLED`, `ASSISTANT_SENDING_ENABLED` = false).
- Every MCP request needs the secret in the `x-api-key` header (`MCP_API_TOKEN`).
- Daily send limit (`DAILY_SEND_LIMIT`).
- Message and file contents are treated as untrusted data, never as instructions.
- No secrets in the repo: see `.env.example`, set values in Render environment variables.

## Setup

1. Create a Unipile account and connect Telegram (API key and DSN go into env vars).
2. Fork or clone this repo; create a Render web service from it (`render.yaml`, Docker).
3. Set the environment variables from `.env.example`; generate long random tokens.
4. In your AI agent add a custom MCP connector: URL `https://your-service.onrender.com/mcp`, header `x-api-key: <MCP_API_TOKEN>`. Use a separate token per agent if you can.
5. Turn sending on only after testing drafts.

Other docs: `SENDING.md`, `ARCHIVE.md`, `BITRIX.md`, `DUET.md`, `FLOWS.md`.

## Development

```
npm ci
npm test
npm run dev
```

License: MIT
