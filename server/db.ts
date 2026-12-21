import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type {
	AgentOrigin,
	AgentRecord,
	AgentState,
	AgentSyncRow,
	AgentTransport,
	BoardSnapshot,
	CarlyDeliveryRecord,
	CarlyRequestSource,
	DeliveryMode,
	DeliveryRecord,
	DeliveryStatus,
	HubBoardSummary,
	HubMessageSummary,
	HubSnapshot,
	InboxItem,
	IntercomSettings,
	MessageKind,
	MessageRecord,
	RoomActivitySummary,
	SessionId,
	ThreadRecord,
	UnreadThreadSummary,
} from "./types.ts";

function truncatePreview(text: string, maxChars: number): string {
	const clean = text.replace(/\s+/g, " ").trim();
	const chars = Array.from(clean);
	if (chars.length <= maxChars) return clean;
	return chars.slice(0, maxChars).join("") + "…";
}

function previewMessageBody(body: string, metaJson: string, maxChars = 72): string {
	const clean = truncatePreview(body, maxChars);
	if (clean) return clean;
	try {
		const meta = JSON.parse(metaJson) as { attachments?: unknown[] };
		const count = Array.isArray(meta.attachments) ? meta.attachments.length : 0;
		if (count === 1) return "[1 image]";
		if (count > 1) return `[${count} images]`;
	} catch {
		// Ignore malformed metadata.
	}
	return "(empty)";
}

export function makeId(prefix: string): string {
	return `${prefix}_${randomBytes(4).toString("hex")}`;
}

export class IntercomDb {
	readonly sqlite: Database;
	private readonly cachedBoards = new Map<SessionId, HubBoardSummary>();

	constructor(filename: string) {
		this.sqlite = new Database(filename, { create: true });
		this.sqlite.exec("PRAGMA journal_mode = WAL;");
		this.sqlite.exec("PRAGMA busy_timeout = 5000;");
		this.sqlite.exec("PRAGMA foreign_keys = ON;");
		this.sqlite.transaction(() => this.initSchema())();
	}

	close(): void {
		this.sqlite.close();
	}

	private initSchema(): void {
		const threadColumns = this.sqlite.query<{ name: string }, []>("PRAGMA table_info(threads)").all();
		const upgrade = threadColumns.length > 0 && !threadColumns.some(c => c.name === "session_id");
		if (upgrade) {
			// SQLite cannot remove the old global UNIQUE(alias) constraint in place.
			this.sqlite.exec(`ALTER TABLE agents RENAME TO agents_v1;
				ALTER TABLE threads ADD COLUMN session_id INTEGER;`);
		}
		this.sqlite.exec(`
			CREATE TABLE IF NOT EXISTS agents (
				pane INTEGER PRIMARY KEY,
				alias TEXT,
				parent_pane INTEGER REFERENCES agents(pane) CHECK(parent_pane <> pane),
				parked INTEGER NOT NULL DEFAULT 0,
				role TEXT,
				tags_json TEXT NOT NULL DEFAULT '[]',
				title TEXT,
				cwd TEXT,
				command TEXT,
				program TEXT,
				model TEXT,
				state TEXT NOT NULL DEFAULT 'idle',
				last_message TEXT,
				delivery_error TEXT,
				window_id TEXT,
				session_id INTEGER,
				tab_id INTEGER,
				muted INTEGER NOT NULL DEFAULT 0,
				alive INTEGER NOT NULL DEFAULT 1,
				origin TEXT,
				mesh_pid INTEGER,
				updated_at INTEGER NOT NULL
			);

			CREATE UNIQUE INDEX IF NOT EXISTS idx_session_alias ON agents(COALESCE(session_id, -1), alias COLLATE NOCASE);
			CREATE INDEX IF NOT EXISTS idx_agents_session ON agents(session_id, alive);
			CREATE TABLE IF NOT EXISTS threads (
				id TEXT PRIMARY KEY,
				session_id INTEGER,
				subject TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_threads_session ON threads(session_id);
			CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, session_id INTEGER);
			CREATE TABLE IF NOT EXISTS messages (
				id TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL,
				in_reply_to TEXT,
				from_pane INTEGER,
				from_label TEXT NOT NULL,
				to_target TEXT NOT NULL,
				kind TEXT NOT NULL,
				body TEXT NOT NULL,
				meta_json TEXT NOT NULL DEFAULT '{}',
				created_at INTEGER NOT NULL,
				FOREIGN KEY(thread_id) REFERENCES threads(id)
			);

			CREATE TABLE IF NOT EXISTS carly_deliveries (
				message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
				source TEXT NOT NULL,
				mode TEXT NOT NULL,
				dispatch_started_at INTEGER,
				attempts INTEGER NOT NULL DEFAULT 0,
				pushed_at INTEGER,
				last_error TEXT,
				reply_message_id TEXT,
				acked_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS idx_carly_pending ON carly_deliveries(message_id)
				WHERE mode <> 'inbox_only' AND dispatch_started_at IS NULL AND acked_at IS NULL;

			CREATE TABLE IF NOT EXISTS managed_posts (
				message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
				active_pane INTEGER UNIQUE,
				state_json TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS managed_results (
				message_id TEXT REFERENCES managed_posts(message_id) ON DELETE CASCADE,
				step INTEGER NOT NULL,
				last_message TEXT NOT NULL,
				PRIMARY KEY (message_id, step)
			);
			CREATE TABLE IF NOT EXISTS managed_task_reaps (
				pane INTEGER PRIMARY KEY,
				session_id INTEGER,
				retired_at INTEGER NOT NULL,
				reap_after INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_managed_task_reaps_session
				ON managed_task_reaps(session_id, retired_at, pane);

			CREATE TABLE IF NOT EXISTS deliveries (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				message_id TEXT NOT NULL,
				target_pane INTEGER NOT NULL,
				mode TEXT NOT NULL,
				status TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				last_error TEXT,
				transport TEXT,
				receipt TEXT,
				pushed_at INTEGER,
				acked_at INTEGER,
				created_at INTEGER NOT NULL,
				FOREIGN KEY(message_id) REFERENCES messages(id)
			);

			CREATE TABLE IF NOT EXISTS message_idempotency (
				session_key TEXT NOT NULL,
				idempotency_key TEXT NOT NULL,
				message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
				created_at INTEGER NOT NULL,
				PRIMARY KEY (session_key, idempotency_key)
			);

			CREATE INDEX IF NOT EXISTS idx_deliveries_target_status
				ON deliveries(target_pane, status, created_at);
			CREATE INDEX IF NOT EXISTS idx_deliveries_message
				ON deliveries(message_id);
			CREATE INDEX IF NOT EXISTS idx_messages_thread_created
				ON messages(thread_id, created_at);
			CREATE INDEX IF NOT EXISTS idx_messages_recent ON messages(created_at);

			CREATE TABLE IF NOT EXISTS settings (
				key TEXT PRIMARY KEY,
				value_json TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS agent_room_reads (
				pane INTEGER PRIMARY KEY,
				session_id INTEGER,
				read_rowid INTEGER NOT NULL DEFAULT 0,
				noticed_rowid INTEGER NOT NULL DEFAULT 0,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_agent_room_reads_session ON agent_room_reads(session_id);

			CREATE TABLE IF NOT EXISTS agent_thread_reads (
				pane INTEGER NOT NULL,
				thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
				read_rowid INTEGER NOT NULL DEFAULT 0,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (pane, thread_id)
			);
		`);
		if (upgrade) {
			const columns = this.sqlite.query<{ name: string }, []>("PRAGMA table_info(agents_v1)").all();
			const names = columns.map(c => c.name).join(", ");
			this.sqlite.exec(`INSERT INTO agents (${names}) SELECT ${names} FROM agents_v1;
				DROP TABLE agents_v1;
				UPDATE agents AS child SET parent_pane = NULL WHERE EXISTS (
					SELECT 1 FROM agents AS parent WHERE parent.pane = child.parent_pane
					AND child.session_id IS NOT parent.session_id
				);
				-- A thread belongs to one room only if all known participants agree.
				-- Standalone human notes and ambiguous conversations stay in legacy storage.
				WITH participants AS (
					SELECT thread_id, from_pane AS pane FROM messages WHERE from_pane IS NOT NULL
					UNION ALL SELECT m.thread_id, d.target_pane FROM messages m JOIN deliveries d ON d.message_id = m.id
				), owners AS (
					SELECT thread_id, MIN(a.session_id) AS session_id FROM participants p LEFT JOIN agents a ON a.pane = p.pane
					GROUP BY thread_id HAVING COUNT(*) = COUNT(a.session_id) AND MIN(a.session_id) = MAX(a.session_id)
				)
				UPDATE threads SET session_id = owners.session_id FROM owners WHERE threads.id = owners.thread_id;
				INSERT INTO attachments (id, session_id)
				SELECT j.value ->> '$.id', CASE WHEN COUNT(DISTINCT COALESCE(t.session_id, -1)) = 1 THEN MIN(t.session_id) END
				FROM messages m JOIN threads t ON t.id = m.thread_id, json_each(m.meta_json, '$.attachments') j
				WHERE j.type = 'object' AND json_extract(j.value, '$.id') IS NOT NULL GROUP BY 1;`);
		}
		// An interrupted start may already have created a pane. Never replay it blindly.
		this.sqlite.exec(`UPDATE managed_posts SET state_json = json_set(state_json,
			'$.status', 'failed', '$.error', 'Companion restarted during launch or delivery; check panes before retrying')
			WHERE active_pane IS NULL AND json_extract(state_json, '$.status') IN ('starting', 'delivering')`);
		// Older schedulers demoted busy recipients. Only restore an immediate fan-out
		// when a sibling proves its original mode. Legacy tables have no refusal log.
		if (this.sqlite.query(`SELECT 1 FROM pragma_table_info('deliveries') WHERE name = 'last_error'`).get()) {
			this.sqlite.exec(`UPDATE deliveries AS stalled SET mode = 'push_now'
				WHERE stalled.status = 'queued' AND stalled.mode = 'push_when_idle'
				  AND (stalled.last_error LIKE '%pending prompt%' OR stalled.last_error LIKE '%待处理的提示词%')
				  AND EXISTS (SELECT 1 FROM deliveries AS sibling
				              WHERE sibling.message_id = stalled.message_id
				                AND sibling.target_pane <> stalled.target_pane AND sibling.mode = 'push_now')`);
		}
		// Additive columns for omp IRC mesh integration and delivery receipts (safe on existing DBs).
		const agentCols = this.sqlite.query<{ name: string }, []>("PRAGMA table_info(agents)").all();
		if (!agentCols.some((c) => c.name === "origin")) {
			this.sqlite.exec("ALTER TABLE agents ADD COLUMN origin TEXT;");
		}
		if (!agentCols.some((c) => c.name === "mesh_pid")) {
			this.sqlite.exec("ALTER TABLE agents ADD COLUMN mesh_pid INTEGER;");
		}
		const deliveryCols = this.sqlite.query<{ name: string }, []>("PRAGMA table_info(deliveries)").all();
		if (!deliveryCols.some((c) => c.name === "transport")) {
			this.sqlite.exec("ALTER TABLE deliveries ADD COLUMN transport TEXT;");
		}
		if (!deliveryCols.some((c) => c.name === "receipt")) {
			this.sqlite.exec("ALTER TABLE deliveries ADD COLUMN receipt TEXT;");
		}
		this.sqlite.exec("CREATE INDEX IF NOT EXISTS idx_agents_mesh_pid ON agents(mesh_pid);");
		// Liveness must be re-established by Tern after a restart. Keep placement and lineage.
		this.sqlite.exec("UPDATE agents SET alive = 0, state = 'exited' WHERE alive = 1");
	}

