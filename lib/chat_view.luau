--!strict
-- Chat is a human-operated screen block. Only explicit actions send to agents.
local util = require("./util")
local i18n = require("./i18n")
local M = {}

type Record = { [string]: any }
type Address = number | string
export type ChatTarget = { target: Address, pane: number?, label: string? }
export type ChatEffects = {
	paste_image: (string?, (any, string?) -> ()) -> (),
	resolve_blob: (any) -> string?,
	send_message: (payload: Record, cb: (boolean, string?) -> ()) -> (),
	ack_messages: ({ string }) -> (),
	flush_queue: () -> (),
	open_link: (string) -> (),
	toast: (util.ToastKind, string, string?) -> (),
	frame: ({ any }) -> (),
	render: () -> (),
}
export type RenderOpts = { connected: boolean, cols: number, rows: number, now_ms: number }
export type ScopeChange = {
	session_changed: boolean?,
	history_changed: boolean?,
	initial: boolean?,
}
type Edit = { text: string, cursor: number }
type Reply = { id: string, thread: string, preview: string, pane: number? }
type Draft = { text: string, cursor: number, images: { Record }, importing: boolean, dismissed: boolean, pick: number, undo: { Edit }, reply: Reply?, sending: boolean, error: string? }
type Composer = { target: Address?, label: string?, drafts: { [string]: Draft }, history_revision: number? }
export type ChatState = Composer & {
	rooms: { [string]: Composer },
	thread: string?, menu: string?, active: string?, editing: boolean, connected: boolean,
	expanded: { [string]: boolean },
	-- Host-owned scope mirror; never persisted by `save`.
	hub: { [string]: any }?, session_id: number?,
}

local MAX_IMAGES = 8
local THREAD = "main.head.thread"
local FIELD = "dock.composer"
local ALL = "@all"
local NOTE = "@note"
local CARLY = "carly"
local DISMISS = "tern-intercom://dismiss-chat"
local EMPTY: { Record } = {}

local function agents(hub: Record?): { Record }
	return if hub and type(hub.agents) == "table" then hub.agents else EMPTY
end

local function messages(hub: Record?): { Record }
	return if hub and type(hub.messages) == "table" then hub.messages else EMPTY
end

local function agent_for(hub: Record?, address: Address?): Record?
	if address == nil then return nil end
	for _, a in ipairs(agents(hub)) do
		if a.pane == address or a.alias == address or tostring(a.pane) == address then return a end
	end
	return nil
end

local function is_carly_address(address: Address?): boolean
	return type(address) == "string" and string.lower(address) == CARLY
end

local function carly_name(): string
	return i18n.t("common.carly", nil, "Carly")
end

local function display(hub: Record?, address: Address?): string
	if address == ALL or address == "*" or address == "all" then return i18n.t("common.everyone", nil, "Everyone") end
	if address == NOTE then return i18n.t("common.note", nil, "Note") end
	if is_carly_address(address) then return carly_name() end
	local a = agent_for(hub, address)
	if a then return util.agent_display_name(a) end
	if type(address) == "string" and not string.match(address, "^%d+$") and not string.match(address, "^pane:%d+$") then
		return address
	end
	return i18n.t("chat.offline_agent", nil, "Offline agent")
end

local function sender(hub: Record?, m: Record): string
	if type(m.from_pane) == "number" then
		local a = agent_for(hub, m.from_pane)
		if a then return util.agent_display_name(a) end
	elseif m.from_label == "human" then
		return i18n.t("common.you", nil, "You")
	elseif m.from_label == "carly" or m.meta and m.meta.carly_sender == true then
		return carly_name()
	end
	return display(nil, m.from_label)
end

-- All stored cursors are zero-based byte boundaries. Tern exchanges UTF-16 offsets.
local function units(text: string, bytes: number): number
	local count = 0
	for pos, cp in utf8.codes(text) do
		if pos > bytes then break end
		count += if cp > 0xffff then 2 else 1
	end
	return count
end

local function bytes_at(text: string, offset: number): number
	for pos, cp in utf8.codes(text) do
		offset -= if cp > 0xffff then 2 else 1
		if offset < 0 then return pos - 1 end
	end
	return #text
end

