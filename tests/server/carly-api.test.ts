import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCompanionServer, type RunningCompanion } from "../../server/http.ts";
import type { BoardSnapshot, RpcRequest } from "../../server/types.ts";

const tempDirs: string[] = [];
const servers: RunningCompanion[] = [];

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
	close: () => Promise<void>;
	sync: (agents: Array<Record<string, unknown>>, extra?: Record<string, unknown>) => Promise<void>;
	event: (type: string, payload: Record<string, unknown>) => Promise<void>;
}

async function attachMockWindow(
	comp: RunningCompanion,
	sessionId: number,
	onRpc: (req: RpcRequest) => { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } },
): Promise<MockWindowHarness> {
	const base = `http://${comp.info.host}:${comp.info.port}`;
	const headers = { "x-intercom-token": comp.info.token };
	const rpcCalls: RpcRequest[] = [];
	const connId = `conn-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
	const windowId = "win-carly";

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

	return {
		rpcCalls,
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
): Promise<{ status: number; data: Record<string, unknown> }> {
	const base = `http://${comp.info.host}:${comp.info.port}`;
	const resp = await fetch(`${base}${path}`, {
		method,
		headers: {
			"x-intercom-token": comp.info.token,
			"x-tern-session": String(sessionId),
			...(body !== undefined ? { "content-type": "application/json" } : {}),
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const data = (await resp.json()) as Record<string, unknown>;
	return { status: resp.status, data };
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
});
