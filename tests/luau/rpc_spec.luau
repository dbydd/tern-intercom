--!strict
-- Unit tests for lib/rpc.luau using a lightweight mock `tern` + `WindowCx`.
-- Runs directly under standalone `luau` CLI and passes `luau-lsp analyze --definitions=tern.d.luau`.

local NULL_SENTINEL = newproxy(false)

local rpc = require("../../lib/rpc")

local mock_json: rpc.JsonHelpers = {
	null = NULL_SENTINEL,
	array = (function(t: any?)
		return t or {}
	end) :: any,
}

local passed = 0
local failed = 0

local function assert_eq<T>(actual: T, expected: T, msg: string)
	if actual ~= expected then
		error(string.format("%s: expected %q, got %q", msg, tostring(expected), tostring(actual)), 2)
	end
end

local function assert_true(cond: boolean, msg: string)
	if not cond then
		error(msg, 2)
	end
end

local function test(name: string, fn: () -> ())
	local ok, err = (pcall :: any)(fn)
	if ok then
		passed += 1
	else
		failed += 1
		print(string.format("FAIL [%s]: %s", name, tostring(err)))
	end
end

local function immediate_awaitable(val: any, err: string?, fresh_cx: any)
	return {
		next = function(_self: any, cb: (any, string?, any) -> ())
			cb(val, err, fresh_cx)
		end,
	}
end

type MockCxOpts = {
	focused_pane: number?,
	park_mode: string?,
	park_err: string?,
	unpark_ok: boolean?,
	unpark_err: string?,
	current_session: number?,
	switch_mode: string?,
	switch_err: string?,
	start_mode: string?,
	start_err: string?,
	agents: { { [string]: any } }?,
	surfaces: { [number]: any }?,
	surface_api: boolean?,
}

local function make_mock_cx(opts: MockCxOpts?)
	local cfg: MockCxOpts = opts or {}
	local log: { [string]: any } = {
		asked = {},
		events = {},
		toasts = {},
		focused = {},
		started = {},
		stopped = {},
		interrupted = {},
		parked = {},
		unparked = {},
		switched = {},
	}
	local state = { current = cfg.current_session or 4 }

	local mock_snap = {
		path = "/repo/TODO.md",
		phase = "ready",
		open = 1,
		done = 0,
		first = 1,
		total = 1,
		more = 0,
		lanes = {
			{
				id = "lane_1",
				title = "待办",
				complete = false,
				more = 0,
				cards = {
					{ id = "card_1", text = "Ship intercom", done = false, tags = { "owner-agy" }, due = nil },
				},
			},
		},
	}

	local cx: any
	cx = {
		session = {
			sessions = function()
				return {
					{ id = 4, name = "Default", current = state.current == 4, locked = false, tabs = { 10 } },
					{ id = 5, name = "Work", current = state.current == 5, locked = false, tabs = { 11 } },
				}
			end,
			focused = function(): number?
				if cfg.focused_pane ~= nil then
					return cfg.focused_pane
				end
				return if state.current == 5 then 111 else 101
			end,
			pane = function(_self: any, pane: any): { [string]: any }?
				if pane == 101 then
					return { pane = 101, title = "OMP", cwd = "/repo", program = "omp", tab = 10, focused = true, parked = false }
				elseif pane == 102 then
					return { pane = 102, title = "Agy", cwd = "/repo", program = "tern", tab = nil, focused = false, parked = true }
				elseif pane == 200 then
					return { pane = 200, title = "Board", cwd = "/repo", program = "board", tab = 10, focused = false, parked = false }
				elseif pane == 201 then
					return { pane = 201, title = "Work board", cwd = "/repo", program = "board", tab = 11, focused = false, parked = false }
				end
				return nil
			end,
			read = function(_self: any, pane: number, _opts: any)
				return "screen text for pane " .. tostring(pane)
			end,
			surface = if cfg.surfaces ~= nil or cfg.surface_api == true
				then function(_self: any, pane: number, opts: any?)
					local sf = if cfg.surfaces ~= nil then cfg.surfaces[pane] else nil
					if sf == nil then
						error("pane has no live surface")
					end
					if type(sf) == "function" then
						return sf(opts)
					end
					return sf
				end
				else nil,
			event = if cfg.surfaces ~= nil or cfg.surface_api == true
				then function(_self: any, pane: number, ev: { [string]: any })
					table.insert(log.events, { pane = pane, ev = ev })
				end
				else nil,
		},
		sessions = {
			current = function(): { [string]: any }
				if state.current == 5 then
					return { id = 5, name = "Work", host = 1, current = true, locked = false, tabs = 1 }
				end
				return { id = 4, name = "Default", host = 1, current = true, locked = false, tabs = 1 }
			end,
			switch = function(_self: any, id: any)
				table.insert(log.switched, id)
				if cfg.switch_mode == "fail" then
					error(cfg.switch_err or "unknown session")
				end
				if cfg.switch_mode == "noop" then
					return
				end
				if type(id) == "number" then
					state.current = id
				end
				if cfg.switch_mode == "fail_after" then
					error(cfg.switch_err or "switch aborted")
				end
			end,
		},
		agents = {
			list = function(): { { [string]: any } }
				if cfg.agents ~= nil then
					return cfg.agents
				end
				local list: { { [string]: any } } = {
					{ pane = 101, command = nil, model = "Gemini 4 Neon", cwd = "/repo", state = "idle", last_message = "Hi from omp" },
					{ pane = 102, command = "tern acp agy", model = "Gemini 4 Neon", cwd = "/repo", state = "working", last_message = "Hi from agy" },
				}
				return list
			end,
			start = function(_self: any, opts: any)
				local entry: { [string]: any } = table.clone(opts)
				entry.session = state.current
				table.insert(log.started, entry)
				if cfg.start_mode == "throw" then
					error(cfg.start_err or "spawn exploded")
				end
				return 103
			end,
			ask = function(_self: any, pane: number, text: string)
				table.insert(log.asked, { pane = pane, text = text })
			end,
			transcript = function(_self: any, pane: number)
				if pane == 101 then
					return { { role = "assistant", text = "structured omp reply", tools = {} } }
				end
				return {}
			end,
			interrupt = function(_self: any, pane: any)
				table.insert(log.interrupted, pane)
			end,
			stop = function(_self: any, pane: number)
				table.insert(log.stopped, pane)
			end,
		},
		layout = {
			focus = function(_self: any, pane: number)
				table.insert(log.focused, pane)
			end,
			park = function(_self: any, pane: number): (boolean, string?)
				table.insert(log.parked, pane)
				if cfg.park_mode == "throw" then
					error(cfg.park_err or "park exploded")
				end
				if cfg.park_mode == "fail" then
					return false, cfg.park_err or "cannot park pane"
				end
				return true, nil
			end,
			unpark = function(_self: any, pane: number, reveal: any?): (boolean, string?)
				table.insert(log.unparked, { pane = pane, reveal = reveal })
				if cfg.unpark_ok == false then
					return false, cfg.unpark_err or "not parked"
				end
				return true, nil
			end,
		},
		board = {
			boards = function()
				local boards: { { path: string, pane: number?, open: boolean } } = {
					{ path = "/repo/TODO.md", pane = 200, open = true },
					{ path = "/repo/WORK.md", pane = 201, open = true },
					{ path = "/repo/CLOSED.md", pane = nil, open = false },
				}
				return immediate_awaitable(boards, nil, cx)
			end,
			open = function(_self: any, _path: string)
				return 200
			end,
			read = function()
				return immediate_awaitable(mock_snap, nil, cx)
			end,
			add = function()
				return immediate_awaitable("card_2", nil, cx)
			end,
			move = function()
				return immediate_awaitable(true, nil, cx)
			end,
			check = function()
				return immediate_awaitable(true, nil, cx)
			end,
			edit = function()
				return immediate_awaitable(true, nil, cx)
			end,
			remove = function()
				return immediate_awaitable(true, nil, cx)
			end,
			add_lane = function()
				return immediate_awaitable("lane_2", nil, cx)
			end,
			rename_lane = function()
				return immediate_awaitable(true, nil, cx)
			end,
			remove_lane = function()
				return immediate_awaitable(true, nil, cx)
			end,
		},
		whiteboard = {
			open = function()
				return immediate_awaitable(300, nil, cx)
			end,
			read = function()
				return { block = 300, total = 1, shapes = {} }
			end,
			edit = function()
				return { refs = { a = "1" }, shapes = {} }
			end,
		},
		toast = function(_self: any, level: string, text: string, sub: string?)
			table.insert(log.toasts, { level = level, text = text, sub = sub })
		end,
	}

	return cx :: WindowCx, log
