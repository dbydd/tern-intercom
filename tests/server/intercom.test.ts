import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { formatInboxDigest } from "../../server/scheduler.ts";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WindowBridge, WindowBridgeError, type WindowConnection } from "../../server/bridge.ts";
import { IntercomDb } from "../../server/db.ts";
import { startCompanionServer, type RunningCompanion } from "../../server/http.ts";
import { MCP_TOOLS, dispatchMcpTool, handleMcpJsonRpc } from "../../server/mcp.ts";
import type { Attachment } from "../../server/attachments.ts";
import { IntercomService, type SendDeliveryView, type SendMessageResult } from "../../server/service.ts";
import type { BoardSnapshot, HubSnapshot, RpcRequest } from "../../server/types.ts";

const tempDirs: string[] = [];
const runningServers: RunningCompanion[] = [];

function paneDeliveryId(delivery: SendDeliveryView): number {
	if (typeof delivery.delivery_id !== "number") throw new Error("Expected a numeric agent delivery id");
	return delivery.delivery_id;
}

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "tern-intercom-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (runningServers.length > 0) {
		runningServers.pop()?.stop();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

interface MockWindowHarness {
	conn: WindowConnection;
	sentRpcs: RpcRequest[];
	hubSnapshots: unknown[];
}

function attachMockWindow(
	bridge: WindowBridge,
	opts: {
		windowId: string;
		connId: string;
		panes: number[];
		lastActiveAt: number;
		handler: (req: RpcRequest) => unknown | Promise<unknown>;
	},
): MockWindowHarness {
	const sentRpcs: RpcRequest[] = [];
	const hubSnapshots: unknown[] = [];
	const conn: WindowConnection = {
		windowId: opts.windowId,
		connId: opts.connId,
		ownedPanes: new Set(opts.panes),
		focusedPane: opts.panes[0] ?? null,
		lastActiveAt: opts.lastActiveAt,
		connectedAt: opts.lastActiveAt,
		sendFrame: (event, data) => {
			if (event === "rpc") {
				const req = data as RpcRequest;
				sentRpcs.push(req);
				queueMicrotask(async () => {
					try {
						const result = await opts.handler(req);
						bridge.handleReply({ id: req.id, ok: true, result });
					} catch (err) {
						bridge.handleReply({
							id: req.id,
							ok: false,
							error: {
								code: err instanceof WindowBridgeError ? err.code : "ERR",
								message: err instanceof Error ? err.message : String(err),
							},
						});
					}
				});
			} else if (event === "hub") {
				hubSnapshots.push(data);
			}
			return true;
		},
		sendComment: () => true,
		close: () => {},
	};
	bridge.registerMockConnection(conn);
	return { conn, sentRpcs, hubSnapshots };
}

describe("WindowBridge multi-window routing", () => {
	test("routes pane RPC to owning window and global create RPC to single most-recent window", async () => {
		const bridge = new WindowBridge({ heartbeatMs: 0, hubDebounceMs: 10 });
		const w1 = attachMockWindow(bridge, {
			windowId: "default",
			connId: "c1",
			panes: [101, 102],
			lastActiveAt: 1000,
			handler: (req) => ({ from: "w1", method: req.method, params: req.params }),
		});
		const w2 = attachMockWindow(bridge, {
			windowId: "window-2",
			connId: "c2",
			panes: [201],
			lastActiveAt: 2000,
			handler: (req) => ({ from: "w2", method: req.method, params: req.params }),
		});

		// Pane 101 lives in w1 even though w2 was active more recently.
		const paneRes = await bridge.callRpc<{ from: string }>("agents.ask", { pane: 101, text: "hi" }, { pane: 101 });
		expect(paneRes.from).toBe("w1");
		expect(w1.sentRpcs.length).toBe(1);
		expect(w2.sentRpcs.length).toBe(0);

		// Global spawn must hit ONLY w2 (most recently active), never broadcast to w1.
		const globalRes = await bridge.callRpc<{ from: string }>("agents.start", { cwd: "/tmp", prompt: "go" });
		expect(globalRes.from).toBe("w2");
		expect(w1.sentRpcs.length).toBe(1);
		expect(w2.sentRpcs.length).toBe(1);

		bridge.destroy();
	});
});

