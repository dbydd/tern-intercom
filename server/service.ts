import { resolve } from "node:path";
import { removeAttachment, resolveAttachment, type Attachment } from "./attachments.ts";
import { isSessionId } from "./types.ts";
import { BoardQueue, resolveCardInSnapshot } from "./board-queue.ts";
import { type WindowBridge, WindowBridgeError } from "./bridge.ts";
import { IntercomDb, makeId } from "./db.ts";
import { DeliveryScheduler, formatOmpIrcBody } from "./scheduler.ts";
import { parsePost } from "./post.ts";
import { ManagedTasks, type ManagedPlan, type TaskOptions, type TaskView } from "./managed-tasks.ts";
import {
	EXTERNAL_MCP_PID_BASE,
	MeshBridge,
	OMP_MAIN_AGENT_ID,
	OPERATOR_MESH_PID,
	canonicalProjectDir,
	isOsPid,
	mapOmpStatusToAgentState,
	resolveSessionForProject,
	type InboundMeshMessage,
	type OmpIrcDeliveryReceipt,
	type OmpMeshPeer,
} from "./mesh-bridge.ts";
import type {
	AgentRecord,
	AgentState,
	AgentSyncRow,
	SessionId,
	BoardDiscoveryRow,
	BoardSnapshot,
	DeliveryPreference,
	HubSnapshot,
	InboxItem,
	IntercomSettings,
	MessageKind,
	RoomActivitySummary,
	UnreadThreadSummary,
	WindowEventPayload,
	WindowSyncPayload,
} from "./types.ts";

export function resolveAgentPresetCommand(agent?: string, command?: string): string | undefined {
	if (command && command.trim().length > 0) return command.trim();
	if (!agent || agent.trim().length === 0) return undefined;
	switch (agent.trim().toLowerCase()) {
		case "omp":
			return "omp";
		case "agy":
		case "antigravity":
			return "tern acp agy";
		case "claude":
			return "tern acp claude";
		case "codex":
			return "tern acp codex";
		case "copilot":
			return "tern acp copilot";
		case "pi-acp":
			return "tern acp pi-acp";
		default:
			return agent.trim();
	}
}

export interface SendMessageInput {
	task?: TaskOptions;
	from_pane?: number | null;
	from_label?: string;
	to?: number | string;
	targets?: (number | string)[];
	body: string;
	kind?: MessageKind;
	delivery?: DeliveryPreference;
	thread_id?: string;
	in_reply_to?: string;
	human?: boolean;
	meta?: Record<string, unknown>;
}

export interface SendMessageResult {
	task?: TaskView;
	message_id: string;
	thread_id: string;
	kind: MessageKind;
	to_target: string;
	deliveries: Array<{
		delivery_id: number;
		target_pane: number;
		target_alias: string | null;
		mode: string;
		status: string;
		resolved_waiters: number;
	}>;
}

export type AgentAction = "focus" | "park" | "unpark" | "interrupt" | "stop" | "mute" | "unmute";

export type IntercomMcpEvent =
	| { type: "inbox_message"; sessionId: SessionId; targetPane: number; item: InboxItem }
	| { type: "history_updated"; sessionId: SessionId; threadId: string; messageId: string }
	| { type: "roster_updated"; sessionId: SessionId | null };

export interface SpawnAgentInput {
	caller_pane?: number | null;
	parent?: number | string | null;
	parked?: boolean;
	agent?: string;
	command?: string;
	cwd: string;
	prompt: string;
	alias?: string;
	role?: string;
	how?: "split" | "tab" | "replace_if_alone";
}

export class IntercomService {
	readonly db: IntercomDb;
	readonly bridge: WindowBridge;
	readonly scheduler: DeliveryScheduler;
	readonly tasks: ManagedTasks;
	readonly boardQueue: BoardQueue;
	private readonly loadingBoards = new Set<SessionId>();
	private readonly mcpEventListeners = new Set<(event: IntercomMcpEvent) => void>();
	private mesh?: MeshBridge;
	private externalSeq = 1;
	private readonly seenMeshDeliveryIds = new Set<string>();

	private readonly dataDir?: string;

	constructor(
		db: IntercomDb,
		bridge: WindowBridge,
		opts: {
			inFlightTtlMs?: number;
			retryDelayMs?: number;
			maxRetryDelayMs?: number;
			taskReapTtlMs?: number;
			taskReapMaxRetained?: number;
			dataDir?: string;
		} = {},
	) {
		this.dataDir = opts.dataDir;
		this.db = db;
		this.bridge = bridge;
		this.boardQueue = new BoardQueue();
		this.tasks = new ManagedTasks(this, opts);
		this.scheduler = new DeliveryScheduler(db, bridge, () => this.notifyHubChanged(), opts);
	}

	destroy(): void {
		const mesh = this.mesh;
		this.mesh = undefined;
		this.scheduler.setMeshDeliveryHook(undefined);
		if (mesh) void mesh.stop();
		this.tasks.destroy();
		this.scheduler.destroy();
		this.bridge.destroy();
		this.db.close();
	}

	/**
	 * Attaches an omp IRC `MeshBridge` to this service:
	 * - Routes deliveries to `omp` peers (`tern_omp` / `omp_external`) natively over omp IRC.
	 * - Keeps ACP panes on Tern's native pane insertion boundary (`agents.ask` / `cx.agents:insert`).
	 * - Mirrors live mesh roster & bindings into SQLite and Hub snapshots.
	 * - Handles inbound `deliver` frames (for Operator Chat UI, external MCP peers, or bridged peers).
	 */
	attachMesh(mesh: MeshBridge): void {
		this.mesh = mesh;
		this.scheduler.setMeshDeliveryHook(async ({ target, items }) => {
			const active = this.mesh;
			if (!active || !active.isConnected()) return { handled: false };
			const isOmpTarget = target.origin === "tern_omp" || target.origin === "omp_external";
			if (!isOmpTarget) return { handled: false };

			const toMeshPid = active.getMeshPidForPane(target.pane) ?? target.mesh_pid ?? null;
			if (toMeshPid == null || !active.getRemotePeer(toMeshPid)) {
				return { handled: false };
			}

			const distinctSenders = new Set(items.map((i) => i.from_pane ?? null));
			const soleSenderPane = distinctSenders.size === 1 ? [...distinctSenders][0] : null;
			const senderHasOwnTunnel = soleSenderPane != null && active.hasVirtualPeer(soleSenderPane);
			const includeSender = !senderHasOwnTunnel && items.some((i) => i.from_pane !== null);
			const body = formatOmpIrcBody(items, { includeSender });

			const receipt = await active.send({
				fromPane: senderHasOwnTunnel ? soleSenderPane : null,
				toMeshPid,
				body,
			});
			if (receipt.outcome === "injected" || receipt.outcome === "woken" || receipt.outcome === "revived") {
				return { handled: true, delivered: true };
			}
			const errMsg = receipt.error || "omp IRC delivery failed";
			const terminal = /no live omp instance|unknown agent/i.test(errMsg);
			return { handled: true, delivered: false, error: errMsg, terminal };
		});
		void mesh.syncTernAgents(this.db.listAllLiveAgents());
	}

	/** Callbacks wired into a `MeshBridge` constructed for this service. */
	createMeshCallbacks() {
		return {
			onRosterSync: (peers: OmpMeshPeer[], bindings: ReadonlyMap<number, number>) => {
				this.handleMeshRosterSync(peers, bindings);
			},
			onInboundDeliver: (msg: InboundMeshMessage) => this.handleMeshInboundDeliver(msg),
		};
	}

