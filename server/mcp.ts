import type { AgentAction, IntercomService, SendMessageInput, SpawnAgentInput } from "./service.ts";
import { formatRoomActivity } from "./scheduler.ts";
import type { MessageKind, SessionId } from "./types.ts";
import { TASK_AGENTS } from "./managed-tasks.ts";

export interface McpToolDef {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface JsonRpcRequest {
	jsonrpc?: string;
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: string | number | null;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
export const LATEST_MCP_PROTOCOL_VERSION = SUPPORTED_MCP_PROTOCOL_VERSIONS[0];

export function negotiateMcpProtocolVersion(requested?: unknown): string {
	if (typeof requested === "string" && (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
		return requested;
	}
	return LATEST_MCP_PROTOCOL_VERSION;
}

export interface McpCallerContext {
	pane?: number | null;
	external?: boolean;
	cwd?: string | null;
	clientId?: string | null;
	protocolVersion?: string;
	logLevel?: string;
	subscriptions?: Set<string>;
}

export const MCP_RESOURCES = [
	{
		uri: "intercom://roster",
		name: "Intercom Roster",
		description: "Live agents in your Tern session.",
		mimeType: "application/json",
	},
	{
		uri: "intercom://inbox",
		name: "Intercom Inbox",
		description: "Recent messages addressed to your pane or external MCP peer.",
		mimeType: "application/json",
	},
	{
		uri: "intercom://history",
		name: "Intercom Shared Blackboard History",
		description: "Recent messages across the shared room blackboard.",
		mimeType: "application/json",
	},
] as const;

export const MCP_TOOLS: McpToolDef[] = [
	{
		name: "intercom_whoami",
		description: "Return your detected Tern pane id, registered alias/role, state, cwd, unread/queued counts, and unread shared blackboard threads since your last read.",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "intercom_register",
		description: "Register or update your alias, role, tags, or explicit pane id in Tern Intercom.",
		inputSchema: {
			type: "object",
			properties: {
				pane: { type: "number", description: "Explicit Tern pane id (optional when TERN_PANE is inherited; omit for external non-Tern MCP clients)." },
				parent: { type: ["integer", "string", "null"], description: "Parent pane ID or exact alias; null makes a root." },
				alias: { type: "string", description: "Short unique handle (e.g. 'omp-left', 'agy-right', 'reviewer')." },
				role: { type: "string", description: "Role label (e.g. 'backend', 'luau-plugin', 'qa')." },
				cwd: { type: "string", description: "Working directory for external non-Tern MCP clients (used for project session matching)." },
				tags: { type: "array", items: { type: "string" } },
				muted: { type: "boolean", description: "Pause auto-push prompts into your pane." },
			},
		},
	},
	{
		name: "intercom_list_agents",
		description: "List live agents in your Tern session (omp + ACP agents like agy/claude/codex/copilot) with state, alias, cwd, parent_pane and parked status.",
		inputSchema: {
			type: "object",
			properties: {
				refresh: { type: "boolean", description: "Request a fresh live list from Tern window before returning." },
				include_exited: { type: "boolean", description: "Include exited agents." },
			},
		},
	},
	{
		name: "intercom_read_agent",
		description: "Read a peer agent's recent output (structured transcript for omp; last_message + surface screen text fallback for ACP agents).",
		inputSchema: {
			type: "object",
			required: ["target"],
			properties: {
				target: { type: ["number", "string"], description: "Target pane id or alias." },
				last: { type: "number", description: "Number of omp transcript messages (default 20)." },
				lines: { type: "number", description: "Fallback screen lines for ACP agents (default 80)." },
				max_chars: { type: "number", description: "Character cap for screen fallback (default 16000)." },
			},
		},
	},
	{
		name: "intercom_spawn_agent",
		description: "Launch a new Tern managed agent pane (omp, agy, claude, codex, copilot, pi-acp, or custom command) with an initial prompt. Children inherit the calling agent as parent and start parked by default. A park_error or restore_error means the pane already exists; do not respawn.",
		inputSchema: {
			type: "object",
			required: ["cwd", "prompt"],
			properties: {
				agent: {
					type: "string",
					description: "Agent preset: 'omp', 'agy', 'claude', 'codex', 'copilot', 'pi-acp', or omitted for Tern default.",
				},
				command: { type: "string", description: "Explicit shell command overriding agent preset." },
				cwd: { type: "string", description: "Working directory for the new agent pane." },
				prompt: { type: "string", description: "Initial task prompt submitted once ready." },
				alias: { type: "string", description: "Alias to pre-register on the spawned pane." },
				role: { type: "string", description: "Role to pre-register on the spawned pane." },
				parent: { type: ["integer", "string", "null"], description: "Parent pane ID or exact alias; null makes a root." },
				parked: { type: "boolean", description: "Default true for children, false for roots. Set false to keep the pane visible." },
				how: { type: "string", enum: ["split", "tab", "replace_if_alone"], description: "Placement when not parked." },
			},
		},
	},
	{
		name: "intercom_control_agent",
		description: "Control a peer agent pane: focus, park, unpark, interrupt (Ctrl-C), stop (close), mute, or unmute auto-push.",
		inputSchema: {
			type: "object",
			required: ["target", "action"],
			properties: {
				target: { type: ["number", "string"], description: "Target pane id or alias." },
				action: { type: "string", enum: ["focus", "park", "unpark", "interrupt", "stop", "mute", "unmute"] },
			},
		},
	},
	{
		name: "intercom_send",
		description: "Write to the session's shared message board. Usually supply only body: @alias, @42 or @all immediately wake/interrupt the addressed agents; explicit @carly wakes Carly separately. To post silently without interrupting anyone, omit mentions (or use @note) to write to the blackboard. With in_reply_to and no mention, replies wake the original sender (including Carly). Escape with \\@; email stays literal. @task(prompt) starts a parked child; only success advances to later tasks and mentions. Example: 首先是@task(查原因)，然后是@task(修复)，@reviewer 注意一下。 Explicit to or targets bypass parsing. All posts are visible in intercom_history.",
		inputSchema: {
			type: "object",
			required: ["body"],
			properties: {
				to: { type: ["number", "string"], description: "Explicit literal target (pane id, alias, @all, @note or @carly); never parsed for inline mentions. Use to or targets, never both." },
				targets: { type: "array", items: { type: ["integer", "string"] }, description: "Explicit pane IDs, aliases or @carly for one shared message; ['@all','@carly'] addresses both. Never parsed for inline mentions." },
				meta: { type: "object", properties: { attachments: { type: "array", maxItems: 8, items: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, description: "Forward images by managed attachment id from inbox." } } },
				body: { type: "string", description: "Message text. Body-only posts may contain inline @alias/@paneNumber/@all/@carly mentions and @task(prompt) spawns." },
				task: {
					type: "object",
					description: "Options for @task(...) spawns in a body-only post.",
					additionalProperties: false,
					properties: {
						cwd: { type: "string", description: "Working directory for spawned panes (default: sender cwd)." },
						agent: { type: "string", enum: TASK_AGENTS, description: "Agent preset for spawned panes." },
						result: { type: "string", enum: ["inline", "handle"], default: "inline", description: "inline pastes each saved result into the thread; handle returns it via intercom_task_read." },
					},
				},
				kind: {
					type: "string",
					enum: ["request", "reply", "fyi", "handoff", "board_event"],
					description: "Semantic type (default 'reply' if in_reply_to set, else 'request'). Addressed recipients are always woken immediately; omit mentions (or use @note) to post silently to the blackboard.",
				},

				thread_id: { type: "string", description: "Existing thread id to continue." },
				in_reply_to: { type: "string", description: "Message id being answered." },
				idempotency_key: { type: "string", description: "Optional per-session key to deduplicate retries and return the original stable message_id." },
			},
		},
	},
	{
		name: "intercom_task_read",
		description: "Read a managed @task(...) post: returns per-step statuses and pane handles for the post, and with a 1-based step its saved last_message. Use intercom_history for the thread and intercom_read_agent for a live transcript.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["message_id"],
			properties: {
				message_id: { type: "string", description: "Message id of the managed body-only post." },
				step: { type: "integer", minimum: 1, description: "1-based task step; include its saved last_message." },
			},
		},
	},
	{
		name: "intercom_history",
		description: "Read the shared blackboard in your Tern session, newest first. Includes full messages between peers, broadcasts, room notes and attachments, once per message. from_alive tells whether the original sender pane is still live here (null for non-agent posts). Automatically marks returned threads read for your pane and cancels any pending push for those messages. Pass next_before_message_id as before_message_id until null.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: {
				thread_id: { type: "string", description: "Only messages from this thread." },
				before_message_id: { type: "string", description: "Exclusive cursor for older messages." },
				limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
			},
		},
	},
	{
		name: "intercom_inbox",
		description: "Read messages addressed to you (or inspect another pane/thread). Reading your own inbox automatically marks returned messages read and cancels pending pushes for them.",
		inputSchema: {
			type: "object",
			properties: {
				pane: { type: "number", description: "Filter by target pane (defaults to caller pane)." },
				thread_id: { type: "string", description: "Filter by thread id." },
				unread_only: { type: "boolean", description: "Only unread/unpushed messages (default true)." },
				limit: { type: "number", description: "Max rows (default 30)." },
			},
		},
	},
	{
		name: "intercom_mark_read",
		description: "Optionally mark specific messages, threads, or the whole room read for your pane (and cancel any pending push for them). Rarely needed—pushed digests and messages read via intercom_history/intercom_inbox are already treated as read.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: {
				message_ids: { type: "array", items: { type: "string" }, description: "Specific message ids to mark read." },
				thread_id: { type: "string", description: "Single thread id to mark read up to its latest message." },
				thread_ids: { type: "array", items: { type: "string" }, description: "Multiple thread ids to mark read up to their latest messages." },
				all: { type: "boolean", description: "Mark all current messages in this room read for your pane." },
			},
		},
	},
	{
		name: "intercom_wait_reply",
		description: "Wait synchronously for the next reply on a thread without polling (resolves immediately on reply without double-pushing).",
		inputSchema: {
			type: "object",
			required: ["thread_id"],
			properties: {
				thread_id: { type: "string" },
				after_message_id: { type: "string", description: "Ignore this message id and earlier." },
				timeout_ms: { type: "number", description: "Timeout in ms (default 60000, max 300000)." },
			},
		},
	},
	{
		name: "intercom_board_open",
		description: "Open or reveal a native Tern Markdown Kanban Board block (cx.board) and optionally set it as the shared default board.",
		inputSchema: {
			type: "object",
			required: ["path"],
			properties: {
				path: { type: "string", description: "Path to the Markdown task board file (e.g. TODO.md)." },
				how: { type: "string", enum: ["default", "beside", "below", "tab", "pip", "preview"] },
				set_default: { type: "boolean", description: "Set as shared default board (default true)." },
			},
		},
	},
	{
		name: "intercom_board_read",
		description: "Read lanes and cards from the shared native Tern Kanban Board.",
		inputSchema: {
			type: "object",
			properties: {
				board: { type: ["string", "number"], description: "Board path or pane id (defaults to shared board)." },
				rows: { type: "number" },
				from: { type: "number" },
			},
		},
	},
	{
		name: "intercom_board_add_card",
		description: "Add a card to a lane on the shared native Tern Kanban Board.",
		inputSchema: {
			type: "object",
			required: ["lane", "text"],
			properties: {
				board: { type: ["string", "number"] },
				lane: { type: "string", description: "Exact lane title or id (e.g. 'Todo', 'Doing', 'Done')." },
				text: { type: "string" },
				tags: { type: "array", items: { type: "string" }, description: "Tags without leading #." },
				due: { type: "string", description: "YYYY-MM-DD due date." },
				subtasks: { type: "array", items: { type: "string" } },
				notify: { type: "boolean", description: "Emit a board_event fyi to peers." },
			},
		},
	},
	{
		name: "intercom_board_update_card",
		description: "Move, check/uncheck, close, edit, or remove a card on the shared Tern Kanban Board (supports card_id OR card_match title substring).",
		inputSchema: {
			type: "object",
			required: ["op"],
			properties: {
				board: { type: ["string", "number"] },
				op: { type: "string", enum: ["move", "check", "close", "edit", "remove"] },
				card_id: { type: "string" },
				card_match: { type: "string", description: "Case-insensitive title substring (resilient against stale IDs)." },
				lane: { type: "string", description: "Destination lane for op=move." },
				position: { type: "number", description: "1-based position for op=move." },
				done: { type: "boolean", description: "Completion flag for op=check." },
				text: { type: "string", description: "New title for op=edit." },
				tags: { type: "array", items: { type: "string" } },
				due: { type: ["string", "boolean"], description: "YYYY-MM-DD or false to clear." },
				notify: { type: "boolean" },
			},
		},
	},
	{
		name: "intercom_board_claim",
		description: "Claim a shared Tern Kanban card, tag it with owner-<alias>, move it to the active or chosen lane, and optionally notify peers.",
		inputSchema: {
			type: "object",
			properties: {
				board: { type: ["string", "number"] },
				card_id: { type: "string" },
				card_match: { type: "string" },
				owner: { type: "string", description: "Owner tag suffix (defaults to caller alias)." },
				lane: { type: "string", description: "Target lane (default 'Doing')." },
				notify_to: { type: "string", description: "Optional target alias/pane/'@all' to send a handoff notification." },
			},
		},
	},
	{
		name: "intercom_board_lane",
		description: "Add, rename, or remove a lane on the shared Tern Kanban Board.",
		inputSchema: {
			type: "object",
			required: ["op"],
			properties: {
				board: { type: ["string", "number"] },
				op: { type: "string", enum: ["add", "rename", "remove"] },
				title: { type: "string", description: "Lane title for add/rename." },
				lane: { type: "string", description: "Existing lane title or id for rename/remove." },
				position: { type: "number", description: "1-based position for add." },
			},
		},
	},
	{
		name: "intercom_whiteboard",
		description: "Open, read, or edit a shared native Tern drawing Canvas block (cx.whiteboard) for collaborative architecture diagrams.",
		inputSchema: {
			type: "object",
			required: ["op"],
			properties: {
				op: { type: "string", enum: ["open", "read", "edit"] },
				pane: { type: ["number", "string"], description: "Optional whiteboard pane id (nil = focused or sole open whiteboard)." },
				how: { type: "string", enum: ["default", "beside", "below", "tab", "pip", "preview"] },
				focus: { type: "boolean" },
				query: { type: "object", description: "For op=read: { ids?, area?, max_shapes? }." },
				edits: { type: "array", items: { type: "object" }, description: "For op=edit: list of Tern WhiteboardEdit operations." },
			},
		},
	},
	{
		name: "intercom_dashboard_open",
		description: "Open or focus Intercom Chat. Defaults to a floating glimpse. Use beside for the sidebar, pip for a corner float or tab for Control Room with Agents and Chat.",
		inputSchema: {
			type: "object",
			properties: {
				how: { type: "string", enum: ["default", "beside", "below", "tab", "glimpse", "over", "pip"] },
				focus: { type: "boolean" },
			},
		},
	},
	{
		name: "intercom_list_resources",
		description:
			"List live Tern resources in this session (boards, whiteboards, open docs/notes, notebooks, panes, browser/git/db panes, sessions) as #<kind>.<ref> placeholders that can be cited in messages or inspected with intercom_resource_read.",
		inputSchema: {
			type: "object",
			properties: {},
		},
	},
	{
		name: "intercom_resource_read",
		description:
			"Read a Tern native resource referenced by a #<kind>[.<ref>] placeholder (e.g. #board, #board.TODO.md, #whiteboard, #pane.12, #pane.12.sel, #doc.README.md, #doc.README.md.L40, #notebook.18, #notebook.18.cell_2, #browser, #git, #db, #session).",
		inputSchema: {
			type: "object",
			required: ["ref"],
			properties: {
				ref: { type: "string", description: "Resource placeholder such as #pane.12, #doc.README.md.L40, #board.TODO.md, #whiteboard, #notebook.18.cell_1." },
				from: { type: "number", description: "Optional 1-based starting line for #doc reads." },
				lines: { type: "number", description: "Optional line/row limit (default 120)." },
				max_chars: { type: "number", description: "Optional character cap (default 12000)." },
			},
		},
	},
];

