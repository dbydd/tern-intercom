import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WindowBridge } from "../../server/bridge.ts";
import { IntercomDb } from "../../server/db.ts";
import { startCompanionServer } from "../../server/http.ts";
import { createOmpIrcAdapter } from "../../server/omp-mesh.ts";
import {
	EXTERNAL_MCP_PID_BASE,
	MAX_OS_PID,
	MeshBridge,
	OMP_MAIN_AGENT_ID,
	OPERATOR_MESH_PID,
	assertSafeVirtualMeshPid,
	canonicalProjectDir,
	type OmpIrcDeliveryReceipt,
	type OmpMeshAdapterLike,
	type OmpMeshDeliverEvent,
	type OmpMeshPeer,
	type OmpMeshSendParams,
	type OmpMeshState,
} from "../../server/mesh-bridge.ts";
import { IntercomService } from "../../server/service.ts";
import type { RpcRequest } from "../../server/types.ts";

function makeTempDir(): string {
	return mkdtempSync(join(tmpdir(), "tern-intercom-mesh-test-"));
}

/**
 * In-memory omp `agents` v3 room switchboard for deterministic integration tests.
 * Mirrors `daemon/modules/agents.ts` semantics: keyed by `clientPid`, forwards `send` -> `deliver`,
 * and broadcasts `roster` / `peer` snapshots.
 */
class MockOmpMeshRoom {
	readonly peers = new Map<number, OmpMeshPeer>();
	readonly adapters = new Map<number, MockPeerAdapter>();
	readonly sentFrames: Array<{ fromPid: number; params: OmpMeshSendParams }> = [];
	readonly remoteHandlers = new Map<
		number,
		(event: OmpMeshDeliverEvent) => Promise<OmpIrcDeliveryReceipt> | OmpIrcDeliveryReceipt
	>();

	addRemoteOmpPeer(
		peer: OmpMeshPeer,
		onDeliver?: (event: OmpMeshDeliverEvent) => Promise<OmpIrcDeliveryReceipt> | OmpIrcDeliveryReceipt,
	): void {
		this.peers.set(peer.pid, peer);
		if (onDeliver) this.remoteHandlers.set(peer.pid, onDeliver);
		this.broadcastRoster();
	}

	removeRemoteOmpPeer(pid: number): void {
		this.peers.delete(pid);
		this.remoteHandlers.delete(pid);
		this.broadcastRoster();
	}

	async deliverFromRemote(
		fromPid: number,
		toPid: number,
		body: string,
		opts: { id?: string; from?: string; to?: string; progress?: boolean } = {},
	): Promise<OmpIrcDeliveryReceipt> {
		const target = this.adapters.get(toPid);
		if (!target) {
			return { to: opts.to ?? OMP_MAIN_AGENT_ID, outcome: "failed", error: `No live peer ${toPid}` };
		}
		return target.receiveDeliver({
			id: opts.id ?? `del_${Math.random().toString(16).slice(2, 10)}`,
			fromPid,
			from: opts.from ?? OMP_MAIN_AGENT_ID,
			to: opts.to ?? OMP_MAIN_AGENT_ID,
			body,
			progress: opts.progress,
		});
	}

	createFactory() {
		return ({ clientPid }: { clientPid: number; initialState?: OmpMeshState }): OmpMeshAdapterLike => {
			return new MockPeerAdapter(this, clientPid);
		};
	}

	broadcastRoster(): void {
		const snapshot = [...this.peers.values()];
		for (const adapter of this.adapters.values()) {
			adapter.emitRoster(snapshot);
		}
	}

	broadcastPeer(peer: OmpMeshPeer, excludePid: number): void {
		for (const [pid, adapter] of this.adapters) {
			if (pid !== excludePid) adapter.emitPeer(peer);
		}
	}
}

class MockPeerAdapter implements OmpMeshAdapterLike {
	private readonly room: MockOmpMeshRoom;
	readonly clientPid: number;
	private connected = false;
	private deliverHandler?: (event: OmpMeshDeliverEvent) => Promise<OmpIrcDeliveryReceipt> | OmpIrcDeliveryReceipt;
	private receiptHandlers = new Set<(id: string, receipt: OmpIrcDeliveryReceipt) => void>();
	private rosterHandlers = new Set<(peers: OmpMeshPeer[]) => void>();
	private peerHandlers = new Set<(peer: OmpMeshPeer) => void>();

