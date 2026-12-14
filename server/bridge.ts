import { makeId } from "./db.ts";
import type { HubSnapshot, RpcReply, RpcRequest, WindowSyncPayload } from "./types.ts";

export interface WindowConnection {
	windowId: string;
	connId: string;
	ownedPanes: Set<number>;
	focusedPane: number | null;
	lastActiveAt: number;
	connectedAt: number;
	sendFrame: (event: string, data: unknown) => boolean;
	sendComment: (comment: string) => boolean;
	close: () => void;
}

interface PendingRpc {
	id: string;
	method: string;
	connId: string;
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	timer: Timer;
}

export class WindowBridgeError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "WindowBridgeError";
		this.code = code;
	}
}

export class WindowBridge {
	private readonly connections = new Map<string, WindowConnection>();
	// Host blocks observe snapshots only. They must never participate in window RPC routing.
	private readonly observers = new Set<ReadableStreamDefaultController<Uint8Array>>();
	private readonly pending = new Map<string, PendingRpc>();
	private readonly encoder = new TextEncoder();
	private readonly heartbeatMs: number;
	private readonly hubDebounceMs: number;
	private heartbeatTimer: Timer | null = null;
	private hubDebounceTimer: Timer | null = null;
	private pendingHubProvider: (() => HubSnapshot) | null = null;

	constructor(opts: { heartbeatMs?: number; hubDebounceMs?: number } = {}) {
		this.heartbeatMs = opts.heartbeatMs ?? 15_000;
		this.hubDebounceMs = opts.hubDebounceMs ?? 150;
		if (this.heartbeatMs > 0) {
			this.heartbeatTimer = setInterval(() => {
				if (this.observers.size) this.publishToObservers(": ping\n\n");
				for (const [connId, conn] of this.connections) {
					const ok = conn.sendComment("ping");
					if (!ok) {
						this.removeConnection(connId);
					}
				}
			}, this.heartbeatMs);
		}
	}

	destroy(): void {
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
		if (this.hubDebounceTimer) {
			clearTimeout(this.hubDebounceTimer);
			this.hubDebounceTimer = null;
		}
		for (const conn of this.connections.values()) {
			conn.close();
		}
		this.connections.clear();
		for (const observer of this.observers) observer.close();
		this.observers.clear();
		for (const p of this.pending.values()) {
			clearTimeout(p.timer);
			p.reject(new WindowBridgeError("SHUTDOWN", "companion shutting down"));
		}
		this.pending.clear();
	}

	connectionCount(): number {
		return this.connections.size;
	}

	listConnections(): Array<{
		window_id: string;
		conn_id: string;
		owned_panes: number[];
		focused_pane: number | null;
		last_active_at: number;
	}> {
		return [...this.connections.values()].map((c) => ({
			window_id: c.windowId,
			conn_id: c.connId,
			owned_panes: [...c.ownedPanes],
			focused_pane: c.focusedPane,
			last_active_at: c.lastActiveAt,
		}));
	}

