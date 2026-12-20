import { describe, expect, test } from "bun:test";
import { OmpIrcClient, type OmpDaemonEndpoint } from "../../server/omp-mesh.ts";
import type { OmpMeshPeer } from "../../server/mesh-bridge.ts";

class FakeSocket {
	readonly sent: string[] = [];
	private onData: ((chunk: Uint8Array) => void) | null = null;
	private onClose: ((reason: string | null) => void) | null = null;

	start(onData: (chunk: Uint8Array) => void, onClose: (reason: string | null) => void): void {
		this.onData = onData;
		this.onClose = onClose;
	}

	send(data: string | Uint8Array): void {
		this.sent.push(typeof data === "string" ? data : new TextDecoder().decode(data));
	}

	close(): void {
		this.onClose?.(null);
	}

	emitJson(value: unknown): void {
		this.emitRaw(`${JSON.stringify(value)}\n`);
	}

	emitRaw(value: string): void {
		this.onData?.(new TextEncoder().encode(value));
	}
}

function lastJson(socket: FakeSocket): Record<string, unknown> {
	return JSON.parse(socket.sent.at(-1)!.trim()) as Record<string, unknown>;
}

async function tick(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

async function connectFixture() {
	const control = new FakeSocket();
	const tunnel = new FakeSocket();
	const sockets = [control, tunnel];
	const client = new OmpIrcClient({
		clientPid: 900_000_000_001,
		env: { OMP_DAEMON_TOKEN: "test-token", OMP_DAEMON_DIR: "/tmp/omp-test" },
		dial: async (_endpoint: { endpoint: OmpDaemonEndpoint }) => sockets.shift()!,
		initialState: {
			project: "/tmp/project",
			cwd: "/tmp/project",
			sessionFile: null,
			status: "idle",
			agents: [],
			title: "Intercom",
		},
		requestTimeoutMs: 500,
	});

	const connected = client.connect();
	await tick();
	const hello = lastJson(control);
	expect(hello).toMatchObject({ v: 1, token: "test-token" });
	expect((hello.client as Record<string, unknown>).pid).toBe(900_000_000_001);
	control.emitJson({ v: 1, caps: { agents: 3 } });
	await tick();

	const open = lastJson(control);
	expect(open).toMatchObject({ op: "open", kind: "agents", key: "room", lease: true });
	control.emitJson({ id: open.id, ok: true, result: { unit: { id: "agents-room" }, lease: "lease-1" } });
	await tick();

	const tunnelHello = lastJson(tunnel);
	expect(tunnelHello).toMatchObject({ v: 1, token: "test-token" });
	tunnel.emitJson({ v: 1, caps: { agents: 3 } });
	await tick();
	const attach = lastJson(tunnel);
	expect(attach).toMatchObject({ op: "attach", unit: "agents-room" });
	tunnel.emitJson({ id: attach.id, ok: true, result: { unit: { id: "agents-room" } } });
	await connected;

	return { client, control, tunnel };
}

function peer(pid: number): OmpMeshPeer {
	return {
		pid,
		project: "/tmp/project",
		cwd: "/tmp/project",
		sessionFile: null,
		status: "idle",
		agents: [],
		title: `omp-${pid}`,
	};
}

describe("OmpIrcClient", () => {
	test("opens the agents v3 unit, publishes state, tracks roster, and sends receipts", async () => {
		const { client, control, tunnel } = await connectFixture();
		try {
			tunnel.emitRaw(`${JSON.stringify({ t: "roster", peers: [peer(1234)] })}\n`);
			expect(client.listPeers()).toEqual([peer(1234)]);

			const sending = client.send({ toPid: 1234, body: "hello", from: "Main" });
			const frame = lastJson(tunnel);
			expect(frame).toMatchObject({ t: "send", toPid: 1234, to: "Main", from: "Main", body: "hello" });
			tunnel.emitRaw(`${JSON.stringify({
				t: "receipt",
				id: frame.id,
				receipt: { to: "Main", outcome: "injected" },
			})}\n`);
			expect(await sending).toEqual({ to: "Main", outcome: "injected" });

			const stateFrame = tunnel.sent
				.map(line => JSON.parse(line.trim()) as Record<string, unknown>)
				.find(frame => frame.t === "state");
			expect(stateFrame).toMatchObject({ t: "state", state: { project: "/tmp/project", title: "Intercom" } });

			const stopped = client.stop();
			await tick();
			const release = lastJson(control);
			expect(release).toMatchObject({ op: "release", lease: "lease-1" });
			control.emitJson({ id: release.id, ok: true, result: {} });
			await stopped;
		} finally {
			await client.stop();
		}
	});

	test("delivers inbound frames once and returns the handler receipt", async () => {
		const { client, tunnel } = await connectFixture();
		try {
			let received: unknown;
			client.onDeliver(event => {
				received = event;
				return { to: event.to, outcome: "woken" };
			});
			const frame = JSON.stringify({ t: "deliver", id: "incoming-1", fromPid: 4321, from: "Main", to: "Main", body: "from omp" });
			tunnel.emitRaw(frame.slice(0, 20));
			tunnel.emitRaw(`${frame.slice(20)}\n`);
			await tick();
			expect(received).toMatchObject({ id: "incoming-1", fromPid: 4321, body: "from omp" });
			expect(lastJson(tunnel)).toEqual({ t: "receipt", id: "incoming-1", receipt: { to: "Main", outcome: "woken" } });
		} finally {
			await client.stop();
		}
	});

	test("rejects sends to unknown peers and protocol mismatches", async () => {
		const { client } = await connectFixture();
		try {
			expect(await client.send({ toPid: 9999, body: "missing" })).toMatchObject({ outcome: "failed" });
		} finally {
			await client.stop();
		}

		const control = new FakeSocket();
		const bad = new OmpIrcClient({
			clientPid: 900_000_000_002,
			env: { OMP_DAEMON_TOKEN: "test-token" },
			dial: async () => control,
			requestTimeoutMs: 500,
		});
		const connected = bad.connect();
		await tick();
		control.emitJson({ v: 1, caps: { agents: 2 } });
		await expect(connected).rejects.toThrow("agent mesh protocol 2 does not match 3");
		await bad.stop();
	});
});