end

local hooks: rpc.RpcHooks = {
	open_hub = function(_cx: WindowCx, _params: { [string]: any })
		return 400, nil
	end,
	json = mock_json,
}

test("agents.list enriches session, tab, focused, parked, and program", function()
	local cx = make_mock_cx()
	local got_ok, got_res: any
	rpc.dispatch(cx, "agents.list", {}, hooks, function(ok, res)
		got_ok = ok
		got_res = res
	end)
	assert_true(got_ok == true, "ok")
	assert_eq(#got_res.agents, 2, "two agents")
	assert_eq(got_res.agents[1].session, 4, "session resolved")
	assert_eq(got_res.agents[1].tab, 10, "tab resolved")
	assert_eq(got_res.agents[1].focused, true, "focused flag")
	assert_eq(got_res.agents[1].parked, false, "visible pane not parked")
	assert_eq(got_res.agents[2].command, "tern acp agy", "acp command")
	assert_eq(got_res.agents[2].parked, true, "parked pane reported as parked")
	assert_eq(got_res.agents[2].tab, NULL_SENTINEL, "parked pane has null tab")
	assert_eq(got_res.agents[2].session, NULL_SENTINEL, "parked pane has null session")
end)

test("agents.read returns transcript for omp and falls back to screen for empty ACP transcript", function()
	local cx = make_mock_cx()
	local res1: any
	rpc.dispatch(cx, "agents.read", { pane = 101 }, hooks, function(ok, res)
		assert_true(ok, "read 101 ok")
		res1 = res
	end)
	assert_eq(res1.source, "transcript", "omp source")
	assert_eq(res1.messages[1].text, "structured omp reply", "transcript text")

	local res2: any
	rpc.dispatch(cx, "agents.read", { pane = 102 }, hooks, function(ok, res)
		assert_true(ok, "read 102 ok")
		res2 = res
	end)
	assert_eq(res2.source, "screen", "acp fallback source")
	assert_eq(res2.screen, "screen text for pane 102", "screen text")
	assert_eq(res2.last_message, "Hi from agy", "last_message kept")
end)

test("agents.start defaults to parked, restores focus, and respects parked=false", function()
	local cx, log = make_mock_cx({ focused_pane = 101 })
	local res: any
	rpc.dispatch(cx, "agents.start", { prompt = "hi", cwd = "/repo", command = "tern acp agy" }, hooks, function(ok, r)
		assert_true(ok, "default parked start ok")
		res = r
	end)
	assert_eq(res.pane, 103, "new pane id")
	assert_eq(res.parked, true, "parked by default")
	assert_eq(res.park_error, nil, "no park_error on success")
	assert_eq(log.started[1].command, "tern acp agy", "command passed")
	assert_eq(log.started[1].how, "tab", "parked launch uses tab to avoid resizing active splits")
	assert_eq(#log.parked, 1, "park called once")
	assert_eq(log.parked[1], 103, "parked new pane")
	assert_eq(#log.focused, 1, "focus restored once")
	assert_eq(log.focused[1], 101, "focus restored to previous pane")
	assert_eq(#log.stopped, 0, "spawned agent not stopped")

	-- Explicit parked = false honors requested how and skips parking/focus restoration
	local cx2, log2 = make_mock_cx({ focused_pane = 101 })
	local res2: any
	rpc.dispatch(cx2, "agents.start", { prompt = "hi", cwd = "/repo", how = "split", parked = false }, hooks, function(ok, r)
		assert_true(ok, "unparked start ok")
		res2 = r
	end)
	assert_eq(res2.pane, 103, "unparked pane id")
	assert_eq(res2.parked, false, "unparked reported as false")
	assert_eq(res2.park_error, nil, "no park_error when parked=false")
	assert_eq(log2.started[1].how, "split", "how honored when parked=false")
	assert_eq(#log2.parked, 0, "park not called")
	assert_eq(#log2.focused, 0, "focus untouched when parked=false")

	-- Non-boolean parked rejected
	rpc.dispatch(cx2, "agents.start", { prompt = "hi", cwd = "/repo", parked = "yes" }, hooks, function(ok, err)
		assert_true(not ok and err.code == "INVALID_PARAMS", "invalid parked type rejected")
	end)
end)

test("agents.start park failure returns actual pane with park_error and never stops agent", function()
	local cx1, log1 = make_mock_cx({ focused_pane = 101, park_mode = "fail", park_err = "session deck locked" })
	local res1: any
	rpc.dispatch(cx1, "agents.start", { prompt = "hi", cwd = "/repo" }, hooks, function(ok, r)
		assert_true(ok, "partial success still returns ok=true with real pane")
		res1 = r
	end)
	assert_eq(res1.pane, 103, "keeps real new pane id")
	assert_eq(res1.parked, false, "does not fake parked=true")
	assert_eq(res1.park_error, "session deck locked", "returns real park_error")
	assert_eq(#log1.stopped, 0, "never stops spawned agent on park failure")
	assert_eq(log1.focused[1], 101, "still restores previous focus")

	local cx2, log2 = make_mock_cx({ focused_pane = 101, park_mode = "throw", park_err = "layout panic" })
	local res2: any
	rpc.dispatch(cx2, "agents.start", { prompt = "hi", cwd = "/repo", parked = true }, hooks, function(ok, r)
		assert_true(ok, "thrown park error still returns partial success")
		res2 = r
	end)
	assert_eq(res2.pane, 103, "keeps real pane on throw")
	assert_eq(res2.parked, false, "parked=false on throw")
	assert_true(string.find(tostring(res2.park_error), "layout panic", 1, true) ~= nil, "captures thrown park_error")
	assert_eq(#log2.stopped, 0, "never stops spawned agent on park throw")
end)

test("agents.ask, layout.focus/park/unpark, hub.open, ui.toast", function()
	local cx, log = make_mock_cx()

	rpc.dispatch(cx, "agents.ask", { pane = 101, text = "hello" }, hooks, function(ok, r)
		assert_true(ok and r.delivered == true, "ask ok")
	end)
	assert_eq(log.asked[1].pane, 101, "asked pane")

	rpc.dispatch(cx, "layout.focus", { pane = 102 }, hooks, function(ok)
		assert_true(ok, "focus ok")
	end)
	assert_eq(log.focused[1], 102, "focused pane")

	rpc.dispatch(cx, "layout.park", { pane = 101 }, hooks, function(ok, r)
		assert_true(ok and r.parked == true and r.pane == 101, "layout.park ok")
	end)
	assert_eq(log.parked[1], 101, "parked pane")

	rpc.dispatch(cx, "layout.unpark", { pane = 102, focus = false }, hooks, function(ok, r)
		assert_true(ok and r.parked == false and r.pane == 102, "layout.unpark ok")
	end)
	assert_eq(log.unparked[1].pane, 102, "unparked pane")
	assert_eq(log.unparked[1].reveal.focus, false, "reveal focus=false passed")

	local cx_fail = make_mock_cx({ park_mode = "fail", park_err = "not found", unpark_ok = false, unpark_err = "not parked" })
	rpc.dispatch(cx_fail, "layout.park", { pane = 999 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "NOT_FOUND", "layout.park error mapped")
	end)
	rpc.dispatch(cx_fail, "layout.unpark", { pane = 101 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "RPC_ERROR", "layout.unpark error returned")
	end)

	rpc.dispatch(cx, "hub.open", {}, hooks, function(ok, r)
		assert_true(ok and r.pane == 400, "hub open ok")
	end)

	rpc.dispatch(cx, "ui.toast", { level = "warn", text = "Loop guard", sub = "thr_1" }, hooks, function(ok)
		assert_true(ok, "toast ok")
	end)
	assert_eq(log.toasts[1].level, "warning", "warn normalized to warning")
end)

test("board async mutations chain fresh snapshot read", function()
	local cx = make_mock_cx()
	local added: any
	rpc.dispatch(cx, "board.add", { board = "/repo/TODO.md", lane = "待办", text = "New task" }, hooks, function(ok, r)
		assert_true(ok, "board.add ok")
		added = r
	end)
	assert_eq(added.card_id, "card_2", "card_id")
	assert_eq(added.snapshot.path, "/repo/TODO.md", "fresh snapshot attached")

	local moved: any
	rpc.dispatch(cx, "board.move", { board = "/repo/TODO.md", card_id = "card_1", lane = "进行中" }, hooks, function(ok, r)
		assert_true(ok, "board.move ok")
		moved = r
	end)
	assert_eq(moved.moved, true, "moved true")
	assert_eq(moved.snapshot.open, 1, "snapshot open count")
end)

test("whiteboard open/read/edit and unknown method rejection", function()
	local cx = make_mock_cx()
	rpc.dispatch(cx, "whiteboard.open", { how = "tab", focus = false }, hooks, function(ok, r)
		assert_true(ok and r.pane == 300, "whiteboard.open ok")
	end)
	rpc.dispatch(cx, "whiteboard.read", { pane = 300 }, hooks, function(ok, r)
		assert_true(ok and r.block == 300, "whiteboard.read ok")
	end)
	rpc.dispatch(cx, "whiteboard.edit", { pane = 300, edits = { { op = "add" } } }, hooks, function(ok, r)
		assert_true(ok and r.refs.a == "1", "whiteboard.edit ok")
	end)
	rpc.dispatch(cx, "does.not.exist", {}, hooks, function(ok, err)
		assert_true(not ok and err.code == "UNKNOWN_METHOD", "unknown method rejected")
	end)
end)

test("agents.list keeps all rows and current-session start skips switching", function()
	local cx, log = make_mock_cx({ current_session = 4 })

	local listed: any
	rpc.dispatch(cx, "agents.list", { session_id = 5 }, hooks, function(ok, res)
		assert_true(ok, "scoped list ok")
		listed = res
	end)
	assert_eq(#listed.agents, 2, "list still returns every enriched row")

	local res: any
	rpc.dispatch(cx, "agents.start", { prompt = "hi", cwd = "/repo", session_id = 4 }, hooks, function(ok, r)
		assert_true(ok, "current-session start ok")
		res = r
	end)
	assert_eq(res.session_id, 4, "scoped success returns session_id")
	assert_eq(res.parked, true, "still parked by default")
	assert_eq(#log.switched, 0, "no switch when already in the target session")
	assert_eq(#log.started, 1, "spawned exactly once")
	assert_eq(log.started[1].session, 4, "launched while the intended session was current")
	assert_eq(res.restore_error, nil, "no restore error")
end)

test("agents.start spawns a parked agent in a background session and restores the previous one", function()
	local cx, log = make_mock_cx({ current_session = 4 })
	local res: any
	rpc.dispatch(cx, "agents.start", { prompt = "hi", cwd = "/repo", session_id = 5 }, hooks, function(ok, r)
		assert_true(ok, "background start ok")
		res = r
	end)
	assert_eq(res.session_id, 5, "reports the intended session")
	assert_eq(res.parked, true, "parked in the background session")
	assert_eq(res.park_error, nil, "no park_error on success")
	assert_eq(#log.started, 1, "spawned exactly once")
	assert_eq(log.started[1].session, 5, "launched while the intended session was current")
	assert_eq(log.started[1].how, "tab", "parked launch still isolates its tab")
	assert_eq(#log.switched, 2, "switch to target then back")
	assert_eq(log.switched[1], 5, "switched into target")
	assert_eq(log.switched[2], 4, "restored previous session")
	assert_eq(cx.sessions:current().id, 4, "window really shows the previous session again")
	assert_eq(log.parked[1], 103, "parked new pane")
	assert_eq(log.focused[1], 111, "restored target-session focus before leaving")
	assert_eq(#log.stopped, 0, "never stops the spawned agent")
end)

test("agents.start places visible roots in the scoped session and restores the previous one", function()
	local cx, log = make_mock_cx({ current_session = 4 })
	local res: any
	rpc.dispatch(cx, "agents.start", { prompt = "hi", cwd = "/repo", session_id = 5, parked = false, how = "split" }, hooks, function(ok, r)
		assert_true(ok, "visible root start ok")
		res = r
	end)
	assert_eq(res.session_id, 5, "reports the intended session")
	assert_eq(res.parked, false, "root stays visible")
	assert_eq(#log.started, 1, "spawned exactly once")
	assert_eq(log.started[1].session, 5, "root launches in the intended session")
	assert_eq(log.started[1].how, "split", "honors visible placement")
	assert_eq(#log.parked, 0, "visible root is not parked")
	assert_eq(#log.focused, 0, "visible placement does not steal focus")
	assert_eq(#log.switched, 2, "switch to target then back")
	assert_eq(log.switched[1], 5, "switched into target")
	assert_eq(log.switched[2], 4, "restored previous session")
	assert_eq(cx.sessions:current().id, 4, "window really shows the previous session again")

	local cx2, log2 = make_mock_cx({ current_session = 4 })
	local res2: any
	rpc.dispatch(cx2, "agents.start", { prompt = "hi", cwd = "/repo", session_id = 4, parked = false }, hooks, function(ok, r)
		assert_true(ok, "current-session visible root ok")
		res2 = r
	end)
	assert_eq(res2.session_id, 4, "root reports its session")
	assert_eq(res2.parked, false, "root visible")
	assert_eq(log2.started[1].how, nil, "native placement default")
	assert_eq(#log2.switched, 0, "no switch for the current session")
end)

test("agents.start fails before launch if the scoped session is unavailable or not reached", function()
	local cx, log = make_mock_cx({ current_session = 4, switch_mode = "fail", switch_err = "unknown session" })
	rpc.dispatch(cx, "agents.start", { prompt = "hi", cwd = "/repo", session_id = 5 }, hooks, function(ok, err)
		assert_true(not ok, "switch failure is an error")
		assert_eq(err.code, "SESSION_UNAVAILABLE", "switch failure code")
		assert_true(string.find(err.message, "unknown session", 1, true) ~= nil, "reports the switch failure")
	end)
	assert_eq(#log.started, 0, "never launches after a failed switch")
	assert_eq(#log.parked, 0, "never parks after a failed switch")
	assert_eq(#log.switched, 1, "only attempted the one switch")
	assert_eq(log.switched[1], 5, "attempted the target session")

	local cx2, log2 = make_mock_cx({ current_session = 4, switch_mode = "noop" })
	rpc.dispatch(cx2, "agents.start", { prompt = "hi", cwd = "/repo", session_id = 5 }, hooks, function(ok, err)
		assert_true(not ok, "unlanded switch is an error")
		assert_eq(err.code, "SESSION_UNAVAILABLE", "unlanded switch code")
	end)
	assert_eq(#log2.started, 0, "never launches when the switch did not land")
	assert_eq(cx2.sessions:current().id, 4, "unlanded switch restores the previous session")

	local cx3, log3 = make_mock_cx({ current_session = 4 })
	rpc.dispatch(cx3, "agents.start", { prompt = "hi", cwd = "/repo", session_id = "5" }, hooks, function(ok, err)
		assert_true(not ok, "non-numeric session rejected")
		assert_eq(err.code, "INVALID_PARAMS", "invalid session_id code")
	end)
	assert_eq(#log3.started, 0, "no launch for invalid scope")
	assert_eq(#log3.switched, 0, "no switch for invalid scope")

	local cx4, log4 = make_mock_cx({ current_session = 4, switch_mode = "fail_after", switch_err = "switch aborted" })
	rpc.dispatch(cx4, "agents.start", { prompt = "hi", cwd = "/repo", session_id = 5 }, hooks, function(ok, err)
		assert_true(not ok, "partial switch failure is an error")
		assert_eq(err.code, "SESSION_UNAVAILABLE", "partial switch failure code")
	end)
	assert_eq(#log4.started, 0, "never launches after a partial switch failure")
	assert_eq(#log4.switched, 2, "switch attempt then restore")
	assert_eq(log4.switched[2], 4, "restored the previous session after a partial switch failure")
	assert_eq(cx4.sessions:current().id, 4, "partial switch failure restores the previous session")
end)

test("agents.start restores the previous session after spawn and parking errors", function()
	local cx, log = make_mock_cx({ current_session = 4, start_mode = "throw", start_err = "spawn exploded" })
	rpc.dispatch(cx, "agents.start", { prompt = "hi", cwd = "/repo", session_id = 5 }, hooks, function(ok, err)
		assert_true(not ok, "spawn error surfaces")
		assert_true(string.find(err.message, "spawn exploded", 1, true) ~= nil, "spawn error message")
	end)
	assert_eq(#log.started, 1, "start attempted once")
	assert_eq(#log.switched, 2, "switch then restore after spawn error")
	assert_eq(log.switched[2], 4, "previous session restored")
	assert_eq(cx.sessions:current().id, 4, "spawn error restores the previous session")
	assert_eq(#log.parked, 0, "nothing parked after spawn error")

	local cx2, log2 = make_mock_cx({ current_session = 4, park_mode = "fail", park_err = "deck locked" })
	local res2: any
	rpc.dispatch(cx2, "agents.start", { prompt = "hi", cwd = "/repo", session_id = 5 }, hooks, function(ok, r)
		assert_true(ok, "park failure keeps partial success")
		res2 = r
	end)
	assert_eq(res2.pane, 103, "real pane survives park failure")
	assert_eq(res2.session_id, 5, "partial success reports the session")
	assert_eq(res2.parked, false, "does not fake parked=true")
	assert_eq(res2.park_error, "deck locked", "reports park_error")
	assert_eq(#log2.stopped, 0, "never stops the agent")
	assert_eq(#log2.switched, 2, "switch then restore after park failure")
	assert_eq(log2.switched[2], 4, "previous session restored after park failure")
	assert_eq(cx2.sessions:current().id, 4, "park failure restores the previous session")
	assert_eq(log2.focused[1], 111, "focus restored in the target session first")

	local cx3, log3 = make_mock_cx({ current_session = 4, park_mode = "throw", park_err = "layout panic" })
	local res3: any
	rpc.dispatch(cx3, "agents.start", { prompt = "hi", cwd = "/repo", session_id = 5 }, hooks, function(ok, r)
		assert_true(ok, "thrown park error keeps partial success")
		res3 = r
	end)
	assert_true(string.find(tostring(res3.park_error), "layout panic", 1, true) ~= nil, "captures thrown park_error")
	assert_eq(res3.session_id, 5, "thrown park error still reports the session")
	assert_eq(#log3.switched, 2, "switch then restore after park throw")
	assert_eq(cx3.sessions:current().id, 4, "park throw restores the previous session")
end)

test("scoped layout, hub, and toast refuse a non-current session", function()
	local cx, log = make_mock_cx({ current_session = 4 })

	rpc.dispatch(cx, "layout.focus", { pane = 101, session_id = 5 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "focus rejected on mismatch")
	end)
	rpc.dispatch(cx, "layout.park", { pane = 101, session_id = 5 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "park rejected on mismatch")
	end)
	rpc.dispatch(cx, "layout.unpark", { pane = 102, session_id = 5 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "unpark rejected on mismatch")
	end)
	assert_eq(#log.focused, 0, "no focus side effect")
	assert_eq(#log.parked, 0, "no park side effect")
	assert_eq(#log.unparked, 0, "no unpark side effect")

	local hub_calls = 0
	local tracking_hooks: rpc.RpcHooks = {
		open_hub = function(_cx: WindowCx, _params: { [string]: any })
			hub_calls += 1
			return 400, nil
		end,
		json = mock_json,
	}
	rpc.dispatch(cx, "hub.open", { session_id = 5 }, tracking_hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "hub rejected on mismatch")
	end)
	assert_eq(hub_calls, 0, "hub never opened out of scope")

	rpc.dispatch(cx, "ui.toast", { text = "hi", session_id = 5 }, tracking_hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "toast rejected on mismatch")
	end)
	assert_eq(#log.toasts, 0, "no toast out of scope")

	rpc.dispatch(cx, "layout.focus", { pane = 101, session_id = 4 }, hooks, function(ok)
		assert_true(ok, "matching focus allowed")
	end)
	rpc.dispatch(cx, "layout.park", { pane = 101, session_id = 4 }, hooks, function(ok)
		assert_true(ok, "matching park allowed")
	end)
	rpc.dispatch(cx, "ui.toast", { text = "hi", session_id = 4 }, tracking_hooks, function(ok)
		assert_true(ok, "matching toast allowed")
	end)
	assert_eq(log.focused[1], 101, "matching focus applied")
	assert_eq(log.parked[1], 101, "matching park applied")
	assert_eq(#log.toasts, 1, "matching toast shown")

	rpc.dispatch(cx, "ui.toast", { text = "hi", session_id = "4" }, tracking_hooks, function(ok, err)
		assert_true(not ok and err.code == "INVALID_PARAMS", "malformed session_id rejected")
	end)
end)

test("scoped agent operations address background panes but stay inside their session", function()
	local cx, log = make_mock_cx({ current_session = 4 })

	rpc.dispatch(cx, "agents.ask", { pane = 201, text = "cross", session_id = 4 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "ask rejects another session's pane")
	end)
	assert_eq(#log.asked, 0, "no cross-session ask")

	rpc.dispatch(cx, "agents.ask", { pane = 200, text = "bg", session_id = 4 }, hooks, function(ok)
		assert_true(ok, "ask reaches a background pane in scope")
	end)
	assert_eq(log.asked[1].pane, 200, "asked the background pane")

	rpc.dispatch(cx, "agents.ask", { pane = 102, text = "parked", session_id = 4 }, hooks, function(ok)
		assert_true(ok, "tabless parked pane trusts the caller's binding")
	end)

	rpc.dispatch(cx, "agents.read", { pane = 201, session_id = 4 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "read rejects another session's pane")
	end)
	rpc.dispatch(cx, "agents.read", { pane = 200, session_id = 4 }, hooks, function(ok, r)
		assert_true(ok and r.source == "screen", "read reaches a background pane in scope")
	end)

	rpc.dispatch(cx, "agents.interrupt", { pane = 201, session_id = 4 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "interrupt rejects another session's pane")
	end)
	assert_eq(#log.interrupted, 0, "no cross-session interrupt")
	rpc.dispatch(cx, "agents.interrupt", { pane = 200, session_id = 4 }, hooks, function(ok)
		assert_true(ok, "interrupt reaches a background pane in scope")
	end)

	rpc.dispatch(cx, "agents.stop", { pane = 201, session_id = 4 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "stop rejects another session's pane")
	end)
	assert_eq(#log.stopped, 0, "no cross-session stop")
	rpc.dispatch(cx, "agents.stop", { pane = 200, session_id = 4 }, hooks, function(ok)
		assert_true(ok, "stop reaches a background pane in scope")
	end)
	assert_eq(log.stopped[1], 200, "stopped the background pane")
end)

test("scoped boards and whiteboards hide other sessions and reject their panes", function()
	local cx, _log = make_mock_cx({ current_session = 4 })

	local all_boards: any
	rpc.dispatch(cx, "board.list", {}, hooks, function(ok, r)
		assert_true(ok, "unscoped board list ok")
		all_boards = r
	end)
	assert_eq(#all_boards.boards, 3, "legacy board list stays global")

	local scoped_boards: any
	rpc.dispatch(cx, "board.list", { session_id = 4 }, hooks, function(ok, r)
		assert_true(ok, "scoped board list ok")
		scoped_boards = r
	end)
	assert_eq(#scoped_boards.boards, 1, "scoped board list hides other sessions and unowned boards")
	assert_eq(scoped_boards.boards[1].path, "/repo/TODO.md", "keeps the in-scope board")

	rpc.dispatch(cx, "board.list", { session_id = 5 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "board list rejects a non-current scope")
	end)

	rpc.dispatch(cx, "board.read", { board = 201, session_id = 4 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "board read rejects another session's pane")
	end)
	rpc.dispatch(cx, "board.read", { board = 200, session_id = 4 }, hooks, function(ok, r)
		assert_true(ok and r.path == "/repo/TODO.md", "board read accepts an in-scope pane")
	end)
	rpc.dispatch(cx, "board.add", { board = 201, lane = "待办", text = "cross", session_id = 4 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "board mutation rejects another session's pane")
	end)

	rpc.dispatch(cx, "whiteboard.open", { session_id = 5 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "whiteboard open rejects a non-current scope")
	end)
	rpc.dispatch(cx, "whiteboard.read", { pane = 201, session_id = 4 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "whiteboard read rejects another session's pane")
	end)
	rpc.dispatch(cx, "whiteboard.read", { pane = 200, session_id = 4 }, hooks, function(ok, r)
		assert_true(ok and r.block == 300, "whiteboard read accepts an in-scope pane")
	end)
	rpc.dispatch(cx, "whiteboard.edit", { pane = 201, edits = { { op = "add" } }, session_id = 4 }, hooks, function(ok, err)
		assert_true(not ok and err.code == "SESSION_MISMATCH", "whiteboard edit rejects another session's pane")
	end)
	rpc.dispatch(cx, "whiteboard.edit", { pane = 200, edits = { { op = "add" } }, session_id = 4 }, hooks, function(ok, r)
		assert_true(ok and r.refs.a == "1", "whiteboard edit accepts an in-scope pane")
	end)
end)

test("agents.ask prefers TSP session:event(send) with sf, guards omp drafts/overlays/waiting_input, and protects non-TSP working panes", function()
	local function make_surface(sf_id: string, editor_props: { [string]: any }, layer: any?)
		return {
			surface = { id = sf_id, mode = "inline", role = "omp.session" },
			dock = {
				id = "dock",
				k = "col",
				c = {
					{
						id = "dock.composer",
						k = "col",
						c = {
							{ id = if sf_id == "acp" then "dock.composer.line.input" else "ed", k = "editor", p = editor_props },
						},
					},
				},
			},
			layer = layer or { id = "layer", k = "col" },
		}
	end

	-- 1. Working omp with empty draft uses TSP send with mandatory sf field, never cx.agents:ask.
	local cx1, log1 = make_mock_cx({
		agents = {
			{ pane = 101, command = nil :: any, cwd = "/repo", state = "working" },
			{ pane = 102, command = "tern acp agy" :: any, cwd = "/repo", state = "working" },
		},
		surfaces = {
			[101] = make_surface("s1", { sendable = true, readonly = false, text = "   " }, {
				id = "layer",
				k = "col",
				c = { { id = "t1", k = "toast", p = { text = "saved" } } }, -- non-blocking toast allowed
			}),
			[102] = make_surface("acp", { sendable = true, readonly = false, text = "human draft kept by acp" }),
		},
	})
	rpc.dispatch(cx1, "agents.ask", { pane = 101, text = "steer omp" }, hooks, function(ok, r)
		assert_true(ok and r.delivered == true and r.transport == "tsp_send", "working omp delivers via tsp_send")
	end)
	assert_eq(#log1.asked, 0, "omp TSP send bypasses cx.agents:ask")
	assert_eq(#log1.events, 1, "one TSP event emitted for omp")
	assert_eq(log1.events[1].pane, 101, "event pane")
	assert_eq(log1.events[1].ev.ev, "send", "event kind")
	assert_eq(log1.events[1].ev.sf, "s1", "mandatory sf surface id included")
	assert_eq(log1.events[1].ev.id, "ed", "editor id included")
	assert_eq(log1.events[1].ev.text, "steer omp", "event text")

	-- 2. Working tern acp delivers even when human has an unsent draft (tern acp preserves draft natively).
	rpc.dispatch(cx1, "agents.ask", { pane = 102, text = "queue acp" }, hooks, function(ok, r)
		assert_true(ok and r.delivered == true and r.transport == "tsp_send", "working acp delivers via tsp_send")
	end)
	assert_eq(#log1.events, 2, "second TSP event emitted for acp")
	assert_eq(log1.events[2].ev.sf, "acp", "acp surface id")
	assert_eq(log1.events[2].ev.id, "dock.composer.line.input", "acp editor id")

	-- 3. omp with non-empty human draft defers cleanly with COMPOSER_DRAFT.
	local cx_draft, log_draft = make_mock_cx({
		agents = { { pane = 101, command = nil, cwd = "/repo", state = "working" } },
		surfaces = { [101] = make_surface("s1", { sendable = true, text = "user still typing" }) },
	})
	rpc.dispatch(cx_draft, "agents.ask", { pane = 101, text = "wait for human" }, hooks, function(ok, err)
		assert_true(not ok and err.code == "COMPOSER_DRAFT", "omp defers when human draft is non-empty")
	end)
	assert_eq(#log_draft.events, 0, "no event sent when draft present")
	assert_eq(#log_draft.asked, 0, "no fallback ask when draft present")

	-- 4. waiting_input, active modal overlay, exited, and non-sendable composer are all guarded.
	local cx_guards, log_guards = make_mock_cx({
		agents = {
			{ pane = 101, command = "tern acp agy" :: any, cwd = "/repo", state = "waiting_input" },
			{ pane = 102, command = "tern acp agy" :: any, cwd = "/repo", state = "working" },
			{ pane = 103, command = nil :: any, cwd = "/repo", state = "working" },
			{ pane = 104, command = nil :: any, cwd = "/repo", state = "exited" },
		},
		surfaces = {
			[101] = make_surface("acp", { sendable = true, text = "" }),
			[102] = make_surface("acp", { sendable = true, text = "" }, {
				id = "layer",
				k = "col",
				c = { { id = "layer.permission", k = "overlay", p = {} } },
			}),
			[103] = make_surface("s1", { sendable = false, text = "" }),
		},
	})
	rpc.dispatch(cx_guards, "agents.ask", { pane = 101, text = "blocked perm" }, hooks, function(ok, err)
		assert_true(not ok and err.code == "WAITING_INPUT", "waiting_input blocks even when sendable=true")
	end)
	rpc.dispatch(cx_guards, "agents.ask", { pane = 102, text = "blocked overlay" }, hooks, function(ok, err)
		assert_true(not ok and err.code == "WAITING_INPUT", "active overlay in sf.layer blocks")
	end)
	rpc.dispatch(cx_guards, "agents.ask", { pane = 103, text = "booting" }, hooks, function(ok, err)
		assert_true(not ok and err.code == "NOT_READY", "sendable=false returns NOT_READY")
	end)
	rpc.dispatch(cx_guards, "agents.ask", { pane = 104, text = "dead" }, hooks, function(ok, err)
		assert_true(not ok and err.code == "AGENT_EXITED", "exited agent fails immediately")
	end)
	assert_eq(#log_guards.events, 0, "guards emitted zero events")
	assert_eq(#log_guards.asked, 0, "guards never fell back to cx.agents:ask")

	-- 5. Non-TSP raw PTY panes: refuse while working (NON_TSP_BUSY), fall back to cx.agents:ask when idle.
	local cx_pty, log_pty = make_mock_cx({
		surface_api = true,
		agents = {
			{ pane = 101, command = "codex", cwd = "/repo", state = "idle" },
			{ pane = 102, command = "codex", cwd = "/repo", state = "working" },
		},
	})
	rpc.dispatch(cx_pty, "agents.ask", { pane = 102, text = "busy pty" }, hooks, function(ok, err)
		assert_true(not ok and err.code == "NON_TSP_BUSY", "busy non-TSP pane refuses instead of wedging agents:ask")
	end)
	assert_eq(#log_pty.asked, 0, "never calls cx.agents:ask on busy non-TSP pane")
	rpc.dispatch(cx_pty, "agents.ask", { pane = 101, text = "idle pty" }, hooks, function(ok, r)
		assert_true(ok and r.delivered == true and r.transport == "agents_ask", "idle non-TSP pane uses cx.agents:ask")
	end)
	assert_eq(#log_pty.asked, 1, "idle non-TSP pane called cx.agents:ask")
	assert_eq(log_pty.asked[1].pane, 101, "idle non-TSP pane id")

	-- 6. Real Tern exposes cx.session as a Luau userdata (extern type), not a plain table.
	local cx_ud, log_ud = make_mock_cx({
		agents = { { pane = 102, command = "tern acp agy" :: any, cwd = "/repo", state = "working" } },
		surfaces = { [102] = make_surface("acp", { sendable = true, text = "" }) },
	})
	local raw_session = cx_ud.session
	local ud_session = newproxy(true)
	local mt = getmetatable(ud_session)
	mt.__index = raw_session
	cx_ud.session = ud_session
	assert_eq(type(cx_ud.session), "userdata", "mock session is genuine userdata")
	rpc.dispatch(cx_ud, "agents.ask", { pane = 102, text = "via userdata" }, hooks, function(ok, r)
		assert_true(ok and r.delivered == true and r.transport == "tsp_send", "userdata cx.session uses tsp_send")
	end)
	assert_eq(#log_ud.asked, 0, "userdata cx.session never falls back to cx.agents:ask")
	assert_eq(#log_ud.events, 1, "userdata cx.session emitted TSP event")
	assert_eq(log_ud.events[1].ev.sf, "acp", "userdata cx.session included sf")

	-- 7. Large `main` transcript overflows default 500-node budget: rooted dock/layer reads still succeed and still guard overlays.
	local cx_big, log_big = make_mock_cx({
		agents = {
			{ pane = 101, command = nil :: any, cwd = "/repo", state = "idle" },
			{ pane = 102, command = "tern acp agy" :: any, cwd = "/repo", state = "working" },
		},
		surfaces = {
			[101] = function(opts: any?): any
				if type(opts) == "table" and opts.root == "dock" then
					return { surface = { id = "s1", mode = "inline" }, dock = make_surface("s1", { sendable = true, text = "" }).dock }
				elseif type(opts) == "table" and opts.root == "layer" then
					return { surface = { id = "s1", mode = "inline" }, layer = { id = "layer", k = "col" } }
				end
				-- Unrooted read truncated inside `main`: both dock and layer omitted!
				return { surface = { id = "s1", mode = "inline" }, main = { id = "main", k = "col", more = 1200 }, more = 80 }
			end,
			[102] = function(opts: any?): any
				if type(opts) == "table" and opts.root == "dock" then
					return { surface = { id = "acp", mode = "inline" }, dock = make_surface("acp", { sendable = true, text = "" }).dock }
				elseif type(opts) == "table" and opts.root == "layer" then
					return {
						surface = { id = "acp", mode = "inline" },
						layer = { id = "layer", k = "col", c = { { id = "layer.perm", k = "overlay", p = {} } } },
					}
				end
				return { surface = { id = "acp", mode = "inline" }, main = { id = "main", k = "col", more = 900 }, more = 50 }
			end,
		},
	})
	rpc.dispatch(cx_big, "agents.ask", { pane = 101, text = "long chat message" }, hooks, function(ok, r)
		assert_true(ok and r.delivered == true and r.transport == "tsp_send", "rooted dock read bypasses 500-node main truncation")
	end)
	assert_eq(#log_big.events, 1, "delivered via rooted dock query")
	assert_eq(log_big.events[1].ev.id, "ed", "resolved editor id from rooted dock")
	rpc.dispatch(cx_big, "agents.ask", { pane = 102, text = "blocked behind big main" }, hooks, function(ok, err)
		assert_true(not ok and err.code == "WAITING_INPUT", "rooted layer read catches modal overlay even when main overflows 500 nodes")
	end)
	assert_eq(#log_big.events, 1, "overlay blocked second send")
end)

print(string.format("rpc_spec: %d passed, %d failed", passed, failed))
if failed > 0 then
	error("rpc_spec failed")
end
