import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCompanionServer, type RunningCompanion } from "../../server/http.ts";
import type { BoardSnapshot, RpcRequest } from "../../server/types.ts";

const tempDirs: string[] = [];
const servers: RunningCompanion[] = [];
let windowSeq = 0;

function makeTempDir(prefix = "intercom-carly-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (servers.length > 0) {
		servers.pop()?.stop();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

interface MockWindowHarness {
	rpcCalls: RpcRequest[];
	waitForRpc: (
		method: string,
		predicate?: (req: RpcRequest) => boolean,
		fromIndex?: number,
	) => Promise<RpcRequest>;
	close: () => Promise<void>;
	sync: (agents: Array<Record<string, unknown>>, extra?: Record<string, unknown>) => Promise<void>;
	event: (type: string, payload: Record<string, unknown>) => Promise<void>;
}

async function attachMockWindow(
	comp: RunningCompanion,
	sessionId: number,
	onRpc: (req: RpcRequest) => { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } },
	opts: { windowId?: string } = {},
): Promise<MockWindowHarness> {
	const base = `http://${comp.info.host}:${comp.info.port}`;
	const headers = { "x-intercom-token": comp.info.token };
	const rpcCalls: RpcRequest[] = [];
	const repliedRpcCalls: RpcRequest[] = [];
	const rpcWaiters = new Set<() => void>();
	const connId = `conn-${++windowSeq}`;
	const windowId = opts.windowId ?? "win-carly";
	const notifyRpc = () => {
		for (const check of [...rpcWaiters]) check();
	};

	const controller = new AbortController();
	const streamResp = await fetch(`${base}/bridge/stream?window_id=${windowId}&conn_id=${connId}`, {
		headers,
		signal: controller.signal,
	});
	const reader = streamResp.body!.getReader();
	const decoder = new TextDecoder();

	let buffer = "";
	const pump = (async () => {
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let idx: number;
				while ((idx = buffer.indexOf("\n\n")) >= 0) {
					const block = buffer.slice(0, idx);
					buffer = buffer.slice(idx + 2);
					let evType = "message";
					let data = "";
					for (const line of block.split("\n")) {
						if (line.startsWith("event:")) evType = line.slice(6).trim();
						else if (line.startsWith("data:")) data += line.slice(5).trim();
					}
					if (evType === "rpc" && data) {
						const req = JSON.parse(data) as RpcRequest;
						rpcCalls.push(req);
						const reply = onRpc(req);
						await fetch(`${base}/bridge/reply`, {
							method: "POST",
							headers: { ...headers, "content-type": "application/json" },
							body: JSON.stringify({ id: req.id, ...reply }),
						});
						repliedRpcCalls.push(req);
						notifyRpc();
					}
				}
			}
		} catch {
			// Stream aborted on cleanup.
		}
	})();

	const sync = async (agents: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => {
		const res = await fetch(`${base}/bridge/sync`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify({
				window_id: windowId,
				conn_id: connId,
				session_id: sessionId,
				focused_pane: agents[0]?.pane ?? 1,
				agents,
				...extra,
			}),
		});
		expect(res.status).toBe(200);
	};

	const event = async (type: string, payload: Record<string, unknown>) => {
		const res = await fetch(`${base}/bridge/event`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify({
				window_id: windowId,
				conn_id: connId,
				session_id: sessionId,
				type,
				payload,
			}),
		});
		expect(res.status).toBe(200);
	};

	const waitForRpc: MockWindowHarness["waitForRpc"] = (method, predicate = () => true, fromIndex = 0) => {
		const find = () => repliedRpcCalls.find((req, index) => index >= fromIndex && req.method === method && predicate(req));
		const existing = find();
		if (existing) return Promise.resolve(existing);
		const { promise, resolve } = Promise.withResolvers<RpcRequest>();
		const check = () => {
			const found = find();
			if (!found) return;
			rpcWaiters.delete(check);
			resolve(found);
		};
		rpcWaiters.add(check);
		return promise;
	};

	return {
		rpcCalls,
		waitForRpc,
		sync,
		event,
		close: async () => {
			controller.abort();
			try {
				await reader.cancel();
			} catch {
				// ignore
			}
			await pump;
		},
	};
}

