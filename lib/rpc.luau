--!strict
-- Window RPC executor implementing PROTOCOL.md §2.6.
-- Every async Tern API (`cx.board:*`, `cx.whiteboard:open`) runs via `:next(...)`
-- so handlers never block the 50ms window hook budget.

local util = require("./util")

export type JsonHelpers = {
	null: any,
	array: (<T>(t: T) -> T) & (() -> { any }),
}

export type RpcHooks = {
	open_hub: (cx: WindowCx, params: { [string]: any }) -> (number?, string?),
	json: JsonHelpers?,
}

export type RpcReplyFn = (ok: boolean, payload: any) -> ()

local M = {}

local active_json: JsonHelpers? = nil

local function get_json(): JsonHelpers
	if active_json ~= nil then
		return active_json
	end
	return tern.json :: any
end

local function json_null(): any
	return get_json().null
end

local function json_array<T>(t: T): T
	return get_json().array(t)
end

local function nullable(v: any): any
	if v == nil then
		return json_null()
	end
	return v
end

local function is_null(v: any): boolean
	return v == nil or v == json_null()
end

local function make_err(code: string, message: string): { code: string, message: string }
	return { code = code, message = message }
end

local function map_error_code(msg: string): string
	local low = string.lower(msg)
	if string.find(low, "not found", 1, true) or string.find(low, "unknown", 1, true) or string.find(low, "no such", 1, true) then
		return "NOT_FOUND"
	end
	if string.find(low, "invalid", 1, true) or string.find(low, "missing", 1, true) or string.find(low, "bad ", 1, true) then
		return "INVALID_PARAMS"
	end
	return "RPC_ERROR"
end

--- Build a tab_id -> session_id lookup map from `cx.session:sessions()`.
function M.build_tab_session_map(cx: WindowCx): { [number]: number }
	local map: { [number]: number } = {}
	local ok, sessions = pcall(function()
		return cx.session:sessions()
	end)
	if not ok or type(sessions) ~= "table" then
		return map
	end
	for _, s in ipairs(sessions) do
		if type(s.id) == "number" and type(s.tabs) == "table" then
			for _, tab_id in ipairs(s.tabs) do
				if type(tab_id) == "number" then
					map[tab_id] = s.id
				end
			end
		end
	end
	return map
end

--- Read the current session id via `cx.sessions:current()`; nil when unavailable.
local function current_session_id(cx: WindowCx): number?
	local ok, cur = pcall(function()
		return cx.sessions:current()
	end)
	if ok and type(cur) == "table" and type(cur.id) == "number" then
		return cur.id
	end
	return nil
end

--- Validate an optional numeric `params.session_id` scope.
local function scoped_session(params: { [string]: any }): (number?, { code: string, message: string }?)
	local raw = params.session_id
	if raw == nil or is_null(raw) then
		return nil, nil
	end
	if type(raw) ~= "number" or raw < 0 or raw ~= math.floor(raw) then
		return nil, make_err("INVALID_PARAMS", "session_id must be a nonnegative integer")
	end
	return raw, nil
end

--- Reject an operation whose scoped session is not the window's current session.
local function require_current_session(cx: WindowCx, target: number?): { code: string, message: string }?
	if target == nil then
		return nil
	end
	local current = current_session_id(cx)
	if current == nil then
		return make_err("SESSION_UNAVAILABLE", "cannot resolve the current Tern session")
	end
	if current ~= target then
		return make_err(
			"SESSION_MISMATCH",
			string.format("session %d is not current (current session is %d)", target, current)
		)
	end
	return nil
end

--- The session owning a pane through its tab, or nil for tabless (parked) panes.
local function pane_session_id(cx: WindowCx, pane: any, tab_map: { [number]: number }): number?
	local ok, info = pcall(function()
		return cx.session:pane(pane)
	end)
	if not ok or type(info) ~= "table" then
		return nil
	end
	local tab = info.tab
	if type(tab) ~= "number" then
		return nil
	end
	return tab_map[tab]
end

--- Reject a pane target whose tab belongs to another session; tabless panes trust the caller's binding.
local function pane_session_conflict(cx: WindowCx, pane: any, target: number?): { code: string, message: string }?
	if target == nil or (type(pane) ~= "number" and type(pane) ~= "string") then
		return nil
	end
	local session_id = pane_session_id(cx, pane, M.build_tab_session_map(cx))
	if type(session_id) == "number" and session_id ~= target then
		return make_err(
			"SESSION_MISMATCH",
			string.format("pane %s belongs to session %d, not %d", tostring(pane), session_id, target)
		)
	end
	return nil
end

