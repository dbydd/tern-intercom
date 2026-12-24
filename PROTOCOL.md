# tern-intercom Protocol Specification (v2)

Single Source of Truth contract between the **Bun Companion / MCP / CLI / `omp-extension`** (`server/**`, `bin/**`, `omp-extension/**`) and the **Tern Luau Plugin** (`plugin.toml`, `host.luau`, `window.luau`, `lib/*.luau`, `styles/intercom.css`, `locales/*.toml`).

## 1. Plugin Identity, Paths, Discovery & Supervision

- **Plugin ID:** `tern-intercom` | **Protocol Version:** `2`
- **Data Directory (`<DATA_DIR>`):** Tern Luau uses `tern.plugin.data`. Companion / MCP shim / CLI / `omp-extension` check `TERN_INTERCOM_DATA` → `TERN_PLUGIN_DATA` → `$TERN_CONFIG_DIR/plugin-data/tern-intercom` → OS default:
  - macOS: `~/Library/Application Support/Tern/plugin-data/tern-intercom`
  - Linux: `${XDG_STATE_HOME:-~/.local/state}/tern/plugin-data/tern-intercom` (falls back to legacy `${XDG_DATA_HOME:-~/.local/share}/tern/plugin-data/tern-intercom` if already present)
  - Windows: `%LOCALAPPDATA%\Tern\plugin-data\tern-intercom`
- **Files in `<DATA_DIR>`:**
  - `server.json` (mode `0600`, atomic temp+rename): `{"version":2,"pid":12345,"host":"127.0.0.1","port":49152,"token":"<64-hex>","started_at":"<ISO8601>"}`
  - `intercom.sqlite` (SQLite WAL mode), `companion.log`, `attachments/` (managed raster copies)
- **Authentication:** Every HTTP/SSE endpoint except `GET /healthz` requires `X-Intercom-Token: <token>` (`/mcp` also accepts `Authorization: Bearer <token>`).
- **Host Supervision (`host.luau`):** Resolves `bun` via `TERN_INTERCOM_BUN` → `BUN_INSTALL/bin/bun` → `~/.bun/bin/bun` → `~/.local/bin/bun` → `~/.mise/shims/bun` → `~/.asdf/shims/bun` → `/opt/homebrew/bin/bun` → `/usr/local/bin/bun` → `/home/linuxbrew/.linuxbrew/bin/bun` → `/usr/bin/bun` → `"bun"`, and entrypoint `<plugin_dir>/dist/companion.js` else `server/main.ts` (falling back to source if an older protocol build is detected). Passes `TERN_INTERCOM_DATA` and `TERN_INTERCOM_PLUGIN_DIR`. Probes `GET /api/status` every `15s`. Preserves a healthy protocol-2 companion across `tern plugin reload` so active MCP sessions stay up; explicit restart increments `tern.kv` `"intercom.restart"` (`POST /api/shutdown` + respawn). Companion self-exits (code `0`, removing owned `server.json`) after `90s` without probes or window SSE streams.
- **First-Run Auto-Setup (`window.luau` & `server/setup.ts`):** On first window open, `window.luau` registers `tern-intercom` in Tern `agents.mcp` (preferring `~/.local/bin/tern-intercom` if present, else resolved absolute `bun` + `bin/tern-intercom.ts mcp`, never overwriting existing entries or locking in an unresolved `"bun"`). `tern-intercom setup` installs the GUI-PATH-safe launcher, upgrades managed `agents.mcp` entries to the launcher, detects `omp` (via `~/.omp/agent`, `<TernStateDir>/omp/bin/omp`, or `PATH`), configures `~/.omp/agent/mcp.json`, and symlinks `~/.omp/agent/extensions/tern-intercom -> <plugin_dir>/omp-extension`.

## 2. Window Bridge Protocol (Companion ↔ `window.luau`)

### 2.1 SSE Stream (`GET /bridge/stream?window_id=<enc>&conn_id=<enc>`)
- Headers: `X-Intercom-Token`, `Accept: text/event-stream`. `window_id` = `cx:window_key()` or `"default"`; `conn_id` = unique per VM load. Reconnect backoff: `500ms -> 1000ms -> 2000ms -> 5000ms` (resets on first frame).
- Server frames: `: ping` heartbeat every `15s`; `event: rpc` (`{"id":"rpc_...","method":"...","params":{...}}`); debounced (~150ms) `event: hub` (`<HubSnapshot JSON>`).

