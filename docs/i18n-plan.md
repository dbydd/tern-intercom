# tern-intercom i18n plan

Status: **catalogs reviewed and polished by `agy-right`; ready for Luau wiring**.
Artifacts: `locales/en.toml` (source of truth), `locales/zh-CN.toml` (gatekept), this plan.

### `agy-right` Translation Gatekeeping Decisions (Applied to `locales/zh-CN.toml`)
- **Parked / Unpark terminology**: Standardized to `已停靠` / `唤回` (avoiding `已挂起` / `恢复`, which implied process suspension and collided with `Resume` auto-push).
- **`@note` room notes**: Standardized to `留言` / `仅留言 · 不通知` (replacing `备注`, matching natural chat usage).
- **Thread vs Session**: Separated `thread` (`话题`) from agent `session` (`会话`).
- **Companion / Flush / Root / Worker / Settings**: Polished `伴生进程` → `后台服务`, `刷新队列失败` → `立即发送失败` / `已推送排队消息`, `根` → `根节点`, `区块` → `面板`, `受管 worker` → `受管智能体`, `设置 › Agents › 默认` → `设置 › 智能体 › 默认`, `\\@ 表示字面量` → `\\@ 输入字面 @`, and tightened `agents.queue_queued` to `{count}待`.

## 1. Source audit

| File | User-facing surface |
| --- | --- |
| `plugin.toml` | `name`, `description`, two `[[blocks]].title` |
| `lib/agents_view.luau` | pane title, header meta/badges/buttons, table heads, detail card KV + actions, confirm strip, offline/waiting/empty cards, key legend, dock links |
| `lib/chat_view.luau` | pane title, recipient/author labels, thread picker, feed message status/actions, empty hints, composer placeholder/buttons/titles, toasts |
| `window.luau` | 21 palette commands + group, pick/prompt placeholders + ↵ legend labels, toasts, status-bar pills, 3 widget names/descriptions/rows/actions, transport errors |
| `host.luau` | hub connection notes, block-effect toasts, attachment error |

**Excluded on purpose** (see §7): protocol/wire values, ids, CSS/class names, JSON keys, log lines, `tern acp …` commands, product names, Carly `doc`/`sig` API text and `tern.carly.context`, board lane titles from user data.

## 2. Key taxonomy (262 leaves)

| Namespace | Keys | Covers |
| --- | ---: | --- |
| `manifest.*` | 4 | `name`, `description`, `blocks.agents.title`, `blocks.chat.title` |
| `common.*` | 47 | shared words/actions (`common.action.*` = lowercase verbs for toasts) |
| `state.*` | 2 | one ICU `select` for long (`label`) and short (`short`) agent states |
| `agents.*` | 50 | view chrome; `meta_labels.*` (5), `detail.*` (8) |
| `chat.*` | 46 | view chrome, recipients, messages, composer |
| `status.*` | 7 | bottom status-bar pills |
| `widget.*` | 15 | `agents` (5), `chat` (3), `board` (7) |
| `commands.*` | 22 | palette group + 21 command titles |
| `flow.*` | 25 | picker/prompt copy (18) + `flow.action.*` ↵ labels (7) |
| `toast.*` | 28 | success/info/warning/error toasts |
| `errors.*` | 16 | transport, block open, stream/auth errors |

Rules:
- **Leaf strings only, no leaf/table collisions.** `agents.meta_labels.*` is a table, `agents.card_meta` is the string (“{runtime} · {model}”); TOML cannot have both `agents.meta` as string and table.
- Reuse before adding: `common.agents/chat/detail/board/...` back every repeated button; `manifest.blocks.*.title` doubles as the widget name; `chat.note_author` and `chat.direction` are shared by the widget.
- Keys describe **role**, not English wording, so copy edits do not rename keys.

## 3. Message conventions