describe("Tern session isolation", () => {
	function rooms() {
		const server = startCompanionServer({ dataDir: makeTempDir(), heartbeatMs: 0, orphanTimeoutMs: 0 });
		runningServers.push(server);
		const { info, service, bridge } = server;
		const request = async (path: string, headers: Record<string, string>, body?: unknown) => fetch(
			"http://" + info.host + ":" + info.port + path, {
				headers: { "x-intercom-token": info.token, ...headers },
				method: body === undefined ? "GET" : "POST", body: JSON.stringify(body),
			},
		);
		const agents = [11, 12, 13, 21, 22].map(pane => ({
			pane, session: Math.floor(pane / 10), state: "working" as const, cwd: "/same",
		}));
		const sync = (session: number, active: number) => service.handleWindowSync({
			window_id: "w" + session, conn_id: "c" + session, session_id: session, session_ids: [1, 2],
			last_active_at: active, agents, pane_sessions: [{ pane: 80, session: 1 }, { pane: 90, session: 2 }],
		});
		let next = 30;
		const add = (id: number) => attachMockWindow(bridge, {
			windowId: "w" + id, connId: "c" + id, panes: [], lastActiveAt: id,
			handler: ({ params }) => ({ pane: ++next, session_id: params.session_id, parked: params.parked }),
		});
		return { ...server, request, sync, add, agents };
	}

	test("spawn follows the caller even when every window reports every pane and another window is active", async () => {
		const { service, bridge, sync, add, agents, request } = rooms();
		const first = add(1);
		const second = add(2);
		await sync(1, 1);
		await sync(2, 100);
		service.registerAgent({ pane: 11, alias: "lead" });
		service.registerAgent({ pane: 21, alias: "lead" });
		const opts = { cwd: "/same", prompt: "Review" };
		const child = await dispatchMcpTool(service, "intercom_spawn_agent", opts, { pane: 11 });
		expect(JSON.parse(child.content[0]!.text)).toMatchObject({ pane: 31, session_id: 1, parent_pane: 11, parked: true });
		await service.handleWindowSync({ window_id: "w1", conn_id: "c1", session_id: 1,
			agents: [...agents, { pane: 31, cwd: "/same", parked: true, session: null, state: "idle" }] });
		expect(service.whoami(31).agent?.session_id).toBe(1);
		await service.spawnAgent({ ...opts, caller_pane: 31, parent: null, parked: false });
		const named = await service.spawnAgent({ ...opts, caller_pane: 12, parent: "lead" });
		expect(named).toMatchObject({ parent_pane: 11, session_id: 1 });
		expect(first.sentRpcs.map(r => r.params.session_id)).toEqual([1, 1, 1]);
		expect(second.sentRpcs).toEqual([]);
		await expect(service.spawnAgent({ ...opts, caller_pane: 11, parent: 21 })).rejects.toThrow(/session/);
		expect((await request("/api/agents/spawn", { "x-tern-pane": "11", "x-tern-session": "2" }, opts)).status).toBe(400);
		bridge.removeConnection("c1");
		const background = await service.spawnAgent({ ...opts, caller_pane: 11 });
		expect(background.session_id).toBe(1);
		expect(second.sentRpcs[0]?.params.session_id).toBe(1);
		await service.handleWindowEvent({ window_id: "w2", conn_id: "c2", type: "session_ended", payload: { session: 1 } });
		await expect(service.spawnAgent({ ...opts, caller_pane: 11 })).rejects.toThrow();
		expect(second.sentRpcs).toHaveLength(1);
	});

	test("block and window streams do not inherit the last active session or a stale block binding", async () => {
		const { request, service, sync, add } = rooms();
		const first = add(1);
		const second = add(2);
		await sync(1, 1);
		await sync(2, 10);
		await service.sendMessage({ from_pane: 11, to: "@note", body: "only here" });
		await service.sendMessage({ from_pane: 21, to: "@note", body: "other room" });
		const response = await request("/api/hub/stream", { "x-intercom-block": "80" });
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		const frame = async () => decoder.decode((await reader.read()).value);
		try {
			const initial = await frame();
			expect(initial).toContain("only here");
			expect(initial).not.toContain("other room");
			await service.handleWindowSync({ window_id: "w1", conn_id: "c1", session_id: 1, pane_sessions: [] });
			await service.handleWindowSync({ window_id: "w2", conn_id: "c2", session_id: 2, pane_sessions: [] });
			expect(await frame()).toContain("event: unbound");
			expect(JSON.stringify(first.hubSnapshots.at(-1))).not.toContain("other room");
			expect(JSON.stringify(second.hubSnapshots.at(-1))).not.toContain("only here");
			expect((await request("/api/history/clear", { "x-intercom-block": "80" }, { confirm: true })).status).toBe(400);
			await service.handleWindowSync({ window_id: "w2", conn_id: "c2", session_id: 2, pane_sessions: [{ pane: 80, session: 2 }] });
			const rebound = await frame();
			expect(rebound).toContain("other room");
			expect(rebound).not.toContain("only here");
		} finally { await reader.cancel(); }
	});
	test("shared history pages full bodies once per message, including notes, without ack or cross-session reads", async () => {
		const { service, sync, add, request, db } = rooms();
		add(1);
		await sync(1, 1);
		const other = await service.sendMessage({ from_pane: 21, to: 22, body: "other room" });
		db.setAgentMuted(12, true);
		const full = "字".repeat(5000);
		const first = await service.sendMessage({ from_pane: 11, to: 12, body: full });
		const broadcast = await service.sendMessage({ from_pane: 11, to: "@all", body: "everyone" });
		expect(broadcast.deliveries.map(d => d.target_pane)).toEqual([12, 13]);
		const note = await service.sendMessage({ to: "@note", human: true, body: "remember" }, 1);
		db.sqlite.exec("UPDATE messages SET created_at = 100");
		const history = async (args: Record<string, unknown>) => {
			const result = await dispatchMcpTool(service, "intercom_history", args, { pane: 13 });
			expect(result.isError).toBeUndefined();
			return JSON.parse(result.content[0]!.text);
		};
		const page = await history({ limit: 2 });
		expect(page.messages.map((m: {id: string}) => m.id)).toEqual([note.message_id, broadcast.message_id]);
		expect(page.next_before_message_id).toBe(broadcast.message_id);
		expect(page.messages[0].from_alive).toBeNull();
		expect(page.messages[1].from_alive).toBe(true);
		await service.sendMessage({ from_pane: 12, to: 11, body: "later" });
		const older = await history({ before_message_id: page.next_before_message_id });
		expect(older.messages).toHaveLength(1);
		expect(older.messages[0]).toMatchObject({ id: first.message_id, body: full });
		expect(older.next_before_message_id).toBeNull();
		expect((await history({ thread_id: first.thread_id })).messages).toHaveLength(1);
		expect(service.whoami(12).unread_count).toBe(2);
		expect(service.getHubSnapshot(1).messages.find(m => m.id === first.message_id)?.body).toBe(full.slice(0, 4096) + "…");
		expect(service.getHubSnapshot(2).messages.map(m => m.id)).toEqual([other.message_id]);
		for (const args of [{ before_message_id: other.message_id }, { limit: 0 }, { limit: 201 }]) {
			expect((await dispatchMcpTool(service, "intercom_history", args, { pane: 11 })).isError).toBe(true);
		}
		for (const args of [{ to: 21 }, { to: 999 }, { targets: [12, 22] }, { to: 12, thread_id: other.thread_id }, { to: 12, in_reply_to: other.message_id }]) {
			await expect(service.sendMessage({ from_pane: 11, body: "reject", ...args })).rejects.toThrow();
		}
		expect(service.getInbox({ alias: "missing" }, 1)).toEqual([]);
		expect(service.ackMessages([other.message_id], undefined, 1).acked).toBe(0);
		expect((await request("/api/messages/inbox?pane=22", { "x-tern-pane": "11" })).status).toBe(400);
		expect((await request("/api/agents/control", { "x-tern-pane": "11" }, { target: 22, action: "stop" })).status).toBe(400);
		const init = await request("/mcp", { "x-tern-pane": "11" }, { id: 1, method: "initialize" });
		const sid = { "mcp-session-id": init.headers.get("mcp-session-id")! };
		const batch = [{ id: 2, method: "tools/call", params: { name: "intercom_history", arguments: {} } }];
		const response = await request("/mcp", sid, batch);
		const text = await response.text();
		expect(text).toContain("remember");
		expect(text).not.toContain("other room");
		expect((await request("/mcp", { ...sid, "x-tern-pane": "22" }, batch)).status).toBe(403);
		service.registerAgent({ pane: 11, alias: "lead" });
		await service.handleWindowEvent({ window_id: "w1", conn_id: "c1", type: "pane_closed", payload: { pane: 11 } });
		service.registerAgent({ pane: 12, alias: "lead" });
		expect((await history({ thread_id: first.thread_id })).messages[0].from_alive).toBe(false);
		const roster = await dispatchMcpTool(service, "intercom_list_agents", { refresh: false }, { pane: 13 });
		expect(JSON.parse(roster.content[0]!.text).agents.map((a: { pane: number }) => a.pane)).toEqual([12, 13]);
	});

	test("confirmed clear cancels only this room, reclaims sent copies, and survives restart", async () => {
		const dir = makeTempDir();
		const { service, sync, add, request, db, stop } = rooms();
		add(1);
		await sync(1, 1);
		const headers = { "x-intercom-block": "80" };
		const path = join(dir, "source.png");
		writeFileSync(path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
		const upload = async (block: string) => await (await request("/api/attachments/image", { "x-intercom-block": block }, { path })).json() as Attachment;
		const image = await upload("80");
		const draft = await upload("80");
		const other = await upload("90");
		await service.sendMessage({ from_pane: 11, to: 12, body: "queued", meta: { attachments: [image] } });
		await service.sendMessage({ from_pane: 21, to: "@note", body: "kept", meta: { attachments: [other] } });
		await expect(service.sendMessage({ from_pane: 11, to: 12, body: "no", meta: { attachments: [other] } })).rejects.toThrow();
		const pending = service.waitReply({ pane: 11, thread_id: "future" });
		const keep = service.waitReply({ pane: 21, thread_id: "other" });
		expect((await request("/api/history/clear", headers, {})).status).toBe(400);
		expect((await request("/api/history/clear", {}, { confirm: true })).status).toBe(400);
		expect(await (await request("/api/history/clear", headers, { confirm: true })).json()).toMatchObject({
			session_id: 1, messages: 1, deliveries: 1, threads: 1, attachments: 1,
		});
		expect(await pending).toBeNull();
		await service.sendMessage({ from_pane: 22, to: 21, thread_id: "other", body: "reply" });
		expect((await keep)?.body).toBe("reply");
		expect(existsSync(image.path)).toBe(false);
		for (const file of [path, draft.path, other.path]) expect(existsSync(file)).toBe(true);
		expect(service.getHubSnapshot(1).agents).toHaveLength(3);
		expect(service.whoami(12).queued_count).toBe(0);
		const filename = db.sqlite.filename;
		stop();
		runningServers.pop();
		const reopened = new IntercomDb(filename);
		try {
			expect(reopened.getHistory(1).messages).toEqual([]);
			expect(reopened.getHistory(2).messages.map(m => m.body)).toEqual(["reply", "kept"]);
			expect(reopened.historyRevision(1)).toBe(1);
			expect(reopened.buildHubSnapshot(2).agents).toEqual([]);
		} finally { reopened.close(); }
	});

	test("migration never attributes mixed-room threads or unowned human notes to an active room", () => {
		const file = join(makeTempDir(), "legacy.sqlite");
		const old = new Database(file, { create: true });
		old.exec(`CREATE TABLE agents(pane INTEGER PRIMARY KEY, alias TEXT UNIQUE, session_id INTEGER, updated_at INTEGER, parent_pane INTEGER REFERENCES agents(pane));
			INSERT INTO agents VALUES (1,'one',1,0,NULL),(2,'two',2,0,1);
			CREATE TABLE threads(id TEXT PRIMARY KEY, subject TEXT, auto_hops INTEGER, loop_guarded INTEGER, created_at INTEGER, updated_at INTEGER);
			INSERT INTO threads VALUES ('a','one',0,0,0,0),('b','both',0,0,0,0),('c','note',0,0,0,0);
			CREATE TABLE messages(id TEXT PRIMARY KEY, thread_id TEXT, in_reply_to TEXT, from_pane INTEGER, from_label TEXT, to_target TEXT, kind TEXT, body TEXT, meta_json TEXT, created_at INTEGER);
			INSERT INTO messages VALUES ('1','a',NULL,1,'one','@note','fyi','known','{}',0),('2','b',NULL,1,'one','2','fyi','mixed','{}',0),('3','c',NULL,NULL,'human','@note','fyi','legacy','{}',0);
			CREATE TABLE deliveries(id INTEGER PRIMARY KEY, message_id TEXT, target_pane INTEGER, status TEXT, mode TEXT, created_at INTEGER);
			INSERT INTO deliveries VALUES(1,'2',2,'queued','push_now',0);`);
		old.close();
		const db = new IntercomDb(file);
		try {
			expect(db.getHistory(1).messages.map(m => m.body)).toEqual(["known"]);
			expect(db.getHistory(2).messages).toEqual([]);
			expect(db.getHistory(null).messages.map(m => m.body)).toEqual(["legacy", "mixed"]);
			expect(db.getAgent(2)?.parent_pane).toBeNull();
		} finally { db.close(); }
	});
});
describe("Agent lineage and placement", () => {
	test("MCP and HTTP preserve distinct parent and placement across sync, exit and restart", async () => {
		const dir = makeTempDir();
		const server = startCompanionServer({ dataDir: dir, heartbeatMs: 0, orphanTimeoutMs: 0 });
		runningServers.push(server);
		const { service, bridge, info } = server;
		let next = 40;
		const window = attachMockWindow(bridge, {
			windowId: "default", connId: "child-test", panes: [10], lastActiveAt: 1,
			handler: ({ method, params }) => {
				if (method === "agents.start") return { pane: ++next, parked: params.parked };
				if (method === "layout.focus") return { ok: true };
				throw new Error(method);
			},
		});
		service.registerAgent({ pane: 10, alias: "root" });
		const task = { cwd: "/tmp", prompt: "Review" };
		const child = await dispatchMcpTool(service, "intercom_spawn_agent", { ...task, alias: "child" }, { pane: 10 });
		expect(JSON.parse(child.content[0]!.text)).toMatchObject({ pane: 41, parent_pane: 10, parked: true });
		const response = await fetch(`http://${info.host}:${info.port}/api/agents/spawn`, {
			method: "POST", headers: { "x-tern-pane": "41", "x-intercom-token": info.token },
			body: JSON.stringify({ ...task, parked: false, how: "split" }),
		});
		expect(await response.json()).toMatchObject({ pane: 42, parent_pane: 41, parked: false });
		expect(() => service.registerAgent({ pane: 10, parent: 42 })).toThrow(/cycle/);
		expect(() => service.registerAgent({ pane: 41, parent: "child" })).toThrow(/cycle/);
		await expect(service.spawnAgent({ ...task, parent: "missing" })).rejects.toThrow(/live agent/);
		expect(window.sentRpcs).toHaveLength(2);
		service.registerAgent({ pane: 41, alias: "renamed" });
		await service.controlAgent({ target: "renamed", action: "focus" });
		expect(service.whoami(41).agent).toMatchObject({ parked: false, parent_pane: 10 });
		const hub = await service.handleWindowSync({window_id: "default", conn_id: "child-test", agents: [
			{ pane: 41, cwd: "/tmp", state: "idle", parked: true }, { pane: 42, cwd: "/tmp", state: "working", tab: 5 },
		] });
		expect(hub.agents.find(a => a.pane === 41)).toMatchObject({ parent_pane: 10, parked: true });
		service.db.markPaneClosed(10);
		server.stop();
		runningServers.pop();
		const restarted = startCompanionServer({ dataDir: dir, heartbeatMs: 0, orphanTimeoutMs: 0 });
		runningServers.push(restarted);
		expect(restarted.service.whoami(41).agent).toMatchObject({ parent_pane: 10, alias: "renamed", parked: true, tab_id: null });
		expect(restarted.service.whoami(42).agent?.parent_pane).toBe(41);
		expect(restarted.service.registerAgent({ pane: 42, parent: null }).parent_pane).toBeNull();
	});

	test("roots remain visible and a failed park returns the running child without respawning", async () => {
		const service = new IntercomService(new IntercomDb(":memory:"), new WindowBridge({ heartbeatMs: 0 }));
		const w = attachMockWindow(service.bridge, {
			windowId: "default", connId: "park-test", panes: [], lastActiveAt: 1,
			handler: ({ params }) => params.parked ? { pane: 91, parked: false, park_error: "deck unavailable" } : { pane: 90, parked: false },
		});
		try {
			const task = { cwd: "/tmp", prompt: "Review" };
			expect(await service.spawnAgent({ ...task, alias: "root" })).toMatchObject({ parent_pane: null, parked: false });
			expect(await service.spawnAgent({ ...task, parent: "root" })).toMatchObject({ pane: 91, parent_pane: 90, parked: false, park_error: "deck unavailable" });
			expect(service.whoami(91).agent).toMatchObject({ alive: true, parked: false, parent_pane: 90 });
			await expect(service.controlAgent({ target: 91, action: "oops" as never })).rejects.toThrow(/Unknown agent action/);
			expect(w.sentRpcs).toHaveLength(2);
		} finally {
			service.destroy();
		}
	});
});

test("forward one managed image to distinct live panes; invalid routes and ids leave no partial deliveries", async () => {
	const dataDir = makeTempDir();
	const server = startCompanionServer({ dataDir, heartbeatMs: 0, orphanTimeoutMs: 0 });
	runningServers.push(server);
	const { info, service } = server;
	const post = async <T>(route: string, payload: unknown) => {
		const response = await fetch(`http://${info.host}:${info.port}/api/${route}`, {
			method: "POST", headers: { "x-intercom-token": info.token }, body: JSON.stringify(payload),
		});
		return await response.json() as T;
	};
	service.registerAgent({ pane: 1, alias: "one" });
	service.registerAgent({ pane: 2, alias: "two" });
	const path = join(dataDir, "source.png");
	writeFileSync(path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
	const image = await post<Attachment>("attachments/image", { path });
	expect(image).toMatchObject({ mime: "image/png", width: 1, height: 1 });
	const result = await post<SendMessageResult>("messages/send", {
		targets: [1, "one", "two"], body: "", human: true,
		meta: { attachments: [{ id: image.id, path: "/wrong.png" }] },
	});
	expect(result.deliveries.map(d => d.target_pane)).toEqual([1, 2]);
	const inbox = service.db.listInbox({ pane: 1 });
	expect(inbox[0]?.meta.attachments).toEqual([image]);
	expect(service.db.findNewReplyInThread(result.thread_id, { pane: 2 })?.meta.attachments).toEqual([image]);
	expect(service.getHubSnapshot().messages[0]?.meta.attachments).toEqual([image]);
	expect(formatInboxDigest(1, inbox)).toContain(`[Attachment 1 (image/png, 1x1): ${image.path}]`);
	const forward = await dispatchMcpTool(service, "intercom_send", {
		targets: [2], body: "Forwarded", meta: { attachments: [{ id: image.id }] },
	}, { pane: 1 });
	expect(JSON.parse(forward.content[0]!.text).deliveries[0].target_pane).toBe(2);
	expect(service.db.listQueuedPushDeliveries(2)[0]?.meta.attachments).toEqual([image]);
	for (const bad of [{ targets: [1, "missing"] }, { targets: [] }, { targets: [1], to: 2 },
		{ to: 1, meta: { attachments: [{ id: "../source.png" }] } }]) {
		await expect(service.sendMessage({ ...bad, body: "reject" })).rejects.toThrow();
	}
	expect(service.db.listInbox({ pane: 1 })).toHaveLength(1);

	// @note saves a room note in Chat history without creating deliveries or waking agents
	const note = await service.sendMessage({
		to: "@note",
		body: "Standing note with literal @ symbol",
		human: true,
		from_label: "human",
	});
	expect(note.to_target).toBe("@note");
	expect(note.kind).toBe("fyi");
	expect(note.deliveries).toEqual([]);
	const latestHubMsg = service.getHubSnapshot().messages[0];
	expect(latestHubMsg?.to_target).toBe("@note");
	expect(latestHubMsg?.delivery_status).toBe("none");
	expect(latestHubMsg?.body).toBe("Standing note with literal @ symbol");
	expect(service.db.listInbox({ pane: 1 })).toHaveLength(1);
	expect(service.db.listInbox({ pane: 2 })).toHaveLength(2);
});

describe("DeliveryScheduler, waiting_input guard, digest merge, wait_reply", () => {
	async function workingRoom(
		handler: (req: RpcRequest) => unknown = () => ({ delivered: true, transport: "agents_ask" }),
		serverOpts: { retryDelayMs?: number; maxRetryDelayMs?: number } = {},
	) {
		const server = startCompanionServer({ dataDir: makeTempDir(), heartbeatMs: 0, orphanTimeoutMs: 0, ...serverOpts });
		runningServers.push(server);
		const { service, bridge } = server;
		const scope = { window_id: "acp", conn_id: "acp-1", session_id: 1 };
		const { sentRpcs } = attachMockWindow(bridge, {
			windowId: scope.window_id, connId: scope.conn_id, panes: [10, 20, 30], lastActiveAt: 1, handler,
		});
		const sync = () => service.handleWindowSync({ ...scope, agents: [
			{ pane: 10, session: 1, cwd: "/tmp", state: "working", program: "omp" },
			{ pane: 20, session: 1, cwd: "/tmp", state: "working", command: "tern acp agy", parked: true },
			{ pane: 30, session: 1, cwd: "/tmp", state: "working", program: "codex" },
		] });
		await sync();
		const state = (value: string) => service.handleWindowEvent({ ...scope, type: "agent_state", payload: { pane: 20, new: value } });
		return { service, sentRpcs, sync, state };
	}

	test("addressed messages always interrupt immediately across omp and ACP, while unaddressed @note stays silent on the blackboard", async () => {
		const { service, sentRpcs } = await workingRoom();
		const route = { from_pane: 10, to: 20 };

		// Unaddressed blackboard notes never create deliveries or wake any agent.
		const silentNote = await service.sendMessage({ from_pane: 10, to: "@note", body: "blackboard note" }, 1);
		const silentBoard = await service.sendMessage({ from_pane: 10, to: "@note", kind: "board_event", body: "board log" }, 1);
		expect(silentNote.deliveries).toEqual([]);
		expect(silentBoard.deliveries).toEqual([]);
		expect(sentRpcs).toHaveLength(0);

		// Addressed messages ALWAYS wake immediately (`push_now`), including kind="fyi" and kind="board_event".
		const fyiAddressed = await service.sendMessage({ ...route, body: "addressed fyi", kind: "fyi" });
		expect(fyiAddressed.deliveries).toMatchObject([{ target_pane: 20, mode: "push_now", status: "delivered" }]);
		expect(sentRpcs).toHaveLength(1);
		expect(sentRpcs[0]!.params.text).toContain("addressed fyi");

		const post = await service.sendMessage({ targets: [10, 20, 30], human: true, body: "change direction" }, 1);
		expect(post.deliveries).toMatchObject([
			{ target_pane: 10, mode: "push_now", status: "delivered" },
			{ target_pane: 20, mode: "push_now", status: "delivered" },
			{ target_pane: 30, mode: "push_now", status: "delivered" },
		]);
		expect(sentRpcs.slice(1).map(r => r.params.pane)).toEqual([10, 20, 30]);
		expect(sentRpcs[1]).toMatchObject({ method: "agents.ask", params: { session_id: 1 } });
		expect(sentRpcs[1]!.params.text).toContain("1 message(s)");
		expect(sentRpcs[1]!.params.text).toContain("change direction");

		await service.sendMessage({ ...route, body: "handover", kind: "handoff" });
		await service.sendMessage({ ...route, body: "answer", in_reply_to: post.message_id });
		expect(sentRpcs[4]!.params.text).toContain("handover");
		expect(sentRpcs[5]!.params.text).toContain("answer");
	});

	test("busy auto sends serialize concurrent pushes and drain the next digest on acceptance, without an idle edge", async () => {
		const gate = Promise.withResolvers<void>();
		const { service, sentRpcs, sync } = await workingRoom(async () => {
			await gate.promise;
			return { delivered: true, transport: "agents_ask" };
		});
		const send = (body: string) => service.sendMessage({ from_pane: 10, to: 20, body });
		const first = send("initial");
		await sync(); // A repeated working snapshot must not confirm an outstanding RPC.
		await send("second");
		await send("third");
		expect(sentRpcs).toHaveLength(1);
		gate.resolve();
		expect((await first).deliveries[0]!.status).toBe("delivered");
		expect(sentRpcs).toHaveLength(2);
		const text = String(sentRpcs[1]!.params.text);
		expect(text).toContain("2 message(s)");
		expect(text).toMatch(/second[\s\S]*third/);
		expect(text).not.toContain("initial");
	});

	test("approval, pause and mute hold busy deliveries; resuming does not need idle", async () => {
		const { service, sentRpcs, state } = await workingRoom();
		const send = (body: string) => service.sendMessage({ from_pane: 10, to: 20, body });
		await state("waiting_input");
		await send("after approval");
		expect(await service.flushQueued(20)).toEqual({ pushed: 0 });
		expect(sentRpcs).toHaveLength(0);
		await state("working");
		expect(sentRpcs[0]!.params.text).toContain("after approval");
		await service.controlAgent({ target: 20, action: "mute" }, 1);
		await send("unmute");
		expect(sentRpcs).toHaveLength(1);
		await service.controlAgent({ target: 20, action: "unmute" }, 1);
		expect(sentRpcs[1]!.params.text).toContain("unmute");
		service.updateSettings({ auto_push_paused: true }, 1);
		await send("resume");
		expect(sentRpcs).toHaveLength(2);
		service.updateSettings({ auto_push_paused: false }, 1);
		await Promise.resolve();
		expect(sentRpcs[2]!.params.text).toContain("resume");
	});

	test("native prompt readiness retries and waiter replies never prompt", async () => {
		let booting = true;
		const readyDelivered = Promise.withResolvers<void>();
		const { service, sentRpcs, sync } = await workingRoom((req) => {
			const text = String(req.params.text ?? "");
			if (text.includes("defer during startup")) {
				if (booting) {
					throw new WindowBridgeError("NOT_READY", "agent input is not ready");
				}
				readyDelivered.resolve();
			}
			return { delivered: true, transport: "agents_ask" };
		}, { retryDelayMs: 15, maxRetryDelayMs: 30 });

		const route = { from_pane: 10, to: 20 };
		// 1. NOT_READY keeps push_now queued and retries automatically after agent startup.
		const deferred = await service.sendMessage({ ...route, body: "defer during startup" });
		expect(deferred.deliveries[0]!.status).toBe("queued");
		expect(deferred.deliveries[0]!.mode).toBe("push_now");
		const firstAttemptCount = sentRpcs.length;
		const markedDelivered = Promise.withResolvers<void>();
		const origMark = service.db.markDeliveriesStatus.bind(service.db);
		service.db.markDeliveriesStatus = (ids, nextStatus, extra) => {
			origMark(ids, nextStatus, extra);
			if (nextStatus === "delivered" && ids.includes(paneDeliveryId(deferred.deliveries[0]!))) {
				markedDelivered.resolve();
			}
		};
		booting = false;
		await Promise.all([readyDelivered.promise, markedDelivered.promise]);
		service.db.markDeliveriesStatus = origMark;
		expect(sentRpcs.length).toBeGreaterThan(firstAttemptCount);
		const finalDeferred = service.db.getDelivery(paneDeliveryId(deferred.deliveries[0]!));
		expect(finalDeferred?.status).toBe("delivered");
		expect(finalDeferred?.last_error).toBeNull();

		// 2. Replies matching an active waiter never prompt.
		const beforeReply = sentRpcs.length;
		const waiting = service.waitReply({ pane: 20, thread_id: deferred.thread_id, after_message_id: deferred.message_id });
		await service.sendMessage({ ...route, body: "direct response", in_reply_to: deferred.message_id });
		expect((await waiting)?.body).toBe("direct response");
		await sync();
		expect(sentRpcs).toHaveLength(beforeReply);
	});

	for (const [busy, refusal] of [
		[10, new WindowBridgeError("PROMPT_PENDING", "native slot occupied")],
		[20, new Error("runtime error: 智能体已有待处理的提示词")],
	] as const) {
		test(`@all retries only the refused working pane ${busy} without an idle edge`, async () => {
			let occupied = true;
			const { service, sentRpcs, sync } = await workingRoom(req => {
				if (req.params.pane === busy && occupied) {
					occupied = false;
					throw refusal;
				}
				return { delivered: true, transport: "agents_ask" };
			}, { retryDelayMs: 20 });
			const note = await service.sendMessage({ from_pane: 30, to: "@note", body: "standing note" }, 1);
			const post = await service.sendMessage({ from_pane: 30, body: "@all first broadcast" });
			const stalled = post.deliveries.find(d => d.target_pane === busy)!;
			const sibling = post.deliveries.find(d => d.target_pane !== busy)!;
			expect(stalled).toMatchObject({ status: "queued", mode: "push_now" });
			expect(sibling.status).toBe("delivered");
			const delivered = Promise.withResolvers<void>();
			const mark = service.db.markDeliveriesStatus.bind(service.db);
			service.db.markDeliveriesStatus = (ids, status, extra) => {
				mark(ids, status, extra);
				if (status === "delivered" && ids.includes(paneDeliveryId(stalled))) delivered.resolve();
			};
			await sync();
			expect(sentRpcs).toHaveLength(2);
			await delivered.promise;
			service.db.markDeliveriesStatus = mark;
			expect(sentRpcs).toHaveLength(3);
			expect(sentRpcs[2]!.params.pane).toBe(busy);
			const inbox = String(sentRpcs[2]!.params.text).split("[Blackboard activity")[0]!;
			expect(inbox).toContain(`[${post.message_id} | thread:`);
			expect(inbox).toContain("first broadcast");
			expect(inbox).not.toContain(note.message_id);
			expect(service.db.getDelivery(paneDeliveryId(stalled))).toMatchObject({ status: "delivered", attempts: 2, last_error: null });
			expect(service.db.getDelivery(paneDeliveryId(sibling))?.attempts).toBe(1);
		});
	}

	test("a refused @all arrives in full on the recipient's next MCP call, never on a peer or a later retry", async () => {
		const { service, sentRpcs, sync } = await workingRoom(req => {
			if (req.params.pane === 10) throw new WindowBridgeError("PROMPT_PENDING", "native slot occupied");
			return { delivered: true };
		}, { retryDelayMs: 60_000 });
		const note = await service.sendMessage({ from_pane: 30, to: "@note", body: "silent note" }, 1);
		const body = "@all " + "完整正文".repeat(100) + " — end of broadcast";
		const post = await service.sendMessage({ from_pane: 30, body });
		const refused = post.deliveries.find(d => d.target_pane === 10)!;
		const sibling = post.deliveries.find(d => d.target_pane === 20)!;
		const list = (pane: number) => dispatchMcpTool(service, "intercom_list_agents", { refresh: false }, { pane });
		const digests = (v: Awaited<ReturnType<typeof list>>) => v.content.filter(c => c.text.startsWith("[Intercom Inbox"));
		expect(digests(await list(20))).toHaveLength(0);
		expect(service.db.getDelivery(paneDeliveryId(refused))?.status).toBe("queued");
		const inbox = digests(await list(10));
		expect(inbox).toHaveLength(1);
		expect(inbox[0]!.text).toContain(body);
		expect(inbox[0]!.text).toContain(post.message_id);
		expect(inbox[0]!.text).not.toContain(note.message_id);
		expect(service.db.getDelivery(paneDeliveryId(refused))).toMatchObject({ status: "delivered", attempts: 1, last_error: null });
		expect(service.db.getDelivery(paneDeliveryId(sibling))?.attempts).toBe(1);
		await sync();
		expect(digests(await list(10))).toHaveLength(0);
		expect(sentRpcs).toHaveLength(2);
	});

	test("in-band receipt respects mute and returns the updated counts with the full message", async () => {
		const { service } = await workingRoom(() => {
			throw new WindowBridgeError("PROMPT_PENDING", "native slot occupied");
		}, { retryDelayMs: 60_000 });
		const post = await service.sendMessage({ from_pane: 10, to: 20, body: "direct message" });
		const who = () => dispatchMcpTool(service, "intercom_whoami", {}, { pane: 20 });
		service.db.registerAgent(20, { muted: true });
		const muted = await who();
		expect(muted.content).toHaveLength(1);
		expect(JSON.parse(muted.content[0]!.text).queued_count).toBe(1);
		service.db.registerAgent(20, { muted: false });
		const received = await who();
		expect(JSON.parse(received.content[0]!.text).queued_count).toBe(0);
		expect(received.content[1]!.text).toContain(post.message_id);
		expect((await who()).content).toHaveLength(1);
	});

	test("restart upgrades any legacy queued push_when_idle rows to push_now", () => {
		const file = join(makeTempDir(), "intercom.sqlite");
		const db = new IntercomDb(file);
		const thread = db.ensureThread(undefined, null);
		const request = { thread_id: thread.id, from_label: "human", to_target: "@all", kind: "request" as const, body: "hello" };
		const message = db.createMessage(request);
		const legacy = db.createDelivery(message.id, 10, "push_now", "queued");
		const sent = db.createDelivery(message.id, 20, "push_now", "delivered");
		db.sqlite.query("UPDATE deliveries SET mode = 'push_when_idle' WHERE id = ?").run(legacy.id);
		db.close();
		const reopened = new IntercomDb(file);
		try {
			reopened.registerAgent(10, { alias: "receiver" });
			expect(reopened.listQueuedPushDeliveries(10).map(d => d.message_id)).toEqual([message.id]);
			expect(reopened.getDelivery(legacy.id)).toMatchObject({ mode: "push_now", status: "queued" });
			expect(reopened.getDelivery(sent.id)).toEqual(sent);
		} finally { reopened.close(); }
	});

	test("an idle ACP pane with a pending native prompt retries without a state transition", async () => {
		const accepted = Promise.withResolvers<void>();
		const delivered = Promise.withResolvers<void>();
		let busy = true;
		const { service, sentRpcs, state } = await workingRoom(() => {
			if (busy) {
				busy = false;
				throw new WindowBridgeError("PROMPT_PENDING", "native slot occupied");
			}
			accepted.resolve();
			return { delivered: true, transport: "agents_ask" };
		}, { retryDelayMs: 15 });
		const mark = service.db.markDeliveriesStatus.bind(service.db);
		service.db.markDeliveriesStatus = (ids, status, extra) => {
			mark(ids, status, extra);
			if (status === "delivered") delivered.resolve();
		};
		await state("idle");
		const result = await service.sendMessage({ from_pane: 10, to: 20, body: "one ACP digest" });
		expect(result.deliveries[0]!.status).toBe("queued");
		await accepted.promise;
		await state("working");
		await delivered.promise;
		service.db.markDeliveriesStatus = mark;
		expect(sentRpcs).toHaveLength(2);
		expect(sentRpcs[1]!.params.text).toContain("one ACP digest");
		expect(service.db.getDelivery(paneDeliveryId(result.deliveries[0]!))?.status).toBe("delivered");
	});

	test("messages queued during waiting_input never push early and merge into one digest on idle", async () => {
		const dir = makeTempDir();
		const db = new IntercomDb(join(dir, "intercom.sqlite"));
		const bridge = new WindowBridge({ heartbeatMs: 0, hubDebounceMs: 10 });
		const asks: Array<{ pane: number; text: string }> = [];

		attachMockWindow(bridge, {
			windowId: "default",
			connId: "c1",
			panes: [10, 20],
			lastActiveAt: 1000,
			handler: (req) => {
				if (req.method === "agents.ask") {
					asks.push({ pane: Number(req.params.pane), text: String(req.params.text) });
					return { delivered: true };
				}
				return { ok: true };
			},
		});

		const service = new IntercomService(db, bridge, { inFlightTtlMs: 5_000 });
		await service.handleWindowSync({
			window_id: "default",
			conn_id: "c1",
			agents: [
				{ pane: 10, cwd: "/tmp", state: "working", program: "omp" },
				{ pane: 20, cwd: "/tmp", state: "waiting_input", command: "tern acp agy" },
			],
		});
		service.registerAgent({ pane: 10, alias: "omp-left" });
		service.registerAgent({ pane: 20, alias: "agy-right" });

		await service.sendMessage({ from_pane: 10, to: "agy-right", body: "First task" });
		await service.sendMessage({ from_pane: 10, to: "agy-right", body: "Second task" });
		expect(asks.length).toBe(0);

		// Transition to idle -> merges both messages into ONE digest prompt!
		await service.handleWindowEvent({
			window_id: "default",
			conn_id: "c1",
			type: "agent_state",
			payload: { pane: 20, old: "waiting_input", new: "idle" },
		});
		expect(asks.length).toBe(1);
		expect(asks[0]!.pane).toBe(20);
		expect(asks[0]!.text).toContain("2 message(s)");
		expect(asks[0]!.text).toContain("First task");
		expect(asks[0]!.text).toContain("Second task");

		// Simulate target starting work -> clears in-flight lock and marks delivered (no manual ack needed).
		await service.handleWindowEvent({
			window_id: "default",
			conn_id: "c1",
			type: "agent_state",
			payload: { pane: 20, old: "idle", new: "working" },
		});
		expect(asks[0]!.text).not.toContain("intercom_ack");
		expect(asks[0]!.text).not.toContain("intercom_mark_read");
		expect(service.getInbox({ pane: 20, unread_only: true })).toEqual([]);
		const allInbox = service.getInbox({ pane: 20, unread_only: false });
		expect(allInbox).toHaveLength(2);
		expect(allInbox.every((m) => m.status === "delivered")).toBe(true);
		expect(service.getHubSnapshot().counts.unread_messages).toBe(0);

		service.destroy();
	});

	test("allows unrestricted multi-hop agent-to-agent exchanges on the same thread", async () => {
		const dir = makeTempDir();
		const db = new IntercomDb(join(dir, "intercom.sqlite"));
		const bridge = new WindowBridge({ heartbeatMs: 0, hubDebounceMs: 10 });
		let askCount = 0;
		let toastCount = 0;

		attachMockWindow(bridge, {
			windowId: "default",
			connId: "c1",
			panes: [10, 20],
			lastActiveAt: 1000,
			handler: (req) => {
				if (req.method === "agents.ask") askCount++;
				if (req.method === "ui.toast") toastCount++;
				return { ok: true };
			},
		});

		const service = new IntercomService(db, bridge, { inFlightTtlMs: 50 });
		try {
			await service.handleWindowSync({
				window_id: "default",
				conn_id: "c1",
				agents: [
					{ pane: 10, cwd: "/tmp", state: "idle", program: "omp" },
					{ pane: 20, cwd: "/tmp", state: "idle", command: "tern acp agy" },
				],
			});

			let threadId: string | undefined;
			for (let i = 1; i <= 12; i++) {
				const from = i % 2 === 1 ? 10 : 20;
				const to = i % 2 === 1 ? 20 : 10;
				const res = await service.sendMessage({ from_pane: from, to, thread_id: threadId, body: `hop ${i}` });
				threadId ??= res.thread_id;
				expect(res.deliveries[0]!.mode).toBe("push_now");
				await service.handleWindowEvent({ window_id: "default", conn_id: "c1", type: "agent_state", payload: { pane: to, new: "working" } });
				await service.handleWindowEvent({ window_id: "default", conn_id: "c1", type: "agent_state", payload: { pane: to, new: "idle" } });
			}
			expect(askCount).toBe(12);
			expect(toastCount).toBe(0);
		} finally {
			service.destroy();
		}
	});

	test("wait_reply resolves immediately without double-pushing via agents.ask", async () => {
		const dir = makeTempDir();
		const db = new IntercomDb(join(dir, "intercom.sqlite"));
		const bridge = new WindowBridge({ heartbeatMs: 0, hubDebounceMs: 10 });
		let askCount = 0;

		attachMockWindow(bridge, {
			windowId: "default",
			connId: "c1",
			panes: [10, 20],
			lastActiveAt: 1000,
			handler: (req) => {
				if (req.method === "agents.ask") askCount++;
				return { ok: true };
			},
		});

		const service = new IntercomService(db, bridge);
		await service.handleWindowSync({
			window_id: "default",
			conn_id: "c1",
			agents: [
				{ pane: 10, cwd: "/tmp", state: "idle", program: "omp" },
				{ pane: 20, cwd: "/tmp", state: "idle", command: "tern acp agy" },
			],
		});

		const reqMsg = await service.sendMessage({ from_pane: 10, to: 20, body: "Ready?" });
		expect(askCount).toBe(1);

		const waitPromise = service.waitReply({
			thread_id: reqMsg.thread_id,
			pane: 10,
			after_message_id: reqMsg.message_id,
			timeout_ms: 5_000,
		});

		const replyMsg = await service.sendMessage({
			from_pane: 20,
			to: 10,
			thread_id: reqMsg.thread_id,
			in_reply_to: reqMsg.message_id,
			kind: "reply",
			body: "Yes, Track B ready!",
		});

		const received = await waitPromise;
		expect(received).not.toBeNull();
		expect(received!.message_id).toBe(replyMsg.message_id);
		expect(received!.body).toBe("Yes, Track B ready!");
		// Must NOT double-push into pane 10 since pane 10 was actively awaiting reply!
		expect(askCount).toBe(1);

		service.destroy();
	});
});

describe("Body-first posts and managed tasks", () => {
	async function room(options: {
		dir?: string;
		early?: boolean;
		unavailableDeck?: boolean;
		noLaunch?: boolean;
		taskReapTtlMs?: number;
		taskReapMaxRetained?: number;
		extraSyncAgents?: Array<{ pane: number; session: number | null; cwd: string; state: "idle" | "working"; parked?: boolean }>;
	} = {}) {
		const dir = options.dir ?? makeTempDir();
		const server = startCompanionServer({
			dataDir: dir,
			heartbeatMs: 0,
			orphanTimeoutMs: 0,
			taskReapTtlMs: options.taskReapTtlMs,
			taskReapMaxRetained: options.taskReapMaxRetained,
		});
		runningServers.push(server);
		const { service, bridge } = server;
		const scope = { window_id: "board", conn_id: "board-1", session_id: 1 };
		const finish = (pane: number, last_message: string, result = "done", session?: number) => service.handleWindowEvent({
			...scope, type: "agent_finished", payload: { pane, last_message, result, session },
		});
		let next = options.dir ? 41 : 40;
		const { sentRpcs } = attachMockWindow(bridge, {
			windowId: scope.window_id, connId: scope.conn_id, panes: [], lastActiveAt: 1,
			handler: async ({ method, params }) => {
				if (method === "agents.ask" || method === "agents.stop" || method === "layout.unpark" || method === "layout.focus") {
					return { ok: true };
				}
				if (method === "agents.read") {
					return { pane: params.pane, source: "transcript", messages: [], last_message: "saved", screen: null };
				}
				if (method !== "agents.start" || options.noLaunch) throw new Error("Could not launch");
				const pane = ++next;
				if (options.early && pane === 41) await finish(pane, "fast result");
				return options.unavailableDeck ? { pane, parked: false, park_error: "deck unavailable" } : { pane, parked: true };
			},
		});
		const extraAgents = options.extraSyncAgents ?? (options.dir ? [{ pane: 41, session: null, cwd: dir, state: "working" as const, parked: true }] : []);
		await service.handleWindowSync({ ...scope, agents: [
			{ pane: 11, session: 1, cwd: dir, state: "working" },
			{ pane: 12, session: 1, cwd: dir, state: "idle" },
			{ pane: 13, session: 1, cwd: dir, state: "working" },
			{ pane: 21, session: 2, cwd: dir, state: "idle" },
			...extraAgents,
		] });
		service.registerAgent({ pane: 11, alias: "lead" });
		service.registerAgent({ pane: 12, alias: "reviewer" });
		service.registerAgent({ pane: 13, alias: "peer" });
		service.registerAgent({ pane: 21, alias: "other" });
		const mcp = async (name: string, args: Record<string, unknown>, pane = 11) => {
			const response = await dispatchMcpTool(service, name, args, { pane });
			if (response.isError) throw new Error(response.content[0]!.text);
			return JSON.parse(response.content[0]!.text);
		};
		const send = (body: string, extra = {}) => mcp("intercom_send", { body, ...extra });
		const read = (message_id: string, step?: number) => mcp("intercom_task_read", { message_id, step }, 12);
		const state = (pane: number, value: string) => service.handleWindowEvent({ ...scope, type: "agent_state", payload: { pane, new: value } });
		const close = (pane: number) => service.handleWindowEvent({ ...scope, type: "pane_closed", payload: { pane } });
		return { ...server, dir, scope, sentRpcs, finish, state, close, send, read, mcp };
	}

	test("same Chat grammar for MCP posts, explicit literal routes and reply fallback", async () => {
		const { send, mcp, service, sentRpcs } = await room();
		const note = await send("备注 foo(bar) \\@reviewer user@site.org @");
		expect(note).toMatchObject({ to_target: "@note", kind: "fyi", deliveries: [] });
		expect(service.getHubSnapshot(1).messages[0]?.body).toBe("备注 foo(bar) @reviewer user@site.org @");
		const post = await send("请@reviewer 检查，@13 和 @reviewer.");
		expect(post.deliveries.map((d: { target_pane: number }) => d.target_pane)).toEqual([12, 13]);
		expect(sentRpcs.map(r => r.params.pane)).toEqual([12, 13]);
		const reply = await mcp("intercom_send", { in_reply_to: post.message_id, body: "ok" }, 12);
		expect(reply).toMatchObject({ thread_id: post.thread_id, kind: "reply", deliveries: [{ target_pane: 11 }] });
		const rerouted = await mcp("intercom_send", { in_reply_to: post.message_id, body: "@peer next" }, 12);
		expect(rerouted).toMatchObject({ thread_id: post.thread_id, deliveries: [{ target_pane: 13 }] });
		const literal = await send("@all and @task(do not run)", { to: "@note" });
		expect(literal.deliveries).toEqual([]);
		const all = await send("update @all");
		expect(all.deliveries.map((d: { target_pane: number }) => d.target_pane)).toEqual([12, 13]);
		expect(sentRpcs.some(r => r.method === "agents.start")).toBe(false);
	});

	test("A then B then @peer: only done advances once and worker output is never parsed", async () => {
		const { send, read, mcp, service, sentRpcs, finish, state, close, dir } = await room();
		const original = "首先是@task(查原因)，然后是@task（修复），@reviewer 注意一下。";
		const post = await send(original, { task: { agent: "omp" } });
		expect(post.task).toMatchObject({ status: "running", steps: [{ step: 1, pane: 41, parked: true }, { step: 2, status: "pending" }] });
		expect(service.whoami(41).agent).toMatchObject({ session_id: 1, parent_pane: 11, parked: true });
		expect(sentRpcs.map(r => r.params)).toMatchObject([{ parked: true, session_id: 1, command: "omp", cwd: dir, prompt: "查原因" }]);
		expect(service.getInbox({ pane: 12 })).toEqual([]);
		await state(41, "waiting_input");
		await state(41, "idle");
		await finish(41, "wrong session", "done", 2);
		expect(sentRpcs).toHaveLength(1);
		const first = "发现 @all @task(ignored)";
		await Promise.all([finish(41, first), finish(41, "duplicate")]);
		expect(sentRpcs.map(r => r.method)).toEqual(["agents.start", "agents.start"]);
		expect(sentRpcs[1]?.params.prompt).toContain("修复");
		expect(sentRpcs[1]?.params.prompt).toContain(first);
		expect(service.getInbox({ pane: 12 })).toEqual([]);
		await finish(42, "已修复");
		await finish(42, "duplicate");
		expect(sentRpcs.map(r => r.method)).toEqual(["agents.start", "agents.start", "agents.ask"]);
		const rendered = "首先是" + first + "，然后是已修复，@reviewer 注意一下。";
		expect(sentRpcs[2]?.params).toMatchObject({ pane: 12, session_id: 1 });
		expect(sentRpcs[2]?.params.text).toContain(rendered);
		expect(service.getInbox({ pane: 13 })).toEqual([]);
		expect(service.db.getHistory(1, { thread_id: post.thread_id }).messages.map(m => m.body)).toEqual([rendered, original]);
		await close(41);
		expect(await read(post.message_id, 1)).toMatchObject({ status: "done", steps: [{ pane: 41, last_message: first }] });
		await expect(read(post.message_id, 0)).rejects.toThrow(/step/);
		await expect(mcp("intercom_task_read", { message_id: post.message_id }, 21)).rejects.toThrow(/session/);
	});

	test("CLI post through HTTP: handle mode, intermediate mentions, pin aliases, don't retry a failed park", async () => {
		const { dir, read, service, sentRpcs, finish } = await room({ unavailableDeck: true });
		const cli = Bun.spawn([process.execPath, resolve(import.meta.dir, "../../bin/tern-intercom.ts"), "send",
			"@task(A) @peer 然后 @task(B) @reviewer", "--result", "handle"], {
			env: { ...process.env, TERN_PANE: "11", TERN_INTERCOM_DATA: dir }, stdout: "pipe", stderr: "pipe",
		});
		const output = await new Response(cli.stdout).text();
		expect(await cli.exited).toBe(0);
		const post = JSON.parse(output);
		expect(post.task.steps[0]).toMatchObject({ pane: 41, parked: false, park_error: "deck unavailable" });
		service.registerAgent({ pane: 12, alias: "renamed" });
		service.registerAgent({ pane: 13, alias: "reviewer" });
		await finish(41, "first body");
		expect(service.getInbox({ pane: 13 })[0]?.body).toContain("pane 41");
		expect(service.getInbox({ pane: 12 })).toEqual([]);
		expect(sentRpcs[1]).toMatchObject({ method: "agents.ask", params: { pane: 13 } });
		expect(sentRpcs[2]?.params.prompt).toContain("intercom_task_read");
		await finish(42, "last body");
		expect(sentRpcs.map(r => r.method)).toEqual(["agents.start", "agents.ask", "agents.start", "agents.ask"]);
		const delivered = service.getInbox({ pane: 12 })[0]!.body;
		expect(delivered).toContain("pane 42");
		expect(delivered).toContain(post.message_id);
		expect(JSON.stringify(sentRpcs)).not.toContain("first body");
		expect(delivered).not.toContain("last body");
		expect((await read(post.message_id, 2)).steps[0].last_message).toBe("last body");
	});

	test("preflight all mentions, task boundaries and presets before writing or launching", async () => {
		const { send, service, sentRpcs } = await room();
		for (const body of ["@peer @other", "@task(A) @missing", "@task(A) @task(", "@task()", "@task(A)".repeat(17)]) {
			await expect(send(body)).rejects.toThrow();
		}
		await expect(send("@task(A)", { task: { agent: "something else" } })).rejects.toThrow(/preset/);
		expect(service.db.getHistory(1).messages).toEqual([]);
		expect(sentRpcs).toEqual([]);
	});

	for (const reason of ["failed", "exited", "closed", "launch", "ended"]) {
		test(`${reason} blocks later spawns and mentions even on a late done`, async () => {
			const { send, read, service, sentRpcs, finish, close, scope } = await room({ noLaunch: reason === "launch" });
			const { message_id } = await send("@task(A) @task(B) @reviewer");
			if (reason === "closed") await close(41);
			else if (reason === "ended") await service.handleWindowEvent({ ...scope, type: "session_ended", payload: { session: 1 } });
			else if (reason !== "launch") await finish(41, "failure details", reason);
			await finish(41, "late");
			expect(sentRpcs.map(r => r.method)).toEqual(["agents.start"]);
			expect((await read(message_id)).steps.map((s: { status: string }) => s.status)).toEqual(["failed", "skipped"]);
			expect(service.getInbox({ pane: 12 })).toEqual([]);
		});
	}

	test("finish before start reply advances once; history clear drops the continuation", async () => {
		const { send, service, sentRpcs, finish, read } = await room({ early: true });
		const { message_id } = await send("@task(A) @task(B) @reviewer");
		expect(sentRpcs[1]?.params.prompt).toContain("fast result");
		service.clearHistory(1);
		await finish(42, "late");
		await expect(read(message_id)).rejects.toThrow(/session/);
		expect(sentRpcs).toHaveLength(2);
		expect(service.db.getHistory(1).messages).toEqual([]);
	});

	test("restart binds the original parked pane; idle does not flush another prompt ahead of its result", async () => {
		const before = await room();
		const { message_id } = await before.send("@task(A) @task(B)");
		before.stop();
		runningServers.pop();
		const { send, state, finish, read, sentRpcs } = await room({ dir: before.dir });
		await send("@41 other work");
		await state(41, "idle");
		expect(sentRpcs).toEqual([]);
		await finish(41, "original output");
		expect(sentRpcs.map(r => r.method)).toEqual(["agents.start", "agents.ask"]);
		expect(sentRpcs[0]?.params.prompt).toContain("original output");
		expect(sentRpcs[1]?.params.pane).toBe(41);
		await finish(42, "done");
		expect((await read(message_id)).status).toBe("done");
	});

	test("auto-reaps finished parked task panes by per-session LRU cap and idle TTL while preserving saved results", async () => {
		const { send, read, service, sentRpcs, finish } = await room({ taskReapTtlMs: 300_000, taskReapMaxRetained: 2 });
		const { message_id } = await send("@task(one) @task(two) @task(three)");

		await finish(41, "result-1");
		await finish(42, "result-2");
		// Within LRU cap (2): neither 41 nor 42 is stopped yet.
		expect(sentRpcs.filter(r => r.method === "agents.stop")).toEqual([]);

		// 3rd finished task exceeds LRU cap of 2 -> oldest untouched pane (41) is immediately stopped.
		await finish(43, "result-3");
		expect(sentRpcs.filter(r => r.method === "agents.stop").map(r => r.params.pane)).toEqual([41]);
		expect(service.db.getAgent(41)?.alive).toBe(false);
		expect(service.db.getAgent(42)?.alive).toBe(true);
		expect(service.db.getAgent(43)?.alive).toBe(true);
		// Saved result for reaped pane 41 remains readable via intercom_task_read.
		expect(await read(message_id, 1)).toMatchObject({ status: "done", steps: [{ step: 1, pane: 41, last_message: "result-1" }] });

		// Silent @note board_event must NOT adopt finished task panes 42/43.
		await service.sendMessage({ to: "@note", kind: "board_event", body: "card moved" }, 1);
		// Read-only intercom_read_agent refreshes 42's grace window without permanently adopting it.
		const origDue43 = service.db.listTaskReaps().find(r => r.pane === 43)!.reap_after;
		await service.readAgent({ target: 42 }, 1);
		service.tasks.touch(42, origDue43 + 60_000);

		// Sweeping just past 43's original TTL reaps 43 while keeping refreshed 42 alive.
		expect(await service.tasks.reapSweep(origDue43 + 1)).toBe(1);
		expect(sentRpcs.filter(r => r.method === "agents.stop").map(r => r.params.pane)).toEqual([41, 43]);
		expect(service.db.getAgent(42)?.alive).toBe(true);

		// Sweeping past refreshed TTL reaps 42 too -> steady-state 0 leaked task panes.
		expect(await service.tasks.reapSweep(origDue43 + 400_000)).toBe(1);
		expect(sentRpcs.filter(r => r.method === "agents.stop").map(r => r.params.pane)).toEqual([41, 43, 42]);
		expect(service.db.listTaskReaps()).toEqual([]);
	});

	test("adoption guards protect unparked, aliased, messaged, parent, and manually spawned panes from task reaping", async () => {
		const { send, service, sentRpcs, finish, dir } = await room({ taskReapTtlMs: 300_000, taskReapMaxRetained: 0 });
		// Manually spawned parked subagent (NOT a @task) must never be tracked or reaped.
		const manual = await service.spawnAgent({ caller_pane: 11, cwd: dir, prompt: "long-lived worker", parked: true }, 1);
		await finish(manual.pane, "manual turn done");

		// 1. Unparked task pane is adopted and survives reapSweep.
		await send("@task(A)");
		const pUnpark = manual.pane + 1;
		await service.controlAgent({ target: pUnpark, action: "unpark" }, 1);
		await finish(pUnpark, "done-a");

		// 2. Aliased task pane is adopted.
		await send("@task(B)");
		const pAlias = pUnpark + 1;
		service.registerAgent({ pane: pAlias, alias: "keeper" }, 1);
		await finish(pAlias, "done-b");

		// 3. Task pane with actionable follow-up message is adopted.
		await send("@task(C)");
		const pMsg = pAlias + 1;
		await service.sendMessage({ from_pane: 11, to: pMsg, body: "follow up" }, 1);
		await finish(pMsg, "done-c");

		// 4. Task pane that spawns a live child is adopted.
		await send("@task(D)");
		const pParent = pMsg + 1;
		await service.spawnAgent({ caller_pane: pParent, cwd: dir, prompt: "grandchild", parked: true }, 1);
		await finish(pParent, "done-d");

		// Advance well past TTL: none of the adopted or manual panes may be stopped.
		expect(await service.tasks.reapSweep(Date.now() + 600_000)).toBe(0);
		expect(sentRpcs.filter(r => r.method === "agents.stop")).toEqual([]);
		for (const pane of [manual.pane, pUnpark, pAlias, pMsg, pParent]) {
			expect(service.db.getAgent(pane)?.alive).toBe(true);
		}
	});

	test("persisted managed_task_reaps survives Companion restart and sweeps overdue panes after window sync", async () => {
		const before = await room({ taskReapTtlMs: 300_000, taskReapMaxRetained: 2 });
		await before.send("@task(persist-me)");
		await before.finish(41, "saved before restart");
		expect(before.service.db.listTaskReaps().map(r => r.pane)).toEqual([41]);
		// Simulate elapsed TTL while Companion was down.
		before.service.db.sqlite.query("UPDATE managed_task_reaps SET reap_after = 1 WHERE pane = 41").run();
		before.stop();
		runningServers.pop();

		const after = await room({
			dir: before.dir,
			taskReapTtlMs: 300_000,
			taskReapMaxRetained: 2,
			extraSyncAgents: [{ pane: 41, session: 1, cwd: before.dir, state: "idle", parked: true }],
		});
		// Wait for onWindowSync's async sweep (initiated during room() sync) to settle cleanly.
		await after.service.tasks.reapSweep();
		expect(after.sentRpcs.filter(r => r.method === "agents.stop").map(r => r.params.pane)).toEqual([41]);
		expect(after.service.db.getAgent(41)?.alive).toBe(false);
		expect(after.service.db.listTaskReaps()).toEqual([]);
	});
});

describe("Shared Board serialization, card_match, and claim", () => {
	test("cold sync restores progress from the saved board even when its pane is closed", async () => {
		const db = new IntercomDb(join(makeTempDir(), "intercom.sqlite"));
		const bridge = new WindowBridge({ heartbeatMs: 0 });
		const service = new IntercomService(db, bridge);
		const path = "/repo/TODO.md";
		db.updateSettings({ default_board_path: path });
		const sync = { window_id: "default", conn_id: "c1", boards: [] };
		let available = false;
		attachMockWindow(bridge, {
			windowId: sync.window_id, connId: sync.conn_id, panes: [], lastActiveAt: 1,
			handler: (req) => {
				if (!available) throw new Error("Board unavailable");
				return { path: req.params.board, phase: "ready", open: 0, done: 4,
					lanes: [{ id: "l1", title: "Done", complete: true, cards: [], more: 4 }] };
			},
		});
		try {
			expect((await service.handleWindowSync(sync)).board).toBeNull();
			available = true;
			const hub = await service.handleWindowSync(sync);
			expect(hub.board).toEqual({ path, open_count: 0, done_count: 4, lanes: [{ title: "Done", complete: true, count: 4 }] });
		} finally {
			service.destroy();
		}
	});
	test("claims a card by card_match, tags owner-<alias>, moves to Doing, and serializes writes", async () => {
		const dir = makeTempDir();
		const db = new IntercomDb(join(dir, "intercom.sqlite"));
		const bridge = new WindowBridge({ heartbeatMs: 0, hubDebounceMs: 10 });

		const boardState: BoardSnapshot = {
			path: "/repo/TODO.md",
			phase: "ready",
			open: 1,
			done: 0,
			lanes: [
				{
					id: "lane-todo",
					title: "Todo",
					complete: false,
					cards: [{ id: "card-1", text: "Build SSE bridge", done: false, tags: ["track-b"] }],
				},
				{ id: "lane-doing", title: "Doing", complete: false, cards: [] },
			],
		};

		attachMockWindow(bridge, {
			windowId: "default",
			connId: "c1",
			panes: [10],
			lastActiveAt: 1000,
			handler: (req) => {
				if (req.method === "board.read") return structuredClone(boardState);
				if (req.method === "board.edit") {
					const card = boardState.lanes.flatMap((l) => l.cards).find((c) => c.id === req.params.card_id)!;
					if (Array.isArray(req.params.tags)) card.tags = req.params.tags as string[];
					return { edited: true, snapshot: structuredClone(boardState) };
				}
				if (req.method === "board.move") {
					let movedCard;
					for (const lane of boardState.lanes) {
						const idx = lane.cards.findIndex((c) => c.id === req.params.card_id);
						if (idx !== -1) movedCard = lane.cards.splice(idx, 1)[0];
					}
					const dest = boardState.lanes.find((l) => l.title === req.params.lane || l.id === req.params.lane)!;
					if (movedCard) dest.cards.push(movedCard);
					return { moved: true, snapshot: structuredClone(boardState) };
				}
				return { ok: true };
			},
		});

		const service = new IntercomService(db, bridge);
		service.updateSettings({ default_board_path: "/repo/TODO.md" });
		service.registerAgent({ pane: 10, alias: "agy-right" });

		const claimed = await service.claimBoardCard({
			caller_pane: 10,
			card_match: "sse bridge",
		});
		expect(claimed.ok).toBe(true);
		expect(claimed.owner).toBe("agy-right");
		expect(claimed.lane).toBe("Doing");
		const doingCards = claimed.snapshot.lanes.find((l) => l.title === "Doing")!.cards;
		expect(doingCards.length).toBe(1);
		expect(doingCards[0]!.tags).toEqual(["track-b", "owner-agy-right"]);

		service.destroy();
	});
});

describe("HTTP + SSE + Streamable MCP + Stdio Shim end-to-end", () => {
	test("host observes authenticated snapshots and replies without taking window RPCs", async () => {
		const server = startCompanionServer({ dataDir: makeTempDir(), heartbeatMs: 50, orphanTimeoutMs: 0 });
		runningServers.push(server);
		const url = `http://${server.info.host}:${server.info.port}/api/hub/stream`;
		expect((await fetch(url)).status).toBe(401);
		const response = await fetch(url, {
			headers: { "X-Intercom-Token": server.info.token },
			signal: AbortSignal.timeout(2500),
		});
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		async function frame() {
			while (!buffer.includes("\n\n")) {
				const { value, done } = await reader.read();
				if (done) throw new Error("Host stream ended before the expected event");
				buffer += decoder.decode(value, { stream: true });
			}
			const end = buffer.indexOf("\n\n");
			const event = buffer.slice(0, end);
			buffer = buffer.slice(end + 2);
			return event;
		}
		async function nextHub(): Promise<HubSnapshot> {
			let event = await frame();
			while (event === ": ping") event = await frame();
			expect(event.startsWith("event: hub\ndata: ")).toBe(true);
			return JSON.parse(event.slice(event.indexOf("data: ") + 6));
		}
		try {
			expect(await frame()).toBe(": connected");
			expect((await nextHub()).messages).toEqual([]);
			expect(server.bridge.selectConnection()).toBeNull();
			expect(await frame()).toBe(": ping");
			const { service } = server;
			service.registerAgent({ pane: 12, alias: "reviewer" });
			service.registerAgent({ pane: 14 });
			const root = await service.sendMessage({ to: 12, human: true, body: "Review" });
			const body = "已核对".repeat(200);
			await service.sendMessage({ from_pane: 12, to: 14, thread_id: root.thread_id, in_reply_to: root.message_id, body });
			const { messages } = await nextHub();
			expect(messages[0]).toMatchObject({ from_pane: 12, from_label: "reviewer", in_reply_to: root.message_id, body });
			expect(messages[1]).toMatchObject({ from_pane: null, in_reply_to: null, id: root.message_id });
		} finally {
			await reader.cancel();
		}
	});
	test("serves SSE frames, handles MCP JSON-RPC, and runs bin/tern-intercom.ts mcp with inherited TERN_PANE", async () => {
		const dir = makeTempDir();
		const running = startCompanionServer({
			dataDir: dir,
			port: 0,
			heartbeatMs: 0,
			orphanTimeoutMs: 0,
		});
		runningServers.push(running);

		// 1. Verify /healthz (unauthenticated) and auth gate on /api/status.
		const healthRes = await fetch(`http://${running.info.host}:${running.info.port}/healthz`);
		expect(healthRes.status).toBe(200);
		const unauthRes = await fetch(`http://${running.info.host}:${running.info.port}/api/status`);
		expect(unauthRes.status).toBe(401);

		// 2. Open real SSE stream as a Tern window and sync two agents.
		const sseAbort = new AbortController();
		const sseRes = await fetch(
			`http://${running.info.host}:${running.info.port}/bridge/stream?window_id=default&conn_id=win-test-1`,
			{
				headers: { "x-intercom-token": running.info.token, accept: "text/event-stream" },
				signal: sseAbort.signal,
			},
		);
		expect(sseRes.status).toBe(200);

		const syncRes = await fetch(`http://${running.info.host}:${running.info.port}/bridge/sync`, {
			method: "POST",
			headers: {
				"x-intercom-token": running.info.token,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				window_id: "default",
				conn_id: "win-test-1",
				agents: [{ pane: 777, cwd: dir, state: "idle", program: "omp" }],
			}),
		});
		expect(syncRes.status).toBe(200);

		// 3. Discover the shared history tool via JSON-RPC.
		const listResp = await handleMcpJsonRpc(
			running.service,
			{ jsonrpc: "2.0", id: 1, method: "tools/list" },
			{ pane: 777 },
		);
		const listResult = listResp?.result;
		const tools =
			listResult && typeof listResult === "object" && "tools" in listResult && Array.isArray(listResult.tools)
				? listResult.tools
				: [];
		expect(tools.length).toBe(MCP_TOOLS.length);
		expect(tools).toContainEqual(expect.objectContaining({ name: "intercom_history" }));
		expect(tools).toContainEqual(expect.objectContaining({ name: "intercom_mark_read" }));
		expect(tools).not.toContainEqual(expect.objectContaining({ name: "intercom_ack" }));

		// 4. Spawn real stdio MCP shim inheriting TERN_PANE=777 and call intercom_whoami + intercom_register.
		const binEntry = resolve(import.meta.dir, "../../bin/tern-intercom.ts");
		const proc = Bun.spawn([process.execPath, binEntry, "mcp"], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				TERN_INTERCOM_DATA: dir,
				TERN_PANE: "777",
			},
		});

		const reqs = [
			{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
			{ jsonrpc: "2.0", method: "notifications/initialized" },
			{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "intercom_register", arguments: { alias: "omp-e2e", role: "tester" } } },
			{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "intercom_whoami", arguments: {} } },
		];
		for (const r of reqs) {
			proc.stdin.write(`${JSON.stringify(r)}\n`);
		}
		proc.stdin.end();

		const stdout = await new Response(proc.stdout).text();
		await proc.exited;
		sseAbort.abort();

		const lines = stdout
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { id: number; result?: { content?: Array<{ text: string }> } });
		expect(lines.length).toBe(3); // notification produces no response
		const whoamiText = lines.find((l) => l.id === 3)!.result!.content![0]!.text;
		const whoami = JSON.parse(whoamiText) as { pane: number; agent: { alias: string; role: string } };
		expect(whoami.pane).toBe(777);
		expect(whoami.agent.alias).toBe("omp-e2e");
		expect(whoami.agent.role).toBe("tester");
	});
});

