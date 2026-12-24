import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	resolveDataDir,
	resolveOmpExtensionsDir,
	resolveOmpMcpPath,
	resolveTernConfigDir,
	resolveTernPluginsDir,
	resolveTernSettingsPath,
	resolveTernStateDir,
} from "../../server/paths.ts";
import { LAUNCHER_MARKER, formatSetupReport, renderLauncherScript, runSetup, shellQuote } from "../../server/setup.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "tern-setup-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("cross-platform Tern paths", () => {
	test("resolves macOS, Linux XDG, Windows, TERN_CONFIG_DIR and legacy Linux data fallback", () => {
		expect(resolveTernConfigDir({}, "darwin", "/Users/alice")).toBe("/Users/alice/Library/Application Support/Tern");
		expect(resolveTernStateDir({}, "darwin", "/Users/alice")).toBe("/Users/alice/Library/Application Support/Tern");
		expect(resolveTernSettingsPath({}, "darwin", "/Users/alice")).toBe(
			"/Users/alice/Library/Application Support/Tern/settings.json",
		);

		expect(resolveTernConfigDir({}, "linux", "/home/alice")).toBe("/home/alice/.config/tern");
		expect(resolveTernStateDir({}, "linux", "/home/alice")).toBe("/home/alice/.local/state/tern");
		expect(resolveTernPluginsDir({ XDG_CONFIG_HOME: "/cfg" }, "linux", "/home/alice")).toBe("/cfg/tern/plugins");

		expect(resolveTernConfigDir({ APPDATA: "C:/Roaming" }, "win32", "C:/Users/a")).toBe("C:/Roaming/Tern");
		expect(resolveTernStateDir({ LOCALAPPDATA: "C:/Local" }, "win32", "C:/Users/a")).toBe("C:/Local/Tern");

		expect(resolveTernConfigDir({ TERN_CONFIG_DIR: "/custom/tern" }, "linux", "/home/alice")).toBe("/custom/tern");
		expect(resolveDataDir({ TERN_CONFIG_DIR: "/custom/tern" }, "linux", "/home/alice")).toBe(
			"/custom/tern/plugin-data/tern-intercom",
		);
		expect(resolveDataDir({ TERN_PLUGIN_DATA: "/from/plugin" }, "darwin", "/Users/alice")).toBe("/from/plugin");
		expect(resolveDataDir({ TERN_INTERCOM_DATA: "/explicit", TERN_PLUGIN_DATA: "/from/plugin" }, "darwin", "/Users/alice")).toBe(
			"/explicit",
		);
		expect(resolveOmpMcpPath({}, "/home/alice")).toBe("/home/alice/.omp/agent/mcp.json");
		expect(resolveOmpMcpPath({ OMP_AGENT_DIR: "/custom/omp" }, "/home/alice")).toBe("/custom/omp/mcp.json");
		expect(resolveOmpExtensionsDir({}, "/home/alice")).toBe("/home/alice/.omp/agent/extensions");
		expect(resolveOmpExtensionsDir({ OMP_AGENT_DIR: "/custom/omp" }, "/home/alice")).toBe("/custom/omp/extensions");

		// Legacy Linux ~/.local/share fallback when XDG_STATE_HOME data dir does not exist yet.
		const home = makeTempDir("tern-linux-");
		const legacy = join(home, ".local", "share", "tern", "plugin-data", "tern-intercom");
		mkdirSync(legacy, { recursive: true });
		expect(resolveDataDir({}, "linux", home)).toBe(legacy);
		const modern = join(home, ".local", "state", "tern", "plugin-data", "tern-intercom");
		mkdirSync(modern, { recursive: true });
		expect(resolveDataDir({}, "linux", home)).toBe(modern);
	});
});

