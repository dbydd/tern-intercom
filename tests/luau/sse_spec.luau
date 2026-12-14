--!strict

local sse = require("../../lib/sse")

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

test("parses basic named event and default message event", function()
	local p = sse.new()
	local evs = sse.feed(p, "event: rpc\nid: 42\ndata: {\"op\":\"ping\"}\n\ndata: hello\n\n")
	assert_eq(#evs, 2, "event count")
	assert_eq(evs[1].event, "rpc", "event 1 name")
	assert_eq(evs[1].id, "42", "event 1 id")
	assert_eq(evs[1].data, "{\"op\":\"ping\"}", "event 1 data")
	assert_eq(evs[2].event, "message", "event 2 default name")
	assert_eq(evs[2].data, "hello", "event 2 data")
	assert_eq(evs[2].id, "42", "last_id persists")
end)

test("handles split chunks across arbitrary boundaries and CRLF", function()
	local p = sse.new()
	local e1 = sse.feed(p, ": ping\r\n\r\neve")
	assert_eq(#e1, 0, "comment only produces no event")
	local e2 = sse.feed(p, "nt: rpc\r\ndata: line1\r")
	assert_eq(#e2, 0, "incomplete event")
	local e3 = sse.feed(p, "\ndata: line2\r\nretry: 3000\r\n\r\n")
	assert_eq(#e3, 1, "dispatched after blank line")
	assert_eq(e3[1].event, "rpc", "event name")
	assert_eq(e3[1].data, "line1\nline2", "multi-line data joined by LF")
	assert_eq(e3[1].retry, 3000, "retry parsed")
end)

test("ignores comments and blank events without data", function()
	local p = sse.new()
	local evs = sse.feed(p, ": heartbeat\n\nevent: empty\n\n: another\ndata: ok\n\n")
	assert_eq(#evs, 1, "only non-empty data event")
	assert_eq(evs[1].event, "message", "event name cleared on empty dispatch")
	assert_eq(evs[1].data, "ok", "data")
end)

test("strips only a single leading space after colon", function()
	local p = sse.new()
	local evs = sse.feed(p, "data:  two spaces\n\n")
	assert_eq(#evs, 1, "one event")
	assert_eq(evs[1].data, " two spaces", "only one leading space stripped")
end)

test("guards against oversized buffer without crashing", function()
	local p = sse.new(32)
	local evs = sse.feed(p, string.rep("x", 64))
	assert_eq(#evs, 0, "no events on overflow")
	assert_true(p.overflowed, "overflow flag set")
	local recovered = sse.feed(p, "data: recovered\n\n")
	assert_eq(#recovered, 1, "parser recovers for next event")
	assert_eq(recovered[1].data, "recovered", "recovered data")
end)

test("finish flushes trailing unterminated event", function()
	local p = sse.new()
	local e1 = sse.feed(p, "event: close\ndata: bye")
	assert_eq(#e1, 0, "not flushed yet")
	local e2 = sse.finish(p)
	assert_eq(#e2, 1, "flushed on finish")
	assert_eq(e2[1].event, "close", "close event")
	assert_eq(e2[1].data, "bye", "bye data")
end)

print(string.format("sse_spec: %d passed, %d failed", passed, failed))
if failed > 0 then
	error("sse_spec failed")
end
