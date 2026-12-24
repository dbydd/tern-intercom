import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { AgentPushHub } from "./agent-push.ts";
import { removeAttachment, resolveAttachment, type Attachment } from "./attachments.ts";
import { listAvatars, resetAllCustomAvatars, resetCustomAvatar, setCustomAvatar, type AvatarCatalog } from "./avatars.ts";
import { isSessionId } from "./types.ts";
import { BoardQueue, resolveCardInSnapshot } from "./board-queue.ts";
import { type WindowBridge, WindowBridgeError } from "./bridge.ts";
import { IntercomDb, makeId } from "./db.ts";
import { DeliveryScheduler } from "./scheduler.ts";
import { parsePost } from "./post.ts";
import { parseResourceRefs, parseSingleResourceRef, unescapeResourceRefs } from "./resources.ts";
import { ManagedTasks, type ManagedPlan, type TaskOptions, type TaskView } from "./managed-tasks.ts";
import type {
	AgentCompletionResult,
	AgentRecord,
	AgentState,
	AgentStatusView,
	AgentSyncRow,
	SessionId,
	BoardDiscoveryRow,
	BoardSnapshot,
	CarlyDeliveryRecord,
	CarlyRequestSource,
	DeliveryAckInfo,
	DeliveryMode,
	DeliveryRecord,
	DeliverySemanticState,
	HubSnapshot,
	InboxItem,
	IntercomSettings,
	MessageAckSummary,
	MessageDeliverySummaryStatus,
	MessageKind,
	RoomActivitySummary,
	UnreadThreadSummary,
	WindowEventPayload,
	WindowSyncPayload,
} from "./types.ts";

const EXTERNAL_MCP_PANE_BASE = 900_000_000_000;