	private handleMeshRosterSync(peers: OmpMeshPeer[], bindings: ReadonlyMap<number, number>): void {
		let changed = false;
		const liveAgents = this.db.listAllLiveAgents();

		// 1. Bind real Tern omp panes to their OS mesh PIDs.
		const boundPanes = new Set<number>();
		for (const [osPid, pane] of bindings) {
			boundPanes.add(pane);
			const agent = this.db.getAgent(pane);
			if (agent && agent.mesh_pid !== osPid) {
				this.db.setAgentMeshPid(pane, osPid);
				changed = true;
			}
		}

		// 2. Surface unbound real omp instances (running outside Tern) as `omp_external` peers.
		const liveExternalOmpPids = new Set<number>();
		for (const peer of peers) {
			if (!isOsPid(peer.pid) || bindings.has(peer.pid)) continue;
			liveExternalOmpPids.add(peer.pid);
			const existing = this.db.getAgent(peer.pid);
			const sessionId =
				existing?.session_id ??
				resolveSessionForProject(
					peer.cwd ?? peer.project,
					liveAgents.filter((a) => a.origin !== "omp_external" && a.origin !== "mcp_external"),
				);
			const nextState = mapOmpStatusToAgentState(peer.status);
			const nextTitle = peer.title?.trim() || `omp:${peer.pid}`;
			const nextCwd = peer.cwd ?? peer.project;
			if (
				!existing ||
				!existing.alive ||
				existing.state !== nextState ||
				existing.title !== nextTitle ||
				existing.cwd !== nextCwd ||
				existing.mesh_pid !== peer.pid
			) {
				this.db.upsertExternalAgent({
					pane: peer.pid,
					origin: "omp_external",
					mesh_pid: peer.pid,
					session_id: sessionId,
					title: nextTitle,
					cwd: nextCwd,
					program: "omp",
					state: nextState,
					alive: nextState !== "exited",
				});
				changed = true;
			}
		}

		// 3. Mark departed `omp_external` peers offline.
		for (const agent of liveAgents) {
			if (agent.origin === "omp_external" && !liveExternalOmpPids.has(agent.pane)) {
				this.db.markExternalAgentOffline(agent.pane);
				changed = true;
			}
		}

		if (changed) {
			this.emitMcpEvent({ type: "roster_updated", sessionId: null });
			this.notifyHubChanged();
		}
	}

	private async handleMeshInboundDeliver(msg: InboundMeshMessage): Promise<OmpIrcDeliveryReceipt> {
		const toAgent = msg.toAgentId || OMP_MAIN_AGENT_ID;
		if (msg.deliveryId && this.seenMeshDeliveryIds.has(msg.deliveryId)) {
			return { to: toAgent, outcome: "injected" };
		}
		if (msg.deliveryId) {
			this.seenMeshDeliveryIds.add(msg.deliveryId);
			if (this.seenMeshDeliveryIds.size > 2000) {
				const oldest = this.seenMeshDeliveryIds.values().next().value;
				if (oldest !== undefined) this.seenMeshDeliveryIds.delete(oldest);
			}
		}

		const senderPane =
			this.mesh?.getPaneForMeshPid(msg.fromPid) ??
			this.db.getAgentByMeshPid(msg.fromPid)?.pane ??
			null;
		const senderAgent = senderPane !== null ? this.db.getAgent(senderPane) : null;
		const fromLabel = senderAgent?.alias || msg.fromLabel || `omp:${msg.fromPid}`;

		// Case A: omp replied directly to the Operator / Human Chat UI tunnel.
		if (msg.targetMeshPid === OPERATOR_MESH_PID) {
			const sessionId =
				senderAgent?.session_id ??
				(msg.fromPeer
					? resolveSessionForProject(msg.fromPeer.cwd ?? msg.fromPeer.project, this.db.listAllLiveAgents())
					: null);
			const threadId =
				this.db.findLatestThreadBetween(senderPane, null, sessionId) ?? makeId("thr");
			this.db.ensureThread(threadId, msg.body.slice(0, 80), Date.now(), sessionId);
			const msgRec = this.db.createMessage({
				thread_id: threadId,
				in_reply_to: null,
				from_pane: senderPane,
				from_label: fromLabel,
				to_target: "human",
				kind: "reply",
				body: msg.body,
				meta: {
					transport: "omp_irc",
					mesh_delivery_id: msg.deliveryId,
					mesh_from_pid: msg.fromPid,
					...(msg.progress ? { progress: true } : {}),
				},
			});
			this.emitMcpEvent({ type: "history_updated", sessionId, threadId, messageId: msgRec.id });
			this.notifyHubChanged();
			return { to: toAgent, outcome: "injected" };
		}

		// Case B: inbound message for a registered virtual peer (external MCP or bridged ACP pane).
		const target = this.db.getAgent(msg.targetMeshPid);
		if (!target || !target.alive || target.state === "exited") {
			return {
				to: toAgent,
				outcome: "failed",
				error: `Target peer ${msg.targetMeshPid} is offline`,
			};
		}

		const sessionId = target.session_id;
		const threadId =
			this.db.findLatestThreadBetween(senderPane, target.pane, sessionId) ?? makeId("thr");
		this.db.ensureThread(threadId, msg.body.slice(0, 80), Date.now(), sessionId);
		const record = this.db.createMessage({
			thread_id: threadId,
			in_reply_to: null,
			from_pane: senderPane,
			from_label: fromLabel,
			to_target: target.alias || String(target.pane),
			kind: "request",
			body: msg.body,
			meta: {
				transport: "omp_irc",
				mesh_delivery_id: msg.deliveryId,
				mesh_from_pid: msg.fromPid,
				...(msg.progress ? { progress: true } : {}),
			},
		});

		const deliveryMode = target.origin === "mcp_external" ? "inbox_only" : "push_now";
		const delivery = this.db.createDelivery(record.id, target.pane, deliveryMode, "queued");
		const inboxItem: InboxItem = {
			message_id: record.id,
			delivery_id: delivery.id,
			thread_id: record.thread_id,
			in_reply_to: record.in_reply_to,
			from_pane: record.from_pane,
			from_label: record.from_label,
			to_target: record.to_target,
			target_pane: target.pane,
			kind: record.kind,
			body: record.body,
			meta: record.meta,
			mode: delivery.mode,
			status: delivery.status,
			created_at: record.created_at,
			pushed_at: delivery.pushed_at,
			acked_at: delivery.acked_at,
		};

		const resolvedWaiters = this.scheduler.resolveWaiters(inboxItem, sessionId);
		this.emitMcpEvent({ type: "history_updated", sessionId, threadId, messageId: record.id });
		this.emitMcpEvent({ type: "inbox_message", sessionId, targetPane: target.pane, item: inboxItem });
		if (resolvedWaiters > 0) {
			this.db.markDeliveriesStatus([delivery.id], "delivered");
			this.notifyHubChanged();
			return { to: toAgent, outcome: "injected" };
		}

		this.notifyHubChanged();
		if (target.origin === "mcp_external") {
			return { to: toAgent, outcome: "woken" };
		}

		const pushed = await this.scheduler.flushPane(target.pane, { sessionId });
		if (pushed > 0) {
			return { to: toAgent, outcome: target.state === "working" ? "injected" : "woken" };
		}
		const fresh = this.db.getDelivery(delivery.id);
		if (fresh?.status === "failed") {
			return { to: toAgent, outcome: "failed", error: fresh.last_error || "Delivery failed" };
		}
		return { to: toAgent, outcome: "injected" };
	}