--- Validate a scoped native operation: it must run in the current session, and a pane target must
--- belong to that session unless it is tabless (parked).
local function native_scope_error(
	cx: WindowCx,
	params: { [string]: any },
	pane: any?
): { code: string, message: string }?
	local target, scope_err = scoped_session(params)
	if scope_err ~= nil then
		return scope_err
	end
	local mismatch = require_current_session(cx, target)
	if mismatch ~= nil then
		return mismatch
	end
	if pane ~= nil then
		return pane_session_conflict(cx, pane, target)
	end
	return nil
end

--- Enrich `cx.agents:list()` with pane metadata per PROTOCOL.md §2.2.
function M.collect_agent_rows(cx: WindowCx): { { [string]: any } }
	local rows: { { [string]: any } } = {}
	local tab_to_session = M.build_tab_session_map(cx)

	local ok, list = pcall(function()
		return cx.agents:list()
	end)
	if not ok or type(list) ~= "table" then
		return json_array(rows)
	end

	for _, a in ipairs(list) do
		local ok_p, pinfo = pcall(function()
			return cx.session:pane(a.pane)
		end)
		local info: PaneInfo? = if ok_p then pinfo else nil
		local tab_id: number? = if info then info.tab else nil
		local session_id: number? = if tab_id ~= nil then tab_to_session[tab_id] else nil

		local cmd = if is_null(a.command) then nil else a.command
		local program: string? = if info and type(info.program) == "string" and info.program ~= ""
			then info.program
			elseif type(cmd) == "string" and cmd ~= "" then util.agent_kind_label({ command = cmd })
			else "omp"

		table.insert(rows, {
			pane = a.pane,
			title = if info and type(info.title) == "string" then info.title else "",
			cwd = if type(a.cwd) == "string" then a.cwd else (if info and type(info.cwd) == "string" then info.cwd else ""),
			command = nullable(cmd),
			program = nullable(program),
			model = nullable(if is_null(a.model) then nil else a.model),
			state = a.state,
			last_message = nullable(if is_null(a.last_message) then nil else a.last_message),
			delivery_error = nullable(if is_null(a.delivery_error) then nil else a.delivery_error),
			session = nullable(session_id),
			tab = nullable(tab_id),
			focused = if info and info.focused == true then true else false,
			parked = if info and info.parked == true then true else false,
		})
	end

	return json_array(rows)
end

--- Normalize a BoardSnapshot so all nested lists serialize as JSON arrays.
local function normalize_board_snapshot(snap: any): any
	if type(snap) ~= "table" then
		return snap
	end
	local lanes_out: { any } = {}
	if type(snap.lanes) == "table" then
		for _, lane in ipairs(snap.lanes) do
			local cards_out: { any } = {}
			if type(lane.cards) == "table" then
				for _, card in ipairs(lane.cards) do
					local tags_out: { string } = {}
					if type(card.tags) == "table" then
						for _, t in ipairs(card.tags) do
							table.insert(tags_out, tostring(t))
						end
					end
					table.insert(cards_out, {
						id = card.id,
						text = card.text,
						done = card.done == true,
						tags = json_array(tags_out),
						due = nullable(if is_null(card.due) then nil else card.due),
					})
				end
			end
			table.insert(lanes_out, {
				id = lane.id,
				title = nullable(if is_null(lane.title) then nil else lane.title),
				complete = lane.complete == true,
				more = lane.more or 0,
				cards = json_array(cards_out),
			})
		end
	end
	return {
		path = snap.path,
		phase = snap.phase,
		open = snap.open or 0,
		done = snap.done or 0,
		first = snap.first or 1,
		total = snap.total or #lanes_out,
		more = snap.more or 0,
		lanes = json_array(lanes_out),
	}
end

local function read_board_then_reply(
	cx: WindowCx,
	board_spec: BoardSpec,
	extra: { [string]: any },
	reply: RpcReplyFn
)
	local ok_call, aw_or_err = pcall(function()
		return cx.board:read(board_spec, { rows = 500 })
	end)
	if not ok_call then
		extra.snapshot = json_null()
		reply(true, extra)
		return
	end
	(aw_or_err :: Awaitable<BoardSnapshot>):next(function(snap, err)
		if err ~= nil then
			extra.snapshot = json_null()
			reply(true, extra)
			return
		end
		extra.snapshot = normalize_board_snapshot(snap)
		reply(true, extra)
	end)
end