	/**
	 * Creates a ReadableStream for an incoming SSE connection from window.luau.
	 * Replaces any earlier connection sharing the same window_id? No — only same conn_id,
	 * because multiple connections during reload overlap briefly until the old VM drops.
	 */
	createSseStream(windowId: string, connId: string, initialHub?: HubSnapshot): ReadableStream<Uint8Array> {
		let closed = false;
		let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

		const enqueue = (text: string): boolean => {
			if (closed || !controllerRef) return false;
			try {
				controllerRef.enqueue(this.encoder.encode(text));
				return true;
			} catch {
				closed = true;
				return false;
			}
		};

		const stream = new ReadableStream<Uint8Array>({
			start: (controller) => {
				controllerRef = controller;
				const now = Date.now();
				const conn: WindowConnection = {
					windowId,
					connId,
					ownedPanes: new Set<number>(),
					focusedPane: null,
					lastActiveAt: now,
					connectedAt: now,
					sendFrame: (event, data) => enqueue(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
					sendComment: (comment) => enqueue(`: ${comment}\n\n`),
					close: () => {
						if (closed) return;
						closed = true;
						try {
							controllerRef?.close();
						} catch {
							// Already closed.
						}
					},
				};
				// Replace stale entry with identical connId if reconnecting.
				const old = this.connections.get(connId);
				if (old) old.close();
				this.connections.set(connId, conn);

				// Initial handshake ping + optional hub snapshot.
				conn.sendComment(`connected ${connId}`);
				if (initialHub) {
					conn.sendFrame("hub", initialHub);
				}
			},
			cancel: () => {
				closed = true;
				this.removeConnection(connId);
			},
		});

		return stream;
	}

	createHubStream(snapshot: HubSnapshot): ReadableStream<Uint8Array> {
		let observer: ReadableStreamDefaultController<Uint8Array>;
		return new ReadableStream<Uint8Array>({
			start: (controller) => {
				observer = controller;
				controller.enqueue(this.encoder.encode(`: connected\n\nevent: hub\ndata: ${JSON.stringify(snapshot)}\n\n`));
				this.observers.add(controller);
			},
			cancel: () => {
				this.observers.delete(observer);
			},
		});
	}

	private publishToObservers(frame: string): void {
		const data = this.encoder.encode(frame);
		for (const observer of this.observers) {
			// A slow client can reconnect to the latest snapshot instead of buffering old ones.
			if ((observer.desiredSize ?? 0) <= 0) {
				this.observers.delete(observer);
				observer.close();
			} else {
				observer.enqueue(data);
			}
		}
	}

	/** Register a synthetic in-memory connection (primarily for unit tests). */
	registerMockConnection(conn: WindowConnection): void {
		this.connections.set(conn.connId, conn);
	}

	removeConnection(connId: string): void {
		const existing = this.connections.get(connId);
		if (!existing) return;
		this.connections.delete(connId);
		existing.close();
		// Reject any RPCs currently awaiting this dropped connection.
		for (const [id, p] of this.pending) {
			if (p.connId === connId) {
				clearTimeout(p.timer);
				this.pending.delete(id);
				p.reject(new WindowBridgeError("WINDOW_DISCONNECTED", `window connection ${connId} disconnected`));
			}
		}
	}

	updateSync(payload: WindowSyncPayload): void {
		const now = Date.now();
		const conn = this.connections.get(payload.conn_id);
		if (!conn) return;
		conn.windowId = payload.window_id || conn.windowId;
		conn.lastActiveAt = payload.last_active_at ?? now;
		conn.focusedPane = payload.focused_pane ?? conn.focusedPane;
		if (Array.isArray(payload.agents)) {
			conn.ownedPanes = new Set(payload.agents.map((a) => a.pane).filter((p) => Number.isFinite(p)));
		}
		if (payload.focused_pane && Number.isFinite(payload.focused_pane)) {
			conn.ownedPanes.add(payload.focused_pane);
		}
	}

	noteWindowActivity(connId: string, opts: { pane?: number; removedPane?: number; activeAt?: number } = {}): void {
		const conn = this.connections.get(connId);
		if (!conn) return;
		if (opts.activeAt !== undefined) conn.lastActiveAt = opts.activeAt;
		if (opts.pane !== undefined && Number.isFinite(opts.pane)) {
			conn.ownedPanes.add(opts.pane);
		}
		if (opts.removedPane !== undefined) {
			conn.ownedPanes.delete(opts.removedPane);
		}
	}

	selectConnection(targetPane?: number): WindowConnection | null {
		if (this.connections.size === 0) return null;

		// Deduplicate stale connections per windowId by preferring the newest connectedAt.
		const activeByWindow = new Map<string, WindowConnection>();
		for (const conn of this.connections.values()) {
			const prev = activeByWindow.get(conn.windowId);
			if (!prev || conn.connectedAt > prev.connectedAt) {
				activeByWindow.set(conn.windowId, conn);
			}
		}
		const candidates = [...activeByWindow.values()];

		if (targetPane !== undefined) {
			const owners = candidates.filter((c) => c.ownedPanes.has(targetPane));
			if (owners.length > 0) {
				owners.sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.connectedAt - a.connectedAt);
				return owners[0] ?? null;
			}
		}

		// Global creation / fallback: pick the single most recently active window (tie-break: "default").
		candidates.sort((a, b) => {
			if (b.lastActiveAt !== a.lastActiveAt) return b.lastActiveAt - a.lastActiveAt;
			if (a.windowId === "default" && b.windowId !== "default") return -1;
			if (b.windowId === "default" && a.windowId !== "default") return 1;
			return b.connectedAt - a.connectedAt;
		});
		return candidates[0] ?? null;
	}

	async callRpc<T = unknown>(
		method: string,
		params: Record<string, unknown> = {},
		opts: { pane?: number; timeoutMs?: number } = {},
	): Promise<T> {
		const conn = this.selectConnection(opts.pane);
		if (!conn) {
			throw new WindowBridgeError(
				"NO_WINDOW",
				"No Tern window is connected to tern-intercom. Ensure the tern-intercom plugin is linked and loaded in an open Tern window.",
			);
		}
		const id = makeId("rpc");
		const req: RpcRequest = { id, method, params };
		const timeoutMs = opts.timeoutMs ?? 20_000;

		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const timer = setTimeout(() => {
			this.pending.delete(id);
			reject(new WindowBridgeError("RPC_TIMEOUT", `Window RPC ${method} timed out after ${timeoutMs}ms`));
		}, timeoutMs);

		this.pending.set(id, {
			id,
			method,
			connId: conn.connId,
			resolve: (v) => resolve(v as T),
			reject,
			timer,
		});

		const sent = conn.sendFrame("rpc", req);
		if (!sent) {
			clearTimeout(timer);
			this.pending.delete(id);
			this.removeConnection(conn.connId);
			reject(new WindowBridgeError("WINDOW_DISCONNECTED", `Failed to send RPC ${method} to window ${conn.windowId}`));
		}
		return promise;
	}

	handleReply(reply: RpcReply): boolean {
		const pending = this.pending.get(reply.id);
		if (!pending) return false;
		clearTimeout(pending.timer);
		this.pending.delete(reply.id);
		if (reply.ok) {
			pending.resolve(reply.result);
		} else {
			pending.reject(
				new WindowBridgeError(reply.error?.code ?? "RPC_ERROR", reply.error?.message ?? "Window RPC failed"),
			);
		}
		return true;
	}

	scheduleHubBroadcast(provider: () => HubSnapshot): void {
		this.pendingHubProvider = provider;
		if (this.hubDebounceTimer) return;
		this.hubDebounceTimer = setTimeout(() => {
			this.hubDebounceTimer = null;
			const fn = this.pendingHubProvider;
			this.pendingHubProvider = null;
			if (!fn || (this.connections.size === 0 && this.observers.size === 0)) return;
			const snapshot = fn();
			if (this.observers.size) this.publishToObservers(`event: hub\ndata: ${JSON.stringify(snapshot)}\n\n`);
			for (const [connId, conn] of this.connections) {
				const ok = conn.sendFrame("hub", snapshot);
				if (!ok) {
					this.removeConnection(connId);
				}
			}
		}, this.hubDebounceMs);
	}
}