	constructor(room: MockOmpMeshRoom, clientPid: number) {
		this.room = room;
		this.clientPid = clientPid;
	}

	async connect(): Promise<void> {
		this.connected = true;
		this.room.adapters.set(this.clientPid, this);
		this.emitRoster([...this.room.peers.values()]);
	}

	async stop(): Promise<void> {
		this.connected = false;
		if (this.room.adapters.get(this.clientPid) === this) {
			this.room.adapters.delete(this.clientPid);
		}
		this.room.peers.delete(this.clientPid);
		this.room.broadcastRoster();
	}

	listPeers(): OmpMeshPeer[] {
		return [...this.room.peers.values()];
	}

	publishState(state: OmpMeshState): void {
		if (!this.connected) return;
		const peer: OmpMeshPeer = { ...state, pid: this.clientPid };
		this.room.peers.set(this.clientPid, peer);
		this.room.broadcastPeer(peer, this.clientPid);
	}

	async send(params: OmpMeshSendParams): Promise<OmpIrcDeliveryReceipt> {
		this.room.sentFrames.push({ fromPid: this.clientPid, params });
		const remoteHandler = this.room.remoteHandlers.get(params.toPid);
		const sendId = `send_${this.room.sentFrames.length}`;
		if (remoteHandler) {
			const receipt = await remoteHandler({
				id: sendId,
				fromPid: this.clientPid,
				from: params.from ?? OMP_MAIN_AGENT_ID,
				to: params.to ?? OMP_MAIN_AGENT_ID,
				body: params.body,
				progress: params.progress,
			});
			for (const h of this.receiptHandlers) h(sendId, receipt);
			return receipt;
		}
		const targetAdapter = this.room.adapters.get(params.toPid);
		if (targetAdapter) {
			const receipt = await targetAdapter.receiveDeliver({
				id: sendId,
				fromPid: this.clientPid,
				from: params.from ?? OMP_MAIN_AGENT_ID,
				to: params.to ?? OMP_MAIN_AGENT_ID,
				body: params.body,
				progress: params.progress,
			});
			for (const h of this.receiptHandlers) h(sendId, receipt);
			return receipt;
		}
		const fail: OmpIrcDeliveryReceipt = {
			to: String(params.toPid),
			outcome: "failed",
			error: `No live omp instance with pid ${params.toPid}.`,
		};
		for (const h of this.receiptHandlers) h(sendId, fail);
		return fail;
	}

	onDeliver(handler: (event: OmpMeshDeliverEvent) => Promise<OmpIrcDeliveryReceipt> | OmpIrcDeliveryReceipt): () => void {
		this.deliverHandler = handler;
		return () => {
			if (this.deliverHandler === handler) this.deliverHandler = undefined;
		};
	}

	onReceipt(handler: (id: string, receipt: OmpIrcDeliveryReceipt) => void): () => void {
		this.receiptHandlers.add(handler);
		return () => this.receiptHandlers.delete(handler);
	}

	onRoster(handler: (peers: OmpMeshPeer[]) => void): () => void {
		this.rosterHandlers.add(handler);
		return () => this.rosterHandlers.delete(handler);
	}

	onPeer(handler: (peer: OmpMeshPeer) => void): () => void {
		this.peerHandlers.add(handler);
		return () => this.peerHandlers.delete(handler);
	}

	emitRoster(peers: OmpMeshPeer[]): void {
		for (const h of this.rosterHandlers) h(peers);
	}

	emitPeer(peer: OmpMeshPeer): void {
		for (const h of this.peerHandlers) h(peer);
	}

	async receiveDeliver(event: OmpMeshDeliverEvent): Promise<OmpIrcDeliveryReceipt> {
		if (!this.deliverHandler) {
			return { to: event.to, outcome: "failed", error: "No deliver handler" };
		}
		return this.deliverHandler(event);
	}
}

