--!strict
-- Locale-aware translation and formatting wrapper around Tern's `tern.i18n`.
-- Never touches global `tern` at module load time so standalone `luau` CLI
-- tests can require this module without host globals.

local util = require("./util")

local M = {}

local probed = false
local api: I18nApi? = nil

local function host(): I18nApi?
	if not probed then
		probed = true
		local g: any = rawget(_G :: any, "tern")
		if type(g) == "table" and type(g.i18n) == "table" then
			api = g.i18n :: I18nApi
		end
	end
	return api
end

local function find_matching_brace(s: string, open_pos: number): number?
	local depth = 1
	local pos = open_pos + 1
	local len = #s
	while pos <= len do
		local next_open = string.find(s, "{", pos, true)
		local next_close = string.find(s, "}", pos, true)
		if not next_close then
			return nil
		end
		if next_open and next_open < next_close then
			depth += 1
			pos = next_open + 1
		else
			depth -= 1
			if depth == 0 then
				return next_close
			end
			pos = next_close + 1
		end
	end
	return nil
end

local function split_top_level_two_commas(s: string): (string, string?, string?)
	local depth = 0
	local first_comma: number? = nil
	local pos = 1
	local len = #s
	while pos <= len do
		local ch = string.sub(s, pos, pos)
		if ch == "{" then
			depth += 1
		elseif ch == "}" then
			if depth > 0 then
				depth -= 1
			end
		elseif ch == "," and depth == 0 then
			if first_comma == nil then
				first_comma = pos
			else
				return string.sub(s, 1, first_comma - 1), string.sub(s, first_comma + 1, pos - 1), string.sub(s, pos + 1)
			end
		end
		pos += 1
	end
	return s, nil, nil
end

local function parse_icu_cases(body: string): { [string]: string }
	local cases: { [string]: string } = {}
	local pos = 1
	local len = #body
	while pos <= len do
		local _, ws_end = string.find(body, "^%s+", pos)
		if ws_end then
			pos = ws_end + 1
		end
		if pos > len then
			break
		end
		local key_start, key_end, case_key = string.find(body, "^([^%s{}]+)", pos)
		if not key_start or not key_end or not case_key then
			break
		end
		pos = key_end + 1
		local _, post_ws_end = string.find(body, "^%s+", pos)
		if post_ws_end then
			pos = post_ws_end + 1
		end
		if pos <= len and string.sub(body, pos, pos) == "{" then
			local close_pos = find_matching_brace(body, pos)
			if not close_pos then
				break
			end
			cases[case_key] = string.sub(body, pos + 1, close_pos - 1)
			pos = close_pos + 1
		elseif string.sub(case_key, 1, 7) ~= "offset:" then
			break
		end
	end
	return cases
end

local function format_segment(template: string, args: { [string]: any }?, hash_str: string?): string
	local out: { string } = {}
	local i = 1
	local len = #template

	local function emit_literal(chunk: string)
		if chunk == "" then
			return
		end
		if hash_str ~= nil then
			local replaced = string.gsub(chunk, "#", function(): string
				return hash_str
			end)
			table.insert(out, replaced)
		else
			table.insert(out, chunk)
		end
	end

	while i <= len do
		local open_pos = string.find(template, "{", i, true)
		if not open_pos then
			emit_literal(string.sub(template, i))
			break
		end
		if open_pos > i then
			emit_literal(string.sub(template, i, open_pos - 1))
		end
		local close_pos = find_matching_brace(template, open_pos)
		if not close_pos then
			emit_literal("{")
			i = open_pos + 1
		else
			local inner = string.sub(template, open_pos + 1, close_pos - 1)
			local p1, p2, p3 = split_top_level_two_commas(inner)
			if p2 == nil or p3 == nil then
				local key = util.trim(p1)
				local val = if args ~= nil then args[key] else nil
				if val ~= nil then
					table.insert(out, tostring(val))
				else
					table.insert(out, "{" .. key .. "}")
				end
			else
				local arg_name = util.trim(p1)
				local kind = util.trim(p2)
				local cases = parse_icu_cases(p3)
				local raw_val = if args ~= nil then args[arg_name] else nil
				if kind == "plural" then
					local n = tonumber(raw_val) or 0
					local n_str = tostring(n)
					local branch = cases["=" .. n_str]
					if branch == nil then
						local cat = if n == 1 then "one" else "other"
						branch = cases[cat] or cases["other"] or ""
					end
					table.insert(out, format_segment(branch, args, n_str))
				elseif kind == "select" then
					local sel_key = if raw_val ~= nil then tostring(raw_val) else ""
					local branch = cases[sel_key] or cases["other"] or ""
					table.insert(out, format_segment(branch, args, nil))
				else
					table.insert(out, string.sub(template, open_pos, close_pos))
				end
			end
			i = close_pos + 1
		end
	end

	return table.concat(out)
end

--- Pure-Luau micro-ICU formatter for standalone CLI specs (`{arg}`, `{n, plural, ...}`, `{k, select, ...}`).
function M.format(template: string, args: { [string]: any }?): string
	return format_segment(template, args, nil)
end

--- Map raw protocol agent state to a known ICU select key (`waiting_input` | `working` | `idle` | `exited`).
function M.state_key(raw: any): string
	if raw == "waiting_input" or raw == "working" or raw == "idle" or raw == "exited" then
		return raw
	end
	return "idle"
end

--- Translate `key` via `tern.i18n.t` when hosted, falling back to `M.format(default or key, args)`.
function M.t(key: string, args: { [string]: any }?, default: string?): string
	local h = host()
	if h then
		if default ~= nil and (args == nil or args.default == nil) then
			local copied: I18nArgs = {}
			if args ~= nil then
				for k, v in pairs(args) do
					copied[k] = v
				end
			end
			copied.default = default
			return h.t(key, copied)
		end
		return h.t(key, args :: I18nArgs?)
	end
	return M.format(default or key, args)
end

--- Format a locale-sensitive number via `tern.i18n.number`, or `tostring(n)` in standalone mode.
function M.number(n: number): string
	local h = host()
	if h then
		return h.number(n)
	end
	return tostring(n)
end

--- Format a compact relative age from Unix seconds via `tern.i18n.ago`, or `util.format_rel_time` in standalone mode.
function M.ago(unix_secs: number, now_secs: number): string
	if type(unix_secs) ~= "number" or unix_secs <= 0 then
		return ""
	end
	local h = host()
	if h then
		return h.ago(unix_secs, { now = now_secs, form = "compact" })
	end
	return util.format_rel_time(unix_secs * 1000, now_secs * 1000)
end

return M
