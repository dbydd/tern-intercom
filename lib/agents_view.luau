--!strict
-- Pure Luau Geist-sans view + interaction controller for `tern-intercom.agents`.
-- Follows Tern's `guides/design`:
--   * No permanent stats banner, no checkboxes, no card wrapping tables.
--   * Single-select table with responsive column priorities (alias, status dot+text, queue; wide adds runtime & model).
--   * Arrow/j/k selection NEVER changes Chat's recipient; only explicit `Message` (`m` / button) hands target to Chat.
--   * On-demand detail card (toggle `d`), highlighting "Go handle" when `waiting_input`.
--   * Destructive actions (`Interrupt` / `Stop`) require confirmation via an error-toned confirm strip in `dock`.
--   * Native Board & Whiteboard remain clean launch links only (zero duplicate summary cards).

local util = require("./util")
local i18n = require("./i18n")

export type AgentsEffects = {
	focus_agent: (pane: number) -> (),
	compose_to: (target: { target: number | string, pane: number?, label: string? }) -> (),
	control_agent: (pane: number, action: "mute" | "unmute" | "interrupt" | "stop") -> (),
	toggle_pause: (next_paused: boolean) -> (),
	flush_queue: () -> (),
	refresh: () -> (),
	open_link: (url: string) -> (),
	toast: (level: util.ToastKind, text: string, sub: string?) -> (),
	render: () -> (),
}

export type ConfirmState = {
	action: "interrupt" | "stop",
	pane: number,
	label: string,
}

export type AgentsState = {
	selected_pane: number?,
	show_detail: boolean,
	detail_touched: boolean,
	show_all_sessions: boolean,
	confirm: ConfirmState?,
	-- Host-owned scope mirror; never persisted by `save`.
	hub: { [string]: any }?, session_id: number?, history_revision: number?,
}

export type ScopeChange = {
	session_changed: boolean?,
	history_changed: boolean?,
	initial: boolean?,
}

export type RenderOpts = {
	connected: boolean,
	connection_note: string?,
	cols: number,
	rows: number,
	now_ms: number,
}

export type AgentTreeEntry = {
	agent: { [string]: any },
	depth: number,
	prefix: string,
	parent: { [string]: any }?,
	parent_pane: number?,
	children: { { [string]: any } },
}

local WIDE_COLS = 96
local MAX_TREE_INDENT_DEPTH = 4

local M = {}

function M.init(saved: any?): AgentsState
	local selected_pane: number? = nil
	local show_detail = false
	local detail_touched = false
	local show_all_sessions = false
	if type(saved) == "table" then
		if type(saved.selected_pane) == "number" then
			selected_pane = saved.selected_pane
		end
		if type(saved.show_detail) == "boolean" then
			show_detail = saved.show_detail
			detail_touched = true
		end
		if type(saved.show_all_sessions) == "boolean" then
			show_all_sessions = saved.show_all_sessions
		end
	end
	return {
		selected_pane = selected_pane,
		show_detail = show_detail,
		detail_touched = detail_touched,
		show_all_sessions = show_all_sessions,
		confirm = nil,
	}
end

function M.save(state: AgentsState): { [string]: any }
	return {
		selected_pane = state.selected_pane,
		show_detail = state.show_detail,
		show_all_sessions = state.show_all_sessions,
	}
end

--- Clears selection and confirmation state that no longer belongs to the scoped snapshot.
function M.reconcile(state: AgentsState, hub: { [string]: any }?, change: ScopeChange?)
	if type(hub) ~= "table" or type(hub.agents) ~= "table" then
		state.confirm = nil
		return
	end
	local source = if state.show_all_sessions and type(hub.all_agents) == "table" then hub.all_agents else hub.agents
	local panes: { [number]: boolean } = {}
	for _, a in ipairs(source) do
		if type(a) == "table" and type(a.pane) == "number" then panes[a.pane] = true end
	end
	if state.confirm ~= nil and not panes[state.confirm.pane] then state.confirm = nil end
	if state.selected_pane ~= nil and not panes[state.selected_pane] then
		state.selected_pane = nil
		state.confirm = nil
	end
	if change ~= nil and change.session_changed == true and not state.show_all_sessions then
		state.selected_pane = nil
		state.confirm = nil
	end
end

local STATE_RANK: { [string]: number } = {
	waiting_input = 1,
	working = 2,
	idle = 3,
	exited = 4,
}

local function compare_agents(a: { [string]: any }, b: { [string]: any }): boolean
	local ra = STATE_RANK[tostring(a.state or "idle")] or 3
	local rb = STATE_RANK[tostring(b.state or "idle")] or 3
	if ra ~= rb then
		return ra < rb
	end
	local na = string.lower(util.agent_display_name(a))
	local nb = string.lower(util.agent_display_name(b))
	if na ~= nb then
		return na < nb
	end
	return (a.pane :: number) < (b.pane :: number)
end