local function new_draft(text: string): Draft
	return { text = text, cursor = #text, images = {}, importing = false, dismissed = false, pick = 1, undo = {}, sending = false }
end

local function draft(state: ChatState): Draft
	local key = tostring(state.target or "")
	local d = state.drafts[key]
	if not d then
		d = new_draft("")
		state.drafts[key] = d
	end
	return d
end

-- A first unaddressed draft follows the first explicit recipient, never a later selection.
function M.set_compose_target(state: ChatState, target: ChatTarget)
	local address = target.pane or target.target
	local key = tostring(address)
	if not state.target and state.drafts[""] and not state.drafts[key] then
		state.drafts[key] = state.drafts[""]
		state.drafts[""] = nil
	end
	state.target, state.label = address, target.label
	state.menu, state.active, state.thread = nil, nil, nil
	state.editing = true
end

local function restore_composer(state: Composer, saved: any)
	if type(saved) == "table" then
		if type(saved.target) == "number" then state.target = saved.target end
		if type(saved.label) == "string" then state.label = saved.label end
		if type(saved.drafts) == "table" then
			for address, item in pairs(saved.drafts) do
				if type(item) == "table" and type(item.text) == "string" then
					local d = new_draft(item.text)
					d.reply = item.reply
					if type(item.images) == "table" then d.images = item.images end
					state.drafts[address] = d
				end
			end
		end
	end
end

function M.init(saved: any?, pending_target: ChatTarget?): ChatState
	local state: ChatState = { drafts = {}, rooms = {}, expanded = {}, editing = false, connected = false }
	restore_composer(state, saved)
	if type(saved) == "table" and type(saved.rooms) == "table" then
		for id, stored in pairs(saved.rooms) do
			local room: Composer = { drafts = {}, history_revision = stored.history_revision }
			restore_composer(room, stored)
			state.rooms[id] = room
		end
	end
	if pending_target then M.set_compose_target(state, pending_target) end
	return state
end

local function save_composer(state: Composer): Record
	local drafts: Record = {}
	for address, d in pairs(state.drafts) do
		if d.text ~= "" or #d.images > 0 then
			drafts[address] = { text = d.text, reply = d.reply, images = d.images }
		end
	end
	return { target = if state.target ~= ALL then state.target else nil, label = state.label,
		drafts = drafts, history_revision = state.history_revision }
end

function M.save(state: ChatState): Record
	local saved = save_composer(state)
	local rooms: Record = {}
	for id, room in pairs(state.rooms) do
		local stored = save_composer(room)
		if next(stored.drafts) ~= nil then rooms[id] = stored end
	end
	saved.rooms = rooms
	return saved
end

function M.reconcile(state: ChatState, hub: Record, change: ScopeChange?)
	local cleared = change and change.history_changed
	if change and change.session_changed then
		-- A block can be moved between sessions. Drafts and pending imports stay with their room.
		if state.session_id ~= nil then
			state.rooms[tostring(state.session_id)] = { drafts = state.drafts, target = state.target,
				label = state.label, history_revision = state.history_revision }
		end
		local key = tostring(hub.session_id)
		local room = state.rooms[key]
		state.rooms[key] = nil
		state.drafts = if room then room.drafts else {}
		state.target = if room then room.target else nil
		state.label = if room then room.label else nil
		cleared = room ~= nil and room.history_revision ~= hub.history_revision
	end
	if cleared or (change and change.session_changed) then
		state.thread, state.menu, state.active = nil, nil, nil
		table.clear(state.expanded)
	end
	-- The 30-message preview is not a deletion signal. An older live thread remains replyable.
	for address, d in pairs(state.drafts) do
		if d.reply then
			local peer_address = d.reply.pane or tonumber(address)
			local peer = agent_for(hub, peer_address)
			local carly_reply = is_carly_address(peer_address) or (peer_address == nil and is_carly_address(address))
			if cleared or (not carly_reply and (not peer or peer.state == "exited")) then
				d.reply = nil
			else
				for _, m in ipairs(messages(hub)) do
					if m.id == d.reply.id and m.from_alive == false then d.reply = nil; break end
				end
			end
		end
	end
end

function M.title(state: ChatState, hub: Record?): string
	return if state.target
		then i18n.t("chat.heading_target", { name = display(hub, state.target) }, "Chat · {name}")
		else i18n.t("manifest.blocks.chat.title", nil, "Intercom Chat")
end

local function splice(d: Draft, start: number, finish: number, text: string)
	if start == finish and text == "" then return end
	if #d.undo == 32 then table.remove(d.undo, 1) end
	table.insert(d.undo, { text = d.text, cursor = d.cursor })
	d.text = string.sub(d.text, 1, start) .. text .. string.sub(d.text, finish + 1)
	d.cursor, d.error = start + #text, nil
	d.dismissed, d.pick = false, 1
end

local function undo(d: Draft): boolean
	local last = table.remove(d.undo)
	if not last then return false end
	d.text, d.cursor, d.error = last.text, last.cursor, nil
	return true
end

-- Keep the original ASCII word boundary when a handle is followed by CJK prose.
-- An exact registered mixed-script alias takes precedence over its ASCII prefix.
local function mention_token(text: string, first: number, hub: Record?): string
	local last = first - 1
	local ascii_end = last
	while last < #text do
		local byte = string.byte(text, last + 1) :: number
		if byte < 128 then
			if not string.match(string.sub(text, last + 1, last + 1), "[%w_.%-]") then break end
			if last == ascii_end then ascii_end += 1 end
			last += 1
		else
			local cp = utf8.codepoint(text, last + 1)
			if cp == 0xa0 or (cp >= 0x2000 and cp <= 0x206f) or (cp >= 0x3000 and cp <= 0x303f)
				or (cp >= 0xff01 and cp <= 0xff0f) or (cp >= 0xff1a and cp <= 0xff20)
				or (cp >= 0xff3b and cp <= 0xff40) or (cp >= 0xff5b and cp <= 0xff65) then break end
			last = (utf8.offset(text, 2, last + 1) or (#text + 1)) - 1
		end
	end
	local token = string.gsub(string.sub(text, first, last), "%.+$", "")
	if ascii_end >= first and ascii_end < last and not agent_for(hub, token) then
		local prefix = string.gsub(string.sub(text, first, ascii_end), "%.+$", "")
		local lower = string.lower(prefix)
		if lower == "all" or lower == CARLY or agent_for(hub, prefix) then return prefix end
	end
	return token
end

local function handle(a: Record): string
	local alias = a.alias
	if type(alias) == "string" and alias ~= "" and alias ~= "all" and not string.match(alias, "^%.")
		and mention_token(alias, 1, nil) == alias then
		return alias
	end
	return tostring(a.pane)
end

local function backslash_run(text: string, pos: number): number
	local count = 0
	while pos - count >= 1 and string.sub(text, pos - count, pos - count) == "\\" do
		count += 1
	end
	return count
end

local function unescape_mentions(text: string): string
	return (string.gsub(text, "(\\+)@", function(slashes: string): string
		if #slashes % 2 == 1 then
			return string.sub(slashes, 1, #slashes - 1) .. "@"
		end
		return slashes .. "@"
	end))
end

-- The same token boundaries drive highlighting, completion and delivery.
-- Skip `\@` escapes, email addresses, and standalone bare `@` (which only triggers completion while typing).
local function route(d: Draft, hub: Record?, fallback: Address?): Record
	local r: Record = { panes = {}, names = {}, decor = {}, options = {} }
	local last, offset = 0, 0
	for start in string.gmatch(d.text, "()@") do
		if backslash_run(d.text, start - 1) % 2 == 1 then
			local esc_start = start - 1
			local from = offset + units(string.sub(d.text, last + 1, esc_start - 1), esc_start - 1 - last)
			offset, last = from + 1, esc_start
			table.insert(r.decor, { from = from, to = offset, s = "dim" })
			continue
		end
		if start > 1 and string.match(string.sub(d.text, start - 1, start - 1), "[%w_%.+%-]") then continue end
		local token = mention_token(d.text, start + 1, hub)
		local stop = start + #token
		local a = if token ~= "" then agent_for(hub, token) else nil
		local broadcast = token == "all"
		local carly = token ~= "" and string.lower(token) == CARLY
		if broadcast then r.all = true
		elseif carly then
			r.carly = true
			if not table.find(r.names, carly_name()) then table.insert(r.names, carly_name()) end
		elseif a then
			if not table.find(r.panes, a.pane) then
				table.insert(r.panes, a.pane)
				table.insert(r.names, util.agent_display_name(a))
			end
		elseif token ~= "" then r.invalid = "@" .. token end
		local matched = broadcast or carly or a
		if matched or token ~= "" then
			local from = offset + units(string.sub(d.text, last + 1, start - 1), start - 1 - last)
			offset, last = from + 1 + units(token, #token), stop
			table.insert(r.decor, { from = from, to = offset, s = if matched then "accent" else "warning" })
		end
		if not d.dismissed and d.cursor >= start and d.cursor <= stop and not (d.cursor == stop and matched) then
			local prefix = string.lower(string.sub(d.text, start + 1, d.cursor))
			r.first, r.last = start - 1, stop
			for _, peer in ipairs(agents(hub)) do
				local name = handle(peer)
				if string.sub(string.lower(name), 1, #prefix) == prefix or string.sub(tostring(peer.pane), 1, #prefix) == prefix then
					table.insert(r.options, name)
				end
			end
			if #agents(hub) > 0 and string.sub("all", 1, #prefix) == prefix then table.insert(r.options, "all") end
			if string.sub(CARLY, 1, #prefix) == prefix then table.insert(r.options, CARLY) end
		end
	end
	if r.all then
		r.label = if r.carly then i18n.t("common.everyone", nil, "Everyone") .. ", " .. carly_name() else i18n.t("common.everyone", nil, "Everyone")
	elseif #r.panes > 0 or r.carly then r.label = table.concat(r.names, ", ")
	elseif not r.invalid and fallback ~= nil then
		local a = agent_for(hub, fallback)
		if a then r.to, r.label, r.via_fallback = a.pane, util.agent_display_name(a), true
		elseif is_carly_address(fallback) then r.to, r.label, r.via_fallback, r.carly = CARLY, carly_name(), true, true end
	end
	if not r.invalid and r.label == nil then
		r.note, r.to, r.label = true, NOTE, i18n.t("chat.note_recipient", nil, "Note · no notify")
	end
	r.valid = not r.invalid and (r.note == true or r.carly == true or #agents(hub) > 0)
	return r
end

local function complete(d: Draft, r: Record, name: string)
	if not table.find(r.options, name) then return end
	local space = if string.sub(d.text, r.last + 1, r.last + 1) == " " then "" else " "
	splice(d, r.first, r.last, "@" .. name .. space)
end

local function attach(d: Draft, path: string?, effects: ChatEffects, source: string?)
	if d.sending or d.importing then return end
	if #d.images >= MAX_IMAGES then
		d.error = i18n.t("chat.attach_limit", { count = MAX_IMAGES }, "Up to {count, plural, one {# image} other {# images}}")
		return
	end
	d.importing, d.error = true, nil
	effects.paste_image(path, function(image, err)
		d.importing = false
		if image then
			table.insert(d.images, image)
			if source == d.text then splice(d, 0, #d.text, "") end
		else
			local not_attached = i18n.t("chat.attach_not_attached", nil, "Image not attached")
			d.error = not_attached
			effects.toast("error", not_attached, err)
		end
		effects.render()
	end)
end

local function image_path(text: string): string?
	local path = string.match(text, "^%s*(.-)%s*$") or text
	path = string.match(path, [=[^['"](.*)['"]$]=]) or path
	local ext = string.match(string.lower(path), "%.(%w+)$")
	if ext and not string.find(path, "[\r\n]") and (string.sub(path, 1, 1) == "/" or string.sub(path, 1, 2) == "~/" or string.sub(path, 1, 7) == "file://")
		and table.find({ "png", "jpg", "jpeg", "gif", "webp", "tif", "tiff", "heic", "bmp" }, ext) then
		return path
	end
	return nil
end

local function send(state: ChatState, hub: Record?, effects: ChatEffects): boolean
	local d = draft(state)
	if d.sending or d.importing or (#d.images == 0 and not string.find(d.text, "%S")) then return false end
	local r = route(d, hub, state.target)
	if not state.connected or not r.valid then
		d.error = if not state.connected
			then i18n.t("chat.offline_kept", nil, "Offline · draft kept")
			elseif r.invalid then i18n.t("chat.unknown", { mention = r.invalid }, "Unknown: {mention}")
			else i18n.t("chat.no_recipient", nil, "No recipient")
		return true
	end
	local raw_text, reply = d.text, d.reply
	local body = unescape_mentions(raw_text)
	local targets: { Address }? = nil
	local to: Address? = nil
	if r.all and r.carly then
		targets = { ALL, CARLY }
	elseif r.all then
		to = ALL
	elseif #r.panes > 0 and r.carly then
		targets = table.clone(r.panes)
		table.insert(targets :: { Address }, CARLY)
	elseif #r.panes > 0 then
		targets = r.panes
	elseif r.carly then
		to = CARLY
	else
		to = r.to
	end
	d.sending, d.error = true, nil
	effects.send_message({
		to = to, targets = targets,
		meta = if #d.images > 0 then { attachments = d.images } else nil,
		body = body, human = true, from_label = "human",
		kind = if reply then "reply" elseif r.note then "fyi" else "request",
		delivery = if r.note then "inbox_only" else nil,
		thread_id = if reply then reply.thread elseif r.note and state.thread then state.thread else nil,
		in_reply_to = if reply then reply.id else nil,
	}, function(ok, err)
		d.sending = false
		if not ok then
			d.error = i18n.t("chat.send_failed_kept", nil, "Send failed · draft kept")
			effects.toast("error", i18n.t("chat.not_sent", nil, "Message not sent"), err)
		else
			d.images = {}
			if d.text == raw_text and d.reply == reply then
				d.text, d.cursor, d.reply, d.error = "", 0, nil, nil
				table.clear(d.undo)
			end
		end
		effects.render()
	end)
	return true
end

local function threads_for(hub: Record?, cols: number): { Record }
	local options: { Record } = { { value = "all", label = i18n.t("chat.all_messages", nil, "All messages") } }
	local seen: { [string]: boolean } = {}
	for _, m in ipairs(messages(hub)) do
		if not seen[m.thread_id] then
			seen[m.thread_id] = true
			table.insert(options, {
				value = m.thread_id,
				label = if m.body == "" then i18n.t("common.image", nil, "Image") else util.strip_markdown(m.body, if cols < 56 then 17 else 36),
				detail = sender(hub, m),
			})
		end
	end
	return options
end

local function set_menu(state: ChatState, kind: string?, hub: Record?)
	state.menu, state.active = kind, nil
	if not kind then return end
	local current = state.thread or "all"
	local options = threads_for(hub, 40)
	for _, item in ipairs(options) do
		if item.value == current then
			state.active = current
			return
		end
	end
	if options[1] then state.active = options[1].value end
end

local function focus(state: ChatState, effects: ChatEffects)
	state.editing = true
	effects.frame({ { "focus", FIELD } })
end

local function choose_thread(state: ChatState, value: string, effects: ChatEffects)
	state.menu, state.active = nil, nil
	state.thread = if value == "all" then nil else value
	effects.frame({ { "scroll", "main.feed", "end" } })
end

local function find_message(hub: Record?, id: string): Record?
	for _, m in ipairs(messages(hub)) do
		if m.id == id then return m end
	end
	return nil
end

local function message_node(ui: any, hub: Record?, state: ChatState, m: Record, prev: Record?, opts: RenderOpts, effects: ChatEffects): any
	local from_name, destination = sender(hub, m), display(hub, m.to_target)
	local author = if m.from_alive == false
		then from_name .. " · " .. i18n.t(
			"state.label",
			{ state = "exited" },
			"{state, select, waiting_input {Needs input} working {Working} idle {Idle} exited {Exited} other {Idle}}"
		)
		else from_name
	local continued = prev ~= nil and prev.thread_id == m.thread_id and prev.from_pane == m.from_pane
		and prev.from_label == m.from_label and prev.to_target == m.to_target
	local key = "msg_" .. m.id
	local children: { any } = {}
	local avatar: string? = nil
	if not continued and opts.cols >= 56 then
		avatar = "main.feed." .. key .. ".avatar"
		table.insert(children, ui.node("avatar", { key = "avatar", text = from_name, seed = from_name, size = "sm" }))
	end
	local body = m.body :: string
	local limit = if opts.cols < 56 then 160 else 320
	local cut = utf8.offset(body, limit + 1)
	local pos = 1
	for line = 1, 5 do
		local newline = string.find(body, "\n", pos, true)
		if not newline or (cut and newline >= cut) then break end
		if line == 5 then cut = newline end
		pos = newline + 1
	end
	local long = cut ~= nil and cut <= #body
	local expanded = state.expanded[m.id]
	if long and not expanded then body = string.sub(body, 1, (cut :: number) - 1) .. "…" end
	if body ~= "" then table.insert(children, ui.md(body, { run = false })) end
	if m.meta and type(m.meta.attachments) == "table" then
		for i, image in ipairs(m.meta.attachments) do
			local blob = effects.resolve_blob(image)
			local label = i18n.t("chat.image_label", {
				index = i18n.number(i),
				width = i18n.number(image.width),
				height = i18n.number(image.height),
			}, "Image {index} · {width} × {height}")
			if blob then
				table.insert(children, ui.node("image", { blob = blob, alt = label, w = math.min(image.width, if opts.cols < 56 then 240 else 420), max = { h = "12lines" } }))
			else table.insert(children, ui.text({ ui.span(label, "muted") })) end
		end
	end
	if long then
		table.insert(children, ui.row({ ui.button(if expanded then i18n.t("chat.show_less", nil, "Show less") else i18n.t("chat.show_more", nil, "Show more"), {
			variant = "quiet", size = "sm", actions = { click = "expand=" .. m.id },
		}) }))
	end
	local actions: { Record } = {}
	local from_carly = m.from_label == "carly" or (m.meta and m.meta.carly_sender == true)
	if (type(m.from_pane) == "number" and agent_for(hub, m.from_pane) and m.from_alive ~= false) or from_carly then
		table.insert(actions, { act = "reply=" .. m.id, icon = "send", title = i18n.t("chat.reply_to", { name = author }, "Reply to {name}") })
	end
	if not state.thread then
		table.insert(actions, { act = "thread=" .. m.id, icon = "message", title = i18n.t("chat.view_thread", nil, "View thread") })
	end
	table.insert(actions, { act = "copy" })
	local status: string? = nil
	if m.delivery_status == "failed" then
		status = i18n.t("common.delivery_failed", nil, "Delivery failed")
	elseif m.delivery_status == "queued" and m.kind ~= "fyi" and m.kind ~= "board_event" then
		status = i18n.t("common.queued", nil, "Queued")
	end
	local msg_time = if type(m.created_at) == "number" and m.created_at > 0
		then i18n.ago(m.created_at / 1000, opts.now_ms / 1000)
		else ""
	return ui.node("message", {
		key = key, variant = "flat",
		author = if m.to_target == NOTE
			then i18n.t("chat.note_author", { name = author }, "{name} · Note")
			else i18n.t("chat.direction", { from = author, to = destination }, "{from} → {to}"),
		avatar = avatar,
		continued = continued, time = msg_time,
		status = status, actions = actions,
	}, children)
end

function M.render(ui: any, state: ChatState, hub: Record?, opts: RenderOpts, effects: ChatEffects): { main: any, dock: any?, layer: any? }
	state.connected = opts.connected
	local narrow = opts.cols < 56
	local threads = threads_for(hub, opts.cols)
	if state.thread then
		local found = false
		for _, item in ipairs(threads) do
			if item.value == state.thread then
				found = true
				break
			end
		end
		if not found then table.insert(threads, { value = state.thread, label = i18n.t("chat.earlier_thread", nil, "Earlier thread") }) end
	end
	local head: { any } = {
		ui.node("select", {
			key = "thread", options = threads, value = state.thread or "all", variant = "quiet", size = "sm",
			open = state.menu == THREAD, active = if state.menu == THREAD then state.active else nil,
			aria = i18n.t("chat.filter_aria", nil, "Filter by thread"),
			title = i18n.t("chat.filter_title", nil, "Filter by thread (Shift+Tab)"),
		}),
	}
	if not opts.connected then
		table.insert(head, ui.badge(i18n.t("common.offline", nil, "Offline"), "warning"))
	elseif hub and hub.settings and hub.settings.auto_push_paused then
		table.insert(head, ui.badge(i18n.t("common.push_paused", nil, "Push paused"), "warning"))
	end
	table.insert(head, ui.button(if narrow then nil else i18n.t("common.agents", nil, "Agents"), {
		icon = "users", title = i18n.t("chat.agents_title", nil, "Show agents"), size = "sm", variant = "quiet", actions = { click = "agents" },
	}))
	local rows: { any } = {}
	local list = messages(hub)
	local prev: Record? = nil
	for i = #list, 1, -1 do
		local m = list[i]
		if not state.thread or state.thread == m.thread_id then
			table.insert(rows, message_node(ui, hub, state, m, prev, opts, effects))
			prev = m
		end
	end
	if #rows == 0 then
		local hint = if not opts.connected then i18n.t("chat.connecting", nil, "Connecting to Intercom…")
			elseif state.thread then i18n.t("chat.empty_thread", nil, "No recent messages in this thread.")
			elseif #agents(hub) == 0 then i18n.t("chat.empty_no_agents", nil, "Open Agents to start a session.")
			else i18n.t("chat.empty_none", nil, "No messages yet.")
		table.insert(rows, ui.text({ ui.span(hint, "muted") }))
	end
	local d = draft(state)
	local r = route(d, hub, state.target)
	local layer = nil
	if #r.options > 0 and not state.menu then
		local choices: { any } = {}
		d.pick = math.min(d.pick, #r.options)
		for i, name in ipairs(r.options) do
			local a = agent_for(hub, name)
			local detail = if name == "all"
				then i18n.t("common.everyone", nil, "Everyone")
				elseif a then i18n.t("state.short", { state = i18n.state_key(a.state) }, "{state, select, waiting_input {waiting} working {working} idle {idle} exited {exited} other {idle}}")
				else nil
			table.insert(choices, ui.node("row", { align = "center", justify = "between", actions = { click = "mention=" .. name } }, {
				ui.button("@" .. name, { on = i == d.pick, variant = "quiet", size = "sm", actions = { click = "mention=" .. name } }),
				ui.text({ ui.span(detail or "", "muted") }),
			}))
		end
		layer = ui.col({ ui.node("overlay", { key = "mentions", anchor = { caret = FIELD }, size = "sm", modal = false }, choices) })
	end
	local hint = if r.invalid then i18n.t("chat.unknown", { mention = r.invalid }, "Unknown: {mention}")
		elseif r.note then r.label
		elseif r.label then i18n.t("chat.recipient_label", { name = r.label }, "→ {name}")
		else i18n.t("chat.note_recipient", nil, "Note · no notify")
	local meta: { any } = {}
	if not d.importing and not d.error and #r.options == 0 and r.via_fallback then
		table.insert(meta, ui.button(i18n.t("chat.clear_recipient", { name = r.label }, "→ {name} ×"), {
			variant = "quiet", size = "sm", title = i18n.t("chat.clear_recipient_title", nil, "Clear recipient to leave a note without notifying agents"),
			actions = { click = "clear_target" },
		}))
	else
		table.insert(meta, ui.text({ ui.span(if d.importing then i18n.t("chat.adding_image", nil, "Adding image…")
			elseif d.error then d.error
			elseif #r.options > 0 then i18n.t("chat.mention", nil, "Mention")
			else hint,
			if d.error then "error" elseif r.all or (r.invalid and #r.options == 0) then "warning" else "muted") }))
	end
	if d.reply then
		table.insert(meta, ui.button(
			if narrow then i18n.t("chat.replying_narrow", nil, "Replying ×")
			else i18n.t("chat.replying", { preview = d.reply.preview }, "Replying · {preview} ×"),
			{ variant = "quiet", size = "sm", title = i18n.t("chat.cancel_reply_title", nil, "Cancel reply (Esc)"), actions = { click = "cancel_reply" } }
		))
	end
	local dock: { any } = { ui.node("row", { key = "meta", align = "center", justify = "between", gap = "xs" }, meta) }
	if #d.images > 0 then
		local tiles: { any } = {}
		for i, image in ipairs(d.images) do
			table.insert(tiles, ui.node("attachment", {
				key = "img_" .. i,
				name = i18n.t("chat.dimensions", { width = i18n.number(image.width), height = i18n.number(image.height) }, "{width} × {height}"),
				variant = "tile",
				mime = image.mime, blob = effects.resolve_blob(image), removable = not d.sending,
			}))
		end
		table.insert(dock, ui.node("row", { key = "images", gap = "xs", wrap = true }, tiles))
	end
	table.insert(dock, ui.node("editor", {
		key = "composer", text = d.text, cursor = units(d.text, d.cursor), decor = r.decor,
		maxLines = math.clamp(math.floor(opts.rows / 5), 2, 6), variant = "field",
		placeholder = if narrow
			then i18n.t("chat.placeholder_narrow", nil, "Note or @mention…")
			else i18n.t("chat.placeholder", nil, "Leave a note, or @mention an agent (\\@ for literal)…"),
		buttons = {
			{
				act = "attach_image",
				icon = "image",
				title = if image_path(d.text)
					then i18n.t("chat.attach_from_path", nil, "Attach image from path")
					else i18n.t("chat.attach_from_clipboard", nil, "Paste image from clipboard"),
				busy = d.importing,
				disabled = d.sending or #d.images >= MAX_IMAGES,
			},
			{
				act = "send",
				icon = "send",
				text = if narrow then nil
					elseif r.all then i18n.t("chat.broadcast", nil, "Broadcast")
					elseif r.note then i18n.t("common.note", nil, "Note")
					else i18n.t("common.send", nil, "Send"),
				variant = "primary",
				title = if r.all then i18n.t("chat.broadcast_title", nil, "Send to everyone")
					elseif r.note then i18n.t("chat.note_title", nil, "Post note without notifying agents (Enter)")
					else i18n.t("chat.send_title", nil, "Send message (Enter)"),
				disabled = not r.valid or not opts.connected or d.importing or (#d.images == 0 and not string.find(d.text, "%S")),
				busy = d.sending,
			},
		},
	}))
	return {
		main = ui.node("col", { role = "intercom.chat" }, {
			ui.node("row", { key = "head", align = "center", justify = "between", gap = "xs" }, head),
			ui.node("scroll", { key = "feed", max = { h = 1 }, stick = "end", gap = "none", noun = i18n.t("chat.feed_noun", nil, "message") }, rows),
		}),
		dock = ui.col(dock), layer = layer,
	}
end

function M.on_event(state: ChatState, ev: any, hub: Record?, effects: ChatEffects)
	if ev.id == THREAD then
		if ev.ev == "toggle" then
			set_menu(state, if ev.open then ev.id else nil, hub)
		elseif ev.ev == "change" then
			choose_thread(state, ev.value, effects)
		end
		return
	end
	local d = draft(state)
	if ev.ev == "action" then
		if ev.act == "send" then send(state, hub, effects)
		elseif ev.act == "mention" then
			complete(d, route(d, hub, state.target), ev.value)
			focus(state, effects)
		elseif ev.act == "attach_image" then
			local path = image_path(d.text)
			attach(d, path, effects, if path then d.text else nil)
		elseif ev.act == "remove" and not d.sending then
			local index = tonumber(string.match(ev.id or "", "^dock%.images%.img_(%d+)$") or "")
			if index and d.images[index] then table.remove(d.images, index); d.error = nil end
		elseif ev.act == "agents" then effects.open_link("tern-intercom://focus-agents")
		elseif ev.act == "cancel_reply" then d.reply = nil
		elseif ev.act == "clear_target" then
			local cur_key = tostring(state.target or "")
			if cur_key ~= "" and state.drafts[cur_key] and not state.drafts[""] then
				state.drafts[""] = state.drafts[cur_key]
				state.drafts[cur_key] = nil
			end
			state.target, state.label = nil, nil
			draft(state).reply = nil
			focus(state, effects)
		else
			local m = find_message(hub, ev.value)
			if not m then return end
			local from_carly = m.from_label == "carly" or (m.meta and m.meta.carly_sender == true)
			if ev.act == "reply" and ((type(m.from_pane) == "number" and agent_for(hub, m.from_pane) and m.from_alive ~= false) or from_carly) then
				local target = if from_carly then CARLY else m.from_pane
				M.set_compose_target(state, { target = target, label = sender(hub, m) })
				state.thread = m.thread_id
				draft(state).reply = {
					id = m.id,
					thread = m.thread_id,
					pane = if type(m.from_pane) == "number" then m.from_pane else nil,
					preview = if m.body == "" then i18n.t("common.image", nil, "Image") else util.strip_markdown(m.body, 24),
				}
				focus(state, effects)
			elseif ev.act == "thread" then choose_thread(state, m.thread_id, effects)
			elseif ev.act == "expand" then state.expanded[m.id] = not state.expanded[m.id] end
		end
	elseif ev.id == FIELD then
		if ev.ev == "focus" then focus(state, effects)
		elseif ev.ev == "undo" then undo(d)
		elseif ev.ev == "edit" and ev.len == units(d.text, #d.text) then
			local path = image_path(ev.text)
			if path then attach(d, path, effects); return end
			splice(d, bytes_at(d.text, ev.from), bytes_at(d.text, ev.to), ev.text)
			d.cursor = bytes_at(d.text, ev.cursor)
		end
	end
end

function M.on_key(state: ChatState, key: any, hub: Record?, effects: ChatEffects): boolean?
	local name = key.name
	local d = draft(state)
	if state.menu then
		if name == "escape" or name == "tab" then set_menu(state, nil, hub)
		elseif name == "up" or name == "down" then
			local options = threads_for(hub, 40)
			for i, item in ipairs(options) do
				if item.value == state.active then
					state.active = options[math.clamp(i + (if name == "up" then -1 else 1), 1, #options)].value
					break
				end
			end
		elseif name == "enter" and state.active then choose_thread(state, state.active, effects)
		else return false end
		return true
	end
	if name == "paste" or (name == "v" and key.meta) or (key.text and #key.text > 4) then
		local path = if key.text then image_path(key.text) else nil
		if path or (name == "v" and key.meta) or not key.text or key.text == "" then attach(d, path, effects); return true end
	end
	if not key.shift and (name == "up" or name == "down" or name == "enter" or name == "tab" or name == "escape") then
		local r = route(d, hub, state.target)
		if #r.options > 0 then
			if name == "escape" then d.dismissed = true
			elseif name == "up" or name == "down" then d.pick = (d.pick - 1 + (if name == "up" then -1 else 1)) % #r.options + 1
			else complete(d, r, r.options[math.min(d.pick, #r.options)]) end
			return true
		end
	end
	if name == "escape" then
		if d.reply then d.reply = nil
		elseif state.thread then state.thread = nil
		else effects.open_link(DISMISS) end
		return true
	elseif name == "q" and not state.editing and not key.meta and not key.ctrl then
		effects.open_link(DISMISS)
		return true
	elseif name == "page_up" or name == "page_down" or (name == "end" and not state.editing) then
		local direction = if name == "page_up" then "page-up" elseif name == "page_down" then "page-down" else "end"
		effects.frame({ { "scroll", "main.feed", direction } })
		return true
	elseif name == "tab" then
		if key.shift then set_menu(state, THREAD, hub)
		else
			local prefix = if d.cursor > 0 and string.match(string.sub(d.text, d.cursor, d.cursor), "[%w_.+%-]") then " @" else "@"
			splice(d, d.cursor, d.cursor, prefix)
			focus(state, effects)
		end
		return true
	elseif name == "enter" and not key.shift then return send(state, hub, effects)
	elseif name == "z" and (key.ctrl or key.meta) then return undo(d) end
	local pos = d.cursor
	if name == "left" or name == "backspace" then
		if pos == 0 then return false end
		local before = if key.meta or key.ctrl then 0 else (utf8.offset(d.text, -1, pos + 1) or 1) - 1
		if name == "left" then d.cursor = before else splice(d, before, pos, "") end
	elseif name == "right" or name == "delete" then
		if pos == #d.text then return false end
		local after = if key.meta or key.ctrl then #d.text else (utf8.offset(d.text, 2, pos + 1) or (#d.text + 1)) - 1
		if name == "right" then d.cursor = after else splice(d, pos, after, "") end
	elseif name == "home" then d.cursor = 0
	elseif name == "end" then d.cursor = #d.text
	elseif name == "enter" and key.shift then splice(d, pos, pos, "\n")
	elseif type(key.text) == "string" and key.text ~= "" and (name == "paste" or (not key.ctrl and not key.meta)) then
		splice(d, pos, pos, key.text)
	else return false end
	if not state.editing then focus(state, effects) end
	return true
end

return M
