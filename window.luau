--!strict
-- Window half for tern-intercom (v0.2 — ambient bar + on-demand floating/sidebar UX):
--   * Ambient chrome: bottom statusline segments + 3 independent Widget Bar widgets
--     (`agents`, `messages`, `board`) with hover quick actions — zero screen space eaten by default.
--   * On-demand panels: centered floating `glimpse` popups, slide-out right sidebars
--     (with persisted widths), corner PiP floats, and explicit Control Room tab (1/3 Agents + 2/3 Chat).
--   * Full suite of zero-panel quick commands & shortcuts (Quick Send, Broadcast, Jump to Waiting,
--     Spawn, Rename Alias, Mute/Unmute, Interrupt, Stop, Quick Add Board Card, Pause/Flush).
--   * Zero-polling SSE bridge (`GET /bridge/stream`) + `tern-intercom://` cross-block link router.
--   * Carly exports & request context.

local agents_view = require("./lib/agents_view")
local i18n = require("./lib/i18n")
local rpc = require("./lib/rpc")
local sse = require("./lib/sse")
local util = require("./lib/util")

local PLUGIN_ID = "tern-intercom"
local CMD_PREFIX = "plugin." .. PLUGIN_ID .. "."
local BLOCK_AGENTS = PLUGIN_ID .. ".agents"
local BLOCK_CHAT = PLUGIN_ID .. ".chat"
local RESTART_KEY = "intercom.restart"
local MCP_AUTO_SETUP_KEY = "intercom.mcp_auto_setup"
local SIDEBAR_RATIO_CHAT_KEY = "intercom.sidebar_ratio.chat"
local SIDEBAR_RATIO_AGENTS_KEY = "intercom.sidebar_ratio.agents"
local RECONCILE_MS = 30000


-- Runtime state (per Tern window VM)
local unloading = false
local window_id: string = "default"
local conn_id: string = "win-" .. tostring(os.time()) .. "-" .. tostring(math.floor((tern.now() * 1000) % 9000) + 1000)
local last_active_at: number = 0
local connected = false
local connecting = false
local backoff_ms = 500
local reconnect_timer: TimerHandle? = nil
local reconcile_timer: TimerHandle? = nil
local last_hub: { [string]: any }? = nil
local pane_aliases: { [number]: string } = {}
local widget_tree: { agents_view.AgentTreeEntry }? = nil
local cached_server: util.ServerInfo? = nil

-- Named-session scoping (protocol v2). Every lookup, request and cached frame is
-- bound to the session the window currently shows; a switch bumps `session_epoch`
-- so an in-flight async sync cannot land on the wrong session.
local current_session_id: number? = nil
local current_session_name: string = ""
local session_epoch = 0
local tab_session_cache: { [number]: number } = {}
local pane_session_cache: { [number]: number } = {}
local last_resync_at: number = 0

-- Track transient panel panes opened as glimpse popups or slide-out sidebars
local glimpse_panes: { [number]: boolean } = {}
local sidebar_panes: { [number]: string } = {}

local function now_ms(): number
	return math.floor(os.time() * 1000)
end

local function read_current_session(cx: WindowCx): (number?, string)
	local ok, meta = pcall(function()
		return cx.sessions:current()
	end)
	if ok and type(meta) == "table" and type(meta.id) == "number" and meta.id >= 0 then
		local name = if type(meta.name) == "string" and meta.name ~= "" then meta.name else ("#" .. tostring(meta.id))
		return meta.id, name
	end
	return nil, ""
end

--- Refresh the tracked current session. A change invalidates every cached hub
--- frame and widget tree, so stale data from the previous session is never shown.
local function observe_current_session(cx: WindowCx): (number?, boolean)
	local sid, name = read_current_session(cx)
	local changed = sid ~= current_session_id
	if changed then
		tab_session_cache = rpc.build_tab_session_map(cx)
		session_epoch += 1
		current_session_id = sid
		current_session_name = name
		last_hub = nil
		widget_tree = nil
		tern.chrome.refresh()
	elseif name ~= "" then
		current_session_name = name
	end
	return sid, changed
end

--- Session of `pane`: its live tab mapping, else the last observation (closed panes).
local function pane_session_id(cx: WindowCx, pane: number, tab_map: { [number]: number }?): number?
	local map = if tab_map ~= nil then tab_map else rpc.build_tab_session_map(cx)
	local ok, info = pcall(function()
		return cx.session:pane(pane)
	end)
	if ok and info ~= nil then
		if type(info.tab) == "number" then
			local sid = map[info.tab]
			if type(sid) == "number" then
				pane_session_cache[pane] = sid
				return sid
			end
		end
		-- A parked agent has no tab. Only the current room's roster can establish its owner.
		if info.parked and last_hub and last_hub.session_id == current_session_id then
			for _, agent in ipairs(last_hub.agents) do
				if agent.pane == pane then return current_session_id end
			end
		end
		return nil
	end
	return pane_session_cache[pane]
end

local function pane_is_current(cx: WindowCx, pane: number): boolean
	observe_current_session(cx)
	local sid = current_session_id
	local ps = pane_session_id(cx, pane)
	return sid ~= nil and ps == sid
end

--- Pane/session pairs for every pane that still belongs to a tab. Parked panes are
--- absent: their wire session is null and the server remembers their spawn scope.
local function collect_pane_sessions(cx: WindowCx, map: { [number]: number }): { any }
	local out: { any } = {}
	local cache: { [number]: number } = {}
	local ok, panes = pcall(function()
		return cx.session:panes()
	end)
	if ok and type(panes) == "table" then
		for _, p in ipairs(panes) do
			if type(p.pane) == "number" and type(p.tab) == "number" then
				local sid = map[p.tab]
				if type(sid) == "number" then
					cache[p.pane] = sid
					table.insert(out, { pane = p.pane, session = sid })
				end
			end
		end
	end
	pane_session_cache = cache
	return tern.json.array(out)
end

local function collect_session_ids(cx: WindowCx): { number }
	local ids: { [number]: boolean } = {}
	local ok, sessions = pcall(function()
		return cx.session:sessions()
	end)
	if ok and type(sessions) == "table" then
		for _, s in ipairs(sessions) do
			if type(s.id) == "number" and s.id >= 0 then
				ids[s.id] = true
			end
		end
	end
	if current_session_id ~= nil then
		ids[current_session_id] = true
	end
	local arr: { number } = {}
	for id in pairs(ids) do
		table.insert(arr, id)
	end
	table.sort(arr)
	return tern.json.array(arr)
end

local function collect_session_metas(cx: WindowCx): { any }
	local out: { any } = {}
	local ok, list = pcall(function()
		return cx.sessions:list()
	end)
	if ok and type(list) == "table" then
		for _, s in ipairs(list) do
			if type(s.id) == "number" and s.id >= 0 then
				local sname = if type(s.name) == "string" and s.name ~= "" then s.name else ("#" .. tostring(s.id))
				table.insert(out, { id = s.id, name = sname })
			end
		end
	end
	return tern.json.array(out)
end

--- The hub frame only when it belongs to the tracked current session.
local function current_hub(): { [string]: any }?
	local hub = last_hub
	if type(hub) ~= "table" or type(hub.session_id) ~= "number" then
		return nil
	end
	if current_session_id == nil or hub.session_id ~= current_session_id then
		return nil
	end
	return hub
end

--- The hub frame for the focused pane's session (chrome formatters get the pane).
local function hub_for_pane(pane: StatusPaneInfo?): { [string]: any }?
	local hub = last_hub
	if type(hub) ~= "table" or type(hub.session_id) ~= "number" then
		return nil
	end
	local expected: number? = current_session_id
	if pane ~= nil and type(pane.tab) == "number" then
		local tab_session = tab_session_cache[pane.tab]
		if type(tab_session) == "number" then
			expected = tab_session
		end
	end
	if expected == nil or hub.session_id ~= expected then
		return nil
	end
	return hub
end

local function log_info(...: any)
	tern.log.info("tern-intercom[win]:", ...)
end

local function log_warn(...: any)
	tern.log.warn("tern-intercom[win]:", ...)
end

local function server_path(): string
	return tern.plugin.data .. "/server.json"
end

local function read_server(force_reload: boolean?): util.ServerInfo?
	if not force_reload and cached_server ~= nil then
		return cached_server
	end
	local path = server_path()
	if not tern.fs.exists(path) then
		cached_server = nil
		return nil
	end
	local ok, decoded = pcall(function()
		return tern.json.decode(tern.fs.read(path, 65536))
	end)
	if not ok then
		cached_server = nil
		return nil
	end
	local info = util.validate_server_info(decoded)
	if info and info.version ~= 2 then return nil end
	cached_server = info
	return info
end

local function ensure_window_identity(cx: WindowCx?): boolean
	local prev = window_id
	if cx ~= nil then
		local ok, key = pcall(function()
			return cx:window_key()
		end)
		if ok and type(key) == "string" and key ~= "" then
			window_id = key
		else
			window_id = "default"
		end
	else
		local env_key = tern.getenv("TERN_WINDOW_KEY")
		if type(env_key) == "string" and env_key ~= "" then
			window_id = env_key
		else
			window_id = "default"
		end
	end
	return window_id ~= prev
end

-- HTTP helper to Bun Companion ------------------------------------------------

local function block_label(block_kind: string): string
	if block_kind == BLOCK_CHAT then
		return i18n.t("manifest.blocks.chat.title", nil, "Intercom Chat")
	elseif block_kind == BLOCK_AGENTS then
		return i18n.t("manifest.blocks.agents.title", nil, "Intercom Agents")
	end
	return block_kind
end

local function block_not_ready_msg(block_kind: string): string
	return i18n.t("errors.block_not_ready", { block = block_label(block_kind) }, "{block} is not ready yet")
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

local function api_request(
	method: string,
	path: string,
	body_tbl: any?,
	cb: ((data: any?, err: string?, cx: WindowCx?) -> ())?,
	scope_session: number?,
	timeout_ms: number?
)
	local info = read_server(false) or read_server(true)
	if not info then
		if cb then
			cb(nil, i18n.t("errors.server_json_missing", nil, "Companion server.json not found (is host.luau running?)"), nil)
		end
		return
	end

	local headers: { [string]: string } = {
		["X-Intercom-Token"] = info.token,
	}
	local session_scope = if type(scope_session) == "number" then scope_session else current_session_id
	if session_scope ~= nil then
		headers["X-Tern-Session"] = tostring(session_scope)
	end
	local body: string? = nil
	if body_tbl ~= nil then
		headers["Content-Type"] = "application/json"
		body = tern.json.encode(body_tbl)
	end
	local req_timeout = if type(timeout_ms) == "number" and timeout_ms > 0
		then math.min(120000, math.floor(timeout_ms))
		else 10000

	tern.fetch(util.base_url(info) .. path, {
		method = method,
		headers = headers,
		body = body,
		timeout_ms = req_timeout,
	}, function(res: FetchResult, fresh_cx: WindowCx?)
		if res.error ~= nil then
			cached_server = nil
			if cb then
				cb(nil, res.error, fresh_cx)
			end
			return
		end
		if res.status == 401 or res.status == 403 then
			cached_server = nil
			if cb then
				cb(nil, i18n.t("errors.auth_failed", { status = res.status }, "Companion auth failed (HTTP {status})"), fresh_cx)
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
				cb(nil, msg, fresh_cx)
			end
			return
		end
		if cb then
			cb(decoded, nil, fresh_cx)
		end
	end)
end

-- Layout Helpers: Glimpse, Slide-out Sidebar, PiP, Control Room ---------------

local function is_pane_in_tree(node: TabTree, pane_id: number): boolean
	if node.pane ~= nil then
		return node.pane == pane_id
	end
	if node[1] ~= nil and is_pane_in_tree(node[1], pane_id) then
		return true
	end
	if node[2] ~= nil and is_pane_in_tree(node[2], pane_id) then
		return true
	end
	return false
end

local function count_leaves(node: TabTree): number
	if node.pane ~= nil then
		return 1
	end
	local n = 0
	if node[1] ~= nil then
		n += count_leaves(node[1])
	end
	if node[2] ~= nil then
		n += count_leaves(node[2])
	end
	return n
end

local function first_leaf_pane(node: TabTree, exclude_pane: number?): number?
	if node.pane ~= nil then
		if node.pane ~= exclude_pane then
			return node.pane
		end
		return nil
	end
	if node[1] ~= nil then
		local left = first_leaf_pane(node[1], exclude_pane)
		if left ~= nil then
			return left
		end
	end
	if node[2] ~= nil then
		return first_leaf_pane(node[2], exclude_pane)
	end
	return nil
end

local function find_right_split_share(node: TabTree, target_pane: number): number?
	if node.pane ~= nil then
		return nil
	end
	if node.split == "right" and type(node.ratio) == "number" then
		if node[2] ~= nil and node[2].pane == target_pane then
			return 1 - node.ratio
		end
	end
	if node[1] ~= nil then
		local found = find_right_split_share(node[1], target_pane)
		if found ~= nil then
			return found
		end
	end
	if node[2] ~= nil then
		return find_right_split_share(node[2], target_pane)
	end
	return nil
end

local function is_glimpse_pane(cx: WindowCx, p: PaneInfo): boolean
	if not glimpse_panes[p.pane] then
		return false
	end
	if p.tab ~= nil then
		local layout = cx.session:layout(p.tab)
		if layout ~= nil and is_pane_in_tree(layout.root, p.pane) then
			-- User docked the glimpse popup into the split tree.
			glimpse_panes[p.pane] = nil
			return false
		end
	end
	return not p.floating and not p.parked
end

local function find_block_pane(cx: WindowCx, block_kind: string, active_tab_only: boolean?): PaneInfo?
	observe_current_session(cx)
	local sid = current_session_id
	local tab_map = rpc.build_tab_session_map(cx)
	local focused_tab: number? = nil
	local focused = cx.session:focused()
	if focused ~= nil then
		local fp = cx.session:pane(focused)
		if fp ~= nil and pane_session_id(cx, focused, tab_map) == sid then
			focused_tab = fp.tab
		end
	end

	local fallback: PaneInfo? = nil
	for _, p in ipairs(cx.session:panes()) do
		if p.block == block_kind and not p.parked and type(p.tab) == "number" and tab_map[p.tab] == sid then
			if focused_tab ~= nil and p.tab == focused_tab then
				return p
			end
			if not active_tab_only and fallback == nil then
				fallback = p
			end
		end
	end
	return fallback
end

local function find_tiled_anchor(cx: WindowCx, exclude_pane: number?): number?
	observe_current_session(cx)
	local sid = current_session_id
	local tab_map = rpc.build_tab_session_map(cx)
	local focused = cx.session:focused()
	local target_tab: number? = nil
	if focused ~= nil then
		local info = cx.session:pane(focused)
		if info ~= nil then
			target_tab = info.tab
			if not info.floating and not info.parked and not is_glimpse_pane(cx, info) and focused ~= exclude_pane then
				return focused
			end
			if info.tab ~= nil then
				local layout = cx.session:layout(info.tab)
				if layout ~= nil then
					local leaf = first_leaf_pane(layout.root, exclude_pane)
					if leaf ~= nil then
						return leaf
					end
				end
			end
		end
	end
	for _, p in ipairs(cx.session:panes()) do
		if not p.floating and not p.parked and not is_glimpse_pane(cx, p) and type(p.tab) == "number" and tab_map[p.tab] == sid and (target_tab == nil or p.tab == target_tab) and p.pane ~= exclude_pane then
			return p.pane
		end
	end
	return nil
end

