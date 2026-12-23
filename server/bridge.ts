import { makeId } from "./db.ts";
import { isSessionId, type HubSnapshot, type RpcReply, type RpcRequest, type SessionId, type WindowSyncPayload } from "./types.ts";

type HubProvider = (sessionId: SessionId) => HubSnapshot;

export interface WindowConnection {
	windowId: string;
	connId: string;
	ownedPanes: Set<number>;
	sessionId?: SessionId;
	sessionIds?: Set<number>;
	paneSessions?: Map<number, number>;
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
	constructor(code: string, message: string, readonly notSent = false) {
		super(message);
		this.name = "WindowBridgeError";
		this.code = code;
	}
}

export class WindowBridge {
	private readonly connections = new Map<string, WindowConnection>();
	// Host blocks observe snapshots only. They must never participate in window RPC routing.
	private readonly observers = new Map<ReadableStreamDefaultController<Uint8Array>, { block?: number; sessionId?: SessionId }>();
	private readonly pending = new Map<string, PendingRpc>();
	private readonly encoder = new TextEncoder();
	private readonly heartbeatMs: number;
	private readonly hubDebounceMs: number;
	private heartbeatTimer: Timer | null = null;
	private hubDebounceTimer: Timer | null = null;
	private pendingHubProvider: HubProvider | null = null;