function attachMockWindow(
	bridge: WindowBridge,
	opts: {
		windowId: string;
		connId: string;
		sessionId: number;
		panes: number[];
		handler: (req: RpcRequest) => unknown;
	},
) {
	const sentRpcs: RpcRequest[] = [];
	const stream = bridge.createSseStream(opts.windowId, opts.connId);
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buf = "";

	(async () => {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buf += decoder.decode(value, { stream: true });
			let idx = buf.indexOf("\n\n");
			while (idx !== -1) {
				const frame = buf.slice(0, idx);
				buf = buf.slice(idx + 2);
				let evName = "message";
				let data = "";
				for (const line of frame.split("\n")) {
					if (line.startsWith("event:")) evName = line.slice(6).trim();
					else if (line.startsWith("data:")) data += line.slice(5).trim();
				}
				if (evName === "rpc" && data) {
					const req = JSON.parse(data) as RpcRequest;
					sentRpcs.push(req);
					try {
						const res = await opts.handler(req);
						bridge.handleReply({ id: req.id, ok: true, result: res });
					} catch (err) {
						bridge.handleReply({
							id: req.id,
							ok: false,
							error: { code: "RPC_ERROR", message: err instanceof Error ? err.message : String(err) },
						});
					}
				}
				idx = buf.indexOf("\n\n");
			}
		}
	})().catch(() => {});

	bridge.updateSync(
		{
			window_id: opts.windowId,
			conn_id: opts.connId,
			session_id: opts.sessionId,
			session_ids: [opts.sessionId],
			pane_sessions: opts.panes.map((pane) => ({ pane, session: opts.sessionId })),
			focused_pane: opts.panes[0] ?? null,
			last_active_at: Date.now(),
		},
		opts.sessionId,
	);

	return { sentRpcs, close: () => reader.cancel() };
}