- **Interpolation**: `{name}`, `{count}`, `{lane}`, `{status}`; only `I18nArgs` scalars. Never interpolate raw protocol state (`waiting_input`); map it first.
- **Plural**: inline ICU in English (`{count, plural, one {# image} other {# images}}`). A leaf table keyed `one`/`other` (or `"=0"`) also works, but inline keeps `en`/`zh-CN` structurally identical and avoids zh-only `other` drift. Chinese has no plural inflection, so zh collapses to `{count} 张图片`; the placeholder still matches.
- **Select**: `state.label` / `state.short` replace four per-state keys:
  `{state, select, waiting_input {Needs input} working {Working} idle {Idle} exited {Exited} other {Idle}}`.
- **No apostrophes in ICU strings.** `{name}'s` needs ICU quoting rules; confirm copy is rephrased (“Close the block for {name}…”).
- **Spaces are significant.** `agents.waiting_note` starts with a lowercase clause and the renderer inserts one space after the strong name span; do not trim.
- **Glyphs stay in the format string**: `→`, `×`, `·`, `…`. Translators may reorder them; the args stay.
- **`tern.i18n.ago`**: replace the hand-rolled `now/5s ago/3m ago/2h ago/1d ago` in `util.format_rel_time` at the view boundary with `ago(ts_ms/1000, { now = now_ms/1000, form = "compact" })`. Keep `util.format_rel_time` as the no-host fallback (no spec asserts it today).
- **`tern.i18n.number`**: use for user-visible counts in status pills, widget summaries, and queue values (`number(queued)`), so grouping follows the locale. Small counts pass through unchanged.
- **`tern.i18n.plural` / `list`** are optional; no current call needs `list` (names are joined with `, ` by design). If agent-name lists are localized later, use `list(names, { style = "and" })`.
- **`tern.i18n.t` miss behavior**: returns `args.default` or the key. `locales/en.toml` is complete, so a key leak means a typo; see the audit test in §6.

## 4. Luau wiring

### 4.1 `lib/i18n.luau` (new, pure)

```lua
-- zero tern references at load: specs run `luau` with no host globals
local M = {}
local api -- lazily resolved host tern.i18n
local probed = false

local function host()
  if not probed then
    probed = true
    local g = rawget(_G, "tern")
    api = if type(g) == "table" and type(g.i18n) == "table" then g.i18n else nil
  end
  return api
end

function M.t(key, args, default)
  local h = host()
  if h then return h.t(key, args) end
  return M.format(default or key, args) -- micro-ICU fallback
end
```

- `M.format` handles `{arg}`, `{arg, plural, …}` (`one`/`other`, `#`) and `{arg, select, …}`. It exists **only** for standalone `luau`/CLI; under Tern the host formatter is authoritative.
- `M.number(n)` → `host().number(n)` or `tostring(n)`; `M.ago(secs, now)` → `host().ago(...)` or `util.format_rel_time(secs*1000, now*1000)`.
- `M.state_key(protocol_state)` maps `waiting_input|working|idle|exited` to itself (unknown → `idle`) before `state.label`/`state.short`.

### 4.2 Injection choice

**Recommended:** views `require("./i18n")` and call `i18n.t(key, args, default)`. Least churn: `M.title(state, hub)`, `M.render(...)`, and the host block wrappers keep their signatures; shadow `t` per render if a caller ever needs a locale override.

Rejected alternative: add `t` to `RenderOpts` and every title signature. It is more testable in isolation, but touches ~40 call sites and forces every spec to build a stub `t`.

`default` is the English literal used by standalone specs. To stop catalog/default drift, add a Bun test that extracts `t("…", …, "…")` calls from `lib/*.luau`, `window.luau`, `host.luau` and asserts the third argument equals `locales/en.toml[key]` (and that every extracted key exists).

### 4.3 Call sites

