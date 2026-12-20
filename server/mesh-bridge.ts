import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { promisify } from "node:util";
import type { AgentOrigin, AgentRecord, AgentState, SessionId } from "./types.ts";

const execFileAsync = promisify(execFile);

/**
 * Exact main agent identifier required by omp's `IrcBus` and `AgentRegistry`.
 * Must be capitalized `"Main"` (never `"main"`).
 */
export const OMP_MAIN_AGENT_ID = "Main" as const;

/** Real OS PIDs are bounded well below this threshold (macOS <= 99,999; Linux <= 4,194,304). */
export const MAX_OS_PID = 9_999_999;

/** Dedicated synthetic mesh PID for human / Intercom Chat operator messages. */
export const OPERATOR_MESH_PID = 899_999_999_999;

/** Starting synthetic mesh PID range for external MCP clients (non-Tern agents). */
export const EXTERNAL_MCP_PID_BASE = 900_000_000_000;

export type OmpAgentStatus = "running" | "idle" | "parked" | "aborted" | "unknown";

export interface OmpMeshSubagent {
	id: string;
	status: OmpAgentStatus;
	sessionFile: string;
}

export interface OmpMeshState {
	project: string;
	sessionFile: string | null;
	sessionId?: string;
	cwd?: string;
	status: OmpAgentStatus;
	lastActivity?: number;
	agents: OmpMeshSubagent[];
	title?: string;
}

export interface OmpMeshPeer extends OmpMeshState {
	pid: number;
}

export interface OmpIrcDeliveryReceipt {
	to: string;
	outcome: "injected" | "woken" | "revived" | "failed";
	error?: string;
}

export interface OmpMeshDeliverEvent {
	id: string;
	fromPid: number;
	from: string;
	to: string;
	body: string;
	progress?: boolean;
}

export interface OmpMeshSendParams {
	toPid: number;
	to?: string;
	from?: string;
	body: string;
	progress?: boolean;
}

/**
 * Minimal transport contract aligned with omp `agents` v3 mesh adapter:
 * `connect / stop / listPeers / send / onDeliver / onReceipt`, plus optional
 * `publishState / onRoster / onPeer` hooks for virtual peers and live roster sync.
 */
export interface OmpMeshAdapterLike {
	connect(): Promise<void> | void;
	stop(): Promise<void> | void;
	listPeers(): OmpMeshPeer[];
	send(params: OmpMeshSendParams): Promise<OmpIrcDeliveryReceipt>;
	publishState?(state: OmpMeshState): void;
	onDeliver?(handler: (event: OmpMeshDeliverEvent) => Promise<OmpIrcDeliveryReceipt> | OmpIrcDeliveryReceipt): (() => void) | void;
	onReceipt?(handler: (id: string, receipt: OmpIrcDeliveryReceipt) => void): (() => void) | void;
	onRoster?(handler: (peers: OmpMeshPeer[]) => void): (() => void) | void;
	onPeer?(handler: (peer: OmpMeshPeer) => void): (() => void) | void;
}

export type OmpMeshPeerFactory = (opts: {
	clientPid: number;
	initialState?: OmpMeshState;
}) => OmpMeshAdapterLike;

export type PaneEnvLookup = (pid: number) => Promise<number | null>;

/**
 * Canonicalizes a working directory the same way omp's `canonicalProjectDir` does
 * (`realpath` with `path.resolve` fallback) so symlinked workspaces match in `agent://peers`.
 */
