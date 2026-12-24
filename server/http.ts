import { randomBytes } from "node:crypto";
import { WindowBridge, WindowBridgeError } from "./bridge.ts";
import { IntercomDb } from "./db.ts";
import { handleMcpJsonRpc, LATEST_MCP_PROTOCOL_VERSION, type JsonRpcRequest, type McpCallerContext } from "./mcp.ts";
import {
	PROTOCOL_VERSION,
	dbPath,
	ensureDataDir,
	removeServerJsonIfOwned,
	writeServerJsonAtomic,
} from "./paths.ts";
import { IntercomService, type SpawnAgentInput, type AgentAction, type SendMessageInput } from "./service.ts";
import { importImage } from "./attachments.ts";
import { isSessionId, type RpcReply, type ServerInfo, type WindowEventPayload, type WindowSyncPayload } from "./types.ts";

export interface CompanionServerOptions {
	dataDir: string;
	pluginDir?: string;
	port?: number;
	host?: string;
	token?: string;
	heartbeatMs?: number;
	orphanTimeoutMs?: number;
	retryDelayMs?: number;
	maxRetryDelayMs?: number;
	agentPushTimeoutMs?: number;
	taskReapTtlMs?: number;
	taskReapMaxRetained?: number;
	writeServerFile?: boolean;
	onShutdown?: () => void;
}

export interface RunningCompanion {
	info: ServerInfo;
	service: IntercomService;
	bridge: WindowBridge;
	db: IntercomDb;
	stop: () => void;
}

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: {
			"content-type": "application/json; charset=utf-8",
			...extraHeaders,
		},
	});
}

async function readJsonBody<T = Record<string, unknown>>(req: Request): Promise<T> {
	const text = await req.text();
	if (!text.trim()) return {} as T;
	return JSON.parse(text) as T;
}

function numericHeader(req: Request, key: string): number | undefined {
	const raw = req.headers.get(key);
	if (raw === null) return undefined;
	const id = Number(raw);
	if (!/^\d+$/.test(raw) || !isSessionId(id) || (id === 0 && key !== "x-tern-session")) throw new Error("Invalid " + key);
	return id;
}

function requestSession(service: IntercomService, req: Request, pane?: number) {
	const block = numericHeader(req, "x-intercom-block");
	const session = numericHeader(req, "x-tern-session");
	if (block !== undefined) {
		const owner = service.bridge.sessionForPane(block);
		if (owner === undefined || (session !== undefined && session !== owner)) throw new Error("Block session is not bound");
		return service.resolveSession(pane, owner);
	}
	if (pane === undefined && session === undefined && service.bridge.hasNamedSessions()) throw new Error("Missing Tern session or caller pane");
	return service.resolveSession(pane, session);
}

function isAuthorized(req: Request, token: string): boolean {
	const h = req.headers.get("x-intercom-token");
	if (h && h === token) return true;
	const auth = req.headers.get("authorization");
	if (auth && auth.startsWith("Bearer ") && auth.slice(7).trim() === token) return true;
	return false;
}