local function make_tree_prefix(ancestors_have_more: { boolean }, is_last: boolean): string
	local parts: { string } = {}
	local shown = math.min(#ancestors_have_more, MAX_TREE_INDENT_DEPTH - 1)
	for i = 1, shown do
		table.insert(parts, if ancestors_have_more[i] then "│  " else "   ")
	end
	if #ancestors_have_more >= MAX_TREE_INDENT_DEPTH then
		table.insert(parts, "… ")
	end
	table.insert(parts, if is_last then "└─ " else "├─ ")
	return table.concat(parts)
end

--- Build a parent-before-child DFS roster with indentation prefixes and safe cycle/orphan handling.
function M.build_tree(hub: { [string]: any }?, show_all_sessions: boolean?): { AgentTreeEntry }
	if type(hub) ~= "table" then
		return {}
	end
	local source = if show_all_sessions == true and type(hub.all_agents) == "table"
		then hub.all_agents
		else hub.agents
	if type(source) ~= "table" then
		return {}
	end

	local all_agents: { { [string]: any } } = {}
	local by_pane: { [number]: { [string]: any } } = {}
	for _, a in ipairs(source) do
		if type(a) == "table" and type(a.pane) == "number" and by_pane[a.pane] == nil then
			by_pane[a.pane] = a
			table.insert(all_agents, a)
		end
	end

	local children_map: { [number]: { { [string]: any } } } = {}
	local roots: { { [string]: any } } = {}

	for _, a in ipairs(all_agents) do
		local pane = a.pane :: number
		local raw_parent: number? = if type(a.parent_pane) == "number" and a.parent_pane ~= pane
			then a.parent_pane
			else nil
		if raw_parent ~= nil and by_pane[raw_parent] ~= nil then
			local bucket = children_map[raw_parent]
			if bucket == nil then
				bucket = {}
				children_map[raw_parent] = bucket
			end
			table.insert(bucket, a)
		else
			table.insert(roots, a)
		end
	end

	table.sort(roots, compare_agents)
	for _, bucket in pairs(children_map) do
		table.sort(bucket, compare_agents)
	end

	local out: { AgentTreeEntry } = {}
	local visited: { [number]: boolean } = {}

	local function visit(
		agent: { [string]: any },
		depth: number,
		prefix: string,
		ancestors_have_more: { boolean }
	)
		local pane = agent.pane :: number
		if visited[pane] then
			return
		end
		visited[pane] = true

		local raw_parent: number? = if type(agent.parent_pane) == "number" and agent.parent_pane ~= pane
			then agent.parent_pane
			else nil
		local live_parent = if raw_parent ~= nil then by_pane[raw_parent] else nil
		local kids = children_map[pane] or {}

		local unvisited_kids: { { [string]: any } } = {}
		for _, child in ipairs(kids) do
			if not visited[child.pane :: number] then
				table.insert(unvisited_kids, child)
			end
		end

		table.insert(out, {
			agent = agent,
			depth = depth,
			prefix = prefix,
			parent = live_parent,
			parent_pane = raw_parent,
			children = kids,
		})

		for idx, child in ipairs(unvisited_kids) do
			local is_last = (idx == #unvisited_kids)
			local child_prefix = make_tree_prefix(ancestors_have_more, is_last)
			local next_ancestors: { boolean } = {}
			for _, flag in ipairs(ancestors_have_more) do
				table.insert(next_ancestors, flag)
			end
			table.insert(next_ancestors, not is_last)
			visit(child, depth + 1, child_prefix, next_ancestors)
		end
	end

	for _, root in ipairs(roots) do
		visit(root, 0, "", {})
	end

	-- Break any disconnected cycles cleanly so every agent appears exactly once.
	local remaining: { { [string]: any } } = {}
	for _, a in ipairs(all_agents) do
		if not visited[a.pane :: number] then
			table.insert(remaining, a)
		end
	end
	if #remaining > 0 then
		table.sort(remaining, compare_agents)
		for _, a in ipairs(remaining) do
			if not visited[a.pane :: number] then
				visit(a, 0, "", {})
			end
		end
	end

	return out
end

local function resolve_selected(state: AgentsState, entries: { AgentTreeEntry }): (AgentTreeEntry?, number)
	if #entries == 0 then
		state.selected_pane = nil
		return nil, 0
	end
	if state.selected_pane ~= nil then
		for idx, entry in ipairs(entries) do
			if entry.agent.pane == state.selected_pane then
				return entry, idx
			end
		end
	end
	-- Prefer the first waiting_input agent (root or child), otherwise the first entry.
	for idx, entry in ipairs(entries) do
		if entry.agent.state == "waiting_input" then
			state.selected_pane = entry.agent.pane
			return entry, idx
		end
	end
	state.selected_pane = entries[1].agent.pane
	return entries[1], 1
end

local function state_visual(agent_state: string?): (string, string)
	local key = i18n.state_key(agent_state)
	local tone = if key == "waiting_input"
		then "pending"
		elseif key == "working" then "accent"
		elseif key == "exited" then "error"
		else "muted"
	return tone, i18n.t(
		"state.label",
		{ state = key },
		"{state, select, waiting_input {Needs input} working {Working} idle {Idle} exited {Exited} other {Idle}}"
	)
end

local function short_model(model: any): string
	if type(model) ~= "string" or model == "" then
		return "—"
	end
	local tail = string.match(model, "([^/]+)$")
	return tail or model
end

local function target_of(agent: { [string]: any }): { target: number | string, pane: number?, label: string? }
	local pane = agent.pane :: number
	local alias = if type(agent.alias) == "string" and agent.alias ~= "" then agent.alias else nil
	return {
		target = alias or pane,
		pane = pane,
		label = util.agent_display_name(agent),
	}
end

function M.title(state: AgentsState, hub: { [string]: any }?): string
	local entries = M.build_tree(hub, state.show_all_sessions)
	local waiting = 0
	for _, entry in ipairs(entries) do
		if entry.agent.state == "waiting_input" then
			waiting += 1
		end
	end
	if waiting > 0 then
		return i18n.t("agents.heading_waiting", { count = i18n.number(waiting) }, "Agents · {count} waiting")
	end
	return i18n.t("common.agents", nil, "Agents")
end

local function build_head(ui: any, state: AgentsState, hub: { [string]: any }?, entries: { AgentTreeEntry }, opts: RenderOpts): any
	local settings = if type(hub) == "table" and type(hub.settings) == "table" then hub.settings else {}
	local counts = if type(hub) == "table" and type(hub.counts) == "table" then hub.counts else {}
	local paused = settings.auto_push_paused == true
	local queued = if type(counts.queued_deliveries) == "number" then counts.queued_deliveries else 0
	local working = 0
	local waiting = 0
	local parked = 0
	for _, entry in ipairs(entries) do
		local a = entry.agent
		if a.state == "working" then
			working += 1
		elseif a.state == "waiting_input" then
			waiting += 1
		end
		if a.parked == true then
			parked += 1
		end
	end

	local meta_parts: { string } = {
		i18n.t("agents.meta_labels.online", { count = i18n.number(#entries) }, "{count} online"),
	}
	if working > 0 then
		table.insert(meta_parts, i18n.t("agents.meta_labels.working", { count = i18n.number(working) }, "{count} working"))
	end
	if waiting > 0 then
		table.insert(meta_parts, i18n.t("agents.meta_labels.waiting", { count = i18n.number(waiting) }, "{count} waiting"))
	end
	if parked > 0 then
		table.insert(meta_parts, i18n.t("agents.meta_labels.parked", { count = i18n.number(parked) }, "{count} parked"))
	end
	if queued > 0 then
		table.insert(meta_parts, i18n.t("agents.meta_labels.queued", { count = i18n.number(queued) }, "{count} queued"))
	end

	local right: { any } = {}
	if not opts.connected then
		table.insert(right, ui.badge(i18n.t("common.offline", nil, "Offline"), "error"))
	elseif paused then
		table.insert(right, ui.badge(i18n.t("common.push_paused", nil, "Push paused"), "warning"))
	end

	table.insert(right, ui.button(if #entries > 0 then i18n.t("agents.spawn_child", nil, "Spawn child…") else i18n.t("agents.spawn", nil, "Spawn…"), {
		key = "spawn",
		icon = "plus",
		keys = { "n" },
		actions = { click = "spawn" },
	}))
	table.insert(right, ui.button(if paused then i18n.t("common.resume", nil, "Resume") else i18n.t("common.pause", nil, "Pause"), {
		key = "pause",
		icon = if paused then "play" else "pause",
		variant = "quiet",
		on = paused,
		keys = { "p" },
		actions = { click = "toggle_pause" },
	}))
	local has_other_sessions = type(hub) == "table"
		and type(hub.all_agents) == "table"
		and type(hub.agents) == "table"
		and #hub.all_agents > #hub.agents
	if has_other_sessions or state.show_all_sessions then
		local total_all = if type(hub) == "table" and type(hub.all_agents) == "table" then #hub.all_agents else #entries
		table.insert(right, ui.button(
			i18n.t("agents.all_sessions", { count = i18n.number(total_all) }, "All ({count})"),
			{
				key = "toggle_all_sessions",
				icon = "users",
				variant = "quiet",
				on = state.show_all_sessions,
				title = i18n.t("agents.all_sessions_title", nil, "Show live agents across all Tern sessions (a)"),
				actions = { click = "toggle_all_sessions" },
			}
		))
	end
	table.insert(right, ui.button(i18n.t("common.chat", nil, "Chat"), {
		key = "open_chat",
		icon = "message",
		variant = "quiet",
		actions = { click = "open_chat" },
	}))
	table.insert(right, ui.button(nil, {
		key = "refresh",
		icon = "repeat",
		variant = "quiet",
		title = i18n.t("agents.refresh_title", nil, "Refresh agents (r)"),
		actions = { click = "refresh" },
	}))

	return ui.node("row", { key = "head", justify = "between", align = "center", gap = "sm" }, {
		ui.text({
			ui.span(i18n.t("common.agents", nil, "Agents"), "title"),
			ui.span("  " .. table.concat(meta_parts, " · "), "muted"),
		}),
		ui.node("row", { key = "head_end", gap = "xs", align = "center" }, right),
	})
end

local function build_table(ui: any, state: AgentsState, hub: { [string]: any }?, entries: { AgentTreeEntry }): any
	local cols: { { [string]: any } } = {
		{ id = "name", head = i18n.t("agents.table_agent", nil, "Agent"), grow = 1, priority = 10, truncate = "end" },
		{ id = "status", head = i18n.t("common.status", nil, "Status"), priority = 9 },
		{ id = "queue", head = i18n.t("agents.table_pending", nil, "Pending"), align = "end", mono = true, priority = 8 },
		{ id = "kind", head = i18n.t("common.runtime", nil, "Runtime"), priority = 4, truncate = "end" },
		{ id = "model", head = i18n.t("agents.table_model", nil, "Model"), priority = 2, truncate = "end" },
	}

	local rows: { any } = {}
	for _, entry in ipairs(entries) do
		local a = entry.agent
		local pane_id = tostring(a.pane)
		local name = util.agent_display_name(a)
		local role = if type(a.role) == "string" and a.role ~= "" then a.role else nil
		local name_spans: { any } = {}
		if entry.prefix ~= "" then
			table.insert(name_spans, ui.span(entry.prefix, "dim"))
		end
		local name_tone: string? = if a.state == "waiting_input"
			then "pending"
			elseif entry.depth == 0 then "strong"
			else nil
		table.insert(name_spans, ui.span(name, name_tone))
		if role then
			table.insert(name_spans, ui.span("  " .. role, "muted"))
		end
		if state.show_all_sessions and type(hub) == "table" and a.session_id ~= hub.session_id then
			local sname = if type(a.session_name) == "string" and a.session_name ~= ""
				then a.session_name
				elseif type(a.session_id) == "number" then ("S" .. tostring(a.session_id))
				else nil
			if sname ~= nil then
				table.insert(name_spans, ui.span("  [" .. sname .. "]", "dim"))
			end
		end
		if a.parked == true then
			table.insert(name_spans, ui.span("  " .. i18n.t("common.parked", nil, "parked"), "dim"))
		end
		if a.muted == true then
			table.insert(name_spans, ui.span("  " .. i18n.t("common.muted", nil, "muted"), "dim"))
		end

		local dot_tone, status_label = state_visual(a.state)
		local queued = if type(a.queued_count) == "number" then a.queued_count else 0
		local unread = if type(a.unread_count) == "number" then a.unread_count else 0
		local queue_cell: any
		if queued > 0 then
			queue_cell = { ui.span(i18n.t("agents.queue_queued", { count = i18n.number(queued) }, "{count}q"), "warning") }
		elseif unread > 0 then
			queue_cell = { ui.span(i18n.number(unread), "info") }
		else
			queue_cell = { ui.span("—", "dim") }
		end

		table.insert(rows, {
			id = pane_id,
			cells = {
				name_spans,
				{
					text = { ui.span(status_label, if dot_tone == "muted" then "muted" else dot_tone) },
					dot = dot_tone,
				},
				queue_cell,
				{ ui.span(util.agent_kind_label(a), "muted") },
				{ ui.span(short_model(a.model), "muted") },
			},
		})
	end

	return ui.table(cols, rows, {
		key = "roster",
		selectable = true,
		selected = if state.selected_pane ~= nil then tostring(state.selected_pane) else nil,
	})
end

local function format_children_summary(children: { { [string]: any } }): string
	local names: { string } = {}
	local limit = math.min(#children, 3)
	for i = 1, limit do
		table.insert(names, util.agent_display_name(children[i]))
	end
	local suffix = if #children > limit
		then i18n.t("agents.children_more", { count = i18n.number(#children - limit) }, " +{count}")
		else ""
	return i18n.t("agents.children_summary", {
		count = i18n.number(#children),
		names = table.concat(names, ", "),
	}, "{count} · {names}") .. suffix
end

local function build_detail_card(ui: any, entry: AgentTreeEntry, is_wide: boolean): any
	local agent = entry.agent
	local name = util.agent_display_name(agent)
	local kind = util.agent_kind_label(agent)
	local model = short_model(agent.model)
	local state_str = tostring(agent.state or "idle")
	local dot_tone, status_label = state_visual(state_str)
	local is_waiting = (state_str == "waiting_input")
	local is_parked = (agent.parked == true)

	local primary_btn = if is_waiting
		then ui.button(i18n.t("agents.go_handle", nil, "Go handle"), {
			id = "detail_primary",
			key = "detail_primary",
			icon = "bell",
			size = "sm",
			variant = "primary",
			title = if is_parked then i18n.t("agents.go_handle_parked_title", nil, "Unpark and focus this agent") else nil,
			keys = { "enter" },
			actions = { click = "focus_selected" },
		})
		else ui.button(i18n.t("common.message", nil, "Message"), {
			id = "detail_primary",
			key = "detail_primary",
			icon = "send",
			size = "sm",
			variant = "primary",
			keys = { "m" },
			actions = { click = "compose_selected" },
		})

	local parent_span: any
	if entry.parent ~= nil then
		parent_span = ui.span(util.agent_display_name(entry.parent))
	elseif entry.parent_pane ~= nil then
		parent_span = ui.span(i18n.t("agents.parent_closed", { pane = util.short_pane_id(entry.parent_pane) }, "{pane} (closed)"), "muted")
	else
		parent_span = ui.span(i18n.t("common.root", nil, "Root"), "dim")
	end

	local children_span: any
	if #entry.children > 0 then
		children_span = ui.span(format_children_summary(entry.children))
	else
		children_span = ui.span(i18n.t("common.none", nil, "None"), "dim")
	end

	local placement_span = if is_parked
		then ui.span(i18n.t("agents.placement_parked", nil, "Parked (Focus unparks)"), "info")
		else ui.span(i18n.t("agents.placement_visible", nil, "Visible"), "muted")

	local kv_items: { { any } } = {
		{ { ui.span(i18n.t("common.status", nil, "Status"), "muted") }, { ui.span(status_label, dot_tone) } },
		{ { ui.span(i18n.t("agents.detail.placement", nil, "Placement"), "muted") }, { placement_span } },
		{ { ui.span(i18n.t("agents.detail.parent", nil, "Parent"), "muted") }, { parent_span } },
		{ { ui.span(i18n.t("agents.detail.children", nil, "Children"), "muted") }, { children_span } },
		{ { ui.span(i18n.t("common.runtime", nil, "Runtime"), "muted") }, { ui.span(kind, "mono") } },
	}
	if type(agent.role) == "string" and agent.role ~= "" then
		table.insert(kv_items, { { ui.span(i18n.t("agents.detail.role", nil, "Role"), "muted") }, { ui.span(agent.role) } })
	end
	if type(agent.cwd) == "string" and agent.cwd ~= "" then
		table.insert(kv_items, {
			{ ui.span(i18n.t("agents.detail.directory", nil, "Directory"), "muted") },
			{ ui.span(util.truncate_middle(agent.cwd, 42), "path") },
		})
	end
	local queued = if type(agent.queued_count) == "number" then agent.queued_count else 0
	local unread = if type(agent.unread_count) == "number" then agent.unread_count else 0
	table.insert(kv_items, {
		{ ui.span(i18n.t("agents.detail.queue", nil, "Queue"), "muted") },
		{
			ui.span(
				i18n.t(
					"agents.queue_value",
					{ queued = queued, unread = unread },
					"{queued, plural, one {# queued} other {# queued}} · {unread, plural, one {# unread} other {# unread}}"
				),
				"mono"
			),
		},
	})
	table.insert(kv_items, {
		{ ui.span(i18n.t("agents.detail.pane", nil, "Pane"), "muted") },
		{ ui.span(tostring(agent.pane), "mono") },
	})

	local snippet = util.strip_markdown(agent.last_message, 140)
	if snippet ~= "" then
		table.insert(kv_items, {
			{ ui.span(i18n.t("agents.detail.latest", nil, "Latest"), "muted") },
			{ ui.span(snippet, "muted") },
		})
	end

	local is_external = (agent.origin == "mcp_external")
	local secondary_actions: { any } = {}
	if is_waiting then
		table.insert(secondary_actions, ui.button(i18n.t("common.message", nil, "Message"), {
			key = "act_msg",
			icon = "send",
			size = "sm",
			keys = { "m" },
			actions = { click = "compose_selected" },
		}))
	elseif not is_external then
		table.insert(
			secondary_actions,
			ui.button(
				if is_parked then i18n.t("agents.unpark_focus", nil, "Unpark & Focus") else i18n.t("common.focus", nil, "Focus"),
				{
					key = "act_focus",
					icon = "eye",
					size = "sm",
					keys = { "enter" },
					actions = { click = "focus_selected" },
				}
			)
		)
	end
	table.insert(secondary_actions, ui.button(i18n.t("agents.alias", nil, "Alias…"), {
		key = "act_alias",
		icon = "tag",
		size = "sm",
		variant = "quiet",
		actions = { click = "alias_selected" },
	}))
	table.insert(
		secondary_actions,
		ui.button(
			if agent.muted == true then i18n.t("common.unmute", nil, "Unmute") else i18n.t("common.mute", nil, "Mute"),
			{
				key = "act_mute",
				icon = if agent.muted == true then "bell" else "eye-off",
				size = "sm",
				variant = "quiet",
				on = agent.muted == true,
				actions = { click = "toggle_mute_selected" },
			}
		)
	)
	if not is_external then
		table.insert(secondary_actions, ui.button(i18n.t("common.interrupt", nil, "Interrupt"), {
			key = "act_interrupt",
			icon = "pause",
			size = "sm",
			variant = "quiet",
			actions = { click = "ask_interrupt" },
		}))
	end
	if not is_external or agent.origin == "mcp_external" then
		table.insert(secondary_actions, ui.button(i18n.t("common.stop", nil, "Stop"), {
			key = "act_stop",
			icon = "stop",
			size = "sm",
			variant = "quiet",
			actions = { click = "ask_stop" },
		}))
	end

	local body: { any } = {
		primary_btn,
		ui.kv(kv_items),
		ui.node("row", { key = "detail_acts", gap = "xs", wrap = true }, secondary_actions),
	}

	local card_props: { [string]: any } = {
		key = "detail_card",
		icon = "user",
		meta = i18n.t("agents.card_meta", { runtime = kind, model = model }, "{runtime} · {model}"),
		["end"] = "detail_primary",
	}
	if is_wide then
		card_props.min = { w = "40ch" }
		card_props.max = { w = "52ch" }
	end
	return ui.card(name, body, card_props)
end

local function build_confirm_strip(ui: any, confirm: ConfirmState): any
	local verb = if confirm.action == "stop"
		then i18n.t("common.stop", nil, "Stop")
		else i18n.t("common.interrupt", nil, "Interrupt")
	local title = if confirm.action == "stop"
		then i18n.t("agents.confirm_stop_title", { name = confirm.label }, "Stop {name}?")
		else i18n.t("agents.confirm_interrupt_title", { name = confirm.label }, "Interrupt {name}?")
	local desc = if confirm.action == "stop"
		then i18n.t("agents.confirm_stop_desc", { name = confirm.label }, "Close the block for {name} and terminate its process?")
		else i18n.t("agents.confirm_interrupt_desc", { name = confirm.label }, "Send Ctrl-C to interrupt the active turn for {name}?")

	return ui.card(title, {
		ui.node("row", { key = "confirm_row", justify = "between", align = "center", gap = "sm" }, {
			ui.text({ ui.span(desc, "muted") }),
			ui.node("row", { key = "confirm_btns", gap = "xs" }, {
				ui.button(i18n.t("common.cancel", nil, "Cancel"), {
					key = "confirm_cancel",
					variant = "quiet",
					keys = { "esc" },
					actions = { click = "confirm_cancel" },
				}),
				ui.button(verb, {
					key = "confirm_ok",
					icon = if confirm.action == "stop" then "stop" else "pause",
					variant = "danger",
					keys = { "enter" },
					actions = { click = "confirm_ok" },
				}),
			}),
		}),
	}, {
		key = "confirm_strip",
		icon = "warn",
		tone = "error",
	})
end

function M.render(ui: any, state: AgentsState, hub: { [string]: any }?, opts: RenderOpts): { main: any, dock: any? }
	local entries = M.build_tree(hub, state.show_all_sessions)
	local selected = resolve_selected(state, entries)
	local is_wide = opts.cols >= WIDE_COLS
	local show_detail = if state.detail_touched then state.show_detail else is_wide

	local main_kids: { any } = {
		build_head(ui, state, hub, entries, opts),
	}

	-- Offline notice
	if not opts.connected then
		table.insert(main_kids, ui.card(i18n.t("agents.offline_title", nil, "Companion disconnected"), {
			ui.node("row", { key = "offline_row", justify = "between", align = "center", gap = "sm" }, {
				ui.text({ ui.span(opts.connection_note or i18n.t("agents.offline_note", nil, "Waiting for Bun companion…"), "muted") }),
				ui.button(i18n.t("common.retry", nil, "Retry"), { key = "retry", icon = "repeat", size = "sm", actions = { click = "refresh" } }),
			}),
		}, {
			key = "offline_card",
			icon = "warn",
			tone = "warning",
		}))
	end

	-- Prominent waiting_input callout if any agent needs human attention
	local first_waiting: { [string]: any }? = nil
	for _, entry in ipairs(entries) do
		if entry.agent.state == "waiting_input" then
			first_waiting = entry.agent
			break
		end
	end
	if first_waiting ~= nil then
		local w_name = util.agent_display_name(first_waiting)
		local wait_tail = if first_waiting.parked == true
			then i18n.t("agents.waiting_note_parked", nil, "is waiting for approval or input (parked).")
			else i18n.t("agents.waiting_note", nil, "is waiting for approval or input.")
		table.insert(main_kids, ui.card(i18n.t("agents.waiting_title", nil, "Action needed"), {
			ui.node("row", { key = "wait_row", justify = "between", align = "center", gap = "sm" }, {
				ui.text({
					ui.span(w_name, "strong"),
					ui.span(" " .. wait_tail, "muted"),
				}),
				ui.button(i18n.t("agents.go_handle", nil, "Go handle"), {
					key = "go_waiting_btn",
					icon = "bell",
					size = "sm",
					variant = if not show_detail then "primary" else "default",
					actions = { click = "focus=" .. tostring(first_waiting.pane) },
				}),
			}),
		}, {
			key = "waiting_card",
			icon = "bell",
			tone = "warning",
		}))
	end

	-- Content: empty state vs master/detail table
	if #entries == 0 then
		if not opts.connected and hub == nil then
			table.insert(main_kids, ui.node("skeleton", { key = "loading_skel", variant = "rows", count = 4 }))
		else
			table.insert(main_kids, ui.node("empty", {
				key = "empty_agents",
				icon = "users",
				title = i18n.t("agents.empty_title", nil, "No active agents"),
				body = i18n.t("agents.empty_body", nil, "Open an omp or ACP chat pane, or spawn a managed worker."),
			}, {
				ui.button(i18n.t("agents.empty_spawn", nil, "Spawn Agent…"), {
					key = "empty_spawn",
					icon = "plus",
					variant = "primary",
					actions = { click = "spawn" },
				}),
			}))
		end
	else
		local tbl = build_table(ui, state, hub, entries)
		if selected ~= nil and show_detail then
			local detail = build_detail_card(ui, selected, is_wide)
			if is_wide then
				table.insert(main_kids, ui.node("row", { key = "master_detail", gap = "lg", align = "stretch" }, {
					ui.node("col", { key = "list_col", grow = 1, basis = 0 }, { tbl }),
					detail,
				}))
			else
				table.insert(main_kids, tbl)
				table.insert(main_kids, detail)
			end
		else
			table.insert(main_kids, tbl)
		end
	end

	-- Dock: optional confirm strip + key legend + native Board / Whiteboard entry buttons
	local dock_kids: { any } = {}
	if state.confirm ~= nil then
		table.insert(dock_kids, build_confirm_strip(ui, state.confirm))
	end

	local legend_row = ui.node("row", { key = "dock_bar", justify = "between", align = "center", gap = "sm" }, {
		ui.text({
			ui.span("↑↓", "key"),
			ui.span(" " .. i18n.t("agents.legend_select", nil, "select") .. "  ", "muted"),
			ui.span("↵", "key"),
			ui.span(" " .. i18n.t("agents.legend_focus", nil, "focus") .. "  ", "muted"),
			ui.span("m", "key"),
			ui.span(" " .. i18n.t("agents.legend_message", nil, "message") .. "  ", "muted"),
			ui.span("d", "key"),
			ui.span(
				if show_detail
					then (" " .. i18n.t("agents.legend_hide_detail", nil, "hide detail") .. "  ")
					else (" " .. i18n.t("agents.legend_detail", nil, "detail") .. "  "),
				"muted"
			),
			ui.span("n", "key"),
			ui.span(" " .. i18n.t("agents.legend_spawn", nil, "spawn"), "muted"),
		}),
		ui.node("row", { key = "dock_links", gap = "xs" }, {
			ui.button(i18n.t("common.detail", nil, "Detail"), {
				key = "toggle_detail",
				size = "sm",
				variant = "quiet",
				on = show_detail,
				actions = { click = "toggle_detail" },
			}),
			ui.button(i18n.t("common.board", nil, "Board"), {
				key = "open_board",
				icon = "kanban",
				size = "sm",
				variant = "quiet",
				actions = { click = "open_board" },
			}),
			ui.button(i18n.t("common.whiteboard", nil, "Whiteboard"), {
				key = "open_wb",
				icon = "canvas",
				size = "sm",
				variant = "quiet",
				actions = { click = "open_whiteboard" },
			}),
		}),
	})
	table.insert(dock_kids, legend_row)

	return {
		main = ui.node("col", { key = "root", role = "intercom.agents", gap = "md" }, main_kids),
		dock = ui.node("col", { key = "dock_root", gap = "sm" }, dock_kids),
	}
end

local function execute_confirmed(state: AgentsState, effects: AgentsEffects)
	local c = state.confirm
	if not c then
		return
	end
	state.confirm = nil
	effects.control_agent(c.pane, c.action)
end

function M.on_key(
	state: AgentsState,
	key: { name: string, text: string?, ctrl: boolean, alt: boolean, shift: boolean, meta: boolean },
	hub: { [string]: any }?,
	effects: AgentsEffects
): boolean?
	local name = key.name

	-- Confirm strip takes priority over normal navigation.
	if state.confirm ~= nil then
		if name == "escape" or name == "n" then
			state.confirm = nil
			return true
		elseif name == "enter" or name == "y" then
			execute_confirmed(state, effects)
			return true
		end
		return false
	end

	local entries = M.build_tree(hub, state.show_all_sessions)
	local selected_entry, idx = resolve_selected(state, entries)
	local selected = if selected_entry ~= nil then selected_entry.agent else nil

	if name == "a" and not key.ctrl and not key.meta then
		state.show_all_sessions = not state.show_all_sessions
		return true
	end

	if name == "j" or name == "down" then
		if #entries > 0 then
			local next_idx = math.min(#entries, idx + 1)
			state.selected_pane = entries[next_idx].agent.pane
			return true
		end
		return false
	elseif name == "k" or name == "up" then
		if #entries > 0 then
			local prev_idx = math.max(1, idx - 1)
			state.selected_pane = entries[prev_idx].agent.pane
			return true
		end
		return false
	elseif name == "end" or (name == "g" and key.shift) then
		if #entries > 0 then
			state.selected_pane = entries[#entries].agent.pane
			return true
		end
		return false
	elseif name == "g" or name == "home" then
		if #entries > 0 then
			state.selected_pane = entries[1].agent.pane
			return true
		end
		return false
	elseif name == "d" or name == "space" then
		state.show_detail = not state.show_detail
		state.detail_touched = true
		return true
	elseif name == "escape" then
		if state.show_detail then
			state.show_detail = false
			state.detail_touched = true
			return true
		end
		effects.open_link("tern-intercom://dismiss-agents")
		return true
	elseif name == "q" then
		effects.open_link("tern-intercom://dismiss-agents")
		return true
	elseif name == "enter" then
		if selected ~= nil then
			effects.focus_agent(selected.pane)
			return true
		end
		return false
	elseif name == "m" then
		if selected ~= nil then
			effects.compose_to(target_of(selected))
			return true
		end
		return false
	elseif name == "n" then
		effects.open_link(if selected then "tern-intercom://spawn?parent=" .. tostring(selected.pane) else "tern-intercom://spawn")
		return true
	elseif name == "p" then
		local paused = type(hub) == "table" and type(hub.settings) == "table" and hub.settings.auto_push_paused == true
		effects.toggle_pause(not paused)
		return true
	elseif name == "r" then
		effects.refresh()
		return true
	elseif name == "x" and selected ~= nil then
		state.confirm = {
			action = "stop",
			pane = selected.pane,
			label = util.agent_display_name(selected),
		}
		return true
	elseif name == "i" and selected ~= nil then
		state.confirm = {
			action = "interrupt",
			pane = selected.pane,
			label = util.agent_display_name(selected),
		}
		return true
	end

	return false
end

function M.on_event(
	state: AgentsState,
	ev: { ev: string, [string]: any },
	hub: { [string]: any }?,
	effects: AgentsEffects
)
	local entries = M.build_tree(hub, state.show_all_sessions)
	local selected_entry = resolve_selected(state, entries)
	local selected = if selected_entry ~= nil then selected_entry.agent else nil

	if ev.ev == "select" and type(ev.item) == "string" then
		local pane_num = tonumber(ev.item)
		if pane_num ~= nil then
			state.selected_pane = pane_num
			state.confirm = nil
		end
		return
	end

	if ev.ev == "activate" and type(ev.item) == "string" then
		local pane_num = tonumber(ev.item)
		if pane_num ~= nil then
			state.selected_pane = pane_num
			effects.focus_agent(pane_num)
		end
		return
	end

	if ev.ev ~= "action" then
		return
	end

	local act = tostring(ev.act or "")
	local val = tostring(ev.value or "")

	if act == "confirm_cancel" then
		state.confirm = nil
	elseif act == "confirm_ok" then
		execute_confirmed(state, effects)
	elseif act == "toggle_detail" then
		state.show_detail = not state.show_detail
		state.detail_touched = true
	elseif act == "toggle_all_sessions" then
		state.show_all_sessions = not state.show_all_sessions
	elseif act == "refresh" then
		effects.refresh()
	elseif act == "spawn" then
		effects.open_link(if selected then "tern-intercom://spawn?parent=" .. tostring(selected.pane) else "tern-intercom://spawn")
	elseif act == "open_chat" then
		effects.open_link("tern-intercom://focus-chat")
	elseif act == "open_board" then
		effects.open_link("tern-intercom://open-board")
	elseif act == "open_whiteboard" then
		effects.open_link("tern-intercom://open-whiteboard")
	elseif act == "toggle_pause" then
		local paused = type(hub) == "table" and type(hub.settings) == "table" and hub.settings.auto_push_paused == true
		effects.toggle_pause(not paused)
	elseif act == "focus" then
		local pane_num = tonumber(val)
		if pane_num ~= nil then
			effects.focus_agent(pane_num)
		end
	elseif act == "focus_selected" and selected ~= nil then
		effects.focus_agent(selected.pane)
	elseif act == "compose_selected" and selected ~= nil then
		effects.compose_to(target_of(selected))
	elseif act == "alias_selected" and selected ~= nil then
		effects.open_link("tern-intercom://alias?pane=" .. tostring(selected.pane))
	elseif act == "toggle_mute_selected" and selected ~= nil then
		effects.control_agent(selected.pane, if selected.muted == true then "unmute" else "mute")
	elseif act == "ask_interrupt" and selected ~= nil then
		state.confirm = {
			action = "interrupt",
			pane = selected.pane,
			label = util.agent_display_name(selected),
		}
	elseif act == "ask_stop" and selected ~= nil then
		state.confirm = {
			action = "stop",
			pane = selected.pane,
			label = util.agent_display_name(selected),
		}
	end
end

return M
