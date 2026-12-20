import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import type {
	OmpIrcDeliveryReceipt,
	OmpMeshDeliverEvent,
	OmpMeshPeer,
	OmpMeshSendParams,
	OmpMeshState,
	OmpMeshAdapterLike,
} from "./mesh-bridge.ts";

export const DAEMON_PROTOCOL_VERSION = 1;
export const AGENT_MESH_KIND = "agents";
export const AGENT_MESH_VERSION = 3;
export const AGENT_MESH_ROOM_KEY = "room";
export const MAIN_AGENT_ID = "Main";

interface DaemonWelcome {
	v: number;
	daemon?: { pid: number; build: string; startedAt: number };
	caps: Record<string, number>;
}

interface DaemonResponse {
	id: string;
	ok: boolean;
	result?: unknown;
	error?: string;
}

interface DaemonUnit {
	id: string;
}

interface OpenResult {
	unit: DaemonUnit;
	lease?: string;
}

interface MeshSocket {
	send(data: string | Uint8Array): void;
	start(onData: (chunk: Uint8Array) => void, onClose: (reason: string | null) => void): void;
	close(): void;
}

export type OmpMeshDialer = (opts: { endpoint: OmpDaemonEndpoint }) => Promise<MeshSocket>;

export interface OmpDaemonEndpoint {
	path?: string;
	host?: string;
	port?: number;
}

export interface OmpIrcClientOptions {
	clientPid: number;
	initialState?: OmpMeshState;
	env?: Record<string, string | undefined>;
	dial?: OmpMeshDialer;
	token?: string;
	build?: string;
	exe?: string[];
	requestTimeoutMs?: number;
}

export type OmpMeshFrame =
	| { t: "state"; state: OmpMeshState }
	| { t: "send"; id: string; toPid: number; to: string; from: string; body: string; progress?: boolean }
	| { t: "receipt"; id: string; receipt: OmpIrcDeliveryReceipt };

type OmpMeshDownFrame =
	| { t: "roster"; peers: OmpMeshPeer[] }
	| { t: "peer"; peer: OmpMeshPeer }
	| { t: "deliver"; id: string; fromPid: number; from: string; to: string; body: string; progress?: boolean }
	| { t: "receipt"; id: string; receipt: OmpIrcDeliveryReceipt };

const DEFAULT_TIMEOUT_MS = 10_000;

function randomId(prefix: string): string {
	return `${prefix}_${crypto.randomUUID()}`;
}

function jsonLine(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isMeshPeer(value: unknown): value is OmpMeshPeer {
	return isRecord(value) && Number.isSafeInteger(value.pid) && typeof value.project === "string" &&
		typeof value.status === "string" && Array.isArray(value.agents);
}

function isReceipt(value: unknown): value is OmpIrcDeliveryReceipt {
	return isRecord(value) && typeof value.to === "string" &&
		(value.outcome === "injected" || value.outcome === "woken" || value.outcome === "revived" || value.outcome === "failed");
}

function endpointFromEnv(env: Record<string, string | undefined>): OmpDaemonEndpoint {
	const tcp = env.OMP_DAEMON_TCP?.trim();
	if (tcp) {
		const colon = tcp.lastIndexOf(":");
		if (colon <= 0) throw new Error(`OMP_DAEMON_TCP must be host:port, got ${tcp}`);
		const host = tcp.slice(0, colon).replace(/^\[|\]$/g, "");
		const port = Number.parseInt(tcp.slice(colon + 1), 10);
		if (!Number.isInteger(port) || port < 0 || port > 65_535) {
			throw new Error(`OMP_DAEMON_TCP has an invalid port: ${tcp}`);
		}
		return { host, port };
	}
	const dir = env.OMP_DAEMON_DIR?.trim() || join(homedir(), ".omp", "run", "daemon");
	return { path: join(dir, "daemon.sock") };
}

async function tokenFromEnv(env: Record<string, string | undefined>): Promise<string> {
	const direct = env.OMP_DAEMON_TOKEN?.trim();
	if (direct) return direct;
	const dir = env.OMP_DAEMON_DIR?.trim() || join(homedir(), ".omp", "run", "daemon");
	const token = (await readFile(join(dir, "token"), "utf8")).trim();
	if (!token) throw new Error("omp daemon token is empty");
	return token;
}

function productionDialer(): OmpMeshDialer {
	return ({ endpoint }) => new Promise<MeshSocket>((resolve, reject) => {
		const socket = endpoint.path
			? createConnection({ path: endpoint.path })
			: endpoint.host !== undefined && endpoint.port !== undefined
				? createConnection({ host: endpoint.host, port: endpoint.port })
				: (() => { throw new Error("omp daemon endpoint is incomplete"); })();
		let settled = false;
		const fail = (error: Error) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			reject(error);
		};
		socket.once("connect", () => {
			if (settled) return;
			settled = true;
			resolve(new NodeMeshSocket(socket));
		});
		socket.once("error", fail);
	});
}