function canonicalProjectDir(cwd: string | null | undefined): string {
	const raw = cwd?.trim();
	if (!raw) return resolve(".");
	const resolved = resolve(raw);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

function resolveSessionForProject(
	project: string,
	agents: Array<{ session_id: SessionId; cwd: string | null; alive: boolean }>,
): SessionId {
	const canonical = canonicalProjectDir(project);
	const matches = new Set<SessionId>();
	for (const a of agents) {
		if (!a.alive || !a.cwd) continue;
		if (canonicalProjectDir(a.cwd) === canonical) {
			matches.add(a.session_id);
		}
	}
	return matches.size === 1 ? ([...matches][0] ?? null) : null;
}

export function resolveAgentPresetCommand(agent?: string, command?: string): string | undefined {
	if (command && command.trim().length > 0) {
		const trimmedCmd = command.trim();
		if (/(?:^|[\s/:-])claude(?:\s|$)/i.test(trimmedCmd)) {
			throw new Error(
				"Claude models are disabled for engineering tasks per workspace rule; use omp, agy, codex, copilot, or pi-acp",
			);
		}
		return trimmedCmd;
	}
	if (!agent || agent.trim().length === 0) return undefined;
	switch (agent.trim().toLowerCase()) {
		case "omp":
			return "omp";
		case "agy":
		case "antigravity":
			return "tern acp agy";
		case "claude":
			throw new Error(
				"Claude models are disabled for engineering tasks per workspace rule; use omp, agy, codex, copilot, or pi-acp",
			);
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
	thread_id?: string;
	in_reply_to?: string;
	idempotency_key?: string;
	human?: boolean;
	meta?: Record<string, unknown>;
}

export interface SendDeliveryView {
	delivery_id: number | string;
	target_pane: number | null;
	target_alias: string | null;
	mode: string;
	status: string;
	delivery_state: DeliverySemanticState;
	attempts: number;
	pushed_at: number | null;
	acked_at: number | null;
	error: string | null;
	transport: string | null;
	receipt: string | null;
	resolved_waiters: number;
	ack: DeliveryAckInfo;
}

export interface SendMessageResult {
	task?: TaskView;
	message_id: string;
	thread_id: string;
	kind: MessageKind;
	to_target: string;
	delivery_status: MessageDeliverySummaryStatus;
	ack: MessageAckSummary;
	deduplicated?: boolean;
	deliveries: SendDeliveryView[];
}

export interface MessageStatusResult {
	message_id: string;
	thread_id: string;
	kind: MessageKind;
	to_target: string;
	created_at: number;
	delivery_status: MessageDeliverySummaryStatus;
	ack: MessageAckSummary;
	deliveries: SendDeliveryView[];
}

export interface WaitAgentResult extends AgentStatusView {
	timed_out: boolean;
	carly_task_id?: number;
	notify_carly_error?: string;
	output?: Record<string, unknown>;
}

function toDeliverySemanticState(status: DeliveryRecord["status"]): DeliverySemanticState {
	if (status === "failed") return "failed";
	if (status === "delivered" || status === "acked") return "delivered";
	return "accepted";
}

function toDeliveryAckInfo(delivery: DeliveryRecord, resolvedWaiters = 0): DeliveryAckInfo {
	const acked = delivery.status === "acked" || delivery.acked_at !== null;
	const state: DeliveryAckInfo["state"] =
		delivery.status === "failed"
			? "failed"
			: acked
				? "acked"
				: delivery.status === "delivered"
					? "delivered"
					: "pending";
	return {
		acked,
		acked_at: delivery.acked_at,
		state,
		transport: delivery.transport ?? (delivery.mode === "inbox_only" ? "inbox_only" : null),
		receipt: delivery.receipt,
		resolved_waiters: resolvedWaiters,
	};
}

function summarizeDeliveries(deliveries: SendDeliveryView[]): {
	delivery_status: MessageDeliverySummaryStatus;
	ack: MessageAckSummary;
} {
	let ackedCount = 0;
	let deliveredCount = 0;
	let acceptedCount = 0;
	let failedCount = 0;
	let latestAckedAt: number | null = null;

	const receipts = deliveries.map((d) => {
		if (d.delivery_state === "failed") failedCount++;
		else if (d.delivery_state === "delivered") deliveredCount++;
		else acceptedCount++;
		if (d.ack.acked) {
			ackedCount++;
			if (d.ack.acked_at !== null && (latestAckedAt === null || d.ack.acked_at > latestAckedAt)) {
				latestAckedAt = d.ack.acked_at;
			}
		}
		return {
			delivery_id: d.delivery_id,
			target_pane: d.target_pane,
			target_alias: d.target_alias,
			delivery_state: d.delivery_state,
			status: d.status as DeliveryRecord["status"],
			acked: d.ack.acked,
			acked_at: d.ack.acked_at,
			pushed_at: d.pushed_at,
			transport: d.transport,
			receipt: d.receipt,
			error: d.error,
		};
	});

	let deliveryStatus: MessageDeliverySummaryStatus;
	if (deliveries.length === 0) {
		deliveryStatus = "accepted";
	} else if (failedCount === deliveries.length) {
		deliveryStatus = "failed";
	} else if (deliveredCount === deliveries.length) {
		deliveryStatus = "delivered";
	} else if (acceptedCount === deliveries.length) {
		deliveryStatus = "accepted";
	} else {
		deliveryStatus = "partial";
	}

	const available = deliveries.some(
		(d) =>
			d.ack.acked ||
			d.delivery_state === "delivered" ||
			d.delivery_state === "failed" ||
			d.transport !== null ||
			d.receipt !== null,
	);

	return {
		delivery_status: deliveryStatus,
		ack: {
			available,
			acked: deliveries.length > 0 && ackedCount === deliveries.length,
			acked_count: ackedCount,
			delivered_count: deliveredCount,
			accepted_count: acceptedCount,
			failed_count: failedCount,
			acked_at: latestAckedAt,
			receipts,
		},
	};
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
	notify_carly?: string;
	wait?: boolean;
	timeout_ms?: number;
	return_on_waiting_input?: boolean;
	include_output?: boolean;
}

interface AgentCompletionRecord {
	pane: number;
	session_id: SessionId;
	run_seq: number;
	completed: boolean;
	result: AgentCompletionResult | null;
	last_message: string | null;
	delivery_error: string | null;
	finished_at: number | null;
	updated_at: number;
}

interface AgentWaiter {
	pane: number;
	sessionId: SessionId;
	returnOnWaitingInput: boolean;
	resolve: (status: AgentCompletionRecord | null) => void;
	timer: Timer;
}

export class IntercomService {
	readonly db: IntercomDb;
	readonly bridge: WindowBridge;
	readonly agentPush: AgentPushHub;
	readonly scheduler: DeliveryScheduler;
	readonly tasks: ManagedTasks;
	readonly boardQueue: BoardQueue;
	private readonly loadingBoards = new Set<SessionId>();
	private readonly mcpEventListeners = new Set<(event: IntercomMcpEvent) => void>();
	private externalSeq = 1;
	private readonly agentCompletions = new Map<number, AgentCompletionRecord>();
	private readonly earlyAgentFinishes = new Map<
		number,
		{ result: AgentCompletionResult; last_message: string | null; finished_at: number }
	>();
	private readonly agentWaiters = new Map<string, AgentWaiter>();
	private readonly idleGraceTimers = new Map<number, Timer>();
	private agentWaiterSeq = 0;

	private readonly dataDir?: string;
	private readonly pluginDir?: string;

	constructor(
		db: IntercomDb,
		bridge: WindowBridge,
		opts: {
			inFlightTtlMs?: number;
			retryDelayMs?: number;
			maxRetryDelayMs?: number;
			agentPushTimeoutMs?: number;
			taskReapTtlMs?: number;
			taskReapMaxRetained?: number;
			dataDir?: string;
			pluginDir?: string;
		} = {},
	) {
		this.dataDir = opts.dataDir;
		this.pluginDir = opts.pluginDir;
		this.db = db;
		this.bridge = bridge;
		this.agentPush = new AgentPushHub();
		this.boardQueue = new BoardQueue();
		this.tasks = new ManagedTasks(this, opts);
		this.scheduler = new DeliveryScheduler(db, bridge, () => this.notifyHubChanged(), {
			...opts,
			agentPush: this.agentPush,
		});
	}

	destroy(): void {
		for (const timer of this.idleGraceTimers.values()) clearTimeout(timer);
		this.idleGraceTimers.clear();
		for (const [id, waiter] of this.agentWaiters) {
			clearTimeout(waiter.timer);
			this.agentWaiters.delete(id);
			waiter.resolve(null);
		}
		this.earlyAgentFinishes.clear();
		this.agentPush.destroy();
		this.tasks.destroy();
		this.scheduler.destroy();
		this.bridge.destroy();
		this.db.close();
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
		const used = new Set(liveAgents.map((a) => a.pane));
		let pane = opts.pane;
		if (pane === undefined) {
			while (true) {
				const candidate = EXTERNAL_MCP_PANE_BASE + this.externalSeq++;
				if (!used.has(candidate)) {
					pane = candidate;
					break;
				}
			}
		}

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
		this.notifyHubChanged();
		return record;
	}

	async unregisterExternalAgent(pane: number): Promise<void> {
		this.db.markExternalAgentOffline(pane);
		this.scheduler.cancel({ pane });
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
		this.bridge.scheduleHubBroadcast(id => this.getHubSnapshot(id));
	}

	getHubSnapshot(sessionId: SessionId = null): HubSnapshot {
		const snap = this.db.buildHubSnapshot(sessionId);
		if (this.dataDir || this.pluginDir) {
			const catalog = listAvatars(this.dataDir, this.pluginDir);
			snap.avatars = catalog.avatars;
			if (catalog.custom_dir) {
				snap.avatars_dir = catalog.custom_dir;
			}
		}
		return snap;
	}

	listAvatars(): AvatarCatalog {
		return listAvatars(this.dataDir, this.pluginDir);
	}

	async setAvatar(key: string, path?: string) {
		if (!this.dataDir) {
			throw new Error("Companion data directory is not configured");
		}
		const avatar = await setCustomAvatar(this.dataDir, key, path);
		this.notifyHubChanged();
		return { avatar, ...this.listAvatars() };
	}

	resetAvatar(opts: { key?: string; all?: boolean }) {
		if (!this.dataDir) {
			throw new Error("Companion data directory is not configured");
		}
		if (opts.all) {
			const res = resetAllCustomAvatars(this.dataDir);
			this.notifyHubChanged();
			return { removed: res.removed, ...this.listAvatars() };
		}
		if (!opts.key || !opts.key.trim()) {
			throw new Error("key or all=true is required");
		}
		const res = resetCustomAvatar(this.dataDir, opts.key);
		this.notifyHubChanged();
		return { key: res.key, removed: res.removed ? 1 : 0, ...this.listAvatars() };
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

	private clearIdleGrace(pane: number): void {
		const timer = this.idleGraceTimers.get(pane);
		if (timer) {
			clearTimeout(timer);
			this.idleGraceTimers.delete(pane);
		}
	}

	private markAgentWorking(pane: number, sessionId: SessionId, now = Date.now()): void {
		this.clearIdleGrace(pane);
		this.earlyAgentFinishes.delete(pane);
		const prev = this.agentCompletions.get(pane);
		this.agentCompletions.set(pane, {
			pane,
			session_id: sessionId,
			run_seq: (prev?.run_seq ?? 0) + 1,
			completed: false,
			result: null,
			last_message: prev?.last_message ?? null,
			delivery_error: null,
			finished_at: null,
			updated_at: now,
		});
	}

	private recordAgentCompletion(
		pane: number,
		sessionId: SessionId,
		result: AgentCompletionResult,
		opts: { last_message?: string | null; delivery_error?: string | null; finished_at?: number } = {},
	): AgentCompletionRecord {
		this.clearIdleGrace(pane);
		const now = opts.finished_at ?? Date.now();
		const prev = this.agentCompletions.get(pane);
		const dbAgent = this.db.getAgent(pane);
		const record: AgentCompletionRecord = {
			pane,
			session_id: sessionId,
			run_seq: prev?.run_seq ?? 1,
			completed: true,
			result,
			last_message:
				opts.last_message !== undefined
					? opts.last_message
					: dbAgent?.last_message ?? prev?.last_message ?? null,
			delivery_error:
				opts.delivery_error !== undefined
					? opts.delivery_error
					: dbAgent?.delivery_error ?? prev?.delivery_error ?? null,
			finished_at: now,
			updated_at: now,
		};
		this.agentCompletions.set(pane, record);
		this.resolveAgentWaiters(record);
		return record;
	}

	private resolveAgentWaiters(record: AgentCompletionRecord, onlyWaitingInput = false): void {
		for (const [id, waiter] of this.agentWaiters) {
			if (waiter.pane !== record.pane) continue;
			if (waiter.sessionId !== record.session_id) continue;
			if (onlyWaitingInput && !waiter.returnOnWaitingInput) continue;
			clearTimeout(waiter.timer);
			this.agentWaiters.delete(id);
			waiter.resolve(record);
		}
	}

	private scheduleIdleCompletionGrace(pane: number, sessionId: SessionId, lastMessage?: string | null): void {
		this.clearIdleGrace(pane);
		const timer = setTimeout(() => {
			this.idleGraceTimers.delete(pane);
			const agent = this.db.getAgent(pane);
			const tracked = this.agentCompletions.get(pane);
			if (tracked?.completed) return;
			if (agent && agent.state === "working") return;
			this.recordAgentCompletion(pane, sessionId, agent?.delivery_error ? "failed" : "done", {
				last_message: lastMessage ?? agent?.last_message ?? null,
				delivery_error: agent?.delivery_error ?? null,
			});
		}, 50);
		this.idleGraceTimers.set(pane, timer);
	}

	private buildAgentStatusView(agent: AgentRecord): AgentStatusView {
		const tracked = this.agentCompletions.get(agent.pane);
		const hasDeliveryErr = typeof agent.delivery_error === "string" && agent.delivery_error.trim().length > 0;
		let completed = false;
		let result: AgentCompletionResult | null = null;
		let finishedAt: number | null = null;

		if (tracked && tracked.session_id === agent.session_id) {
			completed = tracked.completed;
			result = tracked.result;
			finishedAt = tracked.finished_at;
		}
		if (!completed) {
			if (!agent.alive || agent.state === "exited") {
				completed = true;
				result = result ?? "exited";
				finishedAt = finishedAt ?? agent.updated_at;
			} else if (hasDeliveryErr) {
				completed = true;
				result = "failed";
				finishedAt = finishedAt ?? agent.updated_at;
			} else if (agent.state === "idle") {
				completed = true;
				result = "done";
				finishedAt = finishedAt ?? agent.updated_at;
			}
		}
		return {
			pane: agent.pane,
			alias: agent.alias,
			role: agent.role,
			state: agent.state,
			alive: agent.alive,
			parked: agent.parked,
			parent_pane: agent.parent_pane,
			completed,
			result,
			last_message: agent.last_message ?? tracked?.last_message ?? null,
			delivery_error: agent.delivery_error ?? tracked?.delivery_error ?? null,
			finished_at: finishedAt,
			updated_at: Math.max(agent.updated_at, tracked?.updated_at ?? 0),
		};
	}

	private syncAgents(windowId: string, rows: AgentSyncRow[]): void {
		for (const pane of this.db.syncWindowAgents(windowId, rows)) {
			this.scheduler.cancel({ pane });
			this.tasks.stop(pane, "Pane moved to another session");
		}
		for (const row of rows) {
			if (row.delivery_error || row.state === "exited") this.tasks.stop(row.pane, row.delivery_error || "exited");
			const tracked = this.agentCompletions.get(row.pane);
			if (tracked && !tracked.completed) {
				const sessionId = row.session ?? tracked.session_id;
				if (row.state === "exited") {
					this.recordAgentCompletion(row.pane, sessionId, "exited", {
						last_message: row.last_message ?? null,
						delivery_error: row.delivery_error ?? null,
					});
				} else if (row.delivery_error) {
					this.recordAgentCompletion(row.pane, sessionId, "failed", {
						last_message: row.last_message ?? null,
						delivery_error: row.delivery_error,
					});
				} else if (row.state === "idle") {
					this.recordAgentCompletion(row.pane, sessionId, "done", {
						last_message: row.last_message ?? null,
					});
				}
			}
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
		if (Array.isArray(payload.sessions)) {
			for (const s of payload.sessions) {
				if (isSessionId(s.id) && typeof s.name === "string") {
					this.db.setSessionName(s.id, s.name);
				}
			}
		}
		if (sessionId !== null && typeof payload.session_name === "string" && payload.session_name.trim()) {
			this.db.setSessionName(sessionId, payload.session_name);
		}
		if (Array.isArray(payload.resources)) {
			this.db.setCachedResources(payload.resources, sessionId);
		}
		void this.scheduler.flushCarly(sessionId);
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
				if (ev.type === "agent_finished") {
					this.tasks.recordEarlyFinish(pane, p);
					const rawRes = typeof p.result === "string" ? p.result : "failed";
					const earlyRes: AgentCompletionResult =
						rawRes === "done" || rawRes === "failed" || rawRes === "exited" || rawRes === "closed"
							? rawRes
							: "failed";
					this.earlyAgentFinishes.set(pane, {
						result: earlyRes,
						last_message: typeof p.last_message === "string" ? p.last_message : null,
						finished_at: Date.now(),
					});
				}
				return;
			}
		}

		switch (ev.type) {
			case "session_ended": {
				if (session === undefined) throw new Error("Missing ended session id");
				for (const [id, waiter] of this.agentWaiters) {
					if (waiter.sessionId !== session) continue;
					clearTimeout(waiter.timer);
					this.agentWaiters.delete(id);
					const rec = this.recordAgentCompletion(waiter.pane, session, "session_ended");
					waiter.resolve(rec);
				}
				this.tasks.endSession(session);
				this.db.endSession(session);
				this.scheduler.cancel({ sessionId: session });
				this.bridge.endSession(session);
				this.notifyHubChanged();
				break;
			}
			case "focus": {
				this.bridge.noteWindowActivity(ev.conn_id, { pane, current, session: session ?? current, activeAt: ev.at ?? Date.now() });
				if (current !== undefined) void this.scheduler.flushCarly(current);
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
					const existing = this.db.getAgent(pane);
					this.bridge.noteWindowActivity(ev.conn_id, { removedPane: pane });
					this.db.markPaneClosed(pane);
					const prevComp = this.agentCompletions.get(pane);
					if (!prevComp?.completed) {
						this.recordAgentCompletion(pane, existing?.session_id ?? session ?? null, "closed", {
							last_message: existing?.last_message ?? null,
						});
					}
					this.tasks.stop(pane, "closed");
					await this.scheduler.onAgentStateChanged(pane, "exited");
					this.notifyHubChanged();
				}
				break;
			}
			case "agent_state": {
				if (pane !== undefined && typeof p.new === "string") {
					const newState = p.new as AgentState;
					const oldState = typeof p.old === "string" ? p.old : undefined;
					this.bridge.noteWindowActivity(ev.conn_id, { pane });
					const updated = this.db.updateAgentState(pane, newState, {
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
					const effectiveSession = updated.session_id;
					if (newState === "working") {
						this.markAgentWorking(pane, effectiveSession);
					} else if (newState === "exited") {
						const prevComp = this.agentCompletions.get(pane);
						this.recordAgentCompletion(pane, effectiveSession, prevComp?.completed && prevComp.result ? prevComp.result : "exited", {
							last_message: updated.last_message,
							delivery_error: updated.delivery_error,
						});
					} else if (typeof p.delivery_error === "string" && p.delivery_error) {
						this.recordAgentCompletion(pane, effectiveSession, "failed", {
							last_message: updated.last_message,
							delivery_error: p.delivery_error,
						});
					} else if (newState === "waiting_input") {
						const waitingRec: AgentCompletionRecord = {
							pane,
							session_id: effectiveSession,
							run_seq: this.agentCompletions.get(pane)?.run_seq ?? 1,
							completed: false,
							result: "waiting_input",
							last_message: updated.last_message,
							delivery_error: updated.delivery_error,
							finished_at: null,
							updated_at: Date.now(),
						};
						this.resolveAgentWaiters(waitingRec, true);
					} else if (newState === "idle") {
						const tracked = this.agentCompletions.get(pane);
						if ((tracked && !tracked.completed) || oldState === "working") {
							this.scheduleIdleCompletionGrace(pane, effectiveSession, updated.last_message);
						}
					}
					if (newState === "exited") this.tasks.stop(pane, "exited");
					else if (typeof p.delivery_error === "string" && p.delivery_error) this.tasks.stop(pane, p.delivery_error);
					else if (newState === "working" || newState === "waiting_input") this.tasks.adopt(pane);
					await this.scheduler.onAgentStateChanged(pane, newState);
					this.notifyHubChanged();
				}
				break;
			}
			case "agent_finished": {
				if (pane !== undefined) {
					const rawResult = typeof p.result === "string" ? p.result : "failed";
					const result: AgentCompletionResult =
						rawResult === "done" || rawResult === "failed" || rawResult === "exited" || rawResult === "closed"
							? rawResult
							: "failed";
					const nextState: AgentState = result === "exited" || result === "closed" ? "exited" : "idle";
					const finished = this.db.updateAgentState(pane, nextState, {
						window_id: windowId, session_id: session,
						last_message: typeof p.last_message === "string" ? p.last_message : undefined,
						alive: nextState !== "exited",
					});
					this.recordAgentCompletion(pane, finished.session_id, result, {
						last_message: finished.last_message,
						delivery_error: finished.delivery_error,
					});
					await Promise.all([
						this.tasks.finish(pane, finished.session_id, rawResult, finished.last_message),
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
		const notifyCarly = typeof input.notify_carly === "string" && input.notify_carly.trim() ? input.notify_carly.trim() : undefined;
		const res = await this.bridge.callRpc<{
			pane: number;
			parked: boolean;
			park_error?: string;
			session_id?: number;
			restore_error?: string;
			carly_task_id?: number;
			notify_carly_error?: string;
		}>("agents.start", {
			prompt: input.prompt,
			cwd: input.cwd,
			command,
			how: input.how,
			parked: wantPark,
			...(notifyCarly ? { notify_carly: notifyCarly } : {}),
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
		const early = this.earlyAgentFinishes.get(pane);
		this.earlyAgentFinishes.delete(pane);
		this.db.updateAgentState(pane, "working", {
			window_id: conn.windowId, session_id: sessionId, cwd: input.cwd, command, alive: true,
		});
		this.db.setPlacement(pane, parked);
		this.db.registerAgent(pane, { parent_pane, alias: alias ?? undefined, role: input.role });
		if (parent_pane != null) this.tasks.adopt(parent_pane);
		this.db.initAgentActivityBaseline(pane, sessionId);
		this.markAgentWorking(pane, sessionId);
		if (early) {
			const nextState: AgentState = early.result === "exited" || early.result === "closed" ? "exited" : "idle";
			this.db.updateAgentState(pane, nextState, {
				last_message: early.last_message ?? undefined,
				alive: nextState !== "exited",
			});
			this.recordAgentCompletion(pane, sessionId, early.result, {
				last_message: early.last_message,
				finished_at: early.finished_at,
			});
		}
		this.notifyHubChanged();
		const park_error = wantPark && !parked ? res.park_error ?? "Window did not confirm parking" : undefined;
		const baseResult = {
			pane,
			session_id: sessionId,
			parent_pane,
			parked,
			park_error,
			restore_error: res.restore_error,
			alias,
			command: command ?? null,
			...(typeof res.carly_task_id === "number" ? { carly_task_id: res.carly_task_id } : {}),
			...(typeof res.notify_carly_error === "string" ? { notify_carly_error: res.notify_carly_error } : {}),
		};
		if (input.wait === true) {
			const waited = await this.waitAgent(
				{
					target: pane,
					timeout_ms: input.timeout_ms,
					return_on_waiting_input: input.return_on_waiting_input,
					include_output: input.include_output,
				},
				sessionId,
			);
			return {
				...baseResult,
				state: waited.state,
				alive: waited.alive,
				completed: waited.completed,
				timed_out: waited.timed_out,
				result: waited.result,
				last_message: waited.last_message,
				delivery_error: waited.delivery_error,
				finished_at: waited.finished_at,
				...(waited.output ? { output: waited.output } : {}),
			};
		}
		return baseResult;
	}

	async getAgentStatus(
		input: { target: number | string; refresh?: boolean },
		sessionId: SessionId = null,
	): Promise<AgentStatusView> {
		if (input.refresh) {
			await this.listAgents({ refresh: true, aliveOnly: false }, sessionId);
		}
		const agent = this.db.resolveAgent(input.target, sessionId);
		if (!agent) {
			throw new Error(`Unknown agent "${input.target}" in this session`);
		}
		return this.buildAgentStatusView(agent);
	}

	async waitAgent(
		input: {
			target: number | string;
			timeout_ms?: number;
			return_on_waiting_input?: boolean;
			include_output?: boolean;
			notify_carly?: string;
		},
		sessionId: SessionId = null,
	): Promise<WaitAgentResult> {
		const initialAgent = this.db.resolveAgent(input.target, sessionId);
		if (!initialAgent) {
			throw new Error(`Unknown agent "${input.target}" in this session`);
		}
		const pane = initialAgent.pane;
		const returnOnWaitingInput = input.return_on_waiting_input === true;

		const attachOutput = async (view: WaitAgentResult): Promise<WaitAgentResult> => {
			if (input.include_output && view.alive) {
				try {
					view.output = await this.readAgent({ target: pane }, sessionId);
				} catch {
					// Output capture is best-effort after completion.
				}
			}
			return view;
		};

		const initialStatus = this.buildAgentStatusView(initialAgent);
		if (initialStatus.completed) {
			return attachOutput({ ...initialStatus, timed_out: false });
		}
		if (returnOnWaitingInput && initialStatus.state === "waiting_input") {
			return attachOutput({ ...initialStatus, result: "waiting_input", timed_out: false });
		}

		const rawTimeout = input.timeout_ms ?? 30_000;
		const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(50, Math.min(300_000, Math.floor(rawTimeout))) : 30_000;
		const waiterId = `agent_wait_${++this.agentWaiterSeq}`;
		const { promise, resolve } = Promise.withResolvers<AgentCompletionRecord | null>();
		const timer = setTimeout(() => {
			this.agentWaiters.delete(waiterId);
			resolve(null);
		}, timeoutMs);
		this.agentWaiters.set(waiterId, {
			pane,
			sessionId,
			returnOnWaitingInput,
			resolve,
			timer,
		});

		const eventRecord = await promise;
		const freshAgent = this.db.getAgent(pane) ?? initialAgent;
		const freshStatus = this.buildAgentStatusView(freshAgent);

		if (eventRecord === null) {
			const timedOutResult: WaitAgentResult = {
				...freshStatus,
				completed: freshStatus.completed,
				timed_out: !freshStatus.completed,
			};
			if (timedOutResult.timed_out && typeof input.notify_carly === "string" && input.notify_carly.trim()) {
				try {
					const watchRes = await this.bridge.callRpc<{ carly_task_id?: number }>(
						"agents.watch_carly",
						{ pane, message: input.notify_carly.trim() },
						{ pane, sessionId, timeoutMs: 10_000 },
					);
					if (typeof watchRes.carly_task_id === "number") {
						timedOutResult.carly_task_id = watchRes.carly_task_id;
					}
				} catch (err) {
					timedOutResult.notify_carly_error = err instanceof Error ? err.message : String(err);
				}
			}
			return timedOutResult;
		}

		const finalView: WaitAgentResult = {
			...freshStatus,
			completed: eventRecord.completed,
			result: eventRecord.result ?? freshStatus.result,
			last_message: eventRecord.last_message ?? freshStatus.last_message,
			delivery_error: eventRecord.delivery_error ?? freshStatus.delivery_error,
			finished_at: eventRecord.finished_at ?? freshStatus.finished_at,
			timed_out: false,
		};
		return attachOutput(finalView);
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
		if (agent.origin === "mcp_external") {
			if (input.action === "stop") {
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
			const prevComp = this.agentCompletions.get(pane);
			if (!prevComp?.completed) {
				this.recordAgentCompletion(pane, sessionId, "closed", { last_message: agent.last_message });
			}
			this.notifyHubChanged();
		}
		return { ok: true, pane, action };
	}

	// ---- Messaging ----

	private buildDeliveryView(delivery: DeliveryRecord, resolvedWaiters = 0): SendDeliveryView {
		const target = this.db.getAgent(delivery.target_pane);
		return {
			delivery_id: delivery.id,
			target_pane: delivery.target_pane,
			target_alias: target?.alias ?? null,
			mode: delivery.mode,
			status: delivery.status,
			delivery_state: toDeliverySemanticState(delivery.status),
			attempts: delivery.attempts,
			pushed_at: delivery.pushed_at,
			acked_at: delivery.acked_at,
			error: delivery.last_error,
			transport: delivery.transport ?? (delivery.mode === "inbox_only" ? "inbox_only" : null),
			receipt: delivery.receipt,
			resolved_waiters: resolvedWaiters,
			ack: toDeliveryAckInfo(delivery, resolvedWaiters),
		};
	}

	private buildCarlyDeliveryView(delivery: CarlyDeliveryRecord): SendDeliveryView {
		const acked = delivery.acked_at !== null;
		const status = acked ? "acked" : delivery.pushed_at !== null ? "delivered" : "queued";
		const transport = delivery.pushed_at !== null ? "carly.ask" : null;
		const receipt = delivery.pushed_at !== null ? "queued_in_window" : null;
		return {
			delivery_id: `carly:${delivery.message_id}`, target_pane: null, target_alias: "carly",
			mode: delivery.mode, status, delivery_state: toDeliverySemanticState(status),
			attempts: delivery.attempts,
			pushed_at: delivery.pushed_at, acked_at: delivery.acked_at, error: delivery.last_error,
			transport, receipt, resolved_waiters: 0,
			ack: { acked, acked_at: delivery.acked_at, state: acked ? "acked" : status === "delivered" ? "delivered" : "pending",
				transport, receipt, resolved_waiters: 0 },
		};
	}

	getMessageStatus(messageId: string, requested?: SessionId): MessageStatusResult {
		const sessionId = requested ?? null;
		const trimmed = messageId?.trim();
		if (!trimmed) throw new Error("message_id is required");
		const msg = this.db.getMessage(trimmed, sessionId);
		if (!msg) throw new Error(`Unknown message "${trimmed}" in this session`);
		const deliveries = this.db.listDeliveriesForMessage(msg.id).map((d) => this.buildDeliveryView(d, 0));
		const carly = this.db.getCarlyDelivery(msg.id, sessionId);
		if (carly) deliveries.push(this.buildCarlyDeliveryView(carly));
		const summary = summarizeDeliveries(deliveries);
		return {
			message_id: msg.id,
			thread_id: msg.thread_id,
			kind: msg.kind,
			to_target: msg.to_target,
			created_at: msg.created_at,
			delivery_status: summary.delivery_status,
			ack: summary.ack,
			deliveries,
		};
	}

	async replyAsCarly(messageId: string, body: string, sessionId: SessionId): Promise<SendMessageResult> {
		const request = this.db.getMessage(messageId, sessionId);
		const delivery = this.db.getCarlyDelivery(messageId, sessionId);
		if (!request || !delivery) throw new Error("Unknown Carly request in this session");
		if (delivery.reply_message_id) return { ...this.getMessageStatus(delivery.reply_message_id, sessionId), deduplicated: true };
		const sender = request.from_pane === null ? null : this.db.getAgent(request.from_pane);
		const canDeliver = sender?.alive && sender.state !== "exited" && sender.session_id === sessionId;
		return this.sendMessage({
			to: canDeliver ? sender.pane : "@note",
			body, kind: "reply", thread_id: request.thread_id, in_reply_to: request.id,
		}, sessionId, "carly", request.id);
	}

	async sendMessage(
		input: SendMessageInput, requested?: SessionId,
		source?: CarlyRequestSource | "carly", carlyReplyTo?: string,
	): Promise<SendMessageResult> {
		const sessionId = this.resolveSession(input.from_pane, requested);
		const idempotencyKey =
			typeof input.idempotency_key === "string" && input.idempotency_key.trim().length > 0
				? input.idempotency_key.trim()
				: undefined;
		if (idempotencyKey) {
			const existingId = this.db.getIdempotentMessageId(sessionId, idempotencyKey);
			if (existingId) {
				const existing = this.db.getMessage(existingId, sessionId);
				if (existing) {
					const status = this.getMessageStatus(existingId, sessionId);
					return {
						message_id: status.message_id,
						thread_id: status.thread_id,
						kind: status.kind,
						to_target: status.to_target,
						delivery_status: status.delivery_status,
						ack: status.ack,
						deduplicated: true,
						deliveries: status.deliveries,
					};
				}
			}
		}
		let body = input.body?.trim() ?? "";
		let plan: ManagedPlan | undefined;
		const replyTo = input.in_reply_to ? this.db.getMessage(input.in_reply_to, sessionId) : null;
		if (source === "carly" && !carlyReplyTo && replyTo && this.db.getCarlyDelivery(replyTo.id, sessionId)) {
			throw new Error("Use Carly reply to answer the original requester");
		}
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
			} else if (first.carly) {
				input = { ...input, targets: first.targets === "@all" ? ["@all", "@carly"] : [...first.targets, "@carly"] };
			} else if (first.targets === "@all") {
				input = { ...input, to: "@all" };
			} else if (first.targets.length) {
				input = { ...input, targets: first.targets };
			} else {
				input = { ...input, to: replyTo?.meta.carly_sender === true ? "@carly" : replyTo?.from_pane ?? "@note" };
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

		// Determine sender label.
		const senderAgent = input.from_pane ? this.db.getAgent(input.from_pane) : null;
		const fromLabel = source === "carly" ? "carly" :
			input.from_label?.trim() || senderAgent?.alias ||
			(input.from_pane ? `pane:${input.from_pane}` : input.human ? "human" : "system");
		let toCarly = false;
		let targets: AgentRecord[];
		let toRaw: string;
		if (input.targets !== undefined) {
			if (input.to != null || !Array.isArray(input.targets) || !input.targets.length) {
				throw new Error("Specify either to or a nonempty targets array");
			}
			// Resolve every addressee before writing the message or advancing its thread.
			const byPane = new Map<number, AgentRecord>();
			toCarly = input.targets.includes("@carly");
			const broadcast = toCarly && input.targets.includes("@all");
			if (broadcast) {
				for (const agent of this.db.listAgents({ aliveOnly: true, sessionId })) {
					if (agent.pane !== input.from_pane) byPane.set(agent.pane, agent);
				}
			}
			for (const address of input.targets) {
				if (address === "@carly" || (broadcast && address === "@all")) continue;
				const agent = typeof address === "number" ? this.db.getAgent(address)
					: typeof address === "string" && address !== "@all" ? this.db.getAgentByAlias(address.trim(), sessionId) : null;
				if (!agent?.alive || agent.session_id !== sessionId || agent.state === "exited") throw new Error("Unknown or offline recipient: " + address);
				byPane.set(agent.pane, agent);
			}
			targets = [...byPane.values()];
			const labels = broadcast ? ["@all"] : targets.map(a => a.alias || String(a.pane));
			if (toCarly) labels.push("@carly");
			toRaw = labels.join(", ");
		} else {
			if (typeof input.to !== "number" && typeof input.to !== "string") throw new Error("to is required");
			toRaw = String(input.to).trim();
			if (!toRaw) throw new Error("to is required");
			if (toRaw === "@note" || toRaw === "@carly") {
				toCarly = toRaw === "@carly";
				targets = [];
			} else if (toRaw === "@all" || toRaw === "all" || toRaw === "*") {
				targets = this.db.listAgents({ aliveOnly: true, sessionId }).filter(a => a.pane !== input.from_pane);
			} else {
				const resolved = this.db.resolveAgent(input.to, sessionId);
				if (!resolved?.alive || resolved.state === "exited") throw new Error("Unknown or offline recipient: " + toRaw);
				targets = [resolved];
			}
		}
		if (toCarly && source === "carly") throw new Error("Carly cannot send to herself");
		if (carlyReplyTo && toRaw === "@note") toRaw = replyTo?.from_label || "human";
		const kind: MessageKind = input.kind ?? (toRaw === "@note" ? "fyi" : input.in_reply_to ? "reply" : "request");
		const carlyMode: DeliveryMode = "push_now";
		const carlySource = senderAgent
			? senderAgent.origin === "mcp_external" ? "external" : "agent"
			: source === "chat" ? "chat" : "external";
		// Resolve or create thread.
		const replyThread = replyTo?.thread_id;
		if (input.in_reply_to && (!replyThread || (input.thread_id && input.thread_id.trim() !== replyThread))) {
			throw new Error("Reply must refer to a message in the same session and thread");
		}
		const threadId = input.thread_id?.trim() || replyThread || makeId("thr");
		const meta = { ...input.meta };
		delete meta.carly_sender;
		const resourceRefs = body.includes("#")
			? parseResourceRefs(body, this.db.getCachedResources(sessionId), this.db.getCachedBoard(sessionId))
			: [];
		body = unescapeResourceRefs(body);
		if (source === "carly") meta.carly_sender = true;
		if (attachments) meta.attachments = attachments;
		if (resourceRefs.length > 0) meta.resources = resourceRefs;
		if (plan) meta.managed_task = { count: plan.stages.length - 1, result: plan.result };
		const msg = this.db.sqlite.transaction(() => {
			this.db.ensureThread(threadId, body.slice(0, 80), Date.now(), sessionId);
			const message = this.db.createMessage({
				thread_id: threadId, in_reply_to: input.in_reply_to ?? null,
				from_pane: input.from_pane ?? null, from_label: fromLabel,
				to_target: toRaw, kind, body, meta,
			});
			if (toCarly) this.db.createCarlyDelivery(message.id, carlyMode, carlySource);
			if (carlyReplyTo) this.db.recordCarlyReply(carlyReplyTo, message);
			if (idempotencyKey) this.db.recordIdempotencyKey(sessionId, idempotencyKey, message.id, message.created_at);
			return message;
		})();
		if (input.from_pane && input.in_reply_to) {
			this.db.consumeQueuedDeliveries(input.from_pane, [input.in_reply_to], sessionId);
		}

		const deliveriesOut: SendDeliveryView[] = [];

		for (const target of targets) {
			const resolvedMode = this.scheduler.resolveDeliveryMode(kind, { threadId, target });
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
			if (resolvedWaiters > 0) {
				this.db.markDeliveriesStatus([delivery.id], "delivered", {
					error: null,
					transport: "waiter",
					receipt: "waiter_resolved",
				});
			}

			const currentDelivery = this.db.getDelivery(delivery.id) ?? delivery;
			deliveriesOut.push(this.buildDeliveryView(currentDelivery, resolvedWaiters));
		}

		this.emitMcpEvent({ type: "history_updated", sessionId, threadId, messageId: msg.id });
		this.notifyHubChanged();

		// Targets are unique. A slow pane must not delay the other recipients.
		const pushes: Promise<number>[] = [];
		for (const d of deliveriesOut) {
			if (d.target_pane !== null && d.status === "queued" && d.mode !== "inbox_only") {
				pushes.push(this.scheduler.flushPane(d.target_pane, { sessionId }));
			}
		}
		if (toCarly) pushes.push(this.scheduler.flushCarly(sessionId));
		if (pushes.length) await Promise.all(pushes);

		// Report the status after the initial dispatch.
		for (let i = 0; i < deliveriesOut.length; i++) {
			const prev = deliveriesOut[i]!;
			const fresh = typeof prev.delivery_id === "number" ? this.db.getDelivery(prev.delivery_id) : null;
			if (fresh) {
				deliveriesOut[i] = this.buildDeliveryView(fresh, prev.resolved_waiters);
			}
		}

		const carly = toCarly ? this.db.getCarlyDelivery(msg.id, sessionId) : null;
		if (carly) deliveriesOut.push(this.buildCarlyDeliveryView(carly));
		const summary = summarizeDeliveries(deliveriesOut);
		return {
			message_id: msg.id,
			thread_id: threadId,
			kind,
			to_target: toRaw,
			delivery_status: summary.delivery_status,
			ack: summary.ack,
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
		op?: "move" | "check" | "edit" | "close" | "remove" | "update";
		card?: string;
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
	}, sessionId: SessionId = this.resolveSession(input.caller_pane)): Promise<{
		ok: boolean;
		card_id: string;
		lane?: string;
		done?: boolean;
		closed?: boolean;
		already_closed?: boolean;
		already_in_lane?: boolean;
		changed?: boolean;
		snapshot: BoardSnapshot;
	}> {
		const spec = this.resolveBoardSpec(input.board, input.caller_pane, sessionId);
		return this.boardQueue.run(String(spec), async () => {
			const fresh = await this.bridge.callRpc<BoardSnapshot>(
				"board.read",
				{ board: spec, rows: 500 },
				{ sessionId, timeoutMs: 10_000 },
			);
			const resolved = resolveCardInSnapshot(fresh, {
				card: input.card,
				card_id: input.card_id,
				card_match: input.card_match,
			});
			const cardId = resolved.card.id;
			const op = input.op ?? "update";
			const findLane = (target: string) =>
				fresh.lanes.find((l) => l.title === target || l.id === target);

			let finalSnap: BoardSnapshot = fresh;
			let changed = false;
			let alreadyClosed = false;
			let alreadyInLane = false;

			switch (op) {
				case "move": {
					if (!input.lane?.trim()) throw new Error("lane is required for op=move");
					const targetLane = input.lane.trim();
					const matchedLane = findLane(targetLane);
					if (!matchedLane) {
						throw new Error(`Lane "${targetLane}" not found in board "${fresh.path}".`);
					}
					const sameLane = resolved.laneId === matchedLane.id || resolved.laneTitle === matchedLane.title;
					if (sameLane && input.position === undefined) {
						alreadyInLane = true;
					} else {
						const rpcRes = await this.bridge.callRpc<{ snapshot: BoardSnapshot }>("board.move", {
							board: spec,
							card_id: cardId,
							lane: targetLane,
							position: input.position,
						}, { sessionId });
						if (rpcRes.snapshot) finalSnap = rpcRes.snapshot;
						changed = true;
					}
					break;
				}
				case "check": {
					if (typeof input.done !== "boolean") throw new Error("done (boolean) is required for op=check");
					if (resolved.card.done !== input.done) {
						const rpcRes = await this.bridge.callRpc<{ snapshot: BoardSnapshot }>("board.check", {
							board: spec,
							card_id: cardId,
							done: input.done,
						}, { sessionId });
						if (rpcRes.snapshot) finalSnap = rpcRes.snapshot;
						changed = true;
					}
					break;
				}
				case "close": {
					const targetLane = input.lane?.trim();
					if (targetLane) {
						const matchedLane = findLane(targetLane);
						if (!matchedLane) {
							throw new Error(`Lane "${targetLane}" not found in board "${fresh.path}".`);
						}
						const sameLane = resolved.laneId === matchedLane.id || resolved.laneTitle === matchedLane.title;
						if (resolved.card.done && sameLane) {
							alreadyClosed = true;
						} else {
							if (!sameLane) {
								const moved = await this.bridge.callRpc<{ snapshot: BoardSnapshot }>("board.move", {
									board: spec,
									card_id: cardId,
									lane: targetLane,
									position: input.position,
								}, { sessionId });
								if (moved.snapshot) finalSnap = moved.snapshot;
								changed = true;
							}
							const afterMove = finalSnap.lanes.flatMap((l) => l.cards).find((c) => c.id === cardId);
							if (!afterMove?.done) {
								const checked = await this.bridge.callRpc<{ snapshot: BoardSnapshot }>("board.check", {
									board: spec,
									card_id: cardId,
									done: true,
								}, { sessionId });
								if (checked.snapshot) finalSnap = checked.snapshot;
								changed = true;
							}
						}
					} else if (resolved.card.done) {
						alreadyClosed = true;
					} else {
						const checked = await this.bridge.callRpc<{ snapshot: BoardSnapshot }>("board.check", {
							board: spec,
							card_id: cardId,
							done: true,
						}, { sessionId });
						if (checked.snapshot) finalSnap = checked.snapshot;
						changed = true;
					}
					break;
				}
				case "edit": {
					if (input.text === undefined && input.tags === undefined && input.due === undefined) {
						throw new Error("At least one of text, tags, or due is required for op=edit");
					}
					const rpcRes = await this.bridge.callRpc<{ snapshot: BoardSnapshot }>("board.edit", {
						board: spec,
						card_id: cardId,
						text: input.text,
						tags: input.tags,
						due: input.due,
					}, { sessionId });
					if (rpcRes.snapshot) finalSnap = rpcRes.snapshot;
					changed = true;
					break;
				}
				case "remove": {
					const rpcRes = await this.bridge.callRpc<{ snapshot: BoardSnapshot }>("board.remove", {
						board: spec,
						card_id: cardId,
					}, { sessionId });
					if (rpcRes.snapshot) finalSnap = rpcRes.snapshot;
					changed = true;
					break;
				}
				case "update": {
					const hasEdit = input.text !== undefined || input.tags !== undefined || input.due !== undefined;
					const hasMove = typeof input.lane === "string" && input.lane.trim().length > 0;
					const hasCheck = typeof input.done === "boolean";
					if (!hasEdit && !hasMove && !hasCheck) {
						throw new Error("Specify op or at least one of text, tags, due, lane, done");
					}
					if (hasMove && !findLane(input.lane!.trim())) {
						throw new Error(`Lane "${input.lane!.trim()}" not found in board "${fresh.path}".`);
					}
					if (hasEdit) {
						const edited = await this.bridge.callRpc<{ snapshot: BoardSnapshot }>("board.edit", {
							board: spec,
							card_id: cardId,
							text: input.text,
							tags: input.tags,
							due: input.due,
						}, { sessionId });
						if (edited.snapshot) finalSnap = edited.snapshot;
						changed = true;
					}
					if (hasMove) {
						const targetLane = input.lane!.trim();
						const matchedLane = findLane(targetLane)!;
						const sameLane = resolved.laneId === matchedLane.id || resolved.laneTitle === matchedLane.title;
						if (!sameLane || input.position !== undefined) {
							const moved = await this.bridge.callRpc<{ snapshot: BoardSnapshot }>("board.move", {
								board: spec,
								card_id: cardId,
								lane: targetLane,
								position: input.position,
							}, { sessionId });
							if (moved.snapshot) finalSnap = moved.snapshot;
							changed = true;
						} else {
							alreadyInLane = true;
						}
					}
					if (hasCheck) {
						const currentCard = finalSnap.lanes.flatMap((l) => l.cards).find((c) => c.id === cardId);
						if ((currentCard?.done ?? resolved.card.done) !== input.done) {
							const checked = await this.bridge.callRpc<{ snapshot: BoardSnapshot }>("board.check", {
								board: spec,
								card_id: cardId,
								done: input.done,
							}, { sessionId });
							if (checked.snapshot) finalSnap = checked.snapshot;
							changed = true;
						}
					}
					break;
				}
				default:
					throw new Error(`Unknown board card op: ${String(op)}`);
			}

			if (finalSnap) this.db.setCachedBoard(finalSnap, sessionId);
			if (input.notify && changed) {
				await this.emitBoardEvent(sessionId,
					input.from_label ?? "board",
					`Board ${op} on "${resolved.card.text}"`,
					input.caller_pane,
				);
			}
			this.notifyHubChanged();
			let finalLane: string | undefined = resolved.laneTitle;
			let finalDone: boolean | undefined = resolved.card.done;
			if (op === "remove") {
				finalLane = undefined;
				finalDone = undefined;
			} else if (finalSnap) {
				for (const lane of finalSnap.lanes) {
					const card = lane.cards.find((c) => c.id === cardId);
					if (card) {
						finalLane = lane.title || lane.id;
						finalDone = card.done;
						break;
					}
				}
			}
			return {
				ok: true,
				card_id: cardId,
				lane: finalLane,
				done: finalDone,
				...(op === "close" ? { closed: true, already_closed: alreadyClosed } : {}),
				...(alreadyInLane ? { already_in_lane: true } : {}),
				changed,
				snapshot: finalSnap,
			};
		});
	}

	async claimBoardCard(input: {
		board?: string | number;
		caller_pane?: number | null;
		card?: string;
		card_id?: string;
		card_match?: string;
		owner?: string;
		lane?: string;
		notify_to?: string;
		from_label?: string;
	}, sessionId: SessionId = this.resolveSession(input.caller_pane)): Promise<{
		ok: boolean;
		card_id: string;
		owner: string;
		tag: string;
		lane: string;
		already_claimed?: boolean;
		snapshot: BoardSnapshot;
	}> {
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
				card: input.card,
				card_id: input.card_id,
				card_match: input.card_match,
			});
			const cardId = resolved.card.id;
			const existingOwnerTags = resolved.card.tags.filter((t) => t.startsWith("owner-") || t.startsWith("owner:"));
			const hasExactOwner = existingOwnerTags.length === 1 && existingOwnerTags[0] === ownerTag;
			const nextTags = resolved.card.tags.filter((t) => !t.startsWith("owner-") && !t.startsWith("owner:"));
			nextTags.push(ownerTag);

			// Resolve destination lane: explicit input (validated), else match localized Doing / 进行中 / In Progress.
			const explicitLane = input.lane?.trim() || "";
			let resolvedLane = explicitLane;
			if (explicitLane) {
				const found = fresh.lanes.find((l) => l.title === explicitLane || l.id === explicitLane);
				if (!found) {
					throw new Error(`Lane "${explicitLane}" not found in board "${fresh.path}".`);
				}
				resolvedLane = found.title || found.id;
			} else {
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

			const hasTargetLane = fresh.lanes.some((l) => l.title === resolvedLane || l.id === resolvedLane);
			const needsMove = hasTargetLane && resolved.laneTitle !== resolvedLane && resolved.laneId !== resolvedLane;
			if (hasExactOwner && !needsMove) {
				this.db.setCachedBoard(fresh, sessionId);
				return { cardId, cardText: resolved.card.text, resolvedLane, finalSnap: fresh, alreadyClaimed: true };
			}

			let finalSnap: BoardSnapshot = fresh;
			if (!hasExactOwner) {
				const edited = await this.bridge.callRpc<{ snapshot?: BoardSnapshot }>("board.edit", {
					board: spec,
					card_id: cardId,
					tags: nextTags,
				}, { sessionId });
				if (edited.snapshot) finalSnap = edited.snapshot;
			}

			if (needsMove) {
				const moved = await this.bridge.callRpc<{ snapshot: BoardSnapshot }>("board.move", {
					board: spec,
					card_id: cardId,
					lane: resolvedLane,
				}, { sessionId });
				finalSnap = moved.snapshot;
			} else if (!finalSnap || finalSnap === fresh) {
				finalSnap = await this.bridge.callRpc<BoardSnapshot>("board.read", { board: spec, rows: 500 }, { sessionId });
			}
			this.db.setCachedBoard(finalSnap, sessionId);
			this.notifyHubChanged();
			return { cardId, cardText: resolved.card.text, resolvedLane, finalSnap, alreadyClaimed: false };
		});

		if (!result.alreadyClaimed) {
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
		}

		return {
			ok: true,
			card_id: result.cardId,
			owner,
			tag: ownerTag,
			lane: result.resolvedLane,
			already_claimed: result.alreadyClaimed,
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
			to: "@note",
			kind: "board_event",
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

	async focusAgentAcrossSessions(pane: number): Promise<{
		ok: true;
		pane: number;
		session_id: SessionId;
		switched_session: boolean;
	}> {
		if (!Number.isSafeInteger(pane) || pane <= 0) {
			throw new Error("Valid numeric pane is required");
		}
		const agent = this.db.getAgent(pane);
		if (!agent || !agent.alive || agent.state === "exited") {
			throw new Error(`Agent pane:${pane} is not online`);
		}
		let switched = false;
		if (agent.session_id !== null) {
			const showingConn = this.bridge.selectConnection(pane, agent.session_id, false);
			if (!showingConn) {
				const anyConn =
					this.bridge.selectConnection(pane, agent.session_id, true) ?? this.bridge.selectConnection();
				if (!anyConn) {
					throw new WindowBridgeError("NO_WINDOW", "No Tern window is connected to switch sessions");
				}
				await this.bridge.callRpc(
					"sessions.switch",
					{ target_session_id: agent.session_id },
					{ connection: anyConn, timeoutMs: 10_000 },
				);
				this.bridge.noteSessionSwitch(anyConn.connId, agent.session_id);
				switched = true;
			}
		}
		await this.controlAgent({ target: pane, action: "focus" }, agent.session_id);
		return { ok: true, pane, session_id: agent.session_id, switched_session: switched };
	}

	publishBriefing(summary: string, author = "carly") {
		const cleaned = typeof summary === "string" ? summary.replace(/\r\n/g, "\n").trim() : "";
		if (!cleaned) throw new Error("summary is required");
		if (Array.from(cleaned).length > 1200) throw new Error("summary must be <= 1200 characters");
		const briefing = this.db.setBriefing(cleaned, author);
		this.notifyHubChanged();
		return briefing;
	}

	async requestBriefing(
		sessionId: SessionId = null,
		instructions?: string,
	): Promise<{ requested: true; window_id: string; agents_online: number }> {
		const conn =
			(sessionId != null ? this.bridge.selectConnection(undefined, sessionId, true) : null) ??
			this.bridge.selectConnection();
		if (!conn) {
			throw new WindowBridgeError("NO_WINDOW", "No Tern window is connected to ask Carly");
		}
		const allAgents = this.db.listAllLiveAgents();
		const recentMsgs = this.db.buildHubSnapshot(sessionId).messages.slice(0, 15);
		const board = this.db.getCachedBoard(sessionId);
		const digest = {
			generated_at: Date.now(),
			current_session_id: sessionId,
			current_session_name: this.db.getSessionName(sessionId),
			agents: allAgents.map((a) => ({
				pane: a.pane,
				alias: a.alias,
				role: a.role,
				session_id: a.session_id,
				session_name: this.db.getSessionName(a.session_id),
				state: a.state,
				parked: a.parked,
				last_message: a.last_message ? a.last_message.slice(0, 160) : null,
			})),
			recent_messages: recentMsgs.map((m) => ({
				thread_id: m.thread_id,
				from: m.from_label,
				to: m.to_target,
				body: m.body.slice(0, 160),
			})),
			board,
		};
		await this.bridge.callRpc(
			"carly.briefing",
			{
				session_id: conn.sessionId ?? sessionId,
				digest,
				instructions: typeof instructions === "string" && instructions.trim() ? instructions.trim() : null,
			},
			{ connection: conn, timeoutMs: 10_000 },
		);
		return { requested: true, window_id: conn.windowId, agents_online: allAgents.length };
	}

	// ---- Native Tern Resource Placeholders (#<kind>.<ref>) ----

	listResources(sessionId: SessionId = null) {
		return this.db.getCachedResources(sessionId);
	}

	async readResource(
		input: { ref: string; lines?: number; from?: number; max_chars?: number },
		sessionId: SessionId = null,
	): Promise<Record<string, unknown>> {
		const parsed = parseSingleResourceRef(input.ref ?? "");
		if (!parsed) {
			throw new Error(
				`Invalid resource ref "${input.ref}". Use #<kind>[.<ref>] where kind is board, whiteboard, pane, doc, notebook, browser, git, db, or session.`,
			);
		}
		const live = this.db.getCachedResources(sessionId);
		const board = this.db.getCachedBoard(sessionId);
		const resolvedList = parseResourceRefs(parsed.raw, live, board);
		const resolved = resolvedList[0];
		let pane: number | null = resolved?.pane ?? null;
		let path: string | null = resolved?.path ?? null;
		if (pane == null && parsed.kind === "pane" && parsed.target) {
			const agent = this.db.resolveAgent(parsed.target, sessionId);
			if (agent?.alive) pane = agent.pane;
		}
		if (path == null && parsed.kind === "board" && board?.path) {
			path = board.path;
		}
		const res = await this.bridge.callRpc<Record<string, unknown>>(
			"resource.read",
			{
				kind: parsed.kind,
				target: parsed.target,
				subref: parsed.subref,
				pane,
				path,
				lines: input.lines,
				from: input.from,
				max_chars: input.max_chars,
			},
			{ sessionId, pane: pane ?? undefined, timeoutMs: 15_000 },
		);
		return {
			ref: parsed.raw,
			resolved: resolved?.resolved ?? false,
			...res,
		};
	}
}