| File | Wrap with `i18n.t` | Leave raw |
| --- | --- | --- |
| `window.luau` | command `title`/`group`; pick/prompt `placeholder` + `action`; `PickItem.label/detail`; toast text; `status` segment text; widget `name`/`description`, card labels/actions; `api_request`/route errors; block-not-ready | `tern-intercom://` routes, command ids, `CMD_PREFIX`, icon names, `@all` token, `tern acp …`, `"HTTP " .. code`, `"save alias"` becomes `flow.action.save_alias` |
| `host.luau` | `hub_note` values, toast text, `attachment_invalid` | log lines, `server.json`, entry paths, `/api/...` |
| `agents_view.luau` | title, header meta, badges, buttons, table heads, row suffixes, detail KV/values, confirm strip, cards, legend words, dock buttons | keycaps (`↑↓`, `↵`, `m`, `d`, `n`), tree prefixes (`├─`, `│`, `…`), `—`, pane ids |
| `chat_view.luau` | title, display labels, recipient hint, feed status/actions, empty hints, composer placeholder/buttons/titles, toasts/errors | `@all`/`@note` tokens, `@` mention grammar, `\@` escape, field ids (`dock.composer`), thread ids, image extensions |
| `util.luau` | `format_rel_time` fallback only | `agent_kind_label` raw command names, `short_pane_id` |

### 4.4 Locale event and manifest fallback

- **`locale` fires in the host half only** (`LocaleEvent { locale, prev, dir }`, delivered before the rerender). Register `tern.on("locale", ...)` in `host.luau`; do not add it to `window.luau`.
- In the host handler: `render_all_blocks()` and re-run the hub connection step so `hub_note` (a localized string cached at error time) is re-resolved. Widgets and open blocks rerender automatically.
- **Known limitation:** `tern.command({ title })` and `tern.chrome.widget({ name, description })` are registered once when the window VM loads. A locale change rerenders views but does not re-run `window.luau`, so palette/widget metadata keeps the load-time locale until the plugin or window reloads. Localized **manifest** metadata does not have this problem: Tern resolves `manifest.*` from the catalog per active locale, without Lua.
- **Manifest fallback is per field:** active locale → parents → `default_locale` (`en`) → base `name`/`description`/`title`. We keep the base English in `plugin.toml` and do not add `[l10n.*]`.
- `locales/` is auto-detected (`locales = "locales"` implicit); `load_dir` reads at most 64 files of 512 KiB each. No `plugin.toml` edit is needed.

### 4.5 Standalone `luau` specs

`tests/luau/*.luau` require `lib/*` directly; no `tern` global exists. Therefore:
- never index `tern` at module load — use the lazy `rawget(_G, "tern")` probe above;
- `M.t` must return the **default** string when the host is absent, or `M.format(default, args)` for ICU;
- specs that pin English today: `agents_view.title == "Agents · 1 waiting"`, KV labels `Parent`/`Children`/`Placement`, `Root`/`Visible`/`None`/`Unpark & Focus`; `chat_view` `"Note"`, `"You · Note"`, `"left → right"`, button text `"Note"`. Keep fallback case and spacing identical.
- `Mini-ICU` is the only formatting path in specs; add direct unit tests for `{name}`, plural `one`/`other`, `#`, and select defaults.

## 5. Coverage map (examples)

| Source | Key(s) |
| --- | --- |
| `state_visual` | `state.label` |
| `agents.title` | `agents.heading_waiting` (or `common.agents`) |
| header `"2 online · 1 working"` | `agents.meta_labels.online/working` |
| `"%dq"` queue cell | `agents.queue_queued` |
| detail `"%d queued · %d unread"` | `agents.queue_value` |
| confirm strip | `agents.confirm_{stop,interrupt}_{title,desc}` + `common.cancel` |
| `display()` | `common.everyone`, `common.note`, `chat.offline_agent` |
| `route()` note | `chat.note_recipient`; hint `chat.recipient_label` |
| composer | `chat.placeholder`, `chat.broadcast`, `chat.send_title`, … |
| status pills | `status.agents_waiting/working/idle`, `status.chat_*` |
| widgets | `widget.agents/chat/board.*`, `manifest.blocks.*.title`, `common.peek/spawn/pause` |
| palette | `commands.*` |
| toasts | `toast.*`, `errors.*` |