class NodeMeshSocket implements MeshSocket {
	private started = false;
	private closed = false;

	constructor(private readonly socket: Socket) {}

	send(data: string | Uint8Array): void {
		if (this.closed) throw new Error("mesh socket is closed");
		this.socket.write(data);
	}

	start(onData: (chunk: Uint8Array) => void, onClose: (reason: string | null) => void): void {
		if (this.started) throw new Error("mesh socket already started");
		this.started = true;
		let closeReported = false;
		const reportClose = (reason: string | null) => {
			if (closeReported) return;
			closeReported = true;
			this.closed = true;
			onClose(reason);
		};
		this.socket.on("data", (chunk: Buffer) => onData(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
		this.socket.on("error", (error: Error) => reportClose(error.message));
		this.socket.on("close", () => reportClose(null));
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.socket.destroy();
	}
}

class JsonLineChannel {
	private buffer = "";
	private readonly decoder = new TextDecoder();
	private readonly listeners = new Set<(value: unknown) => void>();
	private rawHandler: ((chunk: Uint8Array) => void) | null = null;

	push(chunk: Uint8Array): void {
		if (this.rawHandler) {
			this.rawHandler(chunk);
			return;
		}
		this.buffer += this.decoder.decode(chunk, { stream: true });
		this.drainLines();
	}

	onJson(handler: (value: unknown) => void): () => void {
		this.listeners.add(handler);
		return () => this.listeners.delete(handler);
	}

	enterRaw(handler: (chunk: Uint8Array) => void): void {
		this.rawHandler = handler;
		const tail = this.buffer;
		this.buffer = "";
		if (tail) handler(new TextEncoder().encode(tail));
	}

	private drainLines(): void {
		for (;;) {
			const newline = this.buffer.indexOf("\n");
			if (newline < 0) return;
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (!line) continue;
			try {
				const value: unknown = JSON.parse(line);
				for (const listener of [...this.listeners]) listener(value);
			} catch {
				// Mismatched daemon or module frames are ignored, matching omp's lineReader.
			}
		}
	}
}

function waitForJson(
	channel: JsonLineChannel,
	predicate: (value: unknown) => boolean,
	timeoutMs: number,
	onMatch?: (value: unknown) => void,
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		let timer: Timer | undefined;
		const unsubscribe = channel.onJson(value => {
			if (!predicate(value)) return;
			if (timer) clearTimeout(timer);
			unsubscribe();
			onMatch?.(value);
			resolve(value);
		});
		timer = setTimeout(() => {
			unsubscribe();
			reject(new Error("omp daemon response timed out"));
		}, timeoutMs);
	});
}

function welcomePredicate(value: unknown): value is DaemonWelcome {
	return isRecord(value) && typeof value.v === "number" && isRecord(value.caps);
}

function responseFor(id: string): (value: unknown) => value is DaemonResponse {
	return (value): value is DaemonResponse => isRecord(value) && value.id === id && typeof value.ok === "boolean";
}

function responseError(response: DaemonResponse): Error {
	return new Error(typeof response.error === "string" ? response.error : "omp daemon request failed");
}

