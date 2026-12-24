#!/usr/bin/env bun
import { resolve } from "node:path";
import { runMcpStdioShim } from "../server/mcp-stdio.ts";
import { readServerJson, resolveDataDir } from "../server/paths.ts";
import { formatSetupReport, runSetup } from "../server/setup.ts";

const BOOLEAN_FLAGS = new Set([
	"visible",
	"parked",
	"help",
	"h",
	"refresh",
	"all",
	"yes",
	"human",
	"link",
	"no-plugin",
	"no-bin",
	"no-tern-mcp",
	"omp",
	"no-omp",
	"force",
	"dry-run",
	"check",
	"uninstall",
	"json",
	"only-unnoticed",
]);

function parseFlags(argv: string[]): { positionals: string[]; flags: Record<string, string | boolean> } {
	const positionals: string[] = [];
	const flags: Record<string, string | boolean> = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			if (eq !== -1) {
				flags[arg.slice(2, eq)] = arg.slice(eq + 1);
			} else {
				const key = arg.slice(2);
				const next = argv[i + 1];
				if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith("--")) {
					flags[key] = next;
					i++;
				} else {
					flags[key] = true;
				}
			}
		} else {
			positionals.push(arg);
		}
	}
	return { positionals, flags };
}

function parentFlag(flags: Record<string, string | boolean>) {
	if (flags.parent === undefined) return undefined;
	if (typeof flags.parent !== "string" || !flags.parent.trim()) throw new Error("--parent requires an alias, pane id, or 'none'");
	if (flags.parent === "none") return null;
	return /^\d+$/.test(flags.parent) ? Number(flags.parent) : flags.parent;
}