### 2.2 Window Sync, Events & RPC Replies
- **`POST /bridge/sync`** (on SSE connect, `pane_created`/`pane_closed`, and every `30s`):
  `{ window_id, conn_id, session_id, session_ids, sessions?: [{ id, name, current }], pane_sessions: [{ pane, session }], focused_pane, last_active_at, hub_pane, agents: AgentSyncRow[], boards: [{ path, pane, open }], resources?: HubResourceSummary[] }`
  where `AgentSyncRow` carries `{ pane, title, cwd, command, program, model, state, last_message, delivery_error, session, tab, parked, focused }`.
- **`POST /bridge/event`**: `{ window_id, conn_id, session_id, type, at, payload }`. Supported `type`: `"session_ended"` (`{ session }` — retires roster/transient work, preserves history), `"agent_state"` (`{ pane, old, new, last_message?, delivery_error?, cwd?, title?, command?, model?, session? }`), `"agent_finished"` (`{ pane, result: "done"|"failed"|"exited"|"closed", last_message?, session? }`), `"pane_created"`, `"pane_closed"`, `"focus"` (`{ pane, tab }`).
- **`POST /bridge/reply`**: `{ id, ok: true, result }` or `{ id, ok: false, error: { code, message } }`.
- **Routing & 50ms Budget:** Scoped RPCs route only to windows displaying the requested session (preferring caller/target pane; recency breaks ties; agent ops may target an attached background session; never fall back to an unrelated session). `agents.start` verifies/restores the originating `session_id` and binds the new pane immediately. Async Tern APIs (`cx.board:*`, `cx.whiteboard:open`, `cx.agents:wait`) execute via `:next(fn)` and reply inside callbacks.

### 2.3 Window RPC Method Table

| Method | Params | Result | Notes |
|---|---|---|---|
| `agents.list` | `{}` | `{ agents: AgentSyncRow[] }` | Sync `cx.agents:list` + `cx.session:pane` |
| `agents.start` | `{ prompt, cwd, command?, parked, how?: "split"\|"tab"\|"replace_if_alone" }` | `{ pane, parked, park_error? }` | Single start; parked uses temp tab → park → restore focus; `park_error` is partial success |
| `agents.ask` | `{ pane, text }` | `{ delivered: true, transport: "agents_ask" }` | Native `cx.agents:ask` submission (ACP & non-extension `omp`) |
| `agents.read` | `{ pane, last?, lines?, max_chars? }` | `{ pane, source: "transcript"\|"screen", messages?, last_message, screen }` | `cx.agents:transcript` (`omp`) else `last_message` + `cx.session:read` |
| `agents.watch_carly` | `{ pane, prompt }` | `{ ok: true }` | Async `cx.agents:wait` notification to Carly on completion |
| `agents.interrupt` / `agents.stop` | `{ pane }` | `{ ok: true }` | Sync `cx.agents:interrupt` / `stop` |
| `layout.focus` / `layout.park` / `layout.unpark` | `{ pane }` | `{ ok: true, pane?, parked? }` | Agent stays alive when parked; `focus` also unparks |
| `sessions.switch` | `{ session_id, pane? }` | `{ ok: true, session_id, pane? }` | Switches window session and optionally focuses/unparks `pane` |
| `carly.ask` | `{ message_id, thread_id, session_id, from_label, source_kind, body, attachments? }` | `{ delivered: true }` | Queues native Carly question framed as untrusted JSON data |
| `carly.briefing` | `{ session_id, prompt }` | `{ delivered: true }` | Asks Carly to call `publish_briefing(summary)` |
| `resource.read` | `{ ref, kind, target?, subref?, from?, lines?, max_chars? }` | `{ ref, kind, label?, content, meta? }` | Reads native board, whiteboard, doc/file, pane/selection, notebook/cell, browser, git, db, or session |
| `board.list` / `board.open` / `board.read` | `path` / `board`, `how?`, `rows?`, `from?` | boards / `{ pane, path }` / `BoardSnapshot` | Native `cx.board` |
| `board.add` / `move` / `check` / `edit` / `remove` | `board`, `card_id` / `lane`, fields | `{ card_id\|moved\|checked\|edited\|removed, snapshot }` | Async mutation → fresh `read` under per-board lock |
| `board.add_lane` / `rename_lane` / `remove_lane` | `board`, `lane?`, `title?`, `position?` | `{ lane_id\|renamed\|removed, snapshot }` | Async lane mutation → fresh `read` |
| `whiteboard.open` / `read` / `edit` | `pane?`, `how?`, `focus?`, `query?`, `edits?` | `{ pane }` / `WhiteboardState` / `WhiteboardResult` | Native `cx.whiteboard` |
| `hub.open` | `{ how?: How\|"pip", focus? }` | `{ pane }` | Opens/focuses Chat (default `glimpse`; `tab` opens Control Room) |
| `ui.toast` | `{ level: "info"\|"success"\|"error", text, sub? }` | `{ ok: true }` | Sync `cx:toast` |

