import type { IntercomDb } from "./db.ts";
import type { WindowBridge } from "./bridge.ts";
import type { AgentState, DeliveryMode, DeliveryPreference, InboxItem, MessageKind, SessionId } from "./types.ts";

interface InFlightBatch {
	sessionId: SessionId;
	deliveryIds: number[];
	timer: Timer;
}

interface ReplyWaiter {
	sessionId: SessionId;
	threadId: string;
	pane?: number;
	afterMessageId?: string;
	resolve: (item: InboxItem | null) => void;
	timer: Timer;
}

export function formatInboxDigest(pane: number, items: InboxItem[]): string {
	const header = `[Intercom Inbox — ${items.length} message(s) for pane ${pane}]`;
	const sections = items.map((item, idx) => {
		const sender = item.from_pane ? `${item.from_label} (pane ${item.from_pane})` : item.from_label;
		const replyTag = item.in_reply_to ? ` | reply_to: ${item.in_reply_to}` : "";
		return [
			`${idx + 1}. [${item.message_id} | thread: ${item.thread_id} | from: ${sender} | kind: ${item.kind}${replyTag}]`,
			item.body,
			...(item.meta.attachments ?? []).map((a, i) => `[Attachment ${i + 1} (${a.mime}, ${a.width}x${a.height}): ${a.path}]`),
		].join("\n");
	});
	const latest = items[items.length - 1]!;
	const idsList = items.map((i) => `"${i.message_id}"`).join(", ");
	const footer = `Reply with intercom_send(thread_id="${latest.thread_id}", in_reply_to="${latest.message_id}", body="...") or acknowledge with intercom_ack(message_ids=[${idsList}]).`;
	return `${header}\n---\n${sections.join("\n---\n")}\n---\n${footer}`;
}

export class DeliveryScheduler {
	private readonly db: IntercomDb;
	private readonly bridge: WindowBridge;
	private readonly onChange: () => void;
	private readonly inFlight = new Map<number, InFlightBatch>();
	private readonly waiters = new Map<string, ReplyWaiter>();
	private readonly inFlightTtlMs: number;
	private waiterSeq = 0;

	constructor(
		db: IntercomDb,
		bridge: WindowBridge,
		onChange: () => void,
		opts: { inFlightTtlMs?: number } = {},
	) {
		this.db = db;
		this.bridge = bridge;
		this.onChange = onChange;
		this.inFlightTtlMs = opts.inFlightTtlMs ?? 12_000;
	}

	destroy(): void {
		this.cancel();
	}

	cancel(scope: { sessionId?: SessionId; pane?: number } = {}): void {
		for (const [pane, batch] of this.inFlight) {
			if (scope.sessionId !== undefined && batch.sessionId !== scope.sessionId) continue;
			if (scope.pane !== undefined && pane !== scope.pane) continue;
			clearTimeout(batch.timer);
			this.inFlight.delete(pane);
		}
		for (const [id, waiter] of this.waiters) {
			if (scope.sessionId !== undefined && waiter.sessionId !== scope.sessionId) continue;
			if (scope.pane !== undefined && waiter.pane !== scope.pane) continue;
			clearTimeout(waiter.timer);
			this.waiters.delete(id);
			waiter.resolve(null);
		}
	}

	hasActiveWaiter(threadId: string, pane: number, sessionId: SessionId): boolean {
		for (const w of this.waiters.values()) {
			if (w.sessionId === sessionId && w.threadId === threadId && (w.pane === undefined || w.pane === pane)) {
				return true;
			}
		}
		return false;
	}

	waitForReply(opts: {
		sessionId: SessionId;
		thread_id: string;
		pane?: number;
		after_message_id?: string;
		timeout_ms?: number;
	}): Promise<InboxItem | null> {
		// Check if a reply already arrived in SQLite.
		const existing = this.db.findNewReplyInThread(opts.thread_id, {
			sessionId: opts.sessionId,
			pane: opts.pane,
			afterMessageId: opts.after_message_id,
		});
		if (existing) {
			return Promise.resolve(existing);
		}

		const timeoutMs = Math.max(500, Math.min(300_000, opts.timeout_ms ?? 60_000));
		const id = `wait_${++this.waiterSeq}`;
		const { promise, resolve } = Promise.withResolvers<InboxItem | null>();
		const timer = setTimeout(() => {
			this.waiters.delete(id);
			resolve(null);
		}, timeoutMs);
		this.waiters.set(id, {
			sessionId: opts.sessionId,
			threadId: opts.thread_id,
			pane: opts.pane,
			afterMessageId: opts.after_message_id,
			resolve,
			timer,
		});
		return promise;
	}

	resolveWaiters(item: InboxItem, sessionId: SessionId): number {
		let resolved = 0;
		for (const [id, w] of this.waiters) {
			if (w.sessionId !== sessionId || w.threadId !== item.thread_id) continue;
			if (w.pane !== undefined && w.pane !== item.target_pane) continue;
			if (w.afterMessageId && w.afterMessageId === item.message_id) continue;
			clearTimeout(w.timer);
			this.waiters.delete(id);
			w.resolve(item);
			resolved++;
		}
		return resolved;
	}