	async registerExternalAgent(opts: {
		pane?: number;
		alias?: string | null;
		role?: string | null;
		tags?: string[];
		muted?: boolean;
		cwd?: string | null;
		title?: string | null;
		sessionId?: SessionId;
	}): Promise<AgentRecord> {
		const liveAgents = this.db.listAllLiveAgents();
		const existingPids = liveAgents.map((a) => a.pane);
		const pane =
			opts.pane ??
			(this.mesh
				? this.mesh.allocateExternalMcpPid(existingPids)
				: (() => {
						const used = new Set(existingPids);
						while (true) {
							const candidate = EXTERNAL_MCP_PID_BASE + this.externalSeq++;
							if (!used.has(candidate)) return candidate;
						}
					})());

		const cwd = opts.cwd ? canonicalProjectDir(opts.cwd) : null;
		const resolvedSession =
			opts.sessionId !== undefined
				? opts.sessionId
				: cwd
					? resolveSessionForProject(cwd, liveAgents)
					: null;
		const record = this.db.upsertExternalAgent({
			pane,
			origin: "mcp_external",
			mesh_pid: pane,
			session_id: resolvedSession,
			alias: opts.alias,
			role: opts.role,
			tags: opts.tags,
			title: opts.title ?? opts.alias ?? `mcp:${pane}`,
			cwd,
			program: "mcp",
			state: "idle",
			muted: opts.muted,
			alive: true,
		});
		if (this.mesh) {
			await this.mesh.upsertExternalMcpPeer(record);
		}
		this.notifyHubChanged();
		return record;
	}

	async unregisterExternalAgent(pane: number): Promise<void> {
		this.db.markExternalAgentOffline(pane);
		this.scheduler.cancel({ pane });
		if (this.mesh) {
			await this.mesh.removeVirtualPeer(pane);
		}
		this.notifyHubChanged();
	}

	onMcpEvent(listener: (event: IntercomMcpEvent) => void): () => void {
		this.mcpEventListeners.add(listener);
		return () => {
			this.mcpEventListeners.delete(listener);
		};
	}

	private emitMcpEvent(event: IntercomMcpEvent): void {
		for (const listener of this.mcpEventListeners) {
			try {
				listener(event);
			} catch {
				// Never let a single MCP stream listener break delivery.
			}
		}
	}

	notifyHubChanged(): void {
		this.bridge.scheduleHubBroadcast(id => this.db.buildHubSnapshot(id));
	}

	getHubSnapshot(sessionId: SessionId = null): HubSnapshot {
		return this.db.buildHubSnapshot(sessionId);
	}

	// A pane is authoritative even when the window switches while the agent is working.
	resolveSession(pane?: number | null, requested?: SessionId): SessionId {
		if (pane == null) return requested ?? null;
		if (!Number.isSafeInteger(pane) || pane <= 0) throw new Error("Invalid pane id");
		const bound = this.bridge.sessionForPane(pane) ?? this.db.getAgent(pane)?.session_id;
		if (bound == null && (this.bridge.hasNamedSessions() || requested != null)) {
			throw new Error("Pane has no known Tern session yet");
		}
		if (requested !== undefined && requested !== (bound ?? null)) throw new Error("Pane belongs to a different session");
		return bound ?? null;
	}

	private syncAgents(windowId: string, rows: AgentSyncRow[]): void {
		for (const pane of this.db.syncWindowAgents(windowId, rows)) {
			this.scheduler.cancel({ pane });
			this.tasks.stop(pane, "Pane moved to another session");
		}
		for (const row of rows) {
			if (row.delivery_error || row.state === "exited") this.tasks.stop(row.pane, row.delivery_error || "exited");
		}
	}

	// ---- Window Sync & Events ----

	async handleWindowSync(payload: WindowSyncPayload): Promise<HubSnapshot> {
		const windowId = payload.window_id || "default";
		const rows = payload.agents ?? [];
		for (const row of rows) {
			if (row.session != null && !isSessionId(row.session)) throw new Error("Invalid agent session");
			if (row.session == null && row.parked) row.session = this.db.getAgent(row.pane)?.session_id;
		}
		const sessionId = payload.session_id ?? rows.find(a => a.pane === payload.focused_pane || a.focused)?.session ?? null;
		if (sessionId !== null && !isSessionId(sessionId)) throw new Error("Invalid window session");
		this.bridge.updateSync(payload, sessionId);
		if (payload.agents) {
			this.syncAgents(windowId, rows);
			const syncedSessions = new Set<SessionId>();
			syncedSessions.add(sessionId);
			if (Array.isArray(payload.session_ids)) {
				for (const id of payload.session_ids) {
					if (isSessionId(id)) syncedSessions.add(id);
				}
			}
			for (const row of rows) {
				if (row.session !== undefined) syncedSessions.add(row.session);
			}
			void this.tasks.onWindowSync(syncedSessions, rows);
		}
		// Reconcile missed starts and retry refused prompts even if the pane stays busy.
		for (const row of rows) {
			if (sessionId === null || row.session != null) void this.scheduler.onAgentStateChanged(row.pane, row.state);
		}
		if (this.mesh) {
			void this.mesh.syncTernAgents(this.db.listAllLiveAgents());
		}
		this.notifyHubChanged();
		if (Array.isArray(payload.boards)) {
			let path = this.db.getSettings(sessionId).default_board_path;
			if (!path) {
				const board = payload.boards.find((b) => b.open) ?? payload.boards[0];
				if (board?.path) {
					path = board.path;
					this.db.updateSettings({ default_board_path: path }, sessionId);
				}
			}
			// Only the default path survives a Companion restart. Restore the widget without opening a pane.
			if (path && !this.db.getCachedBoard(sessionId) && !this.loadingBoards.has(sessionId)) {
				this.loadingBoards.add(sessionId);
				try {
					const snapshot = await this.bridge.callRpc<BoardSnapshot>("board.read", { board: path, rows: 500 }, { sessionId, timeoutMs: 10_000 });
					if (!this.db.getCachedBoard(sessionId) && this.db.getSettings(sessionId).default_board_path === path) {
						this.db.setCachedBoard(snapshot, sessionId);
						this.notifyHubChanged();
					}
				} catch (error) {
					// An unavailable board must not disconnect the window or hide agent updates.
					if (!(error instanceof WindowBridgeError)) throw error;
				} finally {
					this.loadingBoards.delete(sessionId);
				}
			}
		}
		return this.db.buildHubSnapshot(sessionId);
	}