export class OmpIrcClient implements OmpMeshAdapterLike {
	private readonly clientPid: number;
	private readonly initialState?: OmpMeshState;
	private readonly env: Record<string, string | undefined>;
	private readonly dial: OmpMeshDialer;
	private readonly build: string;
	private readonly exe: string[];
	private readonly requestTimeoutMs: number;
	private readonly peers = new Map<number, OmpMeshPeer>();
	private readonly pending = new Map<string, { resolve: (receipt: OmpIrcDeliveryReceipt) => void; timer: Timer }>();
	private readonly receiptHandlers = new Set<(id: string, receipt: OmpIrcDeliveryReceipt) => void>();
	private deliverHandler: ((event: OmpMeshDeliverEvent) => Promise<OmpIrcDeliveryReceipt> | OmpIrcDeliveryReceipt) | null = null;
	private rosterHandler: ((peers: OmpMeshPeer[]) => void) | null = null;
	private peerHandler: ((peer: OmpMeshPeer) => void) | null = null;
	private control: MeshSocket | null = null;
	private controlChannel: JsonLineChannel | null = null;
	private tunnel: MeshSocket | null = null;
	private tunnelChannel: JsonLineChannel | null = null;
	private lease: string | null = null;
	private connected = false;
	private stopped = false;

	constructor(opts: OmpIrcClientOptions) {
		if (!Number.isSafeInteger(opts.clientPid) || opts.clientPid <= 0) {
			throw new Error(`clientPid must be a positive safe integer, got ${opts.clientPid}`);
		}
		this.clientPid = opts.clientPid;
		this.initialState = opts.initialState;
		this.env = opts.env ?? process.env;
		this.dial = opts.dial ?? productionDialer();
		this.build = opts.build ?? "tern-intercom";
		this.exe = opts.exe ?? [];
		this.requestTimeoutMs = Math.max(250, opts.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS);
	}

	async connect(): Promise<void> {
		if (this.stopped) throw new Error("omp IRC client is stopped");
		if (this.connected) return;
		const endpoint = endpointFromEnv(this.env);
		try {
			const tokenValue = await tokenFromEnv(this.env);
			this.control = await this.dial({ endpoint });
			this.controlChannel = new JsonLineChannel();
			this.startChannel(this.control, this.controlChannel, () => this.disconnect("omp control connection closed"));
			await this.handshake(this.control, this.controlChannel, tokenValue);

			const openId = randomId("open");
			this.control.send(jsonLine({
				id: openId,
				op: "open",
				kind: AGENT_MESH_KIND,
				scope: { kind: "global" },
				key: AGENT_MESH_ROOM_KEY,
				label: "agent mesh",
				lease: true,
				awaitReady: true,
			}));
			const opened = await waitForJson(this.controlChannel, responseFor(openId), this.requestTimeoutMs) as DaemonResponse;
			if (!opened.ok) throw responseError(opened);
			const openResult = opened.result as OpenResult | undefined;
			if (!openResult?.unit?.id || typeof openResult.unit.id !== "string") throw new Error("omp daemon returned an invalid agents unit");
			this.lease = typeof openResult.lease === "string" ? openResult.lease : null;

			this.tunnel = await this.dial({ endpoint });
			this.tunnelChannel = new JsonLineChannel();
			this.startChannel(this.tunnel, this.tunnelChannel, () => this.disconnect("omp mesh tunnel closed"));
			await this.handshake(this.tunnel, this.tunnelChannel, tokenValue);
			const attachId = randomId("attach");
			this.tunnel.send(jsonLine({ id: attachId, op: "attach", unit: openResult.unit.id }));
			const attached = await waitForJson(
				this.tunnelChannel,
				responseFor(attachId),
				this.requestTimeoutMs,
				value => {
					const response = value as DaemonResponse;
					if (response.ok) this.tunnelChannel?.enterRaw(chunk => this.handleMeshBytes(chunk));
				},
			) as DaemonResponse;
			if (!attached.ok) throw responseError(attached);
			this.connected = true;
			if (this.initialState) this.publishState(this.initialState);
		} catch (error) {
			this.cleanupSockets();
			throw error;
		}
	}

