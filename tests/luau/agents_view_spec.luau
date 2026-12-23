--!strict

local agents_view = require("../../lib/agents_view")
local util = require("../../lib/util")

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

local mock_ui = {
	span = function(t: string, s: string?)
		return { t = t, s = s }
	end,
	text = function(spans: any)
		return { k = "text", p = { spans = spans } }
	end,
	col = function(children: { any })
		return { k = "col", p = {}, c = children }
	end,
	row = function(children: { any })
		return { k = "row", p = {}, c = children }
	end,
	card = function(head: any, children: { any }, props: { [string]: any }?)
		local p: { [string]: any } = props or {}
		p.head = head
		return { k = "card", p = p, c = children }
	end,
	badge = function(t: string, tone: string)
		return { k = "badge", p = { text = t, tone = tone } }
	end,
	button = function(text: string?, props: { [string]: any }?)
		local p: { [string]: any } = props or {}
		p.text = text
		return { k = "button", p = p }
	end,
	kv = function(items: any)
		return { k = "kv", p = { items = items } }
	end,
	table = function(cols: any, rows: any, opts: any)
		return { k = "table", p = { cols = cols, rows = rows, opts = opts } }
	end,
	node = function(kind: string, props: { [string]: any }?, children: { any }?)
		return { k = kind, p = props or {}, c = children }
	end,
}

local function make_effects()
	local calls: { [string]: any } = {
		focused = {},
		composed = {},
		controlled = {},
		links = {},
		paused = {},
		refreshed = 0,
	}
	local effects: agents_view.AgentsEffects = {
		focus_agent = function(pane: number)
			table.insert(calls.focused, pane)
		end,
		compose_to = function(target)
			table.insert(calls.composed, target)
		end,
		control_agent = function(pane: number, action)
			table.insert(calls.controlled, { pane = pane, action = action })
		end,
		toggle_pause = function(next_paused: boolean)
			table.insert(calls.paused, next_paused)
		end,
		flush_queue = function() end,
		refresh = function()
			calls.refreshed += 1
		end,
		open_link = function(url: string)
			table.insert(calls.links, url)
		end,
		toast = function() end,
		render = function() end,
	}
	return effects, calls
end

local function sample_hub(): { [string]: any }
	local agents: { { [string]: any } } = {
		{
			pane = 101,
			alias = "omp-left",
			role = "track-a",
			cwd = "/Users/dev/projects/tern-intercom",
			program = "omp",
			model = "GPT-6.3 Astra",
			state = "idle",
			muted = false,
			queued_count = 0,
			unread_count = 0,
			last_message = "**Done** updating `chat_view.luau`",
		},
		{
			pane = 102,
			alias = "agy-right",
			role = "track-b",
			cwd = "/Users/dev/projects/tern-intercom",
			program = "tern",
			command = "tern acp agy",
			model = "Gemini 4 Neon",
			state = "waiting_input",
			muted = false,
			queued_count = 2,
			unread_count = 1,
			last_message = "Approval needed",
		},
	}
	return {
		settings = { auto_push_paused = false },
		counts = { agents_online = 2, queued_deliveries = 2 },
		agents = agents,
	}
end

local function find_node(node: any, predicate: (any) -> boolean): any
	if type(node) ~= "table" then
		return nil
	end
	if predicate(node) then
		return node
	end
	if type(node.c) == "table" then
		for _, child in ipairs(node.c) do
			local found = find_node(child, predicate)
			if found ~= nil then
				return found
			end
		end
	end
	return nil
end

local function spans_text(spans: any): string
	if type(spans) ~= "table" then
		return ""
	end
	local parts: { string } = {}
	for _, s in ipairs(spans) do
		if type(s) == "table" and type(s.t) == "string" then
			table.insert(parts, s.t)
		end
	end
	return table.concat(parts)
end

local function kv_map(card: any): { [string]: string }
	local out: { [string]: string } = {}
	local kv_node = find_node(card, function(n)
		return n.k == "kv"
	end)
	if kv_node and type(kv_node.p) == "table" and type(kv_node.p.items) == "table" then
		for _, item in ipairs(kv_node.p.items) do
			local k = spans_text(item[1])
			local v = spans_text(item[2])
			out[k] = v
		end
	end
	return out
end

