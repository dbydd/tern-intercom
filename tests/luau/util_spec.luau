--!strict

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

test("trim, truncate, and first_line", function()
	assert_eq(util.trim("  hi \t\n"), "hi", "trim")
	assert_eq(util.trim(nil), "", "trim nil")
	assert_eq(util.truncate("abcdef", 4), "abc…", "truncate")
	assert_eq(util.truncate("abc", 4), "abc", "no truncate")
	assert_eq(util.first_line("\n  first line\r\nsecond line", 8), "first l…", "first_line")
end)

test("url_encode encodes reserved characters", function()
	assert_eq(util.url_encode("win 1/a?b=c"), "win%201%2Fa%3Fb%3Dc", "url_encode")
end)

test("normalize_toast_level handles warn alias", function()
	assert_eq(util.normalize_toast_level("warn"), "warning", "warn -> warning")
	assert_eq(util.normalize_toast_level("warning"), "warning", "warning")
	assert_eq(util.normalize_toast_level("success"), "success", "success")
	assert_eq(util.normalize_toast_level("error"), "error", "error")
	assert_eq(util.normalize_toast_level("other"), "info", "default info")
end)

test("validate_server_info accepts valid server.json and rejects malformed", function()
	local good = util.validate_server_info({
		version = 1,
		pid = 4242,
		host = "127.0.0.1",
		port = 49152,
		token = "deadbeef",
		started_at = "2026-12-14T05:30:00Z",
	})
	assert_true(good ~= nil, "good server info")
	if good then
		assert_eq(util.base_url(good), "http://127.0.0.1:49152", "base_url")
		assert_eq(good.pid, 4242, "pid")
	end
	assert_eq(util.validate_server_info({ port = 0, token = "abc" }), nil, "port 0 rejected")
	assert_eq(util.validate_server_info({ port = 49152, token = "" }), nil, "empty token rejected")
	assert_eq(util.validate_server_info("not a table"), nil, "non-table rejected")
end)

test("bun_candidates prioritizes env override, HOME, and plugin_dir fallback", function()
	local list = util.bun_candidates(function(k: string): string?
		if k == "TERN_INTERCOM_BUN" then
			return "/custom/bun"
		elseif k == "HOME" then
			return "/Users/dev"
		end
		return nil
	end)
	assert_eq(list[1], "/custom/bun", "override first")
	assert_eq(list[2], "/Users/dev/.bun/bin/bun", "HOME/.bun/bin/bun second")

	local derived = util.bun_candidates(function(_k: string): string?
		return nil
	end, "/Users/alice/progs/tern-intercom")
	assert_eq(derived[1], "/Users/alice/.bun/bin/bun", "derived home fallback")

	local with_bun_install = util.bun_candidates(function(k: string): string?
		if k == "BUN_INSTALL" then
			return "/opt/custom-bun"
		elseif k == "HOME" then
			return "/home/bob"
		end
		return nil
	end)
	assert_eq(with_bun_install[1], "/opt/custom-bun/bin/bun", "BUN_INSTALL prioritized")
	assert_eq(with_bun_install[2], "/home/bob/.bun/bin/bun", "HOME/.bun/bin/bun follows BUN_INSTALL")
end)

test("resolve_agent_command matches PROTOCOL.md §6 preset table", function()
	assert_eq(util.resolve_agent_command("omp", nil), "omp", "omp")
	assert_eq(util.resolve_agent_command("agy", nil), "tern acp agy", "agy")
	assert_eq(util.resolve_agent_command("antigravity", nil), "tern acp agy", "antigravity")
	assert_eq(util.resolve_agent_command("codex", nil), "tern acp codex", "codex")
	assert_eq(util.resolve_agent_command("copilot", nil), "tern acp copilot", "copilot")
	assert_eq(util.resolve_agent_command("pi-acp", nil), "tern acp pi-acp", "pi-acp")
	assert_eq(util.resolve_agent_command("default", nil), nil, "default -> nil")
	assert_eq(util.resolve_agent_command("omp", "custom-cmd --flag"), "custom-cmd --flag", "explicit wins")
end)

test("agent_display_name, agent_kind_label, next_backoff_ms, basename", function()
	assert_eq(util.agent_display_name({ alias = "omp-left", pane = 1 }), "omp-left", "alias wins")
	assert_eq(util.agent_display_name({ program = "omp", pane = 56938381443084 }), "omp · 3084", "shortens 14-digit pane id")
	assert_eq(util.agent_display_name({ command = "tern acp agy", pane = 56938381443096 }), "acp:agy · 3096", "acp short label")
	assert_eq(util.agent_kind_label({ command = "tern acp agy" }), "acp:agy", "acp extract")
	assert_eq(util.agent_kind_label({ program = "omp" }), "omp", "omp program")

	-- UTF-8 boundary safety for CJK text
	local cjk = "你好世界协作看板白板"
	local t1 = util.truncate(cjk, 5)
	assert_eq(t1, "你好世界…", "UTF-8 truncate keeps whole codepoints")
	assert_true(utf8.len(t1) == 5, "valid UTF-8 length 5")

	local cjk_path = "/用户/项目目录/协作系统/看板文件.md"
	local mid = util.truncate_middle(cjk_path, 12)
	assert_true(utf8.len(mid) == 12, "UTF-8 truncate_middle valid codepoint length")
	assert_true(string.find(mid, "…", 1, true) ~= nil, "has ellipsis")

	assert_eq(util.next_backoff_ms(nil), 500, "backoff init")
	assert_eq(util.next_backoff_ms(500), 1000, "500 -> 1000")
	assert_eq(util.next_backoff_ms(1000), 2000, "1000 -> 2000")
	assert_eq(util.next_backoff_ms(2000), 5000, "2000 -> 5000")
	assert_eq(util.next_backoff_ms(5000), 5000, "5000 cap")

	assert_eq(util.basename("/Users/dev/projects/tern-intercom/TODO.md"), "TODO.md", "basename file")
	assert_eq(util.basename("/Users/dev/projects/tern-intercom/"), "tern-intercom", "basename trailing slash")
end)

