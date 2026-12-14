--!strict

local i18n = require("../../lib/i18n")

local passed = 0
local failed = 0

local function assert_eq<T>(actual: T, expected: T, msg: string)
	if actual ~= expected then
		error(string.format("%s: expected %q, got %q", msg, tostring(expected), tostring(actual)), 2)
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

test("format interpolates simple placeholders and preserves missing ones", function()
	assert_eq(i18n.format("Plain text"), "Plain text", "plain text")
	assert_eq(i18n.format("Sent to {name}", { name = "omp-left" }), "Sent to omp-left", "single arg")
	assert_eq(
		i18n.format("{from} → {to}", { from = "You", to = "agy-right" }),
		"You → agy-right",
		"two args"
	)
	assert_eq(i18n.format("Hello {missing}", {}), "Hello {missing}", "missing arg kept")
	assert_eq(
		i18n.format("Leave a note, or @mention an agent (\\@ for literal)…"),
		"Leave a note, or @mention an agent (\\@ for literal)…",
		"backslash at preserved"
	)
end)

test("format handles plural one/other, exact =0, and # substitution", function()
	local tmpl = "Up to {count, plural, one {# image} other {# images}}"
	assert_eq(i18n.format(tmpl, { count = 0 }), "Up to 0 images", "plural 0")
	assert_eq(i18n.format(tmpl, { count = 1 }), "Up to 1 image", "plural 1")
	assert_eq(i18n.format(tmpl, { count = 8 }), "Up to 8 images", "plural 8")

	local multi = "{queued, plural, one {# queued} other {# queued}} · {unread, plural, one {# unread} other {# unread}}"
	assert_eq(i18n.format(multi, { queued = 1, unread = 2 }), "1 queued · 2 unread", "two plurals")

	local exact = "{n, plural, =0 {none} one {# item} other {# items}}"
	assert_eq(i18n.format(exact, { n = 0 }), "none", "exact =0")
	assert_eq(i18n.format(exact, { n = 1 }), "1 item", "exact fallback one")
	assert_eq(i18n.format(exact, { n = 3 }), "3 items", "exact fallback other")
end)

test("format handles select with known branches and other default", function()
	local tmpl = "{state, select, waiting_input {Needs input} working {Working} idle {Idle} exited {Exited} other {Idle}}"
	assert_eq(i18n.format(tmpl, { state = "waiting_input" }), "Needs input", "select waiting_input")
	assert_eq(i18n.format(tmpl, { state = "working" }), "Working", "select working")
	assert_eq(i18n.format(tmpl, { state = "idle" }), "Idle", "select idle")
	assert_eq(i18n.format(tmpl, { state = "exited" }), "Exited", "select exited")
	assert_eq(i18n.format(tmpl, { state = "mystery" }), "Idle", "select unknown -> other")
	assert_eq(i18n.format(tmpl, nil), "Idle", "select nil -> other")
end)

test("t falls back cleanly in standalone mode without mutating caller args", function()
	local args: { [string]: any } = { name = "reviewer" }
	assert_eq(i18n.t("toast.sent_to", args, "Sent to {name}"), "Sent to reviewer", "t uses formatted default")
	assert_eq(args.default, nil, "caller args table not mutated")
	assert_eq(i18n.t("missing.key"), "missing.key", "t returns key when default omitted")
end)

test("state_key maps protocol states and falls back to idle", function()
	assert_eq(i18n.state_key("waiting_input"), "waiting_input", "waiting_input")
	assert_eq(i18n.state_key("working"), "working", "working")
	assert_eq(i18n.state_key("idle"), "idle", "idle")
	assert_eq(i18n.state_key("exited"), "exited", "exited")
	assert_eq(i18n.state_key(nil), "idle", "nil -> idle")
	assert_eq(i18n.state_key("bogus"), "idle", "unknown -> idle")
	assert_eq(i18n.state_key(42), "idle", "non-string -> idle")
end)

test("number and ago work in standalone mode", function()
	assert_eq(i18n.number(0), "0", "number 0")
	assert_eq(i18n.number(42), "42", "number 42")
	assert_eq(i18n.ago(0, 1000), "", "ago 0 -> empty")
	assert_eq(i18n.ago(-5, 1000), "", "ago negative -> empty")
	assert_eq(i18n.ago(998, 1000), "now", "ago <5s -> now")
	assert_eq(i18n.ago(970, 1000), "30s ago", "ago seconds")
	assert_eq(i18n.ago(700, 1000), "5m ago", "ago minutes")
	assert_eq(i18n.ago(0.5, 7200.5), "2h ago", "ago hours")
	assert_eq(i18n.ago(1000, 1000 + 2 * 86400), "2d ago", "ago days")
end)

print(string.format("i18n_spec: %d passed, %d failed", passed, failed))
if failed > 0 then
	error("i18n_spec failed")
end