local function close_legacy_canvas_hubs(cx: WindowCx)
	local ok_list, canvases = pcall(function()
		return cx.canvas:list()
	end)
	if not ok_list or type(canvases) ~= "table" then
		return
	end
	local tab_map = rpc.build_tab_session_map(cx)
	observe_current_session(cx)
	for _, c in ipairs(canvases) do
		if c.owner == PLUGIN_ID and pane_session_id(cx, c.pane, tab_map) == current_session_id then
			pcall(function()
				cx.layout:close(c.pane)
			end)
		end
	end
end

local function ratio_key_for(block_kind: string): string
	return if block_kind == BLOCK_CHAT then SIDEBAR_RATIO_CHAT_KEY else SIDEBAR_RATIO_AGENTS_KEY
end

local function load_saved_ratio(block_kind: string, default_ratio: number): number
	local ok, val = pcall(tern.kv.get, ratio_key_for(block_kind))
	if ok and type(val) == "number" and val >= 0.16 and val <= 0.65 then
		return val
	end
	return default_ratio
end

local function save_sidebar_ratio(cx: WindowCx, pane_info: PaneInfo, block_kind: string)
	if pane_info.tab == nil then
		return
	end
	local layout = cx.session:layout(pane_info.tab)
	if layout == nil then
		return
	end
	local share = find_right_split_share(layout.root, pane_info.pane)
	if share ~= nil and share >= 0.16 and share <= 0.65 then
		pcall(tern.kv.set, ratio_key_for(block_kind), share)
	end
end

--- Toggle a centered floating `glimpse` popup over the current tab (never disturbs splits).
local function toggle_glimpse(cx: WindowCx, block_kind: string): (number?, string?)
	close_legacy_canvas_hubs(cx)
	local existing = find_block_pane(cx, block_kind, true)
	if existing ~= nil then
		if is_glimpse_pane(cx, existing) or existing.floating then
			glimpse_panes[existing.pane] = nil
			pcall(function()
				cx.layout:close(existing.pane)
			end)
			return existing.pane, nil
		end
		pcall(function()
			cx.layout:focus(existing.pane)
		end)
		return existing.pane, nil
	end

	local pane = cx:new_block(block_kind, nil, "glimpse", { focus = true })
	if pane == nil then
		return nil, block_not_ready_msg(block_kind)
	end
	glimpse_panes[pane] = true
	return pane, nil
end

--- Toggle a slide-out right sidebar drawer on the active tab, remembering dragged width.
local function toggle_sidebar(cx: WindowCx, block_kind: string, default_ratio: number): (number?, string?)
	close_legacy_canvas_hubs(cx)
	local existing = find_block_pane(cx, block_kind, true)
	if existing ~= nil then
		if existing.tab ~= nil then
			local layout = cx.session:layout(existing.tab)
			if layout ~= nil and count_leaves(layout.root) > 1 then
				save_sidebar_ratio(cx, existing, block_kind)
				sidebar_panes[existing.pane] = nil
				glimpse_panes[existing.pane] = nil
				pcall(function()
					cx.layout:close(existing.pane)
				end)
				return existing.pane, nil
			end
		end
		pcall(function()
			cx.layout:focus(existing.pane)
		end)
		return existing.pane, nil
	end

	local anchor = find_tiled_anchor(cx, nil)
	local ratio = load_saved_ratio(block_kind, default_ratio)
	local opts: BlockOpts = if anchor ~= nil
		then { target = anchor, dir = "right", ratio = ratio, focus = true }
		else { ratio = ratio, focus = true }
	local pane = cx:new_block(block_kind, nil, "beside", opts)
	if pane == nil then
		return nil, block_not_ready_msg(block_kind)
	end
	sidebar_panes[pane] = block_kind
	return pane, nil
end

--- Open or focus a block as a corner Picture-in-Picture float.
local function float_panel(cx: WindowCx, block_kind: string, should_focus: boolean?): (number?, string?)
	close_legacy_canvas_hubs(cx)
	local focus_flag = if should_focus == false then false else true
	local anchor = find_tiled_anchor(cx, nil)
	local existing = find_block_pane(cx, block_kind, true)
	local pane_id: number? = if existing ~= nil
		then existing.pane
		else cx:new_block(block_kind, nil, "beside", { focus = focus_flag })
	if pane_id == nil then
		return nil, block_not_ready_msg(block_kind)
	end
	if anchor ~= nil and anchor ~= pane_id then
		pcall(function()
			cx.layout:float(pane_id, anchor, "br", { focus = focus_flag, size = { 0.36, 0.48 } })
		end)
	end
	return pane_id, nil
end

--- Open or focus a dedicated Control Room tab: left 1/3 Agents, right 2/3 Chat (deduplicated).
local function open_control_room(cx: WindowCx, should_focus: boolean?): (number?, string?)
	close_legacy_canvas_hubs(cx)
	local focus_flag = if should_focus == false then false else true
	local existing_chat = find_block_pane(cx, BLOCK_CHAT, false)
	local existing_agents = find_block_pane(cx, BLOCK_AGENTS, false)
	if existing_chat ~= nil and existing_agents ~= nil and existing_chat.tab ~= nil and existing_chat.tab == existing_agents.tab then
		if focus_flag then
			pcall(function()
				cx.layout:focus(existing_chat.pane)
			end)
		end
		return existing_chat.pane, nil
	end

	local agents_pane = cx:new_block(BLOCK_AGENTS, nil, "tab", { focus = false })
	if agents_pane == nil then
		return nil, block_not_ready_msg(BLOCK_AGENTS)
	end
	local chat_pane = cx:new_block(BLOCK_CHAT, nil, "beside", {
		target = agents_pane,
		dir = "right",
		ratio = 0.67,
		focus = focus_flag,
	})
	if chat_pane == nil then
		if focus_flag then
			pcall(function()
				cx.layout:focus(agents_pane)
			end)
		end
		return agents_pane, nil
	end
	return chat_pane, nil
end

--- Open or focus a panel honoring explicit placement (`glimpse`/`below`/`over`/`tab`/`pip`/`beside`/`split`/`default`)
--- and `focus` flag (`focus = false` preserves current focus).
local function open_panel_with_placement(
	cx: WindowCx,
	block_kind: string,
	prefer_how: string?,
	should_focus: boolean?,
	recipient: string?
): (number?, string?)
	close_legacy_canvas_hubs(cx)
	if recipient ~= nil then
		local recipient_pane = tonumber(recipient)
		if recipient_pane ~= nil and not pane_is_current(cx, recipient_pane) then
			recipient = nil
		end
	end
	local focus_flag = if should_focus == false then false else true
	local existing = find_block_pane(cx, block_kind, false)
	if existing ~= nil then
		if focus_flag then
			pcall(function()
				cx.layout:focus(existing.pane)
			end)
		end
		if recipient then
			cx.session:event(existing.pane, { ev = "change", id = "dock.meta.target", value = recipient })
		end
		return existing.pane, nil
	end

	local how = prefer_how or "glimpse"
	if how == "tab" then
		return open_control_room(cx, focus_flag)
	elseif how == "pip" then
		return float_panel(cx, block_kind, focus_flag)
	elseif how == "glimpse" then
		local pane = cx:new_block(block_kind, if recipient then { recipient } else nil, "glimpse", { focus = focus_flag })
		if pane == nil then
			return nil, block_not_ready_msg(block_kind)
		end
		glimpse_panes[pane] = true
		return pane, nil
	elseif how == "below" or how == "over" or how == "beside" or how == "split" or how == "default" then
		local anchor = find_tiled_anchor(cx, nil)
		local opts: BlockOpts = { focus = focus_flag }
		if (how == "beside" or how == "split" or how == "default") and anchor ~= nil then
			opts.target = anchor
			opts.dir = "right"
			opts.ratio = load_saved_ratio(block_kind, if block_kind == BLOCK_CHAT then 0.30 else 0.26)
		end
		local pane = cx:new_block(block_kind, nil, how :: How, opts)
		if pane == nil then
			return nil, block_not_ready_msg(block_kind)
		end
		if how == "beside" or how == "split" or how == "default" then
			sidebar_panes[pane] = block_kind
		end
		return pane, nil
	end

	-- Fallback: centered glimpse popup
	local pane = cx:new_block(block_kind, nil, "glimpse", { focus = focus_flag })
	if pane == nil then
		return nil, block_not_ready_msg(block_kind)
	end
	glimpse_panes[pane] = true
	return pane, nil
end

--- Dismiss a floating glimpse, PiP float, or slide-out sidebar pane cleanly on `Esc` / `q`.
local function dismiss_panel(cx: WindowCx, block_kind: string)
	local focused = cx.session:focused()
	local target: PaneInfo? = nil
	if focused ~= nil then
		local fp = cx.session:pane(focused)
		if fp ~= nil and fp.block == block_kind then
			target = fp
		end
	end
	if target == nil then
		target = find_block_pane(cx, block_kind, true)
	end
	if target == nil then
		return
	end
	if is_glimpse_pane(cx, target) or target.floating then
		glimpse_panes[target.pane] = nil
		sidebar_panes[target.pane] = nil
		pcall(function()
			cx.layout:close(target.pane)
		end)
		return
	end
	if target.tab ~= nil then
		local layout = cx.session:layout(target.tab)
		if layout ~= nil and count_leaves(layout.root) > 1 and sidebar_panes[target.pane] == block_kind then
			save_sidebar_ratio(cx, target, block_kind)
			sidebar_panes[target.pane] = nil
			pcall(function()
				cx.layout:close(target.pane)
			end)
		end
	end
end

-- Upstream Window Sync & Events -----------------------------------------------

local function sanitize_resource_seg(raw: string): string
	local s = util.trim(raw)
	s = string.gsub(s, "%s+", "-")
	s = string.gsub(s, "[#%?%*&<>|\"'`]+", "")
	s = string.gsub(s, "%.+$", "")
	return s
end

local function collect_resources(
	cx: WindowCx,
	sid: number?,
	tab_map: { [number]: number },
	boards_arr: { any },
	session_metas: { any }
): { any }
	local out: { any } = {}
	local seen: { [string]: boolean } = {}
	local function push_res(item: { [string]: any })
		local key = string.lower(tostring(item.id or ""))
		if key == "" or seen[key] then
			return
		end
		seen[key] = true
		table.insert(out, item)
	end

	local ok_p, panes = pcall(function()
		return cx.session:panes()
	end)
	if ok_p and type(panes) == "table" then
		for _, p in ipairs(panes) do
			if type(p.pane) ~= "number" then
				continue
			end
			local p_sid = if type(p.tab) == "number" then tab_map[p.tab] else pane_session_cache[p.pane]
			if sid ~= nil and p_sid ~= nil and p_sid ~= sid then
				continue
			end
			if p.block == BLOCK_AGENTS or p.block == BLOCK_CHAT then
				continue
			end
			local pkind = p.kind
			local title = util.trim(p.title or "")
			if pkind == "board" then
				local seg = sanitize_resource_seg(util.basename(title))
				if seg == "" then seg = tostring(p.pane) end
				push_res({ id = "#board." .. seg, kind = "board", label = if title ~= "" then util.basename(title) else ("board:" .. tostring(p.pane)), pane = p.pane, path = if title ~= "" then title else tern.json.null })
			elseif pkind == "canvas" then
				push_res({ id = "#whiteboard." .. tostring(p.pane), kind = "whiteboard", label = if title ~= "" then title else ("Whiteboard #" .. tostring(p.pane)), pane = p.pane })
			elseif pkind == "file" then
				local base = if title ~= "" then util.basename(title) else tostring(p.pane)
				local seg = sanitize_resource_seg(base)
				if seg == "" then seg = tostring(p.pane) end
				push_res({ id = "#doc." .. seg, kind = "doc", label = base, pane = p.pane, path = if title ~= "" then title else tern.json.null, detail = if type(p.cwd) == "string" and p.cwd ~= "" then util.basename(p.cwd) else tern.json.null })
			elseif pkind == "notebook" then
				local base = if title ~= "" then util.basename(title) else tostring(p.pane)
				local seg = sanitize_resource_seg(base)
				if seg == "" then seg = tostring(p.pane) end
				push_res({ id = "#notebook." .. seg, kind = "notebook", label = base, pane = p.pane, path = if title ~= "" then title else tern.json.null })
			elseif pkind == "browser" then
				push_res({ id = "#browser." .. tostring(p.pane), kind = "browser", label = if title ~= "" then util.truncate(title, 28) else ("Browser #" .. tostring(p.pane)), pane = p.pane })
			elseif pkind == "git" then
				push_res({ id = "#git." .. tostring(p.pane), kind = "git", label = if title ~= "" then util.truncate(title, 28) else ("Git #" .. tostring(p.pane)), pane = p.pane })
			elseif pkind == "database" then
				push_res({ id = "#db." .. tostring(p.pane), kind = "db", label = if title ~= "" then util.truncate(title, 28) else ("DB #" .. tostring(p.pane)), pane = p.pane })
			elseif pkind == "terminal" or pkind == "agent" then
				local alias = pane_aliases[p.pane]
				local seg = if type(alias) == "string" and alias ~= "" then sanitize_resource_seg(alias) else tostring(p.pane)
				local label = if type(alias) == "string" and alias ~= "" then alias elseif title ~= "" then util.truncate(title, 28) else ("pane:" .. tostring(p.pane))
				push_res({ id = "#pane." .. seg, kind = "pane", label = label, detail = if type(p.program) == "string" and p.program ~= "" then p.program else tern.json.null, pane = p.pane, path = if type(p.cwd) == "string" and p.cwd ~= "" then p.cwd else tern.json.null })
			end
		end
	end

	for _, b in ipairs(boards_arr) do
		if type(b) == "table" and type(b.path) == "string" and b.path ~= "" then
			local base = util.basename(b.path)
			local seg = sanitize_resource_seg(base)
			if seg ~= "" then
				push_res({
					id = "#board." .. seg,
					kind = "board",
					label = base,
					path = b.path,
					pane = if type(b.pane) == "number" then b.pane else tern.json.null,
				})
			end
		end
	end

	for _, s in ipairs(session_metas) do
		if type(s) == "table" and type(s.id) == "number" and type(s.name) == "string" then
			local seg = sanitize_resource_seg(s.name)
			if seg == "" then seg = tostring(s.id) end
			push_res({
				id = "#session." .. seg,
				kind = "session",
				label = s.name,
				session_id = s.id,
			})
		end
	end

	return tern.json.array(out)
end