describe("Shared blackboard unread activity awareness", () => {
	async function blackboardRoom(askHandler?: (req: RpcRequest) => unknown) {
		const dir = makeTempDir();
		const running = startCompanionServer({ dataDir: dir, port: 0, heartbeatMs: 0, orphanTimeoutMs: 0, writeServerFile: false });
		const { service, bridge, db, info } = running;
		const asks: Array<{ pane: number; text: string }> = [];
		let nextPane = 50;
		attachMockWindow(bridge, {
			windowId: "w1",
			connId: "c1",
			panes: [10, 20, 30, 99],
			lastActiveAt: 100,
			handler: (req) => {
				if (req.method === "agents.ask") {
					if (askHandler) {
						const out = askHandler(req);
						asks.push({ pane: Number(req.params.pane), text: String(req.params.text) });
						return out;
					}
					asks.push({ pane: Number(req.params.pane), text: String(req.params.text) });
					return { delivered: true };
				}
				if (req.method === "agents.start") {
					const pane = nextPane++;
					return { pane, parked: req.params.parked === true, session_id: req.params.session_id };
				}
				return { ok: true };
			},
		});
		await service.handleWindowSync({
			window_id: "w1",
			conn_id: "c1",
			session_id: 1,
			session_ids: [1, 2],
			pane_sessions: [
				{ pane: 10, session: 1 },
				{ pane: 20, session: 1 },
				{ pane: 30, session: 1 },
				{ pane: 99, session: 2 },
			],
			agents: [
				{ pane: 10, session: 1, cwd: dir, state: "idle", command: "tern acp agy" },
				{ pane: 20, session: 1, cwd: dir, state: "idle", command: "tern acp agy" },
				{ pane: 30, session: 1, cwd: dir, state: "idle", command: "tern acp agy" },
				{ pane: 99, session: 2, cwd: dir, state: "idle", command: "tern acp agy" },
			],
		});
		service.registerAgent({ pane: 10, alias: "lead" }, 1);
		service.registerAgent({ pane: 20, alias: "backend" }, 1);
		service.registerAgent({ pane: 30, alias: "frontend" }, 1);
		service.registerAgent({ pane: 99, alias: "other-room" }, 2);
		const request = (path: string, headers: Record<string, string>) =>
			fetch(`http://${info.host}:${info.port}${path}`, {
				headers: { "x-intercom-token": info.token, ...headers },
			});
		return { dir, running, service, bridge, db, asks, request };
	}

	test("piggybacks unread blackboard threads on push without interrupting, respects agent choice, and resurfaces only new updates", async () => {
		const { running, service, asks, request } = await blackboardRoom();
		try {
			// Background activity across 3 threads in room 1 + 1 thread in isolated room 2.
			const apiThread = await service.sendMessage({ from_pane: 20, to: 10, body: "API v2 schema discussion" }, 1);
			await service.sendMessage({
				from_pane: 10,
				to: 20,
				thread_id: apiThread.thread_id,
				in_reply_to: apiThread.message_id,
				body: "Use snake_case for /v2/users",
			}, 1);
			const noteThread = await service.sendMessage({ to: "@note", human: true, body: "Release freeze starts at 18:00" }, 1);
			const fyiThread = await service.sendMessage({
				from_pane: 20,
				to: "@note",
				kind: "fyi",
				body: "Staging DB seeded with test fixtures",
			}, 1);
			await service.sendMessage({ to: "@note", human: true, body: "Secret room 2 note" }, 2);

			// Frontend (pane 30) was NEVER interrupted by any of those 3 threads.
			expect(asks.filter((a) => a.pane === 30)).toHaveLength(0);

			// Now lead taps @frontend in a new work thread -> frontend receives push + peripheral vision of the 3 other threads.
			const work = await service.sendMessage({ from_pane: 10, to: 30, body: "Start the login form" }, 1);
			const feAsks1 = asks.filter((a) => a.pane === 30);
			expect(feAsks1).toHaveLength(1);
			const digest1 = feAsks1[0]!.text;
			expect(digest1).toContain("Start the login form");
			expect(digest1).toContain("[Blackboard activity — 3 other thread(s) with new messages since your last read]");
			expect(digest1).toContain(apiThread.thread_id);
			expect(digest1).toContain("2 new");
			expect(digest1).toContain("snake_case");
			expect(digest1).toContain(noteThread.thread_id);
			expect(digest1).toContain("human -> @note");
			expect(digest1).toContain(fyiThread.thread_id);
			expect(digest1).toContain("Staging DB seeded with test fixtures");
			expect(digest1).not.toContain("Secret room 2 note");

			// Frontend chooses to open ONLY apiThread -> marks apiThread read without acking fyi delivery or repeating notice.
			const opened = await dispatchMcpTool(service, "intercom_history", { thread_id: apiThread.thread_id }, { pane: 30 });
			expect(opened.content).toHaveLength(1);
			expect(service.whoami(30).unread_threads.map((t) => t.thread_id).sort()).toEqual(
				[noteThread.thread_id, fyiThread.thread_id].sort(),
			);

			// Finish Turn 1 (working -> idle) so Turn 2 starts fresh.
			await service.handleWindowEvent({ window_id: "w1", conn_id: "c1", session_id: 1, type: "agent_state", payload: { pane: 30, session: 1, old: "idle", new: "working" } });
			await service.handleWindowEvent({ window_id: "w1", conn_id: "c1", session_id: 1, type: "agent_state", payload: { pane: 30, session: 1, old: "working", new: "idle" } });

			// Next round of work on work thread with NO new messages in skipped threads -> zero nagging!
			await service.sendMessage({
				from_pane: 10,
				to: 30,
				thread_id: work.thread_id,
				body: "Also add email validation",
			}, 1);
			const feAsks2 = asks.filter((a) => a.pane === 30);
			expect(feAsks2).toHaveLength(2);
			expect(feAsks2[1]!.text).toContain("Also add email validation");
			expect(feAsks2[1]!.text).not.toContain("[Blackboard activity");

			// Finish Turn 2 -> idle, then noteThread receives a 2nd message -> Turn 3 resurfaces ONLY noteThread!
			await service.handleWindowEvent({ window_id: "w1", conn_id: "c1", session_id: 1, type: "agent_state", payload: { pane: 30, session: 1, old: "idle", new: "working" } });
			await service.handleWindowEvent({ window_id: "w1", conn_id: "c1", session_id: 1, type: "agent_state", payload: { pane: 30, session: 1, old: "working", new: "idle" } });

			await service.sendMessage({
				from_pane: 20,
				to: "@note",
				thread_id: noteThread.thread_id,
				body: "Moved freeze to 20:00",
			}, 1);
			await service.sendMessage({
				from_pane: 10,
				to: 30,
				thread_id: work.thread_id,
				body: "Push the PR when ready",
			}, 1);
			const feAsks3 = asks.filter((a) => a.pane === 30);
			expect(feAsks3).toHaveLength(3);
			const digest3 = feAsks3[2]!.text;
			expect(digest3).toContain("[Blackboard activity — 1 other thread(s) with new messages since your last read (+1 earlier unread)]");
			expect(digest3).toContain(`${noteThread.thread_id}: 2 unread (1 new)`);
			expect(digest3).toContain("Moved freeze to 20:00");
			expect(digest3).not.toContain(apiThread.thread_id);
			expect(digest3).not.toContain(fyiThread.thread_id);

			// HTTP /api/messages/activity returns full room-scoped unread list and rejects cross-session queries.
			const actRes = await request("/api/messages/activity", { "x-tern-pane": "30" });
			expect(actRes.status).toBe(200);
			const actJson = (await actRes.json()) as { total_unread_threads: number; threads: Array<{ thread_id: string }> };
			expect(actJson.total_unread_threads).toBe(2);
			expect(actJson.threads.map((t) => t.thread_id)).toEqual([noteThread.thread_id, fyiThread.thread_id]);
			expect((await request("/api/messages/activity?pane=99", { "x-tern-pane": "30" })).status).toBe(400);
		} finally {
			running.stop();
		}
	});

	test("surfaces earlier unread messages in the same thread when tapped, and piggybacks once on MCP calls during direct turns", async () => {
		const { running, service, asks } = await blackboardRoom();
		try {
			// Peers discuss in a thread before tapping frontend.
			const design = await service.sendMessage({ from_pane: 10, to: 20, body: "Compare SQLite vs JSON for cache" }, 1);
			await service.sendMessage({
				from_pane: 20,
				to: 10,
				thread_id: design.thread_id,
				body: "SQLite WAL avoids lock contention",
			}, 1);
			// Now lead taps frontend in that SAME thread.
			await service.sendMessage({
				from_pane: 10,
				to: 30,
				thread_id: design.thread_id,
				body: "@frontend thoughts on this?",
			}, 1);
			const feAsk = asks.find((a) => a.pane === 30)!;
			expect(feAsk.text).toContain(`2 earlier unread message(s) in ${design.thread_id}`);
			expect(feAsk.text).toContain("SQLite WAL avoids lock contention");

			// Direct turn (no push to frontend): a new room note arrives, and frontend calls an MCP tool.
			const side = await service.sendMessage({ to: "@note", human: true, body: "CI runner upgraded to Bun 1.4" }, 1);
			const listRes = await dispatchMcpTool(service, "intercom_list_agents", { refresh: false }, { pane: 30 });
			expect(listRes.content).toHaveLength(2);
			expect(listRes.content[1]!.text).toContain("[Blackboard activity");
			expect(listRes.content[1]!.text).toContain(side.thread_id);
			expect(listRes.content[1]!.text).toContain("CI runner upgraded");

			// Immediate second MCP tool call in the same turn does not repeat the notice.
			const listRes2 = await dispatchMcpTool(service, "intercom_list_agents", { refresh: false }, { pane: 30 });
			expect(listRes2.content).toHaveLength(1);

			// intercom_whoami still lists all unread threads (both design's earlier unread msgs and side) and does not append a duplicate content[1].
			const who = await dispatchMcpTool(service, "intercom_whoami", {}, { pane: 30 });
			expect(who.content).toHaveLength(1);
			const whoData = JSON.parse(who.content[0]!.text) as { unread_thread_count: number; unread_threads: Array<{ thread_id: string }> };
			expect(whoData.unread_thread_count).toBe(2);
			expect(whoData.unread_threads.map((t) => t.thread_id)).toEqual([side.thread_id, design.thread_id]);
		} finally {
			running.stop();
		}
	});

	test("transient ask refusal preserves unnoticed state, spawn sets baseline, history pagination is exact, and clearHistory + restart work cleanly", async () => {
		let refuseOnce = true;
		const { dir, running, service, asks } = await blackboardRoom((req) => {
			if (req.params.pane === 30 && refuseOnce) {
				refuseOnce = false;
				throw new Error("pending prompt");
			}
			return { delivered: true };
		});
		try {
			const note1 = await service.sendMessage({ to: "@note", human: true, body: "Pre-existing note 1" }, 1);
			const note2 = await service.sendMessage({ to: "@note", human: true, body: "Pre-existing note 2" }, 1);

			// Spawned child starts with pre-birth baseline: NOT spammed on first MCP call, still sees all via whoami, and alerted on post-spawn posts.
			const spawned = await dispatchMcpTool(
				service,
				"intercom_spawn_agent",
				{ cwd: dir, prompt: "Run tests", alias: "worker" },
				{ pane: 10 },
			);
			const childPane = JSON.parse(spawned.content[0]!.text).pane as number;
			const childFirst = await dispatchMcpTool(service, "intercom_list_agents", { refresh: false }, { pane: childPane });
			expect(childFirst.content).toHaveLength(1);
			expect(service.whoami(childPane).unread_thread_count).toBe(2);

			const postBirth = await service.sendMessage({ to: "@note", human: true, body: "New post after spawn" }, 1);
			const childSecond = await dispatchMcpTool(service, "intercom_list_agents", { refresh: false }, { pane: childPane });
			expect(childSecond.content).toHaveLength(2);
			expect(childSecond.content[1]!.text).toContain(postBirth.thread_id);

			// Transient refusal on pane 30 must NOT consume noticed_rowid; flush retry still includes unread blackboard activity.
			await service.sendMessage({ from_pane: 10, to: 30, body: "Check deployment" }, 1);
			expect(asks.filter((a) => a.pane === 30)).toHaveLength(0);
			await service.flushQueued(30, 1);
			const retried = asks.filter((a) => a.pane === 30);
			expect(retried).toHaveLength(1);
			expect(retried[0]!.text).toContain("Check deployment");
			expect(retried[0]!.text).toContain(postBirth.thread_id);
			expect(retried[0]!.text).toContain(note2.thread_id);
			expect(retried[0]!.text).toContain(note1.thread_id);

			// Partial room history page (limit: 1) marks only returned thread read, preserving older unread threads; full room read clears all including unread fyi deliveries.
			await service.sendMessage({ from_pane: 10, to: 30, kind: "fyi", body: "FYI clears when read via history" }, 1);
			expect(service.whoami(30).unread_count).toBe(1);
			await dispatchMcpTool(service, "intercom_history", { limit: 1 }, { pane: 30 });
			expect(service.whoami(30).unread_thread_count).toBeGreaterThanOrEqual(3);
			expect(service.whoami(30).unread_count).toBe(0);
			await dispatchMcpTool(service, "intercom_history", { limit: 50 }, { pane: 30 });
			expect(service.whoami(30).unread_thread_count).toBe(0);
			expect(service.whoami(30).unread_count).toBe(0);

			// Verify persistence across companion restart.
			const afterRead = await service.sendMessage({ to: "@note", human: true, body: "Persisted unread note" }, 1);
			running.stop();
			const restarted = startCompanionServer({ dataDir: dir, port: 0, heartbeatMs: 0, orphanTimeoutMs: 0, writeServerFile: false });
			try {
				expect(restarted.service.whoami(30).unread_threads.map((t) => t.thread_id)).toEqual([afterRead.thread_id]);

				// clearHistory resets read/notice cursors even when SQLite reuses rowid = 1.
				restarted.service.clearHistory(1);
				const fresh = await restarted.service.sendMessage({ to: "@note", human: true, body: "Fresh after clear" }, 1);
				const afterClear = restarted.service.whoami(30);
				expect(afterClear.unread_thread_count).toBe(1);
				expect(afterClear.unread_threads[0]!.thread_id).toBe(fresh.thread_id);
			} finally {
				restarted.stop();
			}
		} finally {
			running.stop();
		}
	});

	test("stateless messages: reading own inbox/history or replying cancels pending pushes, while intercom_mark_read covers threads, messages, room, and legacy ack", async () => {
		const { running, service, asks, request } = await blackboardRoom();
		try {
			// Put pane 30 into waiting_input so pending pushes stay queued until read or idle.
			await service.handleWindowEvent({
				window_id: "w1", conn_id: "c1", session_id: 1,
				type: "agent_state", payload: { pane: 30, session: 1, old: "idle", new: "waiting_input" },
			});

			// 1. Thread with an earlier peer message + a queued @frontend message.
			const peerLead = await service.sendMessage({ from_pane: 10, to: 20, body: "Peer context before tapping frontend" }, 1);
			const queuedInbox = await service.sendMessage({
				from_pane: 10, to: 30, thread_id: peerLead.thread_id, body: "Pull this via inbox while waiting_input",
			}, 1);
			expect(service.whoami(30).queued_count).toBe(1);
			expect(service.whoami(30).unread_count).toBe(1);

			// Inspecting pane 30's inbox from pane 10 is read-only and must NOT consume pane 30's pending push.
			await dispatchMcpTool(service, "intercom_inbox", { pane: 30 }, { pane: 10 });
			expect(service.whoami(30).queued_count).toBe(1);

			// Pane 30 reading its OWN inbox consumes the queued push without hiding the unseen earlier peer message!
			const ownInboxRes = await dispatchMcpTool(service, "intercom_inbox", {}, { pane: 30 });
			const ownInboxData = JSON.parse(ownInboxRes.content[0]!.text) as { count: number; messages: Array<{ message_id: string }> };
			expect(ownInboxData.count).toBe(1);
			expect(ownInboxData.messages[0]!.message_id).toBe(queuedInbox.message_id);
			expect(service.whoami(30).queued_count).toBe(0);
			expect(service.whoami(30).unread_count).toBe(0);
			// Earlier peer context in peerLead.thread_id is still unread on the blackboard until thread history is read!
			expect(service.whoami(30).unread_threads.map((t) => t.thread_id)).toEqual([peerLead.thread_id]);

			// 2. Queued push read via intercom_history(thread_id) is also consumed and does NOT push on idle.
			const queuedHist = await service.sendMessage({ from_pane: 10, to: 30, body: "Read via history while waiting_input" }, 1);
			expect(service.whoami(30).queued_count).toBe(1);
			await dispatchMcpTool(service, "intercom_history", { thread_id: queuedHist.thread_id }, { pane: 30 });
			expect(service.whoami(30).queued_count).toBe(0);
			expect(service.whoami(30).unread_count).toBe(0);

			// 3. Replying with in_reply_to cancels any pending push on the replied-to message.
			const queuedReply = await service.sendMessage({ from_pane: 10, to: 30, body: "Need quick answer" }, 1);
			expect(service.whoami(30).queued_count).toBe(1);
			await service.sendMessage({
				from_pane: 30, to: 10, thread_id: queuedReply.thread_id, in_reply_to: queuedReply.message_id, body: "Got it!",
			}, 1);
			expect(service.whoami(30).queued_count).toBe(0);

			// Transitioning pane 30 to idle must NOT double-push any of the 3 already-read/replied messages!
			const asksBeforeIdle = asks.filter((a) => a.pane === 30).length;
			await service.handleWindowEvent({
				window_id: "w1", conn_id: "c1", session_id: 1,
				type: "agent_state", payload: { pane: 30, session: 1, old: "waiting_input", new: "idle" },
			});
			expect(asks.filter((a) => a.pane === 30)).toHaveLength(asksBeforeIdle);

			// 4. intercom_mark_read: empty call errors; thread_id / message_ids / all:true work; session isolation & legacy intercom_ack work.
			await service.handleWindowEvent({
				window_id: "w1", conn_id: "c1", session_id: 1,
				type: "agent_state", payload: { pane: 30, session: 1, old: "idle", new: "waiting_input" },
			});
			expect((await dispatchMcpTool(service, "intercom_mark_read", {}, { pane: 30 })).isError).toBe(true);

			const noteA = await service.sendMessage({ to: "@note", human: true, body: "Board note A" }, 1);
			const noteB = await service.sendMessage({ to: "@note", human: true, body: "Board note B" }, 1);
			const queuedMark = await service.sendMessage({ from_pane: 10, to: 30, body: "Skip via mark_read" }, 1);
			const queuedLegacy = await service.sendMessage({ from_pane: 10, to: 30, body: "Skip via legacy ack" }, 1);
			const room2Note = await service.sendMessage({ to: "@note", human: true, body: "Room 2 private" }, 2);

			// Mark noteA by thread_id + queuedMark by message_ids via intercom_mark_read.
			const markRes = await dispatchMcpTool(
				service,
				"intercom_mark_read",
				{ thread_id: noteA.thread_id, message_ids: [queuedMark.message_id, room2Note.message_id] },
				{ pane: 30 },
			);
			expect(markRes.isError).toBeUndefined();
			expect(JSON.parse(markRes.content[0]!.text)).toMatchObject({ marked_deliveries: 1, marked_threads: 1, marked_all: false });
			expect(service.whoami(30).unread_threads.map((t) => t.thread_id)).not.toContain(noteA.thread_id);
			expect(service.whoami(30).unread_threads.map((t) => t.thread_id)).toContain(noteB.thread_id);

			// Legacy intercom_ack MCP call + HTTP /api/messages/ack still work for live running agents.
			const legacyRes = await dispatchMcpTool(service, "intercom_ack", { message_ids: [queuedLegacy.message_id] }, { pane: 30 });
			expect(legacyRes.isError).toBeUndefined();
			expect(JSON.parse(legacyRes.content[0]!.text)).toMatchObject({ marked_deliveries: 1, acked: 1 });
			expect(service.whoami(30).queued_count).toBe(0);

			// HTTP POST /api/messages/read with all: true clears remaining unread threads (noteB + peerLead) in room 1 only.
			const readAllHttp = await fetch(`http://${running.info.host}:${running.info.port}/api/messages/read`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-intercom-token": running.info.token,
					"x-tern-pane": "30",
				},
				body: JSON.stringify({ all: true }),
			});
			expect(readAllHttp.status).toBe(200);
			expect(service.whoami(30).unread_thread_count).toBe(0);
			expect(service.whoami(30).unread_count).toBe(0);
			// Room 2 pane 99 still sees its own unread note!
			expect(service.whoami(99).unread_threads.map((t) => t.thread_id)).toEqual([room2Note.thread_id]);
			// Keep unused helper reference clean.
			expect((await request("/api/messages/activity?pane=30", { "x-tern-pane": "30" })).status).toBe(200);
		} finally {
			running.stop();
		}
	});

	test("push digest truncation, Claude spawn guard, cross-session focus, and Carly briefing", async () => {
		const dir = makeTempDir();
		const running = startCompanionServer({
			dataDir: dir,
			port: 0,
			heartbeatMs: 0,
			orphanTimeoutMs: 0,
			writeServerFile: false,
		});
		runningServers.push(running);
		const { service, bridge, db } = running;

		// 1. Push digest auto-truncates >3-line bodies with pull hint while keeping short bodies intact
		const digest = formatInboxDigest(10, [
			{
				delivery_id: 1,
				message_id: "msg_long",
				thread_id: "thr_long",
				in_reply_to: null,
				from_pane: 11,
				from_label: "debugger",
				to_target: "10",
				target_pane: 10,
				kind: "fyi",
				body: "line 1\nline 2\nline 3\nline 4\nline 5\nline 6",
				meta: {},
				mode: "push_now",
				status: "queued",
				created_at: Date.now(),
				pushed_at: null,
				acked_at: null,
			},
		]);
		expect(digest).toContain("line 1\nline 2\nline 3");
		expect(digest).toContain("+3 lines omitted");
		expect(digest).toContain('intercom_history(thread_id="thr_long")');

		// 2. Claude engineering spawn guard
		await expect(
			service.spawnAgent({ agent: "claude", cwd: dir, prompt: "write code" }, 1),
		).rejects.toThrow(/Claude models are disabled/i);
		await expect(
			service.spawnAgent({ command: "tern acp claude", cwd: dir, prompt: "write code" }, 1),
		).rejects.toThrow(/Claude models are disabled/i);

		// 3. Cross-session flat agents view + focusAgentAcrossSessions + Carly briefing
		const rpcs: RpcRequest[] = [];
		attachMockWindow(bridge, {
			windowId: "w1",
			connId: "c1",
			panes: [10],
			lastActiveAt: Date.now(),
			handler: (req) => {
				rpcs.push(req);
				return { ok: true };
			},
		});
		await service.handleWindowSync({
			window_id: "w1",
			conn_id: "c1",
			session_id: 1,
			session_name: "proj-a",
			sessions: [
				{ id: 1, name: "proj-a" },
				{ id: 2, name: "proj-b" },
			],
			session_ids: [1, 2],
			pane_sessions: [
				{ pane: 10, session: 1 },
				{ pane: 20, session: 2 },
			],
			focused_pane: 10,
			last_active_at: Date.now(),
			agents: [
				{ pane: 10, session: 1, command: "omp", cwd: "/work/a", state: "idle", parked: false },
				{ pane: 20, session: 2, command: "omp", cwd: "/work/b", state: "waiting_input", parked: false },
			],
		});

		const snap = db.buildHubSnapshot(1);
		expect(snap.agents.map((a) => a.pane)).toEqual([10]);
		expect(snap.all_agents?.map((a) => a.pane)).toEqual([10, 20]);
		expect(snap.all_agents?.find((a) => a.pane === 20)?.session_name).toBe("proj-b");

		const focused = await service.focusAgentAcrossSessions(20);
		expect(focused.switched_session).toBe(true);
		expect(rpcs.some((r) => r.method === "sessions.switch" && r.params.target_session_id === 2)).toBe(true);
		expect(rpcs.some((r) => r.method === "layout.focus" && r.params.pane === 20)).toBe(true);

		const briefReq = await service.requestBriefing(1);
		expect(briefReq.requested).toBe(true);
		expect(rpcs.some((r) => r.method === "carly.briefing")).toBe(true);

		const published = service.publishBriefing("1. proj-b 有 1 个 Agent 等待输入\n2. proj-a 空闲");
		expect(published.summary).toContain("proj-b");
		expect(db.buildHubSnapshot(1).briefing?.summary).toContain("proj-b");
	});
});
