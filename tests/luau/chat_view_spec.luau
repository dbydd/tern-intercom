--!strict
local chat = require("../../lib/chat_view")
type Record = { [string]: any }
local ok_count = 0
local function test(name: string, run: () -> ())
	local ok, err = (pcall :: any)(run)
	if not ok then error(name .. ": " .. tostring(err), 0) end
	ok_count += 1
end

local function node(kind: string, props: any, children: any?): any
	return { k = kind, p = props, c = children }
end
local ui = {
	node = node,
	col = function(children: any) return node("col", {}, children) end,
	row = function(children: any) return node("row", {}, children) end,
	button = function(text: string?, props: Record)
		props.text = text
		return node("button", props)
	end,
	md = function(text: string, opts: any) return node("md", { text = text, run = opts.run }) end,
	text = function(spans: any) return node("text", { spans = spans }) end,
	span = function(t: string, s: string) return { t = t, s = s } end,
	badge = function(text: string, tone: string) return node("badge", { text = text, tone = tone }) end,
}
local A, B = 56938381443084, 56938381443096
local hub: Record = {
	agents = { { pane = A, alias = "left", state = "working" }, { pane = B, alias = "right", state = "idle" } },
	messages = {
		{ id = "c", thread_id = "two", from_pane = A, from_label = "old", to_target = tostring(B), body = "**中文**" .. string.rep("好", 450) },
		{ id = "b", thread_id = "one", from_pane = A, from_label = "old", to_target = tostring(B), body = "second" },
		{ id = "a", thread_id = "one", from_pane = A, from_label = "old", to_target = tostring(B), body = "first" },
	},
}
local function setup(target: number?)
	local s = chat.init(nil, if target then { target = target } else nil)
	local trace: any = { sent = {}, links = {} }
	local effects: any = {
		paste_image = function(path: string?, done: (any, string?) -> ()) trace.path, trace.import = path, done end,
		resolve_blob = function(image: Record) return image.id end,
		send_message = function(payload: Record, done: (boolean, string?) -> ())
			table.insert(trace.sent, payload)
			trace.done = done
		end,
		open_link = function(link: string) table.insert(trace.links, link) end,
		frame = function(ops: any) trace.frame = ops[1] end,
		render = function() trace.updated = true end,
		toast = function(level: string, _text: string, _err: string?) trace.toast = level end,
	}
	local function view(cols: number?, connected: boolean?, data: Record?): any
		return chat.render(ui, s, data or hub, { cols = cols or 48, rows = 20, connected = connected ~= false, now_ms = 123 }, effects)
	end
	local function key(name: string, text: string?, shift: boolean?): boolean?
		return chat.on_key(s, { name = name, text = text, shift = shift }, hub, effects)
	end
	local function event(ev: Record) chat.on_event(s, ev, hub, effects) end
	local function editor(): any local nodes = view().dock.c; return nodes[#nodes].p end
	view()
	return s, trace, view, key, event, editor
end

test("drawer and glimpse keep messages in chronological order with a docked editor", function()
	local _, _, view, _, event = setup(nil)
	for _, width in ipairs({ 40, 55, 80, 100 }) do
		local screen = view(width)
		local feed = screen.main.c[2]
		assert(feed.k == "scroll" and feed.p.stick == "end")
		assert(feed.c[1].p.author == "left → right" and feed.c[1].p.key == "msg_a")
		assert(feed.c[2].p.continued and not feed.c[3].p.continued)
		assert((feed.c[1].p.avatar ~= nil) == (width >= 56))
		local editor = screen.dock.c[2]
		assert(editor.k == "editor" and editor.p.buttons[2].disabled)
		assert((editor.p.buttons[2].text == nil) == (width < 56))
		for _, option in ipairs(screen.main.c[1].c[1].p.options) do assert(utf8.len(option.label)) end
	end
	event({ ev = "action", act = "expand", value = "c" })
	assert(view().main.c[2].c[3].c[1].p.text == hub.messages[1].body)
end)

test("reply follows original pane despite alias reassignment, and previous completion keeps new drafts", function()
	local s, trace, view, key, event, editor = setup(B)
	key("paste", "keep right")
	event({ ev = "action", act = "reply", value = "b" })
	assert(s.target == A and #view().main.c[2].c == 2 and trace.frame[2] == "dock.composer")
	key("paste", "review")
	key("enter")
	key("enter")
	local sent = trace.sent[1]
	assert(#trace.sent == 1 and sent.human and sent.to == A and sent.kind == "reply")
	assert(sent.in_reply_to == "b" and sent.thread_id == "one" and sent.body == "review")
	key("paste", " again")
	chat.set_compose_target(s, { target = "right", pane = B })
	trace.done(true)
	assert(editor().text == "keep right")
	chat.set_compose_target(s, { target = A })
	assert(editor().text == "review again")
	local restored = chat.init(chat.save(s), { target = B })
	assert(restored.drafts[tostring(B)].text == "keep right")
end)

test("native selection, movement, undo and deletion preserve Unicode boundaries", function()
	local _, _, _, key, event, editor = setup(A)
	key("paste", "中🌍文")
	assert(editor().cursor == 4)
	key("left")
	key("backspace")
	assert(editor().text == "中文" and editor().cursor == 1)
	event({ ev = "undo", id = "dock.composer" })
	event({ ev = "edit", id = "dock.composer", len = 4, from = 1, to = 3, text = "好", cursor = 2 })
	assert(editor().text == "中好文" and editor().cursor == 2)
	event({ ev = "edit", id = "dock.composer", len = 4, from = 0, to = 3, text = "stale", cursor = 5 })
	key("delete")
	key("enter", nil, true)
	key("q", "q")
	assert(editor().text == "中好\nq")
end)

test("no implicit broadcast: unaddressed text posts a no-trigger note; offline/failed preserve text", function()
	local s, trace, view, key, event, editor = setup(nil)
	key("paste", "hello")
	key("enter")
	-- Posts as a chat-only note without broadcasting or notifying any agent
	assert(#trace.sent == 1 and trace.sent[1].to == "@note" and trace.sent[1].delivery == "inbox_only" and trace.sent[1].kind == "fyi")
	assert(trace.sent[1].targets == nil)
	trace.done(true)
	assert(editor().text == "" and trace.updated)

	chat.set_compose_target(s, { target = A })
	key("paste", "hello")
	view(40, false)
	key("enter")
	assert(#trace.sent == 1 and editor().text == "hello")
	event({ ev = "action", act = "send" })
	trace.done(false, "disconnected")
	assert(trace.toast == "error" and editor().text == "hello")
	key("enter")
	trace.done(true)
	assert(editor().text == "" and trace.updated)
	chat.set_compose_target(s, { target = B })
	key("paste", "   ")
	key("enter")
	assert(#trace.sent == 3)
	key("paste", "update @all")
	key("enter")
	assert(trace.sent[4].to == "@all" and trace.sent[4].thread_id == nil)
	trace.done(true)
	assert(editor().text == "")
end)

test("Esc unwinds menu, reply and filter before dismissal, q closes only when browsing", function()
	local _, trace, _, key, event, editor = setup(nil)
	key("q", "q")
	assert(trace.links[1] == "tern-intercom://dismiss-chat")
	event({ ev = "action", act = "reply", value = "a" })
	key("q", "q")
	assert(editor().text == "q")
	key("tab")
	for _ = 1, 3 do key("escape") end
	assert(#trace.links == 1)
	key("escape")
	assert(trace.links[2] == "tern-intercom://dismiss-chat")
end)

test("caret completion replaces a fragment mid-line; dedupe panes, ignore email, reject unknown mentions", function()
	local _, trace, view, key, event, editor = setup(B)
	key("paste", "🌍请@le 后文")
	event({ ev = "edit", id = "dock.composer", len = 9, from = 6, to = 6, text = "", cursor = 6 })
	assert(view().layer.c[1].p.anchor.caret == "dock.composer")
	key("tab")
	assert(editor().text == "🌍请@left 后文" and editor().decor[1].from == 3 and editor().decor[1].to == 8)
	key("end")
	key("paste", " @right @left user@site.org @missing")
	key("enter")
	assert(#trace.sent == 0 and editor().buttons[2].disabled)
	event({ ev = "undo", id = "dock.composer" })
	key("paste", " @right @left user@site.org")
	key("enter")
	local p = trace.sent[1]
	assert(p.to == nil and #p.targets == 2 and p.targets[1] == A and p.targets[2] == B)
end)

test("image-only drafts survive failure and switching; remove, preview and retry", function()
	local s, trace, view, key, event, editor = setup(A)
	local image = { id = "pic", mime = "image/png", width = 64, height = 32 }
	key("text", "/tmp/a b.png")
	assert(trace.path == "/tmp/a b.png" and editor().text == "")
	key("enter")
	assert(#trace.sent == 0)
	chat.set_compose_target(s, { target = B })
	trace.import(image)
	assert(#view().dock.c == 2)
	chat.set_compose_target(s, { target = A })
	assert(chat.init(chat.save(s), nil).drafts[tostring(A)].images[1].id == "pic")
	assert(view().dock.c[2].c[1].p.blob == "pic")
	event({ ev = "action", act = "remove", id = "dock.images.img_1" })
	assert(editor().buttons[2].disabled)
	for c in string.gmatch("/tmp/test.png", ".") do key(c, c) end
	event({ ev = "action", act = "attach_image" })
	assert(tostring(trace.path) == "/tmp/test.png")
	trace.import(nil, "missing")
	assert(editor().text == "/tmp/test.png")
	event({ ev = "action", act = "attach_image" })
	trace.import(image)
	assert(editor().text == "")
	event({ ev = "action", act = "remove", id = "dock.images.img_1" })
	key("paste", "")
	assert(trace.path == nil)
	trace.import(image)
	key("enter")
	assert(trace.sent[1].meta.attachments[1].id == "pic" and trace.sent[1].body == "")
	trace.done(false, "offline")
	assert(view().dock.c[2].c[1].p.blob == "pic")
	key("enter")
	trace.done(true)
	local msg = { id = "z", thread_id = "images", body = "", from_label = "human", to_target = "left", meta = { attachments = { image } } }
	local screen = view(40, true, { agents = hub.agents, messages = { msg } })
	assert(#screen.dock.c == 2 and screen.main.c[2].c[1].c[1].p.blob == "pic")
end)

test("standalone @, escaped \\@ mentions, and clearing fallback target into note mode", function()
	local s, trace, view, key, event, editor = setup(nil)

	-- 1) Bare @ followed by CJK/space is literal (not invalid) and sends as a note
	key("paste", "无 @ 仅留言")
	assert(view().layer == nil and not editor().buttons[2].disabled)
	key("enter")
	assert(#trace.sent == 1 and trace.sent[1].to == "@note" and trace.sent[1].body == "无 @ 仅留言")
	trace.done(true)
	assert(editor().text == "")

	-- 2) Trailing bare @ opens popup, Esc dismisses it, then Enter sends literal @
	key("paste", "单独 @")
	assert(view().layer ~= nil)
	key("escape")
	assert(view().layer == nil and not editor().buttons[2].disabled)
	key("enter")
	assert(#trace.sent == 2 and trace.sent[2].to == "@note" and trace.sent[2].body == "单独 @")
	trace.done(true)

	-- 3) Escaped \@left / \@all / \@missing never pings or errors, dims backslash, and unescapes on send
	key("paste", "不要唤醒 \\@left 或 \\@all 和 \\@missing，只找 @right")
	assert(view().layer == nil and not editor().buttons[2].disabled)
	assert(#editor().decor == 4 and editor().decor[1].s == "dim" and editor().decor[4].s == "accent")
	key("enter")
	assert(#trace.sent == 3)
	assert(trace.sent[3].to == nil and #trace.sent[3].targets == 1 and trace.sent[3].targets[1] == B)
	assert(trace.sent[3].body == "不要唤醒 @left 或 @all 和 @missing，只找 @right")
	trace.done(true)
	assert(editor().text == "")

	-- 4) Clearing a fallback target keeps the draft and switches cleanly to Note mode
	chat.set_compose_target(s, { target = A })
	key("paste", "先记个备忘")
	local meta_btn = view(80).dock.c[1].c[1]
	assert(meta_btn.k == "button" and meta_btn.p.actions.click == "clear_target")
	event({ ev = "action", act = "clear_target" })
	assert(s.target == nil and editor().text == "先记个备忘")
	assert(view(80).dock.c[2].p.buttons[2].text == "Note")
	key("enter")
	assert(#trace.sent == 4 and trace.sent[4].to == "@note" and trace.sent[4].delivery == "inbox_only")
	trace.done(true)

	-- 5) Note messages render cleanly as "You · Note" in the feed
	local note_msg = { id = "n1", thread_id = "notes", body = "备忘", from_label = "human", to_target = "@note" }
	local feed_screen = view(80, true, { agents = hub.agents, messages = { note_msg } })
	assert(feed_screen.main.c[2].c[1].p.author == "You · Note")
end)

test("history clear drops reply and thread selection but keeps unsent draft text", function()
	local s, _, _, key, event, editor = setup(A)
	key("paste", "keep this")
	event({ ev = "action", act = "reply", value = "b" })
	assert(s.drafts[tostring(A)].reply ~= nil)
	s.thread = "one"

	local next_hub: Record = {
		session_id = 7,
		history_revision = 5,
		agents = hub.agents,
		messages = {
			{ id = "n", thread_id = "three", from_pane = A, from_label = "left", to_target = tostring(B), body = "new" },
		},
	}
	s.hub = next_hub
	chat.reconcile(s, next_hub, { history_changed = true })

	assert(s.thread == nil and s.drafts[tostring(A)].reply == nil)
	assert(editor().text == "keep this")
	local saved = chat.save(s)
	assert(saved.drafts[tostring(A)].text == "keep this" and saved.drafts[tostring(A)].reply == nil)

	-- Save alone never restores a reply to a message absent from the scoped snapshot.
	local stale = chat.init({
		target = A,
		drafts = { [tostring(A)] = { text = "draft", reply = { id = "gone", thread = "one", preview = "gone" }, images = {} } },
	})
	stale.hub = next_hub
	local stale_saved = chat.save(stale)
	assert(stale_saved.drafts[tostring(A)].text == "draft" and stale_saved.drafts[tostring(A)].reply == nil)
end)

test("exited sender is labeled and offers no reply action", function()
	local s, _, view, _, event = setup(A)
	local dead: Record = {
		id = "gone1", thread_id = "one", from_pane = A, from_label = "left",
		to_target = tostring(B), body = "last words", from_alive = false,
	}
	local screen = view(80, true, { agents = hub.agents, messages = { dead } })
	local message = screen.main.c[2].c[1]
	assert(string.find(message.p.author, "Exited", 1, true) ~= nil)
	for _, action in ipairs(message.p.actions) do
		assert(string.sub(tostring(action.act or ""), 1, 6) ~= "reply=")
	end
	event({ ev = "action", act = "reply", value = "gone1" })
	assert(s.drafts[tostring(A)].reply == nil)

	-- A sender exiting after the reply was selected clears it, without touching the text.
	local replied = chat.init({
		target = A,
		drafts = { [tostring(A)] = { text = "still here", reply = { id = "gone1", thread = "one", preview = "last" }, images = {} } },
	})
	replied.hub = { agents = hub.agents, messages = { dead } }
	chat.reconcile(replied, replied.hub, nil)
	assert(replied.drafts[tostring(A)].reply == nil and replied.drafts[tostring(A)].text == "still here")

	-- An exited agent clears a reply even when its old message scrolled out of the snapshot.
	local offscreen = chat.init({
		target = A,
		drafts = { [tostring(A)] = { text = "still here", reply = { id = "old", thread = "one", preview = "old", pane = A }, images = {} } },
	})
	offscreen.hub = { agents = { { pane = A, alias = "left", state = "exited" } }, messages = {} }
	chat.reconcile(offscreen, offscreen.hub, nil)
	assert(offscreen.drafts[tostring(A)].reply == nil and offscreen.drafts[tostring(A)].text == "still here")
end)

test("session change keeps drafts only in the new scope, preserving text", function()
	local s, _, _, key, _ = setup(A)
	key("paste", "keep me")
	local next_hub: Record = {
		session_id = 9,
		history_revision = 1,
		agents = { { pane = B, alias = "right", state = "idle" } },
		messages = {},
	}
	chat.reconcile(s, next_hub, { session_changed = true })
	assert(s.target == nil and s.drafts[""].text == "keep me" and s.drafts[tostring(A)] == nil)

	local same = chat.init({ target = B, label = "right", drafts = { [tostring(B)] = { text = "same session" } } })
	same.hub = next_hub
	chat.reconcile(same, next_hub, { session_changed = true })
	assert(same.target == B and same.drafts[tostring(B)].text == "same session")

	local merged = chat.init({
		target = A,
		drafts = { [tostring(A)] = { text = "extra" }, [""] = { text = "note" } },
	})
	merged.hub = next_hub
	chat.reconcile(merged, next_hub, { session_changed = true })
	assert(merged.drafts[""].text == "note\nextra")
end)

print(string.format("chat_view_spec: %d passed", ok_count))
