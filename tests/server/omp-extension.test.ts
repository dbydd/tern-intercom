import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCompanionServer, type RunningCompanion } from "../../server/http.ts";
import { WindowBridgeError, type WindowConnection } from "../../server/bridge.ts";
import { createTernIntercomExtension, type OmpExtensionApiLike, type OmpExtensionContextLike } from "../../omp-extension/index.ts";
import type { RpcRequest } from "../../server/types.ts";

const tempDirs: string[] = [];
const runningServers: RunningCompanion[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "tern-intercom-omp-ext-"));
	tempDirs.push(dir);
	return dir;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(15);
	}
	throw new Error("Timed out waiting for condition");
}

function createMockOmpExtensionHost(opts: {
	pane?: number;
	dataDir: string;
	agentKind?: "main" | "sub";
	sendThrows?: string;
}) {
	const handlers: {
		session_start: Array<(event: unknown, ctx: OmpExtensionContextLike) => void>;
		session_shutdown: Array<(event: unknown, ctx: OmpExtensionContextLike) => void>;
	} = {
		session_start: [],
		session_shutdown: [],
	};
	const received: Array<{
		message: Parameters<OmpExtensionApiLike["sendMessage"]>[0];
		options: Parameters<OmpExtensionApiLike["sendMessage"]>[1];
	}> = [];

	const api: OmpExtensionApiLike = {
		on(event, handler) {
			handlers[event].push(handler);
		},
		sendMessage(message, options) {
			if (opts.sendThrows) throw new Error(opts.sendThrows);
			received.push({ message, options });
		},
	};

	const ext = createTernIntercomExtension({
		env: {
			...(opts.pane !== undefined ? { TERN_PANE: String(opts.pane) } : {}),
			TERN_INTERCOM_DATA: opts.dataDir,
		},
		initialReconnectMs: 25,
		maxReconnectMs: 100,
	});
	ext(api);

	const ctx: OmpExtensionContextLike = {
		agent: { kind: opts.agentKind ?? "main" },
	};

	return {
		received,
		start: () => {
			for (const h of handlers.session_start) h({}, ctx);
		},
		shutdown: () => {
			for (const h of handlers.session_shutdown) h({}, ctx);
		},
	};
}

function attachMockWindow(
	comp: RunningCompanion,
	panes: number[],
	handler: (req: RpcRequest) => unknown = () => ({ delivered: true, transport: "agents_ask" }),
) {
	const sentRpcs: RpcRequest[] = [];
	const now = Date.now();
	const conn: WindowConnection = {
		windowId: "win-1",
		connId: "conn-1",
		ownedPanes: new Set(panes),
		focusedPane: panes[0] ?? null,
		lastActiveAt: now,
		connectedAt: now,
		sendFrame: (event, payload) => {
			if (event === "rpc") {
				const req = payload as RpcRequest;
				sentRpcs.push(req);
				queueMicrotask(async () => {
					try {
						const result = await handler(req);
						comp.bridge.handleReply({ id: req.id, ok: true, result });
					} catch (err) {
						comp.bridge.handleReply({
							id: req.id,
							ok: false,
							error: {
								code: err instanceof WindowBridgeError ? err.code : "RPC_ERROR",
								message: err instanceof Error ? err.message : String(err),
							},
						});
					}
				});
			}
			return true;
		},
		sendComment: () => true,
		close: () => {},
	};
	comp.bridge.registerMockConnection(conn);
	comp.bridge.updateSync({ window_id: "win-1", conn_id: "conn-1", session_id: 1, agents: panes.map((pane) => ({ pane, cwd: "/repo", state: "working", session: 1 })) }, 1);
	return { conn, sentRpcs };
}