	async handleWindowEvent(ev: WindowEventPayload): Promise<void> {
		const windowId = ev.window_id || "default";
		const p = ev.payload ?? {};
		const pane = typeof p.pane === "number" ? p.pane : undefined;
		const session = isSessionId(p.session) ? p.session : undefined;
		const current = isSessionId(ev.session_id) ? ev.session_id : undefined;
		if (pane !== undefined && (ev.type === "agent_state" || ev.type === "agent_finished")) {
			const agent = this.db.getAgent(pane);
			if (agent?.session_id != null && session !== undefined && agent.session_id !== session) return;
			if (!agent && session === undefined && current !== undefined) {
				// A tabless pane can finish before the agents.start reply binds its session.
				if (ev.type === "agent_finished") this.tasks.recordEarlyFinish(pane, p);
				return;
			}
		}

		switch (ev.type) {
			case "session_ended": {
				if (session === undefined) throw new Error("Missing ended session id");
				this.tasks.endSession(session);
				this.db.endSession(session);
				this.scheduler.cancel({ sessionId: session });
				this.bridge.endSession(session);
				this.notifyHubChanged();
				break;
			}
			case "focus": {
				this.bridge.noteWindowActivity(ev.conn_id, { pane, current, session: session ?? current, activeAt: ev.at ?? Date.now() });
				if (pane !== undefined) this.tasks.adopt(pane);
				this.notifyHubChanged();
				break;
			}
			case "pane_created": {
				this.bridge.noteWindowActivity(ev.conn_id, { pane, session, activeAt: ev.at ?? Date.now() });
				this.notifyHubChanged();
				break;
			}
			case "pane_closed": {
				if (pane !== undefined) {
					this.bridge.noteWindowActivity(ev.conn_id, { removedPane: pane });
					this.db.markPaneClosed(pane);
					this.tasks.stop(pane, "closed");
					await this.scheduler.onAgentStateChanged(pane, "exited");
					if (this.mesh) void this.mesh.syncTernAgents(this.db.listAllLiveAgents());
					this.notifyHubChanged();
				}
				break;
			}
			case "agent_state": {
				if (pane !== undefined && typeof p.new === "string") {
					const newState = p.new as AgentState;
					this.bridge.noteWindowActivity(ev.conn_id, { pane });
					this.db.updateAgentState(pane, newState, {
						window_id: windowId, session_id: session,
						last_message: typeof p.last_message === "string" ? p.last_message : undefined,
						delivery_error:
							p.delivery_error === null
								? null
								: typeof p.delivery_error === "string"
									? p.delivery_error
									: undefined,
						title: typeof p.title === "string" ? p.title : undefined,
						cwd: typeof p.cwd === "string" ? p.cwd : undefined,
						command: typeof p.command === "string" ? p.command : undefined,
						model: typeof p.model === "string" ? p.model : undefined,
					});
					if (newState === "exited") this.tasks.stop(pane, "exited");
					else if (typeof p.delivery_error === "string" && p.delivery_error) this.tasks.stop(pane, p.delivery_error);
					else if (newState === "working" || newState === "waiting_input") this.tasks.adopt(pane);
					await this.scheduler.onAgentStateChanged(pane, newState);
					if (this.mesh) void this.mesh.syncTernAgents(this.db.listAllLiveAgents());
					this.notifyHubChanged();
				}
				break;
			}
			case "agent_finished": {
				if (pane !== undefined) {
					const result = typeof p.result === "string" ? p.result : "failed";
					const nextState: AgentState = result === "exited" || result === "closed" ? "exited" : "idle";
					const finished = this.db.updateAgentState(pane, nextState, {
						window_id: windowId, session_id: session,
						last_message: typeof p.last_message === "string" ? p.last_message : undefined,
						alive: nextState !== "exited",
					});
					await Promise.all([
						this.tasks.finish(pane, finished.session_id, result, finished.last_message),
						this.scheduler.onAgentStateChanged(pane, nextState),
					]);
					this.notifyHubChanged();
				}
				break;
			}
		}
	}

	// ---- Agents ----

	async listAgents(opts: { refresh?: boolean; aliveOnly?: boolean } = {}, sessionId: SessionId = null): Promise<AgentRecord[]> {
		const connection = opts.refresh ? this.bridge.selectConnection(undefined, sessionId, true) : null;
		if (connection) {
			try {
				const res = await this.bridge.callRpc<{ agents: AgentSyncRow[] }>("agents.list", {}, { connection, timeoutMs: 5_000 });
				if (Array.isArray(res.agents)) {
					this.syncAgents(connection.windowId, res.agents);
					this.notifyHubChanged();
				}
			} catch (error) {
				if (!(error instanceof WindowBridgeError)) throw error;
			}
		}
		return this.db.listAgents({ aliveOnly: opts.aliveOnly ?? true, sessionId });
	}

	whoami(
		callerPane?: number | null,
		opts: { markNoticed?: boolean } = {},
	): {
		pane: number | null;
		agent: AgentRecord | null;
		unread_count: number;
		queued_count: number;
		unread_thread_count: number;
		unread_threads: UnreadThreadSummary[];
	} {
		if (!callerPane || !Number.isFinite(callerPane)) {
			return {
				pane: null,
				agent: null,
				unread_count: 0,
				queued_count: 0,
				unread_thread_count: 0,
				unread_threads: [],
			};
		}
		const agent = this.db.getAgent(callerPane);
		const bound = this.bridge.sessionForPane(callerPane) ?? agent?.session_id;
		const canReadRoom = bound != null || !this.bridge.hasNamedSessions();
		const sessionId: SessionId = bound ?? null;
		const unread = canReadRoom
			? this.db.listInbox({ pane: callerPane, unread_only: true, limit: 200, sessionId })
			: [];
		const queued = canReadRoom ? this.db.listQueuedPushDeliveries(callerPane) : [];
		const activity = canReadRoom ? this.db.getUnreadActivity(callerPane, sessionId, { maxThreads: 20 }) : null;
		if (opts.markNoticed && activity && activity.max_rowid > 0) {
			this.db.markActivityNoticed(callerPane, sessionId, activity.max_rowid);
		}
		return {
			pane: callerPane,
			agent,
			unread_count: unread.length,
			queued_count: queued.length,
			unread_thread_count: activity?.total_unread_threads ?? 0,
			unread_threads: activity?.threads ?? [],
		};
	}

	readHistory(
		pane: number | null,
		sessionId: SessionId,
		opts: { thread_id?: string; before_message_id?: string; limit?: number } = {},
	) {
		const result = this.db.getHistory(sessionId, opts);
		if (pane !== null && Number.isSafeInteger(pane) && pane > 0) {
			const consumed = this.db.markHistoryRead(pane, sessionId, opts, result);
			if (consumed > 0) this.notifyHubChanged();
		}
		return result;
	}

	getUnreadActivity(
		pane: number,
		requested?: SessionId,
		opts: {
			excludeMessageIds?: string[];
			currentThreadIds?: string[];
			onlyUnnoticed?: boolean;
			maxThreads?: number;
		} = {},
	): RoomActivitySummary {
		const sessionId = this.resolveSession(pane, requested);
		return this.db.getUnreadActivity(pane, sessionId, opts);
	}

	markActivityNoticed(pane: number, sessionId: SessionId, upToRowid: number): void {
		this.db.markActivityNoticed(pane, sessionId, upToRowid);
	}

	private resolveParent(parent: string | number | null, sessionId: SessionId) {
		if (parent === null) return null;
		const agent = typeof parent === "number" ? this.db.getAgent(parent)
			: typeof parent === "string" ? this.db.getAgentByAlias(parent.trim(), sessionId) : null;
		if (!agent?.alive || agent.session_id !== sessionId || agent.state === "exited") throw new Error("Parent must be a live agent pane or exact alias in this session");
		return agent.pane;
	}

	registerAgent(input: {
		parent?: number | string | null;
		pane: number;
		alias?: string | null;
		role?: string | null;
		tags?: string[];
		muted?: boolean;
		cwd?: string | null;
	}, requested?: SessionId): AgentRecord {
		const sessionId = this.resolveSession(input.pane, requested);
		const parent_pane = input.parent === undefined ? undefined : this.resolveParent(input.parent, sessionId);
		const record = this.db.registerAgent(input.pane, { ...input, session_id: sessionId, parent_pane });
		if (typeof input.alias === "string" && input.alias.trim() !== "") this.tasks.adopt(input.pane);
		if (parent_pane != null) this.tasks.adopt(parent_pane);
		if (input.muted === false) void this.scheduler.flushPane(input.pane, { sessionId });
		if (this.mesh) void this.mesh.syncTernAgents(this.db.listAllLiveAgents());
		this.notifyHubChanged();
		return record;
	}