test("ensure_mcp_entry appends once without mutating input or overwriting existing entry", function()
	local desired: util.McpServerEntry = {
		name = "tern-intercom",
		enabled = true,
		transport = "stdio",
		command = "/opt/homebrew/bin/bun",
		args = { "/plugin/bin/tern-intercom.ts", "mcp" },
	}
	local from_nil, changed_nil = util.ensure_mcp_entry(nil, desired)
	assert_true(changed_nil, "nil list changed")
	assert_eq(#from_nil, 1, "one entry added")
	assert_eq(from_nil[1].name, "tern-intercom", "name preserved")

	local existing = {
		{ name = "other-mcp", enabled = true, transport = "stdio", command = "other", args = {} },
	}
	local merged, changed_merge = util.ensure_mcp_entry(existing, desired)
	assert_true(changed_merge, "appended alongside existing")
	assert_eq(#existing, 1, "input table not mutated")
	assert_eq(#merged, 2, "merged length 2")
	assert_eq(merged[2].name, "tern-intercom", "appended second")

	local with_custom = {
		{ name = "tern-intercom", enabled = false, transport = "stdio", command = "/custom/path", args = { "mcp" } },
	}
	local kept, changed_kept = util.ensure_mcp_entry(with_custom, desired)
	assert_true(not changed_kept, "existing tern-intercom preserved")
	assert_eq(#kept, 1, "still 1 entry")
	assert_eq(kept[1].command, "/custom/path", "custom command untouched")
	assert_eq(kept[1].enabled, false, "disabled preference untouched")
end)

test("normalize_avatar_key and agent_harness resolve agy, omp, claude and reject invalid keys", function()
	assert_eq(util.normalize_avatar_key("AGY"), "agy", "uppercase normalized")
	assert_eq(util.normalize_avatar_key("antigravity"), "agy", "antigravity -> agy")
	assert_eq(util.normalize_avatar_key("claude-code"), "claude", "claude-code -> claude")
	assert_eq(util.normalize_avatar_key("pi"), "pi-acp", "pi -> pi-acp")
	assert_eq(util.normalize_avatar_key("you"), "human", "you -> human")
	assert_eq(util.normalize_avatar_key("../secret"), nil, "traversal rejected")
	assert_eq(util.normalize_avatar_key("foo/bar"), nil, "slash rejected")
	assert_eq(util.normalize_avatar_key(""), nil, "empty rejected")

	assert_eq(util.agent_harness({ command = "tern acp agy --model gemini-4-neon" }), "agy", "acp agy command")
	assert_eq(util.agent_harness({ command = "tern acp claude" }), "claude", "acp claude command")
	assert_eq(util.agent_harness({ command = "/opt/bin/omp --thinking high" }), "omp", "omp path command")
	assert_eq(util.agent_harness({ program = "acp:agy" }), "agy", "acp:agy program")
	assert_eq(util.agent_harness({ program = "omp" }), "omp", "omp program")
	assert_eq(util.agent_harness({ program = "claude-code" }), "claude", "claude-code program")
	assert_eq(util.agent_harness({ origin = "tern_omp" }), "omp", "tern_omp origin")
	assert_eq(util.agent_harness({ program = "tern", command = "tern acp codex" }), "codex", "acp codex over tern")
	assert_eq(util.agent_harness({ program = "tern" }), nil, "generic tern has no harness")
	assert_eq(util.agent_harness({ program = "mcp", origin = "mcp_external" }), nil, "generic mcp has no harness")

	-- seeded_index is deterministic per session seed and spans both choices across sessions
	assert_eq(util.seeded_index("omp:session:7", 2), util.seeded_index("omp:session:7", 2), "seeded_index deterministic")
	local saw_1, saw_2 = false, false
	for sid = 0, 19 do
		local idx = util.seeded_index("omp:session:" .. tostring(sid), 2)
		assert_true(idx == 1 or idx == 2, "seeded_index within 1..2")
		if idx == 1 then saw_1 = true else saw_2 = true end
	end
	assert_true(saw_1 and saw_2, "seeded_index spans both choices across sessions")
end)

print(string.format("util_spec: %d passed, %d failed", passed, failed))
if failed > 0 then
	error("util_spec failed")
end