## 3. Data Model, Delivery Scheduler & Managed Tasks

### 3.1 SQLite Schema (`<DATA_DIR>/intercom.sqlite`)
- `agents`: `pane PK`, `parent_pane FK`, `parked`, `alias` (case-insensitive unique/session), `role`, `tags_json`, `title`, `cwd`, `command`, `program`, `model`, `state` (`idle|working|waiting_input|exited`), `last_message`, `delivery_error`, `window_id`, `session_id`, `tab_id`, `muted`, `alive`, `updated_at`.
- `threads`: `id PK` (`thr_*`), `session_id` (immutable room owner; `NULL` is isolated legacy storage), `subject`, `created_at`, `updated_at`.
- `messages`: `id PK` (`msg_*`), `thread_id`, `in_reply_to`, `from_pane`, `from_label`, `to_target`, `kind` (`request|reply|fyi|handoff|board_event`), `body`, `meta_json` (attachments, `resources[]`, `carly_sender`, `idempotency_key`), `created_at`.
- `deliveries`: `id PK`, `message_id`, `target_pane`, `mode` (`push_now|inbox_only`), `status` (`queued|pushing|delivered|acked|failed`), `attempts`, `last_error`, `pushed_at`, `acked_at`, `created_at`.
- `managed_posts` (`message_id PK CASCADE`, unique nullable `active_pane`, `state_json`), `managed_results` (`(message_id, step)` saved `last_message`), `managed_task_reaps` (`pane`, `session_id`, `retired_at`, `reap_after`).
- `attachments` (managed ID + owning session; cleanup validates IDs and keeps copies referenced by remaining messages), `settings` (`session/<id>/*`: `auto_push_paused`, `default_board_path`, `history_revision`, `briefing`), `agent_room_reads` (`pane PK`, `session_id`, `read_rowid`, `noticed_rowid`), `agent_thread_reads` (`(pane, thread_id) PK CASCADE`, `read_rowid`).

### 3.2 Delivery Rules, Direct Push & Unread Awareness
1. **Two-Semantic Policy:** Addressed messages (`@alias`, `@42`, `@all`, `@carly`, explicit `to`/`targets`, or `in_reply_to`) always enqueue `push_now` regardless of `kind` — except a `reply` resolving an active `intercom_wait_reply` waiter on that `thread_id` (marked `delivered` immediately with no second prompt). Unaddressed posts (`@note` / no mention) write silently to the blackboard with zero deliveries.
2. **Direct Push (`omp-extension`) vs `agents.ask` Fallback:** When an `omp` top-level session (`ctx.agent.kind === "main"`, never subagents) holds an active `GET /api/agent/stream?pane=N` connection, Companion emits `event: push` (`{ push_id, pane, text, items }`), the extension injects via `pi.sendMessage(..., { triggerTurn: true, deliverAs: "steer", attribution: "agent" })`, and confirms via `POST /api/agent/ack`. On disconnect, timeout, or failed ack, Companion falls back cleanly to Tern’s `cx.agents:ask`.
3. **Serial Lock, Guards & Digest Merge:** Never push to `waiting_input` or `exited` panes. Mute, session pause, and active `@task` result capture hold auto-pushes. One delivery in flight per pane; multiple `queued` items collapse into one `[Intercom Inbox — N message(s) ...]` digest (appending `[Resource #ref -> ... · inspect via ...]` hints for `#resource` citations). Refused native prompts (`NOT_READY`/busy) retry only affected panes (`2s -> 5s`); during retry backoff, the pane’s own next Intercom MCP call may absorb the pending digest mutually exclusively. Per-thread Loop Guard auto-downgrades after **8 hops**.
4. **Blackboard Unread Awareness ("余光"):** On accepted push or MCP tool call, unread threads with `m.rowid > noticed_rowid` and `> MAX(room_read_rowid, thread_read_rowid)` are piggybacked as `[Blackboard activity — ...]` (up to 5 threads). `noticed_rowid` advances only after delivery acceptance or MCP return, so skipped threads stay quiet until new posts arrive. `intercom_history`, own `intercom_inbox`, and replies advance read state and cancel pending pushes automatically; `intercom_mark_read` is optional.