local function post_sync(cx: WindowCx)
	if unloading then
		return
	end
	ensure_window_identity(cx)
	local sid = observe_current_session(cx)
	local epoch = session_epoch
	local focused = cx.session:focused()
	local agents = rpc.collect_agent_rows(cx)
	local active_chat = find_block_pane(cx, BLOCK_CHAT, false)
	local tab_map = rpc.build_tab_session_map(cx)
	tab_session_cache = tab_map
	local pane_sessions = collect_pane_sessions(cx, tab_map)
	local session_ids = collect_session_ids(cx)
	local session_metas = collect_session_metas(cx)

	local function send_payload(boards_arr: { any })
		-- A session switch while the board awaitable ran invalidates this payload.
		if unloading or epoch ~= session_epoch then
			return
		end
		api_request("POST", "/bridge/sync", {
			window_id = window_id,
			conn_id = conn_id,
			session_id = if sid ~= nil then sid else tern.json.null,
			session_name = if current_session_name ~= "" then current_session_name else tern.json.null,
			session_ids = session_ids,
			sessions = session_metas,
			pane_sessions = pane_sessions,
			focused_pane = if focused ~= nil then focused else tern.json.null,
			last_active_at = if last_active_at > 0 then last_active_at else now_ms(),
			hub_pane = if active_chat ~= nil then active_chat.pane else tern.json.null,
			agents = agents,
			boards = boards_arr,
			resources = collect_resources(cx, sid, tab_map, boards_arr, session_metas),
		}, nil, sid)
	end

	local ok_b, aw = pcall(function()
		return cx.board:boards()
	end)
	if ok_b and aw ~= nil then
		(aw :: Awaitable<{ { path: string, pane: number?, open: boolean } }>):next(function(list, err)
			if unloading or epoch ~= session_epoch then
				return
			end
			local arr: { any } = {}
			if err == nil and type(list) == "table" then
				for _, b in ipairs(list) do
					-- Board discovery spans every session in the window; only boards
					-- open in the current session belong in its snapshot.
					if sid ~= nil and type(b.pane) == "number" and pane_session_cache[b.pane] == sid then
						table.insert(arr, {
							path = b.path,
							pane = if b.pane ~= nil then b.pane else tern.json.null,
							open = b.open == true,
						})
					end
				end
			end
			send_payload(tern.json.array(arr))
		end)
	else
		send_payload(tern.json.array({}))
	end
end

local function post_event(cx: WindowCx, ev_type: string, payload: { [string]: any })
	if unloading or not connected then
		return
	end
	ensure_window_identity(cx)
	local sid = observe_current_session(cx)
	if type(payload.pane) == "number" and payload.session == nil then
		local pane_sid = pane_session_id(cx, payload.pane)
		payload.session = if pane_sid ~= nil then pane_sid else tern.json.null
	end
	api_request("POST", "/bridge/event", {
		window_id = window_id,
		conn_id = conn_id,
		session_id = if sid ~= nil then sid else tern.json.null,
		type = ev_type,
		at = now_ms(),
		payload = payload,
	}, nil, sid)
end

--- Clear and re-sync promptly after a switch or a session ending.
local function refresh_session(cx: WindowCx): boolean
	local _, changed = observe_current_session(cx)
	if changed and connected and not unloading then
		post_sync(cx)
	end
	return changed
end

local function maybe_resync(cx: WindowCx)
	if not connected or unloading then
		return
	end
	local at = now_ms()
	if at - last_resync_at >= 1000 then
		last_resync_at = at
		post_sync(cx)
	end
end

local function send_rpc_reply(rpc_id: string, ok: boolean, payload: any)
	if ok then
		api_request("POST", "/bridge/reply", {
			id = rpc_id,
			ok = true,
			result = payload,
		}, nil)
	else
		api_request("POST", "/bridge/reply", {
			id = rpc_id,
			ok = false,
			error = payload,
		}, nil)
	end
end

-- SSE Stream Loop -------------------------------------------------------------

local connect_sse: () -> ()

local function schedule_reconnect()
	if unloading then
		return
	end
	connected = false
	connecting = false
	tern.chrome.refresh()

	if reconnect_timer ~= nil then
		return
	end
	local delay = backoff_ms
	backoff_ms = util.next_backoff_ms(backoff_ms)
	reconnect_timer = tern.timer(delay, function()
		reconnect_timer = nil
		if not unloading then
			connect_sse()
		end
	end)
end

local rpc_hooks: rpc.RpcHooks = {
	open_hub = function(cx: WindowCx, params: { [string]: any })
		observe_current_session(cx)
		local target_session = if type(params) == "table" and type(params.session_id) == "number"
			then params.session_id
			else nil
		if target_session ~= nil and target_session ~= current_session_id then
			-- The server addressed a session this window does not show; opening the
			-- hub here would put it in the wrong session.
			return nil, i18n.t("errors.session_not_visible", nil, "That Tern session is not shown in this window")
		end
		local how = if type(params) == "table" and type(params.how) == "string" then params.how else "glimpse"
		local focus_flag: boolean? = if type(params) == "table" and type(params.focus) == "boolean"
			then params.focus
			else true
		return open_panel_with_placement(cx, BLOCK_CHAT, how, focus_flag)
	end,
}

local function handle_sse_event(ev: sse.SseEvent, cx: WindowCx?)
	if ev.event == "rpc" then
		local ok_dec, msg = pcall(tern.json.decode, ev.data)
		if not ok_dec or type(msg) ~= "table" or type(msg.id) ~= "string" or type(msg.method) ~= "string" then
			log_warn("malformed rpc frame", util.truncate(ev.data, 120))
			return
		end
		if cx == nil then
			send_rpc_reply(msg.id, false, { code = "NO_WINDOW_CX", message = "window context unavailable" })
			return
		end
		rpc.dispatch(cx, msg.method, msg.params, rpc_hooks, function(ok, payload)
			send_rpc_reply(msg.id, ok, payload)
		end)
		return
	end

	if ev.event == "hub" then
		local ok_dec, snap = pcall(tern.json.decode, ev.data)
		if not ok_dec or type(snap) ~= "table" then
			return
		end
		local expected = current_session_id
		if expected == nil and cx ~= nil then
			local observed = observe_current_session(cx)
			expected = observed
		end
		local frame_session = snap.session_id
		if expected == nil or type(frame_session) ~= "number" or frame_session ~= expected then
			-- Never show a global or other-session snapshot; ask the server for ours.
			if cx ~= nil then
				local _, changed = observe_current_session(cx)
				if changed or type(frame_session) ~= "number" or frame_session ~= current_session_id then
					maybe_resync(cx)
				end
			end
			return
		end
		last_hub = snap
		-- Chrome formatters run once per tab on a 4 ms budget. Index this room
		-- once per accepted frame, replacing renamed, cleared and departed aliases.
		table.clear(pane_aliases)
		for _, agent in ipairs(snap.agents) do
			if type(agent.alias) == "string" and agent.alias ~= "" then
				pane_aliases[agent.pane] = string.gsub(agent.alias, "%c+", " ")
			end
		end
		widget_tree = nil
		tern.chrome.refresh()
		return
	end
end

connect_sse = function()
	if unloading or connecting then
		return
	end
	local info = read_server(true)
	if not info then
		schedule_reconnect()
		return
	end

	ensure_window_identity(nil)
	connecting = true
	local parser = sse.new()
	local synced_on_open = false

	local url = util.base_url(info)
		.. "/bridge/stream?window_id="
		.. util.url_encode(window_id)
		.. "&conn_id="
		.. util.url_encode(conn_id)

	tern.fetch(url, {
		method = "GET",
		headers = {
			["X-Intercom-Token"] = info.token,
			["Accept"] = "text/event-stream",
		},
		timeout_ms = math.huge,
		stream = function(chunk: string, head: FetchHead, fresh_cx: WindowCx?): boolean?
			if unloading then
				return false
			end
			if head.status ~= 200 then
				return false
			end
			if not synced_on_open then
				synced_on_open = true
				if fresh_cx ~= nil and ensure_window_identity(fresh_cx) then
					backoff_ms = 500
					return false
				end
				connected = true
				backoff_ms = 500
				log_info("SSE connected", window_id, conn_id)
				if fresh_cx ~= nil then
					last_active_at = now_ms()
					post_sync(fresh_cx)
				end
				tern.chrome.refresh()
			end
			local events = sse.feed(parser, chunk)
			for _, ev in ipairs(events) do
				handle_sse_event(ev, fresh_cx)
			end
			return nil
		end,
	}, function(_result: FetchResult)
		connecting = false
		if unloading then
			return
		end
		cached_server = nil
		schedule_reconnect()
	end)
end

-- Zero-Panel Quick Interactive Flows (cx:pick & cx:prompt) --------------------

local function get_hub_agents(): { { [string]: any } }
	local hub = current_hub()
	if hub ~= nil and type(hub.agents) == "table" then
		return hub.agents
	end
	return {}
end

local function message_reply_target(m: { [string]: any }): (number | string)?
	if type(m.meta) == "table" and m.meta.carly_sender == true then return "@carly" end
	if type(m.from_pane) == "number" and m.from_alive ~= false then return m.from_pane end
	return nil
end

local function get_hub_messages(): { { [string]: any } }
	local hub = current_hub()
	if hub ~= nil and type(hub.messages) == "table" then
		return hub.messages
	end
	return {}
end

local function build_agent_pick_items(cx: WindowCx, include_broadcast: boolean): { PickItem }
	observe_current_session(cx)
	local items: { PickItem } = {}
	if include_broadcast then
		table.insert(items, {
			label = i18n.t("flow.pick_broadcast_label", nil, "@all (Broadcast)"),
			detail = i18n.t("flow.pick_broadcast_detail", nil, "All online agents"),
			icon = "broadcast",
			target = "@all",
			pane = nil,
			display = "@all",
		})
	end

	local agents = get_hub_agents()
	if #agents == 0 then
		local sid = current_session_id
		for _, a in ipairs(rpc.collect_agent_rows(cx)) do
			if type(a.session) ~= "number" or a.session ~= sid then
				continue
			end
			local name = util.agent_display_name(a)
			local state_text = i18n.t(
				"state.short",
				{ state = i18n.state_key(a.state) },
				"{state, select, waiting_input {waiting} working {working} idle {idle} exited {exited} other {idle}}"
			)
			table.insert(items, {
				label = name,
				detail = i18n.t("common.runtime_state", { runtime = util.agent_kind_label(a), state = state_text }, "{runtime} · {state}"),
				icon = if a.state == "waiting_input" then "bell" else "user",
				target = a.pane,
				pane = a.pane,
				display = name,
				muted = false,
			})
		end
	else
		for _, a in ipairs(agents) do
			local name = util.agent_display_name(a)
			local state = tostring(a.state or "idle")
			local state_text = i18n.t(
				"state.short",
				{ state = i18n.state_key(state) },
				"{state, select, waiting_input {waiting} working {working} idle {idle} exited {exited} other {idle}}"
			)
			local runtime = util.agent_kind_label(a)
			local detail = if a.muted == true
				then i18n.t("common.runtime_state_muted", { runtime = runtime, state = state_text }, "{runtime} · {state} · muted")
				else i18n.t("common.runtime_state", { runtime = runtime, state = state_text }, "{runtime} · {state}")
			table.insert(items, {
				label = name,
				detail = detail,
				icon = if state == "waiting_input" then "bell" else "user",
				target = if type(a.alias) == "string" and a.alias ~= "" then a.alias else a.pane,
				pane = a.pane,
				display = name,
				muted = a.muted == true,
			})
		end
	end
	return items
end

local function prompt_send_to_target(
	cx: WindowCx,
	target: number | string,
	label: string,
	thread_id: string?,
	in_reply_to: string?,
	inherited_scope: number?
)
	local scope_session = if type(inherited_scope) == "number" then inherited_scope else observe_current_session(cx)
	local placeholder = if thread_id ~= nil
		then i18n.t("flow.prompt_reply_to", { name = label }, "Reply to {name}…")
		else i18n.t("flow.prompt_message_to", { name = label }, "Message to {name}…")
	cx:prompt({
		placeholder = placeholder,
		icon = "send",
		action = i18n.t("flow.action.send", nil, "send"),
	}):next(function(text, err, fresh_cx)
		if err ~= nil or type(text) ~= "string" or util.trim(text) == "" then
			return
		end
		local payload: { [string]: any } = {
			from_label = "human",
			to = target,
			body = util.trim(text),
			kind = if thread_id ~= nil then "reply" else "request",
			human = true,
		}
		if thread_id ~= nil then
			payload.thread_id = thread_id
		end
		if in_reply_to ~= nil then
			payload.in_reply_to = in_reply_to
		end
		api_request("POST", "/api/messages/send", payload, function(_data, send_err, cb_cx)
			local active_cx = cb_cx or fresh_cx
			if not active_cx then
				return
			end
			if send_err then
				active_cx:toast("error", i18n.t("toast.send_failed", nil, "Intercom send failed"), send_err)
			else
				active_cx:toast("success", i18n.t("toast.sent_to", { name = label }, "Sent to {name}"))
			end
		end, scope_session)
	end)
end

local function flow_quick_send(cx: WindowCx)
	local scope_session = observe_current_session(cx)
	local items = build_agent_pick_items(cx, true)
	table.insert(items, { label = "@carly", icon = "sparkle", target = "@carly", display = "Carly" })
	cx:pick({
		items = items,
		placeholder = i18n.t("flow.pick_send", nil, "Send message to…"),
		icon = "send",
		action = i18n.t("flow.action.choose", nil, "choose"),
	}):next(function(choice, err, fresh_cx)
		if err ~= nil or choice == nil or fresh_cx == nil then
			return
		end
		prompt_send_to_target(fresh_cx, choice.target, tostring(choice.display or choice.label), nil, nil, scope_session)
	end)
end

local function flow_jump_waiting_or_agent(cx: WindowCx)
	local scope_session = observe_current_session(cx)
	for _, a in ipairs(get_hub_agents()) do
		if a.state == "waiting_input" and type(a.pane) == "number" and pane_is_current(cx, a.pane) then
			pcall(function()
				cx.layout:focus(a.pane)
			end)
			cx:toast(
				"info",
				i18n.t("toast.jumped_to", { name = util.agent_display_name(a) }, "Jumped to {name}"),
				i18n.t("toast.waiting_for_input", nil, "Waiting for input")
			)
			return
		end
	end
	local items = build_agent_pick_items(cx, false)
	if #items == 0 then
		cx:toast("info", i18n.t("toast.no_waiting", nil, "No active agents to jump to"))
		return
	end
	cx:pick({
		items = items,
		placeholder = i18n.t("flow.pick_jump", nil, "Jump to agent pane…"),
		icon = "eye",
		action = i18n.t("flow.action.focus", nil, "focus"),
	}):next(function(choice, err, fresh_cx)
		if err ~= nil or choice == nil or fresh_cx == nil or type(choice.pane) ~= "number" then
			return
		end
		if pane_session_id(fresh_cx, choice.pane) ~= scope_session then
			return
		end
		pcall(function()
			fresh_cx.layout:focus(choice.pane)
		end)
	end)
end

local function flow_alias_pane(cx: WindowCx, pane_num: number, inherited_scope: number?)
	local scope_session = if type(inherited_scope) == "number" then inherited_scope else observe_current_session(cx)
	if pane_session_id(cx, pane_num) ~= scope_session then
		cx:toast("warning", i18n.t("errors.session_not_visible", nil, "That Tern session is not shown in this window"))
		return
	end
	cx:prompt({
		placeholder = i18n.t("flow.prompt_alias", nil, "New alias for agent (e.g. omp-left, reviewer)…"),
		icon = "tag",
		action = i18n.t("flow.action.save_alias", nil, "save alias"),
	}):next(function(alias_text, err, fresh_cx)
		if err ~= nil or type(alias_text) ~= "string" or util.trim(alias_text) == "" or fresh_cx == nil then
			return
		end
		local trimmed_alias = util.trim(alias_text)
		api_request("POST", "/api/agents/register", {
			pane = pane_num,
			alias = trimmed_alias,
		}, function(_data, reg_err, cb_cx)
			local active_cx = cb_cx or fresh_cx
			if reg_err then
				active_cx:toast("error", i18n.t("toast.alias_failed", nil, "Alias update failed"), reg_err)
			else
				active_cx:toast("success", i18n.t("toast.alias_saved", { alias = trimmed_alias }, "Alias saved: {alias}"))
			end
		end, scope_session)
	end)
end

