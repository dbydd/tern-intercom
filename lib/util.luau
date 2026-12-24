--!strict
-- Pure Luau utility helpers for tern-intercom (host & window halves).
-- Keep zero `tern` global references here so `luau` CLI can run unit tests directly.

export type ServerInfo = {
	version: number,
	pid: number,
	host: string,
	port: number,
	token: string,
	started_at: string?,
}

local M = {}

function M.trim(s: string?): string
	if type(s) ~= "string" then
		return ""
	end
	local trimmed = string.match(s, "^%s*(.-)%s*$")
	return trimmed or ""
end

--- UTF-8 safe prefix slice up to `max_chars` Unicode codepoints.
local function utf8_prefix(s: string, max_chars: number): string
	if max_chars <= 0 then
		return ""
	end
	local len = utf8.len(s)
	if len == nil then
		-- Fallback for invalid UTF-8 byte streams.
		return string.sub(s, 1, max_chars)
	end
	if len <= max_chars then
		return s
	end
	local next_byte = utf8.offset(s, max_chars + 1)
	if next_byte == nil then
		return s
	end
	return string.sub(s, 1, next_byte - 1)
end

--- UTF-8 safe suffix slice of the last `tail_chars` Unicode codepoints.
local function utf8_suffix(s: string, tail_chars: number): string
	if tail_chars <= 0 then
		return ""
	end
	local len = utf8.len(s)
	if len == nil then
		return string.sub(s, -tail_chars)
	end
	if len <= tail_chars then
		return s
	end
	local start_byte = utf8.offset(s, len - tail_chars + 1)
	if start_byte == nil then
		return s
	end
	return string.sub(s, start_byte)
end

function M.truncate(s: string?, max_len: number): string
	if type(s) ~= "string" then
		return ""
	end
	if max_len <= 0 then
		return ""
	end
	local char_len = utf8.len(s)
	if char_len == nil then
		if #s <= max_len then
			return s
		end
		if max_len <= 1 then
			return "…"
		end
		return string.sub(s, 1, max_len - 1) .. "…"
	end
	if char_len <= max_len then
		return s
	end
	if max_len <= 1 then
		return "…"
	end
	return utf8_prefix(s, max_len - 1) .. "…"
end

function M.first_line(s: string?, max_len: number?): string
	if type(s) ~= "string" then
		return ""
	end
	local collapsed = string.gsub(s, "\r\n", "\n")
	local line = string.match(collapsed, "([^\n]+)") or ""
	line = M.trim(line)
	if type(max_len) == "number" then
		return M.truncate(line, max_len)
	end
	return line
end

function M.url_encode(s: string): string
	local encoded = string.gsub(s, "([^%w%-_%.~])", function(ch: string): string
		return string.format("%%%02X", string.byte(ch))
	end)
	return encoded
end

export type ToastKind = "success" | "info" | "warning" | "error"

function M.normalize_toast_level(level: string?): ToastKind
	if level == "success" then
		return "success" :: ToastKind
	elseif level == "error" then
		return "error" :: ToastKind
	elseif level == "warning" or level == "warn" then
		return "warning" :: ToastKind
	end
	return "info" :: ToastKind
end

--- Validate decoded `server.json` table per PROTOCOL.md §1.
function M.validate_server_info(raw: any): ServerInfo?
	if type(raw) ~= "table" then
		return nil
	end
	local port = raw.port
	local token = raw.token
	if type(port) ~= "number" or port <= 0 or port > 65535 or math.floor(port) ~= port then
		return nil
	end
	if type(token) ~= "string" or token == "" then
		return nil
	end
	local host = if type(raw.host) == "string" and raw.host ~= "" then raw.host else "127.0.0.1"
	local version = if type(raw.version) == "number" then raw.version else 1
	local pid = if type(raw.pid) == "number" then raw.pid else 0
	local started_at = if type(raw.started_at) == "string" then raw.started_at else nil
	return {
		version = version,
		pid = pid,
		host = host,
		port = port,
		token = token,
		started_at = started_at,
	}
end

function M.base_url(info: ServerInfo): string
	return "http://" .. info.host .. ":" .. tostring(info.port)
end