describe("omp IRC mesh constraints & upper-layer integration", () => {
	test("enforces canonicalProjectDir realpath, capitalized Main id, and non-colliding proxy PID rules", () => {
		const root = makeTempDir();
		try {
			const realRepo = join(root, "real-repo");
			const linkRepo = join(root, "link-repo");
			mkdirSync(realRepo, { recursive: true });
			symlinkSync(realRepo, linkRepo);

			expect(canonicalProjectDir(linkRepo)).toBe(realpathSync(realRepo));
			expect(canonicalProjectDir(realRepo)).toBe(realpathSync(realRepo));
			expect(OMP_MAIN_AGENT_ID).toBe("Main");

			// Real OS PIDs must NEVER be used for virtual tunnels (would evict real omp instances).
			expect(() => assertSafeVirtualMeshPid(1708)).toThrow(/Unsafe mesh PID/);
			expect(() => assertSafeVirtualMeshPid(MAX_OS_PID)).toThrow(/Unsafe mesh PID/);
			expect(() => assertSafeVirtualMeshPid(0)).toThrow(/Unsafe mesh PID/);

			// Valid synthetic / Tern pane IDs pass safely.
			expect(() => assertSafeVirtualMeshPid(57_299_158_695_948)).not.toThrow();
			expect(() => assertSafeVirtualMeshPid(OPERATOR_MESH_PID)).not.toThrow();
			expect(() => assertSafeVirtualMeshPid(EXTERNAL_MCP_PID_BASE + 1)).not.toThrow();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("routes omp targets natively over IRC, keeps ACP panes on Tern native insert boundary, and bridges human replies", async () => {
		const dir = makeTempDir();
		const realRepo = join(dir, "real-proj");
		const linkRepo = join(dir, "symlink-proj");
		mkdirSync(realRepo, { recursive: true });
		symlinkSync(realRepo, linkRepo);
		const canonicalRepo = realpathSync(realRepo);

		const db = new IntercomDb(join(dir, "intercom.sqlite"));
		const bridge = new WindowBridge({ heartbeatMs: 0, hubDebounceMs: 10 });
		const service = new IntercomService(db, bridge, {
			inFlightTtlMs: 30,
			retryDelayMs: 25,
			maxRetryDelayMs: 50,
		});
		const room = new MockOmpMeshRoom();

		const ompPane = 57_299_158_695_946;
		const acpPane = 57_299_158_695_948;
		const ompOsPid = 1708;

		const receivedByOmp: OmpMeshDeliverEvent[] = [];
		room.addRemoteOmpPeer(
			{
				pid: ompOsPid,
				project: canonicalRepo,
				sessionFile: "/tmp/omp.jsonl",
				cwd: canonicalRepo,
				status: "idle",
				agents: [],
				title: "GPT Worker",
			},
			(ev) => {
				receivedByOmp.push(ev);
				return { to: OMP_MAIN_AGENT_ID, outcome: "woken" };
			},
		);

		const mesh = new MeshBridge(room.createFactory(), service.createMeshCallbacks(), {
			envLookup: async (pid) => (pid === ompOsPid ? ompPane : null),
		});

		let acpBusyOnce = true;
		const win = attachMockWindow(bridge, {
			windowId: "w1",
			connId: "c1",
			sessionId: 42,
			panes: [ompPane, acpPane],
			handler: (req) => {
				if (req.method === "agents.ask") {
					// First ACP insert returns typed busy, then accepted!
					if (req.params.pane === acpPane && acpBusyOnce) {
						acpBusyOnce = false;
						return { status: "busy", delivered: false, error: "slot busy" };
					}
					return { status: "accepted", delivered: true, transport: "native" };
				}
				return { ok: true };
			},
		});

		try {
			await service.handleWindowSync({
				window_id: "w1",
				conn_id: "c1",
				session_id: 42,
				session_ids: [42],
				pane_sessions: [
					{ pane: ompPane, session: 42 },
					{ pane: acpPane, session: 42 },
				],
				focused_pane: acpPane,
				agents: [
					{
						pane: ompPane,
						pid: ompOsPid,
						title: "GPT Worker",
						cwd: canonicalRepo,
						program: "omp",
						state: "idle",
						session: 42,
					},
					{
						pane: acpPane,
						title: "Gemini ACP",
						cwd: linkRepo, // Symlinked path!
						command: "tern acp agy",
						program: "tern",
						state: "idle",
						session: 42,
					},
				],
			});

			await mesh.start();
			service.attachMesh(mesh);
			await mesh.refreshBindings();

			// Default policy: ACP panes are NOT impersonated on omp IRC mesh.
			expect(mesh.hasVirtualPeer(acpPane)).toBe(false);
			expect(mesh.hasVirtualPeer(ompOsPid)).toBe(false);
			expect(mesh.hasVirtualPeer(OPERATOR_MESH_PID)).toBe(true);
			expect(mesh.getVirtualPeerState(OPERATOR_MESH_PID)?.project).toBe(canonicalRepo);
			expect(mesh.getMeshPidForPane(ompPane)).toBe(ompOsPid);

			// 1. Human sends from Chat UI to omp pane -> delivered via native omp IRC (NOT agents.ask!).
			const humanSend = await service.sendMessage(
				{ to: ompPane, body: "Status check from Chat UI", human: true },
				42,
			);
			expect(humanSend.deliveries[0]?.status).toBe("delivered");
			expect(receivedByOmp.length).toBe(1);
			expect(receivedByOmp[0]?.fromPid).toBe(OPERATOR_MESH_PID);
			expect(receivedByOmp[0]?.from).toBe(OMP_MAIN_AGENT_ID);
			expect(receivedByOmp[0]?.to).toBe(OMP_MAIN_AGENT_ID);
			expect(receivedByOmp[0]?.body).toBe("Status check from Chat UI");
			expect(win.sentRpcs.filter((r) => r.params.pane === ompPane).length).toBe(0);

			// 2. omp replies natively via `write agent://<OPERATOR_MESH_PID>` -> lands in SQLite Chat history (idempotent).
			const r1 = await room.deliverFromRemote(ompOsPid, OPERATOR_MESH_PID, "All green on omp!", {
				id: "mesh_del_1",
			});
			expect(r1.outcome).toBe("injected");
			const dup = await room.deliverFromRemote(ompOsPid, OPERATOR_MESH_PID, "All green on omp!", {
				id: "mesh_del_1",
			});
			expect(dup.outcome).toBe("injected");
			const hist = service.readHistory(null, 42, { limit: 10 });
			const ompReplies = hist.messages.filter((m) => m.body === "All green on omp!");
			expect(ompReplies.length).toBe(1);
			expect(ompReplies[0]?.from_pane).toBe(ompPane);
			expect(ompReplies[0]?.to_target).toBe("human");
			expect(ompReplies[0]?.thread_id).toBe(humanSend.thread_id);

			// 3. omp sends to ACP pane -> goes through Tern native insertion (handles typed busy -> retry -> accepted).
			const toAcp = await service.sendMessage(
				{ from_pane: ompPane, to: acpPane, body: "Please wire phase 2" },
				42,
			);
			// First attempt got typed `busy`, so scheduler queued and retried!
			expect(toAcp.deliveries[0]?.status).toBe("queued");
			await Bun.sleep(100);
			const deliveryId = toAcp.deliveries[0]!.delivery_id;
			if (typeof deliveryId !== "number") throw new Error("Expected a numeric agent delivery id");
			const retried = db.getDelivery(deliveryId);
			expect(retried?.status).toBe("delivered");
			expect(win.sentRpcs.filter((r) => r.params.pane === acpPane).length).toBe(2);
		} finally {
			await win.close();
			await mesh.stop();
			service.destroy();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("external non-Tern MCP client and external omp peer communicate over HTTP /mcp and omp IRC", async () => {
		const dir = makeTempDir();
		const realRepo = join(dir, "real-ext");
		const linkRepo = join(dir, "link-ext");
		mkdirSync(realRepo, { recursive: true });
		symlinkSync(realRepo, linkRepo);
		const canonicalRepo = realpathSync(realRepo);

		const comp = startCompanionServer({
			dataDir: dir,
			port: 0,
			orphanTimeoutMs: 0,
			writeServerFile: false,
		});
		const room = new MockOmpMeshRoom();
		const externalOmpPid = 4321;
		const ompInbox: OmpMeshDeliverEvent[] = [];
		room.addRemoteOmpPeer(
			{
				pid: externalOmpPid,
				project: canonicalRepo,
				sessionFile: null,
				cwd: canonicalRepo,
				status: "idle",
				agents: [],
				title: "Standalone OMP",
			},
			(ev) => {
				ompInbox.push(ev);
				return { to: OMP_MAIN_AGENT_ID, outcome: "woken" };
			},
		);

		const mesh = new MeshBridge(room.createFactory(), comp.service.createMeshCallbacks(), {
			envLookup: async () => null, // Standalone omp outside Tern!
		});

		const base = `http://${comp.info.host}:${comp.info.port}`;
		let mcpSid = "";
		const mcpCall = async (method: string, params: Record<string, unknown>, id = 1) => {
			const headers: Record<string, string> = {
				"content-type": "application/json",
				"x-intercom-token": comp.info.token,
				"x-intercom-cwd": linkRepo,
			};
			if (mcpSid) headers["mcp-session-id"] = mcpSid;
			const res = await fetch(`${base}/mcp`, {
				method: "POST",
				headers,
				body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
			});
			const sid = res.headers.get("mcp-session-id");
			if (sid) mcpSid = sid;
			return (await res.json()) as { result?: { content?: Array<{ text: string }>; isError?: boolean } };
		};

		try {
			await mesh.start();
			comp.service.attachMesh(mesh);
			await mesh.refreshBindings();

			// External omp peer is surfaced in the global room without any Tern window.
			const agents = await comp.service.listAgents({ aliveOnly: true }, null);
			expect(agents.some((a) => a.pane === externalOmpPid && a.origin === "omp_external")).toBe(true);

			// External MCP client initializes without X-Tern-Pane and registers itself.
			await mcpCall("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "ext" } }, 1);
			expect(mcpSid).toBeTruthy();

			const regRes = await mcpCall(
				"tools/call",
				{ name: "intercom_register", arguments: { alias: "cursor-ext", role: "external" } },
				2,
			);
			expect(regRes.result?.isError).toBeUndefined();
			const regData = JSON.parse(regRes.result!.content![0]!.text) as {
				pane: number;
				mesh_pid: number;
				origin: string;
				external: boolean;
			};
			expect(regData.external).toBe(true);
			expect(regData.origin).toBe("mcp_external");
			expect(regData.pane).toBeGreaterThan(EXTERNAL_MCP_PID_BASE);
			expect(regData.mesh_pid).toBe(regData.pane);
			// Symlinked x-intercom-cwd was canonicalized to realpath in omp mesh!
			expect(mesh.getVirtualPeerState(regData.mesh_pid)?.project).toBe(canonicalRepo);

			// External MCP client sends to external omp via `agent://<pid>` address -> goes over omp IRC!
			const sendRes = await mcpCall(
				"tools/call",
				{
					name: "intercom_send",
					arguments: { to: `agent://${externalOmpPid}`, body: "Hello standalone omp from external MCP" },
				},
				3,
			);
			expect(sendRes.result?.isError).toBeUndefined();
			const sendData = JSON.parse(sendRes.result!.content![0]!.text) as {
				thread_id: string;
				deliveries: Array<{ status: string }>;
			};
			expect(sendData.deliveries[0]?.status).toBe("delivered");
			expect(ompInbox.length).toBe(1);
			expect(ompInbox[0]?.fromPid).toBe(regData.mesh_pid);
			expect(ompInbox[0]?.from).toBe(OMP_MAIN_AGENT_ID);
			expect(ompInbox[0]?.to).toBe(OMP_MAIN_AGENT_ID);
			expect(ompInbox[0]?.body).toBe("Hello standalone omp from external MCP");

			// External MCP client waits for reply while standalone omp replies over native IRC!
			const waitPromise = mcpCall(
				"tools/call",
				{ name: "intercom_wait_reply", arguments: { thread_id: sendData.thread_id, timeout_ms: 5_000 } },
				4,
			);
			await Bun.sleep(25);
			const replyReceipt = await room.deliverFromRemote(
				externalOmpPid,
				regData.mesh_pid,
				"Got it loud and clear!",
			);
			expect(replyReceipt.outcome).toBe("injected");

			const waitRes = await waitPromise;
			const waitData = JSON.parse(waitRes.result!.content![0]!.text) as {
				received: boolean;
				message: { body: string; from_pane: number };
			};
			expect(waitData.received).toBe(true);
			expect(waitData.message.body).toBe("Got it loud and clear!");
			expect(waitData.message.from_pane).toBe(externalOmpPid);

			// Closing MCP session tears down external virtual peer cleanly.
			const delRes = await fetch(`${base}/mcp`, {
				method: "DELETE",
				headers: { "x-intercom-token": comp.info.token, "mcp-session-id": mcpSid },
			});
			expect(delRes.status).toBe(204);
			expect(mesh.hasVirtualPeer(regData.mesh_pid)).toBe(false);
			expect(comp.db.getAgent(regData.pane)?.alive).toBe(false);
		} finally {
			await mesh.stop();
			comp.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("wires real createOmpIrcAdapter over Unix socket daemon into MeshBridge + IntercomService", async () => {
		const dir = makeTempDir();
		const daemonDir = join(dir, "daemon");
		mkdirSync(daemonDir, { recursive: true });
		const sockPath = join(daemonDir, "daemon.sock");
		const token = "test-daemon-token-123";
		writeFileSync(join(daemonDir, "token"), `${token}\n`);

		const realRepo = join(dir, "repo");
		mkdirSync(realRepo, { recursive: true });
		const canonicalRepo = realpathSync(realRepo);
		const remoteOmpPid = 2468;

		const receivedByDaemon: Array<Record<string, unknown>> = [];
		let operatorTunnel: Socket | null = null;
		const server = createServer((socket) => {
			let buf = "";
			let phase: "hello" | "control" | "tunnel" = "hello";
			socket.on("data", (chunk) => {
				buf += chunk.toString("utf8");
				let nl = buf.indexOf("\n");
				while (nl >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (line) {
						const msg = JSON.parse(line) as Record<string, unknown>;
						if (phase === "hello") {
							expect(msg.v).toBe(1);
							expect(msg.token).toBe(token);
							phase = "control";
							socket.write(
								`${JSON.stringify({ v: 1, daemon: { pid: 99, build: "test", startedAt: Date.now() }, caps: { agents: 3 } })}\n`,
							);
						} else if (phase === "control") {
							if (msg.op === "open") {
								socket.write(
									`${JSON.stringify({ id: msg.id, ok: true, result: { unit: { id: "u_room" }, lease: "lease_1" } })}\n`,
								);
							} else if (msg.op === "attach") {
								phase = "tunnel";
								operatorTunnel = socket;
								socket.write(`${JSON.stringify({ id: msg.id, ok: true, result: { unit: { id: "u_room" } } })}\n`);
								socket.write(
									`${JSON.stringify({
										t: "roster",
										peers: [
											{
												pid: remoteOmpPid,
												project: canonicalRepo,
												sessionFile: null,
												cwd: canonicalRepo,
												status: "idle",
												agents: [],
												title: "UnixSocket OMP",
											},
										],
									})}\n`,
								);
							} else if (msg.op === "release") {
								socket.write(`${JSON.stringify({ id: msg.id, ok: true, result: {} })}\n`);
							}
						} else {
							receivedByDaemon.push(msg);
							if (msg.t === "send") {
								socket.write(
									`${JSON.stringify({
										t: "receipt",
										id: msg.id,
										receipt: { to: String(msg.toPid), outcome: "woken" },
									})}\n`,
								);
							}
						}
					}
					nl = buf.indexOf("\n");
				}
			});
		});

		await new Promise<void>((resolve) => server.listen(sockPath, resolve));
		const db = new IntercomDb(join(dir, "intercom.sqlite"));
		const bridge = new WindowBridge({ heartbeatMs: 0, hubDebounceMs: 10 });
		const service = new IntercomService(db, bridge);
		const mesh = new MeshBridge(
			({ clientPid, initialState }) =>
				createOmpIrcAdapter({
					clientPid,
					initialState,
					env: { OMP_DAEMON_DIR: daemonDir },
				}),
			service.createMeshCallbacks(),
			{ envLookup: async () => null, operatorCwd: canonicalRepo },
		);

		try {
			await mesh.start();
			service.attachMesh(mesh);
			await Bun.sleep(40);

			// Live roster arrived over real Unix socket and surfaced external omp peer.
			const list = await service.listAgents({ aliveOnly: true }, null);
			expect(list.some((a) => a.pane === remoteOmpPid && a.origin === "omp_external")).toBe(true);

			// Send from human Chat UI -> reaches real Unix socket with capitalized Main!
			const sent = await service.sendMessage({ to: remoteOmpPid, body: "Ping over unix socket", human: true }, null);
			expect(sent.deliveries[0]?.status).toBe("delivered");
			const sendFrame = receivedByDaemon.find((f) => f.t === "send");
			expect(sendFrame).toBeDefined();
			expect(sendFrame?.toPid).toBe(remoteOmpPid);
			expect(sendFrame?.to).toBe(OMP_MAIN_AGENT_ID);
			expect(sendFrame?.from).toBe(OMP_MAIN_AGENT_ID);
			expect(sendFrame?.body).toBe("Ping over unix socket");

			// Daemon delivers reply back to operator tunnel -> Intercom records reply and sends receipt!
			expect(operatorTunnel).not.toBeNull();
			operatorTunnel!.write(
				`${JSON.stringify({
					t: "deliver",
					id: "unix_del_1",
					fromPid: remoteOmpPid,
					from: OMP_MAIN_AGENT_ID,
					to: OMP_MAIN_AGENT_ID,
					body: "Pong from real socket!",
				})}\n`,
			);
			await Bun.sleep(40);
			const hist = service.readHistory(null, null, { limit: 10 });
			expect(hist.messages.some((m) => m.body === "Pong from real socket!" && m.to_target === "human")).toBe(true);
			const receiptFrame = receivedByDaemon.find((f) => f.t === "receipt" && f.id === "unix_del_1");
			expect(receiptFrame).toBeDefined();
		} finally {
			await mesh.stop();
			service.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("MCP 2025-11-25 Streamable HTTP SSE pushes notifications/message and resources/updated natively", async () => {
		const dir = makeTempDir();
		const comp = startCompanionServer({
			dataDir: dir,
			port: 0,
			heartbeatMs: 0,
			orphanTimeoutMs: 0,
			writeServerFile: false,
		});
		const room = new MockOmpMeshRoom();
		const ompPid = 5511;
		room.addRemoteOmpPeer({
			pid: ompPid,
			project: canonicalProjectDir(dir),
			sessionFile: null,
			cwd: dir,
			status: "idle",
			agents: [],
			title: "Notifier OMP",
		});
		const mesh = new MeshBridge(room.createFactory(), comp.service.createMeshCallbacks(), {
			envLookup: async () => null,
		});

		const base = `http://${comp.info.host}:${comp.info.port}`;
		let sid = "";
		const postMcp = async (method: string, params: Record<string, unknown>, id: number) => {
			const headers: Record<string, string> = {
				"content-type": "application/json",
				"x-intercom-token": comp.info.token,
				"x-intercom-cwd": dir,
			};
			if (sid) headers["mcp-session-id"] = sid;
			const res = await fetch(`${base}/mcp`, {
				method: "POST",
				headers,
				body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
			});
			const s = res.headers.get("mcp-session-id");
			if (s) sid = s;
			return { headers: res.headers, body: (await res.json()) as Record<string, any> };
		};

		let sseAbort: AbortController | null = null;
		try {
			await mesh.start();
			comp.service.attachMesh(mesh);
			await mesh.refreshBindings();

			// 1. Negotiate latest MCP protocol version (2025-11-25) & capabilities.
			const init = await postMcp(
				"initialize",
				{ protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "modern-client" } },
				1,
			);
			expect(init.headers.get("mcp-protocol-version")).toBe("2025-11-25");
			expect(init.body.result.protocolVersion).toBe("2025-11-25");
			expect(init.body.result.capabilities.resources.subscribe).toBe(true);
			expect(init.body.result.capabilities.logging).toBeDefined();

			// 2. Register external MCP client & subscribe to native resources.
			const reg = await postMcp(
				"tools/call",
				{ name: "intercom_register", arguments: { alias: "sse-peer" } },
				2,
			);
			const peer = JSON.parse(reg.body.result.content[0].text) as { mesh_pid: number };

			const resList = await postMcp("resources/list", {}, 3);
			expect(resList.body.result.resources.map((r: { uri: string }) => r.uri)).toEqual([
				"intercom://roster",
				"intercom://inbox",
				"intercom://history",
			]);
			await postMcp("resources/subscribe", { uri: "intercom://inbox" }, 4);
			await postMcp("resources/subscribe", { uri: "intercom://history" }, 5);
			await postMcp("logging/setLevel", { level: "info" }, 6);

			// 3. Open GET /mcp SSE notification stream.
			sseAbort = new AbortController();
			const sseRes = await fetch(`${base}/mcp`, {
				method: "GET",
				headers: {
					accept: "text/event-stream",
					"x-intercom-token": comp.info.token,
					"mcp-session-id": sid,
				},
				signal: sseAbort.signal,
			});
			expect(sseRes.status).toBe(200);
			expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
			const reader = sseRes.body!.getReader();
			const decoder = new TextDecoder();
			const pushed: Array<Record<string, any>> = [];

			const pump = (async () => {
				let buf = "";
				while (true) {
					const { value, done } = await reader.read();
					if (done) break;
					buf += decoder.decode(value, { stream: true });
					let idx = buf.indexOf("\n\n");
					while (idx !== -1) {
						const frame = buf.slice(0, idx);
						buf = buf.slice(idx + 2);
						for (const line of frame.split("\n")) {
							if (line.startsWith("data:")) {
								pushed.push(JSON.parse(line.slice(5).trim()));
							}
						}
						idx = buf.indexOf("\n\n");
					}
				}
			})().catch(() => {});

			await Bun.sleep(25);
			// 4. Remote omp delivers over IRC -> external MCP receives native SSE pushes!
			await room.deliverFromRemote(ompPid, peer.mesh_pid, "Push notification test!");
			await Bun.sleep(40);

			expect(
				pushed.some(
					(n) =>
						n.method === "notifications/message" &&
						n.params?.data?.event === "inbox_message" &&
						n.params?.data?.body === "Push notification test!",
				),
			).toBe(true);
			expect(
				pushed.some((n) => n.method === "notifications/resources/updated" && n.params?.uri === "intercom://inbox"),
			).toBe(true);
			expect(
				pushed.some((n) => n.method === "notifications/resources/updated" && n.params?.uri === "intercom://history"),
			).toBe(true);

			// 5. Native resources/read returns live inbox JSON.
			const inboxRead = await postMcp("resources/read", { uri: "intercom://inbox" }, 7);
			const inboxJson = JSON.parse(inboxRead.body.result.contents[0].text) as {
				messages: Array<{ body: string }>;
			};
			expect(inboxJson.messages.some((m) => m.body === "Push notification test!")).toBe(true);

			sseAbort.abort();
			await pump;
		} finally {
			sseAbort?.abort();
			await mesh.stop();
			comp.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