local function flow_pick_and_control(cx: WindowCx, action: "alias" | "toggle_mute" | "interrupt" | "stop", placeholder: string)
	local scope_session = observe_current_session(cx)
	local items = build_agent_pick_items(cx, false)
	if #items == 0 then
		cx:toast("info", i18n.t("toast.no_agents", nil, "No active agents"))
		return
	end
	cx:pick({
		items = items,
		placeholder = placeholder,
		icon = "users",
		action = i18n.t("flow.action.select", nil, "select"),
	}):next(function(choice, err, fresh_cx)
		if err ~= nil or choice == nil or fresh_cx == nil or type(choice.pane) ~= "number" then
			return
		end
		if action == "alias" then
			flow_alias_pane(fresh_cx, choice.pane, scope_session)
			return
		end
		if pane_session_id(fresh_cx, choice.pane) ~= scope_session then
			return
		end
		local ctrl_action = if action == "toggle_mute"
			then (if choice.muted == true then "unmute" else "mute")
			else action
		api_request("POST", "/api/agents/control", {
			target = choice.pane,
			action = ctrl_action,
		}, function(_data, ctrl_err, cb_cx)
			local active_cx = cb_cx or fresh_cx
			local act_text = action_label(ctrl_action)
			if ctrl_err then
				active_cx:toast("error", i18n.t("toast.agent_action_failed", { action = act_text }, "Agent {action} failed"), ctrl_err)
			else
				active_cx:toast("info", i18n.t("toast.agent_action", { name = tostring(choice.display or choice.label), action = act_text }, "{name}: {action}"))
			end
		end, scope_session)
	end)
end

local function flow_spawn_agent(cx: WindowCx, selected_parent: number?)
	local scope_session = observe_current_session(cx)
	local focused = cx.session:focused()
	local parent: number? = nil
	local default_cwd = ""
	if focused ~= nil and pane_session_id(cx, focused) == scope_session then
		local pinfo = cx.session:pane(focused)
		if pinfo then
			default_cwd = pinfo.cwd or ""
			if pinfo.kind == "agent" then parent = focused end
		end
	end
	if scope_session == nil or (selected_parent ~= nil and pane_session_id(cx, selected_parent) ~= scope_session) then
		cx:toast("warning", i18n.t("errors.session_not_visible", nil, "That Tern session is not shown in this window"))
		return
	end
	if selected_parent ~= nil then
		local pinfo = cx.session:pane(selected_parent)
		if not pinfo then return end
		default_cwd = pinfo.cwd or default_cwd
		parent = selected_parent
	end
	if default_cwd == "" then
		default_cwd = tern.getenv("HOME") or "/"
	end

	local presets: { PickItem } = {
		{ label = "omp", detail = i18n.t("flow.preset_omp_detail", nil, "Native Tern omp agent"), icon = "app-omp", preset = "omp" },
		{ label = "Antigravity (agy)", detail = "tern acp agy", icon = "sparkle", preset = "agy" },
		{ label = "Codex", detail = "tern acp codex", icon = "app-codex", preset = "codex" },
		{ label = "Copilot", detail = "tern acp copilot", icon = "plug", preset = "copilot" },
		{ label = "pi-acp", detail = "tern acp pi-acp", icon = "pi-mark", preset = "pi-acp" },
		{ label = i18n.t("flow.preset_default", nil, "Tern Default Agent"), detail = i18n.t("flow.preset_default_detail", nil, "Settings › Agents › Default"), icon = "rocket", preset = "default" },
	}

	cx:pick({
		items = presets,
		placeholder = if parent
			then i18n.t("flow.prompt_spawn_child", nil, "Choose a child agent to start parked…")
			else i18n.t("flow.prompt_spawn", nil, "Choose agent runtime to spawn…"),
		icon = "rocket",
		action = i18n.t("flow.action.choose", nil, "choose"),
	}):next(function(choice, err, fresh_cx)
		if err ~= nil or choice == nil or fresh_cx == nil then
			return
		end
		local preset = tostring(choice.preset or "default")
		fresh_cx:prompt({
			placeholder = i18n.t("flow.prompt_initial", { name = choice.label }, "Initial prompt for {name}…"),
			icon = "rocket",
			action = i18n.t("flow.action.spawn", nil, "spawn"),
		}):next(function(prompt_text, perr, cx2)
			if perr ~= nil or type(prompt_text) ~= "string" or util.trim(prompt_text) == "" or cx2 == nil then
				return
			end
			local payload: { [string]: any } = {
				cwd = default_cwd,
				prompt = util.trim(prompt_text),
				parent = parent,
				how = if parent then nil else "split",
			}
			if preset ~= "default" then
				payload.agent = preset
			end
			api_request("POST", "/api/agents/spawn", payload, function(data, serr, cx3)
				local active_cx = cx3 or cx2
				if not active_cx then
					return
				end
				if serr then
					active_cx:toast("error", i18n.t("toast.spawn_failed", nil, "Spawn failed"), serr)
				elseif type(data.restore_error) == "string" then
					active_cx:toast("warning", i18n.t("toast.spawn_restore_failed", nil, "Agent started but the previous session could not be restored"), data.restore_error)
				elseif type(data.park_error) == "string" then
					active_cx:toast("warning", i18n.t("toast.spawn_unparked", nil, "Agent started but was not parked"), data.park_error)
				else
					local sub = if type(data) == "table" and type(data.alias) == "string" then data.alias else nil
					local msg = if data.parked
						then i18n.t("toast.parked", { name = choice.label }, "Parked {name}")
						else i18n.t("toast.spawned", { name = choice.label }, "Spawned {name}")
					active_cx:toast("success", msg, sub)
				end
			end, scope_session)
		end)
	end)
end

local function default_open_lane(): string
	local hub = current_hub()
	if hub ~= nil and type(hub.board) == "table" and type(hub.board.lanes) == "table" then
		for _, lane in ipairs(hub.board.lanes) do
			if lane.complete ~= true and type(lane.title) == "string" and lane.title ~= "" then
				return lane.title
			end
		end
		local first = hub.board.lanes[1]
		if type(first) == "table" and type(first.title) == "string" and first.title ~= "" then
			return first.title
		end
	end
	return "Todo"
end

local function flow_open_board(cx: WindowCx)
	local scope_session = observe_current_session(cx)
	local hub = current_hub()
	local board_path: string? = nil
	if hub ~= nil and type(hub.board) == "table" and type(hub.board.path) == "string" and hub.board.path ~= "" then
		board_path = hub.board.path
	elseif hub ~= nil and type(hub.settings) == "table" and type(hub.settings.default_board_path) == "string" then
		board_path = hub.settings.default_board_path
	end
	if board_path == nil or board_path == "" then
		local focused = cx.session:focused()
		local cwd = ""
		if focused ~= nil then
			local pinfo = cx.session:pane(focused)
			if pinfo and type(pinfo.cwd) == "string" then
				cwd = pinfo.cwd
			end
		end
		board_path = if cwd ~= "" then (cwd .. "/TODO.md") else "TODO.md"
	end

	api_request("POST", "/api/board/open", {
		path = board_path,
		how = "beside",
		set_default = true,
	}, function(_data, err, fresh_cx)
		if err and fresh_cx then
			pcall(function()
				fresh_cx.board:open(board_path :: string, { how = "beside" })
			end)
		end
	end, scope_session)
end

local function flow_quick_board_add(cx: WindowCx)
	local scope_session = observe_current_session(cx)
	local target_lane = default_open_lane()
	cx:prompt({
		placeholder = i18n.t("flow.prompt_card", { lane = target_lane }, "New shared board card ({lane})…"),
		icon = "kanban",
		action = i18n.t("flow.action.add_card", nil, "add card"),
	}):next(function(text, err, fresh_cx)
		if err ~= nil or type(text) ~= "string" or util.trim(text) == "" or fresh_cx == nil then
			return
		end
		api_request("POST", "/api/board/add", {
			lane = target_lane,
			text = util.trim(text),
			notify = true,
			from_label = "human",
		}, function(_data, add_err, cb_cx)
			local active_cx = cb_cx or fresh_cx
			if not active_cx then
				return
			end
			if add_err then
				active_cx:toast("error", i18n.t("toast.card_failed", nil, "Failed to add board card"), add_err)
			else
				active_cx:toast("success", i18n.t("toast.card_added", { lane = target_lane }, "Added card to {lane}"))
			end
		end, scope_session)
	end)
end

local function flow_toggle_pause(cx: WindowCx)
	local scope_session = observe_current_session(cx)
	local hub = current_hub()
	local currently_paused = hub ~= nil
		and type(hub.settings) == "table"
		and hub.settings.auto_push_paused == true
	local next_paused = not currently_paused
	api_request("POST", "/api/settings", {
		auto_push_paused = next_paused,
	}, function(_data, err, fresh_cx)
		local active_cx = fresh_cx or cx
		if err then
			active_cx:toast("error", i18n.t("toast.push_setting_failed", nil, "Failed to update push setting"), err)
		else
			active_cx:toast(
				"info",
				if next_paused
					then i18n.t("toast.push_paused", nil, "Intercom auto-push paused")
					else i18n.t("toast.push_resumed", nil, "Intercom auto-push resumed")
			)
		end
	end, scope_session)
end

local function flow_flush_queue(cx: WindowCx)
	local scope_session = observe_current_session(cx)
	api_request("POST", "/api/messages/flush", {}, function(_data, err, fresh_cx)
		local active_cx = fresh_cx or cx
		if err then
			active_cx:toast("error", i18n.t("toast.flush_failed", nil, "Flush failed"), err)
		else
			active_cx:toast("info", i18n.t("toast.flushed_deliveries", nil, "Flushed queued deliveries"))
		end
	end, scope_session)
end

--- Clear only this session's Chat history, behind an explicit confirmation.
local function flow_clear_history(cx: WindowCx)
	observe_current_session(cx)
	local sid = current_session_id
	if sid == nil then
		cx:toast("error", i18n.t("errors.no_current_session", nil, "No current Tern session to clear"))
		return
	end
	local session_label = if current_session_name ~= "" then current_session_name else ("#" .. tostring(sid))
	local scope_detail = i18n.t("flow.clear_history_confirm_detail", nil, "Delete all messages, queued deliveries and image copies")

	cx:pick({
		items = {
			{
				label = i18n.t("flow.clear_history_cancel", nil, "Cancel"),
				detail = i18n.t("flow.clear_history_keep", nil, "Keep this session's history"),
				icon = "message",
				cancel = true,
			},
			{
				label = i18n.t("flow.clear_history_confirm", nil, "Clear history"),
				detail = scope_detail,
				icon = "bell",
				confirm = true,
			},
		},
		placeholder = i18n.t(
			"flow.clear_history_title",
			{ name = session_label },
			"Clear Chat history for “{name}”?"
		),
		icon = "bell",
		action = i18n.t("flow.action.choose", nil, "choose"),
	}):next(function(choice, err, fresh_cx)
		if err ~= nil or choice == nil or choice.confirm ~= true then
			return
		end
		-- A switch while the confirmation was open must never clear another session.
		if fresh_cx == nil then
			return
		end
		local active_cx = fresh_cx
		observe_current_session(fresh_cx)
		if current_session_id ~= sid then
			active_cx:toast(
				"warning",
				i18n.t("toast.history_clear_session_changed", nil, "Session changed during confirmation; Chat history was not cleared")
			)
			return
		end
		api_request("POST", "/api/history/clear", { confirm = true }, function(data, clear_err, cb_cx)
			local out_cx = cb_cx or active_cx
			if clear_err ~= nil then
				out_cx:toast(
					"error",
					i18n.t("toast.history_clear_failed", nil, "Clearing Chat history failed"),
					clear_err
				)
				return
			end
			local messages = if type(data) == "table" and type(data.messages) == "number" then data.messages else 0
			local deliveries = if type(data) == "table" and type(data.deliveries) == "number" then data.deliveries else 0
			local threads = if type(data) == "table" and type(data.threads) == "number" then data.threads else 0
			local attachments = if type(data) == "table" and type(data.attachments) == "number" then data.attachments else 0
			local attachment_errors = if type(data) == "table" and type(data.attachment_errors) == "number"
				then data.attachment_errors
				else 0
			out_cx:toast(
				"success",
				i18n.t(
					"toast.history_cleared",
					{
						name = session_label,
						messages = i18n.number(messages),
						deliveries = i18n.number(deliveries),
						threads = i18n.number(threads),
						attachments = i18n.number(attachments),
					},
					"Cleared {messages} messages, {deliveries} deliveries and {threads} threads ({attachments} images) from “{name}”"
				)
			)
			if attachment_errors > 0 then
				out_cx:toast(
					"warning",
					i18n.t(
						"toast.history_clear_attachment_errors",
						{ count = i18n.number(attachment_errors) },
						"History cleared, but {count} image copies could not be removed"
					)
				)
			end
		end, sid)
	end)
end

local function open_avatars_folder(cx: WindowCx, dir_path: string)
	local target = if dir_path ~= "" then dir_path else (tern.plugin.data .. "/avatars")
	local ok_mk, mk_err = pcall(function()
		if not tern.fs.exists(target) then
			tern.fs.mkdir(target)
		end
	end)
	if not ok_mk then
		cx:toast("error", i18n.t("toast.avatar_folder_failed", nil, "Failed to open avatars folder"), tostring(mk_err))
		return
	end
	local opener = if tern.runtime.os == "macos"
		then { "/usr/bin/open", target }
		elseif tern.runtime.os == "windows" then { "explorer", target }
		else { "xdg-open", target }
	local ok_run, run_err = (pcall :: any)(function()
		tern.process.run(opener, function(res: ProcessResult, fresh_cx: WindowCx?)
			local active = fresh_cx or cx
			if res.status == 0 then
				active:toast("info", i18n.t("toast.avatar_folder_opened", nil, "Opened avatars folder"), target)
			else
				active:toast(
					"error",
					i18n.t("toast.avatar_folder_failed", nil, "Failed to open avatars folder"),
					util.first_line(res.stderr, 160)
				)
			end
		end)
	end)
	if not ok_run then
		cx:toast("error", i18n.t("toast.avatar_folder_failed", nil, "Failed to open avatars folder"), tostring(run_err))
	end
end

