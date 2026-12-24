import type { Attachment } from "./attachments.ts";

// Null is the isolated legacy room. It never means all sessions.
export type SessionId = number | null;

export function isSessionId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export type AgentState = "idle" | "working" | "waiting_input" | "exited";
export type AgentOrigin = "tern_omp" | "tern_acp" | "mcp_external";
export type AgentTransport = "omp_extension" | "agents_ask" | "mcp_inbox";
export type MessageKind = "request" | "reply" | "fyi" | "handoff" | "board_event";
export type DeliveryMode = "push_now" | "inbox_only";
export type DeliveryStatus = "queued" | "pushing" | "delivered" | "acked" | "failed";
export type CarlyRequestSource = "chat" | "agent" | "external";

export interface CarlyDeliveryRecord {
	message_id: string;
	source: CarlyRequestSource;
	mode: DeliveryMode;
	dispatch_started_at: number | null;
	attempts: number;
	pushed_at: number | null;
	last_error: string | null;
	reply_message_id: string | null;
	acked_at: number | null;
}
export type DeliverySemanticState = "accepted" | "delivered" | "failed";
export type MessageDeliverySummaryStatus = "accepted" | "delivered" | "partial" | "failed";
export type AgentCompletionResult = "done" | "failed" | "exited" | "closed" | "waiting_input" | "session_ended";

export interface DeliveryAckInfo {
	acked: boolean;
	acked_at: number | null;
	state: "acked" | "delivered" | "pending" | "failed";
	transport: string | null;
	receipt: string | null;
	resolved_waiters: number;
}

export interface MessageAckSummary {
	available: boolean;
	acked: boolean;
	acked_count: number;
	delivered_count: number;
	accepted_count: number;
	failed_count: number;
	acked_at: number | null;
	receipts: Array<{
		delivery_id: number | string;
		target_pane: number | null;
		target_alias: string | null;
		delivery_state: DeliverySemanticState;
		status: DeliveryStatus;
		acked: boolean;
		acked_at: number | null;
		pushed_at: number | null;
		transport: string | null;
		receipt: string | null;
		error: string | null;
	}>;
}

export interface AgentStatusView {
	pane: number;
	alias: string | null;
	role: string | null;
	state: AgentState;
	alive: boolean;
	parked: boolean;
	parent_pane: number | null;
	completed: boolean;
	result: AgentCompletionResult | null;
	last_message: string | null;
	delivery_error: string | null;
	finished_at: number | null;
	updated_at: number;
}

export interface ServerInfo {
	version: number;
	pid: number;
	host: string;
	port: number;
	token: string;
	started_at: string;
}

export interface AgentSyncRow {
	pane: number;
	title?: string | null;
	cwd: string;
	command?: string | null;
	program?: string | null;
	model?: string | null;
	state: AgentState;
	last_message?: string | null;
	delivery_error?: string | null;
	session?: number | null;
	tab?: number | null;
	focused?: boolean;
	parked?: boolean;
}

export interface BoardDiscoveryRow {
	path: string;
	pane: number | null;
	open: boolean;
}

export type TernResourceKind =
	| "board"
	| "whiteboard"
	| "pane"
	| "doc"
	| "notebook"
	| "browser"
	| "git"
	| "db"
	| "session";

export interface HubResourceSummary {
	id: string;
	kind: TernResourceKind;
	label: string;
	detail?: string | null;
	pane?: number | null;
	path?: string | null;
	session_id?: number | null;
}

export interface MessageResourceRef {
	raw: string;
	kind: TernResourceKind;
	ref: string | null;
	target: string | null;
	subref: string | null;
	resolved: boolean;
	label?: string;
	pane?: number | null;
	path?: string | null;
	detail?: string | null;
}

export interface WindowSyncPayload {
	session_id?: SessionId;
	session_name?: string | null;
	session_ids?: number[];
	sessions?: Array<{ id: number; name: string }>;
	pane_sessions?: Array<{ pane: number; session: number }>;
	resources?: HubResourceSummary[];
	window_id: string;
	conn_id: string;
	focused_pane?: number | null;
	last_active_at?: number;
	hub_pane?: number | null;
	agents?: AgentSyncRow[];
	boards?: BoardDiscoveryRow[];
}

export interface WindowEventPayload {
	window_id: string;
	conn_id: string;
	session_id?: SessionId;
	type: "agent_state" | "agent_finished" | "pane_created" | "pane_closed" | "focus" | "session_ended";
	at?: number;
	payload: Record<string, unknown>;
}

export interface RpcRequest {
	id: string;
	method: string;
	params: Record<string, unknown>;
}

export interface RpcReply {
	id: string;
	ok: boolean;
	result?: unknown;
	error?: {
		code: string;
		message: string;
	};
}

