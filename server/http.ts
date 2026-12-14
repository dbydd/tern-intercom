import { randomBytes } from "node:crypto";
import { WindowBridge, WindowBridgeError } from "./bridge.ts";
import { IntercomDb } from "./db.ts";
import { handleMcpJsonRpc, type JsonRpcRequest } from "./mcp.ts";
import {
	PROTOCOL_VERSION,
	dbPath,
	ensureDataDir,
	removeServerJsonIfOwned,
	writeServerJsonAtomic,
} from "./paths.ts";
import { IntercomService, type SpawnAgentInput, type AgentAction } from "./service.ts";
import { importImage } from "./attachments.ts";
import type { RpcReply, ServerInfo, WindowEventPayload, WindowSyncPayload } from "./types.ts";

export interface CompanionServerOptions {
	dataDir: string;
	port?: number;
	host?: string;
	token?: string;
	heartbeatMs?: number;
	orphanTimeoutMs?: number;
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

function parsePaneHeader(req: Request): number | null {
	const raw = req.headers.get("x-tern-pane")?.trim();
	if (!raw) return null;
	const n = Number(raw);
	return Number.isFinite(n) && n > 0 ? n : null;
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
	const service = new IntercomService(db, bridge, { dataDir });

	let lastTouchAt = Date.now();
	let stopped = false;
	const mcpSessions = new Map<string, { pane: number | null; createdAt: number }>();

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
					const snapshot = service.getHubSnapshot();
					let stream: ReadableStream<Uint8Array>;
					if (path === "/api/hub/stream") {
						stream = bridge.createHubStream(snapshot);
					} else {
						const windowId = url.searchParams.get("window_id")?.trim() || "default";
						const connId = url.searchParams.get("conn_id")?.trim() || `${windowId}-${Date.now()}-${randomBytes(2).toString("hex")}`;
						stream = bridge.createSseStream(windowId, connId, snapshot);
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

				// ---- Status & Lifecycle ----
				if (method === "GET" && path === "/api/status") {
					const hub = service.getHubSnapshot();
					return json({
						ok: true,
						version: PROTOCOL_VERSION,
						pid: process.pid,
						windows: bridge.listConnections(),
						counts: hub.counts,
						settings: hub.settings,
					});
				}

				if (method === "POST" && path === "/api/shutdown") {
					setTimeout(() => stop(), 50);
					return json({ ok: true, shutting_down: true });
				}

				if (method === "GET" && path === "/api/hub") {
					return json(service.getHubSnapshot());
				}

				// ---- Agents ----
				if (method === "GET" && path === "/api/agents") {
					const refresh = url.searchParams.get("refresh") === "1";
					const includeExited = url.searchParams.get("all") === "1";
					const agents = await service.listAgents({ refresh, aliveOnly: !includeExited });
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
					const agent = service.registerAgent(body);
					return json({ ok: true, agent });
				}

				if (method === "POST" && path === "/api/agents/spawn") {
					const body = await readJsonBody<SpawnAgentInput>(req);
					const spawned = await service.spawnAgent({ ...body, caller_pane: parsePaneHeader(req) });
					return json({ ok: true, ...spawned });
				}

				if (method === "POST" && path === "/api/agents/read") {
					const body = await readJsonBody<{
						target: number | string;
						last?: number;
						lines?: number;
						max_chars?: number;
					}>(req);
					const res = await service.readAgent(body);
					return json({ ok: true, ...res });
				}

				if (method === "POST" && path === "/api/agents/control") {
					const body = await readJsonBody<{
						target: number | string;
						action: AgentAction;
					}>(req);
					const res = await service.controlAgent(body);
					return json(res);
				}

				// ---- Messages ----
				if (method === "POST" && path === "/api/attachments/image") {
					const body = await readJsonBody<{ path?: string }>(req);
					if (body.path !== undefined && (typeof body.path !== "string" || !body.path.trim())) {
						throw new Error("Expected an image path");
					}
					return json(await importImage(dataDir, body.path));
				}

				if (method === "POST" && path === "/api/messages/send") {
					const body = await readJsonBody<Record<string, unknown>>(req);
					const headerPane = parsePaneHeader(req);
					const res = await service.sendMessage({
						from_pane:
							typeof body.from_pane === "number"
								? body.from_pane
								: body.from_pane === null
									? null
									: headerPane,
						from_label: typeof body.from_label === "string" ? body.from_label : undefined,
						to: body.to as number | string,
						targets: body.targets as (number | string)[] | undefined,
						meta: body.meta as Record<string, unknown> | undefined,
						body: String(body.body ?? ""),
						kind: body.kind as never,
						delivery: body.delivery as never,
						thread_id: typeof body.thread_id === "string" ? body.thread_id : undefined,
						in_reply_to: typeof body.in_reply_to === "string" ? body.in_reply_to : undefined,
						human: body.human === true,
					});
					return json({ ok: true, ...res });
				}

				if (method === "GET" && path === "/api/messages/inbox") {
					const paneStr = url.searchParams.get("pane");
					const pane = paneStr && /^\d+$/.test(paneStr) ? Number(paneStr) : parsePaneHeader(req) ?? undefined;
					const items = service.getInbox({
						pane,
						alias: url.searchParams.get("alias") ?? undefined,
						thread_id: url.searchParams.get("thread_id") ?? undefined,
						unread_only: url.searchParams.get("unread_only") !== "0",
						limit: url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : undefined,
					});
					return json({ ok: true, count: items.length, messages: items });
				}

				if (method === "POST" && path === "/api/messages/ack") {
					const body = await readJsonBody<{ pane?: number; message_ids: string[] }>(req);
					const res = service.ackMessages(body.message_ids ?? [], body.pane ?? parsePaneHeader(req) ?? undefined);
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
						pane: body.pane ?? parsePaneHeader(req) ?? undefined,
						after_message_id: body.after_message_id,
						timeout_ms: body.timeout_ms,
					});
					return json({ ok: true, received: item !== null, message: item });
				}

