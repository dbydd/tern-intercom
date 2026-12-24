--!strict
-- Host half for tern-intercom (protocol 2):
--   1. Supervises the Bun companion (`dist/companion.js` else `server/main.ts`),
--      preserving a healthy matching-version companion across `tern plugin reload`
--      and replacing one that still speaks an older protocol.
--   2. Opens one independent, scoped HubSnapshot stream per mounted block
--      (`GET /api/hub/stream` with `X-Intercom-Block: <pane>`). There is no shared
--      global snapshot and no legacy `/api/hub` fallback.
--   3. Defines two independent Geist-sans blocks (`mode = "screen", chat = false, font = "sans"`):
--        * `tern-intercom.agents` — backed by `lib/agents_view.luau`
--        * `tern-intercom.chat`   — backed by `lib/chat_view.luau` (`features = { "edit", "undo" }`)
--   4. Routes the selected agent to the window opening or focusing Chat.

local agents_view = require("./lib/agents_view")
local chat_view = require("./lib/chat_view")
local i18n = require("./lib/i18n")
local sse = require("./lib/sse")
local util = require("./lib/util")

local EXPECTED_VERSION = 2
local RESTART_KEY = "intercom.restart"
local RESTART_APPLIED_KEY = "intercom.restart_applied"
local PROBE_MS = 15000
local RESTART_POLL_MS = 2000
local GRACE_MS = 20000
local MAX_BLOB_BYTES = 10 * 1024 * 1024
local BLOB_RETRY_COOLDOWN_MS = 10000
local BLOCK_RETRY_START_MS = 500
local UNBOUND_NOTE_KEY = "errors.unbound"
local UNBOUND_NOTE = "Waiting for this block's Tern session…"

-- Supervisor state
local spawned = false
local spawned_at = 0
local failures = 0
local idle_failures = 0
local retry_at = 0
local retry_delay = 5000
local last_restart: any = nil
local unloading = false
local upgrading = false
local bun_missing = false
local prefer_source_entry = false
local spawn_generation = 0
local upgrade_retry_at = 0
local probe_timer: TimerHandle? = nil
local restart_timer: TimerHandle? = nil

type BlockKind = "agents" | "chat"
type BlockHub = { [string]: any }
type BlockLink = {
	pane: number,
	kind: BlockKind,
	cx: BlockCx,
	state: any,
	hub: BlockHub?,
	connected: boolean,
	session_id: number?,
	history_revision: number?,
	note: string?,
	note_key: string?,
	note_args: { [string]: any }?,
	note_default: string?,
	connecting: boolean,
	booting: boolean,
	backoff_ms: number,
	retry_timer: TimerHandle?,
	closed: boolean,
	focus_composer: boolean?,
	avatar_blobs: { [string]: string },
	avatar_failed_at: { [string]: number },
}

-- One entry per live mounted block; each owns its own scoped snapshot and stream.
local mounted: { [number]: BlockLink } = {}
local blob_cache: { [string]: string } = {}
local blob_failed_at: { [string]: number } = {}

local function now_ms(): number
	return math.floor(os.time() * 1000)
end

local function log_info(...: any)
	tern.log.info("tern-intercom[host]:", ...)
end

local function log_warn(...: any)
	tern.log.warn("tern-intercom[host]:", ...)
end

local function data_dir(): string
	return tern.plugin.data
end

local function server_path(): string
	return data_dir() .. "/server.json"
end

local function attachments_dir(): string
	return data_dir() .. "/attachments"
end

local function mime_default_ext(mime: string?): string
	if mime == "image/jpeg" then
		return "jpg"
	elseif mime == "image/gif" then
		return "gif"
	elseif mime == "image/webp" then
		return "webp"
	end
	return "png"
end

local function avatars_dir(): string
	return data_dir() .. "/avatars"
end

local function builtin_resources_dir(): string
	return tern.plugin.dir .. "/resources"
end

local AVATAR_EXTS: { { ext: string, mime: string } } = {
	{ ext = "png", mime = "image/png" },
	{ ext = "jpg", mime = "image/jpeg" },
	{ ext = "jpeg", mime = "image/jpeg" },
	{ ext = "webp", mime = "image/webp" },
	{ ext = "gif", mime = "image/gif" },
}

