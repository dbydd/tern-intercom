import { readServerJson, resolveDataDir } from "./paths.ts";
import type { JsonRpcRequest, JsonRpcResponse } from "./mcp.ts";

function detectCallerPane(explicitPane?: number): number | null {
	if (explicitPane && Number.isFinite(explicitPane)) return explicitPane;
	const envPane = process.env.TERN_PANE?.trim();
	if (envPane && /^\d+$/.test(envPane)) {
		return Number(envPane);
	}
	return null;
}

async function waitForServer(dataDir: string, timeoutMs = 8_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const info = readServerJson(dataDir);
		if (info) {
			try {
				const res = await fetch(`http://${info.host}:${info.port}/healthz`, {
					signal: AbortSignal.timeout(1_000),
				});
				if (res.ok) return info;
			} catch {
				// Companion might still be binding.
			}
		}
		await Bun.sleep(250);
	}
	return null;
}

function writeStdoutJson(payload: JsonRpcResponse): void {
	process.stdout.write(`${JSON.stringify(payload)}\n`);
}

export async function runMcpStdioShim(opts: { pane?: number; dataDir?: string } = {}): Promise<void> {
	const dataDir = opts.dataDir ?? resolveDataDir();
	const callerPane = detectCallerPane(opts.pane);
	let mcpSessionId: string | null = null;
	let sessionToken: string | undefined;
	let sseAbort: AbortController | null = null;
	let stdinClosed = false;
	const inFlight = new Set<Promise<void>>();
	const stopNotificationStream = () => {
		sseAbort?.abort();
		sseAbort = null;
	};

	const startNotificationStream = (server: { host: string; port: number; token: string }, sid: string) => {
		if (stdinClosed) return;
		sseAbort?.abort();
		const abort = new AbortController();
		sseAbort = abort;
		void (async () => {
			try {
				const res = await fetch(`http://${server.host}:${server.port}/mcp`, {
					method: "GET",
					headers: {
						accept: "text/event-stream",
						"x-intercom-token": server.token,
						"mcp-session-id": sid,
					},
					signal: abort.signal,
				});
				if (!res.ok || !res.body) return;
				const reader = res.body.getReader();
				const decoder = new TextDecoder();
				let sseBuf = "";
				while (true) {
					const { value, done } = await reader.read();
					if (done) break;
					sseBuf += decoder.decode(value, { stream: true });
					let idx = sseBuf.indexOf("\n\n");
					while (idx !== -1) {
						const frame = sseBuf.slice(0, idx);
						sseBuf = sseBuf.slice(idx + 2);
						let data = "";
						for (const line of frame.split("\n")) {
							if (line.startsWith("data:")) data += line.slice(5).trim();
						}
						if (data) process.stdout.write(`${data}\n`);
						idx = sseBuf.indexOf("\n\n");
					}
				}
			} catch {
				// Companion restarted or stdin closed.
			}
		})();
	};

	const forward = async (req: JsonRpcRequest): Promise<void> => {
		const isNotification = req.id === undefined;
		const server = readServerJson(dataDir) ?? (await waitForServer(dataDir, 6_000));
		if (!server) {
			if (!isNotification) {
				writeStdoutJson({
					jsonrpc: "2.0",
					id: req.id ?? null,
					error: {
						code: -32000,
						message: `tern-intercom companion is not running (missing ${dataDir}/server.json). Ensure the tern-intercom Tern plugin is linked and loaded.`,
					},
				});
			}
			return;
		}

		const headers: Record<string, string> = {
			"content-type": "application/json",
			"x-intercom-token": server.token,
		};
		if (callerPane !== null) {
			headers["x-tern-pane"] = String(callerPane);
		} else {
			headers["x-intercom-cwd"] = process.cwd();
			const clientId = process.env.TERN_INTERCOM_CLIENT_ID?.trim();
			if (clientId) headers["x-intercom-client-id"] = clientId;
		}
		if (mcpSessionId && sessionToken === server.token) {
			headers["mcp-session-id"] = mcpSessionId;
		}

		try {
			const res = await fetch(`http://${server.host}:${server.port}/mcp`, {
				method: "POST",
				headers,
				body: JSON.stringify(req),
				signal: AbortSignal.timeout(310_000),
			});
			const sid = res.headers.get("mcp-session-id");
			if (sid && (sid !== mcpSessionId || sessionToken !== server.token)) {
				mcpSessionId = sid;
				sessionToken = server.token;
				startNotificationStream(server, sid);
			}

			if (res.status === 202 || res.status === 204 || isNotification) {
				return;
			}
			const text = await res.text();
			if (!text.trim()) return;
			process.stdout.write(`${text.trim()}\n`);
		} catch (err) {
			if (!isNotification) {
				writeStdoutJson({
					jsonrpc: "2.0",
					id: req.id ?? null,
					error: {
						code: -32001,
						message: `Failed to reach tern-intercom companion: ${err instanceof Error ? err.message : String(err)}`,
					},
				});
			}
		}
	};

	let buffer = "";
	const decoder = new TextDecoder();
	const reader = Bun.stdin.stream().getReader();

	const handleLine = (line: string) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		try {
			const parsed = JSON.parse(trimmed) as JsonRpcRequest;
			const task = forward(parsed).finally(() => inFlight.delete(task));
			inFlight.add(task);
		} catch (err) {
			writeStdoutJson({
				jsonrpc: "2.0",
				id: null,
				error: {
					code: -32700,
					message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
				},
			});
		}
	};

	while (true) {
		const { value, done } = await reader.read();
		if (done) {
			stdinClosed = true;
			await Promise.allSettled(inFlight);
			stopNotificationStream();
			break;
		}
		buffer += decoder.decode(value, { stream: true });

		// Support both newline-delimited JSON (MCP stdio standard) and Content-Length framing if sent.
		while (true) {
			if (buffer.startsWith("Content-Length:")) {
				const headerEnd = buffer.indexOf("\r\n\r\n");
				if (headerEnd === -1) break;
				const match = /^Content-Length:\s*(\d+)/i.exec(buffer.slice(0, headerEnd));
				if (!match) {
					buffer = buffer.slice(headerEnd + 4);
					continue;
				}
				const len = Number(match[1]);
				const total = headerEnd + 4 + len;
				if (Buffer.byteLength(buffer, "utf8") < total) break;
				const body = buffer.slice(headerEnd + 4, total);
				buffer = buffer.slice(total);
				handleLine(body);
				continue;
			}
			const nl = buffer.indexOf("\n");
			if (nl === -1) break;
			const line = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			handleLine(line);
		}
	}
}