async function apiCall(method: string, path: string, body?: unknown): Promise<unknown> {
	const dataDir = resolveDataDir();
	const server = readServerJson(dataDir);
	if (!server) {
		throw new Error(`tern-intercom companion is not running (${dataDir}/server.json missing).`);
	}
	const headers: Record<string, string> = {
		"x-intercom-token": server.token,
	};
	if (process.env.TERN_PANE) {
		headers["x-tern-pane"] = process.env.TERN_PANE;
	}
	if (body !== undefined) {
		headers["content-type"] = "application/json";
	}
	const res = await fetch(`http://${server.host}:${server.port}${path}`, {
		method,
		headers,
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const text = await res.text();
	const parsed = text ? JSON.parse(text) : {};
	if (!res.ok) {
		throw new Error(parsed?.error?.message ?? `HTTP ${res.status}: ${text}`);
	}
	return parsed;
}

function usage(): void {
	console.log(`tern-intercom — CLI & MCP shim for Tern multi-agent intercom

Commands:
  mcp [--pane <id>]                                Run stdio MCP server (inherits $TERN_PANE)
  status                                           Show companion status & connected windows
  agents [--refresh]                               List live Tern agents (omp + ACP)
  register [--alias A] [--role R] [--pane N] [--parent <alias|id|none>]
  send '<body>' [--result inline|handle]              Post body-only with inline @mentions/@task(...)
  send <target|@all|@carly> <message...> [--kind K] [--thread T] [--reply-to ID] [--human]
  inbox [--pane N] [--all]                         Show inbox messages
  activity [--pane N] [--only-unnoticed]           Show unread shared blackboard threads
  mark-read [<msg_id...>] [--thread T] [--all] [--pane N]
                                                   Mark messages, threads, or room read (alias: ack)
  history clear --yes                              Delete this Tern session's chat and pending messages
  spawn <cwd> <prompt...> [--agent omp|agy|...] [--alias A] [--how split|tab] [--parent <alias|id|none>] [--visible|--parked]
  park <alias|id> | unpark <alias|id>              Move an agent into or out of the parked deck
  flush [--pane N]                                 Flush queued deliveries
  hub                                              Peek at Intercom Chat or focus it if open
  board open <path> | read [board] | add <lane> <text> | claim <match>
  whiteboard open | read
  setup [--link] [--check] [--uninstall] [--dry-run] [--force] [--no-plugin] [--no-bin] [--bin-dir DIR] [--omp|--no-omp] [--json]
                                                   One-command install, verify, or uninstall plugin, CLI launcher & MCP config
  config-snippets                                  Print Tern agents.mcp & omp mcp.json snippets`);
}

async function main(): Promise<void> {
	const { positionals, flags } = parseFlags(process.argv.slice(2));
	const cmd = positionals[0];

	if (!cmd || cmd === "help" || flags.help || flags.h) {
		usage();
		return;
	}

	if (cmd === "mcp") {
		const pane = typeof flags.pane === "string" ? Number(flags.pane) : undefined;
		await runMcpStdioShim({ pane });
		return;
	}

	if (cmd === "setup") {
		if (flags.check && flags.uninstall) throw new Error("Choose either --check or --uninstall");
		if (flags.omp && flags["no-omp"]) throw new Error("Choose either --omp or --no-omp");
		const pluginDir = resolve(positionals[1] ?? resolve(import.meta.dir, ".."));
		const mode = flags.check ? "check" : flags.uninstall ? "uninstall" : "install";
		const report = await runSetup({
			mode,
			pluginDir,
			link: flags.link === true,
			noPlugin: flags["no-plugin"] === true,
			noBin: flags["no-bin"] === true,
			binDir: typeof flags["bin-dir"] === "string" ? flags["bin-dir"] : undefined,
			noTernMcp: flags["no-tern-mcp"] === true,
			omp: flags.omp === true ? "enable" : flags["no-omp"] === true ? "disable" : "auto",
			force: flags.force === true,
			dryRun: flags["dry-run"] === true,
		});
		console.log(flags.json === true ? JSON.stringify(report, null, 2) : formatSetupReport(report));
		if (!report.ok) process.exit(1);
		return;
	}

	if (cmd === "config-snippets") {
		const entry = resolve(import.meta.dir, "tern-intercom.ts");
		const extDir = resolve(import.meta.dir, "..", "omp-extension");
		const bunBin = Bun.which("bun") ?? process.execPath;
		console.log("=== Tern settings.json -> agents.mcp entry ===");
		console.log(
			JSON.stringify(
				{
					name: "tern-intercom",
					enabled: true,
					transport: "stdio",
					command: bunBin,
					args: [entry, "mcp"],
				},
				null,
				2,
			),
		);
		console.log("\n=== ~/.omp/agent/mcp.json -> mcpServers.tern-intercom ===");
		console.log(
			JSON.stringify(
				{
					command: bunBin,
					args: [entry, "mcp"],
				},
				null,
				2,
			),
		);
		console.log("\n=== Optional omp direct-push extension ===");
		console.log(`mkdir -p ~/.omp/agent/extensions && ln -sfn '${extDir}' ~/.omp/agent/extensions/tern-intercom`);
		return;
	}

	switch (cmd) {
		case "status":
			console.log(JSON.stringify(await apiCall("GET", "/api/status"), null, 2));
			break;
		case "agents": {
			const q = flags.refresh ? "?refresh=1" : "";
			console.log(JSON.stringify(await apiCall("GET", `/api/agents${q}`), null, 2));
			break;
		}
		case "register": {
			const pane =
				typeof flags.pane === "string"
					? Number(flags.pane)
					: process.env.TERN_PANE
						? Number(process.env.TERN_PANE)
						: NaN;
			if (!Number.isFinite(pane)) throw new Error("Provide --pane or run inside a Tern pane.");
			const res = await apiCall("POST", "/api/agents/register", {
				pane,
				parent: parentFlag(flags),
				alias: typeof flags.alias === "string" ? flags.alias : undefined,
				role: typeof flags.role === "string" ? flags.role : undefined,
			});
			console.log(JSON.stringify(res, null, 2));
			break;
		}
		case "send": {
			if (flags.result !== undefined && flags.result !== "inline" && flags.result !== "handle") {
				throw new Error("--result must be inline or handle");
			}
			// A single quoted body uses body-only mode (inline mentions parsed by the service);
			// two or more positionals keep the legacy explicit target form verbatim.
			const bodyOnly = positionals.length === 2;
			const target = bodyOnly ? undefined : positionals[1];
			const body = bodyOnly ? positionals[1] : positionals.slice(2).join(" ");
			if (!body || (!bodyOnly && !target)) {
				throw new Error("Usage: send '<body with @mentions/@task(prompt)>' [--result inline|handle] or send <target|@all|@carly> <message...>");
			}
			const res = await apiCall("POST", "/api/messages/send", {
				to: target,
				body,
				task: bodyOnly && typeof flags.result === "string" ? { result: flags.result } : undefined,
				kind: typeof flags.kind === "string" ? flags.kind : undefined,
				thread_id: typeof flags.thread === "string" ? flags.thread : undefined,
				in_reply_to: typeof flags["reply-to"] === "string" ? flags["reply-to"] : undefined,
				human: flags.human === true,
			});
			console.log(JSON.stringify(res, null, 2));
			break;
		}
		case "inbox": {
			const params = new URLSearchParams();
			if (typeof flags.pane === "string") params.set("pane", flags.pane);
			if (flags.all === true) params.set("unread_only", "0");
			console.log(JSON.stringify(await apiCall("GET", `/api/messages/inbox?${params}`), null, 2));
			break;
		}
		case "activity": {
			const params = new URLSearchParams();
			if (typeof flags.pane === "string") params.set("pane", flags.pane);
			if (flags["only-unnoticed"] === true) params.set("only_unnoticed", "1");
			if (typeof flags.limit === "string") params.set("limit", flags.limit);
			const qs = params.toString();
			console.log(JSON.stringify(await apiCall("GET", `/api/messages/activity${qs ? `?${qs}` : ""}`), null, 2));
			break;
		}
		case "history": {
			if (positionals.length !== 2 || positionals[1] !== "clear" || flags.yes !== true) {
				throw new Error("Usage: history clear --yes (deletes this session's messages, queued deliveries and history image copies)");
			}
			console.log(JSON.stringify(await apiCall("POST", "/api/history/clear", { confirm: true }), null, 2));
			break;
		}
		case "mark-read":
		case "ack": {
			const ids = positionals.slice(1);
			const threadId = typeof flags.thread === "string" ? flags.thread : undefined;
			const all = flags.all === true;
			const pane = typeof flags.pane === "string" && /^\d+$/.test(flags.pane) ? Number(flags.pane) : undefined;
			if (!all && !threadId && ids.length === 0) {
				throw new Error("Usage: mark-read [<msg_id...>] [--thread <thr_id>] [--all] [--pane N]");
			}
			console.log(
				JSON.stringify(
					await apiCall("POST", "/api/messages/read", {
						pane,
						...(ids.length > 0 ? { message_ids: ids } : {}),
						...(threadId ? { thread_id: threadId } : {}),
						...(all ? { all: true } : {}),
					}),
					null,
					2,
				),
			);
			break;
		}
		case "park":
		case "unpark": {
			const target = positionals[1];
			if (!target) throw new Error("Specify an agent alias or pane id");
			console.log(JSON.stringify(await apiCall("POST", "/api/agents/control", { target, action: cmd }), null, 2));
			break;
		}
		case "spawn": {
			if (flags.visible !== undefined && flags.parked !== undefined) throw new Error("Choose --visible or --parked");
			const cwd = positionals[1];
			const prompt = positionals.slice(2).join(" ");
			if (!cwd || !prompt) throw new Error("Usage: spawn <cwd> <prompt...>");
			const res = await apiCall("POST", "/api/agents/spawn", {
				cwd,
				prompt,
				agent: typeof flags.agent === "string" ? flags.agent : undefined,
				command: typeof flags.command === "string" ? flags.command : undefined,
				alias: typeof flags.alias === "string" ? flags.alias : undefined,
				role: typeof flags.role === "string" ? flags.role : undefined,
				how: typeof flags.how === "string" ? flags.how : undefined,
				parent: parentFlag(flags),
				parked: flags.visible === true ? false : flags.parked === true ? true : undefined,
			});
			console.log(JSON.stringify(res, null, 2));
			break;
		}
		case "flush": {
			const pane = typeof flags.pane === "string" ? Number(flags.pane) : undefined;
			console.log(JSON.stringify(await apiCall("POST", "/api/messages/flush", { pane }), null, 2));
			break;
		}
		case "hub":
			console.log(JSON.stringify(await apiCall("POST", "/api/hub/open", {}), null, 2));
			break;
		case "board": {
			const sub = positionals[1];
			if (sub === "open") {
				const path = positionals[2] ?? "TODO.md";
				console.log(JSON.stringify(await apiCall("POST", "/api/board/open", { path }), null, 2));
			} else if (sub === "read") {
				console.log(
					JSON.stringify(await apiCall("POST", "/api/board/read", { board: positionals[2] }), null, 2),
				);
			} else if (sub === "add") {
				const lane = positionals[2];
				const text = positionals.slice(3).join(" ");
				if (!lane || !text) throw new Error("Usage: board add <lane> <text>");
				console.log(JSON.stringify(await apiCall("POST", "/api/board/add", { lane, text }), null, 2));
			} else if (sub === "claim") {
				const match = positionals.slice(2).join(" ");
				if (!match) throw new Error("Usage: board claim <card_match>");
				console.log(JSON.stringify(await apiCall("POST", "/api/board/claim", { card_match: match }), null, 2));
			} else {
				throw new Error("Usage: board open|read|add|claim");
			}
			break;
		}
		case "whiteboard": {
			const sub = positionals[1] ?? "open";
			console.log(JSON.stringify(await apiCall("POST", "/api/whiteboard", { op: sub }), null, 2));
			break;
		}
		default:
			throw new Error(`Unknown command "${cmd}". Run with --help.`);
	}
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
});