	constructor(opts: { heartbeatMs?: number; hubDebounceMs?: number } = {}) {
		this.heartbeatMs = opts.heartbeatMs ?? 15_000;
		this.hubDebounceMs = opts.hubDebounceMs ?? 150;
		if (this.heartbeatMs > 0) {
			this.heartbeatTimer = setInterval(() => {
				const ping = this.encoder.encode(": ping\n\n");
				for (const observer of this.observers.keys()) this.publish(observer, ping);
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
		for (const observer of this.observers.keys()) observer.close();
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

	listConnections(sessionId: SessionId): Array<{
		session_id: SessionId;
		window_id: string;
		conn_id: string;
		owned_panes: number[];
		focused_pane: number | null;
		last_active_at: number;
	}> {
		return [...this.connections.values()].filter(c => c.sessionId === sessionId).map((c) => ({
			session_id: sessionId,
			window_id: c.windowId,
			conn_id: c.connId,
			owned_panes: [...c.ownedPanes].filter(pane => (c.paneSessions?.get(pane) ?? null) === sessionId),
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

	createHubStream(snapshot?: HubSnapshot, block?: number): ReadableStream<Uint8Array> {
		let observer: ReadableStreamDefaultController<Uint8Array>;
		return new ReadableStream<Uint8Array>({
			start: (controller) => {
				observer = controller;
				const initial = snapshot ? `event: hub\ndata: ${JSON.stringify(snapshot)}\n\n` : "";
				controller.enqueue(this.encoder.encode(": connected\n\n" + initial));
				this.observers.set(controller, { block, sessionId: snapshot?.session_id });
			},
			cancel: () => {
				this.observers.delete(observer);
			},
		});
	}

	private publish(observer: ReadableStreamDefaultController<Uint8Array>, data: Uint8Array): void {
		// Reconnect slow clients rather than buffering old session data.
		if ((observer.desiredSize ?? 0) <= 0) {
			this.observers.delete(observer);
			observer.close();
		} else {
			observer.enqueue(data);
		}
	}

	sessionForPane(pane: number): number | undefined {
		let session: number | undefined;
		for (const conn of this.connections.values()) {
			const candidate = conn.paneSessions?.get(pane);
			if (candidate === undefined) continue;
			if (session !== undefined && candidate !== session) throw new Error("Pane session is changing");
			session = candidate;
		}
		return session;
	}

	hasNamedSessions(): boolean {
		for (const c of this.connections.values()) if (c.sessionId != null || c.sessionIds?.size) return true;
		return false;
	}

	endSession(id: number): void {
		for (const conn of this.connections.values()) {
			if (conn.sessionId === id) conn.sessionId = undefined;
			conn.sessionIds?.delete(id);
			for (const [pane, session] of conn.paneSessions ?? []) {
				if (session === id) {
					conn.paneSessions?.delete(pane);
					conn.ownedPanes.delete(pane);
				}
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

	updateSync(payload: WindowSyncPayload, sessionId: SessionId): void {
		const conn = this.connections.get(payload.conn_id);
		if (!conn) return;
		conn.windowId = payload.window_id || conn.windowId;
		conn.lastActiveAt = payload.last_active_at ?? Date.now();
		conn.focusedPane = payload.focused_pane ?? null;
		conn.sessionId = sessionId;
		conn.sessionIds = new Set(payload.session_ids?.filter(isSessionId));
		if (sessionId !== null) conn.sessionIds.add(sessionId);
		if (payload.pane_sessions || payload.agents) {
			const mapping = new Map<number, number>();
			const panes = new Set<number>();
			for (const row of payload.pane_sessions ?? []) {
				if (isSessionId(row.session)) mapping.set(row.pane, row.session);
			}
			for (const row of payload.agents ?? []) {
				panes.add(row.pane);
				if (isSessionId(row.session)) mapping.set(row.pane, row.session);
			}
			for (const [pane, id] of mapping) {
				panes.add(pane);
				conn.sessionIds.add(id);
			}
			conn.paneSessions = mapping;
			conn.ownedPanes = panes;
		}
		if (conn.focusedPane != null) conn.ownedPanes.add(conn.focusedPane);
	}

	noteWindowActivity(connId: string, opts: { pane?: number; removedPane?: number; activeAt?: number; current?: number; session?: number } = {}): void {
		const conn = this.connections.get(connId);
		if (!conn) return;
		if (opts.activeAt !== undefined) conn.lastActiveAt = opts.activeAt;
		if (opts.current !== undefined) conn.sessionId = opts.current;
		if (opts.pane !== undefined && Number.isFinite(opts.pane)) {
			conn.ownedPanes.add(opts.pane);
			if (opts.session !== undefined) conn.paneSessions?.set(opts.pane, opts.session);
		}
		if (opts.removedPane !== undefined) {
			conn.ownedPanes.delete(opts.removedPane);
			conn.paneSessions?.delete(opts.removedPane);
		}
	}

	selectConnection(targetPane?: number, sessionId?: SessionId, background = false): WindowConnection | null {
		if (this.connections.size === 0) return null;

		// Deduplicate stale connections per windowId by preferring the newest connectedAt.
		const activeByWindow = new Map<string, WindowConnection>();
		for (const conn of this.connections.values()) {
			const prev = activeByWindow.get(conn.windowId);
			if (!prev || conn.connectedAt >= prev.connectedAt) {
				activeByWindow.set(conn.windowId, conn);
			}
		}
		let candidates = [...activeByWindow.values()];
		if (sessionId !== undefined) {
			const visible = candidates.filter(c => (c.sessionId ?? null) === sessionId);
			candidates = visible.length || !background || sessionId === null ? visible
				: candidates.filter(c => c.sessionIds?.has(sessionId));
		}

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
		opts: { pane?: number; timeoutMs?: number; sessionId?: SessionId; connection?: WindowConnection } = {},
	): Promise<T> {
		const conn = opts.connection ?? this.selectConnection(opts.pane, opts.sessionId, method.startsWith("agents."));
		if (!conn) {
			throw new WindowBridgeError(
				"NO_WINDOW",
				opts.sessionId != null ? `No Tern window is available for session ${opts.sessionId}` : "No Tern window is connected to tern-intercom.",
			);
		}
		const id = makeId("rpc");
		if (opts.sessionId != null) params.session_id = opts.sessionId;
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
			reject(new WindowBridgeError("WINDOW_DISCONNECTED", `Failed to send RPC ${method} to window ${conn.windowId}`, true));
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

	noteSessionSwitch(connId: string, sessionId: number): void {
		const conn = this.connections.get(connId);
		if (!conn) return;
		conn.sessionId = sessionId;
		conn.sessionIds ??= new Set();
		conn.sessionIds.add(sessionId);
		conn.lastActiveAt = Date.now();
	}

	scheduleHubBroadcast(provider: HubProvider): void {
		this.pendingHubProvider = provider;
		if (this.hubDebounceTimer) return;
		this.hubDebounceTimer = setTimeout(() => {
			this.hubDebounceTimer = null;
			const fn = this.pendingHubProvider;
			this.pendingHubProvider = null;
			if (!fn || (this.connections.size === 0 && this.observers.size === 0)) return;
			const snapshots = new Map<SessionId, HubSnapshot>();
			const snapshot = (id: SessionId) => {
				let hub = snapshots.get(id);
				if (!hub) snapshots.set(id, hub = fn(id));
				return hub;
			};
			const frames = new Map<SessionId, Uint8Array>();
			for (const [observer, sub] of this.observers) {
				if (sub.block !== undefined) {
					const previous = sub.sessionId;
					try { sub.sessionId = this.sessionForPane(sub.block); }
					catch { sub.sessionId = undefined; }
					if (previous !== undefined && sub.sessionId === undefined) this.publish(observer, this.encoder.encode("event: unbound\ndata: {}\n\n"));
				}
				const id = sub.sessionId;
				if (id === undefined) continue;
				let data = frames.get(id);
				if (!data) frames.set(id, data = this.encoder.encode(`event: hub\ndata: ${JSON.stringify(snapshot(id))}\n\n`));
				this.publish(observer, data);
			}
			for (const [connId, conn] of this.connections) {
				if (conn.sessionId === undefined) continue;
				const ok = conn.sendFrame("hub", snapshot(conn.sessionId));
				if (!ok) {
					this.removeConnection(connId);
				}
			}
		}, this.hubDebounceMs);
	}
}