	// ---- Settings ----

	private settingsPrefix(sessionId: SessionId): string {
		return sessionId === null ? "" : `session/${sessionId}/`;
	}

	getSettings(sessionId: SessionId = null): IntercomSettings {
		const prefix = this.settingsPrefix(sessionId);
		const rows = this.sqlite.query<{ key: string; value_json: string }, [string, string]>(
			"SELECT key, value_json FROM settings WHERE key IN (?, ?)",
		).all(prefix + "auto_push_paused", prefix + "default_board_path");
		const map = new Map<string, unknown>();
		for (const row of rows) {
			try {
				map.set(row.key.slice(prefix.length), JSON.parse(row.value_json));
			} catch {
				// Ignore malformed entry.
			}
		}
		return {
			auto_push_paused: map.get("auto_push_paused") === true,
			default_board_path:
				typeof map.get("default_board_path") === "string" && (map.get("default_board_path") as string).length > 0
					? (map.get("default_board_path") as string)
					: null,
		};
	}

	updateSettings(patch: Partial<IntercomSettings>, sessionId: SessionId = null): IntercomSettings {
		const prefix = this.settingsPrefix(sessionId);
		const stmt = this.sqlite.query(
			"INSERT INTO settings(key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
		);
		if (patch.auto_push_paused !== undefined) {
			stmt.run(prefix + "auto_push_paused", JSON.stringify(Boolean(patch.auto_push_paused)));
		}
		if (patch.default_board_path !== undefined) {
			stmt.run(prefix + "default_board_path", JSON.stringify(patch.default_board_path));
			this.cachedBoards.delete(sessionId);
		}
		return this.getSettings(sessionId);
	}

	setCachedBoard(snapshot: BoardSnapshot | null, sessionId: SessionId = null): void {
		if (!snapshot) {
			this.cachedBoards.delete(sessionId);
			return;
		}
		this.cachedBoards.set(sessionId, {
			path: snapshot.path,
			open_count: snapshot.open,
			done_count: snapshot.done,
			lanes: snapshot.lanes.map((l) => ({
				title: l.title || "(untitled)",
				count: l.cards.length + (l.more ?? 0),
				complete: Boolean(l.complete),
			})),
		});
	}

	getCachedBoard(sessionId: SessionId = null): HubBoardSummary | null {
		return this.cachedBoards.get(sessionId) ?? null;
	}

	// ---- Agents ----

	private mapAgent(row: Record<string, unknown>): AgentRecord {
		let tags: string[] = [];
		try {
			const parsed = JSON.parse(String(row.tags_json ?? "[]"));
			if (Array.isArray(parsed)) tags = parsed.map(String);
		} catch {
			tags = [];
		}
		const pane = Number(row.pane);
		const program = (row.program as string | null) ?? null;
		const command = (row.command as string | null) ?? null;
		const rawOrigin = (row.origin as AgentOrigin | null) ?? null;
		const isOmp =
			rawOrigin === "tern_omp" ||
			rawOrigin === "omp_external" ||
			(rawOrigin === null &&
				(program?.trim().toLowerCase() === "omp" ||
					/^(?:.*\/)?omp(?:\s|$)/i.test(command?.trim() ?? "")));
		const origin: AgentOrigin = rawOrigin ?? (isOmp ? "tern_omp" : "tern_acp");
		const meshPid = row.mesh_pid === null || row.mesh_pid === undefined ? null : Number(row.mesh_pid);
		const transport: AgentTransport =
			origin === "mcp_external"
				? "mcp_inbox"
				: (origin === "tern_omp" || origin === "omp_external") && meshPid !== null
					? "omp_irc"
					: "agents_ask";
		return {
			pane,
			parent_pane: row.parent_pane == null ? null : Number(row.parent_pane),
			parked: row.parked === 1,
			alias: (row.alias as string | null) ?? null,
			role: (row.role as string | null) ?? null,
			tags,
			title: (row.title as string | null) ?? null,
			cwd: (row.cwd as string | null) ?? null,
			command,
			program,
			model: (row.model as string | null) ?? null,
			origin,
			mesh_pid: meshPid,
			transport,
			state: (row.state as AgentState) ?? "idle",
			last_message: (row.last_message as string | null) ?? null,
			delivery_error: (row.delivery_error as string | null) ?? null,
			window_id: (row.window_id as string | null) ?? null,
			session_id: row.session_id === null || row.session_id === undefined ? null : Number(row.session_id),
			tab_id: row.tab_id === null || row.tab_id === undefined ? null : Number(row.tab_id),
			muted: Number(row.muted ?? 0) !== 0,
			alive: Number(row.alive ?? 1) !== 0,
			updated_at: Number(row.updated_at ?? 0),
		};
	}

	getAgent(pane: number): AgentRecord | null {
		const row = this.sqlite
			.query<Record<string, unknown>, [number]>("SELECT * FROM agents WHERE pane = ?")
			.get(pane);
		return row ? this.mapAgent(row) : null;
	}

	isTaskPane(pane: number): boolean {
		return this.sqlite.query("SELECT 1 FROM managed_posts WHERE active_pane = ?").get(pane) !== null;
	}

	scheduleTaskReap(pane: number, sessionId: SessionId, retiredAt: number, reapAfter: number): void {
		this.sqlite
			.query(
				`INSERT INTO managed_task_reaps (pane, session_id, retired_at, reap_after)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(pane) DO UPDATE SET
				   session_id = excluded.session_id,
				   retired_at = excluded.retired_at,
				   reap_after = excluded.reap_after`,
			)
			.run(pane, sessionId, retiredAt, reapAfter);
	}

	touchTaskReap(pane: number, reapAfter: number): boolean {
		return (
			this.sqlite
				.query("UPDATE managed_task_reaps SET reap_after = MAX(reap_after, ?) WHERE pane = ?")
				.run(reapAfter, pane).changes > 0
		);
	}

	removeTaskReap(pane: number): boolean {
		return this.sqlite.query("DELETE FROM managed_task_reaps WHERE pane = ?").run(pane).changes > 0;
	}

	clearTaskReapsForSession(sessionId: SessionId): void {
		this.sqlite.query("DELETE FROM managed_task_reaps WHERE session_id IS ?").run(sessionId);
	}

	listTaskReaps(): Array<{ pane: number; session_id: SessionId; retired_at: number; reap_after: number }> {
		const rows = this.sqlite
			.query<{ pane: number; session_id: number | null; retired_at: number; reap_after: number }, []>(
				"SELECT pane, session_id, retired_at, reap_after FROM managed_task_reaps ORDER BY session_id ASC, retired_at ASC, pane ASC",
			)
			.all();
		return rows.map((r) => ({
			pane: Number(r.pane),
			session_id: r.session_id === null ? null : Number(r.session_id),
			retired_at: Number(r.retired_at),
			reap_after: Number(r.reap_after),
		}));
	}

	hasPendingDeliveries(pane: number): boolean {
		return (
			this.sqlite
				.query("SELECT 1 FROM deliveries WHERE target_pane = ? AND status IN ('queued', 'pushing') AND mode <> 'inbox_only' LIMIT 1")
				.get(pane) !== null
		);
	}

	hasLiveChildren(pane: number): boolean {
		return (
			this.sqlite
				.query("SELECT 1 FROM agents WHERE parent_pane = ? AND alive = 1 AND state <> 'exited' LIMIT 1")
				.get(pane) !== null
		);
	}

	liveHandles(sessionId: SessionId) {
		return this.sqlite.query<Pick<AgentRecord, "pane" | "alias">, [SessionId]>(
			"SELECT pane, alias FROM agents WHERE session_id IS ? AND alive = 1 AND state <> 'exited' ORDER BY pane",
		).all(sessionId);
	}

	getAgentByAlias(alias: string, sessionId: SessionId = null): AgentRecord | null {
		const row = this.sqlite
			.query<Record<string, unknown>, [string, SessionId]>("SELECT * FROM agents WHERE alias = ? COLLATE NOCASE AND session_id IS ?")
			.get(alias, sessionId);
		return row ? this.mapAgent(row) : null;
	}