local function flow_customize_avatar_key(cx: WindowCx, key: string, current_entry: any?)
	local is_custom = type(current_entry) == "table" and current_entry.source == "custom"
	local actions: { PickItem } = {
		{
			label = i18n.t("flow.avatar_set_path", nil, "Set from image file path…"),
			detail = i18n.t("flow.avatar_set_path_detail", nil, "Supports PNG, JPG, WebP, GIF, HEIC, TIFF"),
			icon = "image",
			action = "set_path",
		},
		{
			label = i18n.t("flow.avatar_set_clipboard", nil, "Paste image from clipboard"),
			detail = i18n.t("flow.avatar_set_clipboard_detail", nil, "Import the image currently copied to your clipboard"),
			icon = "clipboard",
			action = "set_clipboard",
		},
	}
	if is_custom then
		table.insert(actions, {
			label = i18n.t("flow.avatar_reset_one", nil, "Reset to default"),
			detail = i18n.t("flow.avatar_reset_one_detail", { key = key }, "Remove custom override for {key}"),
			icon = "repeat",
			action = "reset",
		})
	end

	cx:pick({
		items = actions,
		placeholder = i18n.t("flow.pick_avatar_action", { key = key }, "Customize avatar for {key}…"),
		icon = "image",
		action = i18n.t("flow.action.choose", nil, "choose"),
	}):next(function(choice, err, fresh_cx)
		if err ~= nil or choice == nil or fresh_cx == nil then
			return
		end
		local act = tostring(choice.action or "")
		if act == "set_clipboard" then
			api_request("POST", "/api/avatars", { key = key }, function(_d, serr, cb_cx)
				local active = cb_cx or fresh_cx
				if serr then
					active:toast("error", i18n.t("toast.avatar_update_failed", nil, "Failed to update avatar"), serr)
				else
					active:toast("success", i18n.t("toast.avatar_updated", { key = key }, "Updated avatar for {key}"))
				end
			end)
		elseif act == "set_path" then
			fresh_cx:prompt({
				placeholder = i18n.t("flow.prompt_avatar_path", { key = key }, "Image file path for {key} (e.g. ~/Pictures/avatar.png)…"),
				icon = "image",
				action = i18n.t("flow.action.select", nil, "select"),
			}):next(function(raw_path, perr, cx2)
				if perr ~= nil or type(raw_path) ~= "string" or util.trim(raw_path) == "" or cx2 == nil then
					return
				end
				api_request("POST", "/api/avatars", { key = key, path = util.trim(raw_path) }, function(_d, serr, cb_cx)
					local active = cb_cx or cx2
					if serr then
						active:toast("error", i18n.t("toast.avatar_update_failed", nil, "Failed to update avatar"), serr)
					else
						active:toast("success", i18n.t("toast.avatar_updated", { key = key }, "Updated avatar for {key}"))
					end
				end)
			end)
		elseif act == "reset" then
			api_request("POST", "/api/avatars/reset", { key = key }, function(_d, serr, cb_cx)
				local active = cb_cx or fresh_cx
				if serr then
					active:toast("error", i18n.t("toast.avatar_reset_failed", nil, "Failed to reset avatar"), serr)
				else
					active:toast("info", i18n.t("toast.avatar_reset", { key = key }, "Reset avatar for {key}"))
				end
			end)
		end
	end)
end

local function flow_customize_avatars(cx: WindowCx)
	api_request("GET", "/api/avatars", nil, function(data, err, fresh_cx)
		local active = fresh_cx or cx
		if err ~= nil or type(data) ~= "table" then
			active:toast("error", i18n.t("toast.avatar_load_failed", nil, "Failed to load avatars"), err)
			return
		end
		local avatars_map: { [string]: any } = if type(data.avatars) == "table" then data.avatars else {}
		local custom_dir = if type(data.custom_dir) == "string" and data.custom_dir ~= ""
			then data.custom_dir
			else (tern.plugin.data .. "/avatars")

		local function avatar_status_detail(key: string): string
			local entry = avatars_map[key]
			if type(entry) == "table" then
				local file = util.basename(if type(entry.path) == "string" then entry.path else "")
				if entry.source == "custom" then
					return i18n.t("flow.avatar_status_custom", { file = file }, "Custom · {file}")
				end
				return i18n.t("flow.avatar_status_builtin", { file = file }, "Built-in · {file}")
			end
			if key == "omp" then
				return i18n.t("flow.avatar_status_omp_random", nil, "Session random · deepseek / gpt")
			end
			return i18n.t("flow.avatar_status_initials", nil, "Initials")
		end

		local presets: { { key: string, label: string, icon: string } } = {
			{ key = "agy", label = "agy (Antigravity)", icon = "sparkle" },
			{ key = "omp", label = "omp", icon = "app-omp" },
			{ key = "claude", label = "claude", icon = "sparkle" },
			{ key = "codex", label = "codex (GPT)", icon = "app-codex" },
			{ key = "deepseek", label = "deepseek", icon = "sparkle" },
			{ key = "copilot", label = "copilot", icon = "plug" },
			{ key = "pi-acp", label = "pi-acp", icon = "pi-mark" },
			{ key = "carly", label = "carly", icon = "sparkle" },
			{ key = "human", label = i18n.t("flow.avatar_human", nil, "human (You)"), icon = "user" },
		}

		local items: { PickItem } = {}
		local seen: { [string]: boolean } = {}
		for _, p in ipairs(presets) do
			seen[p.key] = true
			table.insert(items, {
				label = p.label,
				detail = avatar_status_detail(p.key),
				icon = p.icon,
				avatar_key = p.key,
			})
		end

		local extra_keys: { string } = {}
		local custom_count = 0
		for k, entry in pairs(avatars_map) do
			if type(entry) == "table" and entry.source == "custom" then
				custom_count += 1
			end
			if type(k) == "string" and not seen[k] then
				seen[k] = true
				table.insert(extra_keys, k)
			end
		end
		local hub = current_hub()
		if type(hub) == "table" and type(hub.agents) == "table" then
			for _, a in ipairs(hub.agents) do
				if type(a) == "table" and type(a.alias) == "string" then
					local norm = util.normalize_avatar_key(a.alias)
					if norm ~= nil and not seen[norm] then
						seen[norm] = true
						table.insert(extra_keys, norm)
					end
				end
			end
		end
		table.sort(extra_keys)
		for _, k in ipairs(extra_keys) do
			table.insert(items, {
				label = k,
				detail = avatar_status_detail(k),
				icon = "tag",
				avatar_key = k,
			})
		end

		table.insert(items, {
			label = i18n.t("flow.avatar_custom_key", nil, "Custom harness or alias…"),
			detail = i18n.t("flow.avatar_custom_key_detail", nil, "Set an avatar for any harness name or agent alias"),
			icon = "plus",
			special = "custom_key",
		})
		table.insert(items, {
			label = i18n.t("flow.avatar_open_folder", nil, "Open avatars folder"),
			detail = util.truncate_middle(custom_dir, 46),
			icon = "folder",
			special = "open_folder",
		})
		if custom_count > 0 then
			table.insert(items, {
				label = i18n.t("flow.avatar_reset_all", nil, "Reset all custom avatars"),
				detail = i18n.t(
					"flow.avatar_reset_all_detail",
					{ count = custom_count },
					"Remove {count, plural, one {# custom override} other {# custom overrides}}"
				),
				icon = "repeat",
				special = "reset_all",
			})
		end

		active:pick({
			items = items,
			placeholder = i18n.t("flow.pick_avatar_target", nil, "Choose harness or sender avatar to customize…"),
			icon = "image",
			action = i18n.t("flow.action.choose", nil, "choose"),
		}):next(function(choice, perr, cx2)
			if perr ~= nil or choice == nil or cx2 == nil then
				return
			end
			if choice.special == "open_folder" then
				open_avatars_folder(cx2, custom_dir)
			elseif choice.special == "reset_all" then
				api_request("POST", "/api/avatars/reset", { all = true }, function(_d, rerr, cb_cx)
					local target_cx = cb_cx or cx2
					if rerr then
						target_cx:toast("error", i18n.t("toast.avatar_reset_failed", nil, "Failed to reset avatar"), rerr)
					else
						target_cx:toast("info", i18n.t("toast.avatar_reset_all", nil, "Reset all custom avatars"))
					end
				end)
			elseif choice.special == "custom_key" then
				cx2:prompt({
					placeholder = i18n.t(
						"flow.prompt_avatar_key",
						nil,
						"Harness name or agent alias (e.g. agy, omp, claude, reviewer)…"
					),
					icon = "tag",
					action = i18n.t("flow.action.choose", nil, "choose"),
				}):next(function(raw_key, kerr, cx3)
					if kerr ~= nil or type(raw_key) ~= "string" or cx3 == nil then
						return
					end
					local norm = util.normalize_avatar_key(raw_key)
					if norm == nil then
						cx3:toast("error", i18n.t("toast.avatar_invalid_key", nil, "Invalid avatar name"))
						return
					end
					flow_customize_avatar_key(cx3, norm, avatars_map[norm])
				end)
			elseif type(choice.avatar_key) == "string" and choice.avatar_key ~= "" then
				flow_customize_avatar_key(cx2, choice.avatar_key, avatars_map[choice.avatar_key])
			end
		end)
	end)
end

local function flow_restart_companion(cx: WindowCx)
	local ok_kv, cur = pcall(tern.kv.get, RESTART_KEY)
	local next_val = if ok_kv and type(cur) == "number" then (cur + 1) else 1
	pcall(tern.kv.set, RESTART_KEY, next_val)
	cached_server = nil
	cx:toast("info", i18n.t("toast.restarting", nil, "Restarting Intercom companion…"))
end

local function resolve_bun_bin(): string
	for _, p in ipairs(util.bun_candidates(tern.getenv, tern.plugin.dir)) do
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

local function ensure_mcp_configured(cx: WindowCx)
	local ok_kv, done = pcall(tern.kv.get, MCP_AUTO_SETUP_KEY)
	if ok_kv and done ~= nil then
		return
	end
	local entry_path = tern.plugin.dir .. "/bin/tern-intercom.ts"
	if not tern.fs.exists(entry_path) then
		return
	end
	local ok_get, existing = pcall(function()
		return cx.settings:get("agents.mcp")
	end)
	if not ok_get then
		return
	end
	local home = tern.getenv("HOME")
	local launcher = if type(home) == "string" and home ~= "" then (home .. "/.local/bin/" .. PLUGIN_ID) else nil
	local bun_bin = resolve_bun_bin()
	local use_launcher = launcher ~= nil and tern.fs.exists(launcher)
	local desired: util.McpServerEntry = if use_launcher
		then {
			name = PLUGIN_ID,
			enabled = true,
			transport = "stdio",
			command = launcher :: string,
			args = { "mcp" },
		}
		else {
			name = PLUGIN_ID,
			enabled = true,
			transport = "stdio",
			command = bun_bin,
			args = { entry_path, "mcp" },
		}
	local next_list, changed = util.ensure_mcp_entry(existing, desired)
	if not changed then
		pcall(tern.kv.set, MCP_AUTO_SETUP_KEY, 1)
		return
	end
	if not use_launcher and string.sub(bun_bin, 1, 1) ~= "/" then
		-- Avoid locking in a bare "bun" entry before Bun is installed; retry next launch.
		return
	end
	local ok_set, err = pcall(function()
		cx.settings:set("agents.mcp", next_list)
	end)
	if ok_set then
		pcall(tern.kv.set, MCP_AUTO_SETUP_KEY, 1)
		cx:toast("info", i18n.t("toast.mcp_configured", nil, "Intercom MCP configured for Tern ACP agents"))
	else
		tern.log.warn("tern-intercom[window]: failed to auto-configure agents.mcp:", tostring(err))
	end
end

local function flow_setup_cli_mcp(cx: WindowCx)
	local entry_path = tern.plugin.dir .. "/bin/tern-intercom.ts"
	if not tern.fs.exists(entry_path) then
		cx:toast("error", i18n.t("toast.setup_failed", nil, "Intercom setup failed"), entry_path)
		return
	end
	local argv = { resolve_bun_bin(), entry_path, "setup", "--no-plugin", "--json" }
	local ok_run, run_err = pcall(function()
		tern.process.run(argv, { cwd = tern.plugin.dir }, function(res: ProcessResult, fresh_cx: WindowCx?)
			if unloading or fresh_cx == nil then
				return
			end
			local ok_dec, decoded = pcall(tern.json.decode, res.stdout)
			if res.status == 0 and ok_dec and type(decoded) == "table" and decoded.ok == true then
				pcall(tern.kv.set, MCP_AUTO_SETUP_KEY, 1)
				local parts: { string } = {}
				if type(decoded.steps) == "table" then
					for _, s in ipairs(decoded.steps) do
						if type(s) == "table" and s.step ~= "plugin" then
							table.insert(parts, tostring(s.step) .. ": " .. tostring(s.status))
						end
					end
				end
				fresh_cx:toast(
					"success",
					i18n.t("toast.setup_complete", nil, "Intercom CLI & MCP setup complete"),
					if #parts > 0 then table.concat(parts, " · ") else nil
				)
			else
				local detail = util.first_line(res.stderr, 160)
				if detail == "" then
					detail = util.first_line(res.stdout, 160)
				end
				fresh_cx:toast(
					"error",
					i18n.t("toast.setup_failed", nil, "Intercom setup failed"),
					if detail ~= "" then detail else nil
				)
			end
		end)
	end)
	if not ok_run then
		cx:toast("error", i18n.t("toast.setup_failed", nil, "Intercom setup failed"), tostring(run_err))
	end
end

-- Cross-Block Link Router (`tern-intercom://...`) -----------------------------