### 3.3 Body-First Posts, Ordered `@task(...)` & Auto-Reclamation
- Omitting `to`/`targets` parses inline `@alias`, `@42`, `@all`, `@carly`, `#resource` refs, and up to 16 `@task(prompt)` / `@task（prompt）` markers (nested parens supported; odd-backslash `\@`/`\#` escapes literal; emails/bare `@` literal; unknown handles reject atomically). Explicit `to`/`targets` bypasses parsing.
- Each `@task` spawns a parked child in `task.cwd` (default caller cwd) using preset `task.agent`. Only `agent_finished.result = done` advances to the next stage; failed turn/exit/launch halts later stages. `task.result` defaults to `"inline"` (4,096 char cap, else handle) or `"handle"`. Finished parked task panes enter `managed_task_reaps` (**5-min** idle TTL, max **2** retained per session LRU, oldest reaped via `agents.stop`). `intercom_read_agent` refreshes TTL; unparking, focusing, messaging, aliasing, or spawning a child permanently promotes the pane. Saved `managed_results` survive reclamation.

### 3.4 Scoped `HubSnapshot` (`GET /api/hub/stream` & `GET /api/hub`)
- `host.luau` subscribes per mounted block (`X-Intercom-Block: <pane>`). Companion sends no data until bound via `pane_sessions`, emits `event: unbound` on ownership loss, and pushes `event: hub` with `session_id`, `history_revision`, `generated_at`, `settings`, `counts`, `agents` (room roster), `all_agents` (cross-session summary), `messages` (latest 30 newest-first, bodies capped at 4,096 chars with ellipsis), `board`, `resources`, and `briefing` (`{ summary, author, updated_at }`).

## 4. Companion HTTP API

All endpoints except `/healthz` require `X-Intercom-Token`. Callers identify room via `X-Tern-Pane` (CLI/agent), `X-Tern-Session` (window), or `X-Intercom-Block` (host block); conflicting pane/session is rejected.

| Endpoint | Method | Purpose |
|---|---|---|
| `/healthz`, `/api/status`, `/api/shutdown` | `GET`/`POST` | Liveness `{ok,version,pid}`, heartbeat/counts, graceful shutdown |
| `/api/hub`, `/api/hub/stream`, `/api/hub/open` | `GET`/`POST` | Scoped `HubSnapshot`, block SSE stream, open/focus Chat or Control Room |
| `/api/agents`, `/api/agents/register`, `/api/agents/spawn` | `GET`/`POST` | Roster, register/reparent, spawn managed agent (`wait`/`notify_carly` supported) |
| `/api/agents/status`, `/api/agents/wait`, `/api/agents/read` | `GET`/`POST` | Agent status, event-driven completion wait, transcript/screen read |
| `/api/agents/control`, `/api/agents/focus-any` | `POST` | `focus\|park\|unpark\|interrupt\|stop\|mute\|unmute`; cross-session focus |
| `/api/resources`, `/api/resources/read` | `GET`/`POST` | Live Tern `#<kind>.<ref>` catalog; read native resource via `resource.read` RPC |
| `/api/attachments/image` | `POST` | Import local image file or (macOS, no path) clipboard image → `{id,path,mime,width,height,size}` |
| `/api/messages/send`, `/api/messages/status`, `/api/messages/inbox` | `POST`/`GET` | Send (inline or literal, `idempotency_key`), delivery status, recipient inbox |
| `/api/messages/activity`, `/api/messages/read` (`/ack`), `/api/messages/wait`, `/api/messages/flush` | `GET`/`POST` | Unread blackboard threads, mark read, sync reply wait, flush queued pushes |
| `/api/history/clear`, `/api/settings` | `POST` | `{confirm:true}` room wipe (increments `history_revision`); update pause/default board |
| `/api/carly/inbox`, `/api/carly/reply`, `/api/carly/send` | `GET`/`POST` | Carly request inbox, thread-locked reply, literal send as Carly |
| `/api/briefing`, `/api/carly/briefing` | `POST` | Request plain-language briefing from Carly; publish/update pinned 3-line summary |
| `/api/board/list`, `open`, `read`, `add`, `update`, `claim`, `lane` | `GET`/`POST` | Serialized native `cx.board` operations (`update` supports `move\|check\|close\|edit\|remove`) |
| `/api/whiteboard` | `POST` | `{ op: "open"\|"read"\|"edit", ... }` native `cx.whiteboard` |
| `/api/agent/stream`, `/api/agent/ack` | `GET`/`POST` | `omp-extension` SSE direct push channel + authoritative injection ack |
| `/mcp` | `POST`/`GET`/`DELETE` | Streamable HTTP MCP (protocol `2025-11-25`, `2025-06-18`, `2025-03-26`) + SSE server notifications |

