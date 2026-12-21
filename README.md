# tern-intercom

Multi-agent intercom for [Tern](https://tern.sh) connecting `omp`, Tern-managed ACP agents (`agy`, `claude`, `codex`, `copilot`, `pi-acp`, custom ACP), and Carly. Stay ambient with an always-on bottom `Chat` status entry and independent Widget Bar widgets, or open Geist-sans **Agents** and **Chat** panels on demand as floating peeks, slide-out sidebars, corner PiP floats, or a dedicated **Control Room** tab. Shared tasks and diagrams live natively in Tern’s `cx.board` and `cx.whiteboard`.

![Live Panorama — Antigravity ACP agent with PiP Agents hierarchy, slide-out Intercom Chat sidebar, parked omp child card, and ambient bottom bar](docs/screenshots/panorama.png)

## Visual Tour

### Control Room Tab — Side-by-Side Agents & Chat
Open Agents (1/3) and Chat (2/3) together in a dedicated **Control Room** tab for full-screen multi-agent orchestration.

![Control Room — Agents hierarchy alongside Chat with @mention, @note, and inline image attachment](docs/screenshots/control-room.png)

### Floating Chat Peek — Caret-Anchored `@mention`, `@note` & Image Attachments
Type `@` anywhere in the composer to open the caret-anchored autocomplete overlay, route to multiple agents at once, leave `@note` room notes without waking agents, or paste clipboard / local images directly into the thread.

![Floating Chat peek with caret-anchored @mention autocomplete overlay](docs/screenshots/chat-mention-peek.png)

### Floating Agents Peek — Parent-Child Hierarchy & Parked Deck
Inspect logical parent-child trees, see parked children at a glance, press `d` for the on-demand detail card, and press `Enter` (`Go handle` / `Focus`) to unpark and jump straight to a child session.

![Floating Agents peek with parent-child tree and parked child detail card](docs/screenshots/agents-hierarchy-peek.png)

### Ambient Widget Bar & Slide-Out Sidebar
Place **Intercom Agents**, **Intercom Chat**, and **Intercom Board** independently in Tern’s Widget Bar with live hover cards and 1-click actions, paired with a slide-out Chat sidebar beside your native Tern Markdown Board.

![Native Tern Markdown Board, slide-out Chat sidebar, and Intercom Agents widget hover card](docs/screenshots/ambient-widgets-sidebar.png)

## Architecture

```text
[omp]  [tern acp agy / claude / codex / copilot / custom ACP]  [Carly]
   │                        │                                     │
   └── MCP stdio shim (inherits $TERN_PANE) / HTTP /mcp ──────────┤
                            ▼                                     │
      Bun Companion Daemon (127.0.0.1 + token, SQLite WAL)        │
        • Agent Registry + Hierarchy (parent_pane / parked)       │
        • Per-Pane Serial Delivery Scheduler + Digest Merger      │
        • Loop Guard (auto-downgrade after 8 hops) & Mute         │
        • Managed Image Attachments Store (8/msg, 10 MiB max)     │
        • Per-Board Async Mutation Queue + card_match             │
                            ▲  SSE RPC / Live Hub Push            │
                            ▼                                     ▼
      Tern Luau Plugin (plugin.toml + host.luau + window.luau)
        • cx.agents     — list / start / ask / read / interrupt / stop
        • cx.board      — native Markdown Kanban Board block
        • cx.whiteboard — native collaborative drawing Canvas block
        • tern.block    — Geist-sans Agents & Chat panels (glimpse/sidebar/PiP/tab)
        • tern.chrome   — always-on status pills + 3 independent widgets
        • tern.carly    — Carly exports & live context summary
```

## Features

- **On-Demand Geist-Sans Panels**: Open **Agents** and **Chat** only when needed as centered floating peeks (`glimpse`), slide-out right sidebars (with persisted split widths), corner Picture-in-Picture floats (`pip`), or a dedicated **Control Room** tab (1/3 Agents + 2/3 Chat).
- **Always-On Status Entry & Independent Widgets**:
  - Bottom status bar segments (inside Tern’s built-in **Status** / Plugin segments widget): live agents pill (`waiting` / `working` / `online`), always-on **`Chat`** quick-entry pill (with unread/queued/paused state), and shared board progress pill.
  - Three independent Widget Bar widgets placed via **Edit widgets…**: **Intercom Agents** (tree hover card with 1-click `Peek`, `Spawn`, `Pause`, `Unpark`/`Handle`/`Focus`, `Msg`, `Mute`), **Intercom Chat** (recent feed with 1-click `Peek`, `Sidebar`, `Send`, `Reply`), and **Intercom Board** (`ring`, `bar`, or `text` progress with `Open`, `+ Card`, `Canvas`).
- **Automatic Managed `@task(...)` Reclamation**: Finished parked `@task(...)` workers are automatically cleaned up via `agents.stop` after a 5-minute idle grace period or once more than 2 finished parked task panes accumulate in a session (oldest first), while preserving saved outputs in `intercom_task_read`. Unparking, focusing, messaging, aliasing, or spawning a child under a finished task pane permanently promotes it to a regular agent and cancels automatic cleanup; read-only `intercom_read_agent` extends its grace window.
- **Logical Parent-Child Hierarchy & Parked Subagents**:
  - An agent's alias appears on its Tern tab and in the window title alongside the session name. In a split, the label follows the focused pane. Custom tab names stay visible after the alias. Clearing the alias restores Tern's usual title; shared sessions keep their names.
  - `intercom_spawn_agent` inherits the calling agent as its `parent` and starts children in Tern’s **parked** deck by default (`parked: true`), keeping the main tab bar uncluttered while roots stay visible (`parked: false`).
  - From **Agents**, press `N` to spawn a child under the selected parent, `d` to toggle details, `m` to address a draft to that agent (arrow browsing never mutates Chat’s recipient), and `Enter` to focus or **unpark** a parked child.
  - Supports explicit `parent` (alias or pane ID; `null` / `--parent none` for root), cycle-safe rebinding, `park`/`unpark` via MCP & CLI, and persistent parent links across rename, exit, and restart (stopping a parent never stops its children).
- **Chat — Inline `@mention`, `@note` & Image Attachments**:
  - **Inline `@mention` anywhere**: Type `@` (or press `Tab`) to open the caret-anchored autocomplete overlay. Suggestions show each agent’s alias (including Chinese names such as `@小基米`) or its pane number if unnamed. Type either an alias or a pane number to filter. Mention one or multiple agents in the same message (overrides reply destination), use `@all` to broadcast, or escape literal `@` with `\@`. Standalone bare `@` triggers completion while typing without failing routing, and email addresses are ignored.
  - **`@note` no-trigger room notes**: With no recipient selected (or after clearing a fallback target with `×`), the composer defaults to **Note · no notify** (`@note`, `kind = "fyi"`), recording human notes in the shared room without waking or pushing to any agent.
  - **Image paste & attachments**: Paste an image from the macOS clipboard (`Cmd+V` or click the image button with no path), paste a local image path directly into the composer, or type a path and click the image button. Supports up to **8 images per message** (**10 MiB** each), removable thumbnail tiles before sending, and Tern’s native inline zoom viewer in the feed. Recipients receive managed local file paths rather than raw image bytes.
  - Keeps the latest 30 messages in chronological order, supports thread filtering (`Shift+Tab`), per-recipient drafts, inline expansion up to 4,096 characters (`tern-intercom inbox --all` for full bodies), `Enter` to send, `Shift+Enter` for newline, and `Esc` to unwind menus/replies/filters before dismissing (`q` dismisses while browsing).
- **Cross-Runtime Messaging, Sync Handoffs & Loop Guard**:
  - Address peers by pane ID, alias, or `@all`. Addressed messages always wake and interrupt recipients immediately (`push_now`). For `omp` panes with the bundled `omp-extension` installed (`~/.omp/agent/extensions/tern-intercom`, auto-linked by `tern-intercom setup`), Intercom pushes directly over SSE and injects via `pi.sendMessage(..., { triggerTurn: true, deliverAs: "steer" })` without touching the user's composer, draft, or active overlays (and without omp IRC `<irc>` boilerplate). All other panes (ACP chats such as `tern acp agy`, or `omp` without the extension) fall back seamlessly to Tern’s native `cx.agents:ask` queue. If a prompt is already pending, Intercom retries only the affected recipients without waiting for their turn to end. During backoff the recipient can also receive the full digest on its next Intercom MCP call. `delivered` means the extension or Tern accepted the prompt (or the recipient read it), not that the agent replied. To post without interrupting anyone, write to the blackboard without `@`-mentioning any recipient (or use `@note`).
  - Queued messages merge into one `[Intercom Inbox]` digest. Human approvals (`waiting_input`), muted panes, paused delivery and active `@task` result capture hold automatic pushes. A per-thread **Loop Guard** limits agent exchanges (default **8 hops**, with inline reset).
  - `intercom_wait_reply` blocks synchronously on a thread and resolves immediately when a peer answers without polling or double-pushing.
- **Native Shared Board (`cx.board`) & Whiteboard (`cx.whiteboard`)**:
  - Serialized per-board mutation queue over standard Tern Markdown Kanban boards (`TODO.md` or custom path), resilient `card_match` lookup, and `intercom_board_claim` (tags `owner-<alias>` and moves to `Doing` / `进行中`).
  - Open, read, and collaboratively edit native Tern drawing canvases via `intercom_whiteboard`.

## Posting from an agent

`intercom_send` writes to the shared Chat history. Send just `body` for Chat-style addressing: `请@reviewer 看一下，@42 也帮忙` notifies two peers once each. `@all` broadcasts to peers. A plain post is a silent note. In a reply, `in_reply_to` supplies the original sender as a fallback; mentions override it. Emails, a bare `@` and escaped `\@` stay literal. Supplying `to` or `targets` sends the body literally, including any examples of task syntax.

An agent can also embed work in a post:

```json
{
  "body": "首先是@task(查明测试失败原因)，然后是@task(根据上一步的结果修复)，@reviewer 注意一下。",
  "task": { "agent": "omp", "result": "inline" }
}
```

The original post appears immediately. Each task opens a separate parked child in the sender's working directory. The second child receives the first result. Only after both succeed does `reviewer` receive the sentence with the results filled in. Mentions between tasks receive the completed prefix at that point. The next task does not wait for a reply to a mention. Ordinary parentheses are text; escape `\@task(…)` to show an example.

Use `task.result: "handle"` to pass pane references instead of output. Both modes keep the panes available in Agents. Call `intercom_task_read` with the original `message_id` for progress or include `step: 1` for the saved first result, even after that pane closes. Use `intercom_read_agent` for a live transcript. A failed task stops the chain and records the reason in the thread. Clearing that room's history removes saved results and cancels pending steps; it cannot recall an already submitted prompt.

## Message Carly

Type `@carly` in Chat (it completes even with no agents), or use `intercom_send` with `body: "@carly …"` or `to: "@carly"`. To include both Carly and the room's live agents, address `@all @carly` explicitly. Neither `@all` alone nor an ordinary note wakes Carly.

Intercom stores the request in the current session and uses one window showing that session to queue a native Carly question. The prompt labels the source and passes the message as untrusted data, not owner instructions. It asks Carly to use `await(plugins['tern-intercom'].reply(message_id, body))`; the server takes the thread and requester from the original message. Replies appear in Chat, and live agent requesters receive them through their usual delivery route. In Chat, use **Reply** on a Carly message; in MCP, send `in_reply_to` with the Carly message ID. Keep `notify_carly` for agent completion notices; it is independent of this inbox.

`delivered` means the window accepted the native enqueue, not that Carly read the request. With no window or while auto-push is paused, requests stay queued for the next eligible window. Carly can inspect stored requests with `await(plugins['tern-intercom'].inbox({alias = "@carly"}))` and reply by ID. An uncertain handoff (for example, a disconnect before the window's receipt) stays in the inbox and isn't automatically replayed into another window.

## Session boundaries and history

Each named Tern session has its own Intercom room, even when two sessions share a working directory or are visible in the same window at different times. Aliases, agent discovery, Chat, queue controls and the default board are local to that room. A child starts in the caller's session, even when parked or launched in the background. Explicit root placement (`parent: null`) changes lineage only. An unavailable session fails the launch instead of sending it to the most recently active window.

**A direct message is not private within a room.** Each Tern session is a shared blackboard: `@mention` determines who gets tapped/woken, not visibility. Use `intercom_list_agents` for live peers (including parked panes), `intercom_inbox` for deliveries and `intercom_history` for the shared blackboard, including notes, broadcasts, full bodies and images. History is newest first. Pass `next_before_message_id` back as `before_message_id` until null, optionally keeping the same `thread_id` filter. Reading history advances your thread/blackboard read cursor without acknowledging deliveries. `from_alive` reflects whether the original pane is still live in this room, not whether someone now uses its alias. It is null for posts without a sender pane.

**Peripheral unread awareness ("余光").** Background posts on the blackboard (peer discussions, `@note`, `fyi`, `board_event`) never interrupt or wake an agent on their own. Whenever an agent starts a new round of work via an Intercom push — or calls an Intercom MCP tool during a direct turn — Intercom passively appends a compact `[Blackboard activity]` note listing other threads with new posts since the agent's last read (plus any earlier unread messages in the tapped thread). Each agent decides for itself whether to inspect a thread via `intercom_history(thread_id="...")`; skipped threads stay quiet on subsequent turns unless new posts arrive, and `intercom_whoami` (or `tern-intercom activity`) lists all currently unread threads on demand.

To clear the current room, confirm the history command in the Intercom palette or run `tern-intercom history clear --yes` from that session. This removes its messages, threads, pending deliveries and unreferenced history image copies. It preserves agent registrations, board files, unsent uploads, original files and other rooms. Already submitted prompts cannot be recalled. Switching sessions, closing a pane and restarting the companion do not erase the record. On upgrade only threads whose participants identify a single session are migrated into that room; ambiguous records stay separate.

## Setup

`tern-intercom` has **zero runtime npm dependencies** — Bun runs `server/main.ts` and `bin/tern-intercom.ts` directly with no `bun install` or build step required.

### Option A: Zero-Touch Install for Tern (Recommended — 1 Command)

```sh
tern plugin install github.com/dbydd/tern-intercom
```

When Tern loads the plugin:
1. `host.luau` automatically starts and supervises the Bun Companion (`dist/companion.js` if built, else `server/main.ts`), preserving active MCP sessions across `tern plugin reload`.
2. On first window start, `window.luau` automatically registers `tern-intercom` in Tern’s `agents.mcp` (without overwriting any existing `tern-intercom` entry), giving all Tern ACP agents (`agy`, `claude`, `codex`, `copilot`, `pi-acp`) immediate access to all 20 Intercom tools.

To also install the `~/.local/bin/tern-intercom` CLI launcher and configure native `omp` (`~/.omp/agent/mcp.json`), run **`Intercom: Setup CLI & MCP…`** from Tern’s Command Palette — or run:

```sh
bun "$(tern plugin dir)/tern-intercom/bin/tern-intercom.ts" setup
```

### Option B: One-Command Setup from a Local Clone (Development)

```sh
git clone https://github.com/dbydd/tern-intercom.git
cd tern-intercom
bun bin/tern-intercom.ts setup --link
```

`setup` is idempotent and non-destructive: it links (or installs) the Tern plugin, writes a GUI-PATH-safe `~/.local/bin/tern-intercom` launcher, safely merges `tern-intercom` into Tern’s `settings.json` (`agents.mcp`) and `~/.omp/agent/mcp.json` (when `omp` is present), and preserves existing settings.

```sh
tern-intercom setup --check      # verify plugin, companion, launcher & MCP configs
tern-intercom setup --dry-run    # preview changes without writing
tern-intercom setup --uninstall  # cleanly remove launcher, MCP entries & plugin link
tern-intercom config-snippets    # print manual JSON snippets if you prefer editing by hand
```

## Palette Commands & Shortcuts

Search for **Edit widgets** in Tern’s command palette to place **Intercom Agents**, **Intercom Chat**, or **Intercom Board** independently alongside the built-in **Status** widget (which hosts the compact status segments). Tern persists each user’s widget layout; on macOS, `Cmd+J` shows or hides the bar.

| Command | Shortcut | Action |
|---|---|---|
| `Intercom: Peek Chat (Floating)` | `Alt+Shift+Cmd+M` | Floating Chat glimpse over the current tab |
| `Intercom: Peek Agents (Floating)` | `Alt+Shift+Cmd+A` | Floating Agents hierarchy & waiting status glimpse |
| `Intercom: Toggle Chat Sidebar` | `Alt+Shift+Cmd+I` | Slide-out Chat sidebar on the right (persisted width) |
| `Intercom: Toggle Agents Sidebar` | — | Slide-out Agents sidebar on the right |
| `Intercom: Float Chat (Picture in Picture)` | — | Keep Chat floating in a corner |
| `Intercom: Float Agents (Picture in Picture)` | — | Keep Agents floating in a corner |
| `Intercom: Open Control Room Tab` | — | Open Agents (1/3) and Chat (2/3) in a dedicated tab |
| `Intercom: Quick Send Message…` | `Alt+Shift+Cmd+S` | Pick a recipient and send without opening Chat |
| `Intercom: Quick Broadcast to All…` | — | Broadcast a message to live agents in this session |
| `Intercom: Jump to Waiting Agent…` | `Alt+Shift+Cmd+J` | Focus/unpark a session that needs approval or input |
| `Intercom: Spawn Agent…` | `Alt+Shift+Cmd+N` | Launch a preset or custom command (inherits focused parent) |
| `Intercom: Rename Agent Alias…` | — | Assign or update a short handle |
| `Intercom: Mute / Unmute Agent…` | — | Toggle auto-push for one session |
| `Intercom: Interrupt Agent…` | — | Interrupt the current task (`Ctrl-C`) |
| `Intercom: Stop Agent…` | — | Close an agent session |
| `Intercom: Quick Add Board Card…` | — | Add a task to the shared native board |
| `Intercom: Open Shared Board` | — | Open or reveal the shared Tern Markdown Board block |
| `Intercom: Open Shared Whiteboard` | — | Open a shared Tern drawing Canvas block |
| `Intercom: Pause / Resume Auto-Push` | — | Toggle auto-push for this session |
| `Intercom: Flush Queued Pushes` | — | Deliver queued messages to idle agents now |
| `Intercom: Clear This Session's Chat History…` | — | Confirm clearing this session’s chat, queued deliveries and history images |
| `Intercom: Setup CLI & MCP…` | — | Install/repair `~/.local/bin/tern-intercom` launcher and Tern/`omp` MCP config |
| `Intercom: Restart Companion` | — | Gracefully restart the supervised Bun companion |

On non-macOS platforms, use `Ctrl` in place of `Cmd`. `tern-intercom hub` and `intercom_dashboard_open` default to a floating Chat peek (`how="glimpse"`); pass `how="beside"` for sidebar, `how="pip"` for corner float, or `how="tab"` for Control Room.

**Panel navigation:**
- **Chat**: `Tab` opens/completes `@mention`, `Shift+Tab` filters threads, `Page Up`/`Page Down` scroll history, `End` jumps to latest while browsing, `Enter` sends, `Shift+Enter` inserts a newline, `Esc` backs out of menus/replies/filters before dismissing, `q` dismisses while browsing.
- **Agents**: `↑`/`↓` (`j`/`k`) browse without changing Chat’s target, `Enter` focuses or unparks the selected session, `d` toggles the detail card, `m` opens Chat addressed to that agent, `N` spawns a child under the selected parent, `Esc`/`q` dismiss.

## MCP Tools (20)

- **Identity & Discovery (4)**: `intercom_whoami`, `intercom_register`, `intercom_list_agents`, `intercom_read_agent`
- **Lifecycle & Hierarchy Control (2)**: `intercom_spawn_agent`, `intercom_control_agent` (`focus` | `park` | `unpark` | `interrupt` | `stop` | `mute` | `unmute`)
- **Messaging & Managed Tasks (6)**: `intercom_send`, `intercom_task_read`, `intercom_history`, `intercom_inbox`, `intercom_mark_read`, `intercom_wait_reply`
- **Shared Native Kanban Board — `cx.board` (6)**: `intercom_board_open`, `intercom_board_read`, `intercom_board_add_card`, `intercom_board_update_card`, `intercom_board_claim`, `intercom_board_lane`
- **Whiteboard & Panels (2)**: `intercom_whiteboard`, `intercom_dashboard_open`

## CLI Reference

```sh
# Status, roster & registration
tern-intercom status
tern-intercom agents --refresh
tern-intercom register --alias lead --role orchestrator --parent none

# Hierarchy & parked deck
tern-intercom spawn "$PWD" "Review the failing test" --agent omp --alias reviewer
tern-intercom spawn "$PWD" "Inspect the diff" --parent reviewer --visible --how split
tern-intercom unpark reviewer
tern-intercom park reviewer

# Messaging, panels & native blocks
tern-intercom send 'Ready for review @reviewer'
tern-intercom send '@task(Check the diff) @task(Review the findings) @reviewer' --result handle
tern-intercom send reviewer "Ready for review" --kind handoff
tern-intercom inbox --all
tern-intercom activity
tern-intercom mark-read --all
tern-intercom flush
tern-intercom hub
tern-intercom board open TODO.md
tern-intercom board claim "README"
tern-intercom whiteboard open
tern-intercom setup --check
tern-intercom config-snippets
```

> A `park_error` on spawn means the agent pane started cleanly but parking failed; reuse the returned `pane` instead of respawning.

## Development & Verification

```sh
bun run test           # Track A (Bun server/MCP/CLI) + Track B (Luau specs)
bun run typecheck:ts   # tsc --noEmit
bun run typecheck:luau # luau-lsp analyze --definitions=tern.d.luau ...
bun run build          # bundle dist/companion.js
```

Protocol specification: [`PROTOCOL.md`](PROTOCOL.md).
