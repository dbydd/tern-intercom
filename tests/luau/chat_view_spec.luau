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
local function setup(target: number?, roster: Record?)
	local hub = roster or hub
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
	assert(#trace.sent == 1 and trace.sent[1].to == "@note" and trace.sent[1].delivery == nil and trace.sent[1].kind == "fyi")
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

test("Chinese alias suggestions, numeric lookup and UTF-16 highlighting target the same panes", function()
	local roster: { agents: { { pane: number, alias: string?, state: string } }, messages: { Record } } = { agents = {
		{ pane = A, alias = "大笨龙", state = "working" },
		{ pane = B, alias = "小基米", state = "idle" },
		{ pane = 42, state = "idle" },
	}, messages = {} }
	local _, trace, view, key, event, editor = setup(nil, roster)
	key("paste", "🌍请@")
	local choices = view().layer.c[1].c
	assert(choices[1].c[1].p.text == "@大笨龙" and choices[2].c[1].p.text == "@小基米")
	assert(choices[3].c[1].p.text == "@42" and choices[4].c[1].p.text == "@all")
	key("paste", "小基")
	assert(#view().layer.c[1].c == 1)
	key("tab")
	assert(editor().text == "🌍请@小基米 " and editor().decor[1].from == 3 and editor().decor[1].to == 7)
	key("paste", "@大笨龙，@" .. tostring(B) .. " @42 \\@小基米")
	assert(editor().decor[2].from == 8 and editor().decor[2].to == 12)
	key("enter")
	local targets = trace.sent[1].targets
	assert(#targets == 3 and targets[1] == B and targets[2] == A and targets[3] == 42)
	trace.done(true)
	key("paste", "@" .. string.sub(tostring(A), 1, 8))
	assert(view().layer.c[1].c[1].c[1].p.text == "@大笨龙")
	event({ ev = "action", act = "mention", value = "大笨龙" })
	assert(editor().text == "@大笨龙 ")
end)

test("unknown Chinese mentions do not silently post notes or target a shorter alias", function()
	local roster = { agents = { { pane = A, alias = "小基", state = "working" } }, messages = {} }
	local _, trace, _, key, _, editor = setup(nil, roster)
	key("paste", "@小基米。")
	key("enter")
	assert(#trace.sent == 0 and editor().buttons[2].disabled)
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
	assert(#trace.sent == 4 and trace.sent[4].to == "@note" and trace.sent[4].delivery == nil)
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

	-- Offscreen does not mean deleted: a busy room can evict a live reply from the preview.
	local old = chat.init({ target = A, drafts = { [tostring(A)] = {
		text = "draft", reply = { id = "older", thread = "one", pane = A, preview = "old" }, images = {},
	} } })
	chat.reconcile(old, next_hub, nil)
	assert(chat.save(old).drafts[tostring(A)].reply.id == "older")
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
	chat.reconcile(replied, { agents = hub.agents, messages = { dead } }, nil)
	assert(replied.drafts[tostring(A)].reply == nil and replied.drafts[tostring(A)].text == "still here")

	-- An exited agent clears a reply even when its old message scrolled out of the snapshot.
	local offscreen = chat.init({
		target = A,
		drafts = { [tostring(A)] = { text = "still here", reply = { id = "old", thread = "one", preview = "old", pane = A }, images = {} } },
	})
	chat.reconcile(offscreen, { agents = { { pane = A, alias = "left", state = "exited" } }, messages = {} }, nil)
	assert(offscreen.drafts[tostring(A)].reply == nil and offscreen.drafts[tostring(A)].text == "still here")
end)

test("moving a chat block isolates drafts and restores them on return after reload", function()
	local s, _, _, key = setup(A)
	key("paste", "keep me")
	s.session_id = 7
	s.history_revision = 2
	local other = { session_id = 9, history_revision = 1, agents = hub.agents, messages = {} }
	chat.reconcile(s, other, { session_changed = true })
	assert(s.target == nil and next(s.drafts) == nil)
	local restored = chat.init(chat.save(s))
	restored.session_id = 9
	chat.reconcile(restored, { session_id = 7, history_revision = 2, agents = hub.agents, messages = {} }, { session_changed = true })
	assert(restored.target == A and restored.drafts[tostring(A)].text == "keep me")
end)

test("explicit @carly completion, delivery, and reply UI work without fake agents", function()
	local empty = { agents = {}, messages = {} }
	local _, trace, view, key, event, editor = setup(nil, empty)
	key("paste", "hi @car")
	local choices = view().layer.c[1].c
	local names = {}
	for _, choice in ipairs(choices) do table.insert(names, choice.c[1].p.text) end
	assert(table.find(names, "@carly"))
	key("tab")
	assert(string.find(editor().text, "@carly ", 1, true) ~= nil)
	key("enter")
	local sent = trace.sent[1]
	assert(sent.to == "@carly" and sent.targets == nil and sent.delivery == nil)
	assert(sent.body == "hi @carly ")
	trace.done(true)

	empty.messages = { { id = "cm1", thread_id = "carly-thread", from_pane = nil, from_label = "carly",
		meta = { carly_sender = true }, to_target = "human", body = "Need details" } }
	local message = view(80).main.c[2].c[1]
	assert(message.p.author == "Carly → human")
	local can_reply = false
	for _, action in ipairs(message.p.actions) do
		if action.act == "reply=cm1" then can_reply = true end
	end
	assert(can_reply)
	event({ ev = "action", act = "reply", value = "cm1" })
	key("paste", "details")
	key("enter")
	local reply = trace.sent[2]
	assert(reply.to == "@carly" and reply.kind == "reply" and reply.in_reply_to == "cm1" and reply.thread_id == "carly-thread")
end)

test("@carly handles dedupe, multiple mentions, CJK, escaped/email, and @all combo", function()
	local roster = { agents = {
		{ pane = A, alias = "left", state = "working" },
		{ pane = B, alias = "right", state = "idle" },
		{ pane = 42, alias = "大笨龙", state = "idle" },
	}, messages = {} }
	local _, trace, _, key = setup(nil, roster)

	key("paste", "hi @carly @carly")
	key("enter")
	assert(#trace.sent == 1 and trace.sent[1].to == "@carly" and trace.sent[1].body == "hi @carly @carly")
	trace.done(true)

	key("paste", "@carly @left @carly")
	key("enter")
	local p = trace.sent[2]
	assert(p.to == nil and #p.targets == 2 and p.targets[1] == A and p.targets[2] == "@carly")
	trace.done(true)

	key("paste", "@all @carly ping")
	key("enter")
	p = trace.sent[3]
	assert(p.to == nil and #p.targets == 2 and p.targets[1] == "@all" and p.targets[2] == "@carly")
	trace.done(true)

	key("paste", "@carly看，@大笨龙 看")
	key("enter")
	p = trace.sent[4]
	assert(#p.targets == 2 and p.targets[1] == 42 and p.targets[2] == "@carly")
	trace.done(true)

	key("paste", "keep \\@carly and user@example.org")
	key("enter")
	p = trace.sent[5]
	assert(p.to == "@note" and p.delivery == nil and p.body == "keep @carly and user@example.org")
	trace.done(true)

	-- normal note without any agents still works
	local empty = { agents = {}, messages = {} }
	local _, trace2, _, key2 = setup(nil, empty)
	key2("paste", "just a note")
	key2("enter")
	assert(trace2.sent[1].to == "@note" and trace2.sent[1].delivery == nil)
end)

test("structured TSP folding folds JSON trees and >6-line logs and renders pinned briefing card", function()
	local briefed = 0
	local s = chat.init(nil, nil)
	local fx: any = {
		paste_image = function() end,
		resolve_blob = function() return nil end,
		send_message = function(_p: Record, done: (boolean, string?) -> ()) done(true, nil) end,
		ack_messages = function() end,
		flush_queue = function() end,
		open_link = function() end,
		toast = function() end,
		frame = function() end,
		render = function() end,
		parse_json = function(txt: string)
			if string.sub(txt, 1, 1) == "{" then return node("json", { raw = txt }) end
			return nil
		end,
		request_briefing = function() briefed += 1 end,
	}
	local rich_hub: Record = {
		agents = hub.agents,
		briefing = { summary = "1. 一切正常", updated_at = 100, author = "carly" },
		messages = {
			{
				id = "m_rich",
				thread_id = "t1",
				from_pane = A,
				from_label = "left",
				to_target = tostring(B),
				body = "Inspect:\n```json\n{\"ok\":true}\n```\n```log\n1\n2\n3\n4\n5\n6\n7\n```",
			},
		},
	}
	local screen = chat.render(ui, s, rich_hub, { cols = 80, rows = 24, connected = true, now_ms = 200 }, fx)
	local feed = screen.main.c[2]
	assert(feed.c[1].k == "card" and feed.c[1].p.key == "briefing_card")
	local msg_kids = feed.c[2].c
	local folded = 0
	local has_json = false
	for _, ch in ipairs(msg_kids) do
		if ch.k == "section" and ch.p.collapsed == true then
			folded += 1
			if ch.c and ch.c[1] and ch.c[1].k == "json" then has_json = true end
		end
	end
	assert(folded == 2 and has_json, "expected 2 collapsed sections including 1 json tree")
	chat.on_event(s, { ev = "action", act = "briefing" }, rich_hub, fx)
	assert(briefed == 1, "briefing button invokes request_briefing")
end)

test("resource # multi-segment autocomplete, decor highlighting, and clickable TSP chips work end-to-end", function()
	local res_hub: Record = {
		agents = hub.agents,
		board = {
			path = "TODO.md",
			open_count = 2,
			done_count = 1,
			lanes = {
				{ title = "Todo", count = 1, complete = false },
				{ title = "Doing", count = 1, complete = false },
				{ title = "Done", count = 1, complete = true },
			},
		},
		resources = {
			{ id = "#board.TODO.md", kind = "board", label = "TODO.md", pane = 11 },
			{ id = "#whiteboard.14", kind = "whiteboard", label = "Design", pane = 14 },
			{ id = "#pane.12", kind = "pane", label = "zsh", detail = "zsh", pane = 12 },
			{ id = "#doc.README.md", kind = "doc", label = "README.md", pane = 15 },
		},
		messages = {
			{
				id = "m_res",
				thread_id = "t1",
				from_pane = A,
				from_label = "left",
				to_target = tostring(B),
				body = "Check #board.TODO.md and #pane.12",
				meta = {
					resources = {
						{ raw = "#board.TODO.md", kind = "board", label = "TODO.md", resolved = true },
						{ raw = "#pane.12", kind = "pane", label = "zsh", resolved = true },
					},
				},
			},
		},
	}
	local _, trace, view, key, event, editor = setup(nil, res_hub)
	local screen = view(80, true, res_hub)
	local feed = screen.main.c[2]
	-- Message renders clickable resource chip row with open_resource actions
	local chip_row = feed.c[1].c[3]
	assert(chip_row.k == "row" and #chip_row.c == 2)
	assert(chip_row.c[1].p.actions.click == "open_resource=#board.TODO.md")
	event({ ev = "action", act = "open_resource", value = "#board.TODO.md" })
	assert(trace.links[#trace.links] == "tern-intercom://resource?ref=%23board.TODO.md")

	-- Stage 1 (progressive): `#` ONLY shows top-level categories (`kind.`), never flat-enumerating instances
	local _, _, view0, key0, _, editor0 = setup(nil, res_hub)
	key0("paste", "#")
	local stage1 = view0(80, true, res_hub)
	assert(stage1.layer ~= nil, "# opens Stage 1 category menu")
	local stage1_rows = stage1.layer.c[1].c
	assert(#stage1_rows == 9, "Stage 1 lists only the 9 categories, not every instance (got " .. tostring(#stage1_rows) .. ")")
	for _, row in ipairs(stage1_rows) do
		local label = row.c[1].p.text
		assert(string.sub(label, -1) == ".", "Stage 1 option must be a category ending in dot: " .. tostring(label))
	end
	-- Selecting a Stage 1 category keeps cursor after `.` so Stage 2 opens immediately
	key0("tab")
	assert(string.sub(editor0().text, -1) == ".", "Completing Stage 1 category keeps trailing dot for Stage 2")

	-- Stage 1 -> Stage 2: typing `#pane.` keeps overlay open with live panes + focused
	key("paste", "check #pane.")
	local stage2 = view(80, true, res_hub)
	assert(stage2.layer ~= nil, "#pane. must open Stage 2 completion overlay")
	key("tab")
	assert(editor().text == "check #pane.12 ", "Tab completes #pane.12 from #pane.")
	assert(#editor().decor >= 1 and editor().decor[1].s == "accent", "resolved #resource highlighted with accent decor")

	-- Stage 3: typing `.` after `#pane.12` offers `#pane.12.sel`
	key("backspace")
	key("paste", ".")
	local stage3 = view(80, true, res_hub)
	assert(stage3.layer ~= nil, "#pane.12. must open Stage 3 (.sel) completion overlay")
	key("tab")
	assert(editor().text == "check #pane.12.sel ", "Tab completes #pane.12.sel")

	-- Stage 2 & 3 on #board.TODO.md. offers lanes (Todo / Doing / Done)
	local _, _, view2, key2, _, editor2 = setup(nil, res_hub)
	key2("paste", "#board.TODO.md.")
	local board3 = view2(80, true, res_hub)
	assert(board3.layer ~= nil, "#board.TODO.md. must offer board lanes")
	key2("tab")
	assert(editor2().text == "#board.TODO.md.Todo ", "Tab completes board lane")

	-- Alias Stage 2: `#wb.` resolves whiteboard resources
	local _, _, view3, key3, _, editor3 = setup(nil, res_hub)
	key3("paste", "#wb.")
	assert(view3(80, true, res_hub).layer ~= nil, "#wb. alias must open whiteboard completions")
	key3("tab")
	assert(editor3().text == "#wb.14 ", "Tab completes #wb.14")
end)

test("harness avatars map agy/codex/claude, omp picks deepseek/codex by session seed, alias & omp overrides win", function()
	local avatar_blobs: { [string]: string } = {
		agy = "blob_agy",
		claude = "blob_claude",
		codex = "blob_gpt",
		deepseek = "blob_deepseek",
		reviewer = "blob_reviewer",
		human = "blob_human",
		carly = "blob_carly",
	}
	local links: { string } = {}
	local s = chat.init(nil, nil)
	local fx: any = {
		paste_image = function() end,
		resolve_blob = function() return nil end,
		resolve_avatar = function(key: string) return avatar_blobs[key] end,
		send_message = function(_p: Record, done: (boolean, string?) -> ()) done(true, nil) end,
		ack_messages = function() end,
		flush_queue = function() end,
		open_link = function(url: string) table.insert(links, url) end,
		toast = function() end,
		frame = function() end,
		render = function() end,
	}
	local av_msgs: { Record } = {
		{ id = "m7", thread_id = "t1", from_pane = nil, from_label = "carly", meta = { carly_sender = true }, to_target = "human", body = "carly msg" },
		{ id = "m6", thread_id = "t1", from_pane = nil, from_label = "human", to_target = "@all", body = "human msg" },
		{ id = "m5", thread_id = "t1", from_pane = 40, from_label = "old-claude", from_alive = false, from_command = "tern acp claude", to_target = "human", body = "exited claude" },
		{ id = "m4", thread_id = "t1", from_pane = 35, from_label = "codex-w", to_target = "human", body = "codex msg" },
		{ id = "m3", thread_id = "t1", from_pane = 30, from_label = "reviewer", to_target = "human", body = "alias override" },
		{ id = "m2", thread_id = "t1", from_pane = 20, from_label = "worker-b", to_target = "human", body = "omp msg" },
		{ id = "m1", thread_id = "t1", from_pane = 10, from_label = "worker-a", to_target = "human", body = "agy msg" },
	}
	local av_hub: Record = {
		session_id = 3,
		agents = {
			{ pane = 10, alias = "worker-a", command = "tern acp agy --model gemini", program = "tern", state = "working" },
			{ pane = 20, alias = "worker-b", command = "omp --thinking high", program = "omp", state = "idle" },
			{ pane = 30, alias = "reviewer", command = "tern acp claude", program = "tern", state = "idle" },
			{ pane = 35, alias = "codex-w", command = "tern acp codex", program = "tern", state = "idle" },
		},
		messages = av_msgs,
	}
	local screen = chat.render(ui, s, av_hub, { cols = 80, rows = 24, connected = true, now_ms = 500 }, fx)
	local feed = screen.main.c[2].c
	-- Chronological order: m1 (agy), m2 (omp seeded), m3 (reviewer alias > claude), m4 (codex -> gpt), m5 (exited claude), m6 (human), m7 (carly)
	assert(feed[1].c[1].k == "avatar" and feed[1].c[1].p.blob == "blob_agy" and feed[1].c[1].p.variant == "square" and feed[1].c[1].p.size == "md")
	local omp_blob_s3 = feed[2].c[1].p.blob
	assert(omp_blob_s3 == "blob_deepseek" or omp_blob_s3 == "blob_gpt", "omp picks deepseek or gpt/codex")
	assert(feed[3].c[1].p.blob == "blob_reviewer", "alias override wins over harness")
	assert(feed[4].c[1].p.blob == "blob_gpt", "codex uses gpt avatar")
	assert(feed[5].c[1].p.blob == "blob_claude", "exited agent still resolves harness via from_command")
	assert(feed[6].c[1].p.blob == "blob_human" and feed[6].c[1].p.variant == "circle")
	assert(feed[7].c[1].p.blob == "blob_carly" and feed[7].c[1].p.variant == "square")

	-- Across sessions, omp deterministically yields both deepseek and gpt/codex
	local saw_ds, saw_gpt = false, false
	for sid = 0, 19 do
		av_hub.session_id = sid
		local b1 = chat.render(ui, s, av_hub, { cols = 80, rows = 24, connected = true, now_ms = 500 }, fx).main.c[2].c[2].c[1].p.blob
		local b2 = chat.render(ui, s, av_hub, { cols = 80, rows = 24, connected = true, now_ms = 500 }, fx).main.c[2].c[2].c[1].p.blob
		assert(b1 == b2, "omp avatar must stay stable within the same session")
		if b1 == "blob_deepseek" then saw_ds = true elseif b1 == "blob_gpt" then saw_gpt = true end
	end
	assert(saw_ds and saw_gpt, "omp session-seeded pool spans both deepseek and gpt")

	-- Explicit user override on omp wins over the random pool
	avatar_blobs.omp = "blob_custom_omp"
	local custom_omp = chat.render(ui, s, av_hub, { cols = 80, rows = 24, connected = true, now_ms = 500 }, fx).main.c[2].c[2].c[1].p.blob
	assert(custom_omp == "blob_custom_omp", "explicit omp custom avatar beats session random pool")

	-- Header customize avatars button opens tern-intercom://avatars
	chat.on_event(s, { ev = "action", act = "avatars" }, av_hub, fx)
	assert(links[1] == "tern-intercom://avatars", "avatars action opens customize deep link")
end)

print(string.format("chat_view_spec: %d passed", ok_count))