## 5. MCP Tool Catalog (22 Tools) & Carly Exports (16)

**Transports:** stdio shim (`tern-intercom mcp`, reading `$TERN_PANE` or external `$PWD`/`TERN_INTERCOM_CLIENT_ID`) and Streamable HTTP (`http://127.0.0.1:<port>/mcp`). MCP Resources: `intercom://roster`, `intercom://inbox`, `intercom://history`.

1. `intercom_whoami` — caller `pane`, `alias`, `role`, `state`, `cwd`, unread/queued counts, and `unread_threads`.
2. `intercom_register` — set `alias`, `role`, `tags`, `muted`, `parent` (`id`/`alias`/`null`), `cwd` (external), or explicit `pane`.
3. `intercom_list_agents` — live session agents (`omp` + ACP) with `state`, `alias`, `cwd`, `parent_pane`, `parked`.
4. `intercom_read_agent` — peer output (`omp` transcript or ACP `last_message` + screen fallback); refreshes task reap TTL.
5. `intercom_spawn_agent` — launch managed agent (`omp`, `agy`, `claude`, `codex`, `copilot`, `pi-acp`, or `command`); inherits caller `parent` and defaults `parked: true` for children (`false` for roots).
6. `intercom_control_agent` — `focus`, `park`, `unpark`, `interrupt`, `stop`, `mute`, or `unmute`.
7. `intercom_send` — body-first post with inline `@mention`/`@all`/`@carly`/`#resource`/`@task(...)`, or literal `to`/`targets` (never both); supports `kind`, `thread_id`, `in_reply_to`, `idempotency_key`, `task`, and `meta.attachments[]`.
8. `intercom_task_read` — `{ message_id, step? }` statuses/handles for all steps or saved `last_message` for 1-based `step`.
9. `intercom_history` — session blackboard newest-first (`thread_id`, `before_message_id`, `limit`), full bodies/attachments, `from_alive`; advances read cursor and cancels pending caller pushes.
10. `intercom_inbox` — caller’s (or specified pane’s) deliveries (`thread_id`, `unread_only`, `limit`); reading own inbox marks read and cancels pending pushes.
11. `intercom_mark_read` — optional explicit read (`message_ids`, `thread_id`/`thread_ids`, or `all: true`; compat alias `intercom_ack`).
12. `intercom_wait_reply` — synchronous long-poll for next reply on `thread_id` (`timeout_ms` default `60000`, max `300000`).
13. `intercom_board_open` — open/reveal native `cx.board` and optionally set shared default board.
14. `intercom_board_read` — read lanes & cards (`BoardSnapshot`).
15. `intercom_board_add_card` — add card (`lane`, `text`, `tags`, `due`, `subtasks`, `notify`).
16. `intercom_board_update_card` — `move`, `check`, `close`, `edit`, or `remove` by `card_id` or `card_match`.
17. `intercom_board_claim` — tag `owner-<alias>`, move to `Doing`/`进行中` or chosen lane, optionally notify.
18. `intercom_board_lane` — `add`, `rename`, or `remove` a lane.
19. `intercom_whiteboard` — `open`, `read`, or `edit` native `cx.whiteboard`.
20. `intercom_dashboard_open` — open/focus Chat (`glimpse` default, `beside`, `pip`, `tab` for Control Room).
21. `intercom_list_resources` — list live session Tern resources as `#<kind>.<ref>` placeholders.
22. `intercom_resource_read` — read a native Tern resource by `#<kind>[.<ref>]` (`#board`, `#whiteboard`, `#doc`, `#pane`, `#notebook`, `#browser`, `#git`, `#db`, `#session`).

**Carly Exports (`plugins['tern-intercom'].*`):** `status`, `list_agents`, `send`, `reply`, `message_status`, `inbox`, `spawn`, `agent_status`, `agent_wait`, `board_read`, `board_add`, `board_update`, `board_move`, `board_claim`, `board_close`, `publish_briefing`.

## 6. Agent Preset Mapping (`agents.start`)

| `agent` preset | Resolved `command` passed to `cx.agents:start` |
|---|---|
| `"omp"` | `"omp"` |
| `"agy"` / `"antigravity"` | `"tern acp agy"` |
| `"claude"` / `"codex"` / `"copilot"` / `"pi-acp"` | `"tern acp <preset>"` |
| omitted (no `command`) | `nil` (Tern’s default `agent_command`) |
| custom `command` string | passed verbatim |