--- Dispatch one RPC call from Companion and invoke `reply(ok, result_or_error)` once.
function M.dispatch(
	cx: WindowCx,
	method: string,
	raw_params: any,
	hooks: RpcHooks,
	reply: RpcReplyFn
)
	if hooks.json ~= nil then
		active_json = hooks.json
	end
	local params: { [string]: any } = if type(raw_params) == "table" then raw_params else {}

	-- 1. Agents ----------------------------------------------------------------
	if method == "agents.list" then
		reply(true, { agents = M.collect_agent_rows(cx) })
		return
	end

	if method == "agents.start" then
		local prompt = params.prompt
		local cwd = params.cwd
		if type(prompt) ~= "string" or util.trim(prompt) == "" then
			reply(false, make_err("INVALID_PARAMS", "agents.start requires non-empty prompt"))
			return
		end
		if type(cwd) ~= "string" or util.trim(cwd) == "" then
			reply(false, make_err("INVALID_PARAMS", "agents.start requires cwd"))
			return
		end

		local want_park = true
		if not is_null(params.parked) then
			if type(params.parked) ~= "boolean" then
				reply(false, make_err("INVALID_PARAMS", "agents.start parked must be a boolean"))
				return
			end
			want_park = params.parked
		end

		local target, scope_err = scoped_session(params)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end

		local opts: { prompt: string, cwd: string, command: string?, how: ("split" | "tab" | "replace_if_alone")? } = {
			prompt = prompt,
			cwd = cwd,
		}
		if type(params.command) == "string" and util.trim(params.command) ~= "" then
			opts.command = params.command
		end
		if want_park then
			-- Open in an isolated tab first so parking collapses that tab without resizing active splits.
			opts.how = "tab"
		elseif params.how == "split" or params.how == "tab" or params.how == "replace_if_alone" then
			opts.how = params.how
		end

		-- A scoped start switches to the intended session first, then always returns to the one it left.
		local previous_session: number? = nil
		local switched = false
		local restore_error: string? = nil
		local function restore_previous_session()
			if not switched or previous_session == nil then
				return
			end
			switched = false
			local previous = previous_session
			local ok_restore, restore_err = pcall(function()
				cx.sessions:switch(previous)
			end)
			if not ok_restore then
				restore_error = tostring(restore_err)
			end
		end

		if target ~= nil then
			local current = current_session_id(cx)
			if current == nil then
				reply(false, make_err("SESSION_UNAVAILABLE", string.format(
					"cannot resolve the current Tern session for requested session %d", target)))
				return
			end
			previous_session = current
			if current ~= target then
				local ok_switch, switch_err = pcall(function()
					cx.sessions:switch(target)
				end)
				if not ok_switch then
					local detail = ""
					if current_session_id(cx) ~= previous_session then
						switched = true
						restore_previous_session()
						if restore_error ~= nil then
							detail = "; restoring the previous session failed: " .. restore_error
						end
					end
					reply(false, make_err("SESSION_UNAVAILABLE", string.format(
						"cannot switch to session %d: %s%s", target, tostring(switch_err), detail)))
					return
				end
				switched = true
				local landed = current_session_id(cx)
				if landed ~= target then
					restore_previous_session()
					local detail = if restore_error ~= nil
						then "; restoring the previous session failed: " .. restore_error
						else ""
					reply(false, make_err("SESSION_UNAVAILABLE", string.format(
						"requested session %d is not current after switching%s", target, detail)))
					return
				end
			end
		end

		local prev_focused: number? = nil
		if want_park then
			local ok_f, focused_id = pcall(function()
				return cx.session:focused()
			end)
			if ok_f and type(focused_id) == "number" then
				prev_focused = focused_id
			end
		end

		local ok, res = pcall(function()
			return cx.agents:start(opts)
		end)
		if not ok then
			restore_previous_session()
			local msg = tostring(res)
			reply(false, make_err(map_error_code(msg), msg))
			return
		end
		if type(res) ~= "number" then
			restore_previous_session()
			reply(false, make_err("RPC_ERROR", "agents.start did not return a numeric pane id"))
			return
		end
		local new_pane: number = res

		local function scoped_payload(payload: { [string]: any }): { [string]: any }
			if target ~= nil then
				payload.session_id = target
			end
			if restore_error ~= nil then
				payload.restore_error = restore_error
			end
			return payload
		end

		if not want_park then
			restore_previous_session()
			reply(true, scoped_payload({
				pane = new_pane,
				parked = false,
			}))
			return
		end

		local park_ok = false
		local park_reason: string? = nil
		local ok_park_call, park_call_err = pcall(function()
			local p_ok, p_err = cx.layout:park(new_pane)
			park_ok = (p_ok == true)
			if type(p_err) == "string" and p_err ~= "" then
				park_reason = p_err
			end
		end)

		if prev_focused ~= nil and prev_focused ~= new_pane then
			pcall(function()
				cx.layout:focus(prev_focused)
			end)
		end

		if ok_park_call and park_ok then
			restore_previous_session()
			reply(true, scoped_payload({
				pane = new_pane,
				parked = true,
			}))
			return
		end

		local park_error = if not ok_park_call
			then tostring(park_call_err)
			elseif park_reason ~= nil then park_reason
			else "failed to park spawned pane " .. tostring(new_pane)

		-- Keep the live spawned pane running and report partial success so retries do not double-spawn.
		restore_previous_session()
		reply(true, scoped_payload({
			pane = new_pane,
			parked = false,
			park_error = park_error,
		}))
		return
	end

	if method == "agents.ask" then
		local pane = params.pane
		local text = params.text
		if type(pane) ~= "number" then
			reply(false, make_err("INVALID_PARAMS", "agents.ask requires numeric pane"))
			return
		end
		if type(text) ~= "string" or util.trim(text) == "" then
			reply(false, make_err("INVALID_PARAMS", "agents.ask requires non-empty text"))
			return
		end
		local target, scope_err = scoped_session(params)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local conflict = pane_session_conflict(cx, pane, target)
		if conflict ~= nil then
			reply(false, conflict)
			return
		end
		local ok, err = pcall(function()
			cx.agents:ask(pane, text)
		end)
		if not ok then
			reply(false, make_err(map_error_code(tostring(err)), tostring(err)))
			return
		end
		reply(true, { delivered = true })
		return
	end

	if method == "agents.read" then
		local pane = params.pane
		if type(pane) ~= "number" and type(pane) ~= "string" then
			reply(false, make_err("INVALID_PARAMS", "agents.read requires pane"))
			return
		end
		local last_n = if type(params.last) == "number" then params.last else 50
		local lines_n = if type(params.lines) == "number" then params.lines else 80
		local max_chars = if type(params.max_chars) == "number" then params.max_chars else 16000

		local target, scope_err = scoped_session(params)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local conflict = pane_session_conflict(cx, pane, target)
		if conflict ~= nil then
			reply(false, conflict)
			return
		end

		local last_msg: any = json_null()
		local ok_list, agents = pcall(function()
			return cx.agents:list()
		end)
		if ok_list and type(agents) == "table" then
			for _, a in ipairs(agents) do
				if a.pane == pane then
					if not is_null(a.last_message) then
						last_msg = a.last_message
					end
					break
				end
			end
		end

		local ok_tr, tr = pcall(function()
			return cx.agents:transcript(pane, { last = last_n })
		end)
		if ok_tr and type(tr) == "table" and #tr > 0 then
			reply(true, {
				pane = pane,
				source = "transcript",
				messages = json_array(tr),
				last_message = last_msg,
				screen = json_null(),
			})
			return
		end

		local ok_rd, screen_res = pcall(function()
			return cx.session:read(pane, {
				as = "text",
				lines = lines_n,
				scrollback = true,
				max_chars = max_chars,
			})
		end)
		if not ok_rd then
			reply(false, make_err(map_error_code(tostring(screen_res)), tostring(screen_res)))
			return
		end
		local screen_text: any = if type(screen_res) == "string" then screen_res else json_null()
		reply(true, {
			pane = pane,
			source = "screen",
			messages = json_array({}),
			last_message = last_msg,
			screen = screen_text,
		})
		return
	end

	if method == "agents.interrupt" then
		local pane = params.pane
		if type(pane) ~= "number" and type(pane) ~= "string" then
			reply(false, make_err("INVALID_PARAMS", "agents.interrupt requires pane"))
			return
		end
		local target, scope_err = scoped_session(params)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local conflict = pane_session_conflict(cx, pane, target)
		if conflict ~= nil then
			reply(false, conflict)
			return
		end
		local ok, err = pcall(function()
			cx.agents:interrupt(pane)
		end)
		if not ok then
			reply(false, make_err(map_error_code(tostring(err)), tostring(err)))
			return
		end
		reply(true, { ok = true })
		return
	end

	if method == "agents.stop" then
		local pane = params.pane
		if type(pane) ~= "number" and type(pane) ~= "string" then
			reply(false, make_err("INVALID_PARAMS", "agents.stop requires pane"))
			return
		end
		local target, scope_err = scoped_session(params)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local conflict = pane_session_conflict(cx, pane, target)
		if conflict ~= nil then
			reply(false, conflict)
			return
		end
		local ok, err = pcall(function()
			cx.agents:stop(pane)
		end)
		if not ok then
			reply(false, make_err(map_error_code(tostring(err)), tostring(err)))
			return
		end
		reply(true, { ok = true })
		return
	end

	-- 2. Layout ----------------------------------------------------------------
	if method == "layout.focus" then
		local pane = params.pane
		if type(pane) ~= "number" then
			reply(false, make_err("INVALID_PARAMS", "layout.focus requires numeric pane"))
			return
		end
		local target, scope_err = scoped_session(params)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local mismatch = require_current_session(cx, target)
		if mismatch ~= nil then
			reply(false, mismatch)
			return
		end
		local ok, err = pcall(function()
			cx.layout:focus(pane)
		end)
		if not ok then
			reply(false, make_err(map_error_code(tostring(err)), tostring(err)))
			return
		end
		reply(true, { ok = true })
		return
	end

	if method == "layout.park" then
		local pane = params.pane
		if type(pane) ~= "number" then
			reply(false, make_err("INVALID_PARAMS", "layout.park requires numeric pane"))
			return
		end
		local target, scope_err = scoped_session(params)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local mismatch = require_current_session(cx, target)
		if mismatch ~= nil then
			reply(false, mismatch)
			return
		end
		local park_ok = false
		local park_reason: string? = nil
		local ok_call, call_err = pcall(function()
			local p_ok, p_err = cx.layout:park(pane)
			park_ok = (p_ok == true)
			if type(p_err) == "string" and p_err ~= "" then
				park_reason = p_err
			end
		end)
		if not ok_call then
			reply(false, make_err(map_error_code(tostring(call_err)), tostring(call_err)))
			return
		end
		if not park_ok then
			local msg = park_reason or ("failed to park pane " .. tostring(pane))
			reply(false, make_err(map_error_code(msg), msg))
			return
		end
		reply(true, { ok = true, pane = pane, parked = true })
		return
	end

	if method == "layout.unpark" then
		local pane = params.pane
		if type(pane) ~= "number" then
			reply(false, make_err("INVALID_PARAMS", "layout.unpark requires numeric pane"))
			return
		end
		local target, scope_err = scoped_session(params)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local mismatch = require_current_session(cx, target)
		if mismatch ~= nil then
			reply(false, mismatch)
			return
		end
		local reveal: Reveal? = if type(params.focus) == "boolean" then { focus = params.focus } else nil
		local unpark_ok = false
		local unpark_reason: string? = nil
		local ok_call, call_err = pcall(function()
			local u_ok, u_err = cx.layout:unpark(pane, reveal)
			unpark_ok = (u_ok == true)
			if type(u_err) == "string" and u_err ~= "" then
				unpark_reason = u_err
			end
		end)
		if not ok_call then
			reply(false, make_err(map_error_code(tostring(call_err)), tostring(call_err)))
			return
		end
		if not unpark_ok then
			local msg = unpark_reason or ("failed to unpark pane " .. tostring(pane))
			reply(false, make_err(map_error_code(msg), msg))
			return
		end
		reply(true, { ok = true, pane = pane, parked = false })
		return
	end

	-- 3. Board (native cx.board) -----------------------------------------------
	if method == "board.list" then
		local target, scope_err = scoped_session(params)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local mismatch = require_current_session(cx, target)
		if mismatch ~= nil then
			reply(false, mismatch)
			return
		end
		local ok_call, aw = pcall(function()
			return cx.board:boards()
		end)
		if not ok_call then
			reply(false, make_err("RPC_ERROR", tostring(aw)))
			return
		end
		(aw :: Awaitable<{ { path: string, pane: number?, open: boolean } }>):next(function(list, err)
			if err ~= nil then
				reply(false, make_err(map_error_code(err), err))
				return
			end
			local out: { any } = {}
			local tab_map = if target ~= nil then M.build_tab_session_map(cx) else {}
			if type(list) == "table" then
				for _, b in ipairs(list) do
					local in_scope = target == nil
						or (type(b.pane) == "number" and pane_session_id(cx, b.pane, tab_map) == target)
					if in_scope then
						table.insert(out, {
							path = b.path,
							pane = nullable(b.pane),
							open = b.open == true,
						})
					end
				end
			end
			reply(true, { boards = json_array(out) })
		end)
		return
	end

	if method == "board.open" then
		local path = params.path
		if type(path) ~= "string" or util.trim(path) == "" then
			reply(false, make_err("INVALID_PARAMS", "board.open requires path"))
			return
		end
		local scope_err = native_scope_error(cx, params, nil)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local open_opts: { how: "default" | "beside" | "below" | "tab" | "pip" | "preview" }? = nil
		local h = params.how
		if h == "default" or h == "beside" or h == "below" or h == "tab" or h == "pip" or h == "preview" then
			open_opts = { how = h :: any }
		end
		local ok, pane = pcall(function()
			return cx.board:open(path, open_opts)
		end)
		if not ok then
			reply(false, make_err(map_error_code(tostring(pane)), tostring(pane)))
			return
		end
		reply(true, { pane = pane, path = path })
		return
	end

	if method == "board.read" then
		local board = params.board
		if type(board) ~= "string" and type(board) ~= "number" then
			reply(false, make_err("INVALID_PARAMS", "board.read requires board path or pane id"))
			return
		end
		local scope_err = native_scope_error(cx, params, if type(board) == "number" then board else nil)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local opts: { rows: number?, from: number?, max_chars: number? } = {}
		if type(params.rows) == "number" then
			opts.rows = params.rows
		end
		if type(params.from) == "number" then
			opts.from = params.from
		end
		if type(params.max_chars) == "number" then
			opts.max_chars = params.max_chars
		end
		local ok_call, aw = pcall(function()
			return cx.board:read(board, opts)
		end)
		if not ok_call then
			reply(false, make_err(map_error_code(tostring(aw)), tostring(aw)))
			return
		end
		(aw :: Awaitable<BoardSnapshot>):next(function(snap, err)
			if err ~= nil then
				reply(false, make_err(map_error_code(err), err))
				return
			end
			reply(true, normalize_board_snapshot(snap))
		end)
		return
	end

	if method == "board.add" then
		local board = params.board
		local lane = params.lane
		local text = params.text
		if (type(board) ~= "string" and type(board) ~= "number") or type(lane) ~= "string" or type(text) ~= "string" then
			reply(false, make_err("INVALID_PARAMS", "board.add requires board, lane, and text"))
			return
		end
		local scope_err = native_scope_error(cx, params, if type(board) == "number" then board else nil)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local card: BoardNewCard = {
			lane = lane,
			text = text,
		}
		if type(params.tags) == "table" then
			card.tags = params.tags
		end
		if type(params.due) == "string" or params.due == false then
			card.due = params.due
		end
		if type(params.subtasks) == "table" then
			card.subtasks = params.subtasks
		end
		local ok_call, aw = pcall(function()
			return cx.board:add(board, card)
		end)
		if not ok_call then
			reply(false, make_err(map_error_code(tostring(aw)), tostring(aw)))
			return
		end
		(aw :: Awaitable<BoardId>):next(function(card_id, err, fresh_cx)
			if err ~= nil then
				reply(false, make_err(map_error_code(err), err))
				return
			end
			if fresh_cx then
				read_board_then_reply(fresh_cx, board, { card_id = card_id }, reply)
			else
				reply(true, { card_id = card_id, snapshot = json_null() })
			end
		end)
		return
	end

	if method == "board.move" then
		local board = params.board
		local card_id = params.card_id
		local lane = params.lane
		if (type(board) ~= "string" and type(board) ~= "number") or type(card_id) ~= "string" or type(lane) ~= "string" then
			reply(false, make_err("INVALID_PARAMS", "board.move requires board, card_id, and lane"))
			return
		end
		local scope_err = native_scope_error(cx, params, if type(board) == "number" then board else nil)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local opts: { position: number? }? = if type(params.position) == "number" then { position = params.position } else nil
		local ok_call, aw = pcall(function()
			return cx.board:move(card_id, lane, opts)
		end)
		if not ok_call then
			reply(false, make_err(map_error_code(tostring(aw)), tostring(aw)))
			return
		end
		(aw :: Awaitable<boolean>):next(function(moved, err, fresh_cx)
			if err ~= nil then
				reply(false, make_err(map_error_code(err), err))
				return
			end
			if fresh_cx then
				read_board_then_reply(fresh_cx, board, { moved = moved == true }, reply)
			else
				reply(true, { moved = moved == true, snapshot = json_null() })
			end
		end)
		return
	end

	if method == "board.check" then
		local board = params.board
		local card_id = params.card_id
		local done = params.done
		if (type(board) ~= "string" and type(board) ~= "number") or type(card_id) ~= "string" or type(done) ~= "boolean" then
			reply(false, make_err("INVALID_PARAMS", "board.check requires board, card_id, and boolean done"))
			return
		end
		local scope_err = native_scope_error(cx, params, if type(board) == "number" then board else nil)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local ok_call, aw = pcall(function()
			return cx.board:check(card_id, done)
		end)
		if not ok_call then
			reply(false, make_err(map_error_code(tostring(aw)), tostring(aw)))
			return
		end
		(aw :: Awaitable<boolean>):next(function(checked, err, fresh_cx)
			if err ~= nil then
				reply(false, make_err(map_error_code(err), err))
				return
			end
			if fresh_cx then
				read_board_then_reply(fresh_cx, board, { checked = checked == true }, reply)
			else
				reply(true, { checked = checked == true, snapshot = json_null() })
			end
		end)
		return
	end

	if method == "board.edit" then
		local board = params.board
		local card_id = params.card_id
		if (type(board) ~= "string" and type(board) ~= "number") or type(card_id) ~= "string" then
			reply(false, make_err("INVALID_PARAMS", "board.edit requires board and card_id"))
			return
		end
		local scope_err = native_scope_error(cx, params, if type(board) == "number" then board else nil)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local fields: BoardCardEdit = {}
		if type(params.text) == "string" then
			fields.text = params.text
		end
		if type(params.tags) == "table" then
			fields.tags = params.tags
		end
		if type(params.due) == "string" or params.due == false then
			fields.due = params.due
		end
		local ok_call, aw = pcall(function()
			return cx.board:edit(card_id, fields)
		end)
		if not ok_call then
			reply(false, make_err(map_error_code(tostring(aw)), tostring(aw)))
			return
		end
		(aw :: Awaitable<boolean>):next(function(edited, err, fresh_cx)
			if err ~= nil then
				reply(false, make_err(map_error_code(err), err))
				return
			end
			if fresh_cx then
				read_board_then_reply(fresh_cx, board, { edited = edited == true }, reply)
			else
				reply(true, { edited = edited == true, snapshot = json_null() })
			end
		end)
		return
	end

	if method == "board.remove" then
		local board = params.board
		local card_id = params.card_id
		if (type(board) ~= "string" and type(board) ~= "number") or type(card_id) ~= "string" then
			reply(false, make_err("INVALID_PARAMS", "board.remove requires board and card_id"))
			return
		end
		local scope_err = native_scope_error(cx, params, if type(board) == "number" then board else nil)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local ok_call, aw = pcall(function()
			return cx.board:remove(card_id)
		end)
		if not ok_call then
			reply(false, make_err(map_error_code(tostring(aw)), tostring(aw)))
			return
		end
		(aw :: Awaitable<boolean>):next(function(removed, err, fresh_cx)
			if err ~= nil then
				reply(false, make_err(map_error_code(err), err))
				return
			end
			if fresh_cx then
				read_board_then_reply(fresh_cx, board, { removed = removed == true }, reply)
			else
				reply(true, { removed = removed == true, snapshot = json_null() })
			end
		end)
		return
	end

	if method == "board.add_lane" then
		local board = params.board
		local title = params.title
		if (type(board) ~= "string" and type(board) ~= "number") or type(title) ~= "string" then
			reply(false, make_err("INVALID_PARAMS", "board.add_lane requires board and title"))
			return
		end
		local scope_err = native_scope_error(cx, params, if type(board) == "number" then board else nil)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local opts: { title: string, position: number? } = { title = title }
		if type(params.position) == "number" then
			opts.position = params.position
		end
		local ok_call, aw = pcall(function()
			return cx.board:add_lane(board, opts)
		end)
		if not ok_call then
			reply(false, make_err(map_error_code(tostring(aw)), tostring(aw)))
			return
		end
		(aw :: Awaitable<BoardId>):next(function(lane_id, err, fresh_cx)
			if err ~= nil then
				reply(false, make_err(map_error_code(err), err))
				return
			end
			if fresh_cx then
				read_board_then_reply(fresh_cx, board, { lane_id = lane_id }, reply)
			else
				reply(true, { lane_id = lane_id, snapshot = json_null() })
			end
		end)
		return
	end

	if method == "board.rename_lane" then
		local board = params.board
		local lane = params.lane
		local title = params.title
		if (type(board) ~= "string" and type(board) ~= "number") or type(lane) ~= "string" or type(title) ~= "string" then
			reply(false, make_err("INVALID_PARAMS", "board.rename_lane requires board, lane, and title"))
			return
		end
		local scope_err = native_scope_error(cx, params, if type(board) == "number" then board else nil)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local ok_call, aw = pcall(function()
			return cx.board:rename_lane(board, lane, title)
		end)
		if not ok_call then
			reply(false, make_err(map_error_code(tostring(aw)), tostring(aw)))
			return
		end
		(aw :: Awaitable<boolean>):next(function(renamed, err, fresh_cx)
			if err ~= nil then
				reply(false, make_err(map_error_code(err), err))
				return
			end
			if fresh_cx then
				read_board_then_reply(fresh_cx, board, { renamed = renamed == true }, reply)
			else
				reply(true, { renamed = renamed == true, snapshot = json_null() })
			end
		end)
		return
	end

	if method == "board.remove_lane" then
		local board = params.board
		local lane = params.lane
		if (type(board) ~= "string" and type(board) ~= "number") or type(lane) ~= "string" then
			reply(false, make_err("INVALID_PARAMS", "board.remove_lane requires board and lane"))
			return
		end
		local scope_err = native_scope_error(cx, params, if type(board) == "number" then board else nil)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local ok_call, aw = pcall(function()
			return cx.board:remove_lane(board, lane)
		end)
		if not ok_call then
			reply(false, make_err(map_error_code(tostring(aw)), tostring(aw)))
			return
		end
		(aw :: Awaitable<boolean>):next(function(removed, err, fresh_cx)
			if err ~= nil then
				reply(false, make_err(map_error_code(err), err))
				return
			end
			if fresh_cx then
				read_board_then_reply(fresh_cx, board, { removed = removed == true }, reply)
			else
				reply(true, { removed = removed == true, snapshot = json_null() })
			end
		end)
		return
	end

	-- 4. Whiteboard (native cx.whiteboard) -------------------------------------
	if method == "whiteboard.open" then
		local scope_err = native_scope_error(cx, params, nil)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local opts: { how: How?, focus: boolean? } = {}
		if type(params.how) == "string" then
			opts.how = params.how :: any
		end
		if type(params.focus) == "boolean" then
			opts.focus = params.focus
		end
		local ok_call, aw = pcall(function()
			return cx.whiteboard:open(opts)
		end)
		if not ok_call then
			reply(false, make_err(map_error_code(tostring(aw)), tostring(aw)))
			return
		end
		(aw :: Awaitable<number>):next(function(pane, err)
			if err ~= nil then
				reply(false, make_err(map_error_code(err), err))
				return
			end
			reply(true, { pane = pane })
		end)
		return
	end

	if method == "whiteboard.read" then
		local pane: (number | string)? = nil
		if type(params.pane) == "number" or type(params.pane) == "string" then
			pane = params.pane
		end
		local scope_err = native_scope_error(cx, params, pane)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local query: WhiteboardQuery? = nil
		if type(params.ids) == "table" or type(params.area) == "table" or type(params.max_shapes) == "number" then
			query = {
				ids = if type(params.ids) == "table" then params.ids else nil,
				area = if type(params.area) == "table" then params.area else nil,
				max_shapes = if type(params.max_shapes) == "number" then params.max_shapes else nil,
			}
		end
		local ok, state = pcall(function()
			return cx.whiteboard:read(pane, query)
		end)
		if not ok then
			reply(false, make_err(map_error_code(tostring(state)), tostring(state)))
			return
		end
		reply(true, state)
		return
	end

	if method == "whiteboard.edit" then
		local pane: (number | string)? = nil
		if type(params.pane) == "number" or type(params.pane) == "string" then
			pane = params.pane
		end
		if type(params.edits) ~= "table" then
			reply(false, make_err("INVALID_PARAMS", "whiteboard.edit requires edits array"))
			return
		end
		local scope_err = native_scope_error(cx, params, pane)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local ok, res = pcall(function()
			return cx.whiteboard:edit(pane, params.edits)
		end)
		if not ok then
			reply(false, make_err(map_error_code(tostring(res)), tostring(res)))
			return
		end
		reply(true, res)
		return
	end

	-- 5. Hub & UI --------------------------------------------------------------
	if method == "hub.open" then
		local scope_err = native_scope_error(cx, params, nil)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local pane, err = hooks.open_hub(cx, params)
		if pane == nil then
			reply(false, make_err("RPC_ERROR", err or "failed to open Intercom Hub"))
			return
		end
		reply(true, { pane = pane })
		return
	end

	if method == "ui.toast" then
		local text = params.text
		if type(text) ~= "string" or text == "" then
			reply(false, make_err("INVALID_PARAMS", "ui.toast requires text"))
			return
		end
		local scope_err = native_scope_error(cx, params, nil)
		if scope_err ~= nil then
			reply(false, scope_err)
			return
		end
		local level: ToastLevel = util.normalize_toast_level(if type(params.level) == "string" then params.level else "info") :: ToastLevel
		local sub = if type(params.sub) == "string" then params.sub else nil
		pcall(function()
			cx:toast(level, text, sub)
		end)
		reply(true, { ok = true })
		return
	end

	reply(false, make_err("UNKNOWN_METHOD", "unknown window RPC method: " .. method))
end

return M