export function startCompanionServer(opts: CompanionServerOptions): RunningCompanion {
	const dataDir = ensureDataDir(opts.dataDir);
	const host = opts.host ?? "127.0.0.1";
	const token = opts.token ?? randomBytes(32).toString("hex");
	const db = new IntercomDb(dbPath(dataDir));
	const bridge = new WindowBridge({ heartbeatMs: opts.heartbeatMs ?? 15_000 });
	const service = new IntercomService(db, bridge, {
		dataDir,
		pluginDir: opts.pluginDir,
		retryDelayMs: opts.retryDelayMs,
		maxRetryDelayMs: opts.maxRetryDelayMs,
		agentPushTimeoutMs: opts.agentPushTimeoutMs,
		taskReapTtlMs: opts.taskReapTtlMs,
		taskReapMaxRetained: opts.taskReapMaxRetained,
	});



	let lastTouchAt = Date.now();
	let stopped = false;
	const mcpSessions = new Map<string, McpCallerContext>();
	const mcpStreams = new Map<string, Set<(notification: Record<string, unknown>) => void>>();
	const unsubMcpEvents = service.onMcpEvent((ev) => {
		for (const [sid, emitters] of mcpStreams) {
			if (emitters.size === 0) continue;
			const ctx = mcpSessions.get(sid);
			if (!ctx) continue;
			const subs = ctx.subscriptions;
			const push = (notification: Record<string, unknown>) => {
				for (const send of emitters) send(notification);
			};
			if (ev.type === "inbox_message") {
				if (ctx.pane != null && ctx.pane === ev.targetPane) {
					push({
						jsonrpc: "2.0",
						method: "notifications/message",
						params: {
							level: "info",
							logger: "tern-intercom",
							data: {
								event: "inbox_message",
								message_id: ev.item.message_id,
								thread_id: ev.item.thread_id,
								from_pane: ev.item.from_pane,
								from_label: ev.item.from_label,
								kind: ev.item.kind,
								body: ev.item.body,
								created_at: ev.item.created_at,
							},
						},
					});
					if (subs?.has("intercom://inbox")) {
						push({
							jsonrpc: "2.0",
							method: "notifications/resources/updated",
							params: { uri: "intercom://inbox" },
						});
					}
				}
			} else if (ev.type === "history_updated") {
				if (subs?.has("intercom://history")) {
					push({
						jsonrpc: "2.0",
						method: "notifications/resources/updated",
						params: { uri: "intercom://history" },
					});
				}
			} else if (ev.type === "roster_updated") {
				if (subs?.has("intercom://roster")) {
					push({
						jsonrpc: "2.0",
						method: "notifications/resources/updated",
						params: { uri: "intercom://roster" },
					});
				}
			}
		}
	});

	const server = Bun.serve({
		hostname: host,
		port: opts.port ?? 0,
		idleTimeout: 255,
		fetch: async (req) => {
			const url = new URL(req.url);
			const path = url.pathname;
			const method = req.method.toUpperCase();

			// Unauthenticated health probe.
			if (method === "GET" && path === "/healthz") {
				return json({ ok: true, version: PROTOCOL_VERSION, pid: process.pid });
			}

			// Auth gate for all other routes.
			if (!isAuthorized(req, token)) {
				return json({ error: { code: "UNAUTHORIZED", message: "Missing or invalid X-Intercom-Token" } }, 401);
			}

			lastTouchAt = Date.now();

			try {
				// ---- Window Bridge ----
				if (method === "GET" && (path === "/bridge/stream" || path === "/api/hub/stream")) {

					let stream: ReadableStream<Uint8Array>;
					if (path === "/api/hub/stream") {
						const block = numericHeader(req, "x-intercom-block");
						const id = block !== undefined ? bridge.sessionForPane(block) : requestSession(service, req, numericHeader(req, "x-tern-pane"));
						stream = bridge.createHubStream(id === undefined ? undefined : service.getHubSnapshot(id), block);
					} else {
						const windowId = url.searchParams.get("window_id")?.trim() || "default";
						const connId = url.searchParams.get("conn_id")?.trim() || `${windowId}-${Date.now()}-${randomBytes(2).toString("hex")}`;
						stream = bridge.createSseStream(windowId, connId);
					}
					return new Response(stream, {
						status: 200,
						headers: {
							"content-type": "text/event-stream; charset=utf-8",
							"cache-control": "no-cache, no-transform",
							connection: "keep-alive",
						},
					});
				}

				if (method === "POST" && path === "/bridge/sync") {
					const body = await readJsonBody<WindowSyncPayload>(req);
					const hub = await service.handleWindowSync(body);
					return json({ ok: true, hub });
				}

				if (method === "POST" && path === "/bridge/event") {
					const body = await readJsonBody<WindowEventPayload>(req);
					await service.handleWindowEvent(body);
					return json({ ok: true });
				}

				if (method === "POST" && path === "/bridge/reply") {
					const body = await readJsonBody<RpcReply>(req);
					const matched = bridge.handleReply(body);
					return json({ ok: true, matched });
				}

				// ---- Direct Agent Extension Push Stream (omp extension) ----
				if (method === "GET" && path === "/api/agent/stream") {
					const headerPaneEarly = numericHeader(req, "x-tern-pane");
					const paneParam = url.searchParams.get("pane");
					const pane =
						paneParam && /^\d+$/.test(paneParam) && Number(paneParam) > 0
							? Number(paneParam)
							: headerPaneEarly;
					if (pane === undefined || pane <= 0) {
						return json({ error: { code: "BAD_REQUEST", message: "Missing numeric pane or X-Tern-Pane" } }, 400);
					}
					const encoder = new TextEncoder();
					let connId = "";
					let pingTimer: Timer | null = null;
					let closed = false;
					const cleanup = () => {
						if (closed) return;
						closed = true;
						if (pingTimer) {
							clearInterval(pingTimer);
							pingTimer = null;
						}
						if (connId) service.agentPush.detach(pane, connId);
					};
					req.signal.addEventListener("abort", cleanup, { once: true });
					const stream = new ReadableStream<Uint8Array>({
						start: (controller) => {
							const send = (event: string, data: unknown): boolean => {
								if (closed) return false;
								try {
									controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
									return true;
								} catch {
									cleanup();
									return false;
								}
							};
							const close = () => {
								cleanup();
								try {
									controller.close();
								} catch {
									// Already closed.
								}
							};
							connId = service.agentPush.attach(pane, send, close);
							controller.enqueue(encoder.encode(": connected\n\n"));
							send("ready", { conn_id: connId, pane });
							const hbMs = opts.heartbeatMs ?? 15_000;
							if (hbMs > 0) {
								pingTimer = setInterval(() => {
									try {
										controller.enqueue(encoder.encode(": ping\n\n"));
									} catch {
										cleanup();
									}
								}, hbMs);
							}
							// Deliver any messages queued while this agent pane was starting or reconnecting.
							void service.scheduler.flushPane(pane);
						},
						cancel: cleanup,
					});
					return new Response(stream, {
						status: 200,
						headers: {
							"content-type": "text/event-stream; charset=utf-8",
							"cache-control": "no-cache, no-transform",
							connection: "keep-alive",
						},
					});
				}

				if (method === "POST" && path === "/api/agent/ack") {
					const body = await readJsonBody<{ push_id?: string; ok?: boolean; receipt?: string; error?: string }>(req);
					if (typeof body.push_id !== "string" || !body.push_id.trim()) {
						return json({ error: { code: "BAD_REQUEST", message: "push_id is required" } }, 400);
					}
					const matched = service.agentPush.ack(body.push_id, {
						ok: body.ok !== false,
						receipt: typeof body.receipt === "string" ? body.receipt : undefined,
						error: typeof body.error === "string" ? body.error : undefined,
					});
					return json({ ok: true, matched });
				}

				// ---- Global Avatars (session-independent) ----
				if (method === "GET" && path === "/api/avatars") {
					return json({ ok: true, ...service.listAvatars() });
				}

				if (method === "POST" && path === "/api/avatars") {
					const body = await readJsonBody<{ key?: string; path?: string }>(req);
					if (typeof body.key !== "string" || !body.key.trim()) {
						throw new Error("key is required");
					}
					if (body.path !== undefined && (typeof body.path !== "string" || !body.path.trim())) {
						throw new Error("Expected an image path");
					}
					const res = await service.setAvatar(body.key, body.path);
					return json({ ok: true, ...res });
				}

				if (method === "POST" && path === "/api/avatars/reset") {
					const body = await readJsonBody<{ key?: string; all?: boolean }>(req);
					const res = service.resetAvatar({
						key: typeof body.key === "string" ? body.key : undefined,
						all: body.all === true,
					});
					return json({ ok: true, ...res });
				}

				const headerPane = numericHeader(req, "x-tern-pane");
				// The host supervisor probes status without a pane; it must not see any room data.
				const probe = path === "/api/status" && headerPane === undefined && !req.headers.has("x-tern-session");
				if (probe) return json({ ok: true, version: PROTOCOL_VERSION, pid: process.pid });
				const sessionId = path === "/mcp" || path === "/api/shutdown" ? null : requestSession(service, req, headerPane);

				// ---- Status & Lifecycle ----
				if (method === "GET" && path === "/api/status") {
					const hub = service.getHubSnapshot(sessionId);
					return json({
						ok: true,
						version: PROTOCOL_VERSION,
						pid: process.pid,
						windows: bridge.listConnections(sessionId),
						counts: hub.counts,
						settings: hub.settings,
					});
				}

				if (method === "POST" && path === "/api/shutdown") {
					setTimeout(() => stop(), 50);
					return json({ ok: true, shutting_down: true });
				}

				if (method === "GET" && path === "/api/hub") {
					return json(service.getHubSnapshot(sessionId));
				}

				// ---- Agents ----
				if (method === "GET" && path === "/api/agents") {
					const refresh = url.searchParams.get("refresh") === "1";
					const includeExited = url.searchParams.get("all") === "1";
					const agents = await service.listAgents({ refresh, aliveOnly: !includeExited }, sessionId);
					return json({ agents });
				}

				if (method === "POST" && path === "/api/agents/register") {
					const body = await readJsonBody<{
						pane: number;
						parent?: number | string | null;
						alias?: string | null;
						role?: string | null;
						tags?: string[];
						muted?: boolean;
						cwd?: string | null;
					}>(req);
					const agent = service.registerAgent(body, sessionId);
					return json({ ok: true, agent });
				}

				if (method === "POST" && path === "/api/agents/spawn") {
					const body = await readJsonBody<SpawnAgentInput>(req);
					const spawned = await service.spawnAgent({ ...body, caller_pane: headerPane }, sessionId);
					return json({ ok: true, ...spawned });
				}

				if ((method === "GET" || method === "POST") && path === "/api/agents/status") {
					const body = method === "POST" ? await readJsonBody<{ target?: number | string; refresh?: boolean }>(req) : {};
					const target =
						body.target ??
						(() => {
							const q = url.searchParams.get("target") ?? url.searchParams.get("pane") ?? url.searchParams.get("alias");
							if (q === null) return undefined;
							return /^\d+$/.test(q) ? Number(q) : q;
						})();
					if (target === undefined || String(target).trim() === "") {
						throw new Error("target (pane or alias) is required");
					}
					const refresh = method === "POST" ? body.refresh === true : url.searchParams.get("refresh") === "1";
					const status = await service.getAgentStatus({ target, refresh }, sessionId);
					return json({ ok: true, ...status });
				}

				if (method === "POST" && path === "/api/agents/wait") {
					const body = await readJsonBody<{
						target: number | string;
						timeout_ms?: number;
						return_on_waiting_input?: boolean;
						include_output?: boolean;
						notify_carly?: string;
					}>(req);
					if (body.target === undefined || String(body.target).trim() === "") {
						throw new Error("target (pane or alias) is required");
					}
					const res = await service.waitAgent(body, sessionId);
					return json({ ok: true, ...res });
				}

				if (method === "POST" && path === "/api/agents/read") {
					const body = await readJsonBody<{
						target: number | string;
						last?: number;
						lines?: number;
						max_chars?: number;
					}>(req);
					const res = await service.readAgent(body, sessionId);
					return json({ ok: true, ...res });
				}

				if (method === "POST" && path === "/api/agents/control") {
					const body = await readJsonBody<{
						target: number | string;
						action: AgentAction;
					}>(req);
					const res = await service.controlAgent(body, sessionId);
					return json(res);
				}

				if (method === "POST" && path === "/api/agents/focus-any") {
					const body = await readJsonBody<{ pane?: number }>(req);
					const pane = typeof body.pane === "number" ? body.pane : Number(body.pane);
					const res = await service.focusAgentAcrossSessions(pane);
					return json(res);
				}

				if (method === "POST" && path === "/api/briefing") {
					const body = await readJsonBody<{ instructions?: string | null }>(req);
					const res = await service.requestBriefing(sessionId, body.instructions ?? undefined);
					return json({ ok: true, ...res });
				}

				if (method === "POST" && path === "/api/carly/briefing") {
					const body = await readJsonBody<{ summary?: string; author?: string }>(req);
					const briefing = service.publishBriefing(String(body.summary ?? ""), body.author);
					return json({ ok: true, briefing });
				}

				if (method === "GET" && path === "/api/resources") {
					const resources = service.listResources(sessionId);
					return json({ ok: true, count: resources.length, resources });
				}

				if (method === "POST" && path === "/api/resources/read") {
					const body = await readJsonBody<{ ref?: string; lines?: number; from?: number; max_chars?: number }>(req);
					const res = await service.readResource(
						{
							ref: String(body.ref ?? ""),
							lines: typeof body.lines === "number" ? body.lines : undefined,
							from: typeof body.from === "number" ? body.from : undefined,
							max_chars: typeof body.max_chars === "number" ? body.max_chars : undefined,
						},
						sessionId,
					);
					return json({ ok: true, ...res });
				}

				// ---- Messages ----
				if (method === "POST" && path === "/api/attachments/image") {
					const body = await readJsonBody<{ path?: string }>(req);
					if (body.path !== undefined && (typeof body.path !== "string" || !body.path.trim())) {
						throw new Error("Expected an image path");
					}
					const image = await importImage(dataDir, body.path);
					db.recordAttachment(image.id, sessionId);
					return json(image);
				}

				if (method === "POST" && path === "/api/history/clear") {
					const body = await readJsonBody(req);
					if (body.confirm !== true || sessionId === null) throw new Error("Confirm a specific Tern session before clearing history");
					return json({ ok: true, ...service.clearHistory(sessionId) });
				}

				if (method === "POST" && path === "/api/carly/reply") {
					const body = await readJsonBody(req);
					if (typeof body.message_id !== "string" || typeof body.body !== "string" || !body.body.trim()) {
						throw new Error("Carly reply requires message_id and body");
					}
					return json({ ok: true, ...await service.replyAsCarly(body.message_id, body.body, sessionId) });
				}

				if (method === "GET" && path === "/api/carly/inbox") {
					const messages = db.listCarlyInbox(sessionId, {
						thread_id: url.searchParams.get("thread_id") ?? undefined,
						unread_only: url.searchParams.get("unread_only") !== "0",
						limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
					});
					return json({ ok: true, count: messages.length, messages });
				}

				if (method === "POST" && (path === "/api/messages/send" || path === "/api/carly/send")) {
					const body = await readJsonBody<Record<string, unknown>>(req);
					const fromCarly = path === "/api/carly/send";
					const res = await service.sendMessage({
						from_pane: fromCarly ? null : headerPane ?? (typeof body.from_pane === "number" ? body.from_pane : null),
						from_label: typeof body.from_label === "string" ? body.from_label : undefined,
						to: body.to as number | string,
						targets: body.targets as (number | string)[] | undefined,
						task: body.task as SendMessageInput["task"],
						meta: body.meta as Record<string, unknown> | undefined,
						body: String(body.body ?? ""),
						kind: body.kind as never,
						thread_id: typeof body.thread_id === "string" ? body.thread_id : undefined,
						in_reply_to: typeof body.in_reply_to === "string" ? body.in_reply_to : undefined,
						idempotency_key: typeof body.idempotency_key === "string" ? body.idempotency_key : undefined,
						human: body.human === true,
					}, sessionId, fromCarly ? "carly" : req.headers.has("x-intercom-block") ? "chat" : undefined);
					return json({ ok: true, ...res });
				}

				if ((method === "GET" || method === "POST") && path === "/api/messages/status") {
					const body = method === "POST" ? await readJsonBody<{ message_id?: string }>(req) : {};
					const messageId =
						typeof body.message_id === "string"
							? body.message_id
							: (url.searchParams.get("message_id") ?? "");
					const res = service.getMessageStatus(messageId, sessionId);
					return json({ ok: true, ...res });
				}

				if (method === "GET" && path === "/api/messages/inbox") {
					const paneStr = url.searchParams.get("pane");
					const pane = paneStr && /^\d+$/.test(paneStr) ? Number(paneStr) : headerPane ?? undefined;
					const items = service.getInbox({
						pane,
						alias: url.searchParams.get("alias") ?? undefined,
						thread_id: url.searchParams.get("thread_id") ?? undefined,
						unread_only: url.searchParams.get("unread_only") !== "0",
						limit: url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : undefined,
					}, sessionId);
					return json({ ok: true, count: items.length, messages: items });
				}

				if (method === "GET" && path === "/api/messages/activity") {
					const paneStr = url.searchParams.get("pane");
					const pane = paneStr && /^\d+$/.test(paneStr) ? Number(paneStr) : headerPane ?? undefined;
					if (pane === undefined) throw new Error("pane or X-Tern-Pane is required");
					const limitStr = url.searchParams.get("limit");
					const activity = service.getUnreadActivity(pane, sessionId, {
						onlyUnnoticed: url.searchParams.get("only_unnoticed") === "1",
						maxThreads: limitStr && /^\d+$/.test(limitStr) ? Number(limitStr) : undefined,
					});
					return json({ ok: true, pane, session_id: sessionId, ...activity });
				}

				if (method === "POST" && (path === "/api/messages/read" || path === "/api/messages/ack")) {
					const body = await readJsonBody<{
						pane?: number;
						message_ids?: string[];
						thread_id?: string;
						thread_ids?: string[];
						all?: boolean;
					}>(req);
					const res = service.markRead(
						{
							pane: body.pane ?? headerPane ?? undefined,
							message_ids: Array.isArray(body.message_ids) ? body.message_ids.map(String) : undefined,
							thread_id: typeof body.thread_id === "string" ? body.thread_id : undefined,
							thread_ids: Array.isArray(body.thread_ids) ? body.thread_ids.map(String) : undefined,
							all: body.all === true,
						},
						sessionId,
					);
					return json({ ok: true, ...res });
				}

				if (method === "POST" && path === "/api/messages/wait") {
					const body = await readJsonBody<{
						pane?: number;
						thread_id: string;
						after_message_id?: string;
						timeout_ms?: number;
					}>(req);
					const item = await service.waitReply({
						thread_id: body.thread_id,
						pane: body.pane ?? headerPane ?? undefined,
						after_message_id: body.after_message_id,
						timeout_ms: body.timeout_ms,
					}, sessionId);
					return json({ ok: true, received: item !== null, message: item });
				}

				if (method === "POST" && path === "/api/messages/flush") {
					const body = await readJsonBody<{ pane?: number }>(req);
					const res = await service.flushQueued(body.pane, sessionId);
					return json({ ok: true, ...res });
				}

				// ---- Settings ----
				if (method === "POST" && path === "/api/settings") {
					const body = await readJsonBody<{
						auto_push_paused?: boolean;
						default_board_path?: string | null;
					}>(req);
					const settings = service.updateSettings(body, sessionId);
					return json({ ok: true, settings });
				}

				// ---- Board ----
				if (method === "GET" && path === "/api/board/list") {
					return json({ ok: true, ...(await service.listBoards(sessionId)) });
				}

				if (method === "POST" && path === "/api/board/open") {
					const body = await readJsonBody<{
						path: string;
						how?: "default" | "beside" | "below" | "tab" | "pip" | "preview";
						set_default?: boolean;
					}>(req);
					return json({ ok: true, ...(await service.openBoard(body, sessionId)) });
				}

				if (method === "POST" && path === "/api/board/read") {
					const body = await readJsonBody<{ board?: string | number; rows?: number; from?: number; max_chars?: number }>(req);
					const snap = await service.readBoard({ ...body, caller_pane: headerPane }, sessionId);
					return json({ ok: true, snapshot: snap });
				}

				if (method === "POST" && path === "/api/board/add") {
					const body = await readJsonBody<Record<string, unknown>>(req);
					const res = await service.addBoardCard({
						board: body.board as string | number | undefined,
						caller_pane: headerPane,
						lane: String(body.lane ?? ""),
						text: String(body.text ?? ""),
						tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
						due: typeof body.due === "string" ? body.due : undefined,
						subtasks: Array.isArray(body.subtasks) ? (body.subtasks as string[]) : undefined,
						notify: body.notify === true,
						from_label: typeof body.from_label === "string" ? body.from_label : undefined,
					}, sessionId);
					return json({ ok: true, ...res });
				}

				if (method === "POST" && path === "/api/board/update") {
					const body = await readJsonBody<Record<string, unknown>>(req);
					const res = await service.updateBoardCard({
						board: body.board as string | number | undefined,
						caller_pane: headerPane,
						op: typeof body.op === "string" ? (body.op as "move" | "check" | "edit" | "close" | "remove" | "update") : undefined,
						card: typeof body.card === "string" ? body.card : undefined,
						card_id: typeof body.card_id === "string" ? body.card_id : undefined,
						card_match: typeof body.card_match === "string" ? body.card_match : undefined,
						lane: typeof body.lane === "string" ? body.lane : undefined,
						position: typeof body.position === "number" ? body.position : undefined,
						done: typeof body.done === "boolean" ? body.done : undefined,
						text: typeof body.text === "string" ? body.text : undefined,
						tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
						due: typeof body.due === "string" || body.due === false ? body.due : undefined,
						notify: body.notify === true,
						from_label: typeof body.from_label === "string" ? body.from_label : undefined,
					}, sessionId);
					return json(res);
				}

				if (method === "POST" && path === "/api/board/claim") {
					const body = await readJsonBody<Record<string, unknown>>(req);
					const res = await service.claimBoardCard({
						board: body.board as string | number | undefined,
						caller_pane: headerPane,
						card: typeof body.card === "string" ? body.card : undefined,
						card_id: typeof body.card_id === "string" ? body.card_id : undefined,
						card_match: typeof body.card_match === "string" ? body.card_match : undefined,
						owner: typeof body.owner === "string" ? body.owner : undefined,
						lane: typeof body.lane === "string" ? body.lane : undefined,
						notify_to: typeof body.notify_to === "string" ? body.notify_to : undefined,
						from_label: typeof body.from_label === "string" ? body.from_label : undefined,
					}, sessionId);
					return json(res);
				}

				if (method === "POST" && path === "/api/board/lane") {
					const body = await readJsonBody<Record<string, unknown>>(req);
					const res = await service.manageBoardLane({
						board: body.board as string | number | undefined,
						caller_pane: headerPane,
						op: body.op as "add" | "rename" | "remove",
						title: typeof body.title === "string" ? body.title : undefined,
						lane: typeof body.lane === "string" ? body.lane : undefined,
						position: typeof body.position === "number" ? body.position : undefined,
					}, sessionId);
					return json({ ok: true, ...res });
				}

				// ---- Whiteboard & Hub ----
				if (method === "POST" && path === "/api/whiteboard") {
					const body = await readJsonBody<Record<string, unknown>>(req);
					const res = await service.whiteboard({
						op: body.op as "open" | "read" | "edit",
						pane: body.pane as number | string | undefined,
						how: typeof body.how === "string" ? body.how : undefined,
						focus: typeof body.focus === "boolean" ? body.focus : undefined,
						query: body.query as Record<string, unknown> | undefined,
						edits: body.edits as Array<Record<string, unknown>> | undefined,
					}, sessionId);
					return json({ ok: true, ...res });
				}

				if (method === "POST" && path === "/api/hub/open") {
					const body = await readJsonBody<{ how?: string; focus?: boolean }>(req);
					const res = await service.openDashboard(body, sessionId);
					return json({ ok: true, ...res });
				}

				// ---- Streamable HTTP MCP Endpoint ----
				if (path === "/mcp") {
					if (method === "DELETE") {
						const sid = req.headers.get("mcp-session-id");
						if (sid) {
							const closed = mcpSessions.get(sid);
							mcpSessions.delete(sid);
							mcpStreams.delete(sid);
							if (closed?.external && closed.pane != null) {
								await service.unregisterExternalAgent(closed.pane);
							}
						}
						return new Response(null, { status: 204 });
					}
					if (method === "GET") {
						const sid = req.headers.get("mcp-session-id");
						if (!sid) {
							return json({ error: "Missing Mcp-Session-Id header for MCP SSE stream" }, 400);
						}
						const sessionCtx = mcpSessions.get(sid);
						if (!sessionCtx) {
							return json({ error: "Unknown MCP session" }, 404);
						}
						const encoder = new TextEncoder();
						let eventSeq = 0;
						let pingTimer: Timer | null = null;
						let emitFn: ((notification: Record<string, unknown>) => void) | null = null;
						const stream = new ReadableStream<Uint8Array>({
							start: (controller) => {
								const emitters = mcpStreams.get(sid) ?? new Set();
								mcpStreams.set(sid, emitters);
								emitFn = (notification: Record<string, unknown>) => {
									try {
										eventSeq++;
										controller.enqueue(
											encoder.encode(`id: ${eventSeq}\nevent: message\ndata: ${JSON.stringify(notification)}\n\n`),
										);
									} catch {
										if (emitFn) emitters.delete(emitFn);
									}
								};
								emitters.add(emitFn);
								controller.enqueue(encoder.encode(": connected\n\n"));
								const hbMs = opts.heartbeatMs ?? 15_000;
								if (hbMs > 0) {
									pingTimer = setInterval(() => {
										try {
											controller.enqueue(encoder.encode(": ping\n\n"));
										} catch {
											if (pingTimer) clearInterval(pingTimer);
										}
									}, hbMs);
								}
							},
							cancel: () => {
								if (pingTimer) clearInterval(pingTimer);
								if (emitFn) mcpStreams.get(sid)?.delete(emitFn);
							},
						});
						return new Response(stream, {
							status: 200,
							headers: {
								"content-type": "text/event-stream; charset=utf-8",
								"cache-control": "no-cache, no-transform",
								connection: "keep-alive",
								"mcp-session-id": sid,
								"mcp-protocol-version": sessionCtx.protocolVersion ?? LATEST_MCP_PROTOCOL_VERSION,
							},
						});
					}
					if (method === "POST") {
						const payload = await readJsonBody<JsonRpcRequest | JsonRpcRequest[]>(req);
						let sid = req.headers.get("mcp-session-id") ?? undefined;
						const existing = sid ? mcpSessions.get(sid) : undefined;
						if (sid && !existing) return json({ error: "Unknown MCP session" }, 404);
						if (existing?.pane != null && headerPane !== undefined && existing.pane !== headerPane) {
							return json({ error: "MCP caller pane mismatch" }, 403);
						}
						const headerCwd = req.headers.get("x-intercom-cwd")?.trim() || null;
						const headerClientId = req.headers.get("x-intercom-client-id")?.trim() || null;
						const ctx: McpCallerContext = existing ?? {
							pane: null,
							cwd: headerCwd,
							clientId: headerClientId,
						};
						ctx.pane ??= headerPane ?? null;
						if (headerCwd && !ctx.cwd) ctx.cwd = headerCwd;
						if (headerClientId && !ctx.clientId) ctx.clientId = headerClientId;
						if (!sid && (Array.isArray(payload) ? payload.some(item => item.method === "initialize") : payload.method === "initialize")) {
							sid = "mcp_" + randomBytes(16).toString("hex");
							mcpSessions.set(sid, ctx);
						}
						const mcpHeaders: Record<string, string> = {
							"mcp-protocol-version": ctx.protocolVersion ?? LATEST_MCP_PROTOCOL_VERSION,
							...(sid ? { "mcp-session-id": sid } : {}),
						};
						if (Array.isArray(payload)) {
							const responses = [];
							for (const item of payload) {
								const resp = await handleMcpJsonRpc(service, item, ctx);
								if (resp) responses.push(resp);
							}
							if (!responses.length) return new Response(null, { status: 202, headers: mcpHeaders });
							return json(responses, 200, mcpHeaders);
						}
						const resp = await handleMcpJsonRpc(service, payload, ctx);
						if (!resp) return new Response(null, { status: 202, headers: mcpHeaders });
						return json(resp, 200, mcpHeaders);
					}
				}

				return json({ error: { code: "NOT_FOUND", message: `Unknown route ${method} ${path}` } }, 404);
			} catch (err) {
				if (err instanceof WindowBridgeError) {
					const status = err.code === "NO_WINDOW" ? 503 : err.code === "RPC_TIMEOUT" ? 504 : 502;
					return json({ error: { code: err.code, message: err.message } }, status);
				}
				return json(
					{ error: { code: "BAD_REQUEST", message: err instanceof Error ? err.message : String(err) } },
					400,
				);
			}
		},
	});

	const info: ServerInfo = {
		version: PROTOCOL_VERSION,
		pid: process.pid,
		host,
		port: server.port ?? 0,
		token,
		started_at: new Date().toISOString(),
	};

	if (opts.writeServerFile !== false) {
		writeServerJsonAtomic(dataDir, info);
	}

	let orphanTimer: Timer | null = null;
	const orphanTimeoutMs = opts.orphanTimeoutMs ?? 90_000;
	if (orphanTimeoutMs > 0) {
		orphanTimer = setInterval(() => {
			if (bridge.connectionCount() === 0 && Date.now() - lastTouchAt > orphanTimeoutMs) {
				stop();
			}
		}, Math.min(15_000, Math.max(1_000, Math.floor(orphanTimeoutMs / 3))));
	}

	const stop = () => {
		if (stopped) return;
		stopped = true;
		unsubMcpEvents();
		mcpStreams.clear();
		if (orphanTimer) {
			clearInterval(orphanTimer);
			orphanTimer = null;
		}
		server.stop(true);
		service.destroy();
		if (opts.writeServerFile !== false) {
			removeServerJsonIfOwned(dataDir, process.pid, token);
		}
		opts.onShutdown?.();
	};

	return { info, service, bridge, db, stop };
}