tern.route.link(function(link: LinkRequest, cx: WindowCx): RouteDecision?
	if string.sub(link.url, 1, 16) ~= "tern-intercom://" then
		return nil
	end
	local rest = string.sub(link.url, 17)
	local path_part, query_part = string.match(rest, "^([^?]+)%??(.*)$")
	local route = path_part or rest
	if not pane_is_current(cx, link.pane) then return { handled = true } end

	if route == "focus-chat" then
		local recipient = string.match(query_part or "", "^pane=(%d+)$")
		-- Opening a second glimpse would dock the old one in the user's tiled layout.
		local source = cx.session:pane(link.pane)
		if source and source.block == BLOCK_AGENTS and is_glimpse_pane(cx, source) then
			cx.layout:close(source.pane)
		end
		local _, err = open_panel_with_placement(cx, BLOCK_CHAT, "glimpse", true, recipient)
		if err then cx:toast("error", i18n.t("errors.open_chat", nil, "Cannot open Intercom Chat"), err) end
		return { handled = true }
	elseif route == "focus-agents" then
		open_panel_with_placement(cx, BLOCK_AGENTS, "glimpse", true)
		return { handled = true }
	elseif route == "avatars" then
		flow_customize_avatars(cx)
		return { handled = true }
	elseif route == "dismiss-chat" then
		dismiss_panel(cx, BLOCK_CHAT)
		return { handled = true }
	elseif route == "dismiss-agents" then
		dismiss_panel(cx, BLOCK_AGENTS)
		return { handled = true }
	elseif route == "control-room" then
		open_control_room(cx)
		return { handled = true }
	elseif route == "spawn" then
		local parent = string.match(query_part or "", "^parent=(%d+)$")
		flow_spawn_agent(cx, if parent then tonumber(parent) else nil)
		return { handled = true }
	elseif route == "alias" then
		local pane_str = string.match(query_part or "", "pane=(%d+)")
		local pane_num = if pane_str then tonumber(pane_str) else nil
		if pane_num ~= nil then
			flow_alias_pane(cx, pane_num)
		else
			flow_pick_and_control(cx, "alias", i18n.t("flow.pick_alias", nil, "Rename alias for agent…"))
		end
		return { handled = true }
	elseif route == "open-board" then
		flow_open_board(cx)
		return { handled = true }
	elseif route == "open-whiteboard" then
		cx.whiteboard:open({ how = "tab", focus = true }):next(function(_pane, err, fresh_cx)
			if err and fresh_cx then
				fresh_cx:toast("error", i18n.t("errors.whiteboard_open", nil, "Whiteboard open failed"), err)
			end
		end)
		return { handled = true }
	elseif route == "resource" then
		local raw_q = string.match(query_part or "", "ref=([^&]+)")
		if raw_q then
			local ref = string.gsub(raw_q, "%%(%x%x)", function(h: string): string
				return string.char(tonumber(h, 16) or 32)
			end)
			local kind_raw, tail = string.match(ref, "^#?([A-Za-z]+)%.?(.*)$")
			local kind = string.lower(kind_raw or "")
			if kind == "kanban" then kind = "board"
			elseif kind == "wb" or kind == "canvas" then kind = "whiteboard"
			elseif kind == "term" or kind == "terminal" then kind = "pane"
			elseif kind == "note" or kind == "file" then kind = "doc"
			elseif kind == "nb" then kind = "notebook"
			elseif kind == "web" then kind = "browser"
			elseif kind == "database" then kind = "db" end
			local target = if tail ~= nil and tail ~= "" then tail else nil

			local function focus_pane_or_unpark(pane_id: number)
				local pinfo = cx.session:pane(pane_id)
				if pinfo ~= nil and pinfo.parked then
					pcall(function() cx.layout:unpark(pane_id, { focus = true }) end)
				else
					pcall(function() cx.layout:focus(pane_id) end)
				end
			end

			if kind == "session" and target ~= nil then
				local s_spec: any = tonumber(target) or target
				local ok_sw, sw_err = pcall(function() cx.sessions:switch(s_spec) end)
				if not ok_sw then cx:toast("error", i18n.t("toast.resource_open_failed", nil, "Cannot open resource"), tostring(sw_err)) end
				return { handled = true }
			elseif kind == "board" then
				local bpath = if target ~= nil and string.match(string.lower(target), "%.md$") then target else nil
				if bpath == nil then
					local hub = current_hub()
					if hub ~= nil and type(hub.board) == "table" and type(hub.board.path) == "string" then
						bpath = hub.board.path
					end
				end
				local ok_b, b_err = pcall(function() cx.board:open(bpath or "TODO.md", { how = "beside" }) end)
				if not ok_b then cx:toast("error", i18n.t("toast.resource_open_failed", nil, "Cannot open resource"), tostring(b_err)) end
				return { handled = true }
			elseif kind == "whiteboard" then
				local found_wb: number? = if target ~= nil then tonumber(string.match(target, "^(%d+)")) else nil
				if found_wb == nil then
					for _, p in ipairs(cx.session:panes()) do
						if p.kind == "canvas" then found_wb = p.pane; break end
					end
				end
				if found_wb ~= nil then
					focus_pane_or_unpark(found_wb)
				else
					cx.whiteboard:open({ how = "beside", focus = true }):next(function(_p, err, fresh_cx)
						if err and fresh_cx then
							fresh_cx:toast("error", i18n.t("errors.whiteboard_open", nil, "Whiteboard open failed"), err)
						end
					end)
				end
				return { handled = true }
			elseif kind == "doc" and target ~= nil then
				local line_str = string.match(target, "%.L(%d+)$") or string.match(target, ":(%d+)$")
				local clean_target = string.gsub(string.gsub(target, "%.L%d+$", ""), ":%d+$", "")
				local pane_num = tonumber(clean_target)
				if pane_num ~= nil then
					focus_pane_or_unpark(pane_num)
					return { handled = true }
				end
				for _, p in ipairs(cx.session:panes()) do
					if p.kind == "file" and (p.title == clean_target or util.basename(p.title or "") == clean_target) then
						focus_pane_or_unpark(p.pane)
						return { handled = true }
					end
				end
				local ok_d, d_err = pcall(function()
					cx.docs:open(clean_target, { how = "beside", line = if line_str then tonumber(line_str) else nil })
				end)
				if not ok_d then cx:toast("error", i18n.t("toast.resource_open_failed", nil, "Cannot open resource"), tostring(d_err)) end
				return { handled = true }
			elseif kind == "notebook" then
				local clean_nb = if target ~= nil then string.gsub(target, "%.cell_?%d+$", "") else nil
				local pane_num = if clean_nb ~= nil then tonumber(clean_nb) else nil
				if pane_num == nil then
					for _, p in ipairs(cx.session:panes()) do
						if p.kind == "notebook" and (clean_nb == nil or util.basename(p.title or "") == clean_nb) then
							pane_num = p.pane
							break
						end
					end
				end
				if pane_num ~= nil then
					focus_pane_or_unpark(pane_num)
				elseif clean_nb ~= nil then
					local ok_n, n_err = pcall(function() cx.notebook:open(clean_nb) end)
					if not ok_n then cx:toast("error", i18n.t("toast.resource_open_failed", nil, "Cannot open resource"), tostring(n_err)) end
				end
				return { handled = true }
			elseif kind == "pane" or kind == "browser" or kind == "git" or kind == "db" then
				local clean_t = if target ~= nil then string.gsub(target, "%.sel$", "") else nil
				local pane_num: number? = if clean_t ~= nil then tonumber(clean_t) else nil
				if pane_num == nil and clean_t ~= nil then
					for p_id, alias in pairs(pane_aliases) do
						if alias == clean_t then pane_num = p_id; break end
					end
				end
				if pane_num == nil then
					local want_kind = if kind == "db" then "database" else kind
					for _, p in ipairs(cx.session:panes()) do
						if p.kind == want_kind then pane_num = p.pane; break end
					end
				end
				if pane_num ~= nil then
					focus_pane_or_unpark(pane_num)
				else
					cx:toast("warning", i18n.t("toast.resource_not_found", { ref = ref }, "Resource not found: {ref}"))
				end
				return { handled = true }
			end
		end
		return { handled = true }
	end
	return { handled = true }
end)

-- Window Event Subscriptions --------------------------------------------------

local function ensure_reconcile_loop()
	if reconcile_timer ~= nil or unloading then
		return
	end
	local function reconcile_tick()
		if unloading then
			return
		end
		reconcile_timer = tern.timer(RECONCILE_MS, function(fresh_cx: WindowCx?)
			reconcile_timer = nil
			if unloading then
				return
			end
			if connected and fresh_cx ~= nil then
				post_sync(fresh_cx)
			elseif not connected and not connecting then
				connect_sse()
			end
			reconcile_tick()
		end)
	end
	reconcile_tick()
end

tern.on("window_start", function(cx: WindowCx)
	last_active_at = now_ms()
	ensure_window_identity(cx)
	observe_current_session(cx)
	ensure_mcp_configured(cx)
	connect_sse()
	ensure_reconcile_loop()
end)

tern.on("focus", function(ev: FocusEvent, cx: WindowCx)
	last_active_at = now_ms()
	refresh_session(cx)
	post_event(cx, "focus", { pane = ev.pane, tab = ev.tab })
end)

tern.on("session_ended", function(ev: SessionEndedEvent, cx: WindowCx)
	local ended_current = current_session_id == ev.session
	post_event(cx, "session_ended", {
		session = ev.session,
		name = ev.name,
		shown = ev.shown,
	})
	local _, changed = observe_current_session(cx)
	if ended_current or ev.shown or changed then
		last_hub = nil
		widget_tree = nil
		tern.chrome.refresh()
	end
	maybe_resync(cx)
end)

tern.on("pane_created", function(ev: PaneEvent, cx: WindowCx)
	post_event(cx, "pane_created", { pane = ev.pane })
	if connected then
		post_sync(cx)
	end
end)

tern.on("pane_closed", function(ev: PaneEvent, cx: WindowCx)
	glimpse_panes[ev.pane] = nil
	sidebar_panes[ev.pane] = nil
	post_event(cx, "pane_closed", { pane = ev.pane })
	if connected then
		post_sync(cx)
	end
end)

tern.on("agent_state", function(ev: AgentStateEvent, cx: WindowCx)
	local payload: { [string]: any } = {
		pane = ev.pane,
		old = if ev.old ~= nil then ev.old else tern.json.null,
		new = ev.new,
	}
	local ok_list, agents = pcall(function()
		return cx.agents:list()
	end)
	if ok_list and type(agents) == "table" then
		for _, a in ipairs(agents) do
			if a.pane == ev.pane then
				payload.cwd = a.cwd
				if a.command ~= nil and (a.command :: any) ~= tern.json.null then
					payload.command = a.command
				end
				if a.model ~= nil and (a.model :: any) ~= tern.json.null then
					payload.model = a.model
				end
				if a.last_message ~= nil and (a.last_message :: any) ~= tern.json.null then
					payload.last_message = a.last_message
				end
				if a.delivery_error ~= nil and (a.delivery_error :: any) ~= tern.json.null then
					payload.delivery_error = a.delivery_error
				end
				break
			end
		end
	end
	local ok_p, pinfo = pcall(function()
		return cx.session:pane(ev.pane)
	end)
	if ok_p and pinfo ~= nil then
		payload.title = pinfo.title
	end
	post_event(cx, "agent_state", payload)
end)

tern.on("agent_finished", function(ev: AgentFinishedEvent, cx: WindowCx)
	local payload: { [string]: any } = {
		pane = ev.pane,
		result = ev.result,
	}
	local ok_list, agents = pcall(function()
		return cx.agents:list()
	end)
	if ok_list and type(agents) == "table" then
		for _, a in ipairs(agents) do
			if a.pane == ev.pane then
				if a.last_message ~= nil and (a.last_message :: any) ~= tern.json.null then
					payload.last_message = a.last_message
				end
				break
			end
		end
	end
	post_event(cx, "agent_finished", payload)
end)

-- Palette Commands & Keybindings (On-Demand + Zero-Panel Quick Commands) ------

local CMD_GROUP = i18n.t("commands.group", nil, "Intercom")

tern.command({
	id = "peek_chat",
	title = i18n.t("commands.peek_chat", nil, "Intercom: Peek Chat (Floating)"),
	icon = "message",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		local _p, err = toggle_glimpse(cx, BLOCK_CHAT)
		if err then
			cx:toast("error", i18n.t("errors.open_chat", nil, "Cannot open Intercom Chat"), err)
		end
	end,
})

tern.command({
	id = "peek_agents",
	title = i18n.t("commands.peek_agents", nil, "Intercom: Peek Agents (Floating)"),
	icon = "users",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		local _p, err = toggle_glimpse(cx, BLOCK_AGENTS)
		if err then
			cx:toast("error", i18n.t("errors.open_agents", nil, "Cannot open Intercom Agents"), err)
		end
	end,
})

tern.command({
	id = "toggle_chat_sidebar",
	title = i18n.t("commands.toggle_chat_sidebar", nil, "Intercom: Toggle Chat Sidebar"),
	icon = "sidebar",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		local _p, err = toggle_sidebar(cx, BLOCK_CHAT, 0.30)
		if err then
			cx:toast("error", i18n.t("errors.toggle_chat_sidebar", nil, "Cannot toggle Chat sidebar"), err)
		end
	end,
})

tern.command({
	id = "toggle_agents_sidebar",
	title = i18n.t("commands.toggle_agents_sidebar", nil, "Intercom: Toggle Agents Sidebar"),
	icon = "sidebar",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		local _p, err = toggle_sidebar(cx, BLOCK_AGENTS, 0.26)
		if err then
			cx:toast("error", i18n.t("errors.toggle_agents_sidebar", nil, "Cannot toggle Agents sidebar"), err)
		end
	end,
})

tern.command({
	id = "float_chat",
	title = i18n.t("commands.float_chat", nil, "Intercom: Float Chat (Picture in Picture)"),
	icon = "pip",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		local _p, err = float_panel(cx, BLOCK_CHAT)
		if err then
			cx:toast("error", i18n.t("errors.float_chat", nil, "Cannot float Chat"), err)
		end
	end,
})

tern.command({
	id = "float_agents",
	title = i18n.t("commands.float_agents", nil, "Intercom: Float Agents (Picture in Picture)"),
	icon = "pip",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		local _p, err = float_panel(cx, BLOCK_AGENTS)
		if err then
			cx:toast("error", i18n.t("errors.float_agents", nil, "Cannot float Agents"), err)
		end
	end,
})

tern.command({
	id = "open_control_room",
	title = i18n.t("commands.open_control_room", nil, "Intercom: Open Control Room Tab"),
	icon = "columns",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		local _p, err = open_control_room(cx)
		if err then
			cx:toast("error", i18n.t("errors.open_control_room", nil, "Cannot open Control Room"), err)
		end
	end,
})

tern.command({
	id = "quick_send",
	title = i18n.t("commands.quick_send", nil, "Intercom: Quick Send Message…"),
	icon = "send",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_quick_send(cx)
	end,
})

tern.command({
	id = "broadcast",
	title = i18n.t("commands.broadcast", nil, "Intercom: Quick Broadcast to All…"),
	icon = "broadcast",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		prompt_send_to_target(cx, "@all", "@all", nil, nil)
	end,
})

tern.command({
	id = "jump_waiting",
	title = i18n.t("commands.jump_waiting", nil, "Intercom: Jump to Waiting Agent…"),
	icon = "bell",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_jump_waiting_or_agent(cx)
	end,
})

tern.command({
	id = "spawn_agent",
	title = i18n.t("commands.spawn_agent", nil, "Intercom: Spawn Agent…"),
	icon = "rocket",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_spawn_agent(cx)
	end,
})

tern.command({
	id = "rename_alias",
	title = i18n.t("commands.rename_alias", nil, "Intercom: Rename Agent Alias…"),
	icon = "tag",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_pick_and_control(cx, "alias", i18n.t("flow.pick_alias", nil, "Rename alias for agent…"))
	end,
})

tern.command({
	id = "toggle_mute_agent",
	title = i18n.t("commands.toggle_mute_agent", nil, "Intercom: Mute / Unmute Agent…"),
	icon = "eye-off",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_pick_and_control(cx, "toggle_mute", i18n.t("flow.pick_mute", nil, "Mute or unmute agent…"))
	end,
})

tern.command({
	id = "interrupt_agent",
	title = i18n.t("commands.interrupt_agent", nil, "Intercom: Interrupt Agent…"),
	icon = "pause",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_pick_and_control(cx, "interrupt", i18n.t("flow.pick_interrupt", nil, "Interrupt agent (Ctrl-C)…"))
	end,
})

tern.command({
	id = "stop_agent",
	title = i18n.t("commands.stop_agent", nil, "Intercom: Stop Agent…"),
	icon = "stop",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_pick_and_control(cx, "stop", i18n.t("flow.pick_stop", nil, "Stop and close agent…"))
	end,
})

tern.command({
	id = "quick_board_add",
	title = i18n.t("commands.quick_board_add", nil, "Intercom: Quick Add Board Card…"),
	icon = "plus",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_quick_board_add(cx)
	end,
})

tern.command({
	id = "open_board",
	title = i18n.t("commands.open_board", nil, "Intercom: Open Shared Board"),
	icon = "kanban",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_open_board(cx)
	end,
})

tern.command({
	id = "open_whiteboard",
	title = i18n.t("commands.open_whiteboard", nil, "Intercom: Open Shared Whiteboard"),
	icon = "canvas",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		cx.whiteboard:open({ how = "tab", focus = true }):next(function(_pane, err, fresh_cx)
			if err and fresh_cx then
				fresh_cx:toast("error", i18n.t("errors.whiteboard_open", nil, "Whiteboard open failed"), err)
			end
		end)
	end,
})

tern.command({
	id = "toggle_pause",
	title = i18n.t("commands.toggle_pause", nil, "Intercom: Pause / Resume Auto-Push"),
	icon = "pause",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_toggle_pause(cx)
	end,
})

tern.command({
	id = "flush_queue",
	title = i18n.t("commands.flush_queue", nil, "Intercom: Flush Queued Pushes"),
	icon = "fast-forward",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_flush_queue(cx)
	end,
})

tern.command({
	id = "clear_history",
	title = i18n.t("commands.clear_history", nil, "Intercom: Clear This Session's Chat History…"),
	icon = "message",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_clear_history(cx)
	end,
})

tern.command({
	id = "setup_cli_mcp",
	title = i18n.t("commands.setup_cli_mcp", nil, "Intercom: Setup CLI & MCP…"),
	icon = "plug",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_setup_cli_mcp(cx)
	end,
})