	async spawnAgent(input: SpawnAgentInput, requested?: SessionId) {
		const sessionId = this.resolveSession(input.caller_pane, requested);
		if (!input.cwd?.trim()) throw new Error("cwd is required");
		if (!input.prompt?.trim()) throw new Error("prompt is required");
		if (input.parked !== undefined && typeof input.parked !== "boolean") throw new Error("parked must be a boolean");
		const alias = input.alias?.trim() || null;
		if (alias && this.db.getAgentByAlias(alias, sessionId)?.alive) throw new Error("Agent alias already in use: " + alias);
		const caller = input.parent === undefined && input.caller_pane ? this.db.getAgent(input.caller_pane) : null;
		const parent_pane = input.parent !== undefined ? this.resolveParent(input.parent, sessionId)
			: caller?.alive && caller.state !== "exited" ? caller.pane : null;
		const command = resolveAgentPresetCommand(input.agent, input.command);
		const wantPark = input.parked ?? (parent_pane !== null);
		const conn = this.bridge.selectConnection(input.caller_pane ?? parent_pane ?? undefined, sessionId, true);
		if (!conn) throw new WindowBridgeError("NO_WINDOW", "No Tern window can start an agent in the caller's session");
		const res = await this.bridge.callRpc<{
			pane: number; parked: boolean; park_error?: string; session_id?: number; restore_error?: string;
		}>("agents.start", {
			prompt: input.prompt, cwd: input.cwd, command, how: input.how, parked: wantPark,
		}, { connection: conn, sessionId, timeoutMs: 15_000 });
		const pane = res.pane;
		if (!Number.isSafeInteger(pane) || pane <= 0 || pane === parent_pane) {
			throw new Error("agents.start did not return a valid new pane id");
		}
		const observed = this.db.getAgent(pane)?.session_id;
		if ((res.session_id != null && res.session_id !== sessionId) || (observed != null && observed !== sessionId)) {
			throw new Error(`Started pane ${pane} reported another session. Check it before retrying.`);
		}
		this.bridge.noteWindowActivity(conn.connId, { pane, session: sessionId ?? undefined });
		const parked = res.parked === true;
		this.db.updateAgentState(pane, "working", {
			window_id: conn.windowId, session_id: sessionId, cwd: input.cwd, command, alive: true,
		});
		this.db.setPlacement(pane, parked);
		this.db.registerAgent(pane, { parent_pane, alias: alias ?? undefined, role: input.role });
		if (parent_pane != null) this.tasks.adopt(parent_pane);
		this.db.initAgentActivityBaseline(pane, sessionId);
		this.notifyHubChanged();
		const park_error = wantPark && !parked ? res.park_error ?? "Window did not confirm parking" : undefined;
		return { pane, session_id: sessionId, parent_pane, parked, park_error, restore_error: res.restore_error, alias, command: command ?? null };
	}

	async readAgent(input: {
		target: number | string;
		last?: number;
		lines?: number;
		max_chars?: number;
	}, sessionId: SessionId = null): Promise<Record<string, unknown>> {
		const agent = this.db.resolveAgent(input.target, sessionId);
		if (!agent?.alive) throw new Error(`Could not resolve live agent "${input.target}" in this session`);
		const pane = agent.pane;
		this.tasks.touch(pane);
		return this.bridge.callRpc<Record<string, unknown>>(
			"agents.read",
			{
				pane,
				last: input.last ?? 20,
				lines: input.lines ?? 80,
				max_chars: input.max_chars ?? 16_000,
			},
			{ pane, sessionId, timeoutMs: 10_000 },
		);
	}

	async controlAgent(input: {
		target: number | string;
		action: AgentAction;
	}, sessionId: SessionId = null): Promise<Record<string, unknown>> {
		const agent = this.db.resolveAgent(input.target, sessionId);
		if (!agent?.alive) throw new Error(`Could not resolve live agent "${input.target}" in this session`);
		const pane = agent.pane;

		if (input.action === "mute" || input.action === "unmute") {
			const updated = this.db.setAgentMuted(pane, input.action === "mute");
			this.notifyHubChanged();
			if (input.action === "unmute") {
				void this.scheduler.flushPane(pane);
			}
			return { ok: true, pane, muted: updated?.muted ?? input.action === "mute" };
		}
		if (agent.origin === "omp_external" || agent.origin === "mcp_external") {
			if (input.action === "stop" && agent.origin === "mcp_external") {
				await this.unregisterExternalAgent(pane);
				return { ok: true, pane, action: "stop" };
			}
			throw new Error(`Action "${input.action}" is not supported for external peer (${agent.origin})`);
		}

		const action = input.action;
		if (action === "focus" || action === "park" || action === "unpark") {
			await this.bridge.callRpc("layout." + action, { pane }, { pane, sessionId, timeoutMs: 10_000 });
			const parked = action === "park";
			this.db.setPlacement(pane, parked);
			if (!parked) this.tasks.adopt(pane);
			this.notifyHubChanged();
			return { ok: true, pane, action, parked };
		}
		if (action !== "interrupt" && action !== "stop") throw new Error("Unknown agent action");
		await this.bridge.callRpc("agents." + action, { pane }, { pane, sessionId, timeoutMs: 10_000 });
		this.tasks.stop(pane, action);
		if (action === "stop") {
			this.db.markPaneClosed(pane);
			this.notifyHubChanged();
		}
		return { ok: true, pane, action };
	}

	// ---- Messaging ----

