import { randomBytes } from "node:crypto";

export interface AgentPushItemSummary {
	message_id: string;
	thread_id: string;
	from_pane: number | null;
	from_label: string;
	kind: string;
	body: string;
	created_at: number;
}

export interface AgentPushPayload {
	push_id: string;
	pane: number;
	text: string;
	items: AgentPushItemSummary[];
}

export interface AgentPushAck {
	ok: boolean;
	receipt?: string;
	error?: string;
}

interface AgentConnection {
	connId: string;
	pane: number;
	send: (event: string, data: unknown) => boolean;
	close: () => void;
}

interface PendingPush {
	pane: number;
	connId: string;
	timer: Timer;
	resolve: (ack: AgentPushAck) => void;
}

/**
 * Direct SSE push channel for in-process agent extensions (e.g. omp extension).
 * Gives authoritative delivery receipts via `POST /api/agent/ack` and automatically
 * lets the scheduler fall back to Tern `cx.agents:ask` on disconnect or timeout.
 */
export class AgentPushHub {
	private readonly connections = new Map<number, AgentConnection>();
	private readonly pending = new Map<string, PendingPush>();
	private seq = 0;

	attach(pane: number, send: (event: string, data: unknown) => boolean, close: () => void): string {
		const connId = `ap_${++this.seq}`;
		const existing = this.connections.get(pane);
		if (existing) {
			this.failPendingForConnection(existing.connId, "agent push stream replaced");
			this.connections.delete(pane);
			try {
				existing.close();
			} catch {
				// Best-effort cleanup of stale stream.
			}
		}
		this.connections.set(pane, { connId, pane, send, close });
		return connId;
	}

	detach(pane: number, connId: string): void {
		this.failPendingForConnection(connId, "agent push stream disconnected");
		const active = this.connections.get(pane);
		if (active && active.connId === connId) {
			this.connections.delete(pane);
		}
	}

	hasConnection(pane: number): boolean {
		return this.connections.has(pane);
	}

	connectedCount(): number {
		return this.connections.size;
	}

	push(
		pane: number,
		payload: Omit<AgentPushPayload, "push_id" | "pane">,
		timeoutMs = 5_000,
	): Promise<AgentPushAck> {
		const conn = this.connections.get(pane);
		if (!conn) {
			return Promise.resolve({ ok: false, error: "no agent push connection" });
		}
		const pushId = `push_${randomBytes(8).toString("hex")}`;
		const wire: AgentPushPayload = {
			push_id: pushId,
			pane,
			text: payload.text,
			items: payload.items,
		};
		return new Promise<AgentPushAck>((resolve) => {
			const timer = setTimeout(() => {
				this.pending.delete(pushId);
				resolve({ ok: false, error: "agent push ack timed out" });
			}, Math.max(50, timeoutMs));

			this.pending.set(pushId, { pane, connId: conn.connId, timer, resolve });
			let sent = false;
			try {
				sent = conn.send("push", wire);
			} catch {
				sent = false;
			}
			if (!sent) {
				clearTimeout(timer);
				this.pending.delete(pushId);
				this.detach(pane, conn.connId);
				resolve({ ok: false, error: "agent push stream write failed" });
			}
		});
	}

	ack(pushId: string, result: AgentPushAck): boolean {
		const entry = this.pending.get(pushId);
		if (!entry) return false;
		clearTimeout(entry.timer);
		this.pending.delete(pushId);
		entry.resolve(result);
		return true;
	}

	destroy(): void {
		for (const [pushId, entry] of this.pending) {
			clearTimeout(entry.timer);
			this.pending.delete(pushId);
			entry.resolve({ ok: false, error: "companion stopped" });
		}
		for (const [pane, conn] of this.connections) {
			this.connections.delete(pane);
			try {
				conn.close();
			} catch {
				// Best effort.
			}
		}
	}

	private failPendingForConnection(connId: string, error: string): void {
		for (const [pushId, entry] of this.pending) {
			if (entry.connId !== connId) continue;
			clearTimeout(entry.timer);
			this.pending.delete(pushId);
			entry.resolve({ ok: false, error });
		}
	}
}
