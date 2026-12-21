# tern-intercom Protocol Specification (v2)

Single Source of Truth contract between:
- **Track A (Bun Companion + MCP + CLI)**: `package.json`, `tsconfig.json`, `server/**`, `bin/**`, `tests/server/**`
- **Track B (Tern Luau Plugin)**: `plugin.toml`, `tern.d.luau`, `host.luau`, `window.luau`, `lib/*.luau`, `styles/intercom.css`, `tests/luau/**`

---

## 1. Plugin Identity, Paths & Discovery

- **Plugin ID**: `tern-intercom`
- **Data Directory (`<DATA_DIR>`)**:
  - Tern Luau (`host.luau`, `window.luau`): `tern.plugin.data`
  - Companion / MCP shim / CLI: `TERN_INTERCOM_DATA` or `TERN_PLUGIN_DATA` if set, else `$TERN_CONFIG_DIR/plugin-data/tern-intercom` if `TERN_CONFIG_DIR` is set, otherwise:
    - macOS: `~/Library/Application Support/Tern/plugin-data/tern-intercom`
    - Linux: `${XDG_STATE_HOME:-~/.local/state}/tern/plugin-data/tern-intercom` (falls back to legacy `${XDG_DATA_HOME:-~/.local/share}/tern/plugin-data/tern-intercom` if already present)
    - Windows: `%LOCALAPPDATA%\Tern\plugin-data\tern-intercom`
- **Files in `<DATA_DIR>`**:
  - `server.json` (mode `0600`, written atomically via temp file + rename):
    ```json
    {
      "version": 2,
      "pid": 12345,
      "host": "127.0.0.1",
      "port": 49152,
      "token": "<64-hex-chars>",
      "started_at": "2026-12-14T05:30:00.000Z"
    }
    ```
  - `intercom.sqlite` (SQLite WAL mode)
  - `companion.log`
- **Authentication**:
  - Every HTTP & SSE endpoint except `GET /healthz` requires header `X-Intercom-Token: <token>` (MCP HTTP `/mcp` also accepts `Authorization: Bearer <token>`).
- **Host Supervision (`host.luau`)**:
  - Entrypoint resolution: `<plugin_dir>/dist/companion.js` if present, else `<plugin_dir>/server/main.ts`.
  - Spawns `bun <entry>` with env `{ TERN_INTERCOM_DATA = tern.plugin.data, TERN_INTERCOM_PLUGIN_DIR = tern.plugin.dir }`.
  - Probes `GET /api/status` every `15s` (also acts as companion liveness heartbeat).
  - **Reload preservation**: on `tern plugin reload`, if `server.json` points to a healthy companion of matching `version`, `host.luau` reuses it so active MCP clients stay connected. Explicit restart is triggered by incrementing `tern.kv` key `"intercom.restart"` (which calls `POST /api/shutdown` and spawns fresh).
  - Companion orphan exit: if neither a `/api/status` probe nor an active SSE window connection has been seen for `90s`, Companion exits cleanly (code `0`) and removes stale `server.json` only if its `pid` still matches.

---

## 2. Window Bridge Protocol (Companion ↔ `window.luau`)

### 2.1 SSE Stream (`window.luau` → Companion)

```text
GET /bridge/stream?window_id=<urlenc>&conn_id=<urlenc>
Headers:
  X-Intercom-Token: <token>
  Accept: text/event-stream
```

- `window_id`: `cx:window_key()` if non-empty, else `"default"`.
- `conn_id`: unique per VM load (e.g. `<window_id>-<unix_ms>-<rand4>`).
- `window.luau` uses `tern.fetch(url, { headers = ..., timeout_ms = math.huge, stream = fn }, on_end)`.
- Reconnect backoff on disconnect/error: `500ms -> 1000ms -> 2000ms -> 5000ms` (reset to `500ms` after receiving first frame).
- **Server-to-Window SSE frames**:
  - Heartbeat every `15s`: `: ping\n\n` (keeps connection alive and guarantees old VM drops within 15s on reload).
  - RPC command:
    ```text
    event: rpc
    data: {"id":"rpc_01...","method":"agents.ask","params":{"pane":123,"text":"..."}}

    ```
  - Hub snapshot push (debounced server-side ~150ms whenever agents, messages, settings, or boards change):
    ```text
    event: hub
    data: <HubSnapshot JSON>

    ```

### 2.2 Window State Sync (`window.luau` → Companion)

```text
POST /bridge/sync
Headers: X-Intercom-Token, Content-Type: application/json
```

Sent immediately upon SSE connect, after `pane_created`/`pane_closed`, and every `30s` as reconciliation:

