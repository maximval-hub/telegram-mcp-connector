# Scheduled Telegram chain checks

Enabled with the existing `ARCHIVE_SYNC_ENABLED=true` setting. Ordinary code in
the existing Render service; no recurring Computer/LLM runs and no new paid
service. Results persist on `/var/data/telegram-checks.sqlite`. No messages are
sent, no channels or unbounded history are fetched, no notifications are emitted.

## Schedule

| Check | Interval | Also runs |
|---|---|---|
| Service access, assistant authentication, account status | 30 minutes | After startup |
| Archive progress and isolated failures | 5 minutes | After startup |
| Control-chat search and read | 15 minutes | After startup |
| Independent provider-to-archive sample | 15 minutes | After startup |
| SQLite integrity, decryptable sentinels, sync boundaries | 24 hours | After startup |

The owner changed only the former two-minute availability check to thirty minutes.
The existing Unipile account-status collector is separate from these checks.
Scheduled checks read its stored status instead of creating another account poll.
All user message reads now include per-chat `sync` metadata in the API response.
The client must surface unknown, errored or >=15-minute-old checks to the agent.

## What these checks can and cannot prove

- Availability is **same-service loopback**, not an independent external uptime
  monitor. Complete Render failure cannot be observed while that service is down.
  On restart a >4-minute missing scheduler heartbeat is recorded as a gap in
  observation, never proof of downtime. No new external observer was provisioned.
- The scheduler selects Violetta by her verified Telegram ID, one other active
  private chat and one active group from the already permitted archive. It stores
  fixed identities encrypted; it does not silently substitute missing controls.
- The sampling path is an independent bounded GET of the most recent day, one
  page per control chat. It never saves samples into the archive or advances
  sync cursors. A separate ordinary archive pass must do that.
- Comparison uses message/chat IDs, timestamp, direction, and HMAC of normalized
  content and attachment metadata. No message text, names or secrets are written
  to plaintext check logs. Samples and journal details are encrypted.
- New arrivals verified since monitoring began are counted once per message.
  Quiet chats are `not_observed`, not a fresh-message success. Pending samples
  survive newer arrivals; version changes observed at the provider restart their
  comparison window. Unconfirmed old versions may include edits/deletions and
  are not described as proven data corruption.
- Delay is from first independent observation at Unipile to first confirmed
  archive observation, not Telegram send time; resolution is the probe interval.
  Only the sample is verified, never the entire Telegram history.
- One failed chat remains visible without stopping healthy chats. Provider
  `Retry-After` is shared with the archive worker. No destructive self-repair,
  reconnection, new credentials, replayed sends or forced resynchronization.
- Storage sentinels inside retention must remain readable; expired records are
  not treated as losses. Archive anchor or backwards sync-boundary changes fail.

## Observation and reporting

Authenticated, read-only endpoints:

- `GET /api/checks/status`: schedules, control identities, latest results, incident
  deduplication, observation gaps and explicit limitations.
- `GET /api/checks/report?hours=24`: actual observed period, counts by check/status,
  estimated missed intervals, gaps, sampled messages verified, measured delays,
  recent issues. `hours` must be 1–168; detailed runs are retained for 30 days.
- `GET /api/archive/search?q=...`: shared case-normalized search path used by
  the checker and Computer client; multiple matches remain explicit.
- `GET /api/archive/messages?chatId=...&messageId=...`: exact archived-message
  retrieval plus per-chat `sync`; ordinary pagination remains compatible.

Reports do not initiate checks or send notifications. Persistent incidents merge
repeats, and close after two successful checks; a quiet/unobserved result is not
a successful recovery. Availability records the first failure as pending and
the second consecutive failed check as failure. Progress thresholds: warning at
15 minutes, failure at 30 minutes without a successful page.

The scheduler checks which jobs are due every 15 seconds, but this tick makes no
provider calls unless a job is due. It is single-flight and never catches up a
missed period by firing a burst of historical jobs.

## Release gate and recovery

Docker already refuses a release unless type checking and all tests pass. The
GitHub Actions workflow now runs type checking, tests and build on pushes and
pull requests, without production secrets. Runtime startup runs the read-only
checks again; journal/status must be inspected before claiming monitoring live.
Shutdown waits for checks before closing their encrypted stores.

No fallback key, database reset, cursor reset, automatic rollback or notification
channel is configured. To stop checks without changing sync policy requires an
explicit code/configuration decision; normal restarts preserve the journal.