async function apiJson(
	comp: RunningCompanion,
	method: string,
	path: string,
	sessionId: number,
	body?: unknown,
	extraHeaders: Record<string, string> = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
	const base = `http://${comp.info.host}:${comp.info.port}`;
	const resp = await fetch(`${base}${path}`, {
		method,
		headers: {
			"x-intercom-token": comp.info.token,
			"x-tern-session": String(sessionId),
			...extraHeaders,
			...(body !== undefined ? { "content-type": "application/json" } : {}),
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const data = (await resp.json()) as Record<string, unknown>;
	return { status: resp.status, data };
}

function startCarlyServer(): RunningCompanion {
	const comp = startCompanionServer({
		dataDir: makeTempDir(),
		heartbeatMs: 0,
		orphanTimeoutMs: 0,
		writeServerFile: false,
	});
	servers.push(comp);
	return comp;
}

function carlyRpcHandler(
	req: RpcRequest,
): { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } } {
	if (req.method === "carly.ask") return { ok: true, result: { queued: true } };
	if (req.method === "agents.ask") {
		return { ok: true, result: { delivered: true, status: "accepted", transport: "native" } };
	}
	return { ok: false, error: { code: "UNKNOWN", message: req.method } };
}

function carlyAsks(harness: MockWindowHarness): RpcRequest[] {
	return harness.rpcCalls.filter((req) => req.method === "carly.ask");
}

function deliveriesOf(value: unknown): Array<Record<string, unknown>> {
	return Array.isArray(value)
		? value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
		: [];
}

function carlySenderOf(message: Record<string, unknown>): unknown {
	const meta = message.meta;
	if (typeof meta !== "object" || meta === null || !("carly_sender" in meta)) return undefined;
	return meta.carly_sender;
}

function ackAcked(data: Record<string, unknown>): unknown {
	const ack = data.ack;
	if (typeof ack !== "object" || ack === null || !("acked" in ack)) return undefined;
	return ack.acked;
}

function receiptsOf(data: Record<string, unknown>): Array<Record<string, unknown>> {
	const ack = data.ack;
	if (typeof ack !== "object" || ack === null || !("receipts" in ack) || !Array.isArray(ack.receipts)) return [];
	return deliveriesOf(ack.receipts);
}

function findCarlyDelivery(deliveries: unknown): Record<string, unknown> {
	expect(Array.isArray(deliveries)).toBe(true);
	const found = deliveriesOf(deliveries).find((d) => d.target_alias === "carly");
	expect(found).toBeDefined();
	return found!;
}

function findAgentDelivery(deliveries: unknown, pane: number): Record<string, unknown> {
	expect(Array.isArray(deliveries)).toBe(true);
	const found = deliveriesOf(deliveries).find((d) => d.target_pane === pane);
	expect(found).toBeDefined();
	return found!;
}

function historyForThread(
	comp: RunningCompanion,
	sessionId: number,
	threadId: string,
): Array<Record<string, unknown>> {
	const history = comp.service.readHistory(null, sessionId, { thread_id: threadId, limit: 200 });
	return history.messages as unknown as Array<Record<string, unknown>>;
}

function replyIdFrom(data: Record<string, unknown>): string {
	if (typeof data.message_id !== "string") throw new Error("Expected reply message_id");
	return data.message_id;
}

async function carlyInbox(
	comp: RunningCompanion,
	sessionId: number,
): Promise<{ status: number; data: Record<string, unknown>; items: Array<Record<string, unknown>> }> {
	const res = await apiJson(comp, "GET", "/api/carly/inbox", sessionId);
	return { ...res, items: deliveriesOf(res.data.messages) };
}

function inboxMessageIds(items: Array<Record<string, unknown>>): string[] {
	return items.map((item) => String(item.message_id ?? item.id ?? ""));
}

async function connectMcpClient(
	comp: RunningCompanion,
	opts: { headers?: Record<string, string> } = {},
): Promise<{
	call: (
		name: string,
		args?: Record<string, unknown>,
	) => Promise<{ data: Record<string, unknown>; isError: boolean; text: string }>;
}> {
	const base = `http://${comp.info.host}:${comp.info.port}`;
	const headers: Record<string, string> = {
		"x-intercom-token": comp.info.token,
		"content-type": "application/json",
		...(opts.headers ?? {}),
	};
	let mcpSessionId = "";
	let nextId = 1;
	const request = async (method: string, params: Record<string, unknown>) => {
		const resp = await fetch(`${base}/mcp`, {
			method: "POST",
			headers: {
				...headers,
				...(mcpSessionId ? { "mcp-session-id": mcpSessionId } : {}),
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
		});
		const sid = resp.headers.get("mcp-session-id");
		if (sid) mcpSessionId = sid;
		expect(resp.status).toBe(200);
		return (await resp.json()) as {
			error?: { code: number; message: string };
			result?: { content?: Array<{ type: string; text: string }>; isError?: boolean };
		};
	};
	const init = await request("initialize", {
		protocolVersion: "2025-03-26",
		capabilities: {},
		clientInfo: { name: "carly-test" },
	});
	expect(init.error).toBeUndefined();
	expect(mcpSessionId).not.toBe("");
	return {
		call: async (name, args = {}) => {
			const resp = await request("tools/call", { name, arguments: args });
			const text = resp.result?.content?.[0]?.text ?? "";
			let data: Record<string, unknown> = {};
			if (!resp.result?.isError) {
				try {
					const parsed = JSON.parse(text) as unknown;
					data = parsed && typeof parsed === "object" && !Array.isArray(parsed)
						? (parsed as Record<string, unknown>)
						: { value: parsed };
				} catch {
					data = { text };
				}
			}
			return { data, isError: resp.result?.isError === true, text };
		},
	};
}

describe("Carly public HTTP/service contracts", () => {
	test("spawn + agent_wait + agent_status: event-driven completion, idempotent repeat wait, timeout + watch_carly, and failure boundaries", async () => {
		const comp = startCompanionServer({
			dataDir: makeTempDir(),
			heartbeatMs: 0,
			orphanTimeoutMs: 0,
			writeServerFile: false,
		});
		servers.push(comp);
		const sessionId = 4;
		let nextPane = 500;

		const win = await attachMockWindow(comp, sessionId, (req) => {
			if (req.method === "agents.start") {
				const pane = ++nextPane;
				return {
					ok: true,
					result: {
						pane,
						parked: req.params.parked === true,
						session_id: sessionId,
						...(typeof req.params.notify_carly === "string" ? { carly_task_id: 77 } : {}),
					},
				};
			}
			if (req.method === "agents.watch_carly") {
				return { ok: true, result: { ok: true, pane: req.params.pane, carly_task_id: 88 } };
			}
			return { ok: false, error: { code: "UNKNOWN", message: req.method } };
		});

		await win.sync([{ pane: 10, cwd: "/repo", state: "idle", session: sessionId, focused: true }]);

		// 1. Spawn with optional native notify_carly -> returns carly_task_id without polling.
		const spawned = await apiJson(comp, "POST", "/api/agents/spawn", sessionId, {
			cwd: "/repo",
			prompt: "Run checks",
			alias: "worker-1",
			notify_carly: "worker-1 finished",
		});
		expect(spawned.status).toBe(200);
		expect(spawned.data.pane).toBe(501);
		expect(spawned.data.carly_task_id).toBe(77);

		// 2. Status while running reports completed=false.
		const stRunning = await apiJson(comp, "POST", "/api/agents/status", sessionId, { target: "worker-1" });
		expect(stRunning.status).toBe(200);
		expect(stRunning.data.completed).toBe(false);
		expect(stRunning.data.state).toBe("working");

		// 3. Event-driven wait resolves immediately when agent_finished fires.
		const waitPromise = apiJson(comp, "POST", "/api/agents/wait", sessionId, {
			target: 501,
			timeout_ms: 5000,
		});
		await Bun.sleep(15);
		await win.event("agent_finished", {
			pane: 501,
			session: sessionId,
			result: "done",
			last_message: "All tests green",
		});
		const waited = await waitPromise;
		expect(waited.status).toBe(200);
		expect(waited.data.completed).toBe(true);
		expect(waited.data.timed_out).toBe(false);
		expect(waited.data.result).toBe("done");
		expect(waited.data.last_message).toBe("All tests green");
		expect(typeof waited.data.finished_at).toBe("number");

		// 4. Duplicate / idempotent wait on already-finished pane returns immediately with same result.
		const waitedAgain = await apiJson(comp, "POST", "/api/agents/wait", sessionId, {
			target: "worker-1",
			timeout_ms: 5000,
		});
		expect(waitedAgain.status).toBe(200);
		expect(waitedAgain.data.completed).toBe(true);
		expect(waitedAgain.data.timed_out).toBe(false);
		expect(waitedAgain.data.result).toBe("done");
		expect(waitedAgain.data.last_message).toBe("All tests green");

		// 5. Timeout boundary on a running pane returns timed_out=true and arms native watch_carly when requested.
		const slowSpawn = await apiJson(comp, "POST", "/api/agents/spawn", sessionId, {
			cwd: "/repo",
			prompt: "Long job",
			alias: "worker-slow",
		});
		expect(slowSpawn.status).toBe(200);
		const timedOut = await apiJson(comp, "POST", "/api/agents/wait", sessionId, {
			target: "worker-slow",
			timeout_ms: 60,
			notify_carly: "slow job finished",
		});
		expect(timedOut.status).toBe(200);
		expect(timedOut.data.completed).toBe(false);
		expect(timedOut.data.timed_out).toBe(true);
		expect(timedOut.data.carly_task_id).toBe(88);

		// 6. Failure boundary: unknown target fails cleanly instead of hanging.
		const unknownWait = await apiJson(comp, "POST", "/api/agents/wait", sessionId, {
			target: "does-not-exist",
			timeout_ms: 500,
		});
		expect(unknownWait.status).toBe(400);

		const unknownStatus = await apiJson(comp, "POST", "/api/agents/status", sessionId, {
			target: 999999,
		});
		expect(unknownStatus.status).toBe(400);

		await win.close();
	});

	test("send + message_status: stable message_id, accepted/delivered/acked/failed semantics, and idempotency_key deduplication", async () => {
		const comp = startCompanionServer({
			dataDir: makeTempDir(),
			heartbeatMs: 0,
			orphanTimeoutMs: 0,
			writeServerFile: false,
		});
		servers.push(comp);
		const sessionId = 7;

		let askMode: "ok" | "exited" = "ok";
		let askCalls = 0;

		const win = await attachMockWindow(comp, sessionId, (req) => {
			if (req.method === "agents.ask") {
				askCalls++;
				if (askMode === "exited") {
					return { ok: false, error: { code: "AGENT_EXITED", message: "agent has exited" } };
				}
				return { ok: true, result: { delivered: true, status: "accepted", transport: "native" } };
			}
			return { ok: false, error: { code: "UNKNOWN", message: req.method } };
		});

		await win.sync([
			{ pane: 20, cwd: "/repo", state: "idle", session: sessionId, focused: true },
			{ pane: 21, cwd: "/repo", state: "working", session: sessionId },
			{ pane: 22, cwd: "/repo", state: "idle", session: sessionId },
		]);
		comp.service.registerAgent({ pane: 20, alias: "idle-peer" }, sessionId);
		comp.service.registerAgent({ pane: 21, alias: "busy-peer" }, sessionId);
		comp.service.registerAgent({ pane: 22, alias: "gone-peer" }, sessionId);

		// 1. Accepted (queued/pushing on idle pane before working edge) + idempotent retry returns same message_id without double push.
		const s1 = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			from_label: "carly",
			to: "idle-peer",
			body: "Check build",
			idempotency_key: "carly-key-1",
		});
		expect(s1.status).toBe(200);
		expect(typeof s1.data.message_id).toBe("string");
		expect(s1.data.delivery_status).toBe("accepted");
		const d1 = (s1.data.deliveries as Array<Record<string, unknown>>)[0]!;
		expect(d1.delivery_state).toBe("accepted");
		expect(d1.transport).toBe("native");
		expect(d1.receipt).toBe("accepted");
		expect(askCalls).toBe(1);

		const s1Dup = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			from_label: "carly",
			to: "idle-peer",
			body: "Check build",
			idempotency_key: "carly-key-1",
		});
		expect(s1Dup.status).toBe(200);
		expect(s1Dup.data.message_id).toBe(s1.data.message_id);
		expect(s1Dup.data.deduplicated).toBe(true);
		expect(askCalls).toBe(1);

		// 2. Transition accepted -> delivered when pane starts working, and verify via message_status.
		await win.event("agent_state", { pane: 20, session: sessionId, old: "idle", new: "working" });
		const stDelivered = await apiJson(comp, "POST", "/api/messages/status", sessionId, {
			message_id: s1.data.message_id,
		});
		expect(stDelivered.status).toBe(200);
		expect(stDelivered.data.delivery_status).toBe("delivered");
		expect((stDelivered.data.ack as Record<string, unknown>).delivered_count).toBe(1);

		// 3. Delivered + explicit ack info when recipient reads inbox / marks read (inbox_only path -> acked_at populated).
		const s2 = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			from_label: "carly",
			to: "busy-peer",
			body: "Direct fyi",
			delivery: "inbox_only",
		});
		expect(s2.status).toBe(200);
		expect(s2.data.delivery_status).toBe("accepted");
		expect((s2.data.ack as Record<string, unknown>).acked).toBe(false);

		const ackRes = await apiJson(comp, "POST", "/api/messages/read", sessionId, {
			pane: 21,
			message_ids: [s2.data.message_id],
		});
		expect(ackRes.status).toBe(200);

		const stAcked = await apiJson(comp, "POST", "/api/messages/status", sessionId, {
			message_id: s2.data.message_id,
		});
		expect(stAcked.status).toBe(200);
		expect(stAcked.data.delivery_status).toBe("delivered");
		const ackObj = stAcked.data.ack as Record<string, unknown>;
		expect(ackObj.acked).toBe(true);
		expect(ackObj.acked_count).toBe(1);
		expect(typeof ackObj.acked_at).toBe("number");

		// 4. Failed delivery distinguishes delivery_status="failed" + error text.
		askMode = "exited";
		const sFail = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			from_label: "carly",
			to: "gone-peer",
			body: "Are you there?",
		});
		expect(sFail.status).toBe(200);
		expect(sFail.data.delivery_status).toBe("failed");
		const dFail = (sFail.data.deliveries as Array<Record<string, unknown>>)[0]!;
		expect(dFail.delivery_state).toBe("failed");
		expect(String(dFail.error)).toContain("exited");
		expect((sFail.data.ack as Record<string, unknown>).failed_count).toBe(1);

		// 5. Failure boundaries: unknown message_id and unknown recipient return HTTP 400.
		const badMsg = await apiJson(comp, "POST", "/api/messages/status", sessionId, { message_id: "msg_missing" });
		expect(badMsg.status).toBe(400);

		const badRecipient = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			from_label: "carly",
			to: "no-such-agent",
			body: "hi",
		});
		expect(badRecipient.status).toBe(400);

		await win.close();
	});

	test("board update, move, claim, close: Markdown board compatibility, failure checks, and idempotent repeats", async () => {
		const comp = startCompanionServer({
			dataDir: makeTempDir(),
			heartbeatMs: 0,
			orphanTimeoutMs: 0,
			writeServerFile: false,
		});
		servers.push(comp);
		const sessionId = 9;

		const board: BoardSnapshot = {
			path: "/repo/TODO.md",
			phase: "ready",
			open: 2,
			done: 0,
			lanes: [
				{
					id: "lane_todo",
					title: "Todo",
					complete: false,
					cards: [
						{ id: "c1", text: "Wire Carly board API", done: false, tags: ["backend"], due: null },
						{ id: "c2", text: "Wire Carly send API", done: false, tags: [], due: null },
					],
				},
				{ id: "lane_doing", title: "Doing", complete: false, cards: [] },
				{ id: "lane_done", title: "Done", complete: true, cards: [] },
			],
		};

		const recalc = () => {
			let open = 0;
			let done = 0;
			for (const lane of board.lanes) {
				for (const c of lane.cards) {
					if (c.done) done++;
					else open++;
				}
			}
			board.open = open;
			board.done = done;
		};
		const cloneBoard = () => JSON.parse(JSON.stringify(board)) as BoardSnapshot;
		const findCard = (id: string) => {
			for (const lane of board.lanes) {
				const idx = lane.cards.findIndex((c) => c.id === id);
				if (idx >= 0) return { lane, idx, card: lane.cards[idx]! };
			}
			return null;
		};

		const rpcCounts: Record<string, number> = {};
		const win = await attachMockWindow(comp, sessionId, (req) => {
			rpcCounts[req.method] = (rpcCounts[req.method] ?? 0) + 1;
			if (req.method === "board.read") {
				return { ok: true, result: cloneBoard() };
			}
			if (req.method === "board.edit") {
				const found = findCard(String(req.params.card_id));
				if (!found) return { ok: false, error: { code: "NOT_FOUND", message: "card not found" } };
				if (typeof req.params.text === "string") found.card.text = req.params.text;
				if (Array.isArray(req.params.tags)) found.card.tags = req.params.tags.map(String);
				if (req.params.due === false) found.card.due = null;
				else if (typeof req.params.due === "string") found.card.due = req.params.due;
				return { ok: true, result: { edited: true, snapshot: cloneBoard() } };
			}
			if (req.method === "board.move") {
				const found = findCard(String(req.params.card_id));
				const dst = board.lanes.find((l) => l.title === req.params.lane || l.id === req.params.lane);
				if (!found || !dst) return { ok: false, error: { code: "NOT_FOUND", message: "card or lane not found" } };
				found.lane.cards.splice(found.idx, 1);
				if (dst.complete) found.card.done = true;
				else found.card.done = false;
				dst.cards.push(found.card);
				recalc();
				return { ok: true, result: { moved: true, snapshot: cloneBoard() } };
			}
			if (req.method === "board.check") {
				const found = findCard(String(req.params.card_id));
				if (!found) return { ok: false, error: { code: "NOT_FOUND", message: "card not found" } };
				found.card.done = req.params.done === true;
				if (found.card.done) {
					const doneLane = board.lanes.find((l) => l.complete);
					if (doneLane && doneLane !== found.lane) {
						found.lane.cards.splice(found.idx, 1);
						doneLane.cards.push(found.card);
					}
				}
				recalc();
				return { ok: true, result: { checked: true, snapshot: cloneBoard() } };
			}
			return { ok: false, error: { code: "UNKNOWN", message: req.method } };
		});

		await win.sync([{ pane: 30, cwd: "/repo", state: "idle", session: sessionId, focused: true }]);
		comp.service.updateSettings({ default_board_path: "/repo/TODO.md" }, sessionId);

		// 1. Update existing card by unified `card` substring (edit text + tags + due).
		const upd = await apiJson(comp, "POST", "/api/board/update", sessionId, {
			card: "Wire Carly board",
			text: "Wire Carly board API v2",
			tags: ["backend", "p0"],
			due: "2026-12-25",
		});
		expect(upd.status).toBe(200);
		expect(upd.data.ok).toBe(true);
		expect(upd.data.card_id).toBe("c1");
		expect(upd.data.changed).toBe(true);

		// 2. Claim card -> tags owner-carly and moves to Doing; repeated claim is idempotent without extra edits/moves.
		const cl1 = await apiJson(comp, "POST", "/api/board/claim", sessionId, {
			card: "c1",
			owner: "carly",
			from_label: "carly",
		});
		expect(cl1.status).toBe(200);
		expect(cl1.data.tag).toBe("owner-carly");
		expect(cl1.data.lane).toBe("Doing");
		expect(cl1.data.already_claimed).toBe(false);

		const editBefore = rpcCounts["board.edit"] ?? 0;
		const moveBefore = rpcCounts["board.move"] ?? 0;
		const cl2 = await apiJson(comp, "POST", "/api/board/claim", sessionId, {
			card: "c1",
			owner: "carly",
			from_label: "carly",
		});
		expect(cl2.status).toBe(200);
		expect(cl2.data.already_claimed).toBe(true);
		expect(rpcCounts["board.edit"]).toBe(editBefore);
		expect(rpcCounts["board.move"]).toBe(moveBefore);

		// 3. Move to same lane is idempotent (already_in_lane=true, changed=false).
		const mvSame = await apiJson(comp, "POST", "/api/board/update", sessionId, {
			op: "move",
			card: "c1",
			lane: "Doing",
		});
		expect(mvSame.status).toBe(200);
		expect(mvSame.data.already_in_lane).toBe(true);
		expect(mvSame.data.changed).toBe(false);

		// 4. Close card -> checks done + moves to Done; repeated close is idempotent (already_closed=true, changed=false).
		const close1 = await apiJson(comp, "POST", "/api/board/update", sessionId, {
			op: "close",
			card: "c1",
		});
		expect(close1.status).toBe(200);
		expect(close1.data.closed).toBe(true);
		expect(close1.data.already_closed).toBe(false);
		expect(close1.data.done).toBe(true);
		expect(close1.data.lane).toBe("Done");

		const checkBefore = rpcCounts["board.check"] ?? 0;
		const close2 = await apiJson(comp, "POST", "/api/board/update", sessionId, {
			op: "close",
			card: "c1",
		});
		expect(close2.status).toBe(200);
		expect(close2.data.closed).toBe(true);
		expect(close2.data.already_closed).toBe(true);
		expect(close2.data.changed).toBe(false);
		expect(rpcCounts["board.check"]).toBe(checkBefore);

		// 5. Failure boundaries: unknown card, ambiguous match, nonexistent lane, empty update.
		const badCard = await apiJson(comp, "POST", "/api/board/update", sessionId, { op: "close", card: "missing-card" });
		expect(badCard.status).toBe(400);

		const ambig = await apiJson(comp, "POST", "/api/board/update", sessionId, { op: "move", card: "Wire Carly", lane: "Doing" });
		expect(ambig.status).toBe(400);

		const badLane = await apiJson(comp, "POST", "/api/board/claim", sessionId, { card: "c2", owner: "carly", lane: "NoSuchLane" });
		expect(badLane.status).toBe(400);

		const emptyUpdate = await apiJson(comp, "POST", "/api/board/update", sessionId, { card: "c2" });
		expect(emptyUpdate.status).toBe(400);

		await win.close();
	});

	test("send targets and unaddressed posts: explicit @carly works without agents, CJK/duplicates dedupe, and notes/broadcast never wake Carly", async () => {
		const comp = startCarlyServer();
		const sessionId = 1;
		const win = await attachMockWindow(comp, sessionId, carlyRpcHandler, { windowId: "win-carly-routing" });
		await win.sync([]);

		// 1. No other live agents: explicit `to: "@carly"` queues natively and reports a Carly delivery.
		const chatSend = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			to: "@carly",
			from_label: "human",
			human: true,
			body: "Hello Carly without agents",
		});
		expect(chatSend.status).toBe(200);
		expect(chatSend.data.kind).toBe("request");
		expect(chatSend.data.delivery_status).toBe("delivered");
		expect(chatSend.data.ack).toMatchObject({ acked: false });
		const chatDelivery = findCarlyDelivery(chatSend.data.deliveries);
		expect(chatDelivery.target_pane).toBeNull();
		expect(chatDelivery.target_alias).toBe("carly");
		expect(chatDelivery.status).toBe("delivered");
		expect(chatDelivery.ack).toMatchObject({ acked: false });
		expect(carlyAsks(win)).toHaveLength(1);
		expect(carlyAsks(win)[0]!.params).toMatchObject({
			session_id: sessionId,
			message_id: chatSend.data.message_id,
			thread_id: chatSend.data.thread_id,
			body: "Hello Carly without agents",
			source: "external",
			from_label: "human",
			from_pane: null,
		});

		// 2. Unaddressed CJK + duplicate mentions collapse to one Carly request with targets preserved as an array.
		const cjkSend = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			from_label: "human",
			human: true,
			body: "请@carly看看，再问@carly。",
		});
		expect(cjkSend.status).toBe(200);
		expect(cjkSend.data.kind).toBe("request");
		expect(carlyAsks(win)).toHaveLength(2);
		expect(carlyAsks(win)[1]!.params).toMatchObject({
			session_id: sessionId,
			message_id: cjkSend.data.message_id,
			thread_id: cjkSend.data.thread_id,
			body: "请@carly看看，再问@carly。",
			source: "external",
			from_pane: null,
		});
		expect(cjkSend.data.deliveries).toHaveLength(1);

		// 3. Notes, explicit @note, escaped mentions and bare @all never implicitly wake Carly.
		for (const body of [
			{ body: "plain note" },
			{ to: "@note", body: "@carly stays a note" },
			{ body: String.raw`\@carly escaped note` },
		]) {
			const before = carlyAsks(win).length;
			const note = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
				from_label: "human",
				human: true,
				...body,
			});
			expect(note.status).toBe(200);
			expect(carlyAsks(win)).toHaveLength(before);
			expect(deliveriesOf(note.data.deliveries).some((d) => d.target_alias === "carly")).toBe(false);
		}

		// 4. Add a live agent and verify broadcast + explicit Carly keeps both deliveries and receipts.
		await win.sync([{ pane: 30, cwd: "/repo", state: "idle", session: sessionId, focused: true }]);
		comp.service.registerAgent({ pane: 30, alias: "worker" }, sessionId);

		const directBefore = carlyAsks(win).length;
		const mixed = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			from_label: "human",
			human: true,
			targets: [30, "@carly"],
			body: "Direct mix",
		});
		expect(mixed.status).toBe(200);
		expect(carlyAsks(win)).toHaveLength(directBefore + 1);
		const mixedAgent = findAgentDelivery(mixed.data.deliveries, 30);
		expect(mixedAgent.transport).toBe("native");
		expect(mixedAgent.receipt).toBe("accepted");
		const mixedCarly = findCarlyDelivery(mixed.data.deliveries);
		expect(mixedCarly.target_pane).toBeNull();
		expect(mixedCarly.target_alias).toBe("carly");
		const mixedStatus = await apiJson(comp, "POST", "/api/messages/status", sessionId, {
			message_id: mixed.data.message_id,
		});
		expect(mixedStatus.status).toBe(200);
		const receipts = receiptsOf(mixedStatus.data);
		expect(receipts.some((r) => r.target_pane === 30 && r.receipt === "accepted" && r.transport === "native")).toBe(true);
		expect(receipts.some((r) => r.target_alias === "carly" && r.target_pane === null)).toBe(true);

		// Free pane 30 by letting its admitted batch start working.
		await win.event("agent_state", { pane: 30, session: sessionId, old: "idle", new: "working" });

		const allBefore = carlyAsks(win).length;
		const broadcast = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			from_label: "human",
			human: true,
			body: "@all standup only",
		});
		expect(broadcast.status).toBe(200);
		expect(carlyAsks(win)).toHaveLength(allBefore);
		expect(findAgentDelivery(broadcast.data.deliveries, 30).target_pane).toBe(30);

		const mixedAll = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			from_label: "human",
			human: true,
			targets: ["@all", "@carly"],
			body: "Broadcast plus Carly",
		});
		expect(mixedAll.status).toBe(200);
		expect(carlyAsks(win)).toHaveLength(allBefore + 1);
		expect(findAgentDelivery(mixedAll.data.deliveries, 30).receipt).toBe("accepted");
		expect(findCarlyDelivery(mixedAll.data.deliveries).target_alias).toBe("carly");

		const postAll = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			from_label: "human",
			human: true,
			body: "@all @carly from post",
		});
		expect(postAll.status).toBe(200);
		expect(carlyAsks(win)).toHaveLength(allBefore + 2);
		expect(carlyAsks(win)[allBefore + 1]!.params).toMatchObject({
			message_id: postAll.data.message_id,
			source: "external",
		});
		expect(findAgentDelivery(postAll.data.deliveries, 30).target_pane).toBe(30);
		expect(findCarlyDelivery(postAll.data.deliveries).target_alias).toBe("carly");

		await win.close();
	});

	test("carly.ask source classification: chat, agent and external, with spoofed metadata/human unable to impersonate Carly or owner", async () => {
		const comp = startCarlyServer();
		const sessionId = 2;
		const win = await attachMockWindow(comp, sessionId, carlyRpcHandler, { windowId: "win-carly-sources" });
		await win.sync([
			{ pane: 40, cwd: "/repo", state: "working", session: sessionId, focused: true },
			{ pane: 41, cwd: "/repo", state: "working", session: sessionId },
		]);
		comp.service.registerAgent({ pane: 40, alias: "agent-40" }, sessionId);
		comp.service.registerAgent({ pane: 41, alias: "agent-41" }, sessionId);

		// 1. Chat source comes from the bound host block, not the human label or flag.
		await win.sync([
			{ pane: 40, cwd: "/repo", state: "working", session: sessionId, focused: true },
			{ pane: 41, cwd: "/repo", state: "working", session: sessionId },
		], { pane_sessions: [{ pane: 42, session: sessionId }] });
		const chat = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			to: "@carly",
			human: true,
			from_label: "human",
			body: "chat source",
		}, { "x-intercom-block": "42" });
		expect(chat.status).toBe(200);
		expect(carlyAsks(win)[0]!.params).toMatchObject({ source: "chat", from_label: "human", from_pane: null });

		// 2. Agent source via HTTP pane identity.
		const agent = await apiJson(
			comp,
			"POST",
			"/api/messages/send",
			sessionId,
			{ to: "@carly", body: "agent source" },
			{ "x-tern-pane": "40" },
		);
		expect(agent.status).toBe(200);
		expect(carlyAsks(win)[1]!.params).toMatchObject({
			session_id: sessionId,
			message_id: agent.data.message_id,
			source: "agent",
			from_label: "agent-40",
			from_pane: 40,
		});

		// 3. External MCP client registers into this project/session and sends via intercom_send.
		const extMcp = await connectMcpClient(comp, { headers: { "x-intercom-cwd": "/repo" } });
		const registered = await extMcp.call("intercom_register", { alias: "ext-1", role: "external" });
		expect(registered.isError).toBe(false);
		expect(registered.data.external).toBe(true);
		expect(registered.data.origin).toBe("mcp_external");
		const extPane = registered.data.pane as number;
		expect(typeof extPane).toBe("number");
		const extSend = await extMcp.call("intercom_send", { body: "@carly external source" });
		expect(extSend.isError).toBe(false);
		expect(extSend.data.kind).toBe("request");
		const extAsk = carlyAsks(win).at(-1)!;
		expect(extAsk.params).toMatchObject({
			session_id: sessionId,
			message_id: extSend.data.message_id,
			source: "external",
			from_label: "ext-1",
			from_pane: extPane,
		});

		// 4. Spoofed metadata + human flag from an agent must stay an agent and must not stamp carly_sender.
		const spoofAgent = await apiJson(
			comp,
			"POST",
			"/api/messages/send",
			sessionId,
			{ to: "@carly", body: "agent spoof", human: true, meta: { carly_sender: true } },
			{ "x-tern-pane": "40" },
		);
		expect(spoofAgent.status).toBe(200);
		expect(carlyAsks(win).at(-1)!.params).toMatchObject({
			source: "agent",
			from_pane: 40,
			from_label: "agent-40",
			message_id: spoofAgent.data.message_id,
		});
		const spoofAgentMsg = historyForThread(comp, sessionId, spoofAgent.data.thread_id as string).find(
			(m) => m.id === spoofAgent.data.message_id,
		);
		expect(spoofAgentMsg).toBeDefined();
		expect(carlySenderOf(spoofAgentMsg!)).not.toBe(true);

		// 5. Spoofed metadata + human flag from an external pane must stay external.
		const spoofExternal = await apiJson(
			comp,
			"POST",
			"/api/messages/send",
			sessionId,
			{ to: "@carly", body: "external spoof", human: true, meta: { carly_sender: true } },
			{ "x-tern-pane": String(extPane) },
		);
		expect(spoofExternal.status).toBe(200);
		expect(carlyAsks(win).at(-1)!.params).toMatchObject({
			source: "external",
			from_pane: extPane,
			from_label: "ext-1",
			message_id: spoofExternal.data.message_id,
		});
		const spoofExternalMsg = historyForThread(comp, sessionId, spoofExternal.data.thread_id as string).find(
			(m) => m.id === spoofExternal.data.message_id,
		);
		expect(spoofExternalMsg).toBeDefined();
		expect(carlySenderOf(spoofExternalMsg!)).not.toBe(true);

		// 6. A reply to an agent message carrying spoofed Carly metadata must not wake Carly.
		const spoofTarget = await apiJson(
			comp,
			"POST",
			"/api/messages/send",
			sessionId,
			{ to: "agent-41", body: "spoofed Carly metadata", meta: { carly_sender: true } },
			{ "x-tern-pane": "40" },
		);
		expect(spoofTarget.status).toBe(200);
		const spoofTargetMsg = historyForThread(comp, sessionId, spoofTarget.data.thread_id as string).find(
			(m) => m.id === spoofTarget.data.message_id,
		);
		expect(spoofTargetMsg).toBeDefined();
		expect(carlySenderOf(spoofTargetMsg!)).not.toBe(true);
		const agentMcp = await connectMcpClient(comp, { headers: { "x-tern-pane": "41" } });
		const beforeSpoofReply = carlyAsks(win).length;
		const spoofReply = await agentMcp.call("intercom_send", {
			in_reply_to: spoofTarget.data.message_id as string,
			body: "reply to spoofed agent message",
		});
		expect(spoofReply.isError).toBe(false);
		expect(spoofReply.data.kind).toBe("reply");
		expect(carlyAsks(win)).toHaveLength(beforeSpoofReply);

		await win.close();
	});

	test("carly.reply forces original thread and sender, stamps meta.carly_sender, preserves history for human/offline senders, and routes online agents", async () => {
		const comp = startCarlyServer();
		const sessionId = 3;
		const win = await attachMockWindow(comp, sessionId, carlyRpcHandler, { windowId: "win-carly-reply" });
		await win.sync([
			{ pane: 50, cwd: "/repo", state: "working", session: sessionId, focused: true },
			{ pane: 51, cwd: "/repo", state: "idle", session: sessionId },
		]);
		comp.service.registerAgent({ pane: 50, alias: "online-50" }, sessionId);
		comp.service.registerAgent({ pane: 51, alias: "offline-51" }, sessionId);

		// 1. Human sender: reply lands in original thread and remains visible in history; original ack flips only after reply.
		const humanAsk = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			to: "@carly",
			human: true,
			from_label: "human",
			thread_id: "thr_human_carly",
			body: "human question",
		});
		expect(humanAsk.status).toBe(200);
		expect(humanAsk.data.thread_id).toBe("thr_human_carly");
		const humanDeliveryBefore = findCarlyDelivery(humanAsk.data.deliveries);
		expect(humanDeliveryBefore.ack).toMatchObject({ acked: false });
		const humanStatusBefore = await apiJson(comp, "POST", "/api/messages/status", sessionId, {
			message_id: humanAsk.data.message_id,
		});
		expect(ackAcked(humanStatusBefore.data)).toBe(false);

		const humanReply = await apiJson(comp, "POST", "/api/carly/reply", sessionId, {
			message_id: humanAsk.data.message_id,
			body: "answer for human",
		});
		expect(humanReply.status).toBe(200);
		const humanReplyId = replyIdFrom(humanReply.data);
		const humanMessages = historyForThread(comp, sessionId, "thr_human_carly");
		const humanReplyMsg = humanMessages.find((m) => m.body === "answer for human");
		expect(humanReplyMsg).toBeDefined();
		if (humanReplyId) expect(humanReplyMsg!.id).toBe(humanReplyId);
		expect(humanReplyMsg).toMatchObject({
			thread_id: "thr_human_carly",
			in_reply_to: humanAsk.data.message_id,
			from_pane: null,
			from_label: "carly",
			to_target: "human",
			kind: "reply",
		});
		expect(carlySenderOf(humanReplyMsg!)).toBe(true);

		const humanStatusAfter = await apiJson(comp, "POST", "/api/messages/status", sessionId, {
			message_id: humanAsk.data.message_id,
		});
		expect(humanStatusAfter.status).toBe(200);
		expect(ackAcked(humanStatusAfter.data)).toBe(true);
		expect(findCarlyDelivery(humanStatusAfter.data.deliveries).ack).toMatchObject({ acked: true });

		// 2. Idempotent repeated reply returns the same reply/message and adds no second history entry.
		const humanReplyAgain = await apiJson(comp, "POST", "/api/carly/reply", sessionId, {
			message_id: humanAsk.data.message_id,
			body: "answer for human",
		});
		expect(humanReplyAgain.status).toBe(200);
		const humanReplyIdAgain = replyIdFrom(humanReplyAgain.data);
		expect(humanReplyIdAgain).toBe(humanReplyId);
		expect(
			historyForThread(comp, sessionId, "thr_human_carly").filter(
				(m) => carlySenderOf(m) === true,
			),
		).toHaveLength(1);

		// 3. Online agent sender: reply uses existing agent routing to the original pane.
		const agentAsk = await apiJson(
			comp,
			"POST",
			"/api/messages/send",
			sessionId,
			{ to: "@carly", thread_id: "thr_agent_carly", body: "agent question" },
			{ "x-tern-pane": "50" },
		);
		expect(agentAsk.status).toBe(200);
		const askCallsBeforeReply = win.rpcCalls.filter((r) => r.method === "agents.ask").length;
		const agentReply = await apiJson(comp, "POST", "/api/carly/reply", sessionId, {
			message_id: agentAsk.data.message_id,
			body: "answer for online agent",
		});
		expect(agentReply.status).toBe(200);
		const agentReplyId = replyIdFrom(agentReply.data);
		const agentAskRpcs = win.rpcCalls.filter((r) => r.method === "agents.ask");
		expect(agentAskRpcs.length).toBe(askCallsBeforeReply + 1);
		expect(agentAskRpcs.at(-1)!.params).toMatchObject({ pane: 50 });
		expect(String(agentAskRpcs.at(-1)!.params.text)).toContain("answer for online agent");
		if (Array.isArray(agentReply.data.deliveries)) {
			expect(deliveriesOf(agentReply.data.deliveries).some((d) => d.target_pane === 50)).toBe(true);
		}
		const agentMessages = historyForThread(comp, sessionId, "thr_agent_carly");
		const agentReplyMsg = agentMessages.find((m) => m.body === "answer for online agent");
		expect(agentReplyMsg).toBeDefined();
		expect(agentReplyMsg!.id).toBe(agentReplyId);
		expect(agentReplyMsg).toMatchObject({
			thread_id: "thr_agent_carly",
			in_reply_to: agentAsk.data.message_id,
			from_label: "carly",
			kind: "reply",
		});
		expect(carlySenderOf(agentReplyMsg!)).toBe(true);

		// Repeating the online reply neither creates another message nor pushes the agent again.
		const agentAsksAfterFirstReply = win.rpcCalls.filter((r) => r.method === "agents.ask").length;
		const agentReplyAgain = await apiJson(comp, "POST", "/api/carly/reply", sessionId, {
			message_id: agentAsk.data.message_id,
			body: "answer for online agent",
		});
		expect(agentReplyAgain.status).toBe(200);
		expect(win.rpcCalls.filter((r) => r.method === "agents.ask")).toHaveLength(agentAsksAfterFirstReply);
		expect(
			historyForThread(comp, sessionId, "thr_agent_carly").filter(
				(m) => carlySenderOf(m) === true,
			),
		).toHaveLength(1);

		// 4. Offline agent sender: reply is still forced into the original thread and visible in history without push.
		const offlineAsk = await apiJson(
			comp,
			"POST",
			"/api/messages/send",
			sessionId,
			{ to: "@carly", thread_id: "thr_offline_carly", body: "offline question" },
			{ "x-tern-pane": "51" },
		);
		expect(offlineAsk.status).toBe(200);
		await win.event("agent_state", { pane: 51, session: sessionId, old: "idle", new: "exited" });
		const askBeforeOfflineReply = win.rpcCalls.filter((r) => r.method === "agents.ask").length;
		const offlineReply = await apiJson(comp, "POST", "/api/carly/reply", sessionId, {
			message_id: offlineAsk.data.message_id,
			body: "answer for offline agent",
		});
		expect(offlineReply.status).toBe(200);
		expect(win.rpcCalls.filter((r) => r.method === "agents.ask")).toHaveLength(askBeforeOfflineReply);
		const offlineMessages = historyForThread(comp, sessionId, "thr_offline_carly");
		const offlineReplyMsg = offlineMessages.find((m) => m.body === "answer for offline agent");
		expect(offlineReplyMsg).toBeDefined();
		expect(offlineReplyMsg).toMatchObject({
			thread_id: "thr_offline_carly",
			in_reply_to: offlineAsk.data.message_id,
			from_label: "carly",
			kind: "reply",
		});
		expect(carlySenderOf(offlineReplyMsg!)).toBe(true);

		await win.close();
	});

	test("MCP send/reply flow: intercom_send wakes Carly, Carly reply routes to online agent, and replying with in_reply_to without to wakes Carly in the original thread", async () => {
		const comp = startCarlyServer();
		const sessionId = 4;
		const win = await attachMockWindow(comp, sessionId, carlyRpcHandler, { windowId: "win-carly-mcp" });
		await win.sync([{ pane: 60, cwd: "/repo", state: "working", session: sessionId, focused: true }]);
		comp.service.registerAgent({ pane: 60, alias: "worker-60" }, sessionId);

		const mcp = await connectMcpClient(comp, { headers: { "x-tern-pane": "60" } });
		const sent = await mcp.call("intercom_send", { body: "@carly MCP question" });
		expect(sent.isError).toBe(false);
		expect(sent.data.kind).toBe("request");
		const firstAsk = carlyAsks(win).at(-1)!;
		expect(firstAsk.params).toMatchObject({
			session_id: sessionId,
			message_id: sent.data.message_id,
			thread_id: sent.data.thread_id,
			body: "@carly MCP question",
			source: "agent",
			from_label: "worker-60",
			from_pane: 60,
		});
		const carlyDelivery = findCarlyDelivery(sent.data.deliveries);
		expect(carlyDelivery.target_pane).toBeNull();
		expect(carlyDelivery.status).toBe("delivered");

		const reply = await apiJson(comp, "POST", "/api/carly/reply", sessionId, {
			message_id: sent.data.message_id,
			body: "MCP answer",
		});
		expect(reply.status).toBe(200);
		const replyId = replyIdFrom(reply.data);
		const threadMessages = historyForThread(comp, sessionId, sent.data.thread_id as string);
		const carlyReply = threadMessages.find((m) => m.body === "MCP answer");
		expect(carlyReply).toBeDefined();
		expect(carlyReply!.id).toBe(replyId);
		expect(carlySenderOf(carlyReply!)).toBe(true);
		const askPanes = win.rpcCalls.filter((r) => r.method === "agents.ask");
		expect(askPanes.length).toBeGreaterThanOrEqual(1);
		expect(askPanes.at(-1)!.params).toMatchObject({ pane: 60 });
		expect(String(askPanes.at(-1)!.params.text)).toContain("MCP answer");

		// Generic intercom_send reply with in_reply_to and no explicit `to` wakes Carly in the same thread.
		const asksBeforeFollowup = carlyAsks(win).length;
		const followup = await mcp.call("intercom_send", {
			in_reply_to: carlyReply!.id as string,
			body: "follow up via MCP",
			idempotency_key: "mcp-carly-followup",
		});
		expect(followup.isError).toBe(false);
		expect(followup.data).toMatchObject({
			thread_id: sent.data.thread_id,
			kind: "reply",
		});
		expect(carlyAsks(win)).toHaveLength(asksBeforeFollowup + 1);
		expect(carlyAsks(win).at(-1)!.params).toMatchObject({
			session_id: sessionId,
			message_id: followup.data.message_id,
			thread_id: sent.data.thread_id,
			body: "follow up via MCP",
			source: "agent",
			from_label: "worker-60",
			from_pane: 60,
		});
		expect(findCarlyDelivery(followup.data.deliveries).target_pane).toBeNull();
		const followupMsg = historyForThread(comp, sessionId, sent.data.thread_id as string).find(
			(m) => m.id === followup.data.message_id,
		);
		expect(followupMsg).toMatchObject({
			thread_id: sent.data.thread_id,
			in_reply_to: carlyReply!.id,
			kind: "reply",
		});

		// Idempotent retry does not wake Carly again.
		const followupAgain = await mcp.call("intercom_send", {
			in_reply_to: carlyReply!.id as string,
			body: "follow up via MCP",
			idempotency_key: "mcp-carly-followup",
		});
		expect(followupAgain.isError).toBe(false);
		expect(followupAgain.data.message_id).toBe(followup.data.message_id);
		expect(followupAgain.data.deduplicated).toBe(true);
		expect(carlyAsks(win)).toHaveLength(asksBeforeFollowup + 1);

		await win.close();
	});

	test("idempotent send, queued backlog recovery on concurrent window sync, and no double wake", async () => {
		const comp = startCarlyServer();
		const sessionId = 5;

		// 1. No window online: accepted into Carly inbox and queued without failing.
		const queued = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			to: "@carly",
			human: true,
			from_label: "human",
			body: "queued before window sync",
			idempotency_key: "carly-idem-1",
		});
		expect(queued.status).toBe(200);
		expect(queued.data.delivery_status).toBe("accepted");
		expect(queued.data.ack).toMatchObject({ acked: false });
		const queuedDelivery = findCarlyDelivery(queued.data.deliveries);
		expect(queuedDelivery.target_pane).toBeNull();
		expect(queuedDelivery.target_alias).toBe("carly");
		expect(queuedDelivery.delivery_state).toBe("accepted");
		expect(queuedDelivery.ack).toMatchObject({ acked: false });

		const duplicate = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			to: "@carly",
			human: true,
			from_label: "human",
			body: "queued before window sync",
			idempotency_key: "carly-idem-1",
		});
		expect(duplicate.status).toBe(200);
		expect(duplicate.data.message_id).toBe(queued.data.message_id);
		expect(duplicate.data.deduplicated).toBe(true);

		const inboxWhileQueued = await carlyInbox(comp, sessionId);
		expect(inboxWhileQueued.status).toBe(200);
		expect(inboxMessageIds(inboxWhileQueued.items)).toContain(String(queued.data.message_id));

		// 2. Two windows sync the same session concurrently; exactly one receives carly.ask.
		const winA = await attachMockWindow(comp, sessionId, carlyRpcHandler, { windowId: "win-backlog-a" });
		const winB = await attachMockWindow(comp, sessionId, carlyRpcHandler, { windowId: "win-backlog-b" });
		await Promise.all([winA.sync([]), winB.sync([])]);
		await Promise.race([winA.waitForRpc("carly.ask"), winB.waitForRpc("carly.ask")]);
		const combined = [...carlyAsks(winA), ...carlyAsks(winB)];
		expect(combined).toHaveLength(1);
		expect(combined[0]!.params).toMatchObject({
			session_id: sessionId,
			message_id: queued.data.message_id,
			thread_id: queued.data.thread_id,
			body: "queued before window sync",
			source: "external",
			from_label: "human",
			from_pane: null,
		});

		const deliveredStatus = await apiJson(comp, "POST", "/api/messages/status", sessionId, {
			message_id: queued.data.message_id,
		});
		expect(deliveredStatus.status).toBe(200);
		expect(deliveredStatus.data.delivery_status).toBe("delivered");
		expect(findCarlyDelivery(deliveredStatus.data.deliveries).status).toBe("delivered");
		expect(ackAcked(deliveredStatus.data)).toBe(false);

		// Repeated syncs, and a fresh window reconnecting, must not wake Carly a second time.
		await Promise.all([winA.sync([]), winB.sync([])]);
		const winC = await attachMockWindow(comp, sessionId, carlyRpcHandler, { windowId: "win-backlog-c" });
		await winC.sync([]);
		expect([...carlyAsks(winA), ...carlyAsks(winB), ...carlyAsks(winC)]).toHaveLength(1);

		await Promise.all([winA.close(), winB.close(), winC.close()]);
	});

	test("a lost window receipt stays in the inbox without replaying in another window", async () => {
		const comp = startCarlyServer();
		const sessionId = 12;
		const calls: RpcRequest[] = [];
		comp.bridge.registerMockConnection({
			windowId: "lost", connId: "lost", sessionId, focusedPane: null, ownedPanes: new Set(),
			lastActiveAt: Date.now(), connectedAt: Date.now(), sendComment: () => true, close: () => {},
			sendFrame(event, data) {
				if (event === "rpc") {
					calls.push(data as RpcRequest);
					queueMicrotask(() => comp.bridge.removeConnection("lost"));
				}
				return true;
			},
		});
		const send = await apiJson(comp, "POST", "/api/messages/send", sessionId, { to: "@carly", body: "lost receipt" });
		expect(send.status).toBe(200);
		expect(send.data.delivery_status).toBe("accepted");
		expect(calls.map((call) => call.method)).toEqual(["carly.ask"]);
		expect(findCarlyDelivery(send.data.deliveries)).toMatchObject({ acked_at: null, pushed_at: null });

		const win = await attachMockWindow(comp, sessionId, carlyRpcHandler);
		await win.sync([]);
		expect(await comp.service.flushQueued(undefined, sessionId)).toEqual({ pushed: 0 });
		expect(carlyAsks(win)).toHaveLength(0);
		const inbox = await carlyInbox(comp, sessionId);
		expect(inboxMessageIds(inbox.items)).toEqual([send.data.message_id as string]);
		const self = await apiJson(comp, "POST", "/api/carly/send", sessionId, { to: "@carly", body: "do not loop" });
		expect(self.status).toBe(400);
		expect(carlyAsks(win)).toHaveLength(0);
		const reply = await apiJson(comp, "POST", "/api/carly/reply", sessionId, { message_id: send.data.message_id, body: "manual reply" });
		expect(reply.data.thread_id).toBe(send.data.thread_id);
		expect((await carlyInbox(comp, sessionId)).items).toHaveLength(0);
		await win.close();
	});

	test("inbox_only and paused requests stay accepted and visible in GET /api/carly/inbox without being marked read; resume delivers only paused backlog; cross-session is isolated", async () => {
		const comp = startCarlyServer();
		const sessionId = 6;
		const otherSessionId = 7;
		const win = await attachMockWindow(comp, sessionId, carlyRpcHandler, { windowId: "win-carly-inbox" });
		const otherWin = await attachMockWindow(comp, otherSessionId, carlyRpcHandler, { windowId: "win-carly-other" });
		await Promise.all([win.sync([]), otherWin.sync([])]);

		// 1. inbox_only is accepted, never natively queued, visible, and GET does not mark it read.
		const inboxOnly = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			to: "@carly",
			human: true,
			from_label: "human",
			delivery: "inbox_only",
			body: "inbox only request",
		});
		expect(inboxOnly.status).toBe(200);
		expect(inboxOnly.data.delivery_status).toBe("accepted");
		const inboxOnlyDelivery = findCarlyDelivery(inboxOnly.data.deliveries);
		expect(inboxOnlyDelivery.mode).toBe("inbox_only");
		expect(inboxOnlyDelivery.delivery_state).toBe("accepted");
		expect(inboxOnlyDelivery.ack).toMatchObject({ acked: false });
		expect(carlyAsks(win)).toHaveLength(0);
		expect(carlyAsks(otherWin)).toHaveLength(0);

		const firstInbox = await carlyInbox(comp, sessionId);
		expect(firstInbox.status).toBe(200);
		expect(inboxMessageIds(firstInbox.items)).toContain(String(inboxOnly.data.message_id));
		const secondInbox = await carlyInbox(comp, sessionId);
		expect(inboxMessageIds(secondInbox.items)).toContain(String(inboxOnly.data.message_id));
		const inboxOnlyStatus = await apiJson(comp, "POST", "/api/messages/status", sessionId, {
			message_id: inboxOnly.data.message_id,
		});
		expect(inboxOnlyStatus.status).toBe(200);
		expect(inboxOnlyStatus.data.delivery_status).toBe("accepted");
		expect(ackAcked(inboxOnlyStatus.data)).toBe(false);

		// 2. Paused auto-push accepts the message without native queueing and keeps it unread in the inbox.
		const pausedSetting = await apiJson(comp, "POST", "/api/settings", sessionId, { auto_push_paused: true });
		expect(pausedSetting.status).toBe(200);
		const paused = await apiJson(comp, "POST", "/api/messages/send", sessionId, {
			to: "@carly",
			human: true,
			from_label: "human",
			body: "paused request",
		});
		expect(paused.status).toBe(200);
		expect(paused.data.delivery_status).toBe("accepted");
		const pausedDelivery = findCarlyDelivery(paused.data.deliveries);
		expect(pausedDelivery.delivery_state).toBe("accepted");
		expect(pausedDelivery.ack).toMatchObject({ acked: false });
		expect(carlyAsks(win)).toHaveLength(0);
		const pausedInbox = await carlyInbox(comp, sessionId);
		expect(inboxMessageIds(pausedInbox.items)).toEqual(
			expect.arrayContaining([inboxOnly.data.message_id, paused.data.message_id]),
		);
		const pausedInboxAgain = await carlyInbox(comp, sessionId);
		expect(inboxMessageIds(pausedInboxAgain.items)).toEqual(
			expect.arrayContaining([inboxOnly.data.message_id, paused.data.message_id]),
		);
		const pausedStatusBefore = await apiJson(comp, "POST", "/api/messages/status", sessionId, {
			message_id: paused.data.message_id,
		});
		expect(pausedStatusBefore.data.delivery_status).toBe("accepted");
		expect(ackAcked(pausedStatusBefore.data)).toBe(false);

		// 3. Cross-session isolation: other session cannot see or reply to this message.
		const otherInbox = await carlyInbox(comp, otherSessionId);
		expect(otherInbox.status).toBe(200);
		expect(inboxMessageIds(otherInbox.items)).not.toContain(String(paused.data.message_id));
		expect(inboxMessageIds(otherInbox.items)).not.toContain(String(inboxOnly.data.message_id));
		const crossReply = await apiJson(comp, "POST", "/api/carly/reply", otherSessionId, {
			message_id: paused.data.message_id,
			body: "cross-session hijack",
		});
		expect(crossReply.status).toBe(400);
		expect(carlyAsks(otherWin)).toHaveLength(0);
		expect(historyForThread(comp, otherSessionId, paused.data.thread_id as string)).toHaveLength(0);

		// 4. Resume + sync delivers only the paused backlog, once; inbox_only never wakes implicitly.
		const resumeSetting = await apiJson(comp, "POST", "/api/settings", sessionId, { auto_push_paused: false });
		expect(resumeSetting.status).toBe(200);
		await win.sync([]);
		await win.waitForRpc("carly.ask");
		const resumedAsks = carlyAsks(win);
		expect(resumedAsks).toHaveLength(1);
		expect(resumedAsks[0]!.params).toMatchObject({
			session_id: sessionId,
			message_id: paused.data.message_id,
			source: "external",
			from_pane: null,
		});
		expect(resumedAsks.some((r) => r.params.message_id === inboxOnly.data.message_id)).toBe(false);
		const pausedStatusAfter = await apiJson(comp, "POST", "/api/messages/status", sessionId, {
			message_id: paused.data.message_id,
		});
		expect(pausedStatusAfter.data.delivery_status).toBe("delivered");
		expect(ackAcked(pausedStatusAfter.data)).toBe(false);

		// A further sync does not wake the paused request again.
		await win.sync([]);
		expect(carlyAsks(win)).toHaveLength(1);

		await Promise.all([win.close(), otherWin.close()]);
	});
});