	async sendMessage(input: SendMessageInput, requested?: SessionId): Promise<SendMessageResult> {
		const sessionId = this.resolveSession(input.from_pane, requested);
		let body = input.body?.trim() ?? "";
		let plan: ManagedPlan | undefined;
		// Chat already supplies resolved addresses and unescapes its drafts. Only parse
		// unaddressed posts, never explicit sends, forwarded results or generated replies.
		if (input.to === undefined && input.targets === undefined) {
			const handles = body.includes("@") ? this.db.liveHandles(sessionId) : [];
			const post = parsePost(body, handles);
			body = post.body;
			const first = post.stages[0]!;
			if (post.stages.length > 1) {
				plan = this.tasks.prepare(input, sessionId, post.stages, handles);
				input = { ...input, to: "@note", kind: "fyi" };
			} else if (first.targets === "@all") {
				input = { ...input, to: "@all" };
			} else if (first.targets.length) {
				input = { ...input, targets: first.targets };
			} else {
				const replyTo = input.in_reply_to && this.db.messageSender(input.in_reply_to, sessionId);
				input = { ...input, to: replyTo || "@note" };
			}
		}
		if (input.task !== undefined && !plan) throw new Error("task options require an unaddressed post with @task(prompt)");
		const refs = input.meta?.attachments;
		let attachments: Attachment[] | undefined;
		if (refs !== undefined) {
			const dir = this.dataDir;
			if (!dir || !Array.isArray(refs) || refs.length > 8) throw new Error("Expected up to eight managed images");
			attachments = refs.map(ref => {
				if (typeof ref?.id !== "string") throw new Error("Missing attachment id");
				if (!this.db.ownsAttachment(ref.id, sessionId)) throw new Error("Unknown attachment in this session");
				return resolveAttachment(dir, ref.id);
			});
		}
		if (!body && !attachments?.length) throw new Error("body or attachment is required");

		const pref: DeliveryPreference = input.delivery ?? "auto";

		// Determine sender label.
		const senderAgent = input.from_pane ? this.db.getAgent(input.from_pane) : null;
		const fromLabel =
			input.from_label?.trim() ||
			senderAgent?.alias ||
			(input.from_pane ? `pane:${input.from_pane}` : input.human ? "human" : "system");

		let targets: AgentRecord[];
		let toRaw: string;
		if (input.targets !== undefined) {
			if (input.to != null || !Array.isArray(input.targets) || !input.targets.length) {
				throw new Error("Specify either to or a nonempty targets array");
			}
			// Resolve every addressee before writing the message or advancing its thread.
			const byPane = new Map<number, AgentRecord>();
			for (const address of input.targets) {
				const agent = typeof address === "number" ? this.db.getAgent(address)
					: typeof address === "string" && address !== "@all" ? this.db.getAgentByAlias(address.trim(), sessionId) : null;
				if (!agent?.alive || agent.session_id !== sessionId || agent.state === "exited") throw new Error("Unknown or offline recipient: " + address);
				byPane.set(agent.pane, agent);
			}
			targets = [...byPane.values()];
			toRaw = targets.map(a => a.alias || String(a.pane)).join(", ");
		} else {
			if (typeof input.to !== "number" && typeof input.to !== "string") throw new Error("to is required");
			toRaw = String(input.to).trim();
			if (!toRaw) throw new Error("to is required");
			if (toRaw === "@note") {
				targets = [];
			} else if (toRaw === "@all" || toRaw === "all" || toRaw === "*") {
				targets = this.db
					.listAgents({ aliveOnly: true, sessionId })
					.filter((a) => input.from_pane === undefined || input.from_pane === null || a.pane !== input.from_pane);
			} else {
				const resolved = this.db.resolveAgent(input.to, sessionId);
				if (!resolved?.alive || resolved.state === "exited") throw new Error("Unknown or offline recipient: " + toRaw);
				targets = [resolved];
			}
		}
		const kind: MessageKind = input.kind ?? (toRaw === "@note" ? "fyi" : input.in_reply_to ? "reply" : "request");
		// Resolve or create thread.
		const replyThread = input.in_reply_to ? this.db.messageThread(input.in_reply_to, sessionId) : undefined;
		if (input.in_reply_to && (!replyThread || (input.thread_id && input.thread_id.trim() !== replyThread))) {
			throw new Error("Reply must refer to a message in the same session and thread");
		}
		const threadId = input.thread_id?.trim() || replyThread || makeId("thr");
		this.db.ensureThread(threadId, body.slice(0, 80), Date.now(), sessionId);

		const msg = this.db.createMessage({
			thread_id: threadId,
			in_reply_to: input.in_reply_to ?? null,
			from_pane: input.from_pane ?? null,
			from_label: fromLabel,
			to_target: toRaw,
			kind,
			body,
			meta: plan ? { ...input.meta, attachments, managed_task: { count: plan.stages.length - 1, result: plan.result } }
				: attachments ? { ...input.meta, attachments } : input.meta,
		});
		if (input.from_pane && input.in_reply_to) {
			this.db.consumeQueuedDeliveries(input.from_pane, [input.in_reply_to], sessionId);
		}

		const deliveriesOut: SendMessageResult["deliveries"] = [];

		for (const target of targets) {
			const resolvedMode = this.scheduler.resolveDeliveryMode(kind, pref, { threadId, target });
			const initialStatus = resolvedMode.skipPushBecauseWaiter ? "delivered" : "queued";

			if (resolvedMode.mode !== "inbox_only") this.tasks.adopt(target.pane);
			const delivery = this.db.createDelivery(msg.id, target.pane, resolvedMode.mode, initialStatus);

			const inboxItem: InboxItem = {
				message_id: msg.id,
				delivery_id: delivery.id,
				thread_id: msg.thread_id,
				in_reply_to: msg.in_reply_to,
				from_pane: msg.from_pane,
				from_label: msg.from_label,
				to_target: msg.to_target,
				target_pane: target.pane,
				kind: msg.kind,
				body: msg.body,
				meta: msg.meta,
				mode: delivery.mode,
				status: delivery.status,
				created_at: msg.created_at,
				pushed_at: delivery.pushed_at,
				acked_at: delivery.acked_at,
			};

			const resolvedWaiters = this.scheduler.resolveWaiters(inboxItem, sessionId);
			this.emitMcpEvent({ type: "inbox_message", sessionId, targetPane: target.pane, item: inboxItem });
			if (resolvedWaiters > 0 && delivery.status !== "delivered") {
				this.db.markDeliveriesStatus([delivery.id], "delivered");
			}

			deliveriesOut.push({
				delivery_id: delivery.id,
				target_pane: target.pane,
				target_alias: target.alias,
				mode: delivery.mode,
				status: resolvedWaiters > 0 ? "delivered" : delivery.status,
				resolved_waiters: resolvedWaiters,
			});
		}

		this.emitMcpEvent({ type: "history_updated", sessionId, threadId, messageId: msg.id });
		this.notifyHubChanged();

		// Targets are unique. A slow pane must not delay the other recipients.
		const pushes: Promise<number>[] = [];
		for (const d of deliveriesOut) {
			if (d.status === "queued" && d.mode !== "inbox_only") {
				pushes.push(this.scheduler.flushPane(d.target_pane, { sessionId }));
			}
		}
		if (pushes.length) await Promise.all(pushes);

		// Report the status after the initial dispatch.
		for (const d of deliveriesOut) {
			const fresh = this.db.getDelivery(d.delivery_id);
			if (fresh) d.status = fresh.status;
		}

		return {
			message_id: msg.id,
			thread_id: threadId,
			kind,
			to_target: toRaw,
			deliveries: deliveriesOut,
			...(plan ? { task: await this.tasks.start(plan, msg) } : {}),
		};
	}

	getInbox(opts: {
		pane?: number;
		alias?: string;
		thread_id?: string;
		unread_only?: boolean;
		limit?: number;
		mark_read?: boolean;
	}, requested?: SessionId): InboxItem[] {
		const sessionId = this.resolveSession(opts.pane, requested);
		let pane = opts.pane;
		if (opts.alias !== undefined) {
			const found = this.db.resolveAgent(opts.alias, sessionId);
			if (!found || (pane !== undefined && pane !== found.pane)) return [];
			pane = found.pane;
		}
		const items = this.db.listInbox({
			sessionId,
			pane,
			thread_id: opts.thread_id,
			unread_only: opts.unread_only,
			limit: opts.limit,
		});
		if (opts.mark_read && pane !== undefined && items.length > 0) {
			const consumed = this.db.consumeQueuedDeliveries(pane, items.map((i) => i.message_id), sessionId);
			if (consumed > 0) this.notifyHubChanged();
		}
		return items;
	}

	markRead(
		opts: {
			pane?: number;
			message_ids?: string[];
			thread_id?: string;
			thread_ids?: string[];
			all?: boolean;
		},
		requested?: SessionId,
	): { marked_deliveries: number; marked_threads: number; marked_all: boolean; acked: number } {
		const sessionId = this.resolveSession(opts.pane, requested);
		const threadIds = [
			...(opts.thread_id ? [opts.thread_id] : []),
			...(opts.thread_ids ?? []),
		];
		const res = this.db.markRead(
			{
				pane: opts.pane,
				messageIds: opts.message_ids,
				threadIds: threadIds.length > 0 ? threadIds : undefined,
				all: opts.all === true,
			},
			sessionId,
		);
		this.notifyHubChanged();
		return res;
	}

	ackMessages(messageIds: string[], pane?: number, requested?: SessionId): { acked: number } {
		const res = this.markRead({ pane, message_ids: messageIds }, requested);
		return { acked: res.marked_deliveries };
	}

	waitReply(opts: {
		thread_id: string;
		pane?: number;
		after_message_id?: string;
		timeout_ms?: number;
	}, requested?: SessionId): Promise<InboxItem | null> {
		const sessionId = this.resolveSession(opts.pane, requested);
		const thread = this.db.getThread(opts.thread_id);
		if (thread && thread.session_id !== sessionId) throw new Error("Unknown thread in this session");
		if (opts.after_message_id && this.db.messageThread(opts.after_message_id, sessionId) !== opts.thread_id) {
			throw new Error("Invalid reply cursor for this thread");
		}
		return this.scheduler.waitForReply({ ...opts, sessionId });
	}