```json
{
  "window_id": "default",
  "conn_id": "default-1797226-4812",
  "session_id": 4,
  "session_ids": [4, 5],
  "pane_sessions": [{ "pane": 56938381443084, "session": 4 }],
  "focused_pane": 56938381443084,
  "last_active_at": 1797226000000,
  "hub_pane": null,
  "agents": [
    {
      "pane": 56938381443084,
      "title": "SSOT: Build ACP agent intercom plugin",
      "cwd": "/Users/dev/projects/tern-intercom",
      "command": null,
      "program": "omp",
      "model": "gemini-4-neon",
      "state": "working",
      "last_message": "...",
      "delivery_error": null,
      "session": 4,
      "tab": 56938381443085,
      "parked": false,
      "focused": true
    }
  ],
  "boards": [
    { "path": "/Users/dev/projects/tern-intercom/TODO.md", "pane": null, "open": false }
  ]
}
```

*(Note: `tern.json.null` fields serialize as JSON `null`; `window.luau` enriches `cx.agents:list()` with `title`/`program`/`session`/`tab`/`focused` from `cx.session:pane(a.pane)`.)*

### 2.3 Window Event Push (`window.luau` → Companion)

```text
POST /bridge/event
```

```json
{
  "window_id": "default",
  "conn_id": "default-1797226-4812",
  "type": "agent_state",
  "at": 1797226000123,
  "payload": {
    "pane": 56938381443096,
    "old": "working",
    "new": "idle",
    "last_message": "...",
    "delivery_error": null
  }
}
```

Events include the current window `session_id` and, when known, the affected pane’s `payload.session`.

Supported event `type` values:
- `"session_ended"`: `{ session }` retires the roster and transient work, not persistent history.
- `"agent_state"`: `{ pane, old, new, last_message?, delivery_error?, cwd?, title?, command?, model? }`
- `"agent_finished"`: `{ pane, result: "done"|"failed"|"exited"|"closed", last_message? }`
- `"pane_created"`: `{ pane }`
- `"pane_closed"`: `{ pane }`
- `"focus"`: `{ pane, tab }`

### 2.4 Window RPC Reply (`window.luau` → Companion)

```text
POST /bridge/reply
```

Success:
```json
{ "id": "rpc_01...", "ok": true, "result": { ... } }
```

Failure:
```json
{ "id": "rpc_01...", "ok": false, "error": { "code": "NOT_FOUND", "message": "pane 999 not found" } }
```

### 2.5 Multi-Window Routing Rules (Companion)

1. Route scoped RPCs to a window displaying the requested session, preferring the caller or target pane. Only use recency to break ties. Agent operations can target an attached background session; never use a window with an unrelated session as a fallback.
2. `agents.start` carries the originating `session_id` independently of `parent` and placement. Verify the actual session before launch, temporarily switching and restoring the previous session when necessary. Bind the new pane immediately so a tabless parked sync preserves its owner. Refuse a foreign parent or unavailable session before starting an agent.
3. **50ms Budget Rule**: every async Tern API (`cx.board:*`, `cx.whiteboard:open`, `cx.agents:wait`) MUST be executed asynchronously via `:next(function(res, err, fresh_cx) ... end)` and post `POST /bridge/reply` inside the callback.

### 2.6 Window RPC Method Table

