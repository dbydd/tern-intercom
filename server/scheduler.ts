import type { AgentPushHub } from "./agent-push.ts";
import type { IntercomDb } from "./db.ts";
import { formatResourcesForPush } from "./resources.ts";
import { WindowBridgeError, type WindowBridge } from "./bridge.ts";
import type {
	AgentRecord,
	AgentState,
	DeliveryMode,
	InboxItem,
	MessageKind,
	RoomActivitySummary,
	SessionId,
} from "./types.ts";

interface InFlightBatch {
	sessionId: SessionId;
	deliveryIds: number[];
	working: boolean;
	pending: boolean;
	timer?: Timer;
}

interface ReplyWaiter {
	sessionId: SessionId;
	threadId: string;
	pane?: number;
	afterMessageId?: string;
	resolve: (item: InboxItem | null) => void;
	timer: Timer;
}

export function formatRoomActivity(
	activity: RoomActivitySummary,
	opts: { hasCurrentThread?: boolean; maxThreads?: number } = {},
): string | null {
	if (activity.newly_active_threads <= 0 || activity.threads.length === 0) return null;
	const maxThreads = Math.max(1, opts.maxThreads ?? 5);
	const shown = activity.threads.slice(0, maxThreads);
	const currentThreads = shown.filter((t) => t.in_current_batch);
	const otherThreadsCount = activity.newly_active_threads - currentThreads.length;

	let headline: string;
	if (currentThreads.length > 0 && otherThreadsCount === 0) {
		const totalEarlier = currentThreads.reduce((sum, t) => sum + t.unread_count, 0);
		const target = currentThreads.length === 1 ? currentThreads[0]!.thread_id : `${currentThreads.length} thread(s)`;
		headline = `${totalEarlier} earlier unread message(s) in ${target} since your last read`;
	} else if (currentThreads.length > 0 && otherThreadsCount > 0) {
		headline = `earlier unread in ${currentThreads.map((t) => t.thread_id).join(", ")} + ${otherThreadsCount} other thread(s) with new messages since your last read`;
	} else {
		const noun = opts.hasCurrentThread ? "other thread(s)" : "thread(s)";
		headline = `${activity.newly_active_threads} ${noun} with new messages since your last read`;
	}
	if (activity.older_unread_threads > 0) {
		headline += ` (+${activity.older_unread_threads} earlier unread)`;
	}

	const lines = shown.map((t) => {
		const primaryCount = t.in_current_batch
			? `${t.unread_count} earlier unread`
			: t.unread_count > t.new_since_notice
				? `${t.unread_count} unread (${t.new_since_notice} new)`
				: `${t.unread_count} new`;
		const countParts = [primaryCount];
		if (t.mentioned_count > 0) {
			countParts.push(`${t.mentioned_count} @you`);
		}
		const who = t.senders.length > 0 ? t.senders.join(", ") : t.latest_from;
		const subjectNorm = t.subject?.trim() || "";
		const subjectStem = subjectNorm.replace(/…$/, "");
		const previewStem = t.latest_preview.replace(/…$/, "");
		const sameTopic =
			!subjectNorm ||
			t.latest_preview.startsWith(subjectStem) ||
			subjectNorm.startsWith(previewStem);
		const latestActor = t.latest_to === "@note" ? `${t.latest_from} -> @note` : t.latest_from;
		const detail = sameTopic
			? `latest by ${latestActor}: "${t.latest_preview}"`
			: `topic: "${subjectNorm}" | latest by ${latestActor}: "${t.latest_preview}"`;
		return `- ${t.thread_id}: ${countParts.join(", ")} (${who}) | ${detail}`;
	});

	const omitted = activity.newly_active_threads - shown.length;
	if (omitted > 0) {
		lines.push(`- ... and ${omitted} more thread(s) with new messages (call intercom_whoami to list all)`);
	}

	const inspectHint =
		shown.length === 1 && omitted === 0 && activity.older_unread_threads === 0
			? `Inspect with intercom_history(thread_id="${shown[0]!.thread_id}") if relevant.`
			: activity.older_unread_threads > 0
				? `Inspect any thread with intercom_history(thread_id="...") if relevant, or intercom_whoami to list all unread threads.`
				: `Inspect any thread with intercom_history(thread_id="...") if relevant.`;

	return `[Blackboard activity — ${headline}]\n${lines.join("\n")}\n${inspectHint}`;
}

