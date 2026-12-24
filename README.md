# tern-intercom

Multi-agent intercom for [Tern](https://tern.sh) connecting `omp`, Tern-managed ACP agents (`agy`, `claude`, `codex`, `copilot`, `pi-acp`, custom ACP), and Carly. Stay ambient with bottom status pills and independent Widget Bar widgets, or open Geist-sans **Agents** and **Chat** panels on demand (floating glimpse, slide-out sidebar, corner PiP, or **Control Room** tab). Shared tasks and diagrams live natively in Tern’s `cx.board` and `cx.whiteboard`.

![Live Panorama — Antigravity ACP agent with PiP Agents hierarchy, slide-out Intercom Chat sidebar, parked omp child card, and ambient bottom bar](docs/screenshots/panorama.png)

## Quick Install (macOS & Linux)

**Prerequisites:** [Tern](https://tern.sh) and [Bun](https://bun.sh) (`curl -fsSL https://bun.sh/install | bash`). `tern-intercom` has **zero runtime npm dependencies** — Bun runs `server/main.ts` and `bin/tern-intercom.ts` directly with no `bun install` or build step.

### Option A: Install via Tern Plugin Manager (Recommended)

```sh
tern plugin install github.com/dbydd/tern-intercom
```

On load, `host.luau` starts and supervises the Bun companion automatically, and `window.luau` auto-registers `tern-intercom` in Tern’s `agents.mcp` so all Tern ACP agents immediately get all **22** Intercom MCP tools.

To also install the `~/.local/bin/tern-intercom` CLI launcher, configure `omp` MCP (`~/.omp/agent/mcp.json`), and link the `omp-extension` direct-push channel (`~/.omp/agent/extensions/tern-intercom`), run **`Intercom: Setup CLI & MCP…`** from Tern’s Command Palette — or run:

```sh
bun "$(tern plugin dir)/tern-intercom/bin/tern-intercom.ts" setup
```

### Option B: Local Clone (Development)

```sh
git clone https://github.com/dbydd/tern-intercom.git
cd tern-intercom
bun bin/tern-intercom.ts setup --link
```

### Verify, Troubleshoot & Uninstall

```sh
tern-intercom setup --check      # verify bun, plugin, companion, launcher, Tern/omp MCP & omp-extension
tern-intercom setup --dry-run    # preview changes without writing
tern-intercom setup --uninstall  # remove launcher, MCP entries, omp-extension symlink & plugin
tern-intercom config-snippets    # print manual JSON snippets and omp-extension symlink command
```

- **Idempotent & safe:** `setup` preserves existing Tern/`omp` settings and disabled entries, auto-detects Tern’s bundled `omp` even before `~/.omp/agent` exists, auto-repairs stale script paths, and writes a GUI-PATH-safe launcher (`~/.local/bin/tern-intercom`). Add `~/.local/bin` to `PATH` to invoke `tern-intercom` directly from shells.
- **Custom `bun` / `tern` paths:** Companion and launcher automatically probe `$TERN_INTERCOM_BUN`, `$BUN_INSTALL/bin/bun`, `~/.bun/bin/bun`, `~/.local/bin/bun`, `~/.mise/shims/bun`, `~/.asdf/shims/bun`, `/opt/homebrew/bin/bun`, `/usr/local/bin/bun`, `/home/linuxbrew/.linuxbrew/bin/bun`, `/usr/bin/bun`, and `PATH`. If Bun is installed in another location, set `TERN_INTERCOM_BUN=/path/to/bun`.

## Visual Tour

| Control Room (Agents 1/3 + Chat 2/3) | Floating Chat (`@mention`, `@note`, `#resource`, images) |
|---|---|
| ![Control Room](docs/screenshots/control-room.png) | ![Floating Chat Peek](docs/screenshots/chat-mention-peek.png) |
| **Floating Agents (Hierarchy & Parked Deck)** | **Ambient Widgets & Slide-Out Sidebar beside Board** |
| ![Floating Agents Peek](docs/screenshots/agents-hierarchy-peek.png) | ![Ambient Widgets and Sidebar](docs/screenshots/ambient-widgets-sidebar.png) |

## Architecture

- **Agents (`omp`, ACP via `tern acp <preset>`, Carly, external MCP)** connect over stdio (`tern-intercom mcp`, inheriting `$TERN_PANE`) or Streamable HTTP (`/mcp`).
- **Bun Companion Daemon** (`127.0.0.1` + 64-hex token in `<DATA_DIR>/server.json`, SQLite WAL) owns session-scoped registry/lineage, serial delivery scheduling + digest merging, 8-hop Loop Guard, `@task(...)` orchestration, managed image attachments (8/msg, 10 MiB max), `#resource` resolution, and per-board serialized mutation queues.
- **Tern Luau Plugin** (`plugin.toml`, `host.luau`, `window.luau`) supervises the companion, bridges `cx.agents` / `cx.board` / `cx.whiteboard` / `cx.layout` / native resources over SSE RPC, renders Geist-sans **Agents** and **Chat** blocks, exports 16 `tern.carly` APIs, and drives bottom status pills + 3 independent Widget Bar widgets.

## Core Capabilities

### Panels, Status Entry & Ambient Widgets
- **On-demand Geist-sans panels:** Open **Agents** or **Chat** as floating peeks (`glimpse`), slide-out right sidebars (persisted widths), corner PiP floats (`pip`), or a dedicated **Control Room** tab (1/3 Agents + 2/3 Chat).
- **Always-on status & widgets:** Bottom status bar shows live agents, quick **`Chat`** entry (unread/queued/paused), and board progress. Via **Edit widgets…** in Tern’s Command Palette (`Cmd+J` toggles the bar on macOS), independently place **Intercom Agents** (tree hover card + 1-click `Peek`/`Spawn`/`Pause`/`Unpark`/`Focus`/`Msg`/`Mute`), **Intercom Chat** (feed + `Peek`/`Sidebar`/`Send`/`Reply`), and **Intercom Board** (`ring`/`bar`/`text` progress + `Open`/`+ Card`/`Canvas`).

### Messaging, Direct Push & Peripheral Awareness
- **Inline `@mention` & `@note`:** Type `@` (or `Tab`) in Chat for caret-anchored completion by alias (including CJK like `@小基米`) or pane number. Mention one or multiple agents, `@all` for live agents, `@carly` for Carly, or escape literal `@` with `\@`; emails and bare `@` stay literal. With no recipient (or `@note`, `kind="fyi"`), posts are silent room notes that never wake agents.
- **Direct push for `omp` + universal fallback:** Addressed messages always wake/interrupt recipients immediately (`push_now`). For `omp` panes with the bundled `omp-extension` linked (`~/.omp/agent/extensions/tern-intercom`, installed by `setup`), Companion pushes directly over SSE (`/api/agent/stream`) and injects via `pi.sendMessage(..., { triggerTurn: true, deliverAs: "steer" })` with explicit `/api/agent/ack` receipts — never touching the user’s composer, draft, or overlays and adding zero `<irc>` boilerplate. ACP panes (and `omp` without the extension) fall back seamlessly to Tern’s `cx.agents:ask`. Refused prompts retry only affected recipients with bounded backoff; during backoff the recipient can also receive the digest on its next MCP tool call. `delivered` means the extension or Tern accepted the prompt, not that the agent answered.
- **Digest merge, guards & sync handoffs:** Queued messages collapse into one `[Intercom Inbox]` digest. Human approvals (`waiting_input`), muted panes, paused auto-push, and active `@task` captures hold automatic pushes. A per-thread **Loop Guard** caps agent exchanges at **8 hops** (with inline reset). `intercom_wait_reply` blocks synchronously on a thread and resolves immediately on reply without polling or double-pushing.
- **Peripheral unread awareness ("余光"):** Background blackboard posts never wake agents on their own. When an agent receives a push or calls an Intercom MCP tool, Companion passively appends a compact `[Blackboard activity]` note listing other threads with new posts since the agent’s last read. Skipped threads stay quiet until new posts arrive; `intercom_whoami` and `tern-intercom activity` list unread threads on demand.
- **Image attachments:** Paste from the macOS clipboard (`Cmd+V` or click the image button with empty path) or attach local image paths (PNG/JPEG/GIF/WebP; macOS also converts TIFF/BMP/HEIC) on any OS. Up to **8 images/message** (**10 MiB** each), removable preview tiles, native inline zoom viewer, and managed local file paths delivered to agents.

### Chained `@task(...)` Subtasks & Auto-Reclamation
Send a body-only `intercom_send` (omitting `to`/`targets`) to embed up to 16 sequential `@task(prompt)` markers alongside mentions:

```json
{
  "body": "首先是@task(查明测试失败原因)，然后是@task(根据上一步的结果修复)，@reviewer 注意一下。",
  "task": { "agent": "omp", "result": "inline" }
}
```

- Each `@task(...)` spawns a parked child in the sender’s cwd (or `task.cwd`). Stage N+1 receives Stage N’s output; trailing mentions run only after prior tasks succeed (`agent_finished.result = done`), while intermediate mentions receive the completed prefix. Escape examples with `\@task(...)`. Passing explicit `to` or `targets` bypasses mention/task parsing.
- Use `task.result: "inline"` (default, up to 4,096 chars) or `"handle"` (pane reference only). Inspect progress or saved step outputs via `intercom_task_read(message_id, step?)`, or live transcripts via `intercom_read_agent`.
- **Automatic cleanup:** Finished parked `@task` panes are stopped via `agents.stop` after a **5-minute** idle grace period or once more than **2** finished parked task panes accumulate in a session (oldest first), while preserving saved outputs in `intercom_task_read`. Unparking, focusing, messaging, aliasing, or spawning a child under a task pane permanently promotes it to a regular agent; `intercom_read_agent` refreshes its grace window.

### Tern Resource Placeholders (`#ref`), TSP Folding & Carly Briefing
- **Native `#<kind>[.<ref>]` citations:** Type `#` in Chat (or include `#ref` in `intercom_send`) to autocomplete and cite live Tern resources: `#board` (`#board.TODO.md`, `#board.TODO.md.Doing`), `#whiteboard`, `#doc` (`#doc.README.md.L40`), `#pane` (`#pane.12.sel`), `#notebook` (`#notebook.18.cell_2`), `#browser`, `#git`, `#db`, `#session` (escape literal `#` with `\#`). Messages render clickable resource chips that open/focus the native Tern pane, and agents receive inspect hints for `intercom_list_resources` / `intercom_resource_read`.
- **Native TSP folding:** Chat automatically folds JSON payloads into interactive JSON trees and long fenced code/log blocks into expandable native TSP sections.
- **Message Carly & Plain-Language Briefing:** Address `@carly` in Chat or `intercom_send` (`@all @carly` includes both; neither `@all` alone nor `@note` wakes Carly). Requests are framed as untrusted data and answered via `plugins['tern-intercom'].reply(message_id, body)` (Carly can inspect pending requests via `inbox({alias = "@carly"})`). Click **Briefing** in Chat (or run `Intercom: Ask Carly for Briefing`) to ask Carly to publish a pinned 3-line plain-language summary at the top of Chat via `plugins['tern-intercom'].publish_briefing(summary)`.
- **Customizable Harness Avatars:** Chat renders harness avatars from `resources/` (`agy.png`, `claude.png`, `codex.png`, `deepseek.jpg`; `omp` picks deterministically between `deepseek` and `codex` per session seed). Click the avatar icon in Chat (or run `Intercom: Customize Chat Avatars…`) to import custom images from path or clipboard into `<plugin-data>/avatars/` per harness, alias, `carly`, or `human`, with instant live reload and reset.

### Hierarchy, Parked Deck, Cross-Session Focus & Session Isolation
- **Lineage & tabs:** An agent’s alias displays on its Tern tab and window title (following the focused split pane; preserving custom tab names). `intercom_spawn_agent` inherits the caller as `parent` and starts children **parked** (`parked: true`) while roots stay visible (`parked: false`). Supports `parent: null` / `--parent none`, cycle-safe rebinding, `park`/`unpark`, and persistent lineage across rename/exit/restart (stopping a parent never stops children).
- **Cross-session Agents view:** **Agents** surfaces current-session hierarchy and other sessions’ agents; pressing `Enter` focuses/unparks local panes or switches sessions via cross-session focus.
- **Room isolation & shared blackboard:** Each named Tern session has an isolated Intercom room (aliases, roster, chat, queue controls, default board). Direct `@mention` controls who wakes, not visibility — all messages in a room are visible via `intercom_history` (newest first, `before_message_id` cursor, auto-advances read cursor). Clear a room’s chat, pending deliveries, and unreferenced history images via `Intercom: Clear This Session's Chat History…` or `tern-intercom history clear --yes`.
- **Native Board & Whiteboard:** Serialized per-board mutation queue over standard Tern Markdown Kanban boards (`TODO.md` or custom path) with resilient `card_match` lookup and `intercom_board_claim` (`owner-<alias>` tag + move to `Doing`/`进行中`); collaborative drawing via `intercom_whiteboard`.

## Palette Commands & Panel Navigation

All 25 commands live under the **Intercom** group in Tern’s Command Palette and can be bound to any key chord in Tern’s `settings.json` (`keybinds`) as `plugin.tern-intercom.<id>`:

- **Panels:** `Intercom: Peek Chat (Floating)` (`peek_chat`), `Peek Agents (Floating)` (`peek_agents`), `Toggle Chat Sidebar` (`toggle_chat_sidebar`), `Toggle Agents Sidebar` (`toggle_agents_sidebar`), `Float Chat (Picture in Picture)` (`float_chat`), `Float Agents (Picture in Picture)` (`float_agents`), `Open Control Room Tab` (`open_control_room`)
- **Quick Messaging & Briefing:** `Quick Send Message…` (`quick_send`), `Quick Broadcast to All…` (`broadcast`), `Ask Carly for Briefing` (`briefing`), `Pause / Resume Auto-Push` (`toggle_pause`), `Flush Queued Pushes` (`flush_queue`), `Clear This Session's Chat History…` (`clear_history`)
- **Agents:** `Jump to Waiting Agent…` (`jump_waiting`), `Spawn Agent…` (`spawn_agent`), `Rename Agent Alias…` (`rename_alias`), `Mute / Unmute Agent…` (`toggle_mute_agent`), `Interrupt Agent…` (`interrupt_agent`), `Stop Agent…` (`stop_agent`)
- **Board, Whiteboard, Avatars & Setup:** `Quick Add Board Card…` (`quick_board_add`), `Open Shared Board` (`open_board`), `Open Shared Whiteboard` (`open_whiteboard`), `Customize Chat Avatars…` (`customize_avatars`), `Setup CLI & MCP…` (`setup_cli_mcp`), `Restart Companion` (`restart_companion`)

**Panel keys:**
- **Chat:** `@` / `#` / `Tab` autocomplete mentions or `#resources`, `Shift+Tab` filter threads, `Page Up`/`Page Down` scroll, `End` jump to latest, `Enter` send, `Shift+Enter` newline, `Esc` unwind menus/replies/filters then dismiss, `q` dismiss while browsing.
- **Agents:** `↑`/`↓` (`j`/`k`) browse (never mutates Chat’s target), `Enter` focus/unpark (or switch session), `d` toggle detail card, `m` compose to agent, `N` spawn child under selected parent, `Esc`/`q` dismiss.

## MCP Tools (22)

- **Identity & Discovery (4):** `intercom_whoami`, `intercom_register`, `intercom_list_agents`, `intercom_read_agent`
- **Lifecycle & Hierarchy (2):** `intercom_spawn_agent`, `intercom_control_agent` (`focus` | `park` | `unpark` | `interrupt` | `stop` | `mute` | `unmute`)
- **Messaging & Managed Tasks (6):** `intercom_send`, `intercom_task_read`, `intercom_history`, `intercom_inbox`, `intercom_mark_read`, `intercom_wait_reply`
- **Shared Native Board — `cx.board` (6):** `intercom_board_open`, `intercom_board_read`, `intercom_board_add_card`, `intercom_board_update_card`, `intercom_board_claim`, `intercom_board_lane`
- **Whiteboard, Panels & Tern Resources (4):** `intercom_whiteboard`, `intercom_dashboard_open`, `intercom_list_resources`, `intercom_resource_read`

## CLI & Development

```sh
# Status, roster & lineage
tern-intercom status
tern-intercom agents --refresh
tern-intercom register --alias lead --role orchestrator --parent none
tern-intercom spawn "$PWD" "Review failing test" --agent omp --alias reviewer
tern-intercom spawn "$PWD" "Inspect diff" --parent reviewer --visible --how split
tern-intercom unpark reviewer   # or: tern-intercom park reviewer

# Messaging, resources, board & panels
tern-intercom send 'Ready for review @reviewer #doc.README.md.L1'
tern-intercom send '@task(Check diff) @task(Review findings) @reviewer' --result handle
tern-intercom send reviewer "Ready for review" --kind handoff
tern-intercom inbox --all       # also: activity | mark-read --all | flush | history clear --yes
tern-intercom hub               # also: board open TODO.md | board claim "README" | whiteboard open

# Verification & bundling (repo checkout)
bun run test && bun run typecheck:ts && bun run typecheck:luau && bun run build
```

> A `park_error` on spawn means the agent pane started cleanly but parking failed; reuse the returned `pane` instead of respawning.

Full wire protocol & SQLite/RPC specification: [`PROTOCOL.md`](PROTOCOL.md).