## 6. Verification performed

- `python3 -c "tomllib.load(...)"` parsed both files (Python 3.15 `tomllib`).
- Key parity: **262 / 262**, zero missing, zero extra.
- Placeholder parity: 70 placeholder tokens per catalog, identical argument sequences per key; zero mismatches. Chinese plural branches intentionally collapse to single interpolation.
- ICU structure: every `plural`/`select` has `other`, plural branches use CLDR categories or `=N`, braces balanced (0 problems).
- Baseline md5 of all `.luau` / `.ts` / `.css` / `package.json` / `plugin.toml` files recorded before writing; re-checked after (§9).

## 7. Strings that stay untranslated

`@all`, `@note`, `@mention` tokens; `#`; keycaps (`↑↓`, `↵`, `Esc`, `Shift+Tab`, `Ctrl-C`, `Enter`); icon names; CSS classes; protocol values (`waiting_input`, `working`, `idle`, `exited`, `mute`, `unmute`, `interrupt`, `stop`, `focus`, `delivery`, `kind`, `@note`); `tern-intercom://` routes; `tern acp agy|codex|copilot|pi-acp`; product names (Tern, Intercom, omp, ACP, Antigravity, Codex, Copilot, pi-acp); file names (`server.json`, `host.luau`, `TODO.md`); board lane titles from user data (including the `"Todo"` fallback lane — it is matched against the board, not displayed as UI chrome); Carly export `doc`/`sig`, `tern.carly.context`, logs, RPC error payloads; numeric-only formats (`{done}/{total}`, `—`, `×`, `+N`).

Pass-through text is not catalog-backed: `res.error` from `tern.fetch`, companion `decoded.error.message` bodies, and the generic `"HTTP " .. status` fallback reach toasts/`hub_note` as host-generated English. Only the wrapper text (`errors.auth_failed`, `errors.stream_closed`, …) is localizable.

## 8. Review callouts for `agy-right`

1. **Copy changes for ICU safety:** confirm descriptions rephrased to drop `{name}'s` (apostrophe is an ICU quote); zh `toast.agent_action_failed` becomes “智能体操作失败：{action}”.
2. **`flow.preset_default_detail`** zh keeps `Agents`: “设置 › Agents › 默认”. If Tern localizes that panel name, align it.
3. **Widget state case:** `state.label` capitalizes; the ambient bar previously showed raw lowercase (`idle`). Use `state.short` if compact lowercase is desired.
4. **`agents.queue_queued`** zh “{count} 待” widens the mono queue cell; check 96-col and narrow layouts.
5. **`errors.block_not_ready`** interpolates the technical block kind (`tern-intercom.chat`); consider mapping to `common.chat`/`common.agents`.
6. **Duplicate source variants preserved:** “Flushed queued deliveries” (window) vs “Flushed queued pushes” (host/chat); “Auto-push paused” vs “Intercom auto-push paused”. Decide whether to unify before wiring.
7. **`manifest.name`** stays “Tern Intercom” in zh (brand). `manifest.blocks.*.title` are translated.
8. **`chat.feed_noun`** is singular (“message”/“消息”); confirm Tern's scroll noun does not auto-pluralize.
9. **`@all (Broadcast)`** zh uses full-width parentheses: `@all（广播）`; the token itself is unchanged.
10. **Verify `state.*` select loads under Tern**: option names use `waiting_input` (ICU identifiers allow `_`). If the host parser rejects it, split into four keys (`state.needs_input/working/idle/exited`) without touching call sites.

## 9. Change guard

This directory has **no `.git`** (`git status` is unavailable). A baseline md5 over 31 source files (`.luau`, `.ts`, `.css`, `package.json`, `plugin.toml`) was recorded in `/tmp/i18n-baseline.md5` before writing; only `locales/en.toml`, `locales/zh-CN.toml`, and `docs/i18n-plan.md` were added. Apply the same guard after wiring: `md5` diff must show only intended files.