| Method | Params | Result | Notes |
|---|---|---|---|
| `agents.list` | `{}` | `{ agents: AgentSyncRow[] }` | Sync (`cx.agents:list` + `cx.session:pane`) |
| `agents.start` | `{ prompt: string, cwd: string, command?: string, parked: boolean, how?: "split"\|"tab"\|"replace_if_alone" }` | `{ pane: number, parked: boolean, park_error?: string }` | Start once. When parked, launch in a temporary tab, park in the session deck and restore focus. A parking failure is partial success. |
| `agents.ask` | `{ pane: number, text: string }` | `{ delivered: true, transport: "agents_ask" }` | Submits a single digest via Tern’s `cx.agents:ask` for both omp and ACP. Success means Tern accepted the prompt, not that the agent read or answered it. |
| `agents.read` | `{ pane: number, last?: number, lines?: number, max_chars?: number }` | `{ pane, source: "transcript"\|"screen", messages?: AgentMessage[], last_message: string\|null, screen: string\|null }` | Uses `cx.agents:transcript` if non-empty (`omp`), else falls back to `last_message` + `cx.session:read(pane, { as="text", lines=lines or 80, scrollback=true, max_chars=max_chars or 16000 })` |
| `agents.interrupt` | `{ pane: number }` | `{ ok: true }` | Sync `cx.agents:interrupt` |
| `agents.stop` | `{ pane: number }` | `{ ok: true }` | Sync `cx.agents:stop` |
| `layout.focus` | `{ pane: number }` | `{ ok: true }` | Sync `cx.layout:focus` |
| `layout.park`, `layout.unpark` | `{ pane: number }` | `{ ok: true, pane: number, parked: boolean }` | The agent keeps running. Focus also unparks. |
| `board.list` | `{}` | `{ boards: { path: string, pane: number\|null, open: boolean }[] }` | Async `cx.board:boards():next` |
| `board.open` | `{ path: string, how?: "default"\|"beside"\|"below"\|"tab"\|"pip"\|"preview" }` | `{ pane: number, path: string }` | Sync `cx.board:open` |
| `board.read` | `{ board: string\|number, rows?: number, from?: number, max_chars?: number }` | `BoardSnapshot` | Async `cx.board:read(...):next` |
| `board.add` | `{ board: string\|number, lane: string, text: string, tags?: string[], due?: string\|false, subtasks?: (string\|{text:string,done?:boolean})[] }` | `{ card_id: string, snapshot: BoardSnapshot }` | Async `add`:next → `read`:next |
| `board.move` | `{ board: string\|number, card_id: string, lane: string, position?: number }` | `{ moved: boolean, snapshot: BoardSnapshot }` | Async `move`:next → `read`:next |
| `board.check` | `{ board: string\|number, card_id: string, done: boolean }` | `{ checked: boolean, snapshot: BoardSnapshot }` | Async `check`:next → `read`:next |
| `board.edit` | `{ board: string\|number, card_id: string, text?: string, tags?: string[], due?: string\|false }` | `{ edited: boolean, snapshot: BoardSnapshot }` | Async `edit`:next → `read`:next |
| `board.remove` | `{ board: string\|number, card_id: string }` | `{ removed: boolean, snapshot: BoardSnapshot }` | Async `remove`:next → `read`:next |
| `board.add_lane` | `{ board: string\|number, title: string, position?: number }` | `{ lane_id: string, snapshot: BoardSnapshot }` | Async `add_lane`:next → `read`:next |
| `board.rename_lane` | `{ board: string\|number, lane: string, title: string }` | `{ renamed: boolean, snapshot: BoardSnapshot }` | Async `rename_lane`:next → `read`:next |
| `board.remove_lane` | `{ board: string\|number, lane: string }` | `{ removed: boolean, snapshot: BoardSnapshot }` | Async `remove_lane`:next → `read`:next |
| `whiteboard.open` | `{ how?: How, focus?: boolean }` | `{ pane: number }` | Async `cx.whiteboard:open(...):next` |
| `whiteboard.read` | `{ pane?: number\|string, ids?: string[], area?: {x:number,y:number,w:number,h:number}, max_shapes?: number }` | `WhiteboardState` | Sync `cx.whiteboard:read` |
| `whiteboard.edit` | `{ pane?: number\|string, edits: WhiteboardEdit[] }` | `WhiteboardResult` | Sync `cx.whiteboard:edit` |
| `hub.open` | `{ how?: How or "pip", focus?: boolean }` | `{ pane: number }` | Opens or focuses Chat (default `glimpse`). `tab` requests the Agents and Chat Control Room. |
| `ui.toast` | `{ level: "info"\|"success"\|"error", text: string, sub?: string }` | `{ ok: true }` | Sync `cx:toast` |

---

## 3. Data Model, Message Semantics & Delivery Scheduler

### 3.1 SQLite Tables (`<DATA_DIR>/intercom.sqlite`)

- `agents`:
  - `pane INTEGER PRIMARY KEY`
  - `parent_pane INTEGER REFERENCES agents(pane)` (nullable; stable across layout sync and alias changes)
  - `parked INTEGER NOT NULL DEFAULT 0` (reported by Tern; parked agents have no tab)
  - `alias TEXT` (case-insensitive unique per session) (nullable; human-readable name e.g. `omp-left`, `agy-right`, `reviewer`)
  - `role TEXT` (nullable; e.g. `backend`, `luau-plugin`)
  - `tags_json TEXT NOT NULL DEFAULT '[]'`
  - `title TEXT`, `cwd TEXT`, `command TEXT`, `program TEXT`, `model TEXT`
  - `state TEXT NOT NULL DEFAULT 'idle'` (`idle | working | waiting_input | exited`)
  - `last_message TEXT`, `delivery_error TEXT`
  - `window_id TEXT`, `session_id INTEGER`, `tab_id INTEGER`
  - `muted INTEGER NOT NULL DEFAULT 0`
  - `alive INTEGER NOT NULL DEFAULT 1`
  - `updated_at INTEGER NOT NULL`