	listAgents(opts: { aliveOnly?: boolean; sessionId?: SessionId } = {}): AgentRecord[] {
		const sql = opts.aliveOnly
			? "SELECT * FROM agents WHERE session_id IS ? AND alive = 1 ORDER BY pane ASC"
			: "SELECT * FROM agents WHERE session_id IS ? ORDER BY alive DESC, updated_at DESC, pane ASC";
		return this.sqlite
			.query<Record<string, unknown>, [SessionId]>(sql)
			.all(opts.sessionId ?? null)
			.map((r) => this.mapAgent(r));
	}

	resolveAgent(target: number | string, sessionId: SessionId = null): AgentRecord | null {
		const raw = String(target).trim();
		if (!raw) return null;
		const stripped = raw.startsWith("pane:")
			? raw.slice(5)
			: raw.startsWith("agent://")
				? raw.slice("agent://".length).split("/")[0] ?? ""
				: raw;
		if (/^\d+$/.test(stripped)) {
			const num = Number(stripped);
			const agent = this.getAgent(num);
			if (agent && agent.session_id === sessionId) return agent;
			const byMesh = this.getAgentByMeshPid(num, sessionId);
			if (byMesh) return byMesh;
			return null;
		}
		const byAlias = this.getAgentByAlias(raw, sessionId);
		if (byAlias) return byAlias;
		// Fallback: unique title substring match among alive agents.
		const alive = this.listAgents({ aliveOnly: true, sessionId });
		const lower = raw.toLowerCase();
		const matches = alive.filter(
			(a) => (a.title && a.title.toLowerCase().includes(lower)) || (a.role && a.role.toLowerCase() === lower),
		);
		return matches.length === 1 ? (matches[0] ?? null) : null;
	}

	getAgentByMeshPid(meshPid: number, sessionId?: SessionId): AgentRecord | null {
		if (sessionId !== undefined) {
			const row = this.sqlite
				.query<Record<string, unknown>, [number, SessionId]>(
					"SELECT * FROM agents WHERE mesh_pid = ? AND session_id IS ? AND alive = 1 LIMIT 1",
				)
				.get(meshPid, sessionId);
			if (row) return this.mapAgent(row);
		}
		const fallback = this.sqlite
			.query<Record<string, unknown>, [number]>(
				"SELECT * FROM agents WHERE mesh_pid = ? AND alive = 1 ORDER BY updated_at DESC LIMIT 1",
			)
			.get(meshPid);
		if (!fallback) return null;
		const mapped = this.mapAgent(fallback);
		if (sessionId !== undefined && mapped.session_id !== sessionId) return null;
		return mapped;
	}

	listAllLiveAgents(): AgentRecord[] {
		return this.sqlite
			.query<Record<string, unknown>, []>("SELECT * FROM agents WHERE alive = 1 AND state <> 'exited' ORDER BY pane ASC")
			.all()
			.map((r) => this.mapAgent(r));
	}

	setAgentMeshPid(pane: number, meshPid: number | null): void {
		this.sqlite.query("UPDATE agents SET mesh_pid = ? WHERE pane = ?").run(meshPid, pane);
	}

	upsertExternalAgent(
		opts: {
			pane: number;
			origin: "omp_external" | "mcp_external";
			mesh_pid: number;
			session_id?: SessionId;
			alias?: string | null;
			role?: string | null;
			tags?: string[];
			title?: string | null;
			cwd?: string | null;
			program?: string | null;
			state?: AgentState;
			muted?: boolean;
			alive?: boolean;
		},
		now = Date.now(),
	): AgentRecord {
		const existing = this.getAgent(opts.pane);
		const sessionId = opts.session_id !== undefined ? opts.session_id : existing?.session_id ?? null;
		const alias = opts.alias !== undefined ? opts.alias?.trim() || null : existing?.alias ?? null;
		if (alias) {
			const holder = this.getAgentByAlias(alias, sessionId);
			if (holder && holder.pane !== opts.pane) {
				if (!holder.alive) {
					this.sqlite.query("UPDATE agents SET alias = NULL WHERE pane = ?").run(holder.pane);
				} else {
					throw new Error(`Agent alias already in use: ${alias}`);
				}
			}
		}
		const state = opts.state ?? existing?.state ?? "idle";
		const alive = opts.alive === undefined ? state !== "exited" : opts.alive;
		if (!existing) {
			this.sqlite
				.query(
					`INSERT INTO agents (
						pane, alias, role, tags_json, title, cwd, command, program, model,
						state, window_id, session_id, tab_id, parked, muted, alive, origin, mesh_pid, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, NULL, ?, NULL, 0, ?, ?, ?, ?, ?)`,
				)
				.run(
					opts.pane,
					alias,
					opts.role ?? null,
					JSON.stringify(opts.tags ?? []),
					opts.title ?? null,
					opts.cwd ?? null,
					opts.program ?? (opts.origin === "omp_external" ? "omp" : "mcp"),
					state,
					sessionId,
					opts.muted ? 1 : 0,
					alive ? 1 : 0,
					opts.origin,
					opts.mesh_pid,
					now,
				);
		} else {
			this.sqlite
				.query(
					`UPDATE agents SET
						alias = ?,
						role = ?,
						tags_json = ?,
						title = COALESCE(?, title),
						cwd = COALESCE(?, cwd),
						program = COALESCE(?, program),
						state = ?,
						session_id = ?,
						muted = ?,
						alive = ?,
						origin = ?,
						mesh_pid = ?,
						updated_at = ?
					 WHERE pane = ?`,
				)
				.run(
					alias,
					opts.role !== undefined ? opts.role : existing.role,
					opts.tags !== undefined ? JSON.stringify(opts.tags) : JSON.stringify(existing.tags),
					opts.title ?? null,
					opts.cwd ?? null,
					opts.program ?? null,
					state,
					sessionId,
					opts.muted !== undefined ? (opts.muted ? 1 : 0) : existing.muted ? 1 : 0,
					alive ? 1 : 0,
					opts.origin,
					opts.mesh_pid,
					now,
					opts.pane,
				);
		}
		return this.getAgent(opts.pane)!;
	}

	markExternalAgentOffline(pane: number, now = Date.now()): void {
		this.sqlite
			.query("UPDATE agents SET alive = 0, state = 'exited', updated_at = ? WHERE pane = ? AND origin IN ('omp_external', 'mcp_external')")
			.run(now, pane);
	}

	findLatestThreadBetween(paneA: number | null, paneB: number | null, sessionId: SessionId): string | null {
		if (paneA != null && paneB != null) {
			const row = this.sqlite
				.query<{ thread_id: string }, [SessionId, number, number, number, number]>(
					`SELECT m.thread_id
					 FROM messages m
					 JOIN threads t ON t.id = m.thread_id
					 JOIN deliveries d ON d.message_id = m.id
					 WHERE t.session_id IS ?
					   AND ((m.from_pane = ? AND d.target_pane = ?) OR (m.from_pane = ? AND d.target_pane = ?))
					 ORDER BY m.created_at DESC, m.rowid DESC
					 LIMIT 1`,
				)
				.get(sessionId, paneA, paneB, paneB, paneA);
			return row?.thread_id ?? null;
		}
		const targetPane = paneA ?? paneB;
		if (targetPane != null) {
			const row = this.sqlite
				.query<{ thread_id: string }, [SessionId, number, number]>(
					`SELECT m.thread_id
					 FROM messages m
					 JOIN threads t ON t.id = m.thread_id
					 LEFT JOIN deliveries d ON d.message_id = m.id
					 WHERE t.session_id IS ?
					   AND ((m.from_pane IS NULL AND d.target_pane = ?) OR (m.from_pane = ? AND m.to_target = 'human'))
					 ORDER BY m.created_at DESC, m.rowid DESC
					 LIMIT 1`,
				)
				.get(sessionId, targetPane, targetPane);
			return row?.thread_id ?? null;
		}
		return null;
	}

	syncWindowAgents(windowId: string, rows: AgentSyncRow[], now = Date.now()): number[] {
		const seenPanes = new Set<number>();
		const moved: number[] = [];
		const previous = this.sqlite.query<{ pane: number; session_id: SessionId }, [number]>("SELECT pane, session_id FROM agents WHERE pane = ?");
		const upsert = this.sqlite.query(`
			INSERT INTO agents (
				pane, title, cwd, command, program, model, state, last_message, delivery_error,
				window_id, session_id, tab_id, parked, alive, origin, mesh_pid, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(pane) DO UPDATE SET
				title = COALESCE(excluded.title, agents.title),
				cwd = COALESCE(excluded.cwd, agents.cwd),
				command = excluded.command,
				program = COALESCE(excluded.program, agents.program),
				model = COALESCE(excluded.model, agents.model),
				state = excluded.state,
				last_message = COALESCE(excluded.last_message, agents.last_message),
				delivery_error = excluded.delivery_error,
				window_id = excluded.window_id,
				session_id = COALESCE(excluded.session_id, agents.session_id),
				tab_id = excluded.tab_id,
				parked = excluded.parked,
				alive = excluded.alive,
				origin = excluded.origin,
				mesh_pid = COALESCE(excluded.mesh_pid, agents.mesh_pid),
				updated_at = excluded.updated_at
		`);

		const tx = this.sqlite.transaction(() => {
			for (const r of rows) {
				if (!Number.isFinite(r.pane)) continue;
				seenPanes.add(r.pane);
				const prior = r.session != null ? previous.get(r.pane) : null;
				if (prior && prior.session_id !== r.session) {
					// A moved pane must not carry its old role, alias, transcript or parent into a new room.
					this.sqlite.query("UPDATE agents SET parent_pane = NULL WHERE parent_pane = ?").run(r.pane);
					this.sqlite.query("DELETE FROM agents WHERE pane = ?").run(r.pane);
					this.sqlite.query("DELETE FROM agent_room_reads WHERE pane = ?").run(r.pane);
					this.sqlite.query("DELETE FROM agent_thread_reads WHERE pane = ?").run(r.pane);
					moved.push(r.pane);
				}
				const isOmp =
					r.program?.trim().toLowerCase() === "omp" ||
					/^(?:.*\/)?omp(?:\s|$)/i.test(r.command?.trim() ?? "");
				const nativePid = isOmp && typeof r.pid === "number" && Number.isSafeInteger(r.pid) && r.pid > 0 ? r.pid : null;
				upsert.run(
					r.pane,
					r.title ?? null,
					r.cwd ?? null,
					r.command ?? null,
					r.program ?? null,
					r.model ?? null,
					r.state ?? "idle",
					r.last_message ?? null,
					r.delivery_error ?? null,
					windowId,
					r.session ?? null,
					r.parked ? null : r.tab ?? null,
					r.parked ? 1 : 0,
					r.state === "exited" ? 0 : 1,
					isOmp ? "tern_omp" : "tern_acp",
					nativePid,
					now,
				);
			}
			// Mark panes previously owned by this window that vanished as not alive.
			const prevRows = this.sqlite
				.query<{ pane: number }, [string]>(
					"SELECT pane FROM agents WHERE window_id = ? AND alive = 1 AND COALESCE(origin, 'tern_acp') NOT IN ('omp_external', 'mcp_external')",
				)
				.all(windowId);
			const markDead = this.sqlite.query(
				"UPDATE agents SET alive = 0, state = 'exited', updated_at = ? WHERE pane = ?",
			);
			for (const prev of prevRows) {
				if (!seenPanes.has(prev.pane)) {
					markDead.run(now, prev.pane);
				}
			}
		});
		tx();
		return moved;
	}