export function truncatePushBody(
	body: string,
	threadId: string,
	opts: { maxLines?: number; previewLines?: number; maxChars?: number } = {},
): string {
	const maxLines = opts.maxLines ?? 5;
	const previewLines = opts.previewLines ?? 3;
	const maxChars = opts.maxChars ?? 600;
	const normalized = body.replace(/\r\n/g, "\n").trim();
	if (!normalized) return body;
	const lines = normalized.split("\n");
	const chars = Array.from(normalized);
	if (lines.length <= maxLines && chars.length <= maxChars) return body;

	let preview = lines.slice(0, previewLines).join("\n");
	const previewChars = Array.from(preview);
	if (previewChars.length > maxChars) {
		preview = previewChars.slice(0, maxChars).join("") + "…";
	}
	const omittedLines = Math.max(0, lines.length - previewLines);
	const detail = omittedLines > 0 ? `+${omittedLines} lines omitted` : "truncated";
	return `${preview}\n... (${detail} — call intercom_history(thread_id="${threadId}") to read full message)`;
}

export function formatInboxDigest(pane: number, items: InboxItem[], activity?: RoomActivitySummary): string {
	const header = `[Intercom Inbox — ${items.length} message(s) for pane ${pane}]`;
	const sections = items.map((item, idx) => {
		const sender = item.from_pane ? `${item.from_label} (pane ${item.from_pane})` : item.from_label;
		const replyTag = item.in_reply_to ? ` | reply_to: ${item.in_reply_to}` : "";
		return [
			`${idx + 1}. [${item.message_id} | thread: ${item.thread_id} | from: ${sender} | kind: ${item.kind}${replyTag}]`,
			truncatePushBody(item.body, item.thread_id),
			...(item.meta.attachments ?? []).map((a, i) => `[Attachment ${i + 1} (${a.mime}, ${a.width}x${a.height}): ${a.path}]`),
			...formatResourcesForPush(item.meta.resources),
		].join("\n");
	});
	const latest = items[items.length - 1]!;
	const footer = `Reply with intercom_send(thread_id="${latest.thread_id}", in_reply_to="${latest.message_id}", body="...") if a reply is needed.`;
	const activityBlock = activity ? formatRoomActivity(activity, { hasCurrentThread: true, maxThreads: 5 }) : null;
	return activityBlock
		? `${header}\n---\n${sections.join("\n---\n")}\n---\n${footer}\n---\n${activityBlock}`
		: `${header}\n---\n${sections.join("\n---\n")}\n---\n${footer}`;
}

export class DeliveryScheduler {
	private readonly db: IntercomDb;
	private readonly bridge: WindowBridge;
	private readonly onChange: () => void;
	private readonly agentPush?: AgentPushHub;
	private readonly inFlight = new Map<number, InFlightBatch>();
	private readonly carlyInFlight = new Map<number, object>();
	private readonly retryTimers = new Map<number, { sessionId: SessionId; timer: Timer }>();
	private readonly retryBackoffMs = new Map<number, number>();
	private readonly waiters = new Map<string, ReplyWaiter>();
	private readonly inFlightTtlMs: number;
	private readonly retryDelayMs: number;
	private readonly maxRetryDelayMs: number;
	private readonly agentPushTimeoutMs: number;
	private waiterSeq = 0;

	constructor(
		db: IntercomDb,
		bridge: WindowBridge,
		onChange: () => void,
		opts: {
			inFlightTtlMs?: number;
			retryDelayMs?: number;
			maxRetryDelayMs?: number;
			agentPush?: AgentPushHub;
			agentPushTimeoutMs?: number;
		} = {},
	) {
		this.db = db;
		this.bridge = bridge;
		this.onChange = onChange;
		this.agentPush = opts.agentPush;
		this.inFlightTtlMs = opts.inFlightTtlMs ?? 12_000;
		this.retryDelayMs = Math.max(10, opts.retryDelayMs ?? 2_000);
		this.maxRetryDelayMs = Math.max(this.retryDelayMs, opts.maxRetryDelayMs ?? 5_000);
		this.agentPushTimeoutMs = Math.max(50, opts.agentPushTimeoutMs ?? 5_000);
	}