- `threads`:
  - `session_id INTEGER`: immutable room ownership inherited by messages and deliveries. Null is isolated legacy storage, never a wildcard.
  - `id TEXT PRIMARY KEY` (e.g. `thr_<shortid>`)
  - `subject TEXT`
  - `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
- `messages`:
  - `id TEXT PRIMARY KEY` (e.g. `msg_<shortid>`)
  - `thread_id TEXT NOT NULL`
  - `in_reply_to TEXT`
  - `from_pane INTEGER` (nullable for human/system/carly)
  - `from_label TEXT NOT NULL` (alias or `pane:<id>` or `human` / `carly` / `board`)
  - `to_target TEXT NOT NULL` (pane id, alias, or `@all`)
  - `kind TEXT NOT NULL` (`request | reply | fyi | handoff | board_event`)
  - `body TEXT NOT NULL`
  - `meta_json TEXT NOT NULL DEFAULT '{}'`
  - `created_at INTEGER NOT NULL`
- `deliveries` (one row per `(message_id, target_pane)`):
  - `id INTEGER PRIMARY KEY AUTOINCREMENT`
  - `message_id TEXT NOT NULL`
  - `target_pane INTEGER NOT NULL`
  - `mode TEXT NOT NULL` (`push_now | inbox_only`)
  - `status TEXT NOT NULL` (`queued | pushing | delivered | acked | failed`)
  - `attempts INTEGER NOT NULL DEFAULT 0`
  - `last_error TEXT`
  - `pushed_at INTEGER`, `acked_at INTEGER`, `created_at INTEGER NOT NULL`
- `managed_posts`: original `message_id` (cascade on history clear), unique nullable `active_pane`, `state_json` (bound stages, cursor and pane handles). `managed_results` saves the finished turn's `last_message` by post and 1-based step, independently of later pane activity. `managed_task_reaps` persists finished parked task panes (`pane`, `session_id`, `retired_at`, `reap_after`) across restarts for bounded automatic cleanup.
- `attachments`: managed image ID and owning session. History cleanup derives file names only from validated IDs and preserves copies referenced by remaining messages.
- `settings` (keys prefixed by `session/<id>/` for named sessions, including `history_revision`):
  - `key TEXT PRIMARY KEY`, `value_json TEXT NOT NULL`
  - Keys: `auto_push_paused` (`boolean`, default `false`), `default_board_path` (`string|null`).
- `agent_room_reads` (`pane PRIMARY KEY`, `session_id`, `read_rowid`, `noticed_rowid`, `updated_at`) and `agent_thread_reads` (`(pane, thread_id) PRIMARY KEY`, `thread_id REFERENCES threads(id) ON DELETE CASCADE`, `read_rowid`, `updated_at`): per-agent shared-blackboard read and peripheral-notice watermarks, strictly isolated per session and cleared on pane room-move or session history clear.

### 3.2 Delivery Rules

1. **Two-Semantic Delivery Policy**:
   - **Addressed messages** (`@alias`, `@42`, `@all`, `@carly`, explicit `to`/`targets`, or `in_reply_to`) → always `push_now` for both native `omp` and ACP, regardless of `kind`. Tern owns prompt submission and queuing. The only exception is a `reply` whose target pane already has an active `intercom_wait_reply` waiter on that `thread_id` (resolved immediately and marked `delivered` without a second prompt).
   - **Unaddressed blackboard notes** (no `@mention` or `@note`) → written to the shared blackboard with zero deliveries; never interrupts or wakes any recipient, and surfaced passively via blackboard unread awareness.
2. **Per-Pane Serial Lock and Waiting-Input Guard**:
   - Never submit to `waiting_input` or `exited` agents. Tern handles prompt readiness and user input; Intercom does not inspect editor nodes or inject keystrokes.
   - Mute and session pause hold automatic pushes until unmuted, resumed or manually flushed. Managed task panes hold all pushes until result capture finishes.
   - One `agents.ask` at a time per pane. Tern's acceptance completes a busy batch and releases any queued follow-up without a new state event. An idle submission waits for `working` or a `12s` safety timeout after acceptance.
   - If Tern already has a pending native prompt or reports `NOT_READY`, retry that pane with bounded backoff (`2s` → `5s`) even during a long turn. Other recipients are not retried.
   - During native retry backoff, a recipient’s own Intercom MCP result can carry the full pending `push_now` digest. Submission and this fallback are mutually exclusive. Muted, paused, approval-blocked and managed panes are excluded.

   - Multiple `queued` deliveries for the same pane collapse into ONE structured prompt:
     ```text
     [Intercom Inbox — 2 message(s) for pane 56938381443096]
     ---
     1. [msg_ab12 | thread: thr_xy90 | from: omp-left (pane 56938381443084) | kind: request]
     请看 PROTOCOL.md v1 并确认 Track B 分工。
     ---
     Reply with `intercom_send(thread_id="thr_xy90", in_reply_to="msg_ab12", body="...")` if a reply is needed.
     ```
3. **Shared Blackboard Unread Activity Awareness**:
   - Every Tern session is a shared blackboard; `@mention` controls who is tapped/pushed, never visibility.
   - Background posts on the blackboard (peer exchanges, `@note`, `fyi`, `board_event`) never wake or interrupt an agent on their own.
   - When an agent receives a pushed digest (`agents.ask`) or calls an Intercom MCP tool during a turn, newly active unread threads (`m.rowid > noticed_rowid` and `> MAX(room_read_rowid, thread_read_rowid)`) are passively piggybacked as a concise `[Blackboard activity — ...]` summary (up to 5 threads, showing thread id, unread/new counts, `@you` mentions, senders, topic/preview, and earlier unread posts in the tapped thread).
   - `noticed_rowid` advances only after a push is accepted (never on transient refusal) or an MCP notice is returned, so threads an agent chooses to skip do not nag on later turns unless they receive new posts.
   - Reading via `intercom_history(thread_id)` marks that thread read (and room-wide `intercom_history()` advances room read when no unread gap remains) and consumes any pending push deliveries for the caller on those messages so turning idle never double-pushes them. Messages themselves are stateless—pushed digests, `intercom_history`, own `intercom_inbox`, and replies (`in_reply_to`) all consume read state automatically without manual acknowledgement; `intercom_mark_read` is optional for catching up on messages, threads, or the room without fetching them. Freshly spawned panes initialize `noticed_rowid` to the room's current max message rowid so pre-birth chatter does not distract them while remaining discoverable via `intercom_whoami`.

### Body-first posts and ordered tasks

Omit both `to` and `targets` for Chat-style delivery: inline `@alias`, `@42` and `@all`, deduplicated within a stage. Unknown handles reject the entire post before any side effect. Bare `@`, email addresses and odd-backslash escapes are literal. Without mentions, reply to the original sender when available, otherwise write a silent `@note`. An explicit destination bypasses parsing; Chat already resolves its own drafts.

- A live agent can embed up to 16 `@task(prompt)` or `@task（prompt）` markers. Prompts accept nested parentheses. Mentions inside prompts and all child outputs are data. Bind aliases and broadcast recipients at submission in the sender's session.
- The shared root note returns `message_id`, `thread_id` and `task`. Leading mentions receive the leading text. Each task starts a new parked child; `agent_finished.result = done` releases the next stage. Idle or waiting for input never implies success. Ordinary queued pushes wait until the task releases its pane. Never retry an ambiguous start or a failed park. A park warning retains the live pane.
- Each mention group receives the rendered prefix through the next marker or end of text, on the original thread and under the usual delivery rules. With no final mentions the result is a note. `task.result` defaults to `inline` (up to 4,096 characters per output, with a handle for longer or missing text); `handle` passes just the pane and read reference. Subsequent child prompts use the same mode. `task.cwd` defaults to the caller's directory; `task.agent` selects a preset, not a custom command.
- Read status with `intercom_task_read`. A failed turn, closed pane or failed launch stops later tasks and mentions. A companion restart retains bound running steps, waiting for an explicit finish event; interrupted launches or deliveries are not replayed. Ending the room retires unfinished runs, while history clear removes all their state and results.
- **Automatic Task Pane Reclamation**: finished parked `@task(...)` panes (`done` or `failed`) enter `managed_task_reaps` with a 5-minute idle TTL and a per-session LRU cap of 2 retained panes (oldest untouched pane is stopped immediately via `agents.stop` when a 3rd finishes; all remaining untouched panes are stopped once TTL expires). Read-only `intercom_read_agent` refreshes the grace TTL. Any adoption signal — unparking/focusing the pane, receiving an actionable message or becoming `working`/`waiting_input`, assigning an `alias`, or spawning a live child under it — permanently disarms automatic reaping. Saved `managed_results` remain readable via `intercom_task_read` after reclamation.


### 3.3 `HubSnapshot` Shape (pushed over SSE `event: hub` & returned by `GET /api/hub`)

`host.luau` subscribes to `GET /api/hub/stream` per mounted block with `X-Intercom-Block: <pane>`. The companion binds it from window `pane_sessions`, sends no room data before binding, and sends `unbound` on loss of ownership. Window streams receive snapshots for their current session after sync. Each snapshot includes `session_id` and `history_revision`. The authenticated stream sends `: connected`, the current `hub` event, debounced updates and a `: ping` comment every 15 seconds. Subscribers receive snapshots only and never count as RPC windows. On reconnect the first event replaces the old snapshot.

The latest 30 messages are ordered newest first with insertion order breaking timestamp ties. Each message carries at most 4,096 Unicode characters followed by an ellipsis if shortened. The inbox retains full bodies. Chat reverses this order for display and routes replies by `from_pane`, preserving `thread_id` and using the selected message ID as `in_reply_to`. A null sender pane has no reply target.

```json
{
  "generated_at": 1797226000000,
  "settings": {
    "auto_push_paused": false,
    "default_board_path": "/Users/dev/projects/tern-intercom/TODO.md"
  },
  "counts": {
    "agents_online": 2,
    "agents_working": 1,
    "agents_idle": 1,
    "agents_waiting": 0,
    "queued_deliveries": 0,
    "unread_messages": 3
  },
  "agents": [
    {
      "pane": 56938381443084,
      "alias": "omp-left",
      "parent_pane": null,
      "parked": false,
      "role": "track-a",
      "title": "...",
      "cwd": "...",
      "program": "omp",
      "command": null,
      "model": "gemini-4-neon",
      "state": "working",
      "muted": false,
      "queued_count": 0,
      "unread_count": 0,
      "last_message": "..."
    }
  ],
  "messages": [
    {
      "id": "msg_ab12",
      "thread_id": "thr_xy90",
      "in_reply_to": null,
      "from_pane": 56938381443084,
      "from_alive": true,
      "from_label": "omp-left",
      "to_target": "agy-right",
      "kind": "request",
      "body": "...",
      "delivery_status": "delivered",
      "created_at": 1797226000000
    }
  ],
  "board": {
    "path": "/Users/dev/projects/tern-intercom/TODO.md",
    "open_count": 4,
    "done_count": 2,
    "lanes": [
      { "title": "Todo", "count": 2, "complete": false },
      { "title": "Doing", "count": 2, "complete": false },
      { "title": "Done", "count": 2, "complete": true }
    ]
  }
}
```

---

## 4. Companion HTTP API (for CLI, Window Hub Actions, Carly Exports)

All endpoints except `/healthz` require `X-Intercom-Token`. CLI and agent requests use `X-Tern-Pane`; windows use `X-Tern-Session`; host actions use `X-Intercom-Block`. A conflicting pane and session are rejected. The shared local token authenticates the plugin; room routing does not sandbox arbitrary local processes with token or database access.

| Endpoint | Method | Purpose |
|---|---|---|
| `/healthz` | `GET` | Unauthenticated liveness `{ ok, version, pid }` |
| `/api/status` | `GET` | Health + window count + counts + heartbeat ack |
| `/api/shutdown` | `POST` | Graceful shutdown (used by `host.luau` restart) |
| `/api/hub` | `GET` | Current `HubSnapshot` |
| `/api/hub/stream` | `GET` | Read-only SSE stream for host blocks |
| `/api/agents` | `GET` | List registered & live agents |
| `/api/agents/register` | `POST` | `{ pane, alias?, role?, tags?, muted?, parent? }` |
| `/api/agents/spawn` | `POST` | `{ agent?: "omp"\|"agy"\|"claude"\|"codex"\|"copilot"\|string, command?: string, cwd: string, prompt: string, alias?: string, role?: string, parent?: number\|string\|null, parked?: boolean, how?: "split"\|"tab"\|"replace_if_alone" }` |
| `/api/agents/read` | `POST` | `{ target: number\|string, last?: number, lines?: number, max_chars?: number }` |
| `/api/agents/control` | `POST` | `{ target: number\|string, action: "focus"\|"park"\|"unpark"\|"interrupt"\|"stop"\|"mute"\|"unmute" }` |
| `/api/attachments/image` | `POST` | `{ path?: string }` imports an image from a file or, without a path, the macOS clipboard. Returns `{id, path, mime, width, height, size}`. |
| `/api/messages/send` | `POST` | `{ from_pane?, from_label?, to?: number\|string, targets?: (number\|string)[], meta?: {attachments: {id: string}[]}, body: string, task?: {cwd?, agent?, result?}, kind?, delivery?, thread_id?, in_reply_to?, human?: boolean }` |
| `/api/messages/inbox` | `GET` | Query `?pane=&alias=&thread_id=&unread_only=&limit=` |
| `/api/carly/inbox` | `GET` | Session's Carly requests; `?thread_id=&unread_only=&limit=`. Reading does not acknowledge. |
| `/api/carly/reply` | `POST` | `{ message_id, body }`; one reply per Carly request. The session, thread and original requester cannot be overridden. |
| `/api/carly/send` | `POST` | Carly `send` export's literal send, using the normal message fields and Carly sender identity. Does not allow sends to `@carly`. |
| `/api/messages/activity` | `GET` | Query `?pane=&only_unnoticed=&limit=` — unread shared-blackboard threads for caller/pane in session |
| `/api/messages/read` | `POST` | `{ pane?: number, message_ids?: string[], thread_id?: string, thread_ids?: string[], all?: boolean }` (compat alias: `/api/messages/ack`) |
| `/api/messages/wait` | `POST` | `{ pane?: number, thread_id: string, after_message_id?: string, timeout_ms?: number }` |
| `/api/history/clear` | `POST` | `{ confirm: true }` for the caller’s named session only; deletes threads, messages and deliveries, cancels waiters and pending pushes, increments `history_revision`, reclaims unreferenced managed history files. Returns counts and `attachment_errors`. |
| `/api/messages/flush` | `POST` | `{ pane?: number }` — force-attempt queued agent deliveries. A room-wide flush also attempts queued Carly requests without overriding the room's pause setting. |
| `/api/settings` | `POST` | `{ auto_push_paused?, default_board_path? }` |
| `/api/board/list` | `GET` | List open/discovered Tern boards |
| `/api/board/open` | `POST` | `{ path: string, how?, set_default?: boolean }` |
| `/api/board/read` | `POST` | `{ board?: string\|number, rows?, from?, max_chars? }` |
| `/api/board/add` | `POST` | `{ board?: string\|number, lane, text, tags?, due?, subtasks?, notify?: boolean, from_label? }` |
| `/api/board/update` | `POST` | `{ board?: string\|number, op: "move"\|"check"\|"edit"\|"remove", card_id?, card_match?, lane?, position?, done?, text?, tags?, due?, notify?, from_label? }` |
| `/api/board/claim` | `POST` | `{ board?: string\|number, card_id?, card_match?, owner?: string, lane?: string, notify_to?: string, from_pane?, from_label? }` |
| `/api/board/lane` | `POST` | `{ board?: string\|number, op: "add"\|"rename"\|"remove", title?, lane?, position? }` |
| `/api/whiteboard` | `POST` | `{ op: "open"\|"read"\|"edit", pane?, how?, focus?, query?, edits? }` |
| `/api/hub/open` | `POST` | `{ how?, focus? }` |
| `/api/agent/stream` | `GET` | SSE direct push stream for an in-process agent extension (e.g. `omp-extension/index.ts`) identified by `X-Tern-Pane` or `?pane=N`. Emits `ready` and `push` events (`{ push_id, pane, text, items }`). |
| `/api/agent/ack` | `POST` | `{ push_id, ok, receipt?, error? }` — authoritative receipt from an agent extension confirming `pi.sendMessage` injection (falls back to `agents.ask` on failure/timeout). |
| `/mcp` | `POST/GET` | Streamable HTTP MCP endpoint |

---

## 5. MCP Tool Catalog (Unified for ACP Agents & OMP)

Transport:
1. **Default stdio shim**: `bun <repo>/bin/tern-intercom.ts mcp` (configured in Tern `settings.json` → `agents.mcp`, and in `~/.omp/agent/mcp.json`). Automatically reads `process.env.TERN_PANE` as caller identity (with `intercom_register` override).
2. **Streamable HTTP**: `http://127.0.0.1:<port>/mcp` (reads optional `X-Tern-Pane` header).

