# Read-only Unipile monitor

Activated on Render 26 October 2026. This is an additive monitor, not a Telegram sending transport.

Production commit: `fe27a58802f069bc5f2e2ccee618df3b9df522de`, deployment `dep-dbfpvs6c6qcc73ehno00`. Real GET status responses observed at 21:47:27 and 22:02:28 Europe/Moscow: HTTP 200, RUNNING, sources OK. Runtime flags sending=false, selfOnly=true, autoRestart=false.

The actual production token has **only Accounts → Read**, selected explicitly in the V1 dashboard. No messaging, connect/update/delete, webhook or other scopes. Its displayed expiry is **2026-11-25**. Renewal needs owner approval; do not silently broaden scopes.

## Configure on the existing Render service

Preserve `SENDING_ENABLED=false`, `SELF_ONLY=true` and every existing secret.

```text
UNIPILE_MONITOR_ENABLED=true
UNIPILE_BASE_URL=https://api47.unipile.com:17757
UNIPILE_ACCOUNT_ID=fYZtup-kT6Wl08Xd56AWsA
UNIPILE_API_KEY=<enter directly in Render Environment; never commit>
UNIPILE_POLL_SECONDS=60
```

Without enabled=true and a valid target/key, no provider request is made. The key must stay in Render's server environment; it is never included in the client build, response or status log. V1 access tokens can carry broad privileges even though this implementation uses them only for one GET operation. Obtain owner approval before creating/transferring the token.

## Scope and safety

- The only provider request is `GET /api/v1/accounts/{configured-id}` with HTTPS, a validated Unipile host, a ten-second timeout and redirects disabled.
- No chat/message listing, sending, restart, authorization, webhook creation or account mutation.
- Only whitelisted source status enums and HTTP/error categories are retained. Raw provider bodies, names, phone numbers, credentials and message contents are discarded.
- `SENDING_ENABLED` and `SELF_ONLY` are unchanged. No Unipile sending endpoint exists in this code.
- `GET /api/unipile/monitor` requires the existing owner session or assistant key. No extra unauthenticated status endpoint.
- Green status requires a successful response for the exact Telegram account and all sources OK. Missing/unknown/wrong-account responses fail closed.
- A single non-overlapping timer runs every 60 seconds. Transient check failures back off up to 15 minutes; 401/403 wait 15 minutes and 429 Retry-After is honored up to 24 hours.
- Restarting this app does not restart or reconnect Unipile. It resumes observation; old observations are not represented as a fresh green result.

## Persistence and visibility

`/var/data/unipile-monitor.sqlite` is a separate SQLite WAL database on the existing persistent disk. It contains the last observation and up to 30 days of state-change history. Existing outbox and TDLib databases are not altered.

The authenticated Monitor tab shows current status, last check, last healthy result and the latest 50 transitions. Dates use the browser's locale/timezone. Safe state-change records also appear in Render logs as `event=unipile_status`.

No push, email or Telegram alerts are configured. Monitoring cannot report while the entire Render process or its host is down; the page marks old green observations stale rather than asserting health.

## Verification so far

- TypeScript, 29 automated tests and production smoke pass.
- Unit tests cover stopped/mixed sources, invalid account/type, malformed response, HTTP401/403/404/429/503, timeout, unsafe target, stale data, duplicate check suppression and persistence.
- API tests cover anonymous denial, owner/assistant read access and absence of a restart route.
- Browser QA covers all prior demo flows, monitor states, 375px layout, zero new JavaScript errors and exact draft text.
- No real Unipile request or Telegram send was made during these tests.

Production activation and a subsequent scheduled check have been verified on Render. Fresh-browser checks confirm the deployed monitor bundle, health OK, HTTP401 for anonymous monitor access, mobile login layout and no JavaScript errors. No Telegram message was sent and no Unipile restart was performed.

Endpoint and source status documentation: https://developer.unipile.com/reference/accountscontroller_getaccountbyid.md
Token privileges: https://developer.unipile.com/docs/api-usage