export interface AgentRecord {
	pane: number;
	parent_pane: number | null;
	parked: boolean;
	alias: string | null;
	role: string | null;
	tags: string[];
	title: string | null;
	cwd: string | null;
	command: string | null;
	program: string | null;
	model: string | null;
	origin?: AgentOrigin;
	transport?: AgentTransport;
	state: AgentState;
	last_message: string | null;
	delivery_error: string | null;
	window_id: string | null;
	session_id: number | null;
	tab_id: number | null;
	muted: boolean;
	alive: boolean;
	updated_at: number;
}

export interface ThreadRecord {
	session_id: SessionId;
	id: string;
	subject: string | null;
	created_at: number;
	updated_at: number;
}

export interface MessageRecord {
	id: string;
	thread_id: string;
	in_reply_to: string | null;
	from_pane: number | null;
	from_label: string;
	to_target: string;
	kind: MessageKind;
	body: string;
	meta: Record<string, unknown>;
	created_at: number;
}

export interface DeliveryRecord {
	id: number;
	message_id: string;
	target_pane: number;
	mode: DeliveryMode;
	status: DeliveryStatus;
	attempts: number;
	last_error: string | null;
	transport: string | null;
	receipt: string | null;
	pushed_at: number | null;
	acked_at: number | null;
	created_at: number;
}

export interface InboxItem {
	message_id: string;
	delivery_id: number;
	thread_id: string;
	in_reply_to: string | null;
	from_pane: number | null;
	from_label: string;
	to_target: string;
	target_pane: number;
	kind: MessageKind;
	body: string;
	meta: { attachments?: Attachment[]; carly_sender?: true; resources?: MessageResourceRef[] };
	mode: DeliveryMode;
	status: DeliveryStatus;
	created_at: number;
	pushed_at: number | null;
	acked_at: number | null;
}

export interface UnreadThreadSummary {
	thread_id: string;
	subject: string | null;
	unread_count: number;
	new_since_notice: number;
	mentioned_count: number;
	senders: string[];
	latest_message_id: string;
	latest_from: string;
	latest_to: string;
	latest_kind: MessageKind;
	latest_preview: string;
	latest_at: number;
	in_current_batch?: boolean;
}

export interface RoomActivitySummary {
	total_unread_threads: number;
	total_unread_messages: number;
	newly_active_threads: number;
	older_unread_threads: number;
	max_rowid: number;
	threads: UnreadThreadSummary[];
}

export interface IntercomSettings {
	auto_push_paused: boolean;
	default_board_path: string | null;
}

export interface BoardCard {
	id: string;
	text: string;
	done: boolean;
	tags: string[];
	due?: string | null;
}

export interface BoardLane {
	id: string;
	title?: string | null;
	complete: boolean;
	more?: number;
	cards: BoardCard[];
}

export interface BoardSnapshot {
	path: string;
	phase: string;
	open: number;
	done: number;
	first?: number;
	total?: number;
	more?: number;
	lanes: BoardLane[];
}

export interface HubAgentSummary {
	pane: number;
	session_id?: SessionId;
	session_name?: string | null;
	parent_pane: number | null;
	parked: boolean;
	alias: string | null;
	role: string | null;
	title: string | null;
	cwd: string | null;
	program: string | null;
	command: string | null;
	model: string | null;
	origin?: AgentOrigin;
	transport?: AgentTransport;
	state: AgentState;
	muted: boolean;
	queued_count: number;
	unread_count: number;
	last_message: string | null;
}

export interface HubAvatarEntry {
	key: string;
	path: string;
	mime: string;
	source: "custom" | "builtin";
	version: string;
}

export interface HubMessageSummary {
	from_alive: boolean | null;
	from_program?: string | null;
	from_command?: string | null;
	from_origin?: AgentOrigin | null;
	id: string;
	thread_id: string;
	in_reply_to: string | null;
	from_pane: number | null;
	from_label: string;
	to_target: string;
	kind: MessageKind;
	body: string;
	meta: { attachments?: Attachment[]; carly_sender?: true; resources?: MessageResourceRef[] };
	delivery_status: DeliveryStatus | "none";
	created_at: number;
}

export interface HubBoardSummary {
	path: string;
	open_count: number;
	done_count: number;
	lanes: Array<{ title: string; count: number; complete: boolean }>;
}

export interface HubBriefing {
	summary: string;
	updated_at: number;
	author: string;
}

export interface HubSnapshot {
	session_id: SessionId;
	history_revision: number;
	generated_at: number;
	settings: IntercomSettings;
	counts: {
		agents_online: number;
		agents_working: number;
		agents_idle: number;
		agents_waiting: number;
		queued_deliveries: number;
		unread_messages: number;
	};
	all_counts?: {
		agents_online: number;
		agents_working: number;
		agents_waiting: number;
	};
	agents: HubAgentSummary[];
	all_agents?: HubAgentSummary[];
	messages: HubMessageSummary[];
	board: HubBoardSummary | null;
	briefing?: HubBriefing | null;
	resources?: HubResourceSummary[];
	avatars?: Record<string, HubAvatarEntry>;
	avatars_dir?: string;
}
