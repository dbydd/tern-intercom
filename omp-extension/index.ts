import { existsSync, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";

const PLUGIN_ID = "tern-intercom";
const CUSTOM_MESSAGE_TYPE = "tern-intercom:incoming";
const MAX_SEEN_PUSH_IDS = 512;

interface CompanionServerInfo {
	host: string;
	port: number;
	token: string;
}

interface PushWirePayload {
	push_id: string;
	pane: number;
	text: string;
	items?: unknown[];
}

export interface OmpExtensionContextLike {
	agent?: {
		kind?: "main" | "sub";
	};
}

export interface OmpExtensionApiLike {
	on(event: "session_start", handler: (event: unknown, ctx: OmpExtensionContextLike) => void): void;
	on(event: "session_shutdown", handler: (event: unknown, ctx: OmpExtensionContextLike) => void): void;
	sendMessage(
		message: {
			customType: string;
			content: string;
			display: boolean;
			attribution?: "user" | "agent";
			details?: Record<string, unknown>;
		},
		options?: {
			triggerTurn?: boolean;
			deliverAs?: "steer" | "followUp" | "nextTurn" | "aside";
		},
	): void;
}

export interface TernIntercomExtensionOptions {
	env?: Record<string, string | undefined>;
	plat?: string;
	home?: string;
	initialReconnectMs?: number;
	maxReconnectMs?: number;
}

function resolveDataDir(
	env: Record<string, string | undefined>,
	plat: string,
	home: string,
): string {
	const override = env.TERN_INTERCOM_DATA?.trim() || env.TERN_PLUGIN_DATA?.trim();
	if (override) return override;
	const configOverride = env.TERN_CONFIG_DIR?.trim();
	const stateDir = configOverride
		? configOverride
		: plat === "darwin"
			? join(home, "Library", "Application Support", "Tern")
			: plat === "win32"
				? join(env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local"), "Tern")
				: join(env.XDG_STATE_HOME?.trim() || join(home, ".local", "state"), "tern");
	const modern = join(stateDir, "plugin-data", PLUGIN_ID);
	if (plat !== "darwin" && plat !== "win32" && !configOverride && !existsSync(modern)) {
		const legacy = join(env.XDG_DATA_HOME?.trim() || join(home, ".local", "share"), "tern", "plugin-data", PLUGIN_ID);
		if (existsSync(legacy)) return legacy;
	}
	return modern;
}

function readServerInfo(dataDir: string): CompanionServerInfo | null {
	const file = join(dataDir, "server.json");
	if (!existsSync(file)) return null;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<CompanionServerInfo>;
		if (
			typeof parsed.host !== "string" ||
			!parsed.host ||
			typeof parsed.port !== "number" ||
			!Number.isInteger(parsed.port) ||
			parsed.port <= 0 ||
			typeof parsed.token !== "string" ||
			!parsed.token
		) {
			return null;
		}
		return { host: parsed.host, port: parsed.port, token: parsed.token };
	} catch {
		return null;
	}
}

function parsePane(env: Record<string, string | undefined>): number | null {
	const raw = env.TERN_PANE?.trim();
	if (!raw || !/^\d+$/.test(raw)) return null;
	const pane = Number(raw);
	return Number.isSafeInteger(pane) && pane > 0 ? pane : null;
}

/**
 * omp extension for Tern Intercom direct push delivery.
 *
 * Connects the top-level omp session (`ctx.agent.kind === "main"`) to the local
 * Tern Intercom companion over SSE (`GET /api/agent/stream?pane=$TERN_PANE`) and
 * injects incoming messages directly via `pi.sendMessage(..., { triggerTurn: true, deliverAs: "steer" })`.
 *
 * Benefits over Tern composer injection and omp IRC mesh:
 * - Never touches the user's composer, draft, focus, or active overlays.
 * - Delivers clean Intercom digests with `attribution: "agent"` (zero `<irc>` / `agent://` boilerplate).
 * - Sends explicit `POST /api/agent/ack` receipts; on disconnect, Companion falls back cleanly to `cx.agents:ask`.
 */
export function createTernIntercomExtension(opts: TernIntercomExtensionOptions = {}) {
	return function ternIntercomExtension(pi: OmpExtensionApiLike): void {
		const env = opts.env ?? process.env;
		const plat = opts.plat ?? platform();
		const home = opts.home ?? homedir();
		const initialReconnectMs = Math.max(20, opts.initialReconnectMs ?? 1_000);
		const maxReconnectMs = Math.max(initialReconnectMs, opts.maxReconnectMs ?? 5_000);

		let started = false;
		let stopped = false;
		let abortController: AbortController | null = null;
		let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
		let backoffMs = initialReconnectMs;
		const seenPushIds = new Set<string>();

		const rememberPush = (pushId: string): boolean => {
			if (seenPushIds.has(pushId)) return false;
			seenPushIds.add(pushId);
			if (seenPushIds.size > MAX_SEEN_PUSH_IDS) {
				const oldest = seenPushIds.values().next().value;
				if (oldest !== undefined) seenPushIds.delete(oldest);
			}
			return true;
		};

		const postAck = async (
			server: CompanionServerInfo,
			pushId: string,
			result: { ok: boolean; receipt?: string; error?: string },
		): Promise<void> => {
			try {
				await fetch(`http://${server.host}:${server.port}/api/agent/ack`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-intercom-token": server.token,
					},
					body: JSON.stringify({ push_id: pushId, ...result }),
					signal: AbortSignal.timeout(3_000),
				});
			} catch {
				// Companion restarted or unreachable; reconnect loop handles recovery.
			}
		};

		const handlePushFrame = async (server: CompanionServerInfo, pane: number, rawData: string): Promise<void> => {
			let payload: PushWirePayload;
			try {
				payload = JSON.parse(rawData) as PushWirePayload;
			} catch {
				return;
			}
			if (typeof payload.push_id !== "string" || !payload.push_id || typeof payload.text !== "string") {
				return;
			}
			if (!rememberPush(payload.push_id)) {
				await postAck(server, payload.push_id, { ok: true, receipt: "duplicate" });
				return;
			}
			try {
				pi.sendMessage(
					{
						customType: CUSTOM_MESSAGE_TYPE,
						content: payload.text,
						display: true,
						attribution: "agent",
						details: {
							push_id: payload.push_id,
							pane,
							items: Array.isArray(payload.items) ? payload.items : [],
						},
					},
					{
						triggerTurn: true,
						deliverAs: "steer",
					},
				);
				await postAck(server, payload.push_id, { ok: true, receipt: "steered" });
			} catch (err) {
				await postAck(server, payload.push_id, {
					ok: false,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		};

		const stop = () => {
			stopped = true;
			if (reconnectTimer) {
				clearTimeout(reconnectTimer);
				reconnectTimer = null;
			}
			abortController?.abort();
			abortController = null;
		};

		const scheduleReconnect = (pane: number) => {
			if (stopped) return;
			const delay = backoffMs;
			backoffMs = Math.min(maxReconnectMs, Math.round(backoffMs * 1.5));
			reconnectTimer = setTimeout(() => {
				reconnectTimer = null;
				void connectLoop(pane);
			}, delay);
		};

		const connectLoop = async (pane: number): Promise<void> => {
			if (stopped) return;
			const dataDir = resolveDataDir(env, plat, home);
			const server = readServerInfo(dataDir);
			if (!server) {
				scheduleReconnect(pane);
				return;
			}

			const abort = new AbortController();
			abortController = abort;
			try {
				const res = await fetch(`http://${server.host}:${server.port}/api/agent/stream?pane=${pane}`, {
					method: "GET",
					headers: {
						accept: "text/event-stream",
						"x-intercom-token": server.token,
						"x-tern-pane": String(pane),
					},
					signal: abort.signal,
				});
				if (!res.ok || !res.body) {
					scheduleReconnect(pane);
					return;
				}
				backoffMs = initialReconnectMs;
				const reader = res.body.getReader();
				const decoder = new TextDecoder();
				let buf = "";

				while (!stopped) {
					const { value, done } = await reader.read();
					if (done) break;
					buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
					let sep = buf.indexOf("\n\n");
					while (sep !== -1) {
						const frame = buf.slice(0, sep);
						buf = buf.slice(sep + 2);
						let eventName = "message";
						const dataLines: string[] = [];
						for (const line of frame.split("\n")) {
							if (!line || line.startsWith(":")) continue;
							if (line.startsWith("event:")) eventName = line.slice(6).trim();
							else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
						}
						if (eventName === "push" && dataLines.length > 0) {
							void handlePushFrame(server, pane, dataLines.join("\n"));
						}
						sep = buf.indexOf("\n\n");
					}
				}
			} catch {
				// Companion restarted, network error, or session shutdown abort.
			} finally {
				if (abortController === abort) abortController = null;
				if (!stopped) scheduleReconnect(pane);
			}
		};

		pi.on("session_start", (_event, ctx) => {
			if (started || stopped) return;
			// Never hijack the parent Tern pane from spawned omp subagents (task, /tan, advisor).
			if (ctx?.agent?.kind && ctx.agent.kind !== "main") return;
			const pane = parsePane(env);
			if (pane === null) return;
			started = true;
			void connectLoop(pane);
		});

		pi.on("session_shutdown", () => {
			stop();
		});
	};
}

export default createTernIntercomExtension();