function toolResult(data: unknown, isError = false): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
	return {
		content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
		...(isError ? { isError: true } : {}),
	};
}

function withRoomActivity(
	service: IntercomService,
	pane: number,
	sessionId: SessionId,
	result: { content: Array<{ type: "text"; text: string }>; isError?: boolean },
	opts: { currentThreadIds?: string[]; excludeMessageIds?: string[] } = {},
): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
	if (result.isError) return result;
	const digest = service.scheduler.takeRetryDigest(pane, sessionId);
	if (digest) result.content.push({ type: "text", text: digest });
	const activity = service.db.getUnreadActivity(pane, sessionId, {
		currentThreadIds: opts.currentThreadIds,
		excludeMessageIds: opts.excludeMessageIds,
		onlyUnnoticed: true,
		maxThreads: 5,
	});
	const notice = formatRoomActivity(activity, {
		hasCurrentThread: (opts.currentThreadIds?.length ?? 0) > 0,
		maxThreads: 5,
	});
	if (!notice) return result;
	if (activity.max_rowid > 0) {
		service.markActivityNoticed(pane, sessionId, activity.max_rowid);
	}
	return {
		...result,
		content: [...result.content, { type: "text", text: notice }],
	};
}

export async function dispatchMcpTool(
	service: IntercomService,
	name: string,
	args: Record<string, unknown>,
	ctx: McpCallerContext,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
	const callerPane = ctx.pane ?? null;
	try {
		if (name === "intercom_whoami") {
			const digest = callerPane == null ? null : service.scheduler.takeRetryDigest(callerPane, service.resolveSession(callerPane));
			const info = service.whoami(callerPane, { markNoticed: true });
			const result = toolResult(ctx.external ? { ...info, external: true } : info);
			if (digest) result.content.push({ type: "text", text: digest });
			return result;
		}
		if (name === "intercom_register" && callerPane === null && args.pane === undefined) {
			const rec = await service.registerExternalAgent({
				alias: typeof args.alias === "string" ? args.alias : undefined,
				role: typeof args.role === "string" ? args.role : undefined,
				tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
				muted: typeof args.muted === "boolean" ? args.muted : undefined,
				cwd: typeof args.cwd === "string" ? args.cwd : ctx.cwd ?? undefined,
			});
			ctx.pane = rec.pane;
			ctx.external = true;
			return toolResult({ ...rec, external: true });
		}
		if (name === "intercom_list_agents" && callerPane === null) {
			const agents = await service.listAgents(
				{
					refresh: args.refresh === true,
					aliveOnly: args.include_exited !== true,
				},
				null,
			);
			return toolResult({
				caller_pane: null,
				external: true,
				count: agents.length,
				agents,
			});
		}
		const identity = callerPane ?? (name === "intercom_register" && typeof args.pane === "number" ? args.pane : null);
		if (identity === null) return toolResult("No Tern pane detected. Call intercom_register first (external MCP clients can omit pane).", true);
		const sessionId = service.resolveSession(identity);
		switch (name) {
			case "intercom_register": {
				if (args.pane !== undefined && args.pane !== identity) throw new Error("Cannot override the caller pane");
				if (ctx.external) {
					const rec = await service.registerExternalAgent({
						pane: identity,
						alias: typeof args.alias === "string" ? args.alias : undefined,
						role: typeof args.role === "string" ? args.role : undefined,
						tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
						muted: typeof args.muted === "boolean" ? args.muted : undefined,
						cwd: typeof args.cwd === "string" ? args.cwd : ctx.cwd ?? undefined,
						sessionId,
					});
					return withRoomActivity(service, identity, sessionId, toolResult({ ...rec, external: true }));
				}
				const rec = service.registerAgent({
					pane: identity,
					parent: args.parent as SpawnAgentInput["parent"],
					alias: typeof args.alias === "string" ? args.alias : undefined,
					role: typeof args.role === "string" ? args.role : undefined,
					tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
					muted: typeof args.muted === "boolean" ? args.muted : undefined,
				}, sessionId);
				ctx.pane = identity;
				return callerPane === null ? toolResult(rec) : withRoomActivity(service, identity, sessionId, toolResult(rec));
			}

			case "intercom_list_agents": {
				const agents = await service.listAgents({
					refresh: args.refresh !== false,
					aliveOnly: args.include_exited !== true,
				}, sessionId);
				return withRoomActivity(
					service,
					identity,
					sessionId,
					toolResult({
						caller_pane: callerPane,
						count: agents.length,
						agents,
					}),
				);
			}

			case "intercom_read_agent": {
				const target = args.target as number | string;
				const res = await service.readAgent({
					target,
					last: typeof args.last === "number" ? args.last : undefined,
					lines: typeof args.lines === "number" ? args.lines : undefined,
					max_chars: typeof args.max_chars === "number" ? args.max_chars : undefined,
				}, sessionId);
				return withRoomActivity(service, identity, sessionId, toolResult(res));
			}

			case "intercom_spawn_agent": {
				const res = await service.spawnAgent({
					agent: typeof args.agent === "string" ? args.agent : undefined,
					command: typeof args.command === "string" ? args.command : undefined,
					cwd: String(args.cwd ?? ""),
					prompt: String(args.prompt ?? ""),
					alias: typeof args.alias === "string" ? args.alias : undefined,
					role: typeof args.role === "string" ? args.role : undefined,
					caller_pane: callerPane,
					parent: args.parent as SpawnAgentInput["parent"],
					parked: args.parked as boolean | undefined,
					how: args.how as SpawnAgentInput["how"],
				}, sessionId);
				return withRoomActivity(service, identity, sessionId, toolResult(res));
			}

			case "intercom_control_agent": {
				const res = await service.controlAgent({
					target: args.target as number | string,
					action: args.action as AgentAction,
				}, sessionId);
				return withRoomActivity(service, identity, sessionId, toolResult(res));
			}

			case "intercom_send": {
				const res = await service.sendMessage({
					from_pane: callerPane,
					to: args.to as number | string,
					targets: args.targets as (number | string)[] | undefined,
					task: args.task as SendMessageInput["task"],
					meta: args.meta as Record<string, unknown> | undefined,
					body: String(args.body ?? ""),
					kind: args.kind as MessageKind | undefined,
					thread_id: typeof args.thread_id === "string" ? args.thread_id : undefined,
					in_reply_to: typeof args.in_reply_to === "string" ? args.in_reply_to : undefined,
					idempotency_key: typeof args.idempotency_key === "string" ? args.idempotency_key : undefined,
				}, sessionId);
				return withRoomActivity(service, identity, sessionId, toolResult(res), {
					currentThreadIds: [res.thread_id],
				});
			}

			case "intercom_task_read": {
				const res = service.tasks.read(sessionId, args.message_id, args.step);
				return withRoomActivity(service, identity, sessionId, toolResult(res), {
					currentThreadIds: [res.thread_id],
				});
			}

			case "intercom_history": {
				if (args.limit !== undefined && typeof args.limit !== "number") throw new Error("Invalid history limit");
				if (args.thread_id !== undefined && typeof args.thread_id !== "string") throw new Error("Invalid thread id");
				if (args.before_message_id !== undefined && typeof args.before_message_id !== "string") throw new Error("Invalid history cursor");
				const res = service.readHistory(identity, sessionId, {
					limit: args.limit, thread_id: args.thread_id, before_message_id: args.before_message_id,
				});
				if (args.thread_id) {
					return withRoomActivity(service, identity, sessionId, toolResult(res), {
						currentThreadIds: [args.thread_id],
					});
				}
				return toolResult(res);
			}

			case "intercom_inbox": {
				const targetPane = typeof args.pane === "number" ? args.pane : callerPane ?? undefined;
				const threadId = typeof args.thread_id === "string" ? args.thread_id : undefined;
				const readingSelf = targetPane !== undefined && identity !== null && targetPane === identity;
				const items = service.getInbox({
					pane: targetPane,
					thread_id: threadId,
					unread_only: args.unread_only !== false,
					limit: typeof args.limit === "number" ? args.limit : 30,
					mark_read: readingSelf,
				}, sessionId);
				return withRoomActivity(
					service,
					identity,
					sessionId,
					toolResult({ pane: targetPane ?? null, count: items.length, messages: items }),
					{
						currentThreadIds: threadId ? [threadId] : undefined,
						excludeMessageIds: readingSelf ? items.map((i) => i.message_id) : undefined,
					},
				);
			}

			case "intercom_mark_read": {
				if (args.message_ids !== undefined && !Array.isArray(args.message_ids)) throw new Error("Invalid message_ids");
				if (args.thread_id !== undefined && typeof args.thread_id !== "string") throw new Error("Invalid thread_id");
				if (args.thread_ids !== undefined && !Array.isArray(args.thread_ids)) throw new Error("Invalid thread_ids");
				if (args.all !== undefined && typeof args.all !== "boolean") throw new Error("Invalid all flag");
				const hasTarget =
					args.all === true ||
					args.message_ids !== undefined ||
					args.thread_id !== undefined ||
					args.thread_ids !== undefined;
				if (!hasTarget) throw new Error("Specify message_ids, thread_id, thread_ids, or all: true");
				const res = service.markRead(
					{
						pane: callerPane ?? undefined,
						message_ids: Array.isArray(args.message_ids) ? args.message_ids.map(String) : undefined,
						thread_id: typeof args.thread_id === "string" ? args.thread_id : undefined,
						thread_ids: Array.isArray(args.thread_ids) ? args.thread_ids.map(String) : undefined,
						all: args.all === true,
					},
					sessionId,
				);
				return withRoomActivity(service, identity, sessionId, toolResult(res));
			}

			case "intercom_ack": {
				const ids = Array.isArray(args.message_ids) ? args.message_ids.map(String) : [];
				const res = service.markRead({ pane: callerPane ?? undefined, message_ids: ids }, sessionId);
				return withRoomActivity(service, identity, sessionId, toolResult(res));
			}

			case "intercom_wait_reply": {
				const threadId = String(args.thread_id ?? "").trim();
				if (!threadId) return toolResult("thread_id is required", true);
				const item = await service.waitReply({
					thread_id: threadId,
					pane: callerPane ?? undefined,
					after_message_id: typeof args.after_message_id === "string" ? args.after_message_id : undefined,
					timeout_ms: typeof args.timeout_ms === "number" ? args.timeout_ms : 60_000,
				}, sessionId);
				return withRoomActivity(
					service,
					identity,
					sessionId,
					toolResult(item ? { received: true, message: item } : { received: false, timed_out: true }),
					{
						currentThreadIds: [threadId],
						excludeMessageIds: item ? [item.message_id] : undefined,
					},
				);
			}

			case "intercom_board_open": {
				const res = await service.openBoard({
					path: String(args.path ?? ""),
					how: args.how as "default" | "beside" | "below" | "tab" | "pip" | "preview" | undefined,
					set_default: args.set_default !== false,
				}, sessionId);
				return withRoomActivity(service, identity, sessionId, toolResult(res));
			}

			case "intercom_board_read": {
				const snap = await service.readBoard({
					board: args.board as string | number | undefined,
					caller_pane: callerPane,
					rows: typeof args.rows === "number" ? args.rows : undefined,
					from: typeof args.from === "number" ? args.from : undefined,
				}, sessionId);
				return withRoomActivity(service, identity, sessionId, toolResult(snap));
			}

			case "intercom_board_add_card": {
				const res = await service.addBoardCard({
					board: args.board as string | number | undefined,
					caller_pane: callerPane,
					lane: String(args.lane ?? ""),
					text: String(args.text ?? ""),
					tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
					due: typeof args.due === "string" ? args.due : undefined,
					subtasks: Array.isArray(args.subtasks) ? (args.subtasks as string[]) : undefined,
					notify: args.notify === true,
				}, sessionId);
				return withRoomActivity(service, identity, sessionId, toolResult(res));
			}

				case "intercom_board_update_card": {
				const res = await service.updateBoardCard({
					board: args.board as string | number | undefined,
					caller_pane: callerPane,
					op: args.op as "move" | "check" | "close" | "edit" | "remove",
					card_id: typeof args.card_id === "string" ? args.card_id : undefined,
					card_match: typeof args.card_match === "string" ? args.card_match : undefined,
					lane: typeof args.lane === "string" ? args.lane : undefined,
					position: typeof args.position === "number" ? args.position : undefined,
					done: typeof args.done === "boolean" ? args.done : undefined,
					text: typeof args.text === "string" ? args.text : undefined,
					tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
					due: typeof args.due === "string" || args.due === false ? args.due : undefined,
					notify: args.notify === true,
				}, sessionId);
				return withRoomActivity(service, identity, sessionId, toolResult(res));
			}

			case "intercom_board_claim": {
				const res = await service.claimBoardCard({
					board: args.board as string | number | undefined,
					caller_pane: callerPane,
					card_id: typeof args.card_id === "string" ? args.card_id : undefined,
					card_match: typeof args.card_match === "string" ? args.card_match : undefined,
					owner: typeof args.owner === "string" ? args.owner : undefined,
					lane: typeof args.lane === "string" ? args.lane : undefined,
					notify_to: typeof args.notify_to === "string" ? args.notify_to : undefined,
				}, sessionId);
				return withRoomActivity(service, identity, sessionId, toolResult(res));
			}

			case "intercom_board_lane": {
				const res = await service.manageBoardLane({
					board: args.board as string | number | undefined,
					caller_pane: callerPane,
					op: args.op as "add" | "rename" | "remove",
					title: typeof args.title === "string" ? args.title : undefined,
					lane: typeof args.lane === "string" ? args.lane : undefined,
					position: typeof args.position === "number" ? args.position : undefined,
				}, sessionId);
				return withRoomActivity(service, identity, sessionId, toolResult(res));
			}

			case "intercom_whiteboard": {
				const res = await service.whiteboard({
					op: args.op as "open" | "read" | "edit",
					pane: args.pane as number | string | undefined,
					how: typeof args.how === "string" ? args.how : undefined,
					focus: typeof args.focus === "boolean" ? args.focus : undefined,
					query: (args.query as Record<string, unknown> | undefined) ?? undefined,
					edits: Array.isArray(args.edits) ? (args.edits as Array<Record<string, unknown>>) : undefined,
				}, sessionId);
				return withRoomActivity(service, identity, sessionId, toolResult(res));
			}

			case "intercom_dashboard_open": {
				const res = await service.openDashboard({
					how: typeof args.how === "string" ? args.how : undefined,
					focus: typeof args.focus === "boolean" ? args.focus : undefined,
				}, sessionId);
				return withRoomActivity(service, identity, sessionId, toolResult(res));
			}

			case "intercom_list_resources": {
				const resources = service.listResources(sessionId);
				return withRoomActivity(service, identity, sessionId, toolResult({ count: resources.length, resources }));
			}

			case "intercom_resource_read": {
				const res = await service.readResource(
					{
						ref: String(args.ref ?? ""),
						from: typeof args.from === "number" ? args.from : undefined,
						lines: typeof args.lines === "number" ? args.lines : undefined,
						max_chars: typeof args.max_chars === "number" ? args.max_chars : undefined,
					},
					sessionId,
				);
				return withRoomActivity(service, identity, sessionId, toolResult(res));
			}

			default:
				return toolResult(`Unknown MCP tool "${name}"`, true);
		}
	} catch (err) {
		return toolResult(err instanceof Error ? err.message : String(err), true);
	}
}