local function find_kinds(node: any, out: { [string]: number })
	if type(node) ~= "table" then
		return
	end
	if type(node.k) == "string" then
		out[node.k] = (out[node.k] or 0) + 1
	end
	if type(node.c) == "table" then
		for _, child in ipairs(node.c) do
			find_kinds(child, out)
		end
	end
end

test("strip_markdown and truncate_middle produce clean UI strings", function()
	assert_eq(util.strip_markdown("## **Hello** `world` [link](https://x)"), "Hello world link", "strip_markdown")
	local mid = util.truncate_middle("/Users/dev/projects/tern-intercom", 20)
	assert_true(#mid <= 22, "truncate_middle bounded")
	assert_true(string.find(mid, "tern-intercom", 1, true) ~= nil or string.find(mid, "intercom", 1, true) ~= nil, "keeps tail")
end)

test("renders single-select table without permanent stats banner or duplicate board checklist", function()
	local st = agents_view.init(nil)
	local hub = sample_hub()
	local view = agents_view.render(mock_ui, st, hub, {
		connected = true,
		cols = 60,
		rows = 30,
		now_ms = 1797227000000,
	})
	local kinds: { [string]: number } = {}
	find_kinds(view.main, kinds)
	assert_eq(kinds.table, 1, "one single-select table")
	assert_true(kinds.stats == nil, "no permanent stats strip")
	assert_true(kinds.checklist == nil, "no duplicate board checklist")
	-- waiting_input rises to top and becomes default selection
	assert_eq(st.selected_pane, 102, "waiting_input agent sorted first")
	assert_eq(agents_view.title(st, hub), "Agents · 1 waiting", "title highlights waiting count")
end)

test("arrow navigation changes selection only and never triggers compose_to", function()
	local st = agents_view.init(nil)
	local hub = sample_hub()
	local effects, calls = make_effects()
	-- Initialize selection
	agents_view.render(mock_ui, st, hub, { connected = true, cols = 60, rows = 30, now_ms = 1 })
	assert_eq(st.selected_pane, 102, "starts on waiting agent 102")

	agents_view.on_key(st, { name = "j", ctrl = false, alt = false, shift = false, meta = false }, hub, effects)
	assert_eq(st.selected_pane, 101, "j moves to 101")
	assert_eq(#calls.composed, 0, "selection never changes chat target")

	-- Explicit 'm' hands target to Chat
	agents_view.on_key(st, { name = "m", ctrl = false, alt = false, shift = false, meta = false }, hub, effects)
	assert_eq(#calls.composed, 1, "explicit m composes to selected agent")
	assert_eq(calls.composed[1].target, "omp-left", "uses alias target")
	assert_eq(calls.composed[1].pane, 101, "carries stable pane")
end)

test("stop and interrupt require confirmation via confirm strip", function()
	local st = agents_view.init(nil)
	local hub = sample_hub()
	local effects, calls = make_effects()
	agents_view.render(mock_ui, st, hub, { connected = true, cols = 110, rows = 30, now_ms = 1 })

	agents_view.on_event(st, { ev = "action", act = "ask_stop" }, hub, effects)
	assert_true(st.confirm ~= nil, "confirm state opened")
	assert_eq(#calls.controlled, 0, "stop not fired before confirmation")

	-- Escape cancels safely
	agents_view.on_key(st, { name = "escape", ctrl = false, alt = false, shift = false, meta = false }, hub, effects)
	assert_eq(st.confirm, nil, "escape clears confirm")
	assert_eq(#calls.controlled, 0, "still not stopped")

	-- Confirm executes
	agents_view.on_event(st, { ev = "action", act = "ask_stop" }, hub, effects)
	agents_view.on_key(st, { name = "enter", ctrl = false, alt = false, shift = false, meta = false }, hub, effects)
	assert_eq(st.confirm, nil, "confirm cleared after execution")
	assert_eq(#calls.controlled, 1, "stop executed once confirmed")
	assert_eq(calls.controlled[1].action, "stop", "action is stop")
end)

test("renders parent-before-child tree with indentation, parked badge, and detail lineage", function()
	local agents: { { [string]: any } } = {
		-- Intentionally scrambled order: grandchild before child before root
		{ pane = 105, alias = "grandchild-1", state = "working", parent_pane = 103, parked = true, program = "tern", command = "tern acp agy" },
		{ pane = 104, alias = "worker-b", state = "idle", parent_pane = 101, parked = true, program = "omp" },
		{ pane = 103, alias = "worker-a", state = "working", parent_pane = 101, parked = true, program = "omp" },
		{ pane = 101, alias = "omp-left", state = "working", parent_pane = nil, parked = false, program = "omp" },
		{ pane = 106, alias = "orphan-worker", state = "idle", parent_pane = 999, parked = false, program = "omp" },
	}
	local hub: { [string]: any } = {
		settings = { auto_push_paused = false },
		counts = { agents_online = 5, queued_deliveries = 0 },
		agents = agents,
	}

	local st = agents_view.init(nil)
	local effects, calls = make_effects()
	local view = agents_view.render(mock_ui, st, hub, { connected = true, cols = 110, rows = 30, now_ms = 1 })

	local tbl = find_node(view.main, function(n)
		return n.k == "table"
	end)
	assert_true(tbl ~= nil, "preserves single-select table")
	local rows = tbl.p.rows
	assert_eq(#rows, 5, "all 5 agents rendered")

	-- DFS parent-before-child order: 101 -> 103 -> 105 -> 104 -> 106 (orphan at root)
	assert_eq(rows[1].id, "101", "root parent first")
	assert_eq(rows[2].id, "103", "working child second")
	assert_eq(rows[3].id, "105", "grandchild under worker-a third")
	assert_eq(rows[4].id, "104", "sibling child fourth")
	assert_eq(rows[5].id, "106", "orphan root fifth")

	assert_eq(spans_text(rows[1].cells[1]), "omp-left", "root has no prefix")
	assert_eq(spans_text(rows[2].cells[1]), "├─ worker-a  parked", "first child gets branch prefix + parked")
	assert_eq(spans_text(rows[3].cells[1]), "│  └─ grandchild-1  parked", "grandchild keeps ancestor pipe")
	assert_eq(spans_text(rows[4].cells[1]), "└─ worker-b  parked", "last child gets corner prefix")
	assert_eq(spans_text(rows[5].cells[1]), "orphan-worker", "orphan rendered at root level")

	-- Detail card for root 101 shows Parent=Root, Children=2 · worker-a, worker-b, Placement=Visible
	local root_card = find_node(view.main, function(n)
		return n.k == "card" and n.p.key == "detail_card"
	end)
	local root_kv = kv_map(root_card)
	assert_eq(root_kv["Parent"], "Root", "root parent label")
	assert_eq(root_kv["Children"], "2 · worker-a, worker-b", "root lists direct children")
	assert_eq(root_kv["Placement"], "Visible", "root placement visible")

	-- Navigate down to parked child 103 and inspect detail card + Enter unpark/focus
	agents_view.on_key(st, { name = "j", ctrl = false, alt = false, shift = false, meta = false }, hub, effects)
	assert_eq(st.selected_pane, 103, "j selects child 103 in tree order")
	local view_child = agents_view.render(mock_ui, st, hub, { connected = true, cols = 110, rows = 30, now_ms = 2 })
	local child_card = find_node(view_child.main, function(n)
		return n.k == "card" and n.p.key == "detail_card"
	end)
	local child_kv = kv_map(child_card)
	assert_eq(child_kv["Parent"], "omp-left", "child shows parent display name")
	assert_eq(child_kv["Children"], "1 · grandchild-1", "child shows its own child")
	assert_true(string.find(child_kv["Placement"], "Parked", 1, true) ~= nil, "child placement reports Parked")

	local focus_btn = find_node(child_card, function(n)
		return n.k == "button" and n.p.key == "act_focus"
	end)
	assert_eq(focus_btn.p.text, "Unpark & Focus", "parked child focus button hints native unpark")

	agents_view.on_key(st, { name = "enter", ctrl = false, alt = false, shift = false, meta = false }, hub, effects)
	assert_eq(#calls.focused, 1, "enter focuses parked child to natively unpark")
	assert_eq(calls.focused[1], 103, "focused pane 103")
	assert_eq(#calls.composed, 0, "focus does not alter chat target")

	-- Jump to last row (orphan 106) with Shift+g and verify offline parent reference
	agents_view.on_key(st, { name = "g", ctrl = false, alt = false, shift = true, meta = false }, hub, effects)
	assert_eq(st.selected_pane, 106, "Shift+g jumps to last tree row")
	local view_orphan = agents_view.render(mock_ui, st, hub, { connected = true, cols = 110, rows = 30, now_ms = 3 })
	local orphan_card = find_node(view_orphan.main, function(n)
		return n.k == "card" and n.p.key == "detail_card"
	end)
	local orphan_kv = kv_map(orphan_card)
	assert_true(string.find(orphan_kv["Parent"], "closed", 1, true) ~= nil, "orphan shows closed parent reference")
	assert_eq(orphan_kv["Children"], "None", "leaf has no children")
end)

test("tree builder safely handles cycles and self-parents without infinite loops", function()
	local hub: { [string]: any } = {
		agents = {
			{ pane = 201, alias = "alpha", state = "working", parent_pane = 202 },
			{ pane = 202, alias = "beta", state = "idle", parent_pane = 201 },
			{ pane = 203, alias = "selfie", state = "idle", parent_pane = 203 },
		},
	}
	local tree = agents_view.build_tree(hub)
	assert_eq(#tree, 3, "every agent appears exactly once despite cycles")
	local seen: { [number]: boolean } = {}
	for _, entry in ipairs(tree) do
		assert_true(not seen[entry.agent.pane], "no duplicate pane in tree")
		seen[entry.agent.pane] = true
	end
	assert_true(seen[201] and seen[202] and seen[203], "all three panes present")
end)

test("reconcile clears selection and confirmation that left the scoped roster", function()
	local st = agents_view.init({ selected_pane = 102, show_detail = true })
	local hub = sample_hub()
	agents_view.render(mock_ui, st, hub, { connected = true, cols = 60, rows = 30, now_ms = 1 })
	assert_eq(st.selected_pane, 102, "starts on waiting agent")
	st.confirm = { action = "stop", pane = 102, label = "agy-right" }

	local next_hub: { [string]: any } = { agents = { { pane = 101, alias = "omp-left", state = "idle" } } }
	agents_view.reconcile(st, next_hub, {})
	assert_eq(st.selected_pane, nil, "selection left with the agent")
	assert_eq(st.confirm, nil, "confirmation left with the agent")

	local next = agents_view.init({ selected_pane = 101 })
	next.confirm = { action = "interrupt", pane = 101, label = "omp-left" }
	agents_view.reconcile(next, next_hub, { session_changed = true })
	assert_eq(next.selected_pane, nil, "session change clears selection")
	assert_eq(next.confirm, nil, "session change clears confirmation")

	local unbound = agents_view.init({ selected_pane = 101 })
	unbound.confirm = { action = "stop", pane = 101, label = "omp-left" }
	agents_view.reconcile(unbound, nil, nil)
	assert_eq(unbound.confirm, nil, "unbound snapshot clears pending action")
end)

test("cross-session all_agents toggle shows agents from other sessions with session tag", function()
	local st = agents_view.init(nil)
	local multi_hub: { [string]: any } = {
		session_id = 1,
		settings = { auto_push_paused = false },
		counts = { queued_deliveries = 0 },
		agents = {
			{ pane = 101, session_id = 1, session_name = "proj-a", alias = "alpha", state = "idle" },
		},
		all_agents = {
			{ pane = 101, session_id = 1, session_name = "proj-a", alias = "alpha", state = "idle" },
			{ pane = 202, session_id = 2, session_name = "proj-b", alias = "beta", state = "waiting_input" },
		},
	}
	assert_eq(#agents_view.build_tree(multi_hub, false), 1, "default shows current session only")
	agents_view.on_event(st, { ev = "action", act = "toggle_all_sessions" }, multi_hub, {
		focus_agent = function() end,
		compose_to = function() end,
		control_agent = function() end,
		toggle_pause = function() end,
		flush_queue = function() end,
		refresh = function() end,
		open_link = function() end,
		toast = function() end,
		render = function() end,
	})
	assert_true(st.show_all_sessions == true, "toggle enables cross-session view")
	assert_eq(#agents_view.build_tree(multi_hub, st.show_all_sessions), 2, "all-sessions tree includes other session agent")
end)

print(string.format("agents_view_spec: %d passed, %d failed", passed, failed))
if failed > 0 then
	error("agents_view_spec failed")
end