tern.command({
	id = "briefing",
	title = i18n.t("commands.briefing", nil, "Intercom: Ask Carly for Briefing"),
	icon = "sparkle",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		api_request("POST", "/api/briefing", {}, function(_d, err, cb_cx)
			local active = cb_cx or cx
			if err then
				active:toast("error", i18n.t("toast.briefing_failed", nil, "Briefing request failed"), err)
			else
				active:toast("info", i18n.t("toast.briefing_requested", nil, "Asked Carly for a plain-language briefing"))
			end
		end)
	end,
})

tern.command({
	id = "customize_avatars",
	title = i18n.t("commands.customize_avatars", nil, "Intercom: Customize Chat Avatars…"),
	icon = "image",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_customize_avatars(cx)
	end,
})

tern.command({
	id = "restart_companion",
	title = i18n.t("commands.restart_companion", nil, "Intercom: Restart Companion"),
	icon = "power",
	group = CMD_GROUP,
	run = function(cx: WindowCx)
		flow_restart_companion(cx)
	end,
})


-- The focused pane owns the display label, never the shared session name.
-- Returning nil restores Tern's title, including any name the user has set.
local function agent_title(pane: number?, name: string?): string?
	if not connected or pane == nil or current_hub() == nil then return nil end
	local alias = pane_aliases[pane]
	if alias == nil then return nil end
	if type(name) == "string" and name ~= "" and name ~= alias then
		return alias .. " · " .. name
	end
	return alias
end

tern.chrome.tab_title(function(tab: TabInfo): string?
	if tab.session ~= current_session_id then return nil end
	return agent_title(tab.pane, tab.name)
end)

tern.chrome.window_title(function(win: WindowInfo): string?
	if win.space ~= current_session_name then return nil end
	return agent_title(win.pane, win.space)
end)

-- Ambient Bottom Bar & Independent Widget Bar Components ----------------------

tern.chrome.status(function(pane: StatusPaneInfo): { StatusSegment }?
	if not connected then
		local offline_seg: StatusSegment = {
			text = i18n.t("status.offline", nil, "Intercom offline"),
			icon = "broadcast",
			tone = "muted",
			command = CMD_PREFIX .. "restart_companion",
		}
		return { offline_seg }
	end

	local hub = hub_for_pane(pane)
	if hub == nil then
		return nil
	end
	local counts = if type(hub.counts) == "table" then hub.counts else {}
	local settings = if type(hub.settings) == "table" then hub.settings else {}
	local board = if type(hub.board) == "table" then hub.board else nil

	local online = if type(counts.agents_online) == "number" then counts.agents_online else 0
	local waiting = if type(counts.agents_waiting) == "number" then counts.agents_waiting else 0
	local working = if type(counts.agents_working) == "number" then counts.agents_working else 0
	local queued = if type(counts.queued_deliveries) == "number" then counts.queued_deliveries else 0
	local unread = if type(counts.unread_messages) == "number" then counts.unread_messages else 0
	local paused = settings.auto_push_paused == true

	local segs: { StatusSegment } = {}

	-- Segment 1: Agents ambient pill (click -> floating Agents peek)
	local agents_text = if waiting > 0
		then i18n.t("status.agents_waiting", { waiting = i18n.number(waiting), online = i18n.number(online) }, "{waiting} waiting · {online}")
		elseif working > 0 then i18n.t("status.agents_working", { working = i18n.number(working), online = i18n.number(online) }, "{working}/{online} working")
		else i18n.t("status.agents_idle", { count = online }, "{count, plural, one {# agent} other {# agents}}")
	local agents_tone: string? = if waiting > 0 then "warn" elseif paused then "warn" elseif working > 0 then "accent" else "muted"
	local agents_seg: StatusSegment = {
		text = agents_text,
		icon = if waiting > 0 then "bell" else "users",
		tone = agents_tone,
		command = if waiting > 0 then (CMD_PREFIX .. "jump_waiting") else (CMD_PREFIX .. "peek_agents"),
	}
	table.insert(segs, agents_seg)

	-- Segment 2: Always-on Chat quick-entry pill (click -> floating Chat peek)
	local msg_text = if paused
		then i18n.t("status.chat_paused", nil, "Chat · paused")
		elseif queued > 0 then i18n.t("status.chat_queued", { count = i18n.number(queued) }, "Chat · {count}q")
		elseif unread > 0 then i18n.t("status.chat_unread", { count = i18n.number(unread) }, "Chat · {count}")
		else i18n.t("common.chat", nil, "Chat")
	local msg_tone: string? = if paused
		then "warn"
		elseif queued > 0 or unread > 0 then "accent"
		else "muted"
	local msg_seg: StatusSegment = {
		text = msg_text,
		icon = "message",
		tone = msg_tone,
		command = CMD_PREFIX .. "peek_chat",
	}
	table.insert(segs, msg_seg)

	-- Segment 3: Shared Board progress pill (click -> native Tern Board)
	if board ~= nil and type(board.path) == "string" and board.path ~= "" then
		local open_c = if type(board.open_count) == "number" then board.open_count else 0
		local done_c = if type(board.done_count) == "number" then board.done_count else 0
		local total = open_c + done_c
		if total > 0 then
			local board_seg: StatusSegment = {
				text = i18n.number(done_c) .. "/" .. i18n.number(total),
				icon = "kanban",
				tone = if open_c == 0 then "muted" else nil,
				command = CMD_PREFIX .. "open_board",
			}
			table.insert(segs, board_seg)
		end
	end

	return segs
end)