export async function handleMcpJsonRpc(
	service: IntercomService,
	req: JsonRpcRequest,
	ctx: McpCallerContext,
): Promise<JsonRpcResponse | null> {
	// Notifications have no id -> return null (HTTP 202 / no stdio write).
	const isNotification = req.id === undefined;

	switch (req.method) {
		case "initialize": {
			const negotiated = negotiateMcpProtocolVersion(req.params?.protocolVersion);
			ctx.protocolVersion = negotiated;
			return {
				jsonrpc: "2.0",
				id: req.id ?? null,
				result: {
					protocolVersion: negotiated,
					capabilities: {
						tools: { listChanged: false },
						resources: { subscribe: true, listChanged: false },
						logging: {},
					},
					serverInfo: {
						name: "tern-intercom",
						version: "0.3.0",
					},
					instructions:
						"Tern Intercom is a session-scoped shared blackboard connecting omp, Tern ACP agents, and external MCP clients. Messages with @alias/@paneNumber/@all/@carly mentions (or explicit to/targets or in_reply_to) always wake and interrupt the addressed recipients immediately through Tern's native prompt queue; plain posts without mentions (or @note) write silently to the blackboard without interrupting anyone. Pushed digests and messages read via intercom_history or intercom_inbox are automatically treated as read (no manual ack needed; intercom_mark_read is optional). Use intercom_whoami or intercom_list_agents to discover peers, intercom_register to bind an alias (external MCP clients can omit pane), intercom_send to message peers or post notes, intercom_history/intercom_inbox to read messages, intercom_wait_reply to wait synchronously, intercom_task_read for managed @task results, intercom_read_agent for live transcripts, intercom_spawn_agent to start agents, intercom_board_*/intercom_whiteboard for native shared blocks, and intercom_dashboard_open for on-demand Chat or Control Room.",
				},
			};
		}

		case "notifications/initialized":
		case "notifications/cancelled":
			return null;

		case "ping":
			return isNotification ? null : { jsonrpc: "2.0", id: req.id ?? null, result: {} };

		case "logging/setLevel": {
			if (typeof req.params?.level === "string") {
				ctx.logLevel = req.params.level;
			}
			return isNotification ? null : { jsonrpc: "2.0", id: req.id ?? null, result: {} };
		}

		case "resources/list":
			return isNotification
				? null
				: {
						jsonrpc: "2.0",
						id: req.id ?? null,
						result: { resources: MCP_RESOURCES },
					};

		case "resources/read": {
			if (isNotification) return null;
			const uri = typeof req.params?.uri === "string" ? req.params.uri.trim() : "";
			try {
				const callerPane = ctx.pane ?? null;
				const sessionId = callerPane != null ? service.resolveSession(callerPane) : null;
				let payload: unknown;
				if (uri === "intercom://roster") {
					const agents = await service.listAgents({ refresh: false, aliveOnly: true }, sessionId);
					payload = { session_id: sessionId, caller_pane: callerPane, count: agents.length, agents };
				} else if (uri === "intercom://inbox") {
					const messages =
						callerPane != null
							? service.getInbox({ pane: callerPane, unread_only: false, limit: 30, mark_read: false }, sessionId)
							: [];
					payload = { session_id: sessionId, pane: callerPane, count: messages.length, messages };
				} else if (uri === "intercom://history") {
					payload = service.readHistory(null, sessionId, { limit: 30 });
				} else {
					return {
						jsonrpc: "2.0",
						id: req.id ?? null,
						error: { code: -32002, message: `Unknown resource URI: ${uri}` },
					};
				}
				return {
					jsonrpc: "2.0",
					id: req.id ?? null,
					result: {
						contents: [
							{
								uri,
								mimeType: "application/json",
								text: JSON.stringify(payload, null, 2),
							},
						],
					},
				};
			} catch (err) {
				return {
					jsonrpc: "2.0",
					id: req.id ?? null,
					error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
				};
			}
		}

		case "resources/subscribe": {
			if (isNotification) return null;
			const uri = typeof req.params?.uri === "string" ? req.params.uri.trim() : "";
			if (!MCP_RESOURCES.some((r) => r.uri === uri)) {
				return {
					jsonrpc: "2.0",
					id: req.id ?? null,
					error: { code: -32002, message: `Unknown resource URI: ${uri}` },
				};
			}
			ctx.subscriptions ??= new Set<string>();
			ctx.subscriptions.add(uri);
			return { jsonrpc: "2.0", id: req.id ?? null, result: {} };
		}

		case "resources/unsubscribe": {
			if (isNotification) return null;
			const uri = typeof req.params?.uri === "string" ? req.params.uri.trim() : "";
			ctx.subscriptions?.delete(uri);
			return { jsonrpc: "2.0", id: req.id ?? null, result: {} };
		}

		case "tools/list":
			return isNotification
				? null
				: {
						jsonrpc: "2.0",
						id: req.id ?? null,
						result: { tools: MCP_TOOLS },
					};

		case "tools/call": {
			if (isNotification) return null;
			const toolName = typeof req.params?.name === "string" ? req.params.name : "";
			const toolArgs =
				req.params?.arguments && typeof req.params.arguments === "object"
					? (req.params.arguments as Record<string, unknown>)
					: {};
			const result = await dispatchMcpTool(service, toolName, toolArgs, ctx);
			return {
				jsonrpc: "2.0",
				id: req.id ?? null,
				result,
			};
		}

		default:
			if (isNotification) return null;
			return {
				jsonrpc: "2.0",
				id: req.id ?? null,
				error: {
					code: -32601,
					message: `Method not found: ${req.method}`,
				},
			};
	}
}