afterEach(() => {
	while (runningServers.length > 0) {
		runningServers.pop()!.stop();
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("omp extension direct SSE push channel", () => {
	test("steers working and idle omp directly via pi.sendMessage with ack receipt and bypasses Tern agents.ask", async () => {
		const dataDir = makeTempDir();
		const comp = startCompanionServer({ dataDir, port: 0, heartbeatMs: 0, orphanTimeoutMs: 0 });
		runningServers.push(comp);
		const { sentRpcs } = attachMockWindow(comp, [10, 20]);

		await comp.service.handleWindowSync({
			window_id: "win-1",
			conn_id: "conn-1",
			session_id: 1,
			agents: [
				{ pane: 10, session: 1, cwd: "/repo", state: "working", program: "omp" },
				{ pane: 20, session: 1, cwd: "/repo", state: "working", command: "tern acp agy" },
			],
		});
		comp.service.registerAgent({ pane: 10, alias: "omp-main" }, 1);
		comp.service.registerAgent({ pane: 20, alias: "agy-peer" }, 1);

		const ext = createMockOmpExtensionHost({ pane: 10, dataDir, agentKind: "main" });
		try {
			ext.start();
			await waitUntil(() => comp.service.agentPush.hasConnection(10));

			const sent = await comp.service.sendMessage({
				from_pane: 20,
				to: "omp-main",
				body: "请直接切到新方案",
			}, 1);

			expect(sent.delivery_status).toBe("delivered");
			expect(sent.deliveries[0]).toMatchObject({
				target_pane: 10,
				mode: "push_now",
				status: "delivered",
				transport: "omp_extension",
				receipt: "steered",
			});

			// Tern `agents.ask` was NEVER invoked for the omp pane!
			expect(sentRpcs.filter((r) => r.method === "agents.ask")).toHaveLength(0);

			// Clean custom message delivered via pi.sendMessage with steer + triggerTurn and zero <irc> noise.
			expect(ext.received).toHaveLength(1);
			const delivered = ext.received[0]!;
			expect(delivered.options).toEqual({ triggerTurn: true, deliverAs: "steer" });
			expect(delivered.message.customType).toBe("tern-intercom:incoming");
			expect(delivered.message.display).toBe(true);
			expect(delivered.message.attribution).toBe("agent");
			expect(delivered.message.content).toContain("请直接切到新方案");
			expect(delivered.message.content).toContain("intercom_send");
			expect(delivered.message.content).not.toContain("<irc>");
			expect(delivered.message.content).not.toContain("agent://");

			// ACP pane (no extension connected) still uses Tern `agents.ask`.
			const toAcp = await comp.service.sendMessage({
				from_pane: 10,
				to: "agy-peer",
				body: "ACP message",
			}, 1);
			expect(toAcp.deliveries[0]?.transport).toBe("agents_ask");
			expect(sentRpcs.filter((r) => r.method === "agents.ask" && r.params.pane === 20)).toHaveLength(1);
		} finally {
			ext.shutdown();
		}

		await waitUntil(() => !comp.service.agentPush.hasConnection(10));
	});

	test("flushes messages queued before extension connects and ignores omp subagents", async () => {
		const dataDir = makeTempDir();
		const comp = startCompanionServer({ dataDir, port: 0, heartbeatMs: 0, orphanTimeoutMs: 0 });
		runningServers.push(comp);
		// No window connected yet -> message stays queued until omp extension attaches.
		await comp.service.handleWindowSync({
			window_id: "win-1",
			conn_id: "conn-1",
			session_id: 1,
			agents: [{ pane: 10, session: 1, cwd: "/repo", state: "idle", program: "omp" }],
		});

		const sub = createMockOmpExtensionHost({ pane: 10, dataDir, agentKind: "sub" });
		sub.start();
		await Bun.sleep(60);
		expect(comp.service.agentPush.hasConnection(10)).toBe(false);

		const queued = await comp.service.sendMessage({ to: 10, human: true, body: "Queued while starting" }, 1);
		expect(queued.deliveries[0]?.status).toBe("queued");

		const main = createMockOmpExtensionHost({ pane: 10, dataDir, agentKind: "main" });
		try {
			main.start();
			await waitUntil(() => main.received.length === 1);
			expect(main.received[0]!.message.content).toContain("Queued while starting");
			await waitUntil(() => {
				const dId = queued.deliveries[0]!.delivery_id;
				return typeof dId === "number" && comp.db.getDelivery(dId)?.status === "delivered";
			});
		} finally {
			main.shutdown();
			sub.shutdown();
		}
	});

	test("falls back seamlessly to Tern agents.ask when extension acks failure", async () => {
		const dataDir = makeTempDir();
		const comp = startCompanionServer({ dataDir, port: 0, heartbeatMs: 0, orphanTimeoutMs: 0 });
		runningServers.push(comp);
		const { sentRpcs } = attachMockWindow(comp, [10]);

		await comp.service.handleWindowSync({
			window_id: "win-1",
			conn_id: "conn-1",
			session_id: 1,
			agents: [{ pane: 10, session: 1, cwd: "/repo", state: "working", program: "omp" }],
		});

		const failingExt = createMockOmpExtensionHost({
			pane: 10,
			dataDir,
			agentKind: "main",
			sendThrows: "session disposed",
		});
		try {
			failingExt.start();
			await waitUntil(() => comp.service.agentPush.hasConnection(10));

			const res = await comp.service.sendMessage({ to: 10, human: true, body: "Fallback test" }, 1);
			expect(res.delivery_status).toBe("delivered");
			expect(res.deliveries[0]?.transport).toBe("agents_ask");
			expect(sentRpcs.filter((r) => r.method === "agents.ask" && r.params.pane === 10)).toHaveLength(1);
		} finally {
			failingExt.shutdown();
		}
	});
});