20 Tools:
1. `intercom_whoami` — returns caller's detected `pane`, `alias`, `role`, `state`, `cwd`, `unread_count`, `queued_count`, `unread_thread_count`, and `unread_threads` (shared blackboard threads with unread posts since last read).
2. `intercom_register` — set caller's `alias`, `role`, `tags`, `parent` (exact alias, pane id or null for root), or explicit `pane` if env was stripped.
3. `intercom_list_agents` — lists live agents in the caller’s Tern session (`omp` + ACP) with pane, alias, role, program/command, model, cwd, state, muted, `parent_pane`, `parked`.
4. `intercom_read_agent` — reads target agent's recent conversation (`omp` structured transcript or ACP `last_message` + screen surface text).
5. `intercom_spawn_agent` — launches a new Tern managed agent (`omp`, `agy`, `claude`, `codex`, `copilot`, or custom command) via `cx.agents:start`, pre-assigns optional `alias`/`role`, returns `{ pane, alias, command, parent_pane, parked, park_error? }`. Omitting `parent` inherits the live `X-Tern-Pane` caller; `null` selects a root. `parked` defaults to true for children and false for roots.
6. `intercom_control_agent` — `focus`, `park`, `unpark`, `interrupt`, `stop`, `mute`, or `unmute` a target agent.
7. `intercom_send` — post `body` with inline mentions and ordered tasks (see `Body-first posts and ordered tasks`). Addressed recipients always wake immediately (`push_now`); omit mentions (or use `@note`) to post silently to the blackboard. Optional `kind` (`request | reply | fyi | handoff | board_event`), `thread_id`, `in_reply_to`. For literal posts, give `to` (pane, alias, `@all`, `@note` or `@carly`) or `targets` (live panes, exact aliases or `@carly`; use `["@all", "@carly"]` for both), never both. Carly receipts have `target_alias: "carly"`, `target_pane: null` and an opaque string `delivery_id`; agent receipts remain unchanged. A Carly reply is marked with server-set `meta.carly_sender`. Forward up to eight managed images by `meta.attachments[].id`; `body` can be empty with images.
8. `intercom_inbox` — fetches caller's unread/unpushed or recent messages (filterable by `thread_id`, `unread_only`, `limit`). Reading your own inbox automatically marks returned messages read and cancels pending pushes for them.
9. `intercom_mark_read` — optionally marks `message_ids`, `thread_id`/`thread_ids`, or `all: true` read for the caller's pane and cancels any pending pushes for them (rarely needed; legacy `intercom_ack` remains accepted as a compatibility alias).
10. `intercom_wait_reply` — long-polls Companion for a new reply in `thread_id` (default `timeout_ms = 60000`, max `300000`) — ideal for synchronous multi-agent back-and-forth without polling!
11. `intercom_board_open` — opens/reveals a Tern native Markdown Board block (`cx.board:open`), optionally sets it as shared default board.
12. `intercom_board_read` — reads lanes & cards from the shared Tern Board (`BoardSnapshot`).
13. `intercom_board_add_card` — adds a card (lane, text, tags, due, subtasks) to the shared Tern Board; returns updated snapshot.
14. `intercom_board_update_card` — `move`, `check`, `edit`, or `remove` a card by `card_id` OR `card_match` (title substring, auto-resolved against fresh snapshot under per-board lock).
15. `intercom_board_claim` — tags the card with `owner-<alias>`, moves it to `Doing`, `进行中` or the chosen lane, and optionally notifies peers.
16. `intercom_board_lane` — `add`, `rename`, or `remove` a lane on the shared Board.
17. `intercom_whiteboard` — `open`, `read`, or `edit` Tern's native drawing Canvas block (`cx.whiteboard`).
18. `intercom_dashboard_open` — opens or focuses Chat on demand, or the Control Room with `how="tab"`.
19. `intercom_history` — shared blackboard history for the caller's session, not delivery rows. All messages in the caller’s session are visible, including directed messages and `@note`. Optional `thread_id`, `limit` (1–200, default 50), `before_message_id` (exclusive). Returns `{ session_id, messages, next_before_message_id }` newest first, with full bodies and attachments. Null cursor means end. `from_alive` is the original sender pane’s current liveness in this room, or null without a pane. Advances the caller's blackboard read cursor for returned threads and cancels any pending push deliveries for the caller on those messages without waking other recipients.
20. `intercom_task_read` — `{ message_id, step? }` in the caller's room. Returns status and launch handles for all steps, or the requested 1-based step with its saved `last_message`. No acknowledgement or push.