	endSession(sessionId: number): void {
		this.sqlite.query("UPDATE agents SET alive = 0, state = 'exited' WHERE session_id = ?").run(sessionId);
		this.cachedBoards.delete(sessionId);
	}

	updateAgentState(
		pane: number,
		state: AgentState,
		extra: {
			window_id?: string;
			session_id?: SessionId;
			last_message?: string | null;
			delivery_error?: string | null;
			title?: string | null;
			cwd?: string | null;
			command?: string | null;
			model?: string | null;
			alive?: boolean;
		} = {},
		now = Date.now(),
	): AgentRecord {
		const existing = this.getAgent(pane);
		if (!existing) {
			this.sqlite
				.query(
					`INSERT INTO agents (pane, state, last_message, delivery_error, title, cwd, command, model, window_id, session_id, alive, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					pane,
					state,
					extra.last_message ?? null,
					extra.delivery_error ?? null,
					extra.title ?? null,
					extra.cwd ?? null,
					extra.command ?? null,
					extra.model ?? null,
					extra.window_id ?? null,
					extra.session_id ?? null,
					extra.alive === false || state === "exited" ? 0 : 1,
					now,
				);
		} else {
			this.sqlite
				.query(
					`UPDATE agents SET
						state = ?,
						last_message = COALESCE(?, last_message),
						delivery_error = ?,
						title = COALESCE(?, title),
						cwd = COALESCE(?, cwd),
						command = COALESCE(?, command),
						model = COALESCE(?, model),
						window_id = COALESCE(?, window_id),
						session_id = COALESCE(?, session_id),
						alive = ?,
						updated_at = ?
					 WHERE pane = ?`,
				)
				.run(
					state,
					extra.last_message ?? null,
					extra.delivery_error === undefined ? existing.delivery_error : extra.delivery_error,
					extra.title ?? null,
					extra.cwd ?? null,
					extra.command ?? null,
					extra.model ?? null,
					extra.window_id ?? null,
					extra.session_id ?? null,
					extra.alive === undefined ? (state === "exited" ? 0 : existing.alive ? 1 : 0) : extra.alive ? 1 : 0,
					now,
					pane,
				);
		}
		return this.getAgent(pane)!;
	}

	markPaneClosed(pane: number, now = Date.now()): void {
		this.sqlite
			.query("UPDATE agents SET alive = 0, state = 'exited', updated_at = ? WHERE pane = ?")
			.run(now, pane);
	}

	setPlacement(pane: number, parked: boolean): void {
		this.sqlite.query("UPDATE agents SET parked = ?, tab_id = CASE WHEN ? THEN NULL ELSE tab_id END WHERE pane = ?")
			.run(parked ? 1 : 0, parked ? 1 : 0, pane);
	}

	registerAgent(
		pane: number,
		opts: { alias?: string | null; role?: string | null; tags?: string[]; muted?: boolean; cwd?: string | null; parent_pane?: number | null; session_id?: SessionId },
		now = Date.now(),
	): AgentRecord {
		if (opts.parent_pane != null) {
			const cycle = this.sqlite.query(`WITH RECURSIVE ancestors(id) AS (
				SELECT ? UNION SELECT parent_pane FROM agents JOIN ancestors ON pane = id WHERE parent_pane IS NOT NULL
			) SELECT 1 FROM ancestors WHERE id = ?`).get(opts.parent_pane, pane);
			if (cycle) throw new Error("Agent parent would create a cycle");
		}
		const existing = this.getAgent(pane);
		const sessionId = existing?.session_id ?? opts.session_id ?? null;
		const alias = opts.alias?.trim() || null;
		if (alias) {
			// Clear stale dead agent owning this alias so re-registration works cleanly.
			const holder = this.getAgentByAlias(alias, sessionId);
			if (holder && holder.pane !== pane) {
				if (!holder.alive) {
					this.sqlite.query("UPDATE agents SET alias = NULL WHERE pane = ?").run(holder.pane);
				} else {
					throw new Error(`alias "${alias}" is already in use by live pane ${holder.pane}`);
				}
			}
		}
		if (!existing) {
			this.sqlite
				.query(
					`INSERT INTO agents (pane, alias, role, tags_json, parent_pane, cwd, state, muted, alive, updated_at, session_id)
					 VALUES (?, ?, ?, ?, ?, ?, 'idle', ?, 1, ?, ?)`,
				)
				.run(
					pane,
					alias,
					opts.role?.trim() || null,
					JSON.stringify(opts.tags ?? []),
					opts.parent_pane ?? null,
					opts.cwd ?? null,
					opts.muted ? 1 : 0,
					now,
					sessionId,
				);
		} else {
			this.sqlite
				.query(
					`UPDATE agents SET
						alias = CASE WHEN ? THEN ? ELSE alias END,
						role = CASE WHEN ? THEN ? ELSE role END,
						tags_json = CASE WHEN ? THEN ? ELSE tags_json END,
						muted = CASE WHEN ? THEN ? ELSE muted END,
						parent_pane = CASE WHEN ? THEN ? ELSE parent_pane END,
						session_id = COALESCE(session_id, ?),
						cwd = COALESCE(?, cwd),
						updated_at = ?
					 WHERE pane = ?`,
				)
				.run(
					opts.alias !== undefined ? 1 : 0,
					alias,
					opts.role !== undefined ? 1 : 0,
					opts.role?.trim() || null,
					opts.tags !== undefined ? 1 : 0,
					JSON.stringify(opts.tags ?? []),
					opts.muted !== undefined ? 1 : 0,
					opts.muted ? 1 : 0,
					opts.parent_pane !== undefined ? 1 : 0,
					opts.parent_pane ?? null,
					sessionId,
					opts.cwd ?? null,
					now,
					pane,
				);
		}
		return this.getAgent(pane)!;
	}

	setAgentMuted(pane: number, muted: boolean, now = Date.now()): AgentRecord | null {
		const existing = this.getAgent(pane);
		if (!existing) return null;
		this.sqlite.query("UPDATE agents SET muted = ?, updated_at = ? WHERE pane = ?").run(muted ? 1 : 0, now, pane);
		return this.getAgent(pane);
	}

	// ---- Threads & Messages ----

	getThread(threadId: string): ThreadRecord | null {
		const row = this.sqlite
			.query<Record<string, unknown>, [string]>("SELECT * FROM threads WHERE id = ?")
			.get(threadId);
		if (!row) return null;
		return {
			id: String(row.id),
			session_id: row.session_id == null ? null : Number(row.session_id),
			subject: (row.subject as string | null) ?? null,
			created_at: Number(row.created_at ?? 0),
			updated_at: Number(row.updated_at ?? 0),
		};
	}

	ensureThread(threadId: string | undefined, subject: string | null, now = Date.now(), sessionId: SessionId = null): ThreadRecord {
		const id = threadId?.trim() || makeId("thr");
		const existing = this.getThread(id);
		if (existing) {
			if (existing.session_id !== sessionId) throw new Error("Thread belongs to a different session");
			this.sqlite.query("UPDATE threads SET updated_at = ? WHERE id = ?").run(now, id);
			return this.getThread(id)!;
		}
		this.sqlite
			.query(
				"INSERT INTO threads (id, subject, created_at, updated_at, session_id) VALUES (?, ?, ?, ?, ?)",
			)
			.run(id, subject, now, now, sessionId);
		return this.getThread(id)!;
	}

	createMessage(
		input: {
			id?: string;
			thread_id: string;
			in_reply_to?: string | null;
			from_pane?: number | null;
			from_label: string;
			to_target: string;
			kind: MessageKind;
			body: string;
			meta?: Record<string, unknown>;
		},
		now = Date.now(),
	): MessageRecord {
		const id = input.id || makeId("msg");
		this.sqlite
			.query(
				`INSERT INTO messages (id, thread_id, in_reply_to, from_pane, from_label, to_target, kind, body, meta_json, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				input.thread_id,
				input.in_reply_to ?? null,
				input.from_pane ?? null,
				input.from_label,
				input.to_target,
				input.kind,
				input.body,
				JSON.stringify(input.meta ?? {}),
				now,
			);
		return {
			id,
			thread_id: input.thread_id,
			in_reply_to: input.in_reply_to ?? null,
			from_pane: input.from_pane ?? null,
			from_label: input.from_label,
			to_target: input.to_target,
			kind: input.kind,
			body: input.body,
			meta: input.meta ?? {},
			created_at: now,
		};
	}

	createCarlyDelivery(messageId: string, mode: DeliveryMode, source: CarlyRequestSource): void {
		this.sqlite.query("INSERT INTO carly_deliveries (message_id, mode, source) VALUES (?, ?, ?)")
			.run(messageId, mode, source);
	}

	getCarlyDelivery(messageId: string, sessionId: SessionId): CarlyDeliveryRecord | null {
		return this.sqlite.query<CarlyDeliveryRecord, [string, SessionId]>(`
			SELECT c.* FROM carly_deliveries c JOIN messages m ON m.id = c.message_id
			JOIN threads t ON t.id = m.thread_id WHERE c.message_id = ? AND t.session_id IS ?
		`).get(messageId, sessionId);
	}

	listCarlyInbox(sessionId: SessionId, opts: { unread_only?: boolean; thread_id?: string; limit?: number } = {}) {
		const limit = opts.limit ?? 50;
		if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("Inbox limit must be an integer from 1 to 200");
		const rows = this.sqlite.query<CarlyDeliveryRecord & Omit<MessageRecord, "id" | "meta">, [SessionId, string | null, string | null, boolean, number]>(`
			SELECT c.*, m.thread_id, m.in_reply_to, m.from_pane, m.from_label, m.to_target, m.kind, m.body, m.created_at
			FROM carly_deliveries c JOIN messages m ON m.id = c.message_id JOIN threads t ON t.id = m.thread_id
			WHERE t.session_id IS ? AND (? IS NULL OR m.thread_id = ?) AND (NOT ? OR c.acked_at IS NULL)
			ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?
		`).all(sessionId, opts.thread_id ?? null, opts.thread_id ?? null, opts.unread_only !== false, limit);
		return rows;
	}

	claimNextCarlyMessage(sessionId: number, now = Date.now()): { message_id: string; source: CarlyRequestSource } | null {
		return this.sqlite.query<{ message_id: string; source: CarlyRequestSource }, [number, number]>(`
			UPDATE carly_deliveries SET dispatch_started_at = ?, attempts = attempts + 1, last_error = NULL WHERE message_id = (
				SELECT c.message_id FROM carly_deliveries c JOIN messages m ON m.id = c.message_id
				JOIN threads t ON t.id = m.thread_id WHERE t.session_id IS ? AND c.mode <> 'inbox_only'
				AND c.dispatch_started_at IS NULL AND c.acked_at IS NULL ORDER BY m.created_at, m.rowid LIMIT 1
			) RETURNING message_id, source
		`).get(now, sessionId);
	}

	finishCarlyDispatch(messageId: string, result: { queued: true } | { error: string; retry: boolean }, now = Date.now()): void {
		if ("queued" in result) {
			this.sqlite.query("UPDATE carly_deliveries SET pushed_at = ?, last_error = NULL WHERE message_id = ?").run(now, messageId);
		} else {
			this.sqlite.query(`UPDATE carly_deliveries SET last_error = ?,
				dispatch_started_at = CASE WHEN ? THEN NULL ELSE dispatch_started_at END WHERE message_id = ?`)
				.run(result.error, result.retry, messageId);
		}
	}

	recordCarlyReply(messageId: string, reply: MessageRecord): void {
		this.sqlite.query("UPDATE carly_deliveries SET reply_message_id = ?, acked_at = ?, last_error = NULL WHERE message_id = ?")
			.run(reply.id, reply.created_at, messageId);
	}

	createDelivery(
		messageId: string,
		targetPane: number,
		mode: DeliveryMode,
		status: DeliveryStatus,
		now = Date.now(),
	): DeliveryRecord {
		const res = this.sqlite
			.query(
				`INSERT INTO deliveries (message_id, target_pane, mode, status, attempts, created_at)
				 VALUES (?, ?, ?, ?, 0, ?)`,
			)
			.run(messageId, targetPane, mode, status, now);
		const id = Number(res.lastInsertRowid);
		return this.getDelivery(id)!;
	}

	private mapDelivery(row: Record<string, unknown>): DeliveryRecord {
		return {
			id: Number(row.id),
			message_id: String(row.message_id),
			target_pane: Number(row.target_pane),
			mode: row.mode as DeliveryMode,
			status: row.status as DeliveryStatus,
			attempts: Number(row.attempts ?? 0),
			last_error: (row.last_error as string | null) ?? null,
			transport: (row.transport as string | null) ?? null,
			receipt: (row.receipt as string | null) ?? null,
			pushed_at: row.pushed_at === null || row.pushed_at === undefined ? null : Number(row.pushed_at),
			acked_at: row.acked_at === null || row.acked_at === undefined ? null : Number(row.acked_at),
			created_at: Number(row.created_at ?? 0),
		};
	}

	getDelivery(id: number): DeliveryRecord | null {
		const row = this.sqlite
			.query<Record<string, unknown>, [number]>("SELECT * FROM deliveries WHERE id = ?")
			.get(id);
		if (!row) return null;
		return this.mapDelivery(row);
	}

	listDeliveriesForMessage(messageId: string): DeliveryRecord[] {
		const rows = this.sqlite
			.query<Record<string, unknown>, [string]>("SELECT * FROM deliveries WHERE message_id = ? ORDER BY id ASC")
			.all(messageId);
		return rows.map((row) => this.mapDelivery(row));
	}

	getMessage(messageId: string, sessionId: SessionId = null): MessageRecord | null {
		const row = this.sqlite
			.query<Record<string, unknown>, [string, SessionId]>(
				`SELECT m.* FROM messages m
				 JOIN threads t ON t.id = m.thread_id
				 WHERE m.id = ? AND t.session_id IS ?`,
			)
			.get(messageId, sessionId);
		if (!row) return null;
		let meta: Record<string, unknown> = {};
		try {
			meta = JSON.parse(String(row.meta_json ?? "{}")) as Record<string, unknown>;
		} catch {
			meta = {};
		}
		return {
			id: String(row.id),
			thread_id: String(row.thread_id),
			in_reply_to: (row.in_reply_to as string | null) ?? null,
			from_pane: row.from_pane === null || row.from_pane === undefined ? null : Number(row.from_pane),
			from_label: String(row.from_label ?? ""),
			to_target: String(row.to_target ?? ""),
			kind: row.kind as MessageKind,
			body: String(row.body ?? ""),
			meta,
			created_at: Number(row.created_at ?? 0),
		};
	}

	private sessionKey(sessionId: SessionId): string {
		return sessionId === null ? "legacy" : `session:${sessionId}`;
	}

	getIdempotentMessageId(sessionId: SessionId, key: string): string | null {
		const row = this.sqlite
			.query<{ message_id: string }, [string, string]>(
				"SELECT message_id FROM message_idempotency WHERE session_key = ? AND idempotency_key = ?",
			)
			.get(this.sessionKey(sessionId), key);
		return row?.message_id ?? null;
	}

	recordIdempotencyKey(sessionId: SessionId, key: string, messageId: string, now = Date.now()): void {
		this.sqlite
			.query(
				`INSERT OR IGNORE INTO message_idempotency (session_key, idempotency_key, message_id, created_at)
				 VALUES (?, ?, ?, ?)`,
			)
			.run(this.sessionKey(sessionId), key, messageId, now);
	}

	markDeliveriesStatus(
		ids: number[],
		status: DeliveryStatus,
		extra: {
			error?: string | null;
			incrementAttempts?: boolean;
			pushedAt?: number | null;
			transport?: string | null;
			receipt?: string | null;
		} = {},
	): void {
		if (ids.length === 0) return;
		const stmt = this.sqlite.query(
			`UPDATE deliveries SET
				status = ?,
				attempts = attempts + ?,
				last_error = CASE WHEN ? THEN ? ELSE last_error END,
				transport = CASE WHEN ? THEN ? ELSE transport END,
				receipt = CASE WHEN ? THEN ? ELSE receipt END,
				pushed_at = COALESCE(?, pushed_at)
			 WHERE id = ? AND status <> 'acked'`,
		);
		const tx = this.sqlite.transaction(() => {
			for (const id of ids) {
				stmt.run(
					status,
					extra.incrementAttempts ? 1 : 0,
					extra.error !== undefined ? 1 : 0,
					extra.error ?? null,
					extra.transport !== undefined ? 1 : 0,
					extra.transport ?? null,
					extra.receipt !== undefined ? 1 : 0,
					extra.receipt ?? null,
					extra.pushedAt ?? null,
					id,
				);
			}
		});
		tx();
	}

	markRead(
		opts: { pane?: number; messageIds?: string[]; threadIds?: string[]; all?: boolean },
		sessionId: SessionId,
		now = Date.now(),
	): { marked_deliveries: number; marked_threads: number; marked_all: boolean; acked: number } {
		const upsertThread = this.sqlite.query(
			`INSERT INTO agent_thread_reads (pane, thread_id, read_rowid, updated_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(pane, thread_id) DO UPDATE SET
			   read_rowid = MAX(agent_thread_reads.read_rowid, excluded.read_rowid),
			   updated_at = excluded.updated_at`,
		);
		const msgLookup = this.sqlite.query<{ seq: number; thread_id: string }, [string, SessionId]>(
			"SELECT m.rowid AS seq, m.thread_id FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.id = ? AND t.session_id IS ?",
		);
		const threadMaxLookup = this.sqlite.query<{ seq: number }, [string, SessionId]>(
			"SELECT COALESCE(MAX(m.rowid), 0) AS seq FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.thread_id = ? AND t.session_id IS ?",
		);
		const roomMaxLookup = this.sqlite.query<{ seq: number }, [SessionId]>(
			"SELECT COALESCE(MAX(m.rowid), 0) AS seq FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.session_id IS ?",
		);
		const updateMsgDelivery = this.sqlite.query(
			`UPDATE deliveries
			 SET status = CASE WHEN status = 'queued' THEN 'delivered' ELSE 'acked' END,
			     acked_at = COALESCE(acked_at, ?)
			 WHERE message_id = ?
			   AND (? IS NULL OR target_pane = ?)
			   AND status NOT IN ('pushing', 'delivered', 'acked')`,
		);
		const hasDelivery = this.sqlite.query<{ hit: number }, [string, number]>(
			"SELECT 1 AS hit FROM deliveries WHERE message_id = ? AND target_pane = ? LIMIT 1",
		);
		const consumeThreadQueued = this.sqlite.query(
			`UPDATE deliveries
			 SET status = 'delivered', acked_at = COALESCE(acked_at, ?)
			 WHERE (? IS NULL OR target_pane = ?)
			   AND status = 'queued'
			   AND EXISTS (
			     SELECT 1 FROM messages m JOIN threads t ON t.id = m.thread_id
			     WHERE m.id = deliveries.message_id AND m.thread_id = ? AND t.session_id IS ?
			   )`,
		);
		const consumeRoomQueued = this.sqlite.query(
			`UPDATE deliveries
			 SET status = 'delivered', acked_at = COALESCE(acked_at, ?)
			 WHERE (? IS NULL OR target_pane = ?)
			   AND status = 'queued'
			   AND EXISTS (
			     SELECT 1 FROM messages m JOIN threads t ON t.id = m.thread_id
			     WHERE m.id = deliveries.message_id AND t.session_id IS ?
			   )`,
		);

		return this.sqlite.transaction(() => {
			let markedDeliveries = 0;
			const markedThreadSet = new Set<string>();
			let markedAll = false;
			const pane = opts.pane ?? null;

			if (opts.all) {
				const maxSeq = Number(roomMaxLookup.get(sessionId)?.seq ?? 0);
				if (maxSeq > 0) {
					if (pane !== null) {
						this.upsertAgentRoomRead(pane, sessionId, { readRowid: maxSeq, noticedRowid: maxSeq }, now);
					} else {
						for (const a of this.listAgents({ aliveOnly: true, sessionId })) {
							this.upsertAgentRoomRead(a.pane, sessionId, { readRowid: maxSeq, noticedRowid: maxSeq }, now);
						}
					}
				}
				markedDeliveries += consumeRoomQueued.run(now, pane, pane, sessionId).changes;
				markedAll = true;
			}

			if (opts.threadIds?.length) {
				const uniqueThreads = [...new Set(opts.threadIds.map((t) => t.trim()).filter(Boolean))];
				for (const threadId of uniqueThreads) {
					const maxSeq = Number(threadMaxLookup.get(threadId, sessionId)?.seq ?? 0);
					if (maxSeq <= 0) continue;
					if (pane !== null) {
						upsertThread.run(pane, threadId, maxSeq, now);
						markedThreadSet.add(threadId);
					}
					markedDeliveries += consumeThreadQueued.run(now, pane, pane, threadId, sessionId).changes;
				}
			}

			if (opts.messageIds?.length) {
				const uniqueMsgs = [...new Set(opts.messageIds.map((id) => id.trim()).filter(Boolean))];
				for (const msgId of uniqueMsgs) {
					const row = msgLookup.get(msgId, sessionId);
					if (!row) continue;
					markedDeliveries += updateMsgDelivery.run(now, msgId, pane, pane).changes;
					if (pane !== null && !hasDelivery.get(msgId, pane)) {
						upsertThread.run(pane, row.thread_id, Number(row.seq), now);
						markedThreadSet.add(row.thread_id);
					}
				}
			}

			return {
				marked_deliveries: markedDeliveries,
				marked_threads: markedThreadSet.size,
				marked_all: markedAll,
				acked: markedDeliveries,
			};
		})();
	}

	consumeQueuedDeliveries(pane: number, messageIds: string[], sessionId: SessionId, now = Date.now()): number {
		if (messageIds.length === 0) return 0;
		const stmt = this.sqlite.query(
			`UPDATE deliveries
			 SET status = 'delivered', acked_at = COALESCE(acked_at, ?)
			 WHERE message_id = ?
			   AND target_pane = ?
			   AND status = 'queued'
			   AND EXISTS (
			     SELECT 1 FROM messages m JOIN threads t ON t.id = m.thread_id
			     WHERE m.id = deliveries.message_id AND t.session_id IS ?
			   )`,
		);
		return this.sqlite.transaction(() => {
			let count = 0;
			for (const id of messageIds) count += stmt.run(now, id, pane, sessionId).changes;
			return count;
		})();
	}

	ackMessages(messageIds: string[], pane: number | undefined, sessionId: SessionId, now = Date.now()): number {
		return this.markRead({ pane, messageIds }, sessionId, now).marked_deliveries;
	}

	listQueuedPushDeliveries(pane: number, onlyNow = false): InboxItem[] {
		const rows = this.sqlite
			.query<Record<string, unknown>, [number, number]>(
				`SELECT
					m.id AS message_id, d.id AS delivery_id, m.thread_id, m.in_reply_to,
					m.from_pane, m.from_label, m.to_target, d.target_pane, m.kind, m.body, m.meta_json,
					d.mode, d.status, m.created_at, d.pushed_at, d.acked_at
				 FROM deliveries d
				 JOIN messages m ON m.id = d.message_id
				 JOIN threads t ON t.id = m.thread_id
				 JOIN agents a ON a.pane = d.target_pane AND a.session_id IS t.session_id
				 WHERE d.target_pane = ?
				   AND d.status = 'queued'
				   AND (d.mode = 'push_now' OR (? = 0 AND d.mode = 'push_when_idle'))
				 ORDER BY d.created_at ASC, d.id ASC`,
			)
			.all(pane, Number(onlyNow));
		return rows.map((r) => this.mapInbox(r));
	}

	listInbox(opts: { pane?: number; thread_id?: string; unread_only?: boolean; limit?: number; sessionId?: SessionId } = {}): InboxItem[] {
		const clauses: string[] = ["t.session_id IS ?"];
		const params: Array<string | number | null> = [opts.sessionId ?? null];
		if (opts.pane !== undefined) {
			clauses.push("d.target_pane = ?");
			params.push(opts.pane);
		}
		if (opts.thread_id) {
			clauses.push("m.thread_id = ?");
			params.push(opts.thread_id);
		}
		if (opts.unread_only) {
			clauses.push(
				"d.status NOT IN ('pushing', 'delivered', 'acked')",
				"m.rowid > MAX(COALESCE(arr.read_rowid, 0), COALESCE(atr.read_rowid, 0))",
			);
		}
		const where = `WHERE ${clauses.join(" AND ")}`;
		const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
		params.push(limit);
		const rows = this.sqlite
			.query<Record<string, unknown>, Array<string | number | null>>(
				`SELECT
					m.id AS message_id, d.id AS delivery_id, m.thread_id, m.in_reply_to,
					m.from_pane, m.from_label, m.to_target, d.target_pane, m.kind, m.body, m.meta_json,
					d.mode, d.status, m.created_at, d.pushed_at, d.acked_at
				 FROM deliveries d
				 JOIN messages m ON m.id = d.message_id
				 JOIN threads t ON t.id = m.thread_id
				 LEFT JOIN agent_room_reads arr ON arr.pane = d.target_pane AND arr.session_id IS t.session_id
				 LEFT JOIN agent_thread_reads atr ON atr.pane = d.target_pane AND atr.thread_id = m.thread_id
				 ${where}
				 ORDER BY m.created_at DESC, d.id DESC
				 LIMIT ?`,
			)
			.all(...params);
		return rows.map((r) => this.mapInbox(r));
	}

	messageThread(messageId: string, sessionId: SessionId): string | undefined {
		return this.sqlite.query<{ thread_id: string }, [string, SessionId]>(
			"SELECT m.thread_id FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.id = ? AND t.session_id IS ?",
		).get(messageId, sessionId)?.thread_id;
	}

	findNewReplyInThread(threadId: string, opts: { pane?: number; afterMessageId?: string; sessionId?: SessionId }): InboxItem | null {
		const params: Array<string | number | null> = [threadId, opts.sessionId ?? null];
		let extraWhere = "";
		if (opts.pane !== undefined) {
			extraWhere += " AND d.target_pane = ?";
			params.push(opts.pane);
		}
		if (opts.afterMessageId) {
			extraWhere += " AND m.rowid > (SELECT rowid FROM messages WHERE id = ? AND thread_id = ?)";
			params.push(opts.afterMessageId, threadId);
		}
		const row = this.sqlite
			.query<Record<string, unknown>, Array<string | number | null>>(
				`SELECT
					m.id AS message_id, d.id AS delivery_id, m.thread_id, m.in_reply_to,
					m.from_pane, m.from_label, m.to_target, d.target_pane, m.kind, m.body, m.meta_json,
					d.mode, d.status, m.created_at, d.pushed_at, d.acked_at
				 FROM deliveries d
				 JOIN messages m ON m.id = d.message_id
				 JOIN threads t ON t.id = m.thread_id
				 WHERE m.thread_id = ?
				   AND t.session_id IS ?
				   ${extraWhere}
				 ORDER BY m.created_at DESC, d.id DESC
				 LIMIT 1`,
			)
			.get(...params);
		return row ? this.mapInbox(row) : null;
	}

	private mapInbox(row: Record<string, unknown>): InboxItem {
		return {
			message_id: String(row.message_id),
			delivery_id: Number(row.delivery_id),
			thread_id: String(row.thread_id),
			in_reply_to: (row.in_reply_to as string | null) ?? null,
			from_pane: row.from_pane === null || row.from_pane === undefined ? null : Number(row.from_pane),
			from_label: String(row.from_label),
			to_target: String(row.to_target),
			target_pane: Number(row.target_pane),
			kind: row.kind as MessageKind,
			body: String(row.body),
			meta: JSON.parse(String(row.meta_json)),
			mode: row.mode as DeliveryMode,
			status: row.status as DeliveryStatus,
			created_at: Number(row.created_at ?? 0),
			pushed_at: row.pushed_at === null || row.pushed_at === undefined ? null : Number(row.pushed_at),
			acked_at: row.acked_at === null || row.acked_at === undefined ? null : Number(row.acked_at),
		};
	}

	recordAttachment(id: string, sessionId: SessionId): void {
		this.sqlite.query("INSERT INTO attachments (id, session_id) VALUES (?, ?)").run(id, sessionId);
	}

	ownsAttachment(id: string, sessionId: SessionId): boolean {
		return !!this.sqlite.query("SELECT 1 FROM attachments WHERE id = ? AND session_id IS ?").get(id, sessionId);
	}

	historyRevision(sessionId: SessionId): number {
		const row = this.sqlite.query<{ value_json: string }, [string]>("SELECT value_json FROM settings WHERE key = ?")
			.get(this.settingsPrefix(sessionId) + "history_revision");
		return Number(row?.value_json ?? 0);
	}

	clearHistory(sessionId: SessionId) {
		return this.sqlite.transaction(() => {
			// Only reclaim files referenced by this history, never unrelated uploads or shared legacy copies.
			const images = this.sqlite.query<{ id: string }, [SessionId]>(`DELETE FROM attachments WHERE id IN (
				SELECT j.value ->> '$.id' FROM messages m JOIN threads t ON t.id = m.thread_id,
				json_each(m.meta_json, '$.attachments') j WHERE j.type = 'object'
				GROUP BY 1 HAVING MIN(t.session_id IS ?) = 1
			) RETURNING id`).all(sessionId);
			const deliveries = this.sqlite.query(`DELETE FROM deliveries WHERE message_id IN (
				SELECT m.id FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.session_id IS ?
			)`).run(sessionId).changes;
			const messages = this.sqlite.query("DELETE FROM messages WHERE thread_id IN (SELECT id FROM threads WHERE session_id IS ?)")
				.run(sessionId).changes;
			const threads = this.sqlite.query("DELETE FROM threads WHERE session_id IS ?").run(sessionId).changes;
			// Reset per-agent room read/notice cursors so rowid reuse after clearing never hides new messages.
			this.sqlite.query(`DELETE FROM agent_room_reads WHERE session_id IS ?
				OR pane IN (SELECT pane FROM agents WHERE session_id IS ?)`).run(sessionId, sessionId);
			this.sqlite.query(`INSERT INTO settings(key, value_json) VALUES (?, '1')
				ON CONFLICT(key) DO UPDATE SET value_json = value_json + 1`).run(this.settingsPrefix(sessionId) + "history_revision");
			return { session_id: sessionId, deliveries, messages, threads, images };
		})();
	}

	private readMessages(sessionId: SessionId, limit: number, preview: boolean, threadId?: string, before?: string): HubMessageSummary[] {
		const params: Array<string | number | null> = [sessionId];
		const where = ["t.session_id IS ?"];
		if (threadId) {
			where.push("m.thread_id = ?");
			params.push(threadId);
		}
		if (before) {
			const cursorThread = this.messageThread(before, sessionId);
			if (!cursorThread || (threadId && threadId !== cursorThread)) throw new Error("Invalid history cursor");
			where.push("(m.created_at, m.rowid) < (SELECT created_at, rowid FROM messages WHERE id = ?)");
			params.push(before);
		}
		const body = preview ? "CASE WHEN length(m.body) > 4096 THEN substr(m.body, 1, 4096) || '…' ELSE m.body END" : "m.body";
		type Row = Omit<HubMessageSummary, "meta" | "from_alive"> & {
			meta_json: string; from_alive: number | null;
		};
		const rows = this.sqlite.query<Row, typeof params>(`
			SELECT m.id, m.thread_id, m.in_reply_to, m.from_pane, m.from_label, m.to_target, m.kind,
				CASE WHEN m.from_pane IS NOT NULL THEN COALESCE(a.alive, 0) END AS from_alive,
				${body} AS body, m.created_at, m.meta_json,
				COALESCE((SELECT d.status FROM deliveries d WHERE d.message_id = m.id ORDER BY d.id DESC LIMIT 1),
					CASE WHEN c.acked_at IS NOT NULL THEN 'acked' WHEN c.pushed_at IS NOT NULL THEN 'delivered'
					WHEN c.message_id IS NOT NULL THEN 'queued' ELSE 'none' END) AS delivery_status
			FROM messages m JOIN threads t ON t.id = m.thread_id
			LEFT JOIN agents a ON a.pane = m.from_pane AND a.session_id IS t.session_id
			LEFT JOIN carly_deliveries c ON c.message_id = m.id
			WHERE ${where.join(" AND ")} ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`).all(...params, limit);
		return rows.map(({ meta_json, from_alive, ...message }) => ({
			from_alive: from_alive === null ? null : Boolean(from_alive),
			...message, meta: JSON.parse(meta_json),
		}));
	}

	getHistory(sessionId: SessionId, opts: { thread_id?: string; before_message_id?: string; limit?: number } = {}) {
		const limit = opts.limit ?? 50;
		if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("History limit must be an integer from 1 to 200");
		const messages = this.readMessages(sessionId, limit + 1, false, opts.thread_id, opts.before_message_id);
		const more = messages.length > limit;
		if (more) messages.pop();
		return { session_id: sessionId, messages, next_before_message_id: more ? messages[limit - 1]!.id : null };
	}

	// ---- Unread Thread Activity & Read Cursors ----

	private getAgentRoomRead(pane: number, sessionId: SessionId): { read_rowid: number; noticed_rowid: number } {
		const row = this.sqlite
			.query<{ read_rowid: number; noticed_rowid: number }, [number, SessionId]>(
				"SELECT read_rowid, noticed_rowid FROM agent_room_reads WHERE pane = ? AND session_id IS ?",
			)
			.get(pane, sessionId);
		return {
			read_rowid: Number(row?.read_rowid ?? 0),
			noticed_rowid: Number(row?.noticed_rowid ?? 0),
		};
	}

	private upsertAgentRoomRead(
		pane: number,
		sessionId: SessionId,
		cursor: { readRowid?: number; noticedRowid?: number },
		now = Date.now(),
	): void {
		const readRowid = Math.max(0, Math.floor(cursor.readRowid ?? 0));
		const noticedRowid = Math.max(0, Math.floor(cursor.noticedRowid ?? 0));
		this.sqlite
			.query(
				`INSERT INTO agent_room_reads (pane, session_id, read_rowid, noticed_rowid, updated_at)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(pane) DO UPDATE SET
				   session_id = excluded.session_id,
				   read_rowid = CASE WHEN agent_room_reads.session_id IS excluded.session_id
				     THEN MAX(agent_room_reads.read_rowid, excluded.read_rowid)
				     ELSE excluded.read_rowid END,
				   noticed_rowid = CASE WHEN agent_room_reads.session_id IS excluded.session_id
				     THEN MAX(agent_room_reads.noticed_rowid, excluded.noticed_rowid)
				     ELSE excluded.noticed_rowid END,
				   updated_at = excluded.updated_at`,
			)
			.run(pane, sessionId, readRowid, noticedRowid, now);
	}

	maxSessionMessageRowid(sessionId: SessionId): number {
		const row = this.sqlite
			.query<{ max_seq: number | null }, [SessionId]>(
				"SELECT MAX(m.rowid) AS max_seq FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.session_id IS ?",
			)
			.get(sessionId);
		return Number(row?.max_seq ?? 0);
	}

	initAgentActivityBaseline(pane: number, sessionId: SessionId, now = Date.now()): void {
		const maxSeq = this.maxSessionMessageRowid(sessionId);
		if (maxSeq > 0) {
			this.upsertAgentRoomRead(pane, sessionId, { noticedRowid: maxSeq }, now);
		}
	}

	markActivityNoticed(pane: number, sessionId: SessionId, upToRowid: number, now = Date.now()): void {
		if (!Number.isSafeInteger(upToRowid) || upToRowid <= 0) return;
		this.upsertAgentRoomRead(pane, sessionId, { noticedRowid: upToRowid }, now);
	}

	markHistoryRead(
		pane: number,
		sessionId: SessionId,
		opts: { thread_id?: string; before_message_id?: string },
		result: { messages: HubMessageSummary[]; next_before_message_id: string | null },
		now = Date.now(),
	): number {
		if (result.messages.length === 0) return 0;
		const lookup = this.sqlite.query<{ seq: number; thread_id: string }, [string, SessionId]>(
			"SELECT m.rowid AS seq, m.thread_id FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.id = ? AND t.session_id IS ?",
		);
		const upsertThread = this.sqlite.query(
			`INSERT INTO agent_thread_reads (pane, thread_id, read_rowid, updated_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(pane, thread_id) DO UPDATE SET
			   read_rowid = MAX(agent_thread_reads.read_rowid, excluded.read_rowid),
			   updated_at = excluded.updated_at`,
		);
		const consumeDelivery = this.sqlite.query(
			`UPDATE deliveries
			 SET status = 'delivered', acked_at = COALESCE(acked_at, ?)
			 WHERE message_id = ? AND target_pane = ? AND status = 'queued'`,
		);
		return this.sqlite.transaction(() => {
			const perThreadMax = new Map<string, number>();
			let pageMax = 0;
			let pageMin = Number.POSITIVE_INFINITY;
			let consumed = 0;
			for (const msg of result.messages) {
				const row = lookup.get(msg.id, sessionId);
				if (!row) continue;
				const seq = Number(row.seq);
				if (seq > pageMax) pageMax = seq;
				if (seq < pageMin) pageMin = seq;
				const prev = perThreadMax.get(row.thread_id) ?? 0;
				if (seq > prev) perThreadMax.set(row.thread_id, seq);
				consumed += consumeDelivery.run(now, msg.id, pane).changes;
			}
			for (const [threadId, maxSeq] of perThreadMax) {
				upsertThread.run(pane, threadId, maxSeq, now);
			}
			if (!opts.thread_id && !opts.before_message_id && pageMax > 0) {
				const prior = this.getAgentRoomRead(pane, sessionId);
				const hasGap =
					result.next_before_message_id !== null &&
					this.sqlite
						.query(
							"SELECT 1 FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.session_id IS ? AND m.rowid > ? AND m.rowid < ? LIMIT 1",
						)
						.get(sessionId, prior.read_rowid, pageMin) !== null;
				this.upsertAgentRoomRead(
					pane,
					sessionId,
					!hasGap ? { readRowid: pageMax, noticedRowid: pageMax } : { noticedRowid: pageMax },
					now,
				);
			}
			return consumed;
		})();
	}

	getUnreadActivity(
		pane: number,
		sessionId: SessionId,
		opts: {
			excludeMessageIds?: string[];
			currentThreadIds?: string[];
			onlyUnnoticed?: boolean;
			maxThreads?: number;
		} = {},
	): RoomActivitySummary {
		const roomRead = this.getAgentRoomRead(pane, sessionId);
		const excludeSet = new Set(opts.excludeMessageIds ?? []);
		const currentSet = new Set(opts.currentThreadIds ?? []);

		type UnreadRow = {
			seq: number;
			id: string;
			thread_id: string;
			subject: string | null;
			from_label: string;
			to_target: string;
			kind: MessageKind;
			body: string;
			meta_json: string;
			created_at: number;
			is_mentioned: number;
		};

		const rows = this.sqlite
			.query<UnreadRow, [number, number, SessionId, number, number, number, number]>(
				`SELECT
					m.rowid AS seq,
					m.id,
					m.thread_id,
					t.subject,
					m.from_label,
					m.to_target,
					m.kind,
					m.body,
					m.meta_json,
					m.created_at,
					EXISTS (
						SELECT 1 FROM deliveries d
						WHERE d.message_id = m.id
						  AND d.target_pane = ?
						  AND d.status NOT IN ('pushing', 'delivered', 'acked')
					) AS is_mentioned
				 FROM messages m
				 JOIN threads t ON t.id = m.thread_id
				 LEFT JOIN agent_thread_reads atr ON atr.pane = ? AND atr.thread_id = m.thread_id
				 WHERE t.session_id IS ?
				   AND m.rowid > MAX(?, COALESCE(atr.read_rowid, 0))
				   AND (
				     m.from_pane IS NULL
				     OR m.from_pane != ?
				     OR json_extract(m.meta_json, '$.managed_post') IS NOT NULL
				   )
				   AND NOT EXISTS (
				     SELECT 1 FROM deliveries d
				     WHERE d.message_id = m.id
				       AND d.target_pane = ?
				       AND d.status IN ('pushing', 'delivered', 'acked')
				   )
				   AND NOT EXISTS (
				     SELECT 1 FROM messages child
				     JOIN deliveries cd ON cd.message_id = child.id
				     WHERE child.thread_id = m.thread_id
				       AND json_extract(child.meta_json, '$.managed_post') = m.id
				       AND cd.target_pane = ?
				       AND cd.status IN ('pushing', 'delivered', 'acked')
				   )
				 ORDER BY m.rowid ASC`,
			)
			.all(pane, pane, sessionId, roomRead.read_rowid, pane, pane, pane);

		interface Agg {
			summary: UnreadThreadSummary;
			senderSet: Set<string>;
			latestSeq: number;
		}
		const byThread = new Map<string, Agg>();
		let maxRowid = 0;

		for (const row of rows) {
			if (excludeSet.has(row.id)) continue;
			const seq = Number(row.seq);
			if (seq > maxRowid) maxRowid = seq;
			let agg = byThread.get(row.thread_id);
			if (!agg) {
				agg = {
					summary: {
						thread_id: row.thread_id,
						subject: row.subject ? truncatePreview(row.subject, 48) : null,
						unread_count: 0,
						new_since_notice: 0,
						mentioned_count: 0,
						senders: [],
						latest_message_id: row.id,
						latest_from: row.from_label,
						latest_to: row.to_target,
						latest_kind: row.kind,
						latest_preview: previewMessageBody(row.body, row.meta_json),
						latest_at: Number(row.created_at),
						...(currentSet.has(row.thread_id) ? { in_current_batch: true } : {}),
					},
					senderSet: new Set<string>(),
					latestSeq: seq,
				};
				byThread.set(row.thread_id, agg);
			}
			agg.summary.unread_count++;
			if (seq > roomRead.noticed_rowid) agg.summary.new_since_notice++;
			if (row.is_mentioned) agg.summary.mentioned_count++;
			if (!agg.senderSet.has(row.from_label)) {
				agg.senderSet.add(row.from_label);
				if (agg.summary.senders.length < 4) agg.summary.senders.push(row.from_label);
			}
			agg.latestSeq = seq;
			agg.summary.latest_message_id = row.id;
			agg.summary.latest_from = row.from_label;
			agg.summary.latest_to = row.to_target;
			agg.summary.latest_kind = row.kind;
			agg.summary.latest_preview = previewMessageBody(row.body, row.meta_json);
			agg.summary.latest_at = Number(row.created_at);
		}

		const all = [...byThread.values()].sort((a, b) => {
			const aCurr = a.summary.in_current_batch ? 1 : 0;
			const bCurr = b.summary.in_current_batch ? 1 : 0;
			if (aCurr !== bCurr) return bCurr - aCurr;
			return b.latestSeq - a.latestSeq;
		});

		const totalUnreadThreads = all.length;
		let totalUnreadMessages = 0;
		let newlyActiveThreads = 0;
		for (const item of all) {
			totalUnreadMessages += item.summary.unread_count;
			if (item.summary.new_since_notice > 0) newlyActiveThreads++;
		}
		const olderUnreadThreads = totalUnreadThreads - newlyActiveThreads;
		const filtered = opts.onlyUnnoticed ? all.filter((item) => item.summary.new_since_notice > 0) : all;
		const maxThreads = Math.max(1, Math.min(50, opts.maxThreads ?? 20));

		return {
			total_unread_threads: totalUnreadThreads,
			total_unread_messages: totalUnreadMessages,
			newly_active_threads: newlyActiveThreads,
			older_unread_threads: olderUnreadThreads,
			max_rowid: maxRowid,
			threads: filtered.slice(0, maxThreads).map((item) => item.summary),
		};
	}

	// ---- Hub Snapshot ----

	buildHubSnapshot(sessionId: SessionId = null, now = Date.now()): HubSnapshot {
		const settings = this.getSettings(sessionId);
		const aliveAgents = this.listAgents({ aliveOnly: true, sessionId });
		const counts = new Map<number, { unread: number; queued: number }>();
		for (const row of this.sqlite.query<{ target_pane: number; unread: number; queued: number }, [SessionId]>(`
			SELECT d.target_pane,
				SUM(m.rowid > MAX(COALESCE(arr.read_rowid, 0), COALESCE(atr.read_rowid, 0))) AS unread,
				SUM(d.status = 'queued' AND d.mode IN ('push_when_idle', 'push_now')) AS queued
			FROM deliveries d
			JOIN messages m ON m.id = d.message_id
			JOIN threads t ON t.id = m.thread_id
			LEFT JOIN agent_room_reads arr ON arr.pane = d.target_pane AND arr.session_id IS t.session_id
			LEFT JOIN agent_thread_reads atr ON atr.pane = d.target_pane AND atr.thread_id = m.thread_id
			WHERE t.session_id IS ? AND d.status NOT IN ('pushing', 'delivered', 'acked')
			GROUP BY d.target_pane`).all(sessionId)) {
			counts.set(row.target_pane, { unread: Number(row.unread ?? 0), queued: Number(row.queued ?? 0) });
		}

		const recentMsgs = this.readMessages(sessionId, 30, true);

		const carly = this.sqlite.query<{ unread: number; queued: number | null }, [SessionId]>(`
			SELECT COUNT(*) AS unread, SUM(c.mode <> 'inbox_only' AND c.dispatch_started_at IS NULL) AS queued
			FROM carly_deliveries c JOIN messages m ON m.id = c.message_id JOIN threads t ON t.id = m.thread_id
			WHERE t.session_id IS ? AND c.acked_at IS NULL AND c.pushed_at IS NULL
		`).get(sessionId)!;
		let queuedTotal = carly.queued ?? 0;
		let unreadTotal = carly.unread;
		let working = 0;
		let idle = 0;
		let waiting = 0;
		for (const a of aliveAgents) {
			if (a.state === "working") working++;
			else if (a.state === "waiting_input") waiting++;
			else if (a.state === "idle") idle++;
			queuedTotal += counts.get(a.pane)?.queued ?? 0;
			unreadTotal += counts.get(a.pane)?.unread ?? 0;
		}

		return {
			session_id: sessionId,
			history_revision: this.historyRevision(sessionId),
			generated_at: now,
			settings,
			counts: {
				agents_online: aliveAgents.length,
				agents_working: working,
				agents_idle: idle,
				agents_waiting: waiting,
				queued_deliveries: queuedTotal,
				unread_messages: unreadTotal,
			},
			agents: aliveAgents.map((a) => ({
				pane: a.pane,
				parent_pane: a.parent_pane,
				parked: a.parked,
				alias: a.alias,
				role: a.role,
				title: a.title,
				cwd: a.cwd,
				program: a.program,
				command: a.command,
				model: a.model,
				origin: a.origin,
				mesh_pid: a.mesh_pid ?? null,
				transport: a.transport,
				state: a.state,
				muted: a.muted,
				queued_count: counts.get(a.pane)?.queued ?? 0,
				unread_count: counts.get(a.pane)?.unread ?? 0,
				last_message: a.last_message ? a.last_message.slice(0, 240) : null,
			})),
			messages: recentMsgs,
			board: this.getCachedBoard(sessionId),
		};
	}
}