	clearHistory(sessionId: SessionId) {
		const { images, ...counts } = this.db.clearHistory(sessionId);
		this.scheduler.cancel({ sessionId });
		this.notifyHubChanged();
		let attachments = 0;
		let attachment_errors = 0;
		if (this.dataDir) {
			for (const image of images) {
				try {
					if (removeAttachment(this.dataDir, image.id)) attachments++;
				} catch (error) {
					attachment_errors++;
					console.warn("Could not remove managed image", image.id, error);
				}
			}
		}
		return { ...counts, attachments, attachment_errors };
	}

	async flushQueued(pane?: number, requested?: SessionId): Promise<{ pushed: number }> {
		const sessionId = this.resolveSession(pane, requested);
		if (pane !== undefined) {
			const pushed = await this.scheduler.flushPane(pane, { sessionId, force: true });
			return { pushed };
		}
		const pushed = await this.scheduler.flushAll(sessionId, { force: true });
		return { pushed };
	}

	// ---- Settings ----

	updateSettings(patch: {
		auto_push_paused?: boolean;
		default_board_path?: string | null;
	}, sessionId: SessionId = null): IntercomSettings {
		const updated = this.db.updateSettings(patch, sessionId);
		this.notifyHubChanged();
		if (patch.auto_push_paused === false) {
			void this.scheduler.flushAll(sessionId);
		}
		return updated;
	}

	// ---- Shared Kanban Board (reusing Tern cx.board) ----

	resolveBoardSpec(board?: string | number, callerPane?: number | null, sessionId: SessionId = null): string | number {
		if (board !== undefined && board !== null && String(board).trim().length > 0) {
			return board;
		}
		const settings = this.db.getSettings(sessionId);
		if (settings.default_board_path) return settings.default_board_path;
		const caller = callerPane ? this.db.getAgent(callerPane) : null;
		if (caller?.cwd) return resolve(caller.cwd, "TODO.md");
		const firstAlive = this.db.listAgents({ aliveOnly: true, sessionId }).find((a) => a.cwd);
		if (firstAlive?.cwd) return resolve(firstAlive.cwd, "TODO.md");
		return "TODO.md";
	}

	async listBoards(sessionId: SessionId = null): Promise<{ boards: BoardDiscoveryRow[] }> {
		return this.bridge.callRpc<{ boards: BoardDiscoveryRow[] }>("board.list", {}, { sessionId, timeoutMs: 10_000 });
	}

	async openBoard(input: {
		path: string;
		how?: "default" | "beside" | "below" | "tab" | "pip" | "preview";
		set_default?: boolean;
	}, sessionId: SessionId = null): Promise<{ pane: number; path: string; snapshot?: BoardSnapshot }> {
		const res = await this.bridge.callRpc<{ pane: number; path: string }>(
			"board.open",
			{ path: input.path, how: input.how ?? "beside" },
			{ sessionId, timeoutMs: 15_000 },
		);
		const boardPath = res.path || input.path;
		if (input.set_default !== false) {
			this.db.updateSettings({ default_board_path: boardPath }, sessionId);
		}
		let snapshot: BoardSnapshot | undefined;
		try {
			snapshot = await this.bridge.callRpc<BoardSnapshot>("board.read", { board: res.pane, rows: 500 }, { sessionId, timeoutMs: 10_000 });
			this.db.setCachedBoard(snapshot, sessionId);
		} catch {
			// Fresh unsaved board might still be empty.
		}
		this.notifyHubChanged();
		return { pane: res.pane, path: boardPath, snapshot };
	}

	async readBoard(input: {
		board?: string | number;
		caller_pane?: number | null;
		rows?: number;
		from?: number;
		max_chars?: number;
	}, sessionId: SessionId = this.resolveSession(input.caller_pane)): Promise<BoardSnapshot> {
		const spec = this.resolveBoardSpec(input.board, input.caller_pane, sessionId);
		const snap = await this.bridge.callRpc<BoardSnapshot>(
			"board.read",
			{
				board: spec,
				rows: input.rows ?? 500,
				from: input.from,
				max_chars: input.max_chars,
			},
			{ sessionId, timeoutMs: 10_000 },
		);
		this.db.setCachedBoard(snap, sessionId);
		this.notifyHubChanged();
		return snap;
	}

	async addBoardCard(input: {
		board?: string | number;
		caller_pane?: number | null;
		lane: string;
		text: string;
		tags?: string[];
		due?: string | false;
		subtasks?: Array<string | { text: string; done?: boolean }>;
		notify?: boolean;
		from_label?: string;
	}, sessionId: SessionId = this.resolveSession(input.caller_pane)): Promise<{ card_id: string; snapshot: BoardSnapshot }> {
		const spec = this.resolveBoardSpec(input.board, input.caller_pane, sessionId);
		return this.boardQueue.run(String(spec), async () => {
			const res = await this.bridge.callRpc<{ card_id: string; snapshot: BoardSnapshot }>(
				"board.add",
				{
					board: spec,
					lane: input.lane,
					text: input.text,
					tags: input.tags,
					due: input.due,
					subtasks: input.subtasks,
				},
				{ sessionId, timeoutMs: 15_000 },
			);
			if (res.snapshot) this.db.setCachedBoard(res.snapshot, sessionId);
			if (input.notify) {
				await this.emitBoardEvent(sessionId, input.from_label ?? "board", `Added card "${input.text}" in lane "${input.lane}"`, input.caller_pane);
			}
			this.notifyHubChanged();
			return res;
		});
	}

	async updateBoardCard(input: {
		board?: string | number;
		caller_pane?: number | null;
		op: "move" | "check" | "edit" | "remove";
		card_id?: string;
		card_match?: string;
		lane?: string;
		position?: number;
		done?: boolean;
		text?: string;
		tags?: string[];
		due?: string | false;
		notify?: boolean;
		from_label?: string;
	}, sessionId: SessionId = this.resolveSession(input.caller_pane)): Promise<{ ok: boolean; card_id: string; snapshot: BoardSnapshot }> {
		const spec = this.resolveBoardSpec(input.board, input.caller_pane, sessionId);
		return this.boardQueue.run(String(spec), async () => {
			const fresh = await this.bridge.callRpc<BoardSnapshot>(
				"board.read",
				{ board: spec, rows: 500 },
				{ sessionId, timeoutMs: 10_000 },
			);
			const resolved = resolveCardInSnapshot(fresh, {
				card_id: input.card_id,
				card_match: input.card_match,
			});
			const cardId = resolved.card.id;

			let rpcRes: { snapshot: BoardSnapshot; moved?: boolean; checked?: boolean; edited?: boolean; removed?: boolean };
			switch (input.op) {
				case "move":
					if (!input.lane) throw new Error("lane is required for op=move");
					rpcRes = await this.bridge.callRpc("board.move", {
						board: spec,
						card_id: cardId,
						lane: input.lane,
						position: input.position,
					}, { sessionId });
					break;
				case "check":
					if (typeof input.done !== "boolean") throw new Error("done (boolean) is required for op=check");
					rpcRes = await this.bridge.callRpc("board.check", {
						board: spec,
						card_id: cardId,
						done: input.done,
					}, { sessionId });
					break;
				case "edit":
					rpcRes = await this.bridge.callRpc("board.edit", {
						board: spec,
						card_id: cardId,
						text: input.text,
						tags: input.tags,
						due: input.due,
					}, { sessionId });
					break;
				case "remove":
					rpcRes = await this.bridge.callRpc("board.remove", {
						board: spec,
						card_id: cardId,
					}, { sessionId });
					break;
			}

			if (rpcRes.snapshot) this.db.setCachedBoard(rpcRes.snapshot, sessionId);
			if (input.notify) {
				await this.emitBoardEvent(sessionId,
					input.from_label ?? "board",
					`Board ${input.op} on "${resolved.card.text}"`,
					input.caller_pane,
				);
			}
			this.notifyHubChanged();
			return { ok: true, card_id: cardId, snapshot: rpcRes.snapshot };
		});
	}