--- Candidate `bun` binaries in priority order, deduplicated.
function M.bun_candidates(getenv_fn: (string) -> string?, plugin_dir: string?): { string }
	local list: { string } = {}
	local seen: { [string]: boolean } = {}
	local function add(p: string?)
		if type(p) ~= "string" or p == "" then
			return
		end
		if not seen[p] then
			seen[p] = true
			table.insert(list, p)
		end
	end

	add(getenv_fn("TERN_INTERCOM_BUN"))
	local bun_install = getenv_fn("BUN_INSTALL")
	if type(bun_install) == "string" and bun_install ~= "" then
		add(bun_install .. "/bin/bun")
	end
	local home = getenv_fn("HOME")
	if (type(home) ~= "string" or home == "") and type(plugin_dir) == "string" then
		local derived = string.match(plugin_dir, "^(/Users/[^/]+)") or string.match(plugin_dir, "^(/home/[^/]+)")
		if derived then
			home = derived
		end
	end
	if type(home) == "string" and home ~= "" then
		add(home .. "/.bun/bin/bun")
		add(home .. "/.local/bin/bun")
		add(home .. "/.mise/shims/bun")
		add(home .. "/.asdf/shims/bun")
	end
	add("/opt/homebrew/bin/bun")
	add("/usr/local/bin/bun")
	add("/home/linuxbrew/.linuxbrew/bin/bun")
	add("/usr/bin/bun")
	add("bun")
	return list
end

--- Resolve companion entrypoint candidates: dist/companion.js before server/main.ts.
function M.companion_candidates(plugin_dir: string): { string }
	return {
		plugin_dir .. "/dist/companion.js",
		plugin_dir .. "/server/main.ts",
	}
end

export type McpServerEntry = {
	name: string,
	enabled: boolean,
	transport: string,
	command: string,
	args: { string },
}

--- Return a shallow copy of `agents.mcp` with `entry` appended if no entry with the same `name` exists.
function M.ensure_mcp_entry(existing: any, entry: McpServerEntry): ({ { [string]: any } }, boolean)
	local out: { { [string]: any } } = {}
	local present = false
	if type(existing) == "table" then
		for _, item in ipairs(existing) do
			if type(item) == "table" then
				table.insert(out, item)
				if item.name == entry.name then
					present = true
				end
			end
		end
	end
	if present then
		return out, false
	end
	table.insert(out, entry)
	return out, true
end

--- Map agent preset name to command passed to `cx.agents:start` (PROTOCOL.md §6).
function M.resolve_agent_command(preset: string?, explicit_command: string?): string?
	if type(explicit_command) == "string" and M.trim(explicit_command) ~= "" then
		return M.trim(explicit_command)
	end
	if type(preset) ~= "string" then
		return nil
	end
	local p = string.lower(M.trim(preset))
	if p == "" or p == "default" then
		return nil
	elseif p == "omp" then
		return "omp"
	elseif p == "agy" or p == "antigravity" then
		return "tern acp agy"
	elseif p == "claude" then
		return "tern acp claude"
	elseif p == "codex" then
		return "tern acp codex"
	elseif p == "copilot" then
		return "tern acp copilot"
	elseif p == "pi-acp" then
		return "tern acp pi-acp"
	end
	return preset
end

--- Shorten long numeric pane IDs to a human-readable 4-digit suffix.
function M.short_pane_id(pane: any): string
	local raw = tostring(pane or "?")
	if #raw > 4 and string.match(raw, "^%d+$") then
		return string.sub(raw, -4)
	end
	return raw
end

--- Derive a compact human-readable label for an agent row (never exposes 14-digit raw IDs).
function M.agent_display_name(agent: { [string]: any }): string
	if type(agent.alias) == "string" and M.trim(agent.alias) ~= "" then
		return M.truncate(M.trim(agent.alias), 28)
	end
	if type(agent.title) == "string" and M.trim(agent.title) ~= "" then
		return M.truncate(M.strip_markdown(agent.title), 28)
	end
	local short_id = M.short_pane_id(agent.pane)
	local kind = M.agent_kind_label(agent)
	if kind ~= "" and kind ~= "agent" then
		return kind .. " · " .. short_id
	end
	return "agent · " .. short_id
end

