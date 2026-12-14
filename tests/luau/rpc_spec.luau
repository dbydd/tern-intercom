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
}

local function make_mock_cx(opts: MockCxOpts?)
	local cfg: MockCxOpts = opts or {}
	local log: { [string]: any } = {
		asked = {},
		toasts = {},
		focused = {},
		started = {},
		stopped = {},
		parked = {},
		unparked = {},
	}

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
				return { { id = 4, name = "Default", current = true, locked = false, tabs = { 10 } } }
			end,
			focused = function(): number?
				if cfg.focused_pane ~= nil then
					return cfg.focused_pane
				end
				return 101
			end,
			pane = function(_self: any, pane: number): { [string]: any }?
				if pane == 101 then
					return { pane = 101, title = "OMP", cwd = "/repo", program = "omp", tab = 10, focused = true, parked = false }
				elseif pane == 102 then
					return { pane = 102, title = "Agy", cwd = "/repo", program = "tern", tab = nil, focused = false, parked = true }
				end
				return nil
			end,
			read = function(_self: any, pane: number, _opts: any)
				return "screen text for pane " .. tostring(pane)
			end,
		},
		agents = {
			list = function(): { { [string]: any } }
				local list: { { [string]: any } } = {
					{ pane = 101, command = nil, model = "Gemini 4 Neon", cwd = "/repo", state = "idle", last_message = "Hi from omp" },
					{ pane = 102, command = "tern acp agy", model = "Gemini 4 Neon", cwd = "/repo", state = "working", last_message = "Hi from agy" },
				}
				return list
			end,
			start = function(_self: any, opts: any)
				table.insert(log.started, opts)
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
			interrupt = function() end,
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
				return immediate_awaitable({ { path = "/repo/TODO.md", pane = 200, open = true } }, nil, cx)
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

print(string.format("rpc_spec: %d passed, %d failed", passed, failed))
if failed > 0 then
	error("rpc_spec failed")
end
