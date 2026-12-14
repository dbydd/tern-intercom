--!strict
-- Host half for tern-intercom (v0.2):
--   1. Supervises the Bun companion (`dist/companion.js` else `server/main.ts`),
--      preserving a healthy matching-version companion across `tern plugin reload`.
--   2. Subscribes to live HubSnapshot updates (`GET /api/hub/stream` SSE, with graceful
--      fallback to `/api/hub` polling when companion predates the stream endpoint).
--   3. Defines two independent Geist-sans blocks (`mode = "screen", chat = false, font = "sans"`):
--        * `tern-intercom.agents` — backed by `lib/agents_view.luau`
--        * `tern-intercom.chat`   — backed by `lib/chat_view.luau` (`features = { "edit", "undo" }`)
--   4. Routes the selected agent to the window opening or focusing Chat.

local agents_view = require("./lib/agents_view")
local chat_view = require("./lib/chat_view")
local i18n = require("./lib/i18n")
local sse = require("./lib/sse")
local util = require("./lib/util")

local EXPECTED_VERSION = 1
local RESTART_KEY = "intercom.restart"
local RESTART_APPLIED_KEY = "intercom.restart_applied"
local PROBE_MS = 15000
local RESTART_POLL_MS = 2000
local HUB_FALLBACK_POLL_MS = 2500
local GRACE_MS = 20000
local MAX_BLOB_BYTES = 10 * 1024 * 1024
local BLOB_RETRY_COOLDOWN_MS = 10000

-- Supervisor state
local spawned = false
local spawned_at = 0
local failures = 0
local idle_failures = 0
local retry_at = 0
local retry_delay = 5000
local last_restart: any = nil
local unloading = false
local probe_timer: TimerHandle? = nil
local restart_timer: TimerHandle? = nil

-- Shared live Hub state for all mounted blocks in this host VM
local hub_connected = false
local hub_connecting = false
local hub_note_key: string? = "errors.connecting"
local hub_note_args: { [string]: any }? = nil
local hub_note_default: string? = "Connecting to Intercom companion…"
local hub_note: string? = i18n.t("errors.connecting", nil, "Connecting to Intercom companion…")
local latest_hub: { [string]: any }? = nil
local hub_backoff_ms = 500
local hub_reconnect_timer: TimerHandle? = nil
local hub_poll_timer: TimerHandle? = nil
local hub_stream_unsupported = false

local mounted: { [number]: { cx: BlockCx, focus_composer: boolean? } } = {}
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

local function render_all_blocks()
	if next(mounted) == nil then return end
	-- BlockCx silently ignores calls after closure. Only the host pane list reports liveness.
	local running: { [number]: boolean } = {}
	for _, p in ipairs(tern.pane.list()) do
		running[p.pane] = true
	end
	for pane, entry in pairs(mounted) do
		if running[pane] then
			entry.cx:render()
		else
			mounted[pane] = nil
		end
	end
end

-- Companion HTTP Helper -------------------------------------------------------