local function imul32(a: number, b: number): number
	local a_lo = bit32.band(a, 0xffff)
	local a_hi = bit32.rshift(a, 16)
	local b_lo = bit32.band(b, 0xffff)
	local b_hi = bit32.rshift(b, 16)
	return bit32.band(a_lo * b_lo + bit32.lshift(bit32.band(a_lo * b_hi + a_hi * b_lo, 0xffff), 16), 0xffffffff)
end

--- Deterministic 32-bit FNV-1a + Murmur3 finalizer hash for stable seeded selection.
function M.hash_seed(seed: string): number
	local h = 2166136261
	for i = 1, #seed do
		h = imul32(bit32.bxor(h, string.byte(seed, i)), 16777619)
	end
	h = bit32.bxor(h, bit32.rshift(h, 16))
	h = imul32(h, 0x85ebca6b)
	h = bit32.bxor(h, bit32.rshift(h, 13))
	h = imul32(h, 0xc2b2ae35)
	h = bit32.bxor(h, bit32.rshift(h, 16))
	return h
end

--- Deterministic 1-based index in `1..count` derived from `seed`.
function M.seeded_index(seed: string, count: number): number
	if count <= 1 then
		return 1
	end
	return (M.hash_seed(seed) % count) + 1
end

--- Normalize a harness or avatar key (e.g. `antigravity` -> `agy`, `claude-code` -> `claude`).
function M.normalize_avatar_key(raw: string?): string?
	if type(raw) ~= "string" then
		return nil
	end
	local s = string.lower(M.trim(raw))
	if s == "" then
		return nil
	end
	if s == "antigravity" then
		s = "agy"
	elseif s == "claude-code" or s == "claude_code" then
		s = "claude"
	elseif s == "pi" then
		s = "pi-acp"
	elseif s == "you" then
		s = "human"
	end
	if #s > 64 or string.find(s, "..", 1, true) ~= nil then
		return nil
	end
	if string.match(s, "^[a-z0-9][a-z0-9%._%-]*$") == nil then
		return nil
	end
	return s
end

local GENERIC_HARNESS: { [string]: boolean } = {
	tern = true,
	agent = true,
	mcp = true,
}

--- Derive canonical harness name (`agy`, `omp`, `claude`, `codex`, `copilot`, `pi-acp`, …) from agent metadata.
function M.agent_harness(agent: { [string]: any }?): string?
	if type(agent) ~= "table" then
		return nil
	end
	local cmd = if type(agent.command) == "string" then M.trim(agent.command) else ""
	if cmd ~= "" then
		local low_cmd = string.lower(cmd)
		local acp = string.match(low_cmd, "tern%s+acp%s+([%w_%-]+)")
		if acp ~= nil then
			local norm = M.normalize_avatar_key(acp)
			if norm ~= nil then
				return norm
			end
		end
		local first = string.match(cmd, "^[\"']?([^%s\"']+)")
		if first ~= nil and first ~= "" then
			local base = string.match(first, "([^/\\]+)$") or first
			local norm = M.normalize_avatar_key(base)
			if norm ~= nil and not GENERIC_HARNESS[norm] then
				return norm
			end
		end
	end
	local prog = if type(agent.program) == "string" then M.trim(agent.program) else ""
	if prog ~= "" then
		local acp_prog = string.match(string.lower(prog), "^acp:([%w_%-]+)$")
		if acp_prog ~= nil then
			local norm = M.normalize_avatar_key(acp_prog)
			if norm ~= nil then
				return norm
			end
		end
		local base = string.match(prog, "([^/\\]+)$") or prog
		local norm = M.normalize_avatar_key(base)
		if norm ~= nil and not GENERIC_HARNESS[norm] then
			return norm
		end
	end
	local origin = if type(agent.origin) == "string" then string.lower(agent.origin) else ""
	if origin == "tern_omp" or origin == "omp_external" then
		return "omp"
	end
	return nil
end

