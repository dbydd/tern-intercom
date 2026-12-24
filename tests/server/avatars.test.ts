import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	listAvatars,
	normalizeAvatarKey,
	resetAllCustomAvatars,
	resetCustomAvatar,
	setCustomAvatar,
} from "../../server/avatars.ts";
import { startCompanionServer, type RunningCompanion } from "../../server/http.ts";

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00,
	0x02, 0x00, 0x01, 0xe2, 0x21, 0xbc, 0x33, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
	0x42, 0x60, 0x82,
]);

// Minimal valid 2x2 GIF89a bytes.
const TINY_GIF = new Uint8Array([
	0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x02, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x3b,
]);

const tempDirs: string[] = [];
const runningServers: RunningCompanion[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (runningServers.length > 0) {
		runningServers.pop()!.stop();
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("server/avatars", () => {
	test("discovers bundled harness resources (agy, claude, codex, deepseek) and allows user overrides + reset", async () => {
		const repoRoot = resolve(import.meta.dir, "..", "..");
		const dataDir = makeTempDir("intercom-av-data-");
		const initial = listAvatars(dataDir, repoRoot);

		expect(initial.avatars.agy?.source).toBe("builtin");
		expect(initial.avatars.claude?.source).toBe("builtin");
		expect(initial.avatars.codex?.source).toBe("builtin");
		expect(initial.avatars.deepseek?.source).toBe("builtin");
		expect(initial.avatars.omp).toBeUndefined();
		expect(initial.avatars.agy?.path.endsWith("/resources/agy.png")).toBe(true);
		expect(initial.avatars.claude?.path.endsWith("/resources/claude.png")).toBe(true);
		expect(initial.avatars.codex?.path.endsWith("/resources/codex.png")).toBe(true);
		expect(initial.avatars.deepseek?.path.endsWith("/resources/deepseek.jpg")).toBe(true);

		// Override omp from local file path (explicit omp override replaces session-random pool)
		const srcFile = join(makeTempDir("intercom-av-src-"), "custom-omp.gif");
		writeFileSync(srcFile, TINY_GIF);
		const updated = await setCustomAvatar(dataDir, "omp", srcFile);
		expect(updated.key).toBe("omp");
		expect(updated.source).toBe("custom");
		expect(updated.mime).toBe("image/gif");

		const afterOverride = listAvatars(dataDir, repoRoot);
		expect(afterOverride.avatars.omp?.source).toBe("custom");
		expect(afterOverride.avatars.omp?.mime).toBe("image/gif");
		expect(afterOverride.avatars.agy?.source).toBe("builtin");

		// Override claude from clipboard bytes
		const fromClip = await setCustomAvatar(dataDir, "claude-code", undefined, {
			readClipboard: async () => ({ kind: "bytes", bytes: TINY_PNG }),
		});
		expect(fromClip.key).toBe("claude");
		expect(fromClip.source).toBe("custom");

		// Reset single key removes custom omp so it returns to session-random deepseek/codex
		const resetOne = resetCustomAvatar(dataDir, "omp");
		expect(resetOne.removed).toBe(true);
		const afterResetOne = listAvatars(dataDir, repoRoot);
		expect(afterResetOne.avatars.omp).toBeUndefined();
		expect(afterResetOne.avatars.claude?.source).toBe("custom");

		// Reset all clears remaining custom overrides
		const resetAll = resetAllCustomAvatars(dataDir);
		expect(resetAll.removed).toBe(1);
		const afterResetAll = listAvatars(dataDir, repoRoot);
		expect(afterResetAll.avatars.claude?.source).toBe("builtin");
		expect(existsSync(fromClip.path)).toBe(false);
	});

	test("normalizes aliases and rejects traversal or invalid keys", () => {
		expect(normalizeAvatarKey("Antigravity")).toBe("agy");
		expect(normalizeAvatarKey("claude-code")).toBe("claude");
		expect(normalizeAvatarKey("you")).toBe("human");
		expect(() => normalizeAvatarKey("../escape")).toThrow();
		expect(() => normalizeAvatarKey("a/b")).toThrow();
		expect(() => normalizeAvatarKey("")).toThrow();
	});

	test("HTTP /api/avatars endpoints update HubSnapshot and exited-agent messages preserve harness metadata", async () => {
		const dataDir = makeTempDir("intercom-av-http-");
		const pluginDir = makeTempDir("intercom-av-plugin-");
		mkdirSync(join(pluginDir, "resources"), { recursive: true });
		writeFileSync(join(pluginDir, "resources", "agy.png"), TINY_PNG);

		const comp = startCompanionServer({
			dataDir,
			pluginDir,
			writeServerFile: false,
			orphanTimeoutMs: 0,
		});
		runningServers.push(comp);

		const base = `http://${comp.info.host}:${comp.info.port}`;
		const auth = { "x-intercom-token": comp.info.token };

		// 1) GET /api/avatars works without session header
		const r1 = await fetch(`${base}/api/avatars`, { headers: auth });
		expect(r1.status).toBe(200);
		const d1 = (await r1.json()) as { avatars: Record<string, { source: string }> };
		expect(d1.avatars.agy?.source).toBe("builtin");

		// 2) POST /api/avatars sets custom avatar and reflects in HubSnapshot
		const customSrc = join(makeTempDir("intercom-av-upload-"), "me.png");
		writeFileSync(customSrc, TINY_PNG);
		const r2 = await fetch(`${base}/api/avatars`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ key: "human", path: customSrc }),
		});
		expect(r2.status).toBe(200);
		const snap1 = comp.service.getHubSnapshot(null);
		expect(snap1.avatars?.human?.source).toBe("custom");
		expect(snap1.avatars?.agy?.source).toBe("builtin");

		// 3) Exited agent's historical message still carries from_command/from_program in HubSnapshot
		comp.db.syncWindowAgents("w1", [
			{ pane: 77, cwd: "/tmp", command: "tern acp agy", program: "tern", state: "idle", session: null },
		]);
		const thread = comp.db.ensureThread(undefined, "done", Date.now(), null);
		comp.db.createMessage({
			thread_id: thread.id,
			from_pane: 77,
			from_label: "worker",
			to_target: "human",
			kind: "fyi",
			body: "done",
		});
		comp.db.markPaneClosed(77);
		const snap2 = comp.service.getHubSnapshot(null);
		expect(snap2.agents.length).toBe(0);
		expect(snap2.messages[0]?.from_alive).toBe(false);
		expect(snap2.messages[0]?.from_command).toBe("tern acp agy");
		expect(snap2.messages[0]?.from_program).toBe("tern");

		// 4) POST /api/avatars/reset removes custom override
		const r3 = await fetch(`${base}/api/avatars/reset`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ key: "human" }),
		});
		expect(r3.status).toBe(200);
		const snap3 = comp.service.getHubSnapshot(null);
		expect(snap3.avatars?.human).toBeUndefined();
	});
});