				if (method === "POST" && path === "/api/messages/flush") {
					const body = await readJsonBody<{ pane?: number }>(req);
					const res = await service.flushQueued(body.pane);
					return json({ ok: true, ...res });
				}

				// ---- Settings ----
				if (method === "POST" && path === "/api/settings") {
					const body = await readJsonBody<{
						auto_push_paused?: boolean;
						max_auto_hops?: number;
						default_board_path?: string | null;
						reset_thread_id?: string;
					}>(req);
					const settings = service.updateSettings(body);
					return json({ ok: true, settings });
				}

				// ---- Board ----
				if (method === "GET" && path === "/api/board/list") {
					return json({ ok: true, ...(await service.listBoards()) });
				}

				if (method === "POST" && path === "/api/board/open") {
					const body = await readJsonBody<{
						path: string;
						how?: "default" | "beside" | "below" | "tab" | "pip" | "preview";
						set_default?: boolean;
					}>(req);
					return json({ ok: true, ...(await service.openBoard(body)) });
				}

				if (method === "POST" && path === "/api/board/read") {
					const body = await readJsonBody<{ board?: string | number; rows?: number; from?: number; max_chars?: number }>(req);
					const snap = await service.readBoard({ ...body, caller_pane: parsePaneHeader(req) });
					return json({ ok: true, snapshot: snap });
				}

				if (method === "POST" && path === "/api/board/add") {
					const body = await readJsonBody<Record<string, unknown>>(req);
					const res = await service.addBoardCard({
						board: body.board as string | number | undefined,
						caller_pane: parsePaneHeader(req),
						lane: String(body.lane ?? ""),
						text: String(body.text ?? ""),
						tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
						due: typeof body.due === "string" ? body.due : undefined,
						subtasks: Array.isArray(body.subtasks) ? (body.subtasks as string[]) : undefined,
						notify: body.notify === true,
						from_label: typeof body.from_label === "string" ? body.from_label : undefined,
					});
					return json({ ok: true, ...res });
				}

				if (method === "POST" && path === "/api/board/update") {
					const body = await readJsonBody<Record<string, unknown>>(req);
					const res = await service.updateBoardCard({
						board: body.board as string | number | undefined,
						caller_pane: parsePaneHeader(req),
						op: body.op as "move" | "check" | "edit" | "remove",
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
					});
					return json(res);
				}

				if (method === "POST" && path === "/api/board/claim") {
					const body = await readJsonBody<Record<string, unknown>>(req);
					const res = await service.claimBoardCard({
						board: body.board as string | number | undefined,
						caller_pane: typeof body.from_pane === "number" ? body.from_pane : parsePaneHeader(req),
						card_id: typeof body.card_id === "string" ? body.card_id : undefined,
						card_match: typeof body.card_match === "string" ? body.card_match : undefined,
						owner: typeof body.owner === "string" ? body.owner : undefined,
						lane: typeof body.lane === "string" ? body.lane : undefined,
						notify_to: typeof body.notify_to === "string" ? body.notify_to : undefined,
						from_label: typeof body.from_label === "string" ? body.from_label : undefined,
					});
					return json(res);
				}

				if (method === "POST" && path === "/api/board/lane") {
					const body = await readJsonBody<Record<string, unknown>>(req);
					const res = await service.manageBoardLane({
						board: body.board as string | number | undefined,
						caller_pane: parsePaneHeader(req),
						op: body.op as "add" | "rename" | "remove",
						title: typeof body.title === "string" ? body.title : undefined,
						lane: typeof body.lane === "string" ? body.lane : undefined,
						position: typeof body.position === "number" ? body.position : undefined,
					});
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
					});
					return json({ ok: true, ...res });
				}

				if (method === "POST" && path === "/api/hub/open") {
					const body = await readJsonBody<{ how?: string; focus?: boolean }>(req);
					const res = await service.openDashboard(body);
					return json({ ok: true, ...res });
				}

				// ---- Streamable HTTP MCP Endpoint ----
				if (path === "/mcp") {
					if (method === "DELETE") {
						const sid = req.headers.get("mcp-session-id");
						if (sid) mcpSessions.delete(sid);
						return new Response(null, { status: 204 });
					}
					if (method === "GET") {
						return new Response("Method Not Allowed (use POST for MCP Streamable HTTP)", { status: 405 });
					}
					if (method === "POST") {
						const payload = await readJsonBody<JsonRpcRequest | JsonRpcRequest[]>(req);
						let sid = req.headers.get("mcp-session-id") ?? undefined;
						const headerPane = parsePaneHeader(req);

						if (Array.isArray(payload)) {
							const responses = [];
							for (const item of payload) {
								const resp = await handleMcpJsonRpc(service, item, { pane: headerPane });
								if (resp) responses.push(resp);
							}
							if (responses.length === 0) return new Response(null, { status: 202 });
							return json(responses, 200, sid ? { "mcp-session-id": sid } : {});
						}

						if (payload.method === "initialize" && !sid) {
							sid = `mcp_${randomBytes(8).toString("hex")}`;
							mcpSessions.set(sid, { pane: headerPane, createdAt: Date.now() });
						}
						const sessionPane = headerPane ?? (sid ? mcpSessions.get(sid)?.pane ?? null : null);
						const resp = await handleMcpJsonRpc(service, payload, { pane: sessionPane });
						if (!resp) return new Response(null, { status: 202 });
						return json(resp, 200, sid ? { "mcp-session-id": sid } : {});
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