	resolveDeliveryMode(
		kind: MessageKind,
		preference: DeliveryPreference,
		opts: { threadId: string; targetPane: number; sessionId: SessionId },
	): { mode: DeliveryMode; skipPushBecauseWaiter: boolean } {
		if (preference === "inbox_only") {
			return { mode: "inbox_only", skipPushBecauseWaiter: false };
		}
		if (preference === "push_now") {
			return { mode: "push_now", skipPushBecauseWaiter: false };
		}
		if (preference === "push_when_idle") {
			return { mode: "push_when_idle", skipPushBecauseWaiter: false };
		}
		// Auto mode:
		if (kind === "fyi" || kind === "board_event") {
			return { mode: "inbox_only", skipPushBecauseWaiter: false };
		}
		if (kind === "reply" && this.hasActiveWaiter(opts.threadId, opts.targetPane, opts.sessionId)) {
			return { mode: "inbox_only", skipPushBecauseWaiter: true };
		}
		return { mode: "push_when_idle", skipPushBecauseWaiter: false };
	}

	async onAgentStateChanged(pane: number, newState: AgentState): Promise<void> {
		const batch = this.inFlight.get(pane);
		if (batch) {
			if (newState === "working") {
				// Confirmed the pushed prompt started a turn; mark delivered and clear inFlight.
				clearTimeout(batch.timer);
				this.inFlight.delete(pane);
				this.db.markDeliveriesStatus(batch.deliveryIds, "delivered");
				this.onChange();
				return;
			}
			if (newState === "exited") {
				clearTimeout(batch.timer);
				this.inFlight.delete(pane);
				this.db.markDeliveriesStatus(batch.deliveryIds, "failed", { error: "agent exited" });
				this.onChange();
				return;
			}
		}

		if (newState === "idle") {
			await this.flushPane(pane);
		}
	}

	async flushAllIdle(sessionId: SessionId, opts: { force?: boolean } = {}): Promise<number> {
		const agents = this.db.listAgents({ aliveOnly: true, sessionId });
		let pushedCount = 0;
		for (const agent of agents) {
			if (agent.state === "idle") {
				const count = await this.flushPane(agent.pane, { ...opts, sessionId });
				pushedCount += count;
			}
		}
		return pushedCount;
	}

	async flushPane(pane: number, opts: { sessionId?: SessionId; force?: boolean; allowBusyPushNow?: boolean } = {}): Promise<number> {
		const agent = this.db.getAgent(pane);
		if (!agent || !agent.alive || agent.state === "exited") return 0;
		const sessionId = agent.session_id;
		if (opts.sessionId !== undefined && opts.sessionId !== sessionId) return 0;

		// NEVER clobber a human approval / question prompt.
		if (agent.state === "waiting_input") return 0;

		const settings = this.db.getSettings(sessionId);
		if (!opts.force && (settings.auto_push_paused || agent.muted)) {
			return 0;
		}

		if (this.inFlight.has(pane)) {
			return 0;
		}

		const queued = this.db.listQueuedPushDeliveries(pane);
		if (queued.length === 0) return 0;

		// If busy/working, only push_now items are eligible when explicitly allowed.
		const eligible =
			agent.state === "idle"
				? queued
				: opts.allowBusyPushNow
					? queued.filter((q) => q.mode === "push_now")
					: [];

		if (eligible.length === 0) return 0;
		// Tern suppresses agent_finished when a second prompt is already queued.
		if (this.db.isTaskPane(pane)) return 0;

		const deliveryIds = eligible.map((e) => e.delivery_id);
		const digest = formatInboxDigest(pane, eligible);

		const now = Date.now();
		this.db.markDeliveriesStatus(deliveryIds, "pushing", { incrementAttempts: true, pushedAt: now });

		const timer = setTimeout(() => {
			const cur = this.inFlight.get(pane);
			if (cur && cur.deliveryIds[0] === deliveryIds[0]) {
				this.inFlight.delete(pane);
				// Assume delivered after safety TTL if ask succeeded (e.g. short turn missed 250ms poll).
				this.db.markDeliveriesStatus(deliveryIds, "delivered");
				this.onChange();
			}
		}, this.inFlightTtlMs);

		const batch = { sessionId, deliveryIds, timer };
		this.inFlight.set(pane, batch);
		this.onChange();

		try {
			await this.bridge.callRpc("agents.ask", { pane, text: digest }, { pane, sessionId, timeoutMs: 10_000 });
			return eligible.length;
		} catch (err) {
			if (this.inFlight.get(pane) !== batch) return 0;
			clearTimeout(timer);
			this.inFlight.delete(pane);
			const message = err instanceof Error ? err.message : String(err);
			// Re-queue if transient (e.g., pending prompt race), fail only if pane vanished.
			const isGone = /not found|no agent|exited|closed/i.test(message);
			this.db.markDeliveriesStatus(deliveryIds, isGone ? "failed" : "queued", { error: message });
			this.onChange();
			return 0;
		}
	}
}
