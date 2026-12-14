import type { IntercomDb } from "./db.ts";
import type { WindowBridge } from "./bridge.ts";
import type { AgentState, DeliveryMode, DeliveryPreference, InboxItem, MessageKind } from "./types.ts";

interface InFlightBatch {
	pane: number;
	deliveryIds: number[];
	messageIds: string[];
	startedAt: number;
	timer: Timer;
}

interface ReplyWaiter {
	id: string;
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
	const footer = `Reply with intercom_send(to="${latest.from_label}", thread_id="${latest.thread_id}", in_reply_to="${latest.message_id}", kind="reply", body="...") or acknowledge with intercom_ack(message_ids=[${idsList}]).`;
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
		for (const batch of this.inFlight.values()) {
			clearTimeout(batch.timer);
		}
		this.inFlight.clear();
		for (const w of this.waiters.values()) {
			clearTimeout(w.timer);
			w.resolve(null);
		}
		this.waiters.clear();
	}

	hasActiveWaiter(threadId: string, pane: number): boolean {
		for (const w of this.waiters.values()) {
			if (w.threadId === threadId && (w.pane === undefined || w.pane === pane)) {
				return true;
			}
		}
		return false;
	}

	waitForReply(opts: {
		thread_id: string;
		pane?: number;
		after_message_id?: string;
		timeout_ms?: number;
	}): Promise<InboxItem | null> {
		// Check if a reply already arrived in SQLite.
		const existing = this.db.findNewReplyInThread(opts.thread_id, {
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
			id,
			threadId: opts.thread_id,
			pane: opts.pane,
			afterMessageId: opts.after_message_id,
			resolve,
			timer,
		});
		return promise;
	}

	resolveWaiters(item: InboxItem): number {
		let resolved = 0;
		for (const [id, w] of this.waiters) {
			if (w.threadId !== item.thread_id) continue;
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
		opts: { threadId: string; targetPane: number },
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
		if (kind === "reply" && this.hasActiveWaiter(opts.threadId, opts.targetPane)) {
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

	async flushAllIdle(opts: { force?: boolean } = {}): Promise<number> {
		const agents = this.db.listAgents({ aliveOnly: true });
		let pushedCount = 0;
		for (const agent of agents) {
			if (agent.state === "idle") {
				const count = await this.flushPane(agent.pane, opts);
				pushedCount += count;
			}
		}
		return pushedCount;
	}

	async flushPane(pane: number, opts: { force?: boolean; allowBusyPushNow?: boolean } = {}): Promise<number> {
		const agent = this.db.getAgent(pane);
		if (!agent || !agent.alive || agent.state === "exited") return 0;

		// NEVER clobber a human approval / question prompt.
		if (agent.state === "waiting_input") return 0;

		const settings = this.db.getSettings();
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

		const deliveryIds = eligible.map((e) => e.delivery_id);
		const messageIds = eligible.map((e) => e.message_id);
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

		this.inFlight.set(pane, {
			pane,
			deliveryIds,
			messageIds,
			startedAt: now,
			timer,
		});
		this.onChange();

		try {
			await this.bridge.callRpc("agents.ask", { pane, text: digest }, { pane, timeoutMs: 10_000 });
			return eligible.length;
		} catch (err) {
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