	async stop(): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		if (this.control && this.controlChannel && this.lease) {
			try {
				const id = randomId("release");
				this.control.send(jsonLine({ id, op: "release", lease: this.lease }));
				await waitForJson(this.controlChannel, responseFor(id), Math.min(this.requestTimeoutMs, 1_000));
			} catch {
				// The daemon may already be gone. Socket cleanup still releases local state.
			}
		}
		this.rejectPending("omp mesh client stopped");
		this.cleanupSockets();
	}

	listPeers(): OmpMeshPeer[] {
		return [...this.peers.values()];
	}

	publishState(state: OmpMeshState): void {
		if (!this.connected || !this.tunnel) return;
		this.tunnel.send(jsonLine({ t: "state", state } satisfies OmpMeshFrame));
	}

	send(params: OmpMeshSendParams): Promise<OmpIrcDeliveryReceipt> {
		const to = params.to?.trim() || MAIN_AGENT_ID;
		if (!this.connected || !this.tunnel) {
			return Promise.resolve({ to: String(params.toPid), outcome: "failed", error: "Not connected to the omp agent mesh." });
		}
		if (!Number.isSafeInteger(params.toPid) || params.toPid <= 0) {
			return Promise.resolve({ to, outcome: "failed", error: `Invalid mesh peer pid ${params.toPid}` });
		}
		if (!this.peers.has(params.toPid)) {
			return Promise.resolve({ to, outcome: "failed", error: `No live omp instance with pid ${params.toPid}.` });
		}
		const id = randomId("irc");
		return new Promise(resolve => {
			const timer = setTimeout(() => {
				if (!this.pending.delete(id)) return;
				resolve({ to, outcome: "failed", error: "Delivery unconfirmed (timed out)." });
			}, 40_000);
			this.pending.set(id, { resolve, timer });
			try {
				this.tunnel!.send(jsonLine({
					t: "send",
					id,
					toPid: params.toPid,
					to,
					from: params.from?.trim() || MAIN_AGENT_ID,
					body: params.body,
					...(params.progress ? { progress: true } : {}),
				} satisfies OmpMeshFrame));
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				resolve({ to, outcome: "failed", error: error instanceof Error ? error.message : String(error) });
			}
		});
	}

	onDeliver(handler: (event: OmpMeshDeliverEvent) => Promise<OmpIrcDeliveryReceipt> | OmpIrcDeliveryReceipt): () => void {
		this.deliverHandler = handler;
		return () => {
			if (this.deliverHandler === handler) this.deliverHandler = null;
		};
	}

	onReceipt(handler: (id: string, receipt: OmpIrcDeliveryReceipt) => void): () => void {
		this.receiptHandlers.add(handler);
		return () => this.receiptHandlers.delete(handler);
	}

	onRoster(handler: (peers: OmpMeshPeer[]) => void): () => void {
		this.rosterHandler = handler;
		if (this.peers.size > 0) handler(this.listPeers());
		return () => {
			if (this.rosterHandler === handler) this.rosterHandler = null;
		};
	}

	onPeer(handler: (peer: OmpMeshPeer) => void): () => void {
		this.peerHandler = handler;
		return () => {
			if (this.peerHandler === handler) this.peerHandler = null;
		};
	}

	private async handshake(socket: MeshSocket, channel: JsonLineChannel, token: string): Promise<void> {
		socket.send(jsonLine({
			v: DAEMON_PROTOCOL_VERSION,
			token,
			client: { pid: this.clientPid, build: this.build, exe: this.exe },
		}));
		const welcome = await waitForJson(channel, welcomePredicate, this.requestTimeoutMs) as DaemonWelcome;
		if (welcome.v !== DAEMON_PROTOCOL_VERSION) {
			throw new Error(`Daemon protocol ${welcome.v} does not match client protocol ${DAEMON_PROTOCOL_VERSION}`);
		}
		if (welcome.caps[AGENT_MESH_KIND] !== AGENT_MESH_VERSION) {
			throw new Error(`omp agent mesh protocol ${welcome.caps[AGENT_MESH_KIND] ?? "missing"} does not match ${AGENT_MESH_VERSION}`);
		}
	}

	private startChannel(socket: MeshSocket, channel: JsonLineChannel, onClose: () => void): void {
		socket.start(chunk => channel.push(chunk), () => onClose());
	}

	private handleMeshBytes(chunk: Uint8Array): void {
		if (!this.meshFrameChannel) {
			this.meshFrameChannel = new JsonLineChannel();
			this.meshFrameChannel.onJson(value => this.handleMeshFrame(value));
		}
		this.meshFrameChannel.push(chunk);
	}

	private meshFrameChannel: JsonLineChannel | null = null;

	private handleMeshFrame(value: unknown): void {
		if (!isRecord(value) || typeof value.t !== "string") return;
		switch (value.t) {
			case "roster": {
				if (!Array.isArray(value.peers)) return;
				const peers = value.peers.filter(isMeshPeer);
				this.peers.clear();
				for (const peer of peers) this.peers.set(peer.pid, peer);
				this.rosterHandler?.(this.listPeers());
				return;
			}
			case "peer":
				if (isMeshPeer(value.peer)) {
					this.peers.set(value.peer.pid, value.peer);
					this.peerHandler?.(value.peer);
				}
				return;
			case "receipt":
				if (typeof value.id !== "string" || !isReceipt(value.receipt)) return;
				this.resolveReceipt(value.id, value.receipt);
				return;
			case "deliver":
				if (typeof value.id !== "string" || typeof value.fromPid !== "number" || !Number.isSafeInteger(value.fromPid) ||
					typeof value.from !== "string" || typeof value.to !== "string" || typeof value.body !== "string") return;
				void this.handleDeliver({
					id: value.id,
					fromPid: value.fromPid,
					from: value.from,
					to: value.to,
					body: value.body,
					...(value.progress === true ? { progress: true } : {}),
				});
			}
	}

	private async handleDeliver(event: OmpMeshDeliverEvent): Promise<void> {
		let receipt: OmpIrcDeliveryReceipt;
		try {
			receipt = this.deliverHandler
				? await this.deliverHandler(event)
				: { to: event.to, outcome: "failed", error: "No inbound delivery handler configured" };
		} catch (error) {
			receipt = { to: event.to, outcome: "failed", error: error instanceof Error ? error.message : String(error) };
		}
		if (this.tunnel && this.connected) {
			try {
				this.tunnel.send(jsonLine({ t: "receipt", id: event.id, receipt } satisfies OmpMeshFrame));
			} catch {
				// A disconnected tunnel cannot receive the receipt.
			}
		}
	}

	private resolveReceipt(id: string, receipt: OmpIrcDeliveryReceipt): void {
		const pending = this.pending.get(id);
		if (pending) {
			this.pending.delete(id);
			clearTimeout(pending.timer);
			pending.resolve(receipt);
		}
		for (const handler of this.receiptHandlers) handler(id, receipt);
	}

	private rejectPending(error: string): void {
		for (const [id, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.resolve({ to: "", outcome: "failed", error });
			this.pending.delete(id);
		}
	}

	private disconnect(reason: string): void {
		if (!this.connected && !this.control && !this.tunnel) return;
		this.connected = false;
		this.rejectPending(reason);
		this.cleanupSockets();
	}

	private cleanupSockets(): void {
		this.connected = false;
		this.lease = null;
		this.tunnelChannel = null;
		this.controlChannel = null;
		this.meshFrameChannel = null;
		const tunnel = this.tunnel;
		const control = this.control;
		this.tunnel = null;
		this.control = null;
		try { tunnel?.close(); } catch { /* ignore */ }
		try { control?.close(); } catch { /* ignore */ }
	}
}

export function createOmpIrcAdapter(opts: OmpIrcClientOptions): OmpIrcClient {
	return new OmpIrcClient(opts);
}