--- Derive a concise agent kind chip (`omp`, `mcp · ext`, `acp:agy`, etc.).
function M.agent_kind_label(agent: { [string]: any }): string
	if agent.origin == "mcp_external" then
		return "mcp · ext"
	end
	local cmd = if type(agent.command) == "string" then agent.command else ""
	if cmd ~= "" then
		local acp = string.match(cmd, "tern%s+acp%s+([%w_%-]+)")
		if acp then
			return "acp:" .. acp
		end
		local first = string.match(cmd, "^(%S+)")
		if first then
			return M.truncate(first, 18)
		end
	end
	if type(agent.program) == "string" and agent.program ~= "" then
		return agent.program
	end
	return "agent"
end

--- Format epoch ms timestamp as HH:MM UTC-offset-agnostic or relative age when now_ms is given.
function M.format_rel_time(ts_ms: number?, now_ms: number?): string
	if type(ts_ms) ~= "number" or ts_ms <= 0 then
		return ""
	end
	if type(now_ms) == "number" and now_ms >= ts_ms then
		local diff_s = math.floor((now_ms - ts_ms) / 1000)
		if diff_s < 5 then
			return "now"
		elseif diff_s < 60 then
			return tostring(diff_s) .. "s ago"
		elseif diff_s < 3600 then
			return tostring(math.floor(diff_s / 60)) .. "m ago"
		elseif diff_s < 86400 then
			return tostring(math.floor(diff_s / 3600)) .. "h ago"
		end
		return tostring(math.floor(diff_s / 86400)) .. "d ago"
	end
	return tostring(math.floor(ts_ms / 1000))
end

--- Compute next exponential backoff in ms per PROTOCOL.md §2.1: 500 -> 1000 -> 2000 -> 5000.
function M.next_backoff_ms(current_ms: number?): number
	if type(current_ms) ~= "number" or current_ms < 500 then
		return 500
	elseif current_ms < 1000 then
		return 1000
	elseif current_ms < 2000 then
		return 2000
	end
	return 5000
end

--- Extract basename from a POSIX path for concise labels.
function M.basename(path: string?): string
	if type(path) ~= "string" or path == "" then
		return ""
	end
	local trimmed = string.gsub(path, "/+$", "")
	if trimmed == "" then
		return "/"
	end
	local base = string.match(trimmed, "([^/]+)$")
	return base or trimmed
end

--- Strip common Markdown syntax for clean single-line UI previews.
function M.strip_markdown(s: string?, max_len: number?): string
	if type(s) ~= "string" or s == "" then
		return ""
	end
	local text = string.gsub(s, "\r\n", "\n")
	-- Drop fenced code blocks markers, keep content concise.
	text = string.gsub(text, "```[%w_%-]*", " ")
	-- Replace Markdown links [label](url) with label.
	text = string.gsub(text, "%[([^%]]+)%]%([^%)]+%)", "%1")
	-- Remove heading prefixes, emphasis, inline code ticks, list bullets, blockquotes.
	text = string.gsub(text, "^%s*#+%s+", "")
	text = string.gsub(text, "\n%s*#+%s+", " ")
	text = string.gsub(text, "\n%s*[>%-%*%+]%s+", " ")
	text = string.gsub(text, "[`*_~]+", "")
	-- Collapse whitespace to single spaces.
	text = string.gsub(text, "%s+", " ")
	text = M.trim(text)
	if type(max_len) == "number" then
		return M.truncate(text, max_len)
	end
	return text
end

--- Truncate a long path or identifier in the middle (UTF-8 codepoint safe).
function M.truncate_middle(s: string?, max_len: number): string
	if type(s) ~= "string" then
		return ""
	end
	if max_len <= 0 then
		return ""
	end
	local char_len = utf8.len(s)
	if char_len == nil then
		if #s <= max_len then
			return s
		end
		if max_len <= 3 then
			return M.truncate(s, max_len)
		end
		local keep = max_len - 1
		local head_len = math.floor(keep * 0.45)
		local tail_len = keep - head_len
		return string.sub(s, 1, head_len) .. "…" .. string.sub(s, #s - tail_len + 1)
	end
	if char_len <= max_len then
		return s
	end
	if max_len <= 3 then
		return M.truncate(s, max_len)
	end
	local keep = max_len - 1
	local head_len = math.floor(keep * 0.45)
	local tail_len = keep - head_len
	return utf8_prefix(s, head_len) .. "…" .. utf8_suffix(s, tail_len)
end

return M