-- Widget 1: Agents roster ambient widget + hover card
tern.chrome.widget("agents", {
	name = i18n.t("manifest.blocks.agents.title", nil, "Intercom Agents"),
	description = i18n.t("widget.agents.description", nil, "Live omp & ACP agents with 1-click Focus, Message, Mute, and Peek"),
	icon = "users",
	styles = { "text" :: WidgetStyle },
	render = function(pane: StatusPaneInfo?): WidgetView?
		if not connected then
			return {
				text = i18n.t("widget.agents.offline", nil, "offline"),
				icon = "users",
				tone = "muted",
				command = CMD_PREFIX .. "restart_companion",
			}
		end
		local hub = hub_for_pane(pane)
		if hub == nil then
			return nil
		end
		local counts = if type(hub.counts) == "table" then hub.counts else {}
		local settings = if type(hub.settings) == "table" then hub.settings else {}
		local online = if type(counts.agents_online) == "number" then counts.agents_online else 0
		local waiting = if type(counts.agents_waiting) == "number" then counts.agents_waiting else 0
		local paused = settings.auto_push_paused == true

		local rows: { WidgetCardRow } = {
			{
				id = "ctrl",
				label = i18n.t("common.intercom", nil, "Intercom"),
				text = if paused
					then i18n.t("common.autopush_paused", nil, "Auto-push paused")
					else i18n.t("agents.meta_labels.online", { count = i18n.number(online) }, "{count} online"),
				tone = if paused then "warn" else "ok",
				actions = {
					{ id = "peek", label = i18n.t("common.peek", nil, "Peek") },
					{ id = "spawn", label = i18n.t("common.spawn", nil, "Spawn") },
					{ id = "pause", label = if paused then i18n.t("common.resume", nil, "Resume") else i18n.t("common.pause", nil, "Pause") },
				},
			},
		}

		local entries = widget_tree or agents_view.build_tree(hub)
		widget_tree = entries
		for i = 1, math.min(#entries, 12) do
			local entry = entries[i]
			local a = entry.agent
			-- Preserve indentation in the single-line card without squeezing out the alias.
			local prefix = string.gsub(entry.prefix, "   ", "\u{2002}")
			prefix = string.gsub(prefix, "│  ", "│\u{2009}")
			prefix = string.gsub(prefix, "─ ", "\u{2009}")
			local pane_str = tostring(a.pane)
			local state = tostring(a.state or "idle")
			local tone: string? = if state == "waiting_input"
				then "warn"
				elseif state == "working" then "accent"
				elseif state == "idle" then "ok"
				else "muted"
			local state_short = i18n.t(
				"state.short",
				{ state = i18n.state_key(state) },
				"{state, select, waiting_input {waiting} working {working} idle {idle} exited {exited} other {idle}}"
			)
			table.insert(rows, {
				id = "agent:" .. pane_str,
				label = prefix .. util.truncate(util.agent_display_name(a), 24),
				text = if state == "waiting_input"
					then i18n.t("widget.agents.row_waiting", nil, "waiting")
					elseif entry.depth > 0 or a.parked then state_short
					else i18n.t("common.runtime_state", { runtime = util.agent_kind_label(a), state = state_short }, "{runtime} · {state}"),
				tone = tone,
				actions = {
					{
						id = "focus",
						label = if a.parked
							then i18n.t("common.unpark", nil, "Unpark")
							elseif state == "waiting_input" then i18n.t("widget.agents.action_handle", nil, "Handle")
							else i18n.t("common.focus", nil, "Focus"),
					},
					{ id = "send", label = i18n.t("widget.agents.action_msg", nil, "Msg") },
					{
						id = if a.muted == true then "unmute" else "mute",
						label = if a.muted == true then i18n.t("common.unmute", nil, "Unmute") else i18n.t("common.mute", nil, "Mute"),
					},
				},
			})
		end

		return {
			text = if waiting > 0
				then i18n.t("agents.meta_labels.waiting", { count = i18n.number(waiting) }, "{count} waiting")
				else i18n.t("status.agents_idle", { count = online }, "{count, plural, one {# agent} other {# agents}}"),
			icon = if waiting > 0 then "bell" else "users",
			tone = if waiting > 0 or paused then "warn" else nil,
			command = CMD_PREFIX .. "peek_agents",
			card = rows,
		}
	end,
})

-- Widget 2: Chat & push queue ambient widget + hover feed
tern.chrome.widget("messages", {
	name = i18n.t("manifest.blocks.chat.title", nil, "Intercom Chat"),
	description = i18n.t("widget.chat.description", nil, "Quick entry to Intercom Chat, recent messages, and 1-click reply"),
	icon = "message",
	styles = { "text" :: WidgetStyle },
	render = function(pane: StatusPaneInfo?): WidgetView?
		if not connected then
			return nil
		end
		local hub = hub_for_pane(pane)
		if hub == nil then
			return nil
		end
		local counts = if type(hub.counts) == "table" then hub.counts else {}
		local queued = if type(counts.queued_deliveries) == "number" then counts.queued_deliveries else 0
		local unread = if type(counts.unread_messages) == "number" then counts.unread_messages else 0

		local rows: { WidgetCardRow } = {
			{
				id = "ctrl",
				label = i18n.t("common.chat", nil, "Chat"),
				text = i18n.t(
					"widget.chat.row_summary",
					{ unread = unread, queued = queued },
					"{unread, plural, one {# unread} other {# unread}} · {queued, plural, one {# queued} other {# queued}}"
				),
				tone = if queued > 0 then "accent" else "muted",
				actions = {
					{ id = "peek", label = i18n.t("common.peek", nil, "Peek") },
					{ id = "sidebar", label = i18n.t("common.sidebar", nil, "Sidebar") },
					{ id = "send", label = i18n.t("common.send", nil, "Send") },
				},
			},
		}

		local msgs = if type(hub.messages) == "table" then hub.messages else {}
		for i = 1, math.min(6, #msgs) do
			local m = msgs[i]
			local author = if m.from_label == "human"
				then i18n.t("common.you", nil, "You")
				elseif type(m.from_label) == "string" and m.from_label ~= "" then m.from_label
				else i18n.t("common.agent", nil, "agent")
			local target = tostring(m.to_target or "")
			local preview = util.strip_markdown(m.body, 72)
			local msg_id = tostring(m.id or tostring(i))
			local thread_id = tostring(m.thread_id or "")
			local row_actions: { WidgetCardButton }? = nil
			if thread_id ~= "" and message_reply_target(m) ~= nil then
				row_actions = {
					{ id = "reply", label = i18n.t("common.reply", nil, "Reply") },
				}
			end
			local row_label = if target == "@note"
				then i18n.t("chat.note_author", { name = author }, "{name} · Note")
				elseif target ~= "" then i18n.t("chat.direction", { from = author, to = target }, "{from} → {to}")
				else author
			table.insert(rows, {
				id = "msg:" .. msg_id,
				label = util.truncate(row_label, 26),
				text = if preview ~= "" then preview else i18n.t("widget.chat.row_empty", nil, "(empty)"),
				actions = row_actions,
			})
		end

		local label = if queued > 0
			then i18n.t("status.chat_queued", { count = i18n.number(queued) }, "Chat · {count}q")
			elseif unread > 0 then i18n.t("status.chat_unread", { count = i18n.number(unread) }, "Chat · {count}")
			else i18n.t("common.chat", nil, "Chat")

		return {
			text = label,
			icon = "message",
			tone = if queued > 0 or unread > 0 then "accent" else "muted",
			command = CMD_PREFIX .. "peek_chat",
			card = rows,
		}
	end,
})

-- Widget 3: Shared Board ambient progress ring/bar widget
tern.chrome.widget("board", {
	name = i18n.t("widget.board.name", nil, "Intercom Board"),
	description = i18n.t("widget.board.description", nil, "Shared Tern Markdown Board progress and quick card creation"),
	icon = "kanban",
	styles = { "ring" :: WidgetStyle, "bar" :: WidgetStyle, "text" :: WidgetStyle },
	render = function(pane: StatusPaneInfo?): WidgetView?
		if not connected then
			return nil
		end
		local hub = hub_for_pane(pane)
		if hub == nil or type(hub.board) ~= "table" then
			return nil
		end
		local board = hub.board
		if type(board.path) ~= "string" or board.path == "" then
			return nil
		end
		local open_c = if type(board.open_count) == "number" then board.open_count else 0
		local done_c = if type(board.done_count) == "number" then board.done_count else 0
		local total = open_c + done_c
		local frac = if total > 0 then (done_c / total) else 0

		local rows: { WidgetCardRow } = {
			{
				id = "ctrl",
				label = util.basename(board.path),
				text = i18n.t("widget.board.row_summary", { open = i18n.number(open_c), done = i18n.number(done_c) }, "{open} open · {done} done"),
				tone = if open_c == 0 and total > 0 then "ok" else "accent",
				actions = {
					{ id = "open", label = i18n.t("common.open", nil, "Open") },
					{ id = "add", label = i18n.t("widget.board.action_add", nil, "+ Card") },
					{ id = "whiteboard", label = i18n.t("widget.board.action_canvas", nil, "Canvas") },
				},
			},
		}
		if type(board.lanes) == "table" then
			for idx, lane in ipairs(board.lanes) do
				table.insert(rows, {
					id = "lane:" .. tostring(idx),
					label = if type(lane.title) == "string" and lane.title ~= ""
						then lane.title
						else i18n.t("widget.board.lane", { index = i18n.number(idx) }, "Lane {index}"),
					text = i18n.t("widget.board.lane_cards", { count = if type(lane.count) == "number" then lane.count else 0 }, "{count, plural, one {# card} other {# cards}}"),
					tone = if lane.complete == true then "ok" else "muted",
				})
			end
		end

		return {
			text = i18n.number(done_c) .. "/" .. i18n.number(total),
			icon = "kanban",
			value = frac,
			tone = if open_c == 0 and total > 0 then "ok" else nil,
			command = CMD_PREFIX .. "open_board",
			card = rows,
		}
	end,
})

tern.on("widget_action", function(ev: WidgetActionEvent, cx: WindowCx): boolean?
	observe_current_session(cx)
	if ev.widget == "agents" then
		if ev.row == "ctrl" then
			if ev.act == "peek" then
				toggle_glimpse(cx, BLOCK_AGENTS)
				return true
			elseif ev.act == "spawn" then
				flow_spawn_agent(cx)
				return true
			elseif ev.act == "pause" then
				flow_toggle_pause(cx)
				return true
			end
		end
		local pane_str = string.match(ev.row, "^agent:(%d+)$")
		if pane_str then
			local pane_num = tonumber(pane_str)
			if pane_num ~= nil and pane_is_current(cx, pane_num) then
				if ev.act == "focus" then
					pcall(function()
						cx.layout:focus(pane_num)
					end)
					return true
				elseif ev.act == "send" then
					local label = "pane:" .. pane_str
					for _, a in ipairs(get_hub_agents()) do
						if a.pane == pane_num then
							label = util.agent_display_name(a)
							break
						end
					end
					prompt_send_to_target(cx, pane_num, label, nil, nil)
					return true
				elseif ev.act == "mute" or ev.act == "unmute" then
					api_request("POST", "/api/agents/control", {
						target = pane_num,
						action = ev.act,
					}, nil)
					return true
				end
			end
		end
		return false
	end

	if ev.widget == "messages" then
		if ev.row == "ctrl" then
			if ev.act == "peek" then
				toggle_glimpse(cx, BLOCK_CHAT)
				return true
			elseif ev.act == "sidebar" then
				toggle_sidebar(cx, BLOCK_CHAT, 0.30)
				return true
			elseif ev.act == "send" then
				flow_quick_send(cx)
				return true
			end
		end
		local msg_id = string.match(ev.row, "^msg:(.+)$")
		if msg_id and ev.act == "reply" then
			for _, m in ipairs(get_hub_messages()) do
				local target = message_reply_target(m)
				if tostring(m.id) == msg_id and target ~= nil then
					local label = tostring(m.from_label or target)
					local thread_id = if type(m.thread_id) == "string" and m.thread_id ~= "" then m.thread_id else nil
					prompt_send_to_target(cx, target, label, thread_id, msg_id)
					return true
				end
			end
		end
		return false
	end

	if ev.widget == "board" and ev.row == "ctrl" then
		if ev.act == "open" then
			flow_open_board(cx)
			return true
		elseif ev.act == "add" then
			flow_quick_board_add(cx)
			return true
		elseif ev.act == "whiteboard" then
			cx.whiteboard:open({ how = "tab", focus = true }):next(function(_p, err, fresh_cx)
				if err and fresh_cx then
					fresh_cx:toast("error", i18n.t("errors.whiteboard_open", nil, "Whiteboard open failed"), err)
				end
			end)
			return true
		end
	end

	return false
end)

-- Carly Exports & Request Context ---------------------------------------------

local CARLY_WAIT_MAX_MS = 120000
local CARLY_SERVER_WAIT_MAX_MS = 115000

local function carly_api(
	cx: WindowCx,
	call: ExportCall,
	method: string,
	path: string,
	body_tbl: any?,
	wait_ms: number?
): ExportWait
	local scope_session = observe_current_session(cx)
	local export_wait = if type(wait_ms) == "number" and wait_ms > 0
		then math.min(CARLY_WAIT_MAX_MS, math.floor(wait_ms))
		else 15000
	local fetch_timeout = if type(wait_ms) == "number" and wait_ms > 0
		then math.min(CARLY_WAIT_MAX_MS, math.floor(wait_ms))
		else 10000
	api_request(method, path, body_tbl, function(data, err)
		if call.cancelled then
			return
		end
		if err ~= nil then
			call:fail(err)
		else
			call:reply(data)
		end
	end, scope_session, fetch_timeout)
	return call:wait(export_wait)
end

local function board_card_selector(card: any, o: { [string]: any }): (string?, string?, string?)
	local card_str: string? = nil
	local card_id: string? = if type(o.card_id) == "string" then o.card_id else nil
	local card_match: string? = if type(o.card_match) == "string" then o.card_match else nil
	if type(card) == "string" then
		card_str = card
	elseif type(card) == "table" then
		if card_id == nil and type(card.card_id) == "string" then
			card_id = card.card_id
		end
		if card_match == nil and type(card.card_match) == "string" then
			card_match = card.card_match
		end
		if card_str == nil and type(card.card) == "string" then
			card_str = card.card
		end
	end
	return card_str, card_id, card_match
end

tern.carly.export("status", {
	sig = "() -> table",
	doc = "Get Tern Intercom status for the caller's session: counts, connected windows, and settings.",
}, function(cx: WindowCx, call: ExportCall)
	return carly_api(cx, call, "GET", "/api/status", nil)
end)

tern.carly.export("list_agents", {
	sig = "() -> table",
	doc = "List live omp and ACP agents tracked by Tern Intercom in the caller's session.",
}, function(cx: WindowCx, call: ExportCall)
	return carly_api(cx, call, "GET", "/api/agents", nil)
end)

tern.carly.export("send", {
	sig = "(to: number | string, body: string, opts: table?) -> table",
	doc = "Send an intercom message to a pane id, alias, '@all', or '@note'; returns stable message_id, delivery_status (accepted|delivered|partial|failed), deliveries, and ack info. Supports optional idempotency_key.",
}, function(to: any, body: any, opts: any, cx: WindowCx, call: ExportCall)
	local o: { [string]: any } = if type(opts) == "table" then opts else {}
	local kind: any = o.kind
	if kind == nil and to ~= "@note" and o.in_reply_to == nil then
		kind = "request"
	end
	return carly_api(cx, call, "POST", "/api/carly/send", {
		to = if o.targets == nil then to else nil,
		targets = if type(o.targets) == "table" then tern.json.array(o.targets) else o.targets,
		body = body,
		kind = kind,
		thread_id = o.thread_id,
		in_reply_to = o.in_reply_to,
		idempotency_key = o.idempotency_key,
		meta = o.meta,
	})
end)

tern.carly.export("reply", {
	sig = "(message_id: string, body: string) -> table",
	doc = "Reply to a message addressed to Carly in the caller's session. Uses the original thread and requester; no recipient override. A retry returns the same reply.",
}, function(message_id: any, body: any, cx: WindowCx, call: ExportCall)
	return carly_api(cx, call, "POST", "/api/carly/reply", { message_id = message_id, body = body })
end)

tern.carly.export("message_status", {
	sig = "(message_id: string) -> table",
	doc = "Query delivery_status, per-recipient delivery_state/errors, and ack info for a stable message_id.",
}, function(message_id: any, cx: WindowCx, call: ExportCall)
	return carly_api(cx, call, "POST", "/api/messages/status", {
		message_id = message_id,
	})
end)

tern.carly.export("inbox", {
	sig = "(opts: table?) -> table",
	doc = "Query intercom messages (optional pane, alias, thread_id, unread_only, limit). Set alias='@carly' to read Carly's inbox without acknowledging requests.",
}, function(opts: any, cx: WindowCx, call: ExportCall)
	local o: { [string]: any } = if type(opts) == "table" then opts else {}
	local q: { string } = {}
	if o.pane ~= nil then
		table.insert(q, "pane=" .. util.url_encode(tostring(o.pane)))
	end
	if type(o.alias) == "string" then
		table.insert(q, "alias=" .. util.url_encode(o.alias))
	end
	if type(o.thread_id) == "string" then
		table.insert(q, "thread_id=" .. util.url_encode(o.thread_id))
	end
	if o.unread_only == false then
		table.insert(q, "unread_only=0")
	elseif o.unread_only == true then
		table.insert(q, "unread_only=1")
	end
	if type(o.limit) == "number" then
		table.insert(q, "limit=" .. tostring(o.limit))
	end
	local qs = if #q > 0 then ("?" .. table.concat(q, "&")) else ""
	local path = if o.alias == "@carly" then "/api/carly/inbox" else "/api/messages/inbox"
	return carly_api(cx, call, "GET", path .. qs, nil)
end)

tern.carly.export("spawn", {
	sig = "(opts: table) -> table",
	doc = "Spawn a managed omp or ACP agent ({agent?, command?, cwd, prompt, alias?, role?, parent?, parked?, how?, notify_carly?, wait?, timeout_ms?, return_on_waiting_input?, include_output?}).",
}, function(opts: any, cx: WindowCx, call: ExportCall)
	local payload: { [string]: any } = if type(opts) == "table" then table.clone(opts) else {}
	local wait_ms: number? = nil
	if payload.wait == true then
		local req_ms = if type(payload.timeout_ms) == "number" and payload.timeout_ms > 0
			then math.min(CARLY_SERVER_WAIT_MAX_MS, math.floor(payload.timeout_ms))
			else 30000
		payload.timeout_ms = req_ms
		wait_ms = math.min(CARLY_WAIT_MAX_MS, req_ms + 5000)
	end
	return carly_api(cx, call, "POST", "/api/agents/spawn", payload, wait_ms)
end)

tern.carly.export("agent_status", {
	sig = "(target: number | string, opts: table?) -> table",
	doc = "Query an agent's current state and completion status ({refresh?}).",
}, function(target: any, opts: any, cx: WindowCx, call: ExportCall)
	local o: { [string]: any } = if type(opts) == "table" then opts else {}
	return carly_api(cx, call, "POST", "/api/agents/status", {
		target = target,
		refresh = o.refresh == true,
	})
end)

tern.carly.export("agent_wait", {
	sig = "(target: number | string, opts: table?) -> table",
	doc = "Wait event-driven for an agent to finish without polling ({timeout_ms?, return_on_waiting_input?, include_output?, notify_carly?}; max 115000ms per call, or set notify_carly for async wakeup on timeout).",
}, function(target: any, opts: any, cx: WindowCx, call: ExportCall)
	local o: { [string]: any } = if type(opts) == "table" then opts else {}
	local req_ms = if type(o.timeout_ms) == "number" and o.timeout_ms > 0
		then math.min(CARLY_SERVER_WAIT_MAX_MS, math.floor(o.timeout_ms))
		else 30000
	local wait_ms = math.min(CARLY_WAIT_MAX_MS, req_ms + 5000)
	return carly_api(cx, call, "POST", "/api/agents/wait", {
		target = target,
		timeout_ms = req_ms,
		return_on_waiting_input = o.return_on_waiting_input == true,
		include_output = o.include_output == true,
		notify_carly = if type(o.notify_carly) == "string" then o.notify_carly else nil,
	}, wait_ms)
end)

tern.carly.export("board_read", {
	sig = "(board: (string | number)?) -> table",
	doc = "Read the shared Tern Markdown Board lanes and cards.",
}, function(board: any, cx: WindowCx, call: ExportCall)
	return carly_api(cx, call, "POST", "/api/board/read", { board = board })
end)

tern.carly.export("board_add", {
	sig = "(lane: string, text: string, opts: table?) -> table",
	doc = "Add a card to the shared Tern Markdown Board.",
}, function(lane: any, text: any, opts: any, cx: WindowCx, call: ExportCall)
	local o: { [string]: any } = if type(opts) == "table" then opts else {}
	return carly_api(cx, call, "POST", "/api/board/add", {
		board = o.board,
		lane = lane,
		text = text,
		tags = o.tags,
		due = o.due,
		subtasks = o.subtasks,
		notify = o.notify,
		from_label = "carly",
	})
end)

tern.carly.export("board_update", {
	sig = "(card: string | table, opts: table) -> table",
	doc = "Update an existing Markdown Board card by id or text substring ({op?, text?, tags?, due?, lane?, position?, done?, board?, notify?}).",
}, function(card: any, opts: any, cx: WindowCx, call: ExportCall)
	local o: { [string]: any } = if type(opts) == "table" then opts else {}
	local card_str, card_id, card_match = board_card_selector(card, o)
	return carly_api(cx, call, "POST", "/api/board/update", {
		board = o.board,
		op = o.op,
		card = card_str,
		card_id = card_id,
		card_match = card_match,
		lane = o.lane,
		position = o.position,
		done = o.done,
		text = o.text,
		tags = o.tags,
		due = o.due,
		notify = o.notify,
		from_label = "carly",
	})
end)

tern.carly.export("board_move", {
	sig = "(card: string | table, lane: string, opts: table?) -> table",
	doc = "Move an existing Markdown Board card to a target lane ({position?, board?, notify?}).",
}, function(card: any, lane: any, opts: any, cx: WindowCx, call: ExportCall)
	local o: { [string]: any } = if type(opts) == "table" then opts else {}
	local card_str, card_id, card_match = board_card_selector(card, o)
	return carly_api(cx, call, "POST", "/api/board/update", {
		board = o.board,
		op = "move",
		card = card_str,
		card_id = card_id,
		card_match = card_match,
		lane = lane,
		position = o.position,
		notify = o.notify,
		from_label = "carly",
	})
end)

tern.carly.export("board_claim", {
	sig = "(card: string | table, opts: table?) -> table",
	doc = "Claim an existing Markdown Board card with owner tag and move to Doing or chosen lane ({owner?, lane?, board?, notify_to?}).",
}, function(card: any, opts: any, cx: WindowCx, call: ExportCall)
	local o: { [string]: any } = if type(opts) == "table" then opts else {}
	local card_str, card_id, card_match = board_card_selector(card, o)
	return carly_api(cx, call, "POST", "/api/board/claim", {
		board = o.board,
		card = card_str,
		card_id = card_id,
		card_match = card_match,
		owner = if type(o.owner) == "string" and o.owner ~= "" then o.owner else "carly",
		lane = o.lane,
		notify_to = o.notify_to,
		from_label = "carly",
	})
end)

tern.carly.export("board_close", {
	sig = "(card: string | table, opts: table?) -> table",
	doc = "Close (check done / move to Done) an existing Markdown Board card ({lane?, position?, board?, notify?}).",
}, function(card: any, opts: any, cx: WindowCx, call: ExportCall)
	local o: { [string]: any } = if type(opts) == "table" then opts else {}
	local card_str, card_id, card_match = board_card_selector(card, o)
	return carly_api(cx, call, "POST", "/api/board/update", {
		board = o.board,
		op = "close",
		card = card_str,
		card_id = card_id,
		card_match = card_match,
		lane = o.lane,
		position = o.position,
		notify = o.notify,
		from_label = "carly",
	})
end)

tern.carly.export("publish_briefing", {
	sig = "(summary: string) -> table",
	doc = "Publish or update the pinned 3-line plain-language briefing shown at the top of Intercom Chat.",
}, function(summary: any, cx: WindowCx, call: ExportCall)
	return carly_api(cx, call, "POST", "/api/carly/briefing", { summary = summary, author = "carly" })
end)

tern.carly.context(function(cx: WindowCx): string?
	if not connected then
		return nil
	end
	observe_current_session(cx)
	local hub = current_hub()
	if hub == nil or type(hub.counts) ~= "table" then
		return nil
	end
	local counts = hub.counts
	local online = if type(counts.agents_online) == "number" then counts.agents_online else 0
	local working = if type(counts.agents_working) == "number" then counts.agents_working else 0
	local queued = if type(counts.queued_deliveries) == "number" then counts.queued_deliveries else 0
	local unread = if type(counts.unread_messages) == "number" then counts.unread_messages else 0
	local session_label = if current_session_name ~= "" then current_session_name else "current session"
	return string.format(
		"Tern Intercom (%s): %d agents online (%d working), %d queued pushes, %d unread. Use plugins['tern-intercom'] to coordinate.",
		session_label,
		online,
		working,
		queued,
		unread
	)
end)

-- Cleanup on Reload / Unload --------------------------------------------------

tern.on("unload", function()
	unloading = true
	if reconnect_timer then
		reconnect_timer:cancel()
		reconnect_timer = nil
	end
	if reconcile_timer then
		reconcile_timer:cancel()
		reconcile_timer = nil
	end
end)

connect_sse()
ensure_reconcile_loop()