	async claimBoardCard(input: {
		board?: string | number;
		caller_pane?: number | null;
		card_id?: string;
		card_match?: string;
		owner?: string;
		lane?: string;
		notify_to?: string;
		from_label?: string;
	}, sessionId: SessionId = this.resolveSession(input.caller_pane)): Promise<{ ok: boolean; card_id: string; owner: string; tag: string; lane: string; snapshot: BoardSnapshot }> {
		const spec = this.resolveBoardSpec(input.board, input.caller_pane, sessionId);
		const caller = input.caller_pane ? this.db.getAgent(input.caller_pane) : null;
		const owner = input.owner?.trim() || caller?.alias || (input.caller_pane ? `pane-${input.caller_pane}` : "agent");
		// Tern board tags reject colons/spaces; keep strict tag-safe charset [A-Za-z0-9_-].
		const safeOwner = owner.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
		const ownerTag = `owner-${safeOwner}`;

		const result = await this.boardQueue.run(String(spec), async () => {
			const fresh = await this.bridge.callRpc<BoardSnapshot>(
				"board.read",
				{ board: spec, rows: 500 },
				{ sessionId, timeoutMs: 10_000 },
			);
			const resolved = resolveCardInSnapshot(fresh, {
				card_id: input.card_id,
				card_match: input.card_match,
			});
			const cardId = resolved.card.id;
			const nextTags = resolved.card.tags.filter((t) => !t.startsWith("owner-") && !t.startsWith("owner:"));
			nextTags.push(ownerTag);

			await this.bridge.callRpc("board.edit", {
				board: spec,
				card_id: cardId,
				tags: nextTags,
			}, { sessionId });

			// Resolve destination lane: explicit input, else match localized Doing / 进行中 / In Progress.
			let resolvedLane = input.lane?.trim() || "";
			if (!resolvedLane) {
				const doingCandidates: Record<string, true> = {
					doing: true,
					"in progress": true,
					"in-progress": true,
					进行中: true,
					处理中: true,
				};
				const matchLane = fresh.lanes.find((l) => l.title && doingCandidates[l.title.trim().toLowerCase()]);
				resolvedLane = matchLane?.title ?? resolved.laneTitle;
			}

			let finalSnap: BoardSnapshot;
			const hasTargetLane = fresh.lanes.some((l) => l.title === resolvedLane || l.id === resolvedLane);
			if (hasTargetLane && resolved.laneTitle !== resolvedLane) {
				const moved = await this.bridge.callRpc<{ snapshot: BoardSnapshot }>("board.move", {
					board: spec,
					card_id: cardId,
					lane: resolvedLane,
				}, { sessionId });
				finalSnap = moved.snapshot;
			} else {
				finalSnap = await this.bridge.callRpc<BoardSnapshot>("board.read", { board: spec, rows: 500 });
			}
			this.db.setCachedBoard(finalSnap, sessionId);
			this.notifyHubChanged();
			return { cardId, cardText: resolved.card.text, resolvedLane, finalSnap };
		});

		if (input.notify_to) {
			await this.sendMessage({
				from_pane: input.caller_pane ?? null,
				from_label: input.from_label ?? owner,
				to: input.notify_to,
				kind: "handoff",
				body: `Claimed board card "${result.cardText}" (${ownerTag}, lane:${result.resolvedLane}).`,
			}, sessionId);
		} else {
			await this.emitBoardEvent(sessionId,
				input.from_label ?? owner,
				`Claimed "${result.cardText}" -> ${result.resolvedLane} (${ownerTag})`,
				input.caller_pane,
			);
		}

		return {
			ok: true,
			card_id: result.cardId,
			owner,
			tag: ownerTag,
			lane: result.resolvedLane,
			snapshot: result.finalSnap,
		};
	}

	async manageBoardLane(input: {
		board?: string | number;
		caller_pane?: number | null;
		op: "add" | "rename" | "remove";
		title?: string;
		lane?: string;
		position?: number;
	}, sessionId: SessionId = this.resolveSession(input.caller_pane)): Promise<Record<string, unknown>> {
		const spec = this.resolveBoardSpec(input.board, input.caller_pane, sessionId);
		return this.boardQueue.run(String(spec), async () => {
			let res: Record<string, unknown>;
			switch (input.op) {
				case "add":
					if (!input.title) throw new Error("title is required for lane op=add");
					res = await this.bridge.callRpc("board.add_lane", {
						board: spec,
						title: input.title,
						position: input.position,
					}, { sessionId });
					break;
				case "rename":
					if (!input.lane || !input.title) throw new Error("lane and title are required for lane op=rename");
					res = await this.bridge.callRpc("board.rename_lane", {
						board: spec,
						lane: input.lane,
						title: input.title,
					}, { sessionId });
					break;
				case "remove":
					if (!input.lane) throw new Error("lane is required for lane op=remove");
					res = await this.bridge.callRpc("board.remove_lane", {
						board: spec,
						lane: input.lane,
					}, { sessionId });
					break;
			}
			if (res.snapshot) this.db.setCachedBoard(res.snapshot as BoardSnapshot);
			this.notifyHubChanged();
			return res;
		});
	}

	private async emitBoardEvent(sessionId: SessionId, fromLabel: string, summary: string, callerPane?: number | null): Promise<void> {
		const alive = this.db.listAgents({ aliveOnly: true, sessionId });
		if (alive.length === 0) return;
		await this.sendMessage({
			from_pane: callerPane ?? null,
			from_label: fromLabel,
			to: "@all",
			kind: "board_event",
			delivery: "inbox_only",
			body: summary,
		}, sessionId);
	}

	// ---- Native Whiteboard & Hub Canvas ----

	async whiteboard(input: {
		op: "open" | "read" | "edit";
		pane?: number | string;
		how?: string;
		focus?: boolean;
		query?: Record<string, unknown>;
		edits?: Array<Record<string, unknown>>;
	}, sessionId: SessionId = null): Promise<Record<string, unknown>> {
		switch (input.op) {
			case "open":
				return this.bridge.callRpc("whiteboard.open", {
					how: input.how ?? "beside",
					focus: input.focus ?? true,
				}, { sessionId });
			case "read":
				return this.bridge.callRpc(
					"whiteboard.read",
					{
						...(input.query ?? {}),
						pane: input.pane,
					},
					{ sessionId, pane: typeof input.pane === "number" ? input.pane : undefined },
				);
			case "edit":
				if (!Array.isArray(input.edits) || input.edits.length === 0) {
					throw new Error("edits array is required for whiteboard op=edit");
				}
				return this.bridge.callRpc(
					"whiteboard.edit",
					{
						pane: input.pane,
						edits: input.edits,
					},
					{ sessionId, pane: typeof input.pane === "number" ? input.pane : undefined },
				);
		}
	}

	async openDashboard(input: { how?: string; focus?: boolean } = {}, sessionId: SessionId = null): Promise<{ pane: number }> {
		return this.bridge.callRpc<{ pane: number }>("hub.open", {
			how: input.how ?? "glimpse",
			focus: input.focus ?? true,
		}, { sessionId });
	}
}
