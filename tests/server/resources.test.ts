import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WindowBridge, type WindowConnection } from "../../server/bridge.ts";
import { startCompanionServer, type RunningCompanion } from "../../server/http.ts";
import { dispatchMcpTool } from "../../server/mcp.ts";
import { formatResourcesForPush, parseResourceRefs, parseSingleResourceRef, unescapeResourceRefs } from "../../server/resources.ts";
import { formatInboxDigest } from "../../server/scheduler.ts";
import type { HubResourceSummary, RpcRequest } from "../../server/types.ts";

const tempDirs: string[] = [];
const runningServers: RunningCompanion[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "tern-intercom-res-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (runningServers.length > 0) {
		runningServers.pop()?.stop();
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("Tern Resource Placeholders (#<kind>.<ref>)", () => {
	const live: HubResourceSummary[] = [
		{ id: "#board.TODO.md", kind: "board", label: "TODO.md", path: "/work/TODO.md", pane: 11 },
		{ id: "#whiteboard.14", kind: "whiteboard", label: "Architecture", pane: 14 },
		{ id: "#pane.12", kind: "pane", label: "zsh", detail: "zsh", pane: 12, path: "/work/app" },
		{ id: "#doc.README.md", kind: "doc", label: "README.md", path: "README.md", pane: 15 },
		{ id: "#notebook.train.ipynb", kind: "notebook", label: "train.ipynb", path: "train.ipynb", pane: 18 },
	];

	test("parses all native kinds, aliases, subrefs, CJK boundaries, and ignores markdown headings/hex/escaped \\#", () => {
		const text = [
			"# Heading should be ignored",
			"color #ff00aa and #123 and foo#board.ignored and \\#board.escaped",
			"请看 #board.TODO.md.Doing、#wb.14.shape_1、#pane.12.sel、#doc.README.md.L42 和 #nb.train.ipynb.cell_2。",
		].join("\n");

		const refs = parseResourceRefs(text, live);
		expect(refs.map((r) => [r.kind, r.target, r.subref, r.resolved])).toEqual([
			["board", "TODO.md", "Doing", true],
			["whiteboard", "14", "shape_1", true],
			["pane", "12", "sel", true],
			["doc", "README.md", "L42", true],
			["notebook", "train.ipynb", "cell_2", true],
		]);
		expect(refs[0]!.pane).toBe(11);
		expect(refs[1]!.pane).toBe(14);
		expect(refs[2]!.pane).toBe(12);
		expect(refs[3]!.pane).toBe(15);
		expect(refs[4]!.pane).toBe(18);
		expect(unescapeResourceRefs("keep \\#board and \\\\#board")).toBe("keep #board and \\\\#board");
	});

	test("bare kinds resolve to default live resource and format cleanly for push digests", () => {
		const refs = parseResourceRefs("sync #board and #whiteboard", live);
		expect(refs.length).toBe(2);
		expect(refs[0]).toMatchObject({ kind: "board", resolved: true, pane: 11, label: "TODO.md" });
		expect(refs[1]).toMatchObject({ kind: "whiteboard", resolved: true, pane: 14, label: "Architecture" });

		const lines = formatResourcesForPush(refs);
		expect(lines[0]).toContain("#board -> TODO.md");
		expect(lines[0]).toContain("intercom_board_read");
		expect(lines[1]).toContain("#whiteboard -> Architecture");
		expect(lines[1]).toContain('intercom_whiteboard(op="read")');
		expect(parseSingleResourceRef("doc.notes.md:20")).toMatchObject({ kind: "doc", target: "notes.md", subref: "L20" });
	});

	test("end-to-end send attaches meta.resources, push digest includes resource hints, and intercom_resource_read calls resource.read RPC", async () => {
		const dir = makeTempDir();
		const running = startCompanionServer({
			dataDir: dir,
			port: 0,
			heartbeatMs: 0,
			orphanTimeoutMs: 0,
			writeServerFile: false,
		});
		runningServers.push(running);
		const { service, bridge } = running;

		const rpcs: RpcRequest[] = [];
		const conn: WindowConnection = {
			windowId: "w1",
			connId: "c1",
			ownedPanes: new Set([101, 102, 12, 15]),
			sessionId: 1,
			sessionIds: new Set([1]),
			paneSessions: new Map([
				[101, 1],
				[102, 1],
				[12, 1],
				[15, 1],
			]),
			focusedPane: 101,
			lastActiveAt: Date.now(),
			connectedAt: Date.now(),
			sendFrame: (event, data) => {
				if (event === "rpc") {
					const req = data as RpcRequest;
					rpcs.push(req);
					queueMicrotask(() => {
						if (req.method === "resource.read") {
							bridge.handleReply({
								id: req.id,
								ok: true,
								result: { kind: req.params.kind, pane: req.params.pane, content: "TRACEBACK: WAL busy" },
							});
						} else {
							bridge.handleReply({ id: req.id, ok: true, result: { ok: true } });
						}
					});
				}
				return true;
			},
			sendComment: () => true,
			close: () => {},
		};
		bridge.registerMockConnection(conn);

		await service.handleWindowSync({
			window_id: "w1",
			conn_id: "c1",
			session_id: 1,
			session_name: "lab",
			sessions: [{ id: 1, name: "lab" }],
			session_ids: [1],
			pane_sessions: [
				{ pane: 101, session: 1 },
				{ pane: 102, session: 1 },
			],
			focused_pane: 101,
			last_active_at: Date.now(),
			agents: [
				{ pane: 101, session: 1, command: "omp", cwd: "/work/lab", state: "idle", parked: false },
				{ pane: 102, session: 1, command: "omp", cwd: "/work/lab", state: "idle", parked: false },
			],
			resources: live,
		});
		service.registerAgent({ pane: 101, alias: "alice" }, 1);
		service.registerAgent({ pane: 102, alias: "bob" }, 1);

		const sent = await service.sendMessage(
			{
				from_pane: null,
				from_label: "human",
				human: true,
				to: "bob",
				body: "看一下 #pane.12 里的日志，对照 #doc.README.md.L42（字面 \\#board 保持不变）",
			},
			1,
		);
		const hist = service.readHistory(null, 1, { thread_id: sent.thread_id });
		const msg = hist.messages[0]!;
		expect(msg.body).toContain("字面 #board 保持不变");
		expect(msg.meta.resources?.length).toBe(2);
		expect(msg.meta.resources?.[0]).toMatchObject({ raw: "#pane.12", kind: "pane", pane: 12, resolved: true });
		expect(msg.meta.resources?.[1]).toMatchObject({ raw: "#doc.README.md.L42", kind: "doc", subref: "L42", pane: 15, resolved: true });

		// Push digest includes structured [Resource ...] hints
		const digest = formatInboxDigest(102, [
			{
				delivery_id: 1,
				message_id: msg.id,
				thread_id: msg.thread_id,
				in_reply_to: null,
				from_pane: null,
				from_label: "human",
				to_target: "bob",
				target_pane: 102,
				kind: "request",
				body: msg.body,
				meta: msg.meta,
				mode: "push_now",
				status: "queued",
				created_at: msg.created_at,
				pushed_at: null,
				acked_at: null,
			},
		]);
		expect(digest).toContain('[Resource #pane.12 -> zsh · pane 12 · /work/app · zsh · inspect via intercom_resource_read(ref="#pane.12")]');

		// MCP intercom_list_resources + intercom_resource_read work end-to-end
		const listRes = await dispatchMcpTool(service, "intercom_list_resources", {}, { pane: 102 });
		expect(listRes.isError).toBeUndefined();
		expect(JSON.parse(listRes.content[0]!.text).count).toBe(live.length);

		const readRes = await dispatchMcpTool(service, "intercom_resource_read", { ref: "#pane.12" }, { pane: 102 });
		expect(readRes.isError).toBeUndefined();
		const parsed = JSON.parse(readRes.content[0]!.text);
		expect(parsed.ref).toBe("#pane.12");
		expect(parsed.content).toBe("TRACEBACK: WAL busy");
		expect(rpcs.some((r) => r.method === "resource.read" && r.params.kind === "pane" && r.params.pane === 12)).toBe(true);
	});
});
