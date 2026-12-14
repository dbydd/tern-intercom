--!strict
-- Incremental Server-Sent Events (SSE) parser for `tern.fetch(..., { stream = ... })`.
-- Pure Luau (no `tern` global) so it can be unit-tested directly with `luau`.

export type SseEvent = {
	event: string,
	data: string,
	id: string?,
	retry: number?,
}

export type SseParser = {
	buffer: string,
	event_name: string?,
	data_lines: { string },
	last_id: string?,
	retry_ms: number?,
	max_buffer_bytes: number,
	overflowed: boolean,
}

local DEFAULT_MAX_BUFFER = 1024 * 1024 -- 1 MiB safety guard

local M = {}

function M.new(max_buffer_bytes: number?): SseParser
	return {
		buffer = "",
		event_name = nil,
		data_lines = {},
		last_id = nil,
		retry_ms = nil,
		max_buffer_bytes = if type(max_buffer_bytes) == "number" and max_buffer_bytes > 0
			then max_buffer_bytes
			else DEFAULT_MAX_BUFFER,
		overflowed = false,
	}
end

local function flush_event(parser: SseParser, out: { SseEvent })
	if #parser.data_lines == 0 then
		parser.event_name = nil
		parser.retry_ms = nil
		return
	end
	local ev: SseEvent = {
		event = parser.event_name or "message",
		data = table.concat(parser.data_lines, "\n"),
		id = parser.last_id,
		retry = parser.retry_ms,
	}
	table.insert(out, ev)
	parser.event_name = nil
	parser.data_lines = {}
	parser.retry_ms = nil
end

local function process_line(parser: SseParser, raw_line: string, out: { SseEvent })
	local line = raw_line
	if string.sub(line, -1) == "\r" then
		line = string.sub(line, 1, -2)
	end

	-- Blank line dispatches the accumulated event.
	if line == "" then
		flush_event(parser, out)
		return
	end

	-- Comment line (`: ping`) is ignored.
	if string.sub(line, 1, 1) == ":" then
		return
	end

	local colon = string.find(line, ":", 1, true)
	local field: string
	local value: string
	if colon then
		field = string.sub(line, 1, colon - 1)
		value = string.sub(line, colon + 1)
		if string.sub(value, 1, 1) == " " then
			value = string.sub(value, 2)
		end
	else
		field = line
		value = ""
	end

	if field == "data" then
		table.insert(parser.data_lines, value)
	elseif field == "event" then
		parser.event_name = if value ~= "" then value else nil
	elseif field == "id" then
		if not string.find(value, "\0", 1, true) then
			parser.last_id = value
		end
	elseif field == "retry" then
		if string.match(value, "^%d+$") then
			parser.retry_ms = tonumber(value)
		end
	end
end

--- Feed a streamed chunk of bytes and return any complete SSE events decoded so far.
function M.feed(parser: SseParser, chunk: string): { SseEvent }
	local out: { SseEvent } = {}
	if chunk == "" then
		return out
	end

	parser.buffer ..= chunk
	if #parser.buffer > parser.max_buffer_bytes then
		parser.overflowed = true
		parser.buffer = ""
		parser.event_name = nil
		parser.data_lines = {}
		parser.retry_ms = nil
		return out
	end

	local pos = 1
	while true do
		local nl = string.find(parser.buffer, "\n", pos, true)
		if not nl then
			break
		end
		local line = string.sub(parser.buffer, pos, nl - 1)
		process_line(parser, line, out)
		pos = nl + 1
	end

	if pos > 1 then
		parser.buffer = string.sub(parser.buffer, pos)
	end

	return out
end

--- Flush any trailing unterminated event when the stream ends.
function M.finish(parser: SseParser): { SseEvent }
	local out: { SseEvent } = {}
	if parser.buffer ~= "" then
		process_line(parser, parser.buffer, out)
		parser.buffer = ""
	end
	flush_event(parser, out)
	return out
end

return M