describe("one-command setup engine", () => {
	function makeFakeEnv() {
		const root = makeTempDir("tern-env-");
		const home = join(root, "home");
		const pluginDir = join(root, "My Plugins", "tern-intercom");
		const ternConfig = join(home, "Library", "Application Support", "Tern");
		const binDir = join(home, ".local", "bin");
		const fakeBun = join(root, "bin", "bun");
		mkdirSync(join(pluginDir, "bin"), { recursive: true });
		mkdirSync(join(pluginDir, "omp-extension"), { recursive: true });
		mkdirSync(join(root, "bin"), { recursive: true });
		mkdirSync(ternConfig, { recursive: true });
		writeFileSync(join(pluginDir, "plugin.toml"), 'schema = 1\nid = "tern-intercom"\n');
		writeFileSync(join(pluginDir, "bin", "tern-intercom.ts"), "#!/usr/bin/env bun\n");
		writeFileSync(join(pluginDir, "omp-extension", "index.ts"), "export default function () {}\n");
		writeFileSync(fakeBun, "#!/bin/sh\nexit 0\n");
		chmodSync(fakeBun, 0o755);
		return { root, home, pluginDir, ternConfig, binDir, fakeBun };
	}

	test("renderLauncherScript safely quotes paths with spaces and includes managed marker", () => {
		const script = renderLauncherScript("/Users/a/Library/Application Support/Tern/plugins/tern-intercom/bin/tern-intercom.ts", "/opt/homebrew/bin/bun");
		expect(script).toContain(LAUNCHER_MARKER);
		expect(script).toContain(shellQuote("/Users/a/Library/Application Support/Tern/plugins/tern-intercom/bin/tern-intercom.ts"));
		expect(script).toContain('exec "$BUN_BIN"');
	});

	test("installs link, launcher, Tern agents.mcp, and omp mcp.json idempotently while preserving existing config", async () => {
		const { home, pluginDir, ternConfig, binDir, fakeBun } = makeFakeEnv();
		const settingsPath = join(ternConfig, "settings.json");
		const ompDir = join(home, ".omp", "agent");
		const ompMcpPath = join(ompDir, "mcp.json");
		mkdirSync(ompDir, { recursive: true });
		writeFileSync(
			settingsPath,
			JSON.stringify(
				{
					theme: "dark",
					agents: {
						auto_acp: true,
						mcp: [{ name: "existing-tool", enabled: true, transport: "stdio", command: "/bin/true", args: [] }],
					},
				},
				null,
				2,
			),
		);
		writeFileSync(
			ompMcpPath,
			JSON.stringify({ mcpServers: { other: { command: "/bin/true", args: [] } }, disabledServers: ["x"] }, null, 2),
		);

		const ran: string[][] = [];
		const runCmd = (argv: string[]) => {
			ran.push(argv);
			if (argv[1] === "plugin" && argv[2] === "link") {
				mkdirSync(join(ternConfig, "plugins"), { recursive: true });
				writeFileSync(join(ternConfig, "plugins", "tern-intercom.path"), `${argv[3]}\n`);
			}
			return { exitCode: 0, stdout: "ok", stderr: "" };
		};

		const report = await runSetup({
			pluginDir,
			link: true,
			binDir,
			bunPath: fakeBun,
			ternPath: "/usr/local/bin/tern",
			env: { PATH: `${binDir}:/usr/bin` },
			plat: "darwin",
			home,
			runCmd,
		});

		expect(report.ok).toBe(true);
		expect(report.steps.find((s) => s.step === "plugin")?.status).toBe("linked");
		expect(report.steps.find((s) => s.step === "launcher")?.status).toBe("installed");
		expect(report.steps.find((s) => s.step === "tern_mcp")?.status).toBe("configured");
		expect(report.steps.find((s) => s.step === "omp_mcp")?.status).toBe("configured");
		expect(report.steps.find((s) => s.step === "omp_extension")?.status).toBe("linked");
		const extLink = join(ompDir, "extensions", "tern-intercom");
		expect(lstatSync(extLink).isSymbolicLink()).toBe(true);
		expect(readlinkSync(extLink)).toBe(join(pluginDir, "omp-extension"));
		expect(report.notes).toEqual([]);
		expect(ran).toEqual([["/usr/local/bin/tern", "plugin", "link", pluginDir]]);

		const launcher = join(binDir, "tern-intercom");
		expect(existsSync(launcher)).toBe(true);
		expect(statSync(launcher).mode & 0o111).toBeGreaterThan(0);
		expect(readFileSync(launcher, "utf8")).toContain(shellQuote(join(pluginDir, "bin", "tern-intercom.ts")));

		const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
		expect(settings.theme).toBe("dark");
		expect(settings.agents.auto_acp).toBe(true);
		expect(settings.agents.mcp).toHaveLength(2);
		expect(settings.agents.mcp[1]).toEqual({
			name: "tern-intercom",
			enabled: true,
			transport: "stdio",
			command: launcher,
			args: ["mcp"],
		});

		const ompMcp = JSON.parse(readFileSync(ompMcpPath, "utf8"));
		expect(ompMcp.disabledServers).toEqual(["x"]);
		expect(ompMcp.mcpServers.other).toEqual({ command: "/bin/true", args: [] });
		expect(ompMcp.mcpServers["tern-intercom"]).toEqual({ command: launcher, args: ["mcp"] });

		// Idempotent re-run reports unchanged and reloads plugin without duplicating entries.
		const second = await runSetup({
			pluginDir,
			link: true,
			binDir,
			bunPath: fakeBun,
			ternPath: "/usr/local/bin/tern",
			env: { PATH: `${binDir}:/usr/bin` },
			plat: "darwin",
			home,
			runCmd,
		});
		expect(second.ok).toBe(true);
		expect(second.steps.every((s) => s.status === "unchanged")).toBe(true);
		expect(JSON.parse(readFileSync(settingsPath, "utf8")).agents.mcp).toHaveLength(2);

		// Doctor check passes when healthy.
		const check = await runSetup({
			mode: "check",
			pluginDir,
			binDir,
			bunPath: fakeBun,
			ternPath: "/usr/local/bin/tern",
			env: { PATH: `${binDir}:/usr/bin` },
			plat: "darwin",
			home,
			probeHealth: async () => false,
		});
		expect(check.ok).toBe(true);
		expect(check.steps.find((s) => s.step === "plugin")?.status).toBe("ok");
		expect(check.steps.find((s) => s.step === "tern_mcp")?.status).toBe("ok");
		expect(check.steps.find((s) => s.step === "omp_mcp")?.status).toBe("ok");
		expect(check.steps.find((s) => s.step === "omp_extension")?.status).toBe("ok");
		expect(formatSetupReport(check)).toContain("tern-intercom setup check");

		// Uninstall cleanly removes the managed omp extension symlink too.
		const uninstalled = await runSetup({
			mode: "uninstall",
			pluginDir,
			binDir,
			bunPath: fakeBun,
			ternPath: "/usr/local/bin/tern",
			env: { PATH: `${binDir}:/usr/bin` },
			plat: "darwin",
			home,
			runCmd,
		});
		expect(uninstalled.ok).toBe(true);
		expect(uninstalled.steps.find((s) => s.step === "omp_extension")?.status).toBe("removed");
		expect(existsSync(extLink)).toBe(false);
	});

	test("dry-run writes nothing, disabled entry is respected without --force, broken path auto-repairs, and uninstall cleans up", async () => {
		const { home, pluginDir, ternConfig, binDir, fakeBun } = makeFakeEnv();
		const settingsPath = join(ternConfig, "settings.json");
		const ran: string[][] = [];
		const runCmd = (argv: string[]) => {
			ran.push(argv);
			if (argv[1] === "plugin" && argv[2] === "unlink") {
				rmSync(join(ternConfig, "plugins", "tern-intercom.path"), { force: true });
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		};

		// Dry-run touches zero files and runs zero commands.
		const dry = await runSetup({
			pluginDir,
			link: true,
			binDir,
			bunPath: fakeBun,
			ternPath: "/usr/local/bin/tern",
			env: { PATH: "/usr/bin" },
			plat: "darwin",
			home,
			dryRun: true,
			runCmd,
		});
		expect(dry.ok).toBe(true);
		expect(dry.notes[0]).toContain("PATH");
		expect(ran).toEqual([]);
		expect(existsSync(join(binDir, "tern-intercom"))).toBe(false);
		expect(existsSync(settingsPath)).toBe(false);

		// Broken path in settings.json gets auto-repaired; disabled user entry is respected unless --force.
		writeFileSync(
			settingsPath,
			JSON.stringify({
				agents: {
					mcp: [{ name: "tern-intercom", enabled: true, transport: "stdio", command: "/nonexistent/old-bin", args: ["mcp"] }],
				},
			}),
		);
		const repaired = await runSetup({
			pluginDir,
			noPlugin: true,
			binDir,
			bunPath: fakeBun,
			env: { PATH: `${binDir}:/usr/bin` },
			plat: "darwin",
			home,
			runCmd,
		});
		expect(repaired.steps.find((s) => s.step === "tern_mcp")?.status).toBe("updated");
		expect(repaired.steps.find((s) => s.step === "omp_mcp")?.status).toBe("skipped");

		// User disables tern-intercom -> re-run respects enabled: false.
		const sData = JSON.parse(readFileSync(settingsPath, "utf8"));
		sData.agents.mcp[0].enabled = false;
		sData.agents.mcp[0].command = "/bin/sh";
		writeFileSync(settingsPath, JSON.stringify(sData, null, 2));
		const respected = await runSetup({
			pluginDir,
			noPlugin: true,
			binDir,
			bunPath: fakeBun,
			env: { PATH: `${binDir}:/usr/bin` },
			plat: "darwin",
			home,
			runCmd,
		});
		expect(respected.steps.find((s) => s.step === "tern_mcp")?.status).toBe("unchanged");
		expect(JSON.parse(readFileSync(settingsPath, "utf8")).agents.mcp[0].enabled).toBe(false);

		// Uninstall removes managed launcher, removes settings entry, and unlinks plugin.
		mkdirSync(join(ternConfig, "plugins"), { recursive: true });
		writeFileSync(join(ternConfig, "plugins", "tern-intercom.path"), `${pluginDir}\n`);
		const removed = await runSetup({
			mode: "uninstall",
			pluginDir,
			binDir,
			bunPath: fakeBun,
			ternPath: "/usr/local/bin/tern",
			env: { PATH: `${binDir}:/usr/bin` },
			plat: "darwin",
			home,
			runCmd,
		});
		expect(removed.ok).toBe(true);
		expect(removed.steps.find((s) => s.step === "launcher")?.status).toBe("removed");
		expect(removed.steps.find((s) => s.step === "tern_mcp")?.status).toBe("removed");
		expect(removed.steps.find((s) => s.step === "plugin")?.status).toBe("removed");
		expect(existsSync(join(binDir, "tern-intercom"))).toBe(false);
		expect(JSON.parse(readFileSync(settingsPath, "utf8")).agents.mcp).toEqual([]);
		expect(ran).toContainEqual(["/usr/local/bin/tern", "plugin", "unlink", "tern-intercom"]);
	});

	test("refuses to overwrite malformed settings.json", async () => {
		const { home, pluginDir, ternConfig, binDir, fakeBun } = makeFakeEnv();
		writeFileSync(join(ternConfig, "settings.json"), "{ invalid json");
		const report = await runSetup({
			pluginDir,
			noPlugin: true,
			noBin: true,
			bunPath: fakeBun,
			plat: "darwin",
			home,
		});
		expect(report.ok).toBe(false);
		expect(report.steps.find((s) => s.step === "tern_mcp")?.status).toBe("error");
		expect(readFileSync(join(ternConfig, "settings.json"), "utf8")).toBe("{ invalid json");
	});

	test("detects Tern-bundled omp before ~/.omp/agent exists, catches stale args[0], and upgrades managed bun entry to launcher", async () => {
		const { home, pluginDir, ternConfig, binDir, fakeBun } = makeFakeEnv();
		const settingsPath = join(ternConfig, "settings.json");

		// Simulate Tern's bundled omp without ~/.omp/agent created yet.
		mkdirSync(join(ternConfig, "omp", "bin"), { recursive: true });
		writeFileSync(join(ternConfig, "omp", "bin", "omp"), "#!/bin/sh\nexit 0\n");

		// Simulate window.luau's first-run auto-setup pointing to a deleted old plugin path with live bun.
		writeFileSync(
			settingsPath,
			JSON.stringify({
				agents: {
					mcp: [
						{
							name: "tern-intercom",
							enabled: true,
							transport: "stdio",
							command: fakeBun,
							args: ["/deleted/old-plugin/bin/tern-intercom.ts", "mcp"],
						},
					],
				},
			}),
		);

		const badCheck = await runSetup({
			mode: "check",
			pluginDir,
			binDir,
			bunPath: fakeBun,
			ternPath: null,
			env: { PATH: `${binDir}:/usr/bin` },
			plat: "darwin",
			home,
			probeHealth: async () => false,
		});
		expect(badCheck.ok).toBe(false);
		expect(badCheck.steps.find((s) => s.step === "tern_mcp")?.status).toBe("error");
		expect(badCheck.steps.find((s) => s.step === "tern_mcp")?.detail).toContain("entry script not found");
		expect(badCheck.steps.find((s) => s.step === "omp_mcp")?.status).toBe("missing");

		// Running setup repairs stale args[0], upgrades to launcher, and configures bundled omp + extension.
		const fixed = await runSetup({
			pluginDir,
			noPlugin: true,
			binDir,
			bunPath: fakeBun,
			ternPath: null,
			env: { PATH: `${binDir}:/usr/bin` },
			plat: "darwin",
			home,
		});
		expect(fixed.ok).toBe(true);
		expect(fixed.steps.find((s) => s.step === "tern_mcp")?.status).toBe("updated");
		expect(fixed.steps.find((s) => s.step === "omp_mcp")?.status).toBe("configured");
		expect(fixed.steps.find((s) => s.step === "omp_extension")?.status).toBe("linked");

		const launcher = join(binDir, "tern-intercom");
		expect(JSON.parse(readFileSync(settingsPath, "utf8")).agents.mcp[0]).toEqual({
			name: "tern-intercom",
			enabled: true,
			transport: "stdio",
			command: launcher,
			args: ["mcp"],
		});

		// Even a live window-auto-configured raw bun entry is upgraded to the managed launcher.
		writeFileSync(
			settingsPath,
			JSON.stringify({
				agents: {
					mcp: [
						{
							name: "tern-intercom",
							enabled: true,
							transport: "stdio",
							command: fakeBun,
							args: [join(pluginDir, "bin", "tern-intercom.ts"), "mcp"],
						},
					],
				},
			}),
		);
		const upgraded = await runSetup({
			pluginDir,
			noPlugin: true,
			binDir,
			bunPath: fakeBun,
			ternPath: null,
			env: { PATH: `${binDir}:/usr/bin` },
			plat: "darwin",
			home,
		});
		expect(upgraded.steps.find((s) => s.step === "tern_mcp")?.status).toBe("updated");
		expect(JSON.parse(readFileSync(settingsPath, "utf8")).agents.mcp[0].command).toBe(launcher);
	});
});