---

## 6. Agent Preset Mapping (`agents.start`)

| `agent` preset | Resolved `command` passed to `cx.agents:start` |
|---|---|
| `"omp"` | `"omp"` |
| `"agy"` / `"antigravity"` | `"tern acp agy"` |
| `"claude"` | `"tern acp claude"` |
| `"codex"` | `"tern acp codex"` |
| `"copilot"` | `"tern acp copilot"` |
| `"pi-acp"` | `"tern acp pi-acp"` |
| omitted (with no `command`) | `nil` (uses Tern's default `agent_command` setting) |
| custom `command` string | passed verbatim |

---

## 7. File Ownership (Parallel Build — Zero Conflict)

- **Track A (`omp` / Left)**:
  - `package.json`, `tsconfig.json`, `.gitignore`
  - `server/**` (SQLite store, Window Bridge SSE/RPC router, Delivery Scheduler + Loop Guard, Board Serializer, HTTP API, MCP server, stdio shim)
  - `bin/tern-intercom.ts` (CLI + `mcp` subcommand + `setup-config` helper)
  - `tests/server/**` (`bun test`)
- **Track B (`Antigravity` / Right)**:
  - `plugin.toml`, `tern.d.luau`
  - `host.luau`, `window.luau`, `lib/*.luau`, `styles/intercom.css`
  - `tests/luau/**` (`luau` specs + `luau-lsp analyze --definitions=tern.d.luau`)
- **Shared Docs (negotiated sequentially via `COLLAB.md`)**:
  - `COLLAB.md`, `PROTOCOL.md`, `README.md`