local function is_allowed_avatar_path(raw_path: string): boolean
	if string.find(raw_path, "..", 1, true) ~= nil or string.find(raw_path, "\0", 1, true) ~= nil then
		return false
	end
	local custom_prefix = avatars_dir() .. "/"
	local builtin_prefix = builtin_resources_dir() .. "/"
	return string.sub(raw_path, 1, #custom_prefix) == custom_prefix
		or string.sub(raw_path, 1, #builtin_prefix) == builtin_prefix
end

local function probe_avatar_in_dir(base_dir: string, norm: string, preferred_mime: string?): (string?, string?)
	if type(preferred_mime) == "string" and preferred_mime ~= "" then
		local pref_ext = mime_default_ext(preferred_mime)
		local p = base_dir .. "/" .. norm .. "." .. pref_ext
		if tern.fs.exists(p) then
			return p, preferred_mime
		end
	end
	for _, spec in ipairs(AVATAR_EXTS) do
		local candidate = base_dir .. "/" .. norm .. "." .. spec.ext
		if tern.fs.exists(candidate) then
			return candidate, spec.mime
		end
	end
	return nil, nil
end

local function resolve_avatar_file(key: string, hub: any): (string?, string?, string?)
	local norm = util.normalize_avatar_key(key)
	if norm == nil then
		return nil, nil, nil
	end
	if type(hub) == "table" and type(hub.avatars) == "table" then
		local item = hub.avatars[norm]
		if type(item) == "table" then
			local mime = if type(item.mime) == "string" and item.mime ~= "" then item.mime else "image/png"
			local ver = if type(item.version) == "string" then item.version else ""
			if type(item.path) == "string" and is_allowed_avatar_path(item.path) and tern.fs.exists(item.path) then
				return item.path, mime, ver
			end
			local base_dir = if item.source == "custom" then avatars_dir() else builtin_resources_dir()
			local probed_path, probed_mime = probe_avatar_in_dir(base_dir, norm, mime)
			if probed_path ~= nil then
				return probed_path, probed_mime or mime, ver
			end
		end
		return nil, nil, nil
	end
	-- Fallback when hub.avatars is unavailable (e.g. companion not yet restarted):
	-- check user custom dir first, then bundled resources/<harness>.<ext>.
	for _, base_dir in ipairs({ avatars_dir(), builtin_resources_dir() }) do
		local probed_path, probed_mime = probe_avatar_in_dir(base_dir, norm, nil)
		if probed_path ~= nil then
			return probed_path, probed_mime, ""
		end
	end
	return nil, nil, nil
end

local function resolve_avatar_blob(cx: BlockCx, key: string, hub: any): string?
	local entry = mounted[cx.pane]
	if entry == nil then
		return nil
	end
	local path, mime, ver = resolve_avatar_file(key, hub)
	if path == nil or mime == nil then
		return nil
	end
	local cache_key = path .. "@" .. tostring(ver or "")
	local cached = entry.avatar_blobs[cache_key]
	if cached ~= nil then
		return cached
	end
	local failed_at = entry.avatar_failed_at[cache_key]
	if failed_at ~= nil and (tern.now() - failed_at) < BLOB_RETRY_COOLDOWN_MS then
		return nil
	end
	local ok_read, bytes = pcall(function()
		return tern.fs.read(path, MAX_BLOB_BYTES)
	end)
	if not ok_read or type(bytes) ~= "string" or #bytes == 0 then
		entry.avatar_failed_at[cache_key] = tern.now()
		return nil
	end
	local ok_blob, blob_id = pcall(function()
		return cx:blob(bytes, mime)
	end)
	if not ok_blob or type(blob_id) ~= "string" or blob_id == "" then
		entry.avatar_failed_at[cache_key] = tern.now()
		return nil
	end
	entry.avatar_blobs[cache_key] = blob_id
	entry.avatar_failed_at[cache_key] = nil
	return blob_id
end

local function resolve_managed_attachment_path(attachment: any): string?
	if type(attachment) ~= "table" then
		return nil
	end
	local dir_prefix = attachments_dir() .. "/"
	local raw_path = attachment.path
	if
		type(raw_path) == "string"
		and string.sub(raw_path, 1, #dir_prefix) == dir_prefix
		and string.find(raw_path, "..", 1, true) == nil
		and string.find(raw_path, "\0", 1, true) == nil
	then
		return raw_path
	end

	local raw_id = attachment.id
	if type(raw_id) == "string" and string.match(raw_id, "^att_[%w_%-]+$") ~= nil then
		local preferred = mime_default_ext(if type(attachment.mime) == "string" then attachment.mime else nil)
		local candidates = { preferred, "png", "jpg", "gif", "webp", "jpeg" }
		for _, ext in ipairs(candidates) do
			local p = dir_prefix .. raw_id .. "." .. ext
			if tern.fs.exists(p) then
				return p
			end
		end
	end

	return nil
end

local function resolve_attachment_blob(cx: BlockCx, attachment: any): string?
	if type(attachment) ~= "table" then
		return nil
	end
	local key: string? = if type(attachment.id) == "string" and attachment.id ~= ""
		then attachment.id
		elseif type(attachment.path) == "string" and attachment.path ~= "" then attachment.path
		else nil
	if key == nil then
		return nil
	end

	local cached = blob_cache[key]
	if cached ~= nil then
		return cached
	end

	local failed_at = blob_failed_at[key]
	if failed_at ~= nil and (tern.now() - failed_at) < BLOB_RETRY_COOLDOWN_MS then
		return nil
	end

	local path = resolve_managed_attachment_path(attachment)
	if path == nil then
		blob_failed_at[key] = tern.now()
		return nil
	end

	local mime = if type(attachment.mime) == "string" and attachment.mime ~= ""
		then attachment.mime
		else "image/png"

	local ok_read, bytes = pcall(function()
		return tern.fs.read(path, MAX_BLOB_BYTES)
	end)
	if not ok_read or type(bytes) ~= "string" or #bytes == 0 then
		blob_failed_at[key] = tern.now()
		return nil
	end

	local ok_blob, blob_id = pcall(function()
		return cx:blob(bytes, mime)
	end)
	if not ok_blob or type(blob_id) ~= "string" or blob_id == "" then
		blob_failed_at[key] = tern.now()
		return nil
	end

	blob_cache[key] = blob_id
	blob_failed_at[key] = nil
	return blob_id
end

local function read_server(): util.ServerInfo?
	local path = server_path()
	if not tern.fs.exists(path) then
		return nil
	end
	local ok, decoded = pcall(function()
		return tern.json.decode(tern.fs.read(path, 65536))
	end)
	if not ok then
		return nil
	end
	return util.validate_server_info(decoded)
end

-- Mounted Block Registry ------------------------------------------------------

local function pane_is_live(pane: number): boolean
	for _, p in ipairs(tern.pane.list()) do
		if p.pane == pane then
			return true
		end
	end
	return false
end

local function unmount_block(pane: number, expected: BlockLink?)
	local entry = mounted[pane]
	if entry == nil or (expected ~= nil and entry ~= expected) then
		return
	end
	entry.closed = true
	if entry.retry_timer ~= nil then
		entry.retry_timer:cancel()
		entry.retry_timer = nil
	end
	if type(entry.state) == "table" then
		entry.state.hub = nil
	end
	mounted[pane] = nil
end

local function prune_blocks()
	if next(mounted) == nil then
		return
	end
	local live: { [number]: boolean } = {}
	for _, p in ipairs(tern.pane.list()) do
		live[p.pane] = true
	end
	for pane, entry in pairs(mounted) do
		if not live[pane] then
			unmount_block(pane, entry)
		end
	end
end

local function render_block(entry: BlockLink)
	if entry.closed or mounted[entry.pane] ~= entry then
		return
	end
	entry.cx:render()
end

local function render_all_blocks()
	prune_blocks()
	if next(mounted) == nil then
		return
	end
	for _, entry in pairs(mounted) do
		entry.cx:render()
	end
end

local function set_note(entry: BlockLink, key: string?, args: { [string]: any }?, default: string?)
	entry.note_key, entry.note_args, entry.note_default = key, args, default
	entry.note = if key ~= nil
		then i18n.t(key, args, default)
		elseif type(default) == "string" and default ~= "" then default
		else nil
end

local function clear_note(entry: BlockLink)
	entry.note, entry.note_key, entry.note_args, entry.note_default = nil, nil, nil, nil
end

local function set_block_hub(entry: BlockLink, hub: BlockHub?)
	entry.hub = hub
	if type(entry.state) == "table" then
		entry.state.hub = hub
	end
end

local function set_block_scope(entry: BlockLink, session_id: number?, history_revision: number?)
	entry.session_id = session_id
	entry.history_revision = history_revision
	if type(entry.state) == "table" then
		entry.state.session_id = session_id
		entry.state.history_revision = history_revision
	end
end

local function block_ready(entry: BlockLink?): boolean
	return entry ~= nil and entry.connected and entry.hub ~= nil
end

-- Companion HTTP Helper -------------------------------------------------------

local function companion_api(
	method: string,
	path: string,
	body_tbl: any?,
	cb: ((data: any?, err: string?) -> ())?,
	block_pane: number
)
	local info = read_server()
	if not info then
		if cb then
			cb(nil, i18n.t("errors.companion_not_running", nil, "Companion is not running yet"))
		end
		return
	end
	if info.version ~= EXPECTED_VERSION then
		if cb then
			cb(
				nil,
				i18n.t("errors.protocol_required", { version = EXPECTED_VERSION }, "Companion protocol {version} is required")
			)
		end
		return
	end

	local entry = mounted[block_pane]
	if not entry or not entry.hub or entry.session_id == nil then
		if cb then cb(nil, i18n.t(UNBOUND_NOTE_KEY, nil, UNBOUND_NOTE)) end
		return
	end
	local headers: { [string]: string } = {
		["X-Intercom-Token"] = info.token,
		["X-Intercom-Block"] = tostring(block_pane),
		["X-Tern-Session"] = tostring(entry.session_id),
	}
	local body: string? = nil
	if body_tbl ~= nil then
		headers["Content-Type"] = "application/json"
		body = tern.json.encode(body_tbl)
	end

	tern.fetch(util.base_url(info) .. path, {
		method = method,
		headers = headers,
		body = body,
		timeout_ms = 10000,
	}, function(res: FetchResult)
		if res.error ~= nil then
			if cb then
				cb(nil, res.error)
			end
			return
		end
		local decoded: any = nil
		if res.body ~= "" then
			local ok_dec, val = pcall(tern.json.decode, res.body)
			if ok_dec then
				decoded = val
			end
		end
		if res.status >= 400 then
			local msg = if type(decoded) == "table" and type(decoded.error) == "table" and type(decoded.error.message) == "string"
				then decoded.error.message
				elseif type(decoded) == "table" and type(decoded.error) == "string" then decoded.error
				else ("HTTP " .. tostring(res.status))
			if cb then
				cb(nil, msg)
			end
			return
		end
		if cb then
			cb(decoded, nil)
		end
	end)
end

-- Per-Block Scoped Hub Subscription (`GET /api/hub/stream`) --------------------

local connect_block_stream: (entry: BlockLink) -> ()

local function schedule_block_reconnect(
	entry: BlockLink,
	reason: string?,
	key: string?,
	args: { [string]: any }?,
	default_msg: string?
)
	if unloading or entry.closed or mounted[entry.pane] ~= entry then
		return
	end
	entry.connected = false
	set_block_hub(entry, nil)
	if key ~= nil then
		set_note(entry, key, args, default_msg)
	elseif reason ~= nil then
		set_note(entry, nil, nil, reason)
	else
		set_note(entry, "errors.reconnecting", nil, "Reconnecting to companion…")
	end
	if not entry.booting then
		render_block(entry)
	end

	if entry.retry_timer ~= nil then
		return
	end
	local delay = entry.backoff_ms
	entry.backoff_ms = util.next_backoff_ms(entry.backoff_ms)
	entry.retry_timer = tern.timer(delay, function()
		entry.retry_timer = nil
		if unloading or entry.closed or mounted[entry.pane] ~= entry then
			return
		end
		if not pane_is_live(entry.pane) then
			unmount_block(entry.pane, entry)
			return
		end
		connect_block_stream(entry)
	end)
end

local function apply_scope_hub(entry: BlockLink, snap: BlockHub)
	local raw_sid = snap.session_id
	local sid: number? = if type(raw_sid) == "number" and raw_sid >= 0 and math.floor(raw_sid) == raw_sid
		then raw_sid
		else nil
	if sid == nil then
		-- A scope-less snapshot is the legacy global view; a v2 block never shows it.
		set_block_hub(entry, nil)
		set_note(entry, UNBOUND_NOTE_KEY, nil, UNBOUND_NOTE)
		render_block(entry)
		return
	end

	local raw_rev = snap.history_revision
	local rev: number? = if type(raw_rev) == "number" then raw_rev else nil
	local prev_session = entry.session_id
	local prev_rev = entry.history_revision
	local scope_known = prev_session ~= nil and prev_rev ~= nil
	local session_changed = prev_session ~= nil and prev_session ~= sid
	local history_changed = prev_rev ~= nil and rev ~= nil and prev_rev ~= rev

	set_block_hub(entry, snap)
	entry.connected = true
	clear_note(entry)

	local change = {
		session_changed = session_changed,
		history_changed = history_changed,
		initial = not scope_known,
	}
	if type(entry.state) == "table" then
		if entry.kind == "chat" then
			chat_view.reconcile(entry.state, snap, change)
		else
			agents_view.reconcile(entry.state, snap, change)
		end
	end
	set_block_scope(entry, sid, rev)
	if session_changed or history_changed then entry.cx:save() end
	render_block(entry)
end

local function apply_block_event(entry: BlockLink, ev: any)
	if ev.event == "hub" then
		local ok_dec, snap = pcall(tern.json.decode, ev.data)
		if ok_dec and type(snap) == "table" then
			apply_scope_hub(entry, snap)
		end
	elseif ev.event == "unbound" then
		-- The pane's session mapping vanished: drop the scoped view, keep draft text.
		set_block_hub(entry, nil)
		set_note(entry, UNBOUND_NOTE_KEY, nil, UNBOUND_NOTE)
		render_block(entry)
	end
end

connect_block_stream = function(entry: BlockLink)
	if unloading or entry.closed or entry.connecting or mounted[entry.pane] ~= entry then
		return
	end
	local info = read_server()
	if not info then
		if bun_missing then
			schedule_block_reconnect(
				entry,
				nil,
				"errors.bun_missing",
				nil,
				"Bun runtime not found — install Bun (https://bun.sh) or set TERN_INTERCOM_BUN"
			)
		else
			schedule_block_reconnect(entry, nil, "errors.waiting_start", nil, "Waiting for Companion to start…")
		end
		return
	end
	bun_missing = false
	if info.version ~= EXPECTED_VERSION then
		schedule_block_reconnect(
			entry,
			nil,
			"errors.protocol_upgrading",
			{ version = EXPECTED_VERSION },
			"Waiting for companion protocol {version}…"
		)
		return
	end

	entry.connecting = true
	local parser = sse.new()
	local saw_status = 0
	local pane = entry.pane
	local ok_fetch, fetch_err = pcall(function()
		tern.fetch(util.base_url(info) .. "/api/hub/stream", {
			method = "GET",
			headers = {
				["X-Intercom-Token"] = info.token,
				["Accept"] = "text/event-stream",
				["X-Intercom-Block"] = tostring(pane),
			},
			timeout_ms = math.huge,
			stream = function(chunk: string, head: FetchHead): boolean?
				if unloading or entry.closed or mounted[pane] ~= entry then
					return false
				end
				-- Heartbeats keep arriving after a block closes; prune on every chunk.
				if not pane_is_live(pane) then
					unmount_block(pane, entry)
					return false
				end
				saw_status = head.status
				if head.status ~= 200 then
					return false
				end
				if not entry.connected then
					entry.connected = true
					entry.backoff_ms = BLOCK_RETRY_START_MS
					if entry.retry_timer ~= nil then
						entry.retry_timer:cancel()
						entry.retry_timer = nil
					end
					if entry.hub == nil then
						set_note(entry, UNBOUND_NOTE_KEY, nil, UNBOUND_NOTE)
					end
					render_block(entry)
				end
				for _, ev in ipairs(sse.feed(parser, chunk)) do
					if unloading or entry.closed or mounted[pane] ~= entry then
						return false
					end
					apply_block_event(entry, ev)
				end
				return nil
			end,
		}, function(res: FetchResult)
			entry.connecting = false
			if unloading or entry.closed or mounted[pane] ~= entry then
				return
			end
			if saw_status == 404 or res.status == 404 then
				-- No scoped stream: never fall back to the legacy global hub.
				schedule_block_reconnect(
					entry,
					nil,
					"errors.block_unsupported",
					nil,
					"Scoped hub stream unavailable; retrying…"
				)
			elseif res.error ~= nil then
				schedule_block_reconnect(entry, res.error)
			else
				schedule_block_reconnect(entry, nil, "errors.stream_closed", { status = res.status }, "Stream closed (HTTP {status})")
			end
		end)
	end)
	if not ok_fetch then
		entry.connecting = false
		schedule_block_reconnect(entry, tostring(fetch_err))
	end
end

local function mount_block(cx: BlockCx, kind: BlockKind, state: any, saved: any): BlockLink
	local prev = mounted[cx.pane]
	if prev ~= nil then
		unmount_block(cx.pane, prev)
	end

	local saved_session: number? = if type(saved) == "table" and type(saved.session_id) == "number"
		then saved.session_id
		else nil
	local saved_revision: number? = if type(saved) == "table" and type(saved.history_revision) == "number"
		then saved.history_revision
		else nil

	local entry: BlockLink = {
		pane = cx.pane,
		kind = kind,
		cx = cx,
		state = state,
		hub = nil,
		connected = false,
		session_id = saved_session,
		history_revision = saved_revision,
		note = nil,
		note_key = "errors.connecting",
		note_args = nil,
		note_default = "Connecting to Intercom companion…",
		connecting = false,
		booting = true,
		backoff_ms = BLOCK_RETRY_START_MS,
		retry_timer = nil,
		closed = false,
		focus_composer = nil,
		avatar_blobs = {},
		avatar_failed_at = {},
	}
	entry.note = i18n.t("errors.connecting", nil, "Connecting to Intercom companion…")
	set_block_hub(entry, nil)
	set_block_scope(entry, saved_session, saved_revision)
	mounted[cx.pane] = entry
	connect_block_stream(entry)
	entry.booting = false
	return entry
end

local function action_label(action: string): string
	if action == "mute" then
		return i18n.t("common.action.mute", nil, "mute")
	elseif action == "unmute" then
		return i18n.t("common.action.unmute", nil, "unmute")
	elseif action == "interrupt" then
		return i18n.t("common.action.interrupt", nil, "interrupt")
	elseif action == "stop" then
		return i18n.t("common.action.stop", nil, "stop")
	elseif action == "focus" then
		return i18n.t("common.action.focus", nil, "focus")
	end
	return action
end

local function agent_in_hub(hub: any, pane: number): boolean
	if type(hub) ~= "table" or type(hub.agents) ~= "table" then
		return false
	end
	for _, a in ipairs(hub.agents) do
		if type(a) == "table" and a.pane == pane then
			return true
		end
	end
	return false
end

local function agent_in_all_hub(hub: any, pane: number): boolean
	if type(hub) ~= "table" or type(hub.all_agents) ~= "table" then
		return false
	end
	for _, a in ipairs(hub.all_agents) do
		if type(a) == "table" and a.pane == pane then
			return true
		end
	end
	return false
end

-- Block 1: `tern-intercom.agents` (Geist sans Roster & Control) ---------------

local function make_agents_effects(cx: BlockCx, window_key: string?): agents_view.AgentsEffects
	local function scoped(pane: number): boolean
		local entry = mounted[cx.pane]
		if entry == nil or not agent_in_hub(entry.hub, pane) then
			cx:toast("warning", i18n.t("toast.agent_not_in_session", nil, "Agent is not in this session"))
			return false
		end
		return true
	end

	return {
		focus_agent = function(pane: number)
			local entry = mounted[cx.pane]
			if entry ~= nil and agent_in_hub(entry.hub, pane) then
				companion_api("POST", "/api/agents/control", { target = pane, action = "focus" }, function(_d, err)
					if err then
						cx:toast("error", i18n.t("toast.focus_failed", nil, "Focus failed"), err)
					end
				end, cx.pane)
				return
			end
			if entry ~= nil and agent_in_all_hub(entry.hub, pane) then
				companion_api("POST", "/api/agents/focus-any", { pane = pane }, function(_d, err)
					if err then
						cx:toast("error", i18n.t("toast.focus_failed", nil, "Focus failed"), err)
					end
				end, cx.pane)
				return
			end
			cx:toast("warning", i18n.t("toast.agent_not_in_session", nil, "Agent is not in this session"))
		end,
		compose_to = function(target)
			local url = "tern-intercom://focus-chat?pane=" .. tostring(target.pane or target.target)
			cx:open(url, if window_key then { window = window_key } else nil)
		end,
		control_agent = function(pane: number, action)
			if not scoped(pane) then
				return
			end
			companion_api("POST", "/api/agents/control", { target = pane, action = action }, function(_d, err)
				local act_text = action_label(action)
				if err then
					cx:toast("error", i18n.t("toast.agent_action_failed", { action = act_text }, "Agent {action} failed"), err)
				else
					cx:toast("info", i18n.t("toast.agent_action_plain", { action = act_text }, "Agent: {action}"))
				end
			end, cx.pane)
		end,
		toggle_pause = function(next_paused: boolean)
			companion_api("POST", "/api/settings", { auto_push_paused = next_paused }, function(_d, err)
				if err then
					cx:toast("error", i18n.t("toast.push_setting_failed", nil, "Failed to update push setting"), err)
				else
					cx:toast(
						"info",
						if next_paused
							then i18n.t("common.autopush_paused", nil, "Auto-push paused")
							else i18n.t("common.autopush_resumed", nil, "Auto-push resumed")
					)
				end
			end, cx.pane)
		end,
		flush_queue = function()
			companion_api("POST", "/api/messages/flush", {}, function(_d, err)
				if err then
					cx:toast("error", i18n.t("toast.flush_failed", nil, "Flush failed"), err)
				else
					cx:toast("info", i18n.t("toast.flushed_pushes", nil, "Flushed queued pushes"))
				end
			end, cx.pane)
		end,
		refresh = function()
			local entry = mounted[cx.pane]
			if entry ~= nil and not entry.connected and not entry.connecting then
				connect_block_stream(entry)
			end
			companion_api("GET", "/api/agents?refresh=1", nil, nil, cx.pane)
		end,
		open_link = function(url: string)
			if window_key and window_key ~= "" then
				cx:open(url, { window = window_key })
			else
				cx:open(url)
			end
		end,
		toast = function(level, text, sub)
			cx:toast(level :: ToastLevel, text, sub)
		end,
		render = function()
			cx:render()
		end,
		parse_json = function(text: string): any?
			return tern.parse.json_tree(text)
		end,
		request_briefing = function()
			companion_api("POST", "/api/briefing", {}, function(_d, err)
				if err then
					cx:toast("error", i18n.t("toast.briefing_failed", nil, "Briefing request failed"), err)
				else
					cx:toast("info", i18n.t("toast.briefing_requested", nil, "Asked Carly for a plain-language briefing"))
				end
			end, cx.pane)
		end,
	}
end

tern.block.define("agents", {
	mode = "screen",
	chat = false,
	font = "sans",
	init = function(cx: BlockCx, _args: { string }, saved: any): agents_view.AgentsState
		local st = agents_view.init(saved)
		mount_block(cx, "agents", st, saved)
		return st
	end,
	view = function(state: agents_view.AgentsState, cx: BlockCx): BlockView
		local entry = mounted[cx.pane]
		local hub = state.hub
		local built = agents_view.render(tern.ui, state, hub, {
			connected = block_ready(entry),
			connection_note = if entry ~= nil then entry.note else nil,
			cols = cx.cols,
			rows = cx.rows,
			now_ms = now_ms(),
		})
		return {
			main = built.main,
			dock = built.dock,
		}
	end,
	title = function(state: agents_view.AgentsState): string?
		return agents_view.title(state, state.hub)
	end,
	key = function(state: agents_view.AgentsState, key: Key, cx: BlockCx): boolean?
		local entry = mounted[cx.pane]
		return agents_view.on_key(state, key, if entry ~= nil then entry.hub else nil, make_agents_effects(cx, nil))
	end,
	event = function(state: agents_view.AgentsState, ev: UiEvent, cx: BlockCx)
		local win_key = if type(ev.window) == "string" then ev.window else nil
		local entry = mounted[cx.pane]
		agents_view.on_event(state, ev, if entry ~= nil then entry.hub else nil, make_agents_effects(cx, win_key))
	end,
	save = function(state: agents_view.AgentsState): any
		local out = agents_view.save(state)
		out.session_id = state.session_id
		out.history_revision = state.history_revision
		return out
	end,
})

-- Block 2: `tern-intercom.chat` (Geist sans Chat + inline dock composer) ------

local function normalize_send_payload(payload: { [string]: any }): { [string]: any }
	local out: { [string]: any } = {}
	for k, v in pairs(payload) do
		out[k] = v
	end
	if type(out.targets) == "table" then
		local targets_copy: { any } = {}
		for _, t in ipairs(out.targets) do
			table.insert(targets_copy, t)
		end
		out.targets = tern.json.array(targets_copy)
	end
	if type(out.meta) == "table" then
		local meta_copy: { [string]: any } = {}
		for k, v in pairs(out.meta) do
			meta_copy[k] = v
		end
		if type(meta_copy.attachments) == "table" then
			local att_copy: { any } = {}
			for _, a in ipairs(meta_copy.attachments) do
				table.insert(att_copy, a)
			end
			meta_copy.attachments = tern.json.array(att_copy)
		end
		out.meta = meta_copy
	end
	if out.body == nil then
		out.body = ""
	end
	return out
end

local function make_chat_effects(cx: BlockCx, window_key: string?): chat_view.ChatEffects
	return {
		paste_image = function(path: string?, done: (any, string?) -> ())
			local req: { [string]: any } = {}
			if type(path) == "string" and path ~= "" then
				req.path = path
			end
			companion_api("POST", "/api/attachments/image", req, function(data, err)
				if err ~= nil then
					done(nil, err)
					return
				end
				local att: any = if type(data) == "table" and type(data.attachment) == "table"
					then data.attachment
					else data
				if type(att) ~= "table" or type(att.id) ~= "string" then
					done(nil, i18n.t("toast.attachment_invalid", nil, "Invalid attachment response from companion"))
					return
				end
				resolve_attachment_blob(cx, att)
				done(att, nil)
			end, cx.pane)
		end,
		resolve_blob = function(attachment: any): string?
			return resolve_attachment_blob(cx, attachment)
		end,
		resolve_avatar = function(key: string, hub: any): string?
			return resolve_avatar_blob(cx, key, hub)
		end,
		send_message = function(payload: { [string]: any }, cb: (boolean, string?) -> ())
			companion_api("POST", "/api/messages/send", normalize_send_payload(payload), function(_data, err)
				local ok = (err == nil)
				cb(ok, err)
				if ok then
					cx:save()
				end
			end, cx.pane)
		end,
		ack_messages = function(ids: { string })
			if #ids == 0 then
				return
			end
			companion_api("POST", "/api/messages/read", { message_ids = ids }, nil, cx.pane)
		end,
		flush_queue = function()
			companion_api("POST", "/api/messages/flush", {}, function(_d, err)
				if err then
					cx:toast("error", i18n.t("toast.flush_failed", nil, "Flush failed"), err)
				else
					cx:toast("info", i18n.t("toast.flushed_pushes", nil, "Flushed queued pushes"))
				end
			end, cx.pane)
		end,
		open_link = function(url: string)
			if window_key and window_key ~= "" then
				cx:open(url, { window = window_key })
			else
				cx:open(url)
			end
		end,
		toast = function(level: util.ToastKind, text: string, sub: string?)
			cx:toast(level :: ToastLevel, text, sub)
		end,
		frame = function(ops: { any })
			cx:frame(ops)
		end,
		render = function()
			cx:render()
		end,
		parse_json = function(text: string): any?
			return tern.parse.json_tree(text)
		end,
		request_briefing = function()
			companion_api("POST", "/api/briefing", {}, function(_d, err)
				if err then
					cx:toast("error", i18n.t("toast.briefing_failed", nil, "Briefing request failed"), err)
				else
					cx:toast("info", i18n.t("toast.briefing_requested", nil, "Asked Carly for a plain-language briefing"))
				end
			end, cx.pane)
		end,
	}
end

tern.block.define("chat", {
	mode = "screen",
	chat = false,
	font = "sans",
	features = { "edit" :: "edit" | "undo" | "send", "undo" :: "edit" | "undo" | "send" },
	init = function(cx: BlockCx, args: { string }, saved: any): chat_view.ChatState
		-- Tern replays launch arguments on restore. Saved drafts keep their current recipient.
		local pane = if type(saved) ~= "table" and args[1] then tonumber(args[1]) else nil
		local st = chat_view.init(saved, if pane then { target = pane } else nil)
		local entry = mount_block(cx, "chat", st, saved)
		entry.focus_composer = st.editing
		return st
	end,
	view = function(state: chat_view.ChatState, cx: BlockCx): BlockView
		local entry = mounted[cx.pane]
		if not state.hub then
			return { main = tern.ui.col({ tern.ui.text({ tern.ui.span(if entry then entry.note or UNBOUND_NOTE else UNBOUND_NOTE, "muted") }) }) }
		end
		local built = chat_view.render(tern.ui, state, state.hub, {
			connected = block_ready(entry),
			cols = cx.cols,
			rows = cx.rows,
			now_ms = now_ms(),
		}, make_chat_effects(cx, nil))
		if entry ~= nil and entry.focus_composer then
			entry.focus_composer = false
			cx:frame({ { "focus", "dock.composer" } })
		end
		return {
			main = built.main,
			dock = built.dock,
			layer = built.layer,
		}
	end,
	title = function(state: chat_view.ChatState): string?
		return chat_view.title(state, state.hub)
	end,
	key = function(state: chat_view.ChatState, key: Key, cx: BlockCx): boolean?
		local entry = mounted[cx.pane]
		state.connected = block_ready(entry)
		if not state.connected then return end
		return chat_view.on_key(state, key, if entry ~= nil then entry.hub else nil, make_chat_effects(cx, nil))
	end,
	event = function(state: chat_view.ChatState, ev: UiEvent, cx: BlockCx)
		local win_key = if type(ev.window) == "string" then ev.window else nil
		local entry = mounted[cx.pane]
		state.connected = block_ready(entry)
		if not state.connected then return end
		chat_view.on_event(state, ev, if entry ~= nil then entry.hub else nil, make_chat_effects(cx, win_key))
	end,
	save = function(state: chat_view.ChatState): any
		local out = chat_view.save(state)
		out.session_id = state.session_id
		out.history_revision = state.history_revision
		return out
	end,
})

-- Companion Process Supervisor ------------------------------------------------

local function resolve_bun(): string
	local candidates = util.bun_candidates(tern.getenv, tern.plugin.dir)
	for _, p in ipairs(candidates) do
		if string.sub(p, 1, 1) == "/" then
			if tern.fs.exists(p) then
				return p
			end
		else
			return p
		end
	end
	return "bun"
end

local function resolve_entry(): string?
	local candidates = util.companion_candidates(tern.plugin.dir)
	if prefer_source_entry then
		-- A stale built `dist/companion.js` can speak protocol 1; prefer the source entry.
		for i = #candidates, 1, -1 do
			if tern.fs.exists(candidates[i]) then
				return candidates[i]
			end
		end
		return nil
	end
	for _, p in ipairs(candidates) do
		if tern.fs.exists(p) then
			return p
		end
	end
	return nil
end

local function spawn_companion()
	if unloading or spawned then
		return
	end
	if tern.now() < retry_at then
		return
	end

	local entry = resolve_entry()
	if not entry then
		log_warn("companion entrypoint not found (expected dist/companion.js or server/main.ts)")
		retry_at = tern.now() + 10000
		return
	end

	local ok_dir = pcall(function()
		if not tern.fs.exists(data_dir()) then
			tern.fs.mkdir(data_dir())
		end
	end)
	if not ok_dir then
		log_warn("failed to ensure plugin data dir", data_dir())
	end

	local bun_bin = resolve_bun()
	local argv = { bun_bin, entry }
	spawn_generation += 1
	local generation = spawn_generation
	spawned = true
	spawned_at = tern.now()
	failures = 0
	idle_failures = 0
	log_info("starting companion", argv[1], argv[2])

	local ok, err = (pcall :: any)(function()
		tern.process.run(argv, {
			cwd = tern.plugin.dir,
			env = {
				TERN_INTERCOM_DATA = data_dir(),
				TERN_INTERCOM_PLUGIN_DIR = tern.plugin.dir,
			},
		}, function(result: ProcessResult)
			-- An upgrade may already have spawned its replacement; its exit is not ours.
			if generation ~= spawn_generation then
				return
			end
			spawned = false
			local uptime = tern.now() - spawned_at
			if bun_bin == "bun" and uptime < 2000 and (result.status == 127 or result.status < 0) then
				bun_missing = true
				for _, link in pairs(mounted) do
					if link.hub == nil then
						set_note(
							link,
							"errors.bun_missing",
							nil,
							"Bun runtime not found — install Bun (https://bun.sh) or set TERN_INTERCOM_BUN"
						)
						render_block(link)
					end
				end
			end
			retry_delay = if uptime < 10000 then math.min(retry_delay * 2, 120000) else 5000
			retry_at = tern.now() + retry_delay
			log_warn(
				"companion exited",
				"status=" .. tostring(result.status),
				"uptime_ms=" .. tostring(math.floor(uptime)),
				"retry_ms=" .. tostring(retry_delay),
				util.first_line(result.stderr, 200)
			)
		end)
	end)

	if not ok then
		if generation == spawn_generation then
			spawned = false
			if bun_bin == "bun" then
				bun_missing = true
			end
			retry_at = tern.now() + retry_delay
		end
		log_warn("failed to start companion", tostring(err))
	end
end

local function probe_companion(cb: (boolean, util.ServerInfo?) -> ())
	local info = read_server()
	if not info then
		cb(false, nil)
		return
	end
	if info.version ~= EXPECTED_VERSION then
		log_warn("server.json version mismatch", info.version, "expected", EXPECTED_VERSION)
		cb(false, info)
		return
	end
	tern.fetch(util.base_url(info) .. "/api/status", {
		headers = { ["X-Intercom-Token"] = info.token },
		timeout_ms = 2500,
	}, function(result: FetchResult)
		if result.error ~= nil or result.status ~= 200 then
			cb(false, info)
			return
		end
		-- A stale `server.json` can outlive its companion; trust the live status body.
		local actual = info
		local ok_dec, body = pcall(tern.json.decode, result.body)
		if ok_dec and type(body) == "table" and type(body.version) == "number" and body.version ~= info.version then
			actual = {
				version = body.version,
				pid = info.pid,
				host = info.host,
				port = info.port,
				token = info.token,
				started_at = info.started_at,
			}
		end
		local healthy = actual.version == EXPECTED_VERSION
		if not healthy then
			log_warn("companion reported protocol", actual.version, "expected", EXPECTED_VERSION)
		end
		cb(healthy, actual)
	end)
end

local function shutdown_companion(cb: (() -> ())?)
	local info = read_server()
	if not info then
		if cb then
			cb()
		end
		return
	end
	log_info("requesting graceful shutdown of companion pid", info.pid)
	tern.fetch(util.base_url(info) .. "/api/shutdown", {
		method = "POST",
		headers = { ["X-Intercom-Token"] = info.token },
		timeout_ms = 2000,
	}, function(result: FetchResult)
		if result.error ~= nil or result.status >= 400 then
			if info.pid > 0 then
				(pcall :: any)(function()
					tern.process.run({ "/bin/kill", tostring(info.pid) }, function(_r: ProcessResult) end)
				end)
			end
		end
		if cb then
			cb()
		end
	end)
end

local tick: () -> ()

local function schedule_next()
	if unloading then
		return
	end
	probe_timer = tern.timer(PROBE_MS, function()
		probe_timer = nil
		if unloading then
			return
		end
		tick()
	end)
end

local function check_explicit_restart(): boolean
	local ok_kv, restart_val = pcall(tern.kv.get, RESTART_KEY)
	if ok_kv and type(restart_val) == "number" and restart_val ~= last_restart then
		last_restart = restart_val
		pcall(tern.kv.set, RESTART_APPLIED_KEY, restart_val)
		log_info("explicit restart requested via kv", restart_val)
		spawned = false
		spawn_generation += 1
		upgrade_retry_at = 0
		failures = 0
		idle_failures = 0
		retry_at = 0
		retry_delay = 5000
		shutdown_companion(function()
			if not unloading then
				tern.timer(300, function()
					if not unloading then
						retry_at = 0
						spawn_companion()
					end
				end)
			end
		end)
		return true
	end
	return false
end

local function upgrade_companion()
	if unloading or upgrading then
		return
	end
	if tern.now() < upgrade_retry_at then
		return
	end
	upgrade_retry_at = tern.now() + 60000
	upgrading = true
	-- An old built companion must not win the next spawn over a newer source entry.
	prefer_source_entry = true
	log_warn("companion speaks an older protocol; restarting for protocol", EXPECTED_VERSION)
	spawned = false
	spawn_generation += 1
	failures = 0
	idle_failures = 0
	retry_at = 0
	shutdown_companion(function()
		upgrading = false
		if not unloading then
			tern.timer(300, function()
				if not unloading then
					retry_at = 0
					spawn_companion()
				end
			end)
		end
	end)
end

local function schedule_restart_watch()
	if unloading then
		return
	end
	restart_timer = tern.timer(RESTART_POLL_MS, function()
		restart_timer = nil
		if unloading then
			return
		end
		check_explicit_restart()
		schedule_restart_watch()
	end)
end

tick = function()
	if unloading then
		return
	end

	prune_blocks()
	if upgrading then
		schedule_next()
		return
	end

	if check_explicit_restart() then
		schedule_next()
		return
	end

	if spawned then
		if tern.now() - spawned_at > GRACE_MS then
			probe_companion(function(up, probed)
				if unloading or upgrading then
					return
				end
				if up then
					failures = 0
					upgrade_retry_at = 0
				elseif probed ~= nil and probed.version ~= EXPECTED_VERSION then
					upgrade_companion()
				else
					failures += 1
					if failures >= 3 then
						failures = 0
						spawned = false
						log_warn("companion missed 3 probes; respawning")
						spawn_companion()
					end
				end
			end)
		end
	else
		local info = read_server()
		if not info then
			spawn_companion()
		else
			probe_companion(function(up, probed)
				if unloading or upgrading then
					return
				end
				if up then
					idle_failures = 0
					upgrade_retry_at = 0
				elseif probed ~= nil and probed.version ~= EXPECTED_VERSION then
					upgrade_companion()
				else
					idle_failures += 1
					if idle_failures >= 2 then
						idle_failures = 0
						retry_at = 0
						spawn_companion()
					end
				end
			end)
		end
	end

	schedule_next()
end

tern.on("locale", function(_ev: LocaleEvent)
	for _, entry in pairs(mounted) do
		if entry.note_key ~= nil then
			entry.note = i18n.t(entry.note_key, entry.note_args, entry.note_default)
		end
	end
	render_all_blocks()
end)

tern.on("unload", function()
	unloading = true
	if probe_timer then
		probe_timer:cancel()
		probe_timer = nil
	end
	if restart_timer then
		restart_timer:cancel()
		restart_timer = nil
	end
	for pane, entry in pairs(mounted) do
		unmount_block(pane, entry)
	end
end)

local ok_applied, applied_restart = pcall(tern.kv.get, RESTART_APPLIED_KEY)
if ok_applied and type(applied_restart) == "number" then
	last_restart = applied_restart
else
	local ok_init, init_restart = pcall(tern.kv.get, RESTART_KEY)
	last_restart = if ok_init then init_restart else nil
	if type(last_restart) == "number" then
		pcall(tern.kv.set, RESTART_APPLIED_KEY, last_restart)
	end
end

tick()
schedule_restart_watch()
