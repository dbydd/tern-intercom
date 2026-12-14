import { resolve } from "node:path";
import { resolveAttachment, type Attachment } from "./attachments.ts";
import { BoardQueue, resolveCardInSnapshot } from "./board-queue.ts";
import { type WindowBridge, WindowBridgeError } from "./bridge.ts";
import { IntercomDb, makeId } from "./db.ts";
import { DeliveryScheduler } from "./scheduler.ts";
import type {
	AgentRecord,
	AgentState,
	BoardDiscoveryRow,
	BoardSnapshot,
	DeliveryPreference,
	HubSnapshot,
	InboxItem,
	IntercomSettings,
	MessageKind,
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
	message_id: string;
	thread_id: string;
	kind: MessageKind;
	to_target: string;
	loop_guarded: boolean;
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
	readonly boardQueue: BoardQueue;
	private loadingBoard = false;

	private readonly dataDir?: string;

	constructor(db: IntercomDb, bridge: WindowBridge, opts: { inFlightTtlMs?: number; dataDir?: string } = {}) {
		this.dataDir = opts.dataDir;
		this.db = db;
		this.bridge = bridge;
		this.boardQueue = new BoardQueue();
		this.scheduler = new DeliveryScheduler(db, bridge, () => this.notifyHubChanged(), opts);
	}

	destroy(): void {
		this.scheduler.destroy();
		this.bridge.destroy();
		this.db.close();
	}

	notifyHubChanged(): void {
		this.bridge.scheduleHubBroadcast(() => this.db.buildHubSnapshot());
	}

	getHubSnapshot(): HubSnapshot {
		return this.db.buildHubSnapshot();
	}

	// ---- Window Sync & Events ----

	async handleWindowSync(payload: WindowSyncPayload): Promise<HubSnapshot> {
		this.bridge.updateSync(payload);
		const windowId = payload.window_id || "default";
		if (Array.isArray(payload.agents)) {
			this.db.syncWindowAgents(windowId, payload.agents);
		}
		// Agent delivery must not wait for a board read.
		void this.scheduler.flushAllIdle();
		if (Array.isArray(payload.boards)) {
			let path = this.db.getSettings().default_board_path;
			if (!path) {
				const board = payload.boards.find((b) => b.open) ?? payload.boards[0];
				if (board?.path) {
					path = board.path;
					this.db.updateSettings({ default_board_path: path });
				}
			}
			// Only the default path survives a Companion restart. Restore the widget without opening a pane.
			if (path && !this.db.getCachedBoard() && !this.loadingBoard) {
				this.loadingBoard = true;
				try {
					const snapshot = await this.bridge.callRpc<BoardSnapshot>("board.read", { board: path, rows: 500 }, { timeoutMs: 10_000 });
					if (!this.db.getCachedBoard() && this.db.getSettings().default_board_path === path) {
						this.db.setCachedBoard(snapshot);
					}
				} catch (error) {
					// An unavailable board must not disconnect the window or hide agent updates.
					if (!(error instanceof WindowBridgeError)) throw error;
				} finally {
					this.loadingBoard = false;
				}
			}
		}
		this.notifyHubChanged();
		return this.db.buildHubSnapshot();
	}

	async handleWindowEvent(ev: WindowEventPayload): Promise<void> {
		const windowId = ev.window_id || "default";
		const p = ev.payload ?? {};
		const pane = typeof p.pane === "number" ? p.pane : undefined;

		switch (ev.type) {
			case "focus": {
				this.bridge.noteWindowActivity(ev.conn_id, { pane, activeAt: ev.at ?? Date.now() });
				break;
			}
			case "pane_created": {
				this.bridge.noteWindowActivity(ev.conn_id, { pane, activeAt: ev.at ?? Date.now() });
				this.notifyHubChanged();
				break;
			}
			case "pane_closed": {
				if (pane !== undefined) {
					this.bridge.noteWindowActivity(ev.conn_id, { removedPane: pane });
					this.db.markPaneClosed(pane);
					await this.scheduler.onAgentStateChanged(pane, "exited");
					this.notifyHubChanged();
				}
				break;
			}
			case "agent_state": {
				if (pane !== undefined && typeof p.new === "string") {
					const newState = p.new as AgentState;
					this.bridge.noteWindowActivity(ev.conn_id, { pane });
					this.db.updateAgentState(pane, newState, {
						window_id: windowId,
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
					await this.scheduler.onAgentStateChanged(pane, newState);
					this.notifyHubChanged();
				}
				break;
			}
			case "agent_finished": {
				if (pane !== undefined) {
					const result = typeof p.result === "string" ? p.result : "done";
					const nextState: AgentState = result === "exited" || result === "closed" ? "exited" : "idle";
					this.db.updateAgentState(pane, nextState, {
						window_id: windowId,
						last_message: typeof p.last_message === "string" ? p.last_message : undefined,
						alive: nextState !== "exited",
					});
					await this.scheduler.onAgentStateChanged(pane, nextState);
					this.notifyHubChanged();
				}
				break;
			}
		}
	}

	// ---- Agents ----

	async listAgents(opts: { refresh?: boolean; aliveOnly?: boolean } = {}): Promise<AgentRecord[]> {
		if (opts.refresh && this.bridge.connectionCount() > 0) {
			try {
				const res = await this.bridge.callRpc<{ agents?: Array<Record<string, unknown>> }>(
					"agents.list",
					{},
					{ timeoutMs: 5_000 },
				);
				if (res && Array.isArray(res.agents)) {
					const conn = this.bridge.selectConnection();
					this.db.syncWindowAgents(conn?.windowId ?? "default", res.agents as never);
				}
			} catch {
				// Fall back to cached SQLite rows if window RPC fails.
			}
		}
		return this.db.listAgents({ aliveOnly: opts.aliveOnly ?? true });
	}

	whoami(callerPane?: number | null): {
		pane: number | null;
		agent: AgentRecord | null;
		unread_count: number;
		queued_count: number;
	} {
		if (!callerPane || !Number.isFinite(callerPane)) {
			return { pane: null, agent: null, unread_count: 0, queued_count: 0 };
		}
		const agent = this.db.getAgent(callerPane);
		const unread = this.db.listInbox({ pane: callerPane, unread_only: true, limit: 200 });
		const queued = this.db.listQueuedPushDeliveries(callerPane);
		return {
			pane: callerPane,
			agent,
			unread_count: unread.length,
			queued_count: queued.length,
		};
	}

	private resolveParent(parent: string | number | null) {
		if (parent === null) return null;
		const agent = typeof parent === "number" ? this.db.getAgent(parent)
			: typeof parent === "string" ? this.db.getAgentByAlias(parent.trim()) : null;
		if (!agent?.alive || agent.state === "exited") throw new Error("Parent must be a live agent pane or exact alias");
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
	}): AgentRecord {
		const parent_pane = input.parent === undefined ? undefined : this.resolveParent(input.parent);
		const record = this.db.registerAgent(input.pane, { ...input, parent_pane });
		this.notifyHubChanged();
		return record;
	}

	async spawnAgent(input: SpawnAgentInput) {
		if (!input.cwd?.trim()) throw new Error("cwd is required");
		if (!input.prompt?.trim()) throw new Error("prompt is required");
		if (input.parked !== undefined && typeof input.parked !== "boolean") throw new Error("parked must be a boolean");
		const alias = input.alias?.trim() || null;
		if (alias && this.db.getAgentByAlias(alias)?.alive) throw new Error("Agent alias already in use: " + alias);
		const caller = input.parent === undefined && input.caller_pane ? this.db.getAgent(input.caller_pane) : null;
		const parent_pane = input.parent !== undefined ? this.resolveParent(input.parent)
			: caller?.alive && caller.state !== "exited" ? caller.pane : null;
		const command = resolveAgentPresetCommand(input.agent, input.command);
		const wantPark = input.parked ?? (parent_pane !== null);
		const conn = this.bridge.selectConnection();
		const res = await this.bridge.callRpc<{ pane: number; parked: boolean; park_error?: string }>("agents.start", {
			prompt: input.prompt, cwd: input.cwd, command, how: input.how, parked: wantPark,
		}, { timeoutMs: 15_000 });
		const pane = res.pane;
		if (!Number.isSafeInteger(pane) || pane <= 0 || pane === parent_pane) {
			throw new Error("agents.start did not return a valid new pane id");
		}
		if (conn) this.bridge.noteWindowActivity(conn.connId, { pane });
		const parked = res.parked === true;
		this.db.updateAgentState(pane, "working", {
			window_id: conn?.windowId ?? "default", cwd: input.cwd, command, alive: true,
		});
		this.db.setPlacement(pane, parked);
		this.db.registerAgent(pane, { parent_pane, alias: alias ?? undefined, role: input.role });
		this.notifyHubChanged();
		const park_error = wantPark && !parked ? res.park_error ?? "Window did not confirm parking" : undefined;
		return { pane, parent_pane, parked, park_error, alias, command: command ?? null };
	}

	async readAgent(input: {
		target: number | string;
		last?: number;
		lines?: number;
		max_chars?: number;
	}): Promise<Record<string, unknown>> {
		const agent = this.db.resolveAgent(input.target);
		const pane = agent?.pane ?? (typeof input.target === "number" ? input.target : Number(input.target));
		if (!Number.isFinite(pane)) {
			throw new Error(`Could not resolve target agent "${input.target}"`);
		}
		return this.bridge.callRpc<Record<string, unknown>>(
			"agents.read",
			{
				pane,
				last: input.last ?? 20,
				lines: input.lines ?? 80,
				max_chars: input.max_chars ?? 16_000,
			},
			{ pane, timeoutMs: 10_000 },
		);
	}

	async controlAgent(input: {
		target: number | string;
		action: AgentAction;
	}): Promise<Record<string, unknown>> {
		const agent = this.db.resolveAgent(input.target);
		const pane = agent?.pane ?? (typeof input.target === "number" ? input.target : Number(input.target));
		if (!Number.isFinite(pane)) {
			throw new Error(`Could not resolve target agent "${input.target}"`);
		}

		if (input.action === "mute" || input.action === "unmute") {
			const updated = this.db.setAgentMuted(pane, input.action === "mute");
			this.notifyHubChanged();
			if (input.action === "unmute") {
				void this.scheduler.flushPane(pane);
			}
			return { ok: true, pane, muted: updated?.muted ?? input.action === "mute" };
		}

		const action = input.action;
		if (action === "focus" || action === "park" || action === "unpark") {
			await this.bridge.callRpc("layout." + action, { pane }, { pane, timeoutMs: 10_000 });
			const parked = action === "park";
			this.db.setPlacement(pane, parked);
			this.notifyHubChanged();
			return { ok: true, pane, action, parked };
		}
		if (action !== "interrupt" && action !== "stop") throw new Error("Unknown agent action");
		await this.bridge.callRpc("agents." + action, { pane }, { pane, timeoutMs: 10_000 });
		if (action === "stop") {
			this.db.markPaneClosed(pane);
			this.notifyHubChanged();
		}
		return { ok: true, pane, action };
	}

	// ---- Messaging ----

	async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
		const body = input.body?.trim() ?? "";
		const refs = input.meta?.attachments;
		let attachments: Attachment[] | undefined;
		if (refs !== undefined) {
			const dir = this.dataDir;
			if (!dir || !Array.isArray(refs) || refs.length > 8) throw new Error("Expected up to eight managed images");
			attachments = refs.map(ref => {
				if (typeof ref?.id !== "string") throw new Error("Missing attachment id");
				return resolveAttachment(dir, ref.id);
			});
		}
		if (!body && !attachments?.length) throw new Error("body or attachment is required");

		const pref: DeliveryPreference = input.delivery ?? "auto";
		const settings = this.db.getSettings();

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
					: typeof address === "string" && address !== "@all" ? this.db.getAgentByAlias(address.trim()) : null;
				if (!agent?.alive || agent.state === "exited") throw new Error("Unknown or offline recipient: " + address);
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
					.listAgents({ aliveOnly: true })
					.filter((a) => input.from_pane === undefined || input.from_pane === null || a.pane !== input.from_pane);
			} else {
				const resolved = this.db.resolveAgent(input.to);
				if (!resolved) {
					// Allow explicit numeric pane ID even if not yet synced.
					const numeric = typeof input.to === "number" ? input.to : /^\d+$/.test(toRaw) ? Number(toRaw) : NaN;
					if (!Number.isFinite(numeric)) {
						throw new Error(`Unknown target agent "${toRaw}". Run intercom_list_agents to see available peers.`);
					}
					targets = [this.db.updateAgentState(numeric, "idle", { alive: true })];
				} else {
					targets = [resolved];
				}
			}
		}
		const kind: MessageKind = input.kind ?? (toRaw === "@note" ? "fyi" : input.in_reply_to ? "reply" : "request");
		// Resolve or create thread + apply Loop Guard.
		const threadId = input.thread_id?.trim() || makeId("thr");
		this.db.ensureThread(threadId, body.slice(0, 80));

		let loopGuarded = false;
		if (input.human) {
			this.db.resetThreadLoopGuard(threadId);
		} else if (kind !== "fyi" && kind !== "board_event" && pref !== "inbox_only") {
			const updatedThread = this.db.incrementThreadHops(threadId, settings.max_auto_hops);
			if (updatedThread.loop_guarded) {
				loopGuarded = true;
			}
		}

		const msg = this.db.createMessage({
			thread_id: threadId,
			in_reply_to: input.in_reply_to ?? null,
			from_pane: input.from_pane ?? null,
			from_label: fromLabel,
			to_target: toRaw,
			kind,
			body,
			meta: attachments ? { ...input.meta, attachments } : input.meta,
		});

		const deliveriesOut: SendMessageResult["deliveries"] = [];
		const panesToFlush = new Set<{ pane: number; allowBusyPushNow: boolean }>();

		for (const target of targets) {
			const resolvedMode = loopGuarded
				? { mode: "inbox_only" as const, skipPushBecauseWaiter: false }
				: this.scheduler.resolveDeliveryMode(kind, pref, { threadId, targetPane: target.pane });

			const initialStatus = resolvedMode.skipPushBecauseWaiter
				? "delivered"
				: loopGuarded
					? "suppressed"
					: "queued";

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
				loop_guarded: loopGuarded,
				created_at: msg.created_at,
				pushed_at: delivery.pushed_at,
				acked_at: delivery.acked_at,
			};

			const resolvedWaiters = this.scheduler.resolveWaiters(inboxItem);
			if (resolvedWaiters > 0 && delivery.status !== "delivered") {
				this.db.markDeliveriesStatus([delivery.id], "delivered");
			}

			if (resolvedMode.mode === "push_when_idle" || resolvedMode.mode === "push_now") {
				if (!resolvedMode.skipPushBecauseWaiter && resolvedWaiters === 0) {
					panesToFlush.add({ pane: target.pane, allowBusyPushNow: resolvedMode.mode === "push_now" });
				}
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

		if (loopGuarded && this.bridge.connectionCount() > 0) {
			void this.bridge
				.callRpc("ui.toast", {
					level: "info",
					text: `Intercom loop guard triggered on ${threadId}`,
					sub: `Auto-push downgraded to inbox_only after ${settings.max_auto_hops} hops.`,
				})
				.catch(() => {});
		}

		this.notifyHubChanged();

		// Trigger non-blocking flush for eligible panes and reflect any immediate state change.
		for (const item of panesToFlush) {
			await this.scheduler.flushPane(item.pane, { allowBusyPushNow: item.allowBusyPushNow });
		}

		// Refresh final statuses in response.
		for (const d of deliveriesOut) {
			const fresh = this.db.getDelivery(d.delivery_id);
			if (fresh) d.status = fresh.status;
		}

		return {
			message_id: msg.id,
			thread_id: threadId,
			kind,
			to_target: toRaw,
			loop_guarded: loopGuarded,
			deliveries: deliveriesOut,
		};
	}

	getInbox(opts: {
		pane?: number;
		alias?: string;
		thread_id?: string;
		unread_only?: boolean;
		limit?: number;
	}): InboxItem[] {
		let pane = opts.pane;
		if (pane === undefined && opts.alias) {
			pane = this.db.resolveAgent(opts.alias)?.pane;
		}
		return this.db.listInbox({
			pane,
			thread_id: opts.thread_id,
			unread_only: opts.unread_only,
			limit: opts.limit,
		});
	}

	ackMessages(messageIds: string[], pane?: number): { acked: number } {
		const acked = this.db.ackMessages(messageIds, pane);
		this.notifyHubChanged();
		return { acked };
	}

	waitReply(opts: {
		thread_id: string;
		pane?: number;
		after_message_id?: string;
		timeout_ms?: number;
	}): Promise<InboxItem | null> {
		return this.scheduler.waitForReply(opts);
	}

	async flushQueued(pane?: number): Promise<{ pushed: number }> {
		if (pane !== undefined) {
			const pushed = await this.scheduler.flushPane(pane, { force: true });
			return { pushed };
		}
		const pushed = await this.scheduler.flushAllIdle({ force: true });
		return { pushed };
	}

	// ---- Settings ----

	updateSettings(patch: {
		auto_push_paused?: boolean;
		max_auto_hops?: number;
		default_board_path?: string | null;
		reset_thread_id?: string;
	}): IntercomSettings {
		const updated = this.db.updateSettings(patch);
		if (patch.reset_thread_id) {
			this.db.resetThreadLoopGuard(patch.reset_thread_id);
		}
		this.notifyHubChanged();
		if (patch.auto_push_paused === false) {
			void this.scheduler.flushAllIdle();
		}
		return updated;
	}

	// ---- Shared Kanban Board (reusing Tern cx.board) ----

	resolveBoardSpec(board?: string | number, callerPane?: number | null): string | number {
		if (board !== undefined && board !== null && String(board).trim().length > 0) {
			return board;
		}
		const settings = this.db.getSettings();
		if (settings.default_board_path) return settings.default_board_path;
		const caller = callerPane ? this.db.getAgent(callerPane) : null;
		if (caller?.cwd) return resolve(caller.cwd, "TODO.md");
		const firstAlive = this.db.listAgents({ aliveOnly: true }).find((a) => a.cwd);
		if (firstAlive?.cwd) return resolve(firstAlive.cwd, "TODO.md");
		return "TODO.md";
	}

	async listBoards(): Promise<{ boards: BoardDiscoveryRow[] }> {
		return this.bridge.callRpc<{ boards: BoardDiscoveryRow[] }>("board.list", {}, { timeoutMs: 10_000 });
	}

	async openBoard(input: {
		path: string;
		how?: "default" | "beside" | "below" | "tab" | "pip" | "preview";
		set_default?: boolean;
	}): Promise<{ pane: number; path: string; snapshot?: BoardSnapshot }> {
		const res = await this.bridge.callRpc<{ pane: number; path: string }>(
			"board.open",
			{ path: input.path, how: input.how ?? "beside" },
			{ timeoutMs: 15_000 },
		);
		const boardPath = res.path || input.path;
		if (input.set_default !== false) {
			this.db.updateSettings({ default_board_path: boardPath });
		}
		let snapshot: BoardSnapshot | undefined;
		try {
			snapshot = await this.bridge.callRpc<BoardSnapshot>("board.read", { board: res.pane, rows: 500 }, { timeoutMs: 10_000 });
			this.db.setCachedBoard(snapshot);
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
	}): Promise<BoardSnapshot> {
		const spec = this.resolveBoardSpec(input.board, input.caller_pane);
		const snap = await this.bridge.callRpc<BoardSnapshot>(
			"board.read",
			{
				board: spec,
				rows: input.rows ?? 500,
				from: input.from,
				max_chars: input.max_chars,
			},
			{ timeoutMs: 10_000 },
		);
		this.db.setCachedBoard(snap);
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
	}): Promise<{ card_id: string; snapshot: BoardSnapshot }> {
		const spec = this.resolveBoardSpec(input.board, input.caller_pane);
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
				{ timeoutMs: 15_000 },
			);
			if (res.snapshot) this.db.setCachedBoard(res.snapshot);
			if (input.notify) {
				await this.emitBoardEvent(input.from_label ?? "board", `Added card "${input.text}" in lane "${input.lane}"`, input.caller_pane);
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
	}): Promise<{ ok: boolean; card_id: string; snapshot: BoardSnapshot }> {
		const spec = this.resolveBoardSpec(input.board, input.caller_pane);
		return this.boardQueue.run(String(spec), async () => {
			const fresh = await this.bridge.callRpc<BoardSnapshot>(
				"board.read",
				{ board: spec, rows: 500 },
				{ timeoutMs: 10_000 },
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
					});
					break;
				case "check":
					if (typeof input.done !== "boolean") throw new Error("done (boolean) is required for op=check");
					rpcRes = await this.bridge.callRpc("board.check", {
						board: spec,
						card_id: cardId,
						done: input.done,
					});
					break;
				case "edit":
					rpcRes = await this.bridge.callRpc("board.edit", {
						board: spec,
						card_id: cardId,
						text: input.text,
						tags: input.tags,
						due: input.due,
					});
					break;
				case "remove":
					rpcRes = await this.bridge.callRpc("board.remove", {
						board: spec,
						card_id: cardId,
					});
					break;
			}

			if (rpcRes.snapshot) this.db.setCachedBoard(rpcRes.snapshot);
			if (input.notify) {
				await this.emitBoardEvent(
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
	}): Promise<{ ok: boolean; card_id: string; owner: string; tag: string; lane: string; snapshot: BoardSnapshot }> {
		const spec = this.resolveBoardSpec(input.board, input.caller_pane);
		const caller = input.caller_pane ? this.db.getAgent(input.caller_pane) : null;
		const owner = input.owner?.trim() || caller?.alias || (input.caller_pane ? `pane-${input.caller_pane}` : "agent");
		// Tern board tags reject colons/spaces; keep strict tag-safe charset [A-Za-z0-9_-].
		const safeOwner = owner.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
		const ownerTag = `owner-${safeOwner}`;

		const result = await this.boardQueue.run(String(spec), async () => {
			const fresh = await this.bridge.callRpc<BoardSnapshot>(
				"board.read",
				{ board: spec, rows: 500 },
				{ timeoutMs: 10_000 },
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
			});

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
				});
				finalSnap = moved.snapshot;
			} else {
				finalSnap = await this.bridge.callRpc<BoardSnapshot>("board.read", { board: spec, rows: 500 });
			}
			this.db.setCachedBoard(finalSnap);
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
			});
		} else {
			await this.emitBoardEvent(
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
	}): Promise<Record<string, unknown>> {
		const spec = this.resolveBoardSpec(input.board, input.caller_pane);
		return this.boardQueue.run(String(spec), async () => {
			let res: Record<string, unknown>;
			switch (input.op) {
				case "add":
					if (!input.title) throw new Error("title is required for lane op=add");
					res = await this.bridge.callRpc("board.add_lane", {
						board: spec,
						title: input.title,
						position: input.position,
					});
					break;
				case "rename":
					if (!input.lane || !input.title) throw new Error("lane and title are required for lane op=rename");
					res = await this.bridge.callRpc("board.rename_lane", {
						board: spec,
						lane: input.lane,
						title: input.title,
					});
					break;
				case "remove":
					if (!input.lane) throw new Error("lane is required for lane op=remove");
					res = await this.bridge.callRpc("board.remove_lane", {
						board: spec,
						lane: input.lane,
					});
					break;
			}
			if (res.snapshot) this.db.setCachedBoard(res.snapshot as BoardSnapshot);
			this.notifyHubChanged();
			return res;
		});
	}

	private async emitBoardEvent(fromLabel: string, summary: string, callerPane?: number | null): Promise<void> {
		const alive = this.db.listAgents({ aliveOnly: true });
		if (alive.length === 0) return;
		await this.sendMessage({
			from_pane: callerPane ?? null,
			from_label: fromLabel,
			to: "@all",
			kind: "board_event",
			delivery: "inbox_only",
			body: summary,
		});
	}

	// ---- Native Whiteboard & Hub Canvas ----

	async whiteboard(input: {
		op: "open" | "read" | "edit";
		pane?: number | string;
		how?: string;
		focus?: boolean;
		query?: Record<string, unknown>;
		edits?: Array<Record<string, unknown>>;
	}): Promise<Record<string, unknown>> {
		switch (input.op) {
			case "open":
				return this.bridge.callRpc("whiteboard.open", {
					how: input.how ?? "beside",
					focus: input.focus ?? true,
				});
			case "read":
				return this.bridge.callRpc(
					"whiteboard.read",
					{
						pane: input.pane,
						...(input.query ?? {}),
					},
					{ pane: typeof input.pane === "number" ? input.pane : undefined },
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
					{ pane: typeof input.pane === "number" ? input.pane : undefined },
				);
		}
	}

	async openDashboard(input: { how?: string; focus?: boolean } = {}): Promise<{ pane: number }> {
		return this.bridge.callRpc<{ pane: number }>("hub.open", {
			how: input.how ?? "glimpse",
			focus: input.focus ?? true,
		});
	}
}