local function companion_api(
	method: string,
	path: string,
	body_tbl: any?,
	cb: ((data: any?, err: string?) -> ())?
)
	local info = read_server()
	if not info then
		if cb then
			cb(nil, i18n.t("errors.companion_not_running", nil, "Companion is not running yet"))
		end
		return
	end

	local headers: { [string]: string } = {
		["X-Intercom-Token"] = info.token,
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

-- Shared Live Hub Subscription (SSE `/api/hub/stream` + `/api/hub` fallback) --

local function fetch_hub_once(after: (() -> ())?)
	companion_api("GET", "/api/hub", nil, function(data, err)
		if unloading then
			return
		end
		if err == nil and type(data) == "table" then
			hub_connected = true
			hub_note = nil
			hub_note_key = nil
			hub_note_args = nil
			hub_note_default = nil
			latest_hub = data
			render_all_blocks()
		elseif err ~= nil and not hub_connecting then
			hub_connected = false
			hub_note_key = nil
			hub_note_args = nil
			hub_note_default = nil
			hub_note = err
			render_all_blocks()
		end
		if after then
			after()
		end
	end)
end

local function ensure_fallback_poll()
	if unloading or hub_poll_timer ~= nil then
		return
	end
	local function poll_step()
		if unloading then
			return
		end
		hub_poll_timer = tern.timer(HUB_FALLBACK_POLL_MS, function()
			hub_poll_timer = nil
			if unloading then
				return
			end
			if hub_stream_unsupported then
				fetch_hub_once(poll_step)
			end
		end)
	end
	fetch_hub_once(poll_step)
end

local connect_hub_stream: () -> ()

local function schedule_hub_reconnect(reason: string?, key: string?, args: { [string]: any }?, default_msg: string?)
	if unloading then
		return
	end
	hub_connected = false
	hub_connecting = false
	if key ~= nil then
		hub_note_key = key
		hub_note_args = args
		hub_note_default = default_msg
		hub_note = i18n.t(key, args, default_msg)
	elseif reason ~= nil then
		hub_note_key = nil
		hub_note_args = nil
		hub_note_default = nil
		hub_note = reason
	else
		hub_note_key = "errors.reconnecting"
		hub_note_args = nil
		hub_note_default = "Reconnecting to companion…"
		hub_note = i18n.t("errors.reconnecting", nil, "Reconnecting to companion…")
	end
	render_all_blocks()

	if hub_reconnect_timer ~= nil then
		return
	end
	local delay = hub_backoff_ms
	hub_backoff_ms = util.next_backoff_ms(hub_backoff_ms)
	hub_reconnect_timer = tern.timer(delay, function()
		hub_reconnect_timer = nil
		if not unloading then
			connect_hub_stream()
		end
	end)
end

connect_hub_stream = function()
	if unloading or hub_connecting then
		return
	end
	local info = read_server()
	if not info then
		schedule_hub_reconnect(nil, "errors.waiting_start", nil, "Waiting for Companion to start…")
		return
	end

	hub_connecting = true
	local parser = sse.new()
	local saw_status: number = 0

	tern.fetch(util.base_url(info) .. "/api/hub/stream", {
		method = "GET",
		headers = {
			["X-Intercom-Token"] = info.token,
			["Accept"] = "text/event-stream",
		},
		timeout_ms = math.huge,
		stream = function(chunk: string, head: FetchHead): boolean?
			if unloading then
				return false
			end
			saw_status = head.status
			if head.status ~= 200 then
				return false
			end
			if not hub_connected then
				hub_connected = true
				hub_stream_unsupported = false
				hub_backoff_ms = 500
				hub_note = nil
				hub_note_key = nil
				hub_note_args = nil
				hub_note_default = nil
				if hub_poll_timer ~= nil then
					hub_poll_timer:cancel()
					hub_poll_timer = nil
				end
				render_all_blocks()
			end
			local events = sse.feed(parser, chunk)
			for _, ev in ipairs(events) do
				if ev.event == "hub" then
					local ok_dec, snap = pcall(tern.json.decode, ev.data)
					if ok_dec and type(snap) == "table" then
						latest_hub = snap
						render_all_blocks()
					end
				end
			end
			return nil
		end,
	}, function(res: FetchResult)
		hub_connecting = false
		if unloading then
			return
		end
		if saw_status == 404 or res.status == 404 then
			-- Running companion predates `/api/hub/stream`; gracefully poll `/api/hub` until rebuilt.
			hub_stream_unsupported = true
			ensure_fallback_poll()
			return
		end
		if res.error ~= nil then
			schedule_hub_reconnect(res.error)
		else
			schedule_hub_reconnect(nil, "errors.stream_closed", { status = res.status }, "Stream closed (HTTP {status})")
		end
	end)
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

-- Block 1: `tern-intercom.agents` (Geist sans Roster & Control) ---------------

local function make_agents_effects(cx: BlockCx, window_key: string?): agents_view.AgentsEffects
	return {
		focus_agent = function(pane: number)
			companion_api("POST", "/api/agents/control", { target = pane, action = "focus" }, function(_d, err)
				if err then
					cx:toast("error", i18n.t("toast.focus_failed", nil, "Focus failed"), err)
				end
			end)
		end,
		compose_to = function(target)
			local url = "tern-intercom://focus-chat?pane=" .. tostring(target.pane or target.target)
			cx:open(url, if window_key then { window = window_key } else nil)
		end,
		control_agent = function(pane: number, action)
			companion_api("POST", "/api/agents/control", { target = pane, action = action }, function(_d, err)
				local act_text = action_label(action)
				if err then
					cx:toast("error", i18n.t("toast.agent_action_failed", { action = act_text }, "Agent {action} failed"), err)
				else
					cx:toast("info", i18n.t("toast.agent_action_plain", { action = act_text }, "Agent: {action}"))
					fetch_hub_once(nil)
				end
			end)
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
					fetch_hub_once(nil)
				end
			end)
		end,
		flush_queue = function()
			companion_api("POST", "/api/messages/flush", {}, function(_d, err)
				if err then
					cx:toast("error", i18n.t("toast.flush_failed", nil, "Flush failed"), err)
				else
					cx:toast("info", i18n.t("toast.flushed_pushes", nil, "Flushed queued pushes"))
				end
			end)
		end,
		refresh = function()
			companion_api("GET", "/api/agents?refresh=1", nil, function()
				fetch_hub_once(nil)
			end)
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
	}
end