	private clearRetry(pane: number, resetBackoff = true): void {
		const entry = this.retryTimers.get(pane);
		if (entry) {
			clearTimeout(entry.timer);
			this.retryTimers.delete(pane);
		}
		if (resetBackoff) this.retryBackoffMs.delete(pane);
	}

	private scheduleRetry(pane: number, sessionId: SessionId): void {
		this.clearRetry(pane, false);
		const prev = this.retryBackoffMs.get(pane);
		const delay = prev === undefined
			? this.retryDelayMs
			: Math.min(this.maxRetryDelayMs, Math.round(prev * 1.5));
		this.retryBackoffMs.set(pane, delay);
		const timer = setTimeout(() => {
			this.retryTimers.delete(pane);
			void this.flushPane(pane, { sessionId });
		}, delay);
		this.retryTimers.set(pane, { sessionId, timer });
	}

	destroy(): void {
		this.cancel();
	}

	cancel(scope: { sessionId?: SessionId; pane?: number } = {}): void {
		if (scope.pane === undefined) {
			if (scope.sessionId === undefined) this.carlyInFlight.clear();
			else if (scope.sessionId !== null) this.carlyInFlight.delete(scope.sessionId);
		}
		for (const [pane, batch] of this.inFlight) {
			if (scope.sessionId !== undefined && batch.sessionId !== scope.sessionId) continue;
			if (scope.pane !== undefined && pane !== scope.pane) continue;
			clearTimeout(batch.timer);
			this.inFlight.delete(pane);
		}
		for (const [pane, retry] of this.retryTimers) {
			if (scope.sessionId !== undefined && retry.sessionId !== scope.sessionId) continue;
			if (scope.pane !== undefined && pane !== scope.pane) continue;
			clearTimeout(retry.timer);
			this.retryTimers.delete(pane);
			this.retryBackoffMs.delete(pane);
		}
		if (scope.pane !== undefined) {
			this.retryBackoffMs.delete(scope.pane);
		} else if (scope.sessionId === undefined) {
			this.retryBackoffMs.clear();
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
		{ threadId, target }: { threadId: string; target: AgentRecord },
	): { mode: DeliveryMode; skipPushBecauseWaiter: boolean } {
		if (kind === "reply" && this.hasActiveWaiter(threadId, target.pane, target.session_id)) {
			return { mode: "inbox_only", skipPushBecauseWaiter: true };
		}
		return { mode: "push_now", skipPushBecauseWaiter: false };
	}

	private delivered(pane: number, batch: InFlightBatch, extra: { transport?: string | null; receipt?: string | null } = {}): void {
		clearTimeout(batch.timer);
		this.inFlight.delete(pane);
		this.clearRetry(pane);
		this.db.markDeliveriesStatus(batch.deliveryIds, "delivered", {
			error: null,
			...(extra.transport !== undefined ? { transport: extra.transport } : {}),
			...(extra.receipt !== undefined ? { receipt: extra.receipt } : {}),
		});
		this.onChange();
		if (batch.pending) void this.flushPane(pane, { sessionId: batch.sessionId });
	}

	async onAgentStateChanged(pane: number, newState: AgentState): Promise<void> {
		const batch = this.inFlight.get(pane);
		if (newState === "exited") {
			this.clearRetry(pane);
			if (batch) {
				clearTimeout(batch.timer);
				this.inFlight.delete(pane);
				this.db.markDeliveriesStatus(batch.deliveryIds, "failed", { error: "agent exited" });
				this.onChange();
			}
			return;
		}
		if (newState === "waiting_input") {
			this.clearRetry(pane);
			return;
		}
		if (batch && newState === "working") {
			// A state event can beat the RPC reply. Never release the pane before admission.
			batch.working = true;
			if (batch.timer) this.delivered(pane, batch);
			return;
		}
		if (newState === "idle" || newState === "working") {
			// A repeated working snapshot is not evidence that the native slot is free.
			if (newState === "working" && this.retryTimers.has(pane)) return;
			this.clearRetry(pane, false);
			await this.flushPane(pane);
		}
	}

	// A busy pane can call MCP long before Tern frees its native prompt slot.
	// Claim only that caller's immediate deliveries while a refused push is backing off.
	takeRetryDigest(pane: number, sessionId: SessionId): string | null {
		if (this.retryTimers.get(pane)?.sessionId !== sessionId || this.inFlight.has(pane)) return null;
		const agent = this.db.getAgent(pane);
		if (!agent?.alive || agent.session_id !== sessionId || agent.muted ||
			agent.state === "waiting_input" || agent.state === "exited" ||
			this.db.getSettings(sessionId).auto_push_paused || this.db.isTaskPane(pane)) return null;
		const items = this.db.listQueuedPushDeliveries(pane);
		if (!items.length) return null;
		const digest = formatInboxDigest(pane, items);
		this.db.markDeliveriesStatus(items.map(item => item.delivery_id), "delivered", { error: null });
		this.clearRetry(pane);
		this.onChange();
		return digest;
	}

	async flushCarly(sessionId: SessionId): Promise<number> {
		if (sessionId === null || this.carlyInFlight.has(sessionId)) return 0;
		const run = {};
		this.carlyInFlight.set(sessionId, run);
		let pushed = 0;
		try {
			while (this.carlyInFlight.get(sessionId) === run && !this.db.getSettings(sessionId).auto_push_paused) {
				const connection = this.bridge.selectConnection(undefined, sessionId);
				if (!connection) break;
				const claim = this.db.claimNextCarlyMessage(sessionId);
				if (!claim) break;
				const msg = this.db.getMessage(claim.message_id, sessionId)!;
				try {
					const result = await this.bridge.callRpc<{ queued?: boolean }>("carly.ask", {
						message_id: msg.id, thread_id: msg.thread_id, body: msg.body,
						from_label: msg.from_label, from_pane: msg.from_pane, source: claim.source,
					}, { sessionId, connection, timeoutMs: 5_000 });
					if (this.carlyInFlight.get(sessionId) !== run) break;
					if (result?.queued !== true) throw new Error("Window did not confirm Carly enqueue");
					this.db.finishCarlyDispatch(msg.id, { queued: true });
					pushed++;
					this.onChange();
				} catch (err) {
					if (this.carlyInFlight.get(sessionId) !== run) break;
					// A timeout/disconnect after sending is ambiguous. Keep the inbox item but
					// don't auto-replay it into a second window that may start another turn.
					const retry = err instanceof WindowBridgeError && (err.notSent || [
						"SESSION_MISMATCH", "SESSION_UNAVAILABLE", "NO_WINDOW_CX", "UNKNOWN_METHOD", "CARLY_UNAVAILABLE",
					].includes(err.code));
					this.db.finishCarlyDispatch(msg.id, { error: err instanceof Error ? err.message : String(err), retry });
					this.onChange();
					break;
				}
			}
			return pushed;
		} finally {
			if (this.carlyInFlight.get(sessionId) === run) this.carlyInFlight.delete(sessionId);
		}
	}

	async flushAll(sessionId: SessionId, opts: { force?: boolean } = {}): Promise<number> {
		const agents = this.db.listAgents({ aliveOnly: true, sessionId });
		let pushedCount = 0;
		for (const agent of agents) {
			if (agent.state === "idle" || agent.state === "working") {
				pushedCount += await this.flushPane(agent.pane, { ...opts, sessionId });
			}
		}
		return pushedCount + await this.flushCarly(sessionId);
	}

	async flushPane(pane: number, opts: { sessionId?: SessionId; force?: boolean } = {}): Promise<number> {
		const agent = this.db.getAgent(pane);
		if (!agent || !agent.alive || agent.state === "exited") return 0;
		// External MCP agents pull deliveries via intercom_inbox / intercom_wait_reply, never Tern cx.agents:ask.
		if (agent.origin === "mcp_external") return 0;
		const sessionId = agent.session_id;
		if (opts.sessionId !== undefined && opts.sessionId !== sessionId) return 0;

		const current = this.inFlight.get(pane);
		if (current) {
			current.pending = true;
			return 0;
		}
		// NEVER clobber a human approval / question prompt.
		if (agent.state === "waiting_input") return 0;
		const eligible = this.db.listQueuedPushDeliveries(pane);
		if (eligible.length === 0) return 0;
		if (!opts.force && (agent.muted || this.db.getSettings(sessionId).auto_push_paused)) return 0;
		// Tern suppresses agent_finished when a second prompt is already queued.
		if (this.db.isTaskPane(pane)) return 0;

		const deliveryIds = eligible.map((e) => e.delivery_id);
		const excludeMessageIds: string[] = [];
		const currentThreadIds: string[] = [];
		for (const item of eligible) {
			excludeMessageIds.push(item.message_id);
			currentThreadIds.push(item.thread_id);
			const managedRoot = (item.meta as Record<string, unknown>).managed_post;
			if (typeof managedRoot === "string") excludeMessageIds.push(managedRoot);
		}
		const activity = this.db.getUnreadActivity(pane, sessionId, {
			excludeMessageIds,
			currentThreadIds,
			onlyUnnoticed: true,
			maxThreads: 5,
		});
		const digest = formatInboxDigest(pane, eligible, activity);

		const now = Date.now();
		this.db.markDeliveriesStatus(deliveryIds, "pushing", { incrementAttempts: true, pushedAt: now });

		const batch: InFlightBatch = { sessionId, deliveryIds, working: agent.state === "working", pending: false };
		this.inFlight.set(pane, batch);
		this.onChange();

		// Prefer direct in-process extension push (e.g. omp extension via pi.sendMessage) when connected.
		// Falls back transparently to Tern `cx.agents:ask` on disconnect, error, or ack timeout.
		if (this.agentPush?.hasConnection(pane)) {
			const pushAck = await this.agentPush.push(
				pane,
				{
					text: digest,
					items: eligible.map((item) => ({
						message_id: item.message_id,
						thread_id: item.thread_id,
						from_pane: item.from_pane,
						from_label: item.from_label,
						kind: item.kind,
						body: item.body,
						created_at: item.created_at,
					})),
				},
				this.agentPushTimeoutMs,
			);
			if (this.inFlight.get(pane) !== batch) return 0;
			if (pushAck.ok) {
				if (activity.newly_active_threads > 0 && activity.max_rowid > 0) {
					this.db.markActivityNoticed(pane, sessionId, activity.max_rowid);
				}
				this.delivered(pane, batch, {
					transport: "omp_extension",
					receipt: pushAck.receipt || "steered",
				});
				return eligible.length;
			}
		}

		let askRes: { status?: string; delivered?: boolean; transport?: string; error?: string | null } | undefined;
		try {
			askRes = await this.bridge.callRpc<{ status?: string; delivered?: boolean; transport?: string; error?: string | null }>(
				"agents.ask",
				{ pane, text: digest },
				{ pane, sessionId, timeoutMs: 10_000 },
			);
		} catch (err) {
			if (this.inFlight.get(pane) !== batch) return 0;
			this.inFlight.delete(pane);
			const code = err instanceof WindowBridgeError ? err.code : "";
			const message = err instanceof Error ? err.message : String(err);
			const isGone = code === "AGENT_EXITED" || /not found|no agent|exited|closed/i.test(message);
			const pending = code === "PROMPT_PENDING" || /pending prompt|待处理的提示词/i.test(message);
			// A prompt can leave Tern's slot mid-turn, without an idle state change.
			this.db.markDeliveriesStatus(deliveryIds, isGone ? "failed" : "queued", {
				error: message,
				transport: "agents_ask",
				receipt: isGone ? "exited" : pending ? "busy" : code || "error",
			});
			if (!isGone && (pending || code === "NOT_READY")) {
				this.scheduleRetry(pane, sessionId);
			} else {
				this.clearRetry(pane);
			}
			this.onChange();
			return 0;
		}

		if (this.inFlight.get(pane) !== batch) return 0;
		const askTransport = typeof askRes?.transport === "string" && askRes.transport ? askRes.transport : "agents_ask";
		const askReceipt = typeof askRes?.status === "string" && askRes.status ? askRes.status : "accepted";
		if (activity.newly_active_threads > 0 && activity.max_rowid > 0) {
			this.db.markActivityNoticed(pane, sessionId, activity.max_rowid);
		}
		if (batch.working) {
			// Already working: Tern can accept the prompt without another state transition.
			this.delivered(pane, batch, { transport: askTransport, receipt: askReceipt });
		} else {
			// Record admission transport/receipt while holding the pane until work starts.
			this.db.markDeliveriesStatus(deliveryIds, "pushing", {
				error: null,
				transport: askTransport,
				receipt: askReceipt,
			});
			// An idle submission holds the pane until work starts, even if the turn is too short to observe.
			batch.timer = setTimeout(() => this.delivered(pane, batch, { transport: askTransport, receipt: askReceipt }), this.inFlightTtlMs);
		}
		return eligible.length;
	}
}