export function canonicalProjectDir(cwd: string | null | undefined): string {
	const raw = cwd?.trim();
	if (!raw) return resolvePath(".");
	const resolved = resolvePath(raw);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

export function isOsPid(pid: number): boolean {
	return Number.isSafeInteger(pid) && pid > 0 && pid <= MAX_OS_PID;
}

export function isExternalMcpPid(pid: number): boolean {
	return Number.isSafeInteger(pid) && pid > EXTERNAL_MCP_PID_BASE;
}

export function isOperatorMeshPid(pid: number): boolean {
	return pid === OPERATOR_MESH_PID;
}

/**
 * Validates that a virtual peer PID never collides with real OS PIDs.
 * Connecting to omp daemon with an active omp process's OS PID would evict its tunnel!
 */
export function assertSafeVirtualMeshPid(pid: number, label = "virtual peer"): void {
	if (!Number.isSafeInteger(pid) || pid <= MAX_OS_PID) {
		throw new Error(`Unsafe mesh PID ${pid} for ${label}: must be > ${MAX_OS_PID} to avoid evicting real OS omp instances`);
	}
}

export function isTernOmpAgent(agent: Pick<AgentRecord, "program" | "command" | "origin">): boolean {
	if (agent.origin === "tern_omp") return true;
	if (agent.origin === "tern_acp" || agent.origin === "mcp_external") return false;
	const prog = agent.program?.trim().toLowerCase();
	if (prog === "omp") return true;
	const cmd = agent.command?.trim().toLowerCase();
	if (!cmd) return false;
	const first = cmd.split(/\s+/)[0] ?? "";
	return first === "omp" || first.endsWith("/omp");
}

export function classifyAgentOrigin(agent: Pick<AgentRecord, "pane" | "program" | "command" | "origin">): AgentOrigin {
	if (agent.origin) return agent.origin;
	if (isExternalMcpPid(agent.pane)) return "mcp_external";
	if (isOsPid(agent.pane)) return "omp_external";
	return isTernOmpAgent(agent) ? "tern_omp" : "tern_acp";
}

export function mapAgentStateToOmpStatus(state: AgentState, parked = false): OmpAgentStatus {
	if (state === "exited") return "aborted";
	if (parked && state === "idle") return "parked";
	if (state === "working" || state === "waiting_input") return "running";
	return "idle";
}

export function mapOmpStatusToAgentState(status: OmpAgentStatus): AgentState {
	switch (status) {
		case "running":
			return "working";
		case "aborted":
			return "exited";
		case "idle":
		case "parked":
		case "unknown":
		default:
			return "idle";
	}
}

export function formatVirtualPeerTitle(agent: Pick<AgentRecord, "pane" | "alias" | "role" | "title" | "command" | "program" | "origin">): string {
	const origin = classifyAgentOrigin(agent);
	const tag =
		origin === "mcp_external"
			? "mcp"
			: agent.command?.match(/\btern\s+acp\s+([a-z0-9_-]+)/i)?.[1] ??
				(agent.program && agent.program !== "tern" ? agent.program : "acp");
	if (agent.alias?.trim()) {
		return `${agent.alias.trim()} [${tag}]`;
	}
	if (agent.title?.trim()) {
		return `${agent.title.trim()} [${tag}]`;
	}
	return `pane:${agent.pane} [${tag}]`;
}

/**
 * Reads `TERN_PANE=<digits>` from a live local OS process environment.
 * macOS uses `ps eww -p <pid> -o command=`; Linux reads `/proc/<pid>/environ`.
 */
export async function lookupTernPaneForOsPid(pid: number): Promise<number | null> {
	if (!isOsPid(pid)) return null;
	if (process.platform === "linux") {
		try {
			const raw = await readFile(`/proc/${pid}/environ`, "utf8");
			for (const entry of raw.split("\0")) {
				if (entry.startsWith("TERN_PANE=")) {
					const val = entry.slice("TERN_PANE=".length).trim();
					if (/^\d+$/.test(val)) return Number(val);
				}
			}
		} catch {
			return null;
		}
		return null;
	}
	if (process.platform === "darwin") {
		try {
			const { stdout } = await execFileAsync("ps", ["eww", "-p", String(pid), "-o", "command="], {
				timeout: 1_500,
				maxBuffer: 1024 * 1024,
			});
			const match = /(?:^|\s)TERN_PANE=(\d+)(?:\s|$)/.exec(stdout);
			if (match?.[1]) return Number(match[1]);
		} catch {
			return null;
		}
	}
	return null;
}

export interface InboundMeshMessage {
	targetMeshPid: number;
	fromPid: number;
	fromAgentId: string;
	fromLabel: string;
	fromPeer: OmpMeshPeer | null;
	toAgentId: string;
	body: string;
	progress: boolean;
	deliveryId: string;
}

export interface MeshBridgeCallbacks {
	onRosterSync?: (peers: OmpMeshPeer[], bindings: ReadonlyMap<number, number>) => void;
	onInboundDeliver?: (msg: InboundMeshMessage) => Promise<OmpIrcDeliveryReceipt>;
	onReceipt?: (senderMeshPid: number, sendId: string, receipt: OmpIrcDeliveryReceipt) => void;
}

interface ManagedVirtualPeer {
	meshPid: number;
	kind: "acp" | "external_mcp" | "operator";
	adapter: OmpMeshAdapterLike;
	state: OmpMeshState;
	stateSig: string;
	unsubs: Array<() => void>;
}

function stateSignature(state: OmpMeshState): string {
	return JSON.stringify({
		project: state.project,
		cwd: state.cwd ?? null,
		status: state.status,
		title: state.title ?? null,
		sessionId: state.sessionId ?? null,
	});
}

/**
 * Upper-layer coordinator between `IntercomService` and omp's `agents` v3 mesh transport.
 *
 * Responsibilities:
 * - Maintains one operator/observer tunnel (`OPERATOR_MESH_PID`) for live roster sync
 *   and human <-> omp messaging.
 * - Manages per-ACP-pane and per-external-MCP-client virtual peer tunnels (never colliding
 *   with real OS PIDs).
 * - Resolves real `omp` OS PIDs to Tern pane IDs via `TERN_PANE` env lookup (+ fallback).
 * - Enforces `MAIN_AGENT_ID = "Main"` and `canonicalProjectDir` (`fs.realpath`) invariants.
 */
export class MeshBridge {
	private readonly factory: OmpMeshPeerFactory;
	private readonly envLookup: PaneEnvLookup;
	private readonly callbacks: MeshBridgeCallbacks;
	private readonly bridgeAcpPeers: boolean;
	private readonly virtualPeers = new Map<number, ManagedVirtualPeer>();
	private readonly remotePeers = new Map<number, OmpMeshPeer>();
	private readonly osPidToPane = new Map<number, number | null>();
	private readonly paneToOsPid = new Map<number, number>();
	private readonly pendingLookups = new Set<number>();
	private readonly knownTernOmpPanes = new Map<number, { project: string; title: string | null }>();
	private nextExternalMcpSeq = 1;
	private operatorProject = canonicalProjectDir(process.cwd());
	private started = false;
	private stopped = false;

	constructor(
		factory: OmpMeshPeerFactory,
		callbacks: MeshBridgeCallbacks = {},
		opts: { envLookup?: PaneEnvLookup; operatorCwd?: string; initialExternalSeq?: number; bridgeAcpPeers?: boolean } = {},
	) {
		this.factory = factory;
		this.callbacks = callbacks;
		this.envLookup = opts.envLookup ?? lookupTernPaneForOsPid;
		this.bridgeAcpPeers = opts.bridgeAcpPeers === true;
		if (opts.operatorCwd) this.operatorProject = canonicalProjectDir(opts.operatorCwd);
		if (opts.initialExternalSeq && opts.initialExternalSeq > 0) {
			this.nextExternalMcpSeq = opts.initialExternalSeq;
		}
	}

	async start(): Promise<void> {
		if (this.started || this.stopped) return;
		this.started = true;
		await this.ensureVirtualPeer(OPERATOR_MESH_PID, "operator", {
			project: this.operatorProject,
			sessionFile: null,
			cwd: this.operatorProject,
			status: "idle",
			lastActivity: Date.now(),
			agents: [],
			title: "human (Intercom)",
		});
	}

	async stop(): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		const peers = [...this.virtualPeers.values()];
		this.virtualPeers.clear();
		this.remotePeers.clear();
		this.osPidToPane.clear();
		this.paneToOsPid.clear();
		this.pendingLookups.clear();
		await Promise.all(
			peers.map(async (entry) => {
				for (const unsub of entry.unsubs) {
					try {
						unsub();
					} catch {
						// Ignore listener cleanup errors.
					}
				}
				try {
					await entry.adapter.stop();
				} catch {
					// Ignore shutdown errors.
				}
			}),
		);
	}

	isConnected(): boolean {
		return this.started && !this.stopped && this.virtualPeers.has(OPERATOR_MESH_PID);
	}

	allocateExternalMcpPid(existingPids?: Iterable<number>): number {
		const used = new Set<number>(existingPids);
		for (const pid of this.virtualPeers.keys()) used.add(pid);
		for (const pid of this.remotePeers.keys()) used.add(pid);
		while (true) {
			const candidate = EXTERNAL_MCP_PID_BASE + this.nextExternalMcpSeq++;
			if (!used.has(candidate)) return candidate;
		}
	}

	listRemotePeers(): OmpMeshPeer[] {
		return [...this.remotePeers.values()].filter((p) => !this.virtualPeers.has(p.pid));
	}

	getRemotePeer(pid: number): OmpMeshPeer | null {
		if (this.virtualPeers.has(pid)) return null;
		return this.remotePeers.get(pid) ?? null;
	}

	getMeshPidForPane(pane: number): number | null {
		if (this.virtualPeers.has(pane)) return pane;
		const boundOsPid = this.paneToOsPid.get(pane);
		if (boundOsPid !== undefined && this.remotePeers.has(boundOsPid)) return boundOsPid;
		if (isOsPid(pane) && this.remotePeers.has(pane)) return pane;
		return null;
	}

	getPaneForMeshPid(meshPid: number): number | null {
		if (this.virtualPeers.has(meshPid) && meshPid !== OPERATOR_MESH_PID) return meshPid;
		const bound = this.osPidToPane.get(meshPid);
		if (typeof bound === "number") return bound;
		return null;
	}

	getVirtualPeerState(meshPid: number): OmpMeshState | null {
		return this.virtualPeers.get(meshPid)?.state ?? null;
	}

	hasVirtualPeer(meshPid: number): boolean {
		return this.virtualPeers.has(meshPid);
	}

	/**
	 * Synchronizes live Tern agents with the omp mesh:
	 * - Tracks Tern `omp` panes for `pane <-> osPid` binding (NEVER creates virtual tunnels for them).
	 * - Creates/updates virtual proxy tunnels for live Tern ACP panes (`meshPid = pane`).
	 * - Tears down virtual tunnels for ACP panes that exited or vanished.
	 */
	async syncTernAgents(agents: AgentRecord[]): Promise<void> {
		if (this.stopped) return;
		if (!this.started) await this.start();

		const activeAcpPanes = new Set<number>();
		this.knownTernOmpPanes.clear();
		let bestProject: string | null = null;

		for (const agent of agents) {
			if (!agent.alive || agent.state === "exited") continue;
			const origin = classifyAgentOrigin(agent);
			if (!bestProject && agent.cwd) {
				bestProject = canonicalProjectDir(agent.cwd);
			}
			if (origin === "tern_omp") {
				this.knownTernOmpPanes.set(agent.pane, {
					project: canonicalProjectDir(agent.cwd),
					title: agent.title,
				});
				continue;
			}
			if (origin === "tern_acp") {
				if (!this.bridgeAcpPeers || isOsPid(agent.pane)) continue;
				activeAcpPanes.add(agent.pane);
				const project = canonicalProjectDir(agent.cwd);
				await this.ensureVirtualPeer(agent.pane, "acp", {
					project,
					sessionFile: null,
					sessionId: agent.session_id != null ? `tern-session-${agent.session_id}` : undefined,
					cwd: agent.cwd ?? project,
					status: mapAgentStateToOmpStatus(agent.state, agent.parked),
					lastActivity: agent.updated_at || Date.now(),
					agents: [],
					title: formatVirtualPeerTitle(agent),
				});
			}
		}

		if (bestProject && bestProject !== this.operatorProject) {
			this.operatorProject = bestProject;
			await this.ensureVirtualPeer(OPERATOR_MESH_PID, "operator", {
				project: this.operatorProject,
				sessionFile: null,
				cwd: this.operatorProject,
				status: "idle",
				lastActivity: Date.now(),
				agents: [],
				title: "human (Intercom)",
			});
		}

		for (const [meshPid, entry] of this.virtualPeers) {
			if (entry.kind === "acp" && !activeAcpPanes.has(meshPid)) {
				await this.removeVirtualPeer(meshPid);
			}
		}

		this.reconcileFallbackBindings();
		this.emitRosterSync();
	}

	async upsertExternalMcpPeer(agent: Pick<AgentRecord, "pane" | "alias" | "role" | "title" | "cwd" | "state" | "updated_at">): Promise<void> {
		if (this.stopped) return;
		if (!this.started) await this.start();
		assertSafeVirtualMeshPid(agent.pane, "external MCP peer");
		const project = canonicalProjectDir(agent.cwd);
		await this.ensureVirtualPeer(agent.pane, "external_mcp", {
			project,
			sessionFile: null,
			cwd: agent.cwd ?? project,
			status: mapAgentStateToOmpStatus(agent.state, false),
			lastActivity: agent.updated_at || Date.now(),
			agents: [],
			title: formatVirtualPeerTitle({
				pane: agent.pane,
				alias: agent.alias,
				role: agent.role,
				title: agent.title,
				command: null,
				program: "mcp",
				origin: "mcp_external",
			}),
		});
	}

	async removeVirtualPeer(meshPid: number): Promise<void> {
		const entry = this.virtualPeers.get(meshPid);
		if (!entry) return;
		this.virtualPeers.delete(meshPid);
		for (const unsub of entry.unsubs) {
			try {
				unsub();
			} catch {
				// Ignore cleanup errors.
			}
		}
		try {
			await entry.adapter.stop();
		} catch {
			// Ignore close errors.
		}
	}

	/**
	 * Sends an IRC message to a target `omp` mesh peer.
	 * Uses the sender's own virtual tunnel when available (ACP / external MCP),
	 * or falls back to the Operator tunnel for human / cross-relayed sends.
	 * Always sends with `from: "Main"` and `to: "Main"` (unless explicit subagent target given).
	 */
	async send(opts: {
		fromPane?: number | null;
		toMeshPid: number;
		toAgentId?: string;
		body: string;
		progress?: boolean;
	}): Promise<OmpIrcDeliveryReceipt> {
		if (this.stopped) {
			return { to: String(opts.toMeshPid), outcome: "failed", error: "MeshBridge is stopped" };
		}
		if (!this.started) await this.start();

		const senderMeshPid =
			opts.fromPane != null && this.virtualPeers.has(opts.fromPane) ? opts.fromPane : OPERATOR_MESH_PID;
		const sender = this.virtualPeers.get(senderMeshPid);
		if (!sender) {
			return { to: String(opts.toMeshPid), outcome: "failed", error: "No active mesh tunnel for sender" };
		}

		const toAgent = opts.toAgentId?.trim() || OMP_MAIN_AGENT_ID;
		return sender.adapter.send({
			toPid: opts.toMeshPid,
			to: toAgent,
			from: OMP_MAIN_AGENT_ID,
			body: opts.body,
			...(opts.progress ? { progress: true } : {}),
		});
	}

	/** Forces re-resolution of live remote peers' `TERN_PANE` bindings (useful in tests & sync). */
	async refreshBindings(): Promise<ReadonlyMap<number, number>> {
		const tasks: Promise<void>[] = [];
		for (const peer of this.remotePeers.values()) {
			if (this.virtualPeers.has(peer.pid) || !isOsPid(peer.pid)) continue;
			tasks.push(this.resolveOsPidBinding(peer.pid));
		}
		await Promise.all(tasks);
		this.reconcileFallbackBindings();
		return this.currentBindings();
	}

	private currentBindings(): Map<number, number> {
		const map = new Map<number, number>();
		for (const [osPid, pane] of this.osPidToPane) {
			if (typeof pane === "number" && this.remotePeers.has(osPid)) {
				map.set(osPid, pane);
			}
		}
		return map;
	}

	private async ensureVirtualPeer(
		meshPid: number,
		kind: ManagedVirtualPeer["kind"],
		state: OmpMeshState,
	): Promise<ManagedVirtualPeer> {
		assertSafeVirtualMeshPid(meshPid, kind);
		const sig = stateSignature(state);
		const existing = this.virtualPeers.get(meshPid);
		if (existing) {
			existing.state = state;
			if (existing.stateSig !== sig) {
				existing.stateSig = sig;
				existing.adapter.publishState?.(state);
			}
			return existing;
		}

		const adapter = this.factory({ clientPid: meshPid, initialState: state });
		const unsubs: Array<() => void> = [];
		const entry: ManagedVirtualPeer = {
			meshPid,
			kind,
			adapter,
			state,
			stateSig: sig,
			unsubs,
		};
		this.virtualPeers.set(meshPid, entry);

		const unsubDeliver = adapter.onDeliver?.(async (event) => {
			if (!this.callbacks.onInboundDeliver) {
				return {
					to: event.to || OMP_MAIN_AGENT_ID,
					outcome: "failed",
					error: "No inbound delivery handler configured",
				};
			}
			const fromPeer = this.remotePeers.get(event.fromPid) ?? null;
			const fromLabel = fromPeer?.title?.trim() || `omp:${event.fromPid}`;
			return this.callbacks.onInboundDeliver({
				targetMeshPid: meshPid,
				fromPid: event.fromPid,
				fromAgentId: event.from,
				fromLabel,
				fromPeer,
				toAgentId: event.to,
				body: event.body,
				progress: event.progress === true,
				deliveryId: event.id,
			});
		});
		if (typeof unsubDeliver === "function") unsubs.push(unsubDeliver);

		const unsubReceipt = adapter.onReceipt?.((id, receipt) => {
			this.callbacks.onReceipt?.(meshPid, id, receipt);
		});
		if (typeof unsubReceipt === "function") unsubs.push(unsubReceipt);

		// Only the operator/observer tunnel mirrors the global roster to avoid duplicate fan-out.
		if (kind === "operator") {
			const unsubRoster = adapter.onRoster?.((peers) => {
				this.handleRoster(peers);
			});
			if (typeof unsubRoster === "function") unsubs.push(unsubRoster);

			const unsubPeer = adapter.onPeer?.((peer) => {
				this.handlePeerUpdate(peer);
			});
			if (typeof unsubPeer === "function") unsubs.push(unsubPeer);
		}

		await adapter.connect();
		if (this.virtualPeers.get(meshPid) !== entry) {
			await adapter.stop();
			return entry;
		}
		adapter.publishState?.(state);
		if (kind === "operator") {
			const initialPeers = adapter.listPeers();
			if (initialPeers.length > 0) this.handleRoster(initialPeers);
		}
		return entry;
	}

	private handleRoster(peers: OmpMeshPeer[]): void {
		const next = new Map<number, OmpMeshPeer>();
		for (const peer of peers) {
			if (!peer || !Number.isSafeInteger(peer.pid)) continue;
			next.set(peer.pid, peer);
		}
		this.remotePeers.clear();
		for (const [pid, peer] of next) {
			this.remotePeers.set(pid, peer);
		}
		// Evict stale OS pid bindings for departed peers.
		for (const [osPid, pane] of [...this.osPidToPane.entries()]) {
			if (!this.remotePeers.has(osPid)) {
				this.osPidToPane.delete(osPid);
				if (typeof pane === "number" && this.paneToOsPid.get(pane) === osPid) {
					this.paneToOsPid.delete(pane);
				}
			}
		}
		for (const peer of this.remotePeers.values()) {
			if (!this.virtualPeers.has(peer.pid) && isOsPid(peer.pid) && !this.osPidToPane.has(peer.pid)) {
				void this.resolveOsPidBinding(peer.pid);
			}
		}
		this.reconcileFallbackBindings();
		this.emitRosterSync();
	}

	private handlePeerUpdate(peer: OmpMeshPeer): void {
		if (!peer || !Number.isSafeInteger(peer.pid)) return;
		this.remotePeers.set(peer.pid, peer);
		if (!this.virtualPeers.has(peer.pid) && isOsPid(peer.pid) && !this.osPidToPane.has(peer.pid)) {
			void this.resolveOsPidBinding(peer.pid);
		}
		this.reconcileFallbackBindings();
		this.emitRosterSync();
	}

	private async resolveOsPidBinding(osPid: number): Promise<void> {
		if (this.pendingLookups.has(osPid)) return;
		this.pendingLookups.add(osPid);
		try {
			const pane = await this.envLookup(osPid);
			if (!this.remotePeers.has(osPid)) return;
			this.osPidToPane.set(osPid, pane);
			if (pane !== null) {
				this.paneToOsPid.set(pane, osPid);
			}
			this.reconcileFallbackBindings();
			this.emitRosterSync();
		} finally {
			this.pendingLookups.delete(osPid);
		}
	}

	private reconcileFallbackBindings(): void {
		// Fallback when env inspection returned null: unique (canonical project + title) match
		// among unbound Tern omp panes and unbound real omp mesh peers.
		const unboundPeers = [...this.remotePeers.values()].filter(
			(p) => !this.virtualPeers.has(p.pid) && isOsPid(p.pid) && !this.osPidToPane.get(p.pid),
		);
		const unboundPanes = [...this.knownTernOmpPanes.entries()].filter(
			([pane]) => !this.paneToOsPid.has(pane),
		);
		if (unboundPeers.length === 0 || unboundPanes.length === 0) return;

		for (const peer of unboundPeers) {
			const peerProject = canonicalProjectDir(peer.cwd ?? peer.project);
			const peerTitle = peer.title?.trim().toLowerCase() ?? "";
			const candidates = unboundPanes.filter(([pane, info]) => {
				if (this.paneToOsPid.has(pane)) return false;
				if (info.project !== peerProject) return false;
				if (peerTitle && info.title) {
					return info.title.trim().toLowerCase() === peerTitle;
				}
				return true;
			});
			if (candidates.length === 1) {
				const [pane] = candidates[0]!;
				this.osPidToPane.set(peer.pid, pane);
				this.paneToOsPid.set(pane, peer.pid);
			}
		}
	}

	private emitRosterSync(): void {
		this.callbacks.onRosterSync?.(this.listRemotePeers(), this.currentBindings());
	}
}

export function resolveSessionForProject(
	project: string,
	agents: Array<{ session_id: SessionId; cwd: string | null; alive: boolean }>,
): SessionId {
	const canonical = canonicalProjectDir(project);
	const matches = new Set<SessionId>();
	for (const a of agents) {
		if (!a.alive || !a.cwd) continue;
		if (canonicalProjectDir(a.cwd) === canonical) {
			matches.add(a.session_id);
		}
	}
	if (matches.size === 1) {
		return [...matches][0] ?? null;
	}
	return null;
}