tern.block.define("agents", {
	mode = "screen",
	chat = false,
	font = "sans",
	init = function(cx: BlockCx, _args: { string }, saved: any): agents_view.AgentsState
		local st = agents_view.init(saved)
		mounted[cx.pane] = { cx = cx }
		if latest_hub == nil then
			fetch_hub_once(nil)
		end
		return st
	end,
	view = function(state: agents_view.AgentsState, cx: BlockCx): BlockView
		local built = agents_view.render(tern.ui, state, latest_hub, {
			connected = hub_connected,
			connection_note = hub_note,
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
		return agents_view.title(state, latest_hub)
	end,
	key = function(state: agents_view.AgentsState, key: Key, cx: BlockCx): boolean?
		return agents_view.on_key(state, key, latest_hub, make_agents_effects(cx, nil))
	end,
	event = function(state: agents_view.AgentsState, ev: UiEvent, cx: BlockCx)
		local win_key = if type(ev.window) == "string" then ev.window else nil
		agents_view.on_event(state, ev, latest_hub, make_agents_effects(cx, win_key))
	end,
	save = function(state: agents_view.AgentsState): any
		return agents_view.save(state)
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
			end)
		end,
		resolve_blob = function(attachment: any): string?
			return resolve_attachment_blob(cx, attachment)
		end,
		send_message = function(payload: { [string]: any }, cb: (boolean, string?) -> ())
			companion_api("POST", "/api/messages/send", normalize_send_payload(payload), function(_data, err)
				local ok = (err == nil)
				cb(ok, err)
				if ok then
					cx:save()
					if hub_stream_unsupported then
						fetch_hub_once(nil)
					end
				end
			end)
		end,
		ack_messages = function(ids: { string })
			if #ids == 0 then
				return
			end
			companion_api("POST", "/api/messages/ack", { message_ids = ids }, nil)
		end,
		reset_loop = function(thread_id: string)
			companion_api("POST", "/api/settings", { reset_thread_id = thread_id }, function(_d, err)
				if err then
					cx:toast("error", i18n.t("toast.loop_reset_failed", nil, "Reset loop guard failed"), err)
				else
					cx:toast("success", i18n.t("toast.loop_reset", nil, "Loop guard reset"))
					if hub_stream_unsupported then
						fetch_hub_once(nil)
					end
				end
			end)
		end,
		flush_queue = function()
			companion_api("POST", "/api/messages/flush", {}, function(_d, err)
				if err then
					cx:toast("error", i18n.t("toast.flush_failed", nil, "Flush failed"), err)
				else
					cx:toast("info", i18n.t("toast.flushed_pushes", nil, "Flushed queued pushes"))
				end
			end)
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
		mounted[cx.pane] = { cx = cx, focus_composer = st.editing }
		if latest_hub == nil then
			fetch_hub_once(nil)
		end
		return st
	end,
	view = function(state: chat_view.ChatState, cx: BlockCx): BlockView
		local built = chat_view.render(tern.ui, state, latest_hub, {
			connected = hub_connected,
			cols = cx.cols,
			rows = cx.rows,
			now_ms = now_ms(),
		}, make_chat_effects(cx, nil))
		local entry = mounted[cx.pane]
		if entry and entry.focus_composer then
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
		return chat_view.title(state, latest_hub)
	end,
	key = function(state: chat_view.ChatState, key: Key, cx: BlockCx): boolean?
		return chat_view.on_key(state, key, latest_hub, make_chat_effects(cx, nil))
	end,
	event = function(state: chat_view.ChatState, ev: UiEvent, cx: BlockCx)
		local win_key = if type(ev.window) == "string" then ev.window else nil
		chat_view.on_event(state, ev, latest_hub, make_chat_effects(cx, win_key))
	end,
	save = function(state: chat_view.ChatState): any
		return chat_view.save(state)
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
	for _, p in ipairs(util.companion_candidates(tern.plugin.dir)) do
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

	local argv = { resolve_bun(), entry }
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
			spawned = false
			local uptime = tern.now() - spawned_at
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
		spawned = false
		retry_at = tern.now() + retry_delay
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
		local healthy = (result.error == nil and result.status == 200)
		cb(healthy, info)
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
		failures = 0
		idle_failures = 0
		retry_at = 0
		retry_delay = 5000
		hub_stream_unsupported = false
		shutdown_companion(function()
			if not unloading then
				tern.timer(300, function()
					if not unloading then
						spawn_companion()
					end
				end)
			end
		end)
		return true
	end
	return false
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

	if check_explicit_restart() then
		schedule_next()
		return
	end

	if spawned then
		if tern.now() - spawned_at > GRACE_MS then
			probe_companion(function(up)
				if up then
					failures = 0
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
				if up then
					idle_failures = 0
				else
					idle_failures += 1
					if probed and probed.version ~= EXPECTED_VERSION then
						shutdown_companion(function()
							spawn_companion()
						end)
					elseif idle_failures >= 2 then
						idle_failures = 0
						spawn_companion()
					end
				end
			end)
		end
	end

	schedule_next()
end

tern.on("locale", function(_ev: LocaleEvent)
	if not hub_connected then
		if hub_note_key ~= nil then
			hub_note = i18n.t(hub_note_key, hub_note_args, hub_note_default)
		end
		if hub_stream_unsupported then
			fetch_hub_once(nil)
		elseif not hub_connecting then
			connect_hub_stream()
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
	if hub_reconnect_timer then
		hub_reconnect_timer:cancel()
		hub_reconnect_timer = nil
	end
	if hub_poll_timer then
		hub_poll_timer:cancel()
		hub_poll_timer = nil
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
connect_hub_stream()
