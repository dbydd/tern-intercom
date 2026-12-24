import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	PLUGIN_ID,
	readServerJson,
	resolveDataDir,
	resolveOmpAgentDir,
	resolveOmpExtensionsDir,
	resolveOmpMcpPath,
	resolveTernConfigDir,
	resolveTernPluginsDir,
	resolveTernSettingsPath,
	resolveTernStateDir,
} from "./paths.ts";

export const LAUNCHER_MARKER = "# Managed by tern-intercom setup";

export type StepStatus =
	| "installed"
	| "linked"
	| "configured"
	| "updated"
	| "removed"
	| "unchanged"
	| "skipped"
	| "ok"
	| "warn"
	| "missing"
	| "error";

export interface SetupStepResult {
	step: string;
	status: StepStatus;
	path?: string;
	detail?: string;
}

export interface SetupReport {
	mode: "install" | "check" | "uninstall";
	ok: boolean;
	dry_run: boolean;
	plugin_dir: string;
	steps: SetupStepResult[];
	notes: string[];
}

export interface CommandRunResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export type CommandRunner = (argv: string[]) => CommandRunResult;

export interface SetupOptions {
	mode?: "install" | "check" | "uninstall";
	pluginDir: string;
	link?: boolean;
	noPlugin?: boolean;
	noBin?: boolean;
	binDir?: string;
	noTernMcp?: boolean;
	omp?: "auto" | "enable" | "disable";
	force?: boolean;
	dryRun?: boolean;
	bunPath?: string;
	ternPath?: string | null;
	env?: Record<string, string | undefined>;
	plat?: string;
	home?: string;
	runCmd?: CommandRunner;
	probeHealth?: (host: string, port: number) => Promise<boolean>;
}

function defaultRunCmd(argv: string[]): CommandRunResult {
	const proc = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
	return {
		exitCode: proc.exitCode,
		stdout: new TextDecoder().decode(proc.stdout).trim(),
		stderr: new TextDecoder().decode(proc.stderr).trim(),
	};
}

async function defaultProbeHealth(host: string, port: number): Promise<boolean> {
	try {
		const res = await fetch(`http://${host}:${port}/healthz`, { signal: AbortSignal.timeout(1_200) });
		return res.ok;
	} catch {
		return false;
	}
}

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

export function renderLauncherScript(entryPath: string, bunPath: string): string {
	return [
		"#!/bin/sh",
		LAUNCHER_MARKER,
		'BUN_BIN="${TERN_INTERCOM_BUN:-}"',
		'if [ -z "$BUN_BIN" ] || [ ! -x "$BUN_BIN" ]; then',
		`  for candidate in ${shellQuote(bunPath)} "\${BUN_INSTALL:+\$BUN_INSTALL/bin/bun}" "$HOME/.bun/bin/bun" "$HOME/.local/bin/bun" "$HOME/.mise/shims/bun" "$HOME/.asdf/shims/bun" "/opt/homebrew/bin/bun" "/usr/local/bin/bun" "/home/linuxbrew/.linuxbrew/bin/bun" "/usr/bin/bun"; do`,
		'    if [ -n "$candidate" ] && [ -x "$candidate" ]; then',
		'      BUN_BIN="$candidate"',
		"      break",
		"    fi",
		"  done",
		"fi",
		'if [ -z "$BUN_BIN" ]; then',
		'  BUN_BIN="$(command -v bun 2>/dev/null || true)"',
		"fi",
		'if [ -z "$BUN_BIN" ]; then',
		'  echo "tern-intercom: bun not found in PATH or standard locations (install from https://bun.sh or set TERN_INTERCOM_BUN)" >&2',
		"  exit 127",
		"fi",
		`exec "$BUN_BIN" ${shellQuote(entryPath)} "$@"`,
		"",
	].join("\n");
}

function writeFileAtomic(targetPath: string, content: string, mode?: number): void {
	mkdirSync(dirname(targetPath), { recursive: true });
	const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, content, mode !== undefined ? { mode } : undefined);
	if (mode !== undefined) {
		try {
			chmodSync(tmp, mode);
		} catch {
			// Best effort on platforms that ignore chmod.
		}
	}
	renameSync(tmp, targetPath);
}

function readJsonObject(path: string): { exists: boolean; data: Record<string, unknown> } {
	if (!existsSync(path)) return { exists: false, data: {} };
	const raw = readFileSync(path, "utf8").trim();
	if (!raw) return { exists: true, data: {} };
	const parsed: unknown = JSON.parse(raw);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`${path} must contain a JSON object`);
	}
	return { exists: true, data: parsed as Record<string, unknown> };
}

function whichInPath(name: string, pathEnv: string | undefined, plat: string): string | null {
	if (!pathEnv) return null;
	const sep = plat === "win32" ? ";" : ":";
	const exts = plat === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
	for (const part of pathEnv.split(sep)) {
		const dir = part.trim();
		if (!dir) continue;
		for (const ext of exts) {
			const candidate = join(dir, name + ext);
			if (existsSync(candidate)) return candidate;
		}
	}
	return null;
}

function commandExistsOnDisk(command: unknown, env: Record<string, string | undefined>, plat: string): boolean {
	if (typeof command !== "string" || !command.trim()) return false;
	const trimmed = command.trim();
	if (trimmed.includes("/") || trimmed.includes("\\")) {
		return existsSync(trimmed);
	}
	if (env.PATH !== undefined) {
		return whichInPath(trimmed, env.PATH, plat) !== null;
	}
	return Bun.which(trimmed) !== null;
}

function mcpScriptTargetMissing(entry: Record<string, unknown>): string | null {
	if (!Array.isArray(entry.args) || entry.args.length === 0) return null;
	const first = entry.args[0];
	if (typeof first !== "string" || !first.trim()) return null;
	const trimmed = first.trim();
	if ((trimmed.includes("/") || trimmed.includes("\\")) && /\.(?:[cm]?[jt]s)$/i.test(trimmed)) {
		return existsSync(trimmed) ? null : trimmed;
	}
	return null;
}

function isManagedMcpEntry(entry: Record<string, unknown>): boolean {
	const cmd = typeof entry.command === "string" ? entry.command.trim() : "";
	if (!cmd) return false;
	if ((cmd.includes("/") || cmd.includes("\\")) && existsSync(cmd)) {
		try {
			const text = readFileSync(cmd, "utf8");
			if (text.includes(LAUNCHER_MARKER)) return true;
		} catch {
			// Ignore non-text or unreadable binaries.
		}
	}
	if (
		(cmd === "bun" || /[/\\]bun(?:\.exe)?$/i.test(cmd)) &&
		Array.isArray(entry.args) &&
		entry.args.length === 2 &&
		typeof entry.args[0] === "string" &&
		/[/\\]bin[/\\]tern-intercom\.ts$/i.test(entry.args[0]) &&
		entry.args[1] === "mcp"
	) {
		return true;
	}
	return false;
}

function sameStringArray(a: unknown, b: string[]): boolean {
	return Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function detectBunPath(
	env: Record<string, string | undefined>,
	plat: string,
	home: string,
	explicit?: string,
): string {
	if (explicit?.trim()) return explicit.trim();
	const bunInstall = env.BUN_INSTALL?.trim();
	const candidates = [
		env.TERN_INTERCOM_BUN?.trim(),
		bunInstall ? join(bunInstall, "bin", "bun") : undefined,
		whichInPath("bun", env.PATH, plat) ?? undefined,
		join(home, ".bun", "bin", "bun"),
		join(home, ".local", "bin", "bun"),
		join(home, ".mise", "shims", "bun"),
		join(home, ".asdf", "shims", "bun"),
		"/opt/homebrew/bin/bun",
		"/usr/local/bin/bun",
		"/home/linuxbrew/.linuxbrew/bin/bun",
		"/usr/bin/bun",
		process.execPath,
	];
	for (const candidate of candidates) {
		if (candidate && existsSync(candidate)) return candidate;
	}
	return "bun";
}

function detectTernPath(env: Record<string, string | undefined>, plat: string, home: string): string | null {
	const fromPath = whichInPath("tern", env.PATH, plat);
	if (fromPath) return fromPath;
	const candidates = [
		...(plat === "darwin"
			? [
					"/Applications/Tern.app/Contents/MacOS/tern",
					join(home, "Applications", "Tern.app", "Contents", "MacOS", "tern"),
				]
			: []),
		"/opt/homebrew/bin/tern",
		"/usr/local/bin/tern",
		join(home, ".local", "bin", "tern"),
		"/usr/bin/tern",
	];
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

function detectOmpInstalled(
	env: Record<string, string | undefined>,
	plat: string,
	home: string,
	ompAgentDir: string,
): boolean {
	if (existsSync(ompAgentDir)) return true;
	const binName = plat === "win32" ? "omp.exe" : "omp";
	if (existsSync(join(resolveTernStateDir(env, plat, home), "omp", "bin", binName))) return true;
	if (existsSync(join(resolveTernConfigDir(env, plat, home), "omp", "bin", binName))) return true;
	if (whichInPath("omp", env.PATH, plat) !== null) return true;
	return false;
}

function resolveInstalledEntry(pluginDir: string, pluginsDir: string, pluginStep: SetupStepResult): string {
	const copyEntry = join(pluginsDir, PLUGIN_ID, "bin", "tern-intercom.ts");
	if (pluginStep.status === "installed" && existsSync(copyEntry)) {
		return copyEntry;
	}
	if (pluginStep.status === "unchanged" && pluginStep.path && resolve(pluginStep.path) === resolve(join(pluginsDir, PLUGIN_ID)) && existsSync(copyEntry)) {
		return copyEntry;
	}
	return join(pluginDir, "bin", "tern-intercom.ts");
}

function isDirInPath(dir: string, pathEnv: string | undefined): boolean {
	if (!pathEnv) return false;
	const norm = resolve(dir);
	return pathEnv.split(":").some((part) => part.trim() && resolve(part.trim()) === norm);
}

export async function runSetup(opts: SetupOptions): Promise<SetupReport> {
	const mode = opts.mode ?? "install";
	const env = opts.env ?? process.env;
	const plat = opts.plat ?? platform();
	const home = opts.home ?? homedir();
	const pluginDir = resolve(opts.pluginDir);
	const pluginsDir = resolveTernPluginsDir(env, plat, home);
	const settingsPath = resolveTernSettingsPath(env, plat, home);
	const ompAgentDir = resolveOmpAgentDir(env, home);
	const ompMcpPath = resolveOmpMcpPath(env, home);
	const ompExtensionsDir = resolveOmpExtensionsDir(env, home);
	const ompExtensionPath = join(ompExtensionsDir, PLUGIN_ID);
	const dataDir = resolveDataDir(env, plat, home);
	const binDir = resolve(opts.binDir?.trim() || join(home, ".local", "bin"));
	const launcherPath = join(binDir, PLUGIN_ID);
	const bunPath = detectBunPath(env, plat, home, opts.bunPath);
	const ternPath = opts.ternPath !== undefined ? opts.ternPath : detectTernPath(env, plat, home);
	const ompDetected = detectOmpInstalled(env, plat, home, ompAgentDir);
	const runCmd = opts.runCmd ?? defaultRunCmd;
	const probeHealth = opts.probeHealth ?? defaultProbeHealth;
	const dryRun = opts.dryRun === true;
	const force = opts.force === true;

	const steps: SetupStepResult[] = [];
	const notes: string[] = [];

	const linkFile = join(pluginsDir, `${PLUGIN_ID}.path`);
	const copyDir = join(pluginsDir, PLUGIN_ID);
	const linkedTarget = existsSync(linkFile) ? readFileSync(linkFile, "utf8").trim() : null;
	const installedCopyExists = existsSync(join(copyDir, "plugin.toml"));

	if (mode === "check") {
		steps.push({
			step: "bun",
			status: commandExistsOnDisk(bunPath, env, plat) ? "ok" : "missing",
			path: bunPath,
		});

		if (linkedTarget) {
			const valid = existsSync(join(linkedTarget, "plugin.toml"));
			steps.push({
				step: "plugin",
				status: valid ? "ok" : "error",
				path: linkedTarget,
				detail: valid ? "linked" : "broken .path link target",
			});
		} else if (installedCopyExists) {
			steps.push({ step: "plugin", status: "ok", path: copyDir, detail: "installed" });
		} else {
			steps.push({
				step: "plugin",
				status: "missing",
				path: pluginsDir,
				detail: "not installed in Tern plugins dir",
			});
		}

		const server = readServerJson(dataDir);
		if (server && (await probeHealth(server.host, server.port))) {
			steps.push({
				step: "companion",
				status: "ok",
				path: dataDir,
				detail: `running on ${server.host}:${server.port} (pid ${server.pid})`,
			});
		} else {
			steps.push({
				step: "companion",
				status: "warn",
				path: dataDir,
				detail: "not currently running (starts automatically when Tern is open)",
			});
		}

		if (existsSync(launcherPath)) {
			const onPath = isDirInPath(binDir, env.PATH);
			steps.push({
				step: "launcher",
				status: onPath ? "ok" : "warn",
				path: launcherPath,
				detail: onPath ? "executable and on PATH" : `installed, but ${binDir} is not in PATH`,
			});
		} else {
			steps.push({ step: "launcher", status: "missing", path: launcherPath, detail: "not installed" });
		}

		try {
			const { exists, data } = readJsonObject(settingsPath);
			const agents = data.agents && typeof data.agents === "object" ? (data.agents as Record<string, unknown>) : null;
			const mcpList = Array.isArray(agents?.mcp) ? (agents.mcp as Array<Record<string, unknown>>) : [];
			const found = mcpList.find((item) => item && typeof item === "object" && item.name === PLUGIN_ID);
			if (!exists || !found) {
				steps.push({ step: "tern_mcp", status: "missing", path: settingsPath, detail: "no tern-intercom entry in agents.mcp" });
			} else if (found.enabled === false) {
				steps.push({ step: "tern_mcp", status: "warn", path: settingsPath, detail: "configured but disabled (enabled: false)" });
			} else if (!commandExistsOnDisk(found.command, env, plat)) {
				steps.push({
					step: "tern_mcp",
					status: "error",
					path: settingsPath,
					detail: `command not found: ${String(found.command ?? "")}`,
				});
			} else if (mcpScriptTargetMissing(found)) {
				steps.push({
					step: "tern_mcp",
					status: "error",
					path: settingsPath,
					detail: `entry script not found: ${mcpScriptTargetMissing(found)}`,
				});
			} else {
				steps.push({ step: "tern_mcp", status: "ok", path: settingsPath, detail: String(found.command) });
			}
		} catch (err) {
			steps.push({
				step: "tern_mcp",
				status: "error",
				path: settingsPath,
				detail: err instanceof Error ? err.message : String(err),
			});
		}

		if (!ompDetected) {
			steps.push({ step: "omp_mcp", status: "skipped", path: ompMcpPath, detail: "omp not detected" });
			steps.push({ step: "omp_extension", status: "skipped", path: ompExtensionPath, detail: "omp not detected" });
		} else {
			try {
				const { data } = readJsonObject(ompMcpPath);
				const servers =
					data.mcpServers && typeof data.mcpServers === "object"
						? (data.mcpServers as Record<string, Record<string, unknown>>)
						: {};
				const found = servers[PLUGIN_ID];
				if (!found) {
					steps.push({ step: "omp_mcp", status: "missing", path: ompMcpPath, detail: "no tern-intercom entry in mcpServers" });
				} else if (!commandExistsOnDisk(found.command, env, plat)) {
					steps.push({
						step: "omp_mcp",
						status: "error",
						path: ompMcpPath,
						detail: `command not found: ${String(found.command ?? "")}`,
					});
				} else if (mcpScriptTargetMissing(found)) {
					steps.push({
						step: "omp_mcp",
						status: "error",
						path: ompMcpPath,
						detail: `entry script not found: ${mcpScriptTargetMissing(found)}`,
					});
				} else {
					steps.push({ step: "omp_mcp", status: "ok", path: ompMcpPath, detail: String(found.command) });
				}
			} catch (err) {
				steps.push({
					step: "omp_mcp",
					status: "error",
					path: ompMcpPath,
					detail: err instanceof Error ? err.message : String(err),
				});
			}

			try {
				let stat = null;
				try {
					stat = lstatSync(ompExtensionPath);
				} catch {
					stat = null;
				}
				if (!stat) {
					steps.push({
						step: "omp_extension",
						status: "missing",
						path: ompExtensionPath,
						detail: "direct push extension not installed (falls back to Tern agents.ask)",
					});
				} else if (!existsSync(join(ompExtensionPath, "index.ts"))) {
					steps.push({
						step: "omp_extension",
						status: "error",
						path: ompExtensionPath,
						detail: stat.isSymbolicLink() ? "broken symlink target (missing index.ts)" : "missing index.ts",
					});
				} else {
					steps.push({
						step: "omp_extension",
						status: "ok",
						path: ompExtensionPath,
						detail: stat.isSymbolicLink() ? `linked -> ${readlinkSync(ompExtensionPath)}` : "installed",
					});
				}
			} catch (err) {
				steps.push({
					step: "omp_extension",
					status: "error",
					path: ompExtensionPath,
					detail: err instanceof Error ? err.message : String(err),
				});
			}
		}

		const criticalFailed = steps.some(
			(s) => ["bun", "plugin", "tern_mcp"].includes(s.step) && (s.status === "missing" || s.status === "error"),
		);
		return { mode, ok: !criticalFailed, dry_run: dryRun, plugin_dir: pluginDir, steps, notes };
	}

	if (mode === "uninstall") {
		// 1. Launcher
		if (!opts.noBin) {
			if (!existsSync(launcherPath)) {
				steps.push({ step: "launcher", status: "unchanged", path: launcherPath, detail: "not present" });
			} else {
				const content = readFileSync(launcherPath, "utf8");
				if (!force && !content.includes(LAUNCHER_MARKER)) {
					steps.push({
						step: "launcher",
						status: "skipped",
						path: launcherPath,
						detail: "not managed by tern-intercom setup (pass --force to remove)",
					});
				} else {
					if (!dryRun) rmSync(launcherPath, { force: true });
					steps.push({ step: "launcher", status: "removed", path: launcherPath });
				}
			}
		} else {
			steps.push({ step: "launcher", status: "skipped", path: launcherPath });
		}

		// 2. Tern settings.json
		if (!opts.noTernMcp) {
			try {
				const { exists, data } = readJsonObject(settingsPath);
				const agents =
					data.agents && typeof data.agents === "object" && !Array.isArray(data.agents)
						? (data.agents as Record<string, unknown>)
						: null;
				const mcpList = Array.isArray(agents?.mcp) ? (agents.mcp as Array<Record<string, unknown>>) : null;
				const next = mcpList?.filter((item) => !(item && typeof item === "object" && item.name === PLUGIN_ID));
				if (!exists || !mcpList || !next || next.length === mcpList.length) {
					steps.push({ step: "tern_mcp", status: "unchanged", path: settingsPath, detail: "not configured" });
				} else {
					if (!dryRun) {
						agents!.mcp = next;
						writeFileAtomic(settingsPath, `${JSON.stringify(data, null, 2)}\n`);
					}
					steps.push({ step: "tern_mcp", status: "removed", path: settingsPath });
				}
			} catch (err) {
				steps.push({
					step: "tern_mcp",
					status: "error",
					path: settingsPath,
					detail: err instanceof Error ? err.message : String(err),
				});
			}
		} else {
			steps.push({ step: "tern_mcp", status: "skipped", path: settingsPath });
		}

		// 3. omp mcp.json
		if (opts.omp !== "disable") {
			try {
				const { exists, data } = readJsonObject(ompMcpPath);
				const servers =
					data.mcpServers && typeof data.mcpServers === "object" && !Array.isArray(data.mcpServers)
						? (data.mcpServers as Record<string, unknown>)
						: null;
				if (!exists || !servers || !(PLUGIN_ID in servers)) {
					steps.push({ step: "omp_mcp", status: "unchanged", path: ompMcpPath, detail: "not configured" });
				} else {
					if (!dryRun) {
						delete servers[PLUGIN_ID];
						writeFileAtomic(ompMcpPath, `${JSON.stringify(data, null, 2)}\n`);
					}
					steps.push({ step: "omp_mcp", status: "removed", path: ompMcpPath });
				}
			} catch (err) {
				steps.push({
					step: "omp_mcp",
					status: "error",
					path: ompMcpPath,
					detail: err instanceof Error ? err.message : String(err),
				});
			}

			// 3b. omp extension symlink (~/.omp/agent/extensions/tern-intercom)
			try {
				let stat = null;
				try {
					stat = lstatSync(ompExtensionPath);
				} catch {
					stat = null;
				}
				if (!stat) {
					steps.push({ step: "omp_extension", status: "unchanged", path: ompExtensionPath, detail: "not present" });
				} else if (!stat.isSymbolicLink() && !force) {
					steps.push({
						step: "omp_extension",
						status: "skipped",
						path: ompExtensionPath,
						detail: "not a managed symlink (pass --force to remove)",
					});
				} else {
					if (!dryRun) rmSync(ompExtensionPath, { recursive: true, force: true });
					steps.push({ step: "omp_extension", status: "removed", path: ompExtensionPath });
				}
			} catch (err) {
				steps.push({
					step: "omp_extension",
					status: "error",
					path: ompExtensionPath,
					detail: err instanceof Error ? err.message : String(err),
				});
			}
		} else {
			steps.push({ step: "omp_mcp", status: "skipped", path: ompMcpPath });
			steps.push({ step: "omp_extension", status: "skipped", path: ompExtensionPath });
		}

		// 4. Tern plugin
		if (!opts.noPlugin) {
			if (!linkedTarget && !installedCopyExists) {
				steps.push({ step: "plugin", status: "unchanged", path: pluginsDir, detail: "not installed" });
			} else if (!ternPath) {
				steps.push({
					step: "plugin",
					status: "warn",
					path: pluginsDir,
					detail: "tern CLI not found; remove plugin manually via `tern plugin remove tern-intercom`",
				});
			} else {
				const verb = linkedTarget ? "unlink" : "remove";
				if (dryRun) {
					steps.push({ step: "plugin", status: "removed", path: linkedTarget ?? copyDir, detail: `would run tern plugin ${verb}` });
				} else {
					const res = runCmd([ternPath, "plugin", verb, PLUGIN_ID]);
					if (res.exitCode === 0) {
						steps.push({ step: "plugin", status: "removed", path: linkedTarget ?? copyDir, detail: verb });
					} else {
						steps.push({
							step: "plugin",
							status: "error",
							path: linkedTarget ?? copyDir,
							detail: res.stderr || res.stdout || `tern plugin ${verb} failed`,
						});
					}
				}
			}
		} else {
			steps.push({ step: "plugin", status: "skipped", path: pluginsDir });
		}

		return {
			mode,
			ok: !steps.some((s) => s.status === "error"),
			dry_run: dryRun,
			plugin_dir: pluginDir,
			steps,
			notes,
		};
	}

	// ---- Install / Configure mode ----

	// 1. Tern Plugin
	let pluginStep: SetupStepResult;
	if (opts.noPlugin) {
		pluginStep = { step: "plugin", status: "skipped", path: pluginDir };
	} else if (!existsSync(join(pluginDir, "plugin.toml"))) {
		pluginStep = {
			step: "plugin",
			status: "error",
			path: pluginDir,
			detail: "plugin.toml not found in source directory",
		};
	} else if (linkedTarget && resolve(linkedTarget) === pluginDir) {
		if (!dryRun && ternPath) runCmd([ternPath, "plugin", "reload", PLUGIN_ID]);
		pluginStep = { step: "plugin", status: "unchanged", path: pluginDir, detail: "already linked" };
	} else if (resolve(copyDir) === pluginDir && installedCopyExists) {
		if (!dryRun && ternPath) runCmd([ternPath, "plugin", "reload", PLUGIN_ID]);
		pluginStep = { step: "plugin", status: "unchanged", path: copyDir, detail: "already installed" };
	} else if (!ternPath) {
		pluginStep = {
			step: "plugin",
			status: "warn",
			path: pluginsDir,
			detail: "tern CLI not found in PATH; install plugin manually with `tern plugin install` or `tern plugin link`",
		};
	} else if (opts.link) {
		if (dryRun) {
			pluginStep = { step: "plugin", status: "linked", path: pluginDir, detail: "would run tern plugin link" };
		} else {
			const res = runCmd([ternPath, "plugin", "link", pluginDir]);
			if (res.exitCode === 0) {
				pluginStep = { step: "plugin", status: "linked", path: pluginDir };
			} else {
				pluginStep = {
					step: "plugin",
					status: "error",
					path: pluginDir,
					detail: res.stderr || res.stdout || "tern plugin link failed",
				};
			}
		}
	} else if (linkedTarget && !force) {
		pluginStep = {
			step: "plugin",
			status: "warn",
			path: linkedTarget,
			detail: `already linked to ${linkedTarget} (pass --link or --force to change)`,
		};
	} else if (dryRun) {
		pluginStep = { step: "plugin", status: "installed", path: copyDir, detail: "would run tern plugin install --force" };
	} else {
		const res = runCmd([ternPath, "plugin", "install", pluginDir, "--force"]);
		if (res.exitCode === 0) {
			pluginStep = { step: "plugin", status: "installed", path: copyDir };
		} else {
			pluginStep = {
				step: "plugin",
				status: "error",
				path: copyDir,
				detail: res.stderr || res.stdout || "tern plugin install failed",
			};
		}
	}
	steps.push(pluginStep);

	// 2. CLI / MCP Launcher (~/.local/bin/tern-intercom)
	const resolvedEntry = resolveInstalledEntry(pluginDir, pluginsDir, pluginStep);
	let mcpCommand = bunPath;
	let mcpArgs = [resolvedEntry, "mcp"];

	if (opts.noBin) {
		steps.push({ step: "launcher", status: "skipped", path: launcherPath });
	} else {
		const desiredScript = renderLauncherScript(resolvedEntry, bunPath);
		const alreadyExists = existsSync(launcherPath);
		const currentScript = alreadyExists ? readFileSync(launcherPath, "utf8") : null;
		if (currentScript === desiredScript) {
			steps.push({ step: "launcher", status: "unchanged", path: launcherPath });
		} else if (alreadyExists && !force && !currentScript?.includes(LAUNCHER_MARKER)) {
			steps.push({
				step: "launcher",
				status: "unchanged",
				path: launcherPath,
				detail: "existing custom launcher preserved (pass --force to replace)",
			});
		} else {
			if (!dryRun) {
				writeFileAtomic(launcherPath, desiredScript, 0o755);
			}
			steps.push({
				step: "launcher",
				status: alreadyExists ? "updated" : "installed",
				path: launcherPath,
			});
		}
		mcpCommand = launcherPath;
		mcpArgs = ["mcp"];
		if (!isDirInPath(binDir, env.PATH)) {
			notes.push(`Add ${binDir} to your PATH to run \`tern-intercom\` directly in your shell.`);
		}
	}

	// 3. Tern settings.json -> agents.mcp
	if (opts.noTernMcp) {
		steps.push({ step: "tern_mcp", status: "skipped", path: settingsPath });
	} else {
		try {
			const { data } = readJsonObject(settingsPath);
			const agents =
				data.agents && typeof data.agents === "object" && !Array.isArray(data.agents)
					? ({ ...(data.agents as Record<string, unknown>) })
					: {};
			const currentList = Array.isArray(agents.mcp) ? [...(agents.mcp as Array<Record<string, unknown>>)] : [];
			const idx = currentList.findIndex((item) => item && typeof item === "object" && item.name === PLUGIN_ID);
			const desiredEntry = {
				name: PLUGIN_ID,
				enabled: true,
				transport: "stdio",
				command: mcpCommand,
				args: mcpArgs,
			};

			if (idx === -1) {
				currentList.push(desiredEntry);
				if (!dryRun) {
					agents.mcp = currentList;
					data.agents = agents;
					writeFileAtomic(settingsPath, `${JSON.stringify(data, null, 2)}\n`);
				}
				steps.push({ step: "tern_mcp", status: "configured", path: settingsPath, detail: mcpCommand });
			} else {
				const existing = currentList[idx]!;
				const same =
					existing.command === desiredEntry.command &&
					sameStringArray(existing.args, desiredEntry.args) &&
					(existing.transport === undefined || existing.transport === "stdio");
				if (same) {
					steps.push({
						step: "tern_mcp",
						status: "unchanged",
						path: settingsPath,
						detail: existing.enabled === false ? "disabled by user" : mcpCommand,
					});
				} else if (existing.enabled === false && !force) {
					steps.push({
						step: "tern_mcp",
						status: "unchanged",
						path: settingsPath,
						detail: "disabled by user (pass --force to overwrite)",
					});
				} else if (
					!force &&
					commandExistsOnDisk(existing.command, env, plat) &&
					!mcpScriptTargetMissing(existing) &&
					!isManagedMcpEntry(existing)
				) {
					steps.push({
						step: "tern_mcp",
						status: "unchanged",
						path: settingsPath,
						detail: `kept existing command: ${String(existing.command)}`,
					});
				} else {
					currentList[idx] = {
						...existing,
						...desiredEntry,
						enabled: force ? true : existing.enabled !== false,
					};
					if (!dryRun) {
						agents.mcp = currentList;
						data.agents = agents;
						writeFileAtomic(settingsPath, `${JSON.stringify(data, null, 2)}\n`);
					}
					steps.push({ step: "tern_mcp", status: "updated", path: settingsPath, detail: mcpCommand });
				}
			}
		} catch (err) {
			steps.push({
				step: "tern_mcp",
				status: "error",
				path: settingsPath,
				detail: err instanceof Error ? err.message : String(err),
			});
		}
	}

	// 4. omp ~/.omp/agent/mcp.json -> mcpServers["tern-intercom"]
	// 5. omp direct-push extension (~/.omp/agent/extensions/tern-intercom)
	const ompMode = opts.omp ?? "auto";
	if (ompMode === "disable" || (ompMode === "auto" && !ompDetected)) {
		const skipDetail = ompMode === "disable" ? "disabled by flag" : "omp not detected (pass --omp to create)";
		steps.push({ step: "omp_mcp", status: "skipped", path: ompMcpPath, detail: skipDetail });
		steps.push({ step: "omp_extension", status: "skipped", path: ompExtensionPath, detail: skipDetail });
	} else {
		try {
			const { data } = readJsonObject(ompMcpPath);
			const servers =
				data.mcpServers && typeof data.mcpServers === "object" && !Array.isArray(data.mcpServers)
					? ({ ...(data.mcpServers as Record<string, Record<string, unknown>>) })
					: {};
			const existing = servers[PLUGIN_ID];
			const desiredEntry = { command: mcpCommand, args: mcpArgs };

			if (!existing) {
				servers[PLUGIN_ID] = desiredEntry;
				if (!dryRun) {
					data.mcpServers = servers;
					writeFileAtomic(ompMcpPath, `${JSON.stringify(data, null, 2)}\n`);
				}
				steps.push({ step: "omp_mcp", status: "configured", path: ompMcpPath, detail: mcpCommand });
			} else if (existing.command === desiredEntry.command && sameStringArray(existing.args, desiredEntry.args)) {
				steps.push({ step: "omp_mcp", status: "unchanged", path: ompMcpPath, detail: mcpCommand });
			} else if (
				!force &&
				commandExistsOnDisk(existing.command, env, plat) &&
				!mcpScriptTargetMissing(existing) &&
				!isManagedMcpEntry(existing)
			) {
				steps.push({
					step: "omp_mcp",
					status: "unchanged",
					path: ompMcpPath,
					detail: `kept existing command: ${String(existing.command)}`,
				});
			} else {
				servers[PLUGIN_ID] = { ...existing, ...desiredEntry };
				if (!dryRun) {
					data.mcpServers = servers;
					writeFileAtomic(ompMcpPath, `${JSON.stringify(data, null, 2)}\n`);
				}
				steps.push({ step: "omp_mcp", status: "updated", path: ompMcpPath, detail: mcpCommand });
			}
		} catch (err) {
			steps.push({
				step: "omp_mcp",
				status: "error",
				path: ompMcpPath,
				detail: err instanceof Error ? err.message : String(err),
			});
		}

		const extSourceDir = join(dirname(dirname(resolvedEntry)), "omp-extension");
		if (!existsSync(join(extSourceDir, "index.ts"))) {
			steps.push({
				step: "omp_extension",
				status: "skipped",
				path: ompExtensionPath,
				detail: "omp-extension/index.ts not found in plugin directory",
			});
		} else {
			try {
				let stat = null;
				try {
					stat = lstatSync(ompExtensionPath);
				} catch {
					stat = null;
				}
				if (stat && stat.isSymbolicLink()) {
					const currentTarget = resolve(dirname(ompExtensionPath), readlinkSync(ompExtensionPath));
					if (currentTarget === resolve(extSourceDir)) {
						steps.push({ step: "omp_extension", status: "unchanged", path: ompExtensionPath, detail: extSourceDir });
					} else {
						if (!dryRun) {
							rmSync(ompExtensionPath, { recursive: true, force: true });
							symlinkSync(extSourceDir, ompExtensionPath, "dir");
						}
						steps.push({ step: "omp_extension", status: "updated", path: ompExtensionPath, detail: extSourceDir });
					}
				} else if (stat && !force) {
					steps.push({
						step: "omp_extension",
						status: "unchanged",
						path: ompExtensionPath,
						detail: "existing custom extension preserved (pass --force to replace)",
					});
				} else {
					if (!dryRun) {
						mkdirSync(ompExtensionsDir, { recursive: true });
						if (stat) rmSync(ompExtensionPath, { recursive: true, force: true });
						symlinkSync(extSourceDir, ompExtensionPath, "dir");
					}
					steps.push({
						step: "omp_extension",
						status: stat ? "updated" : "linked",
						path: ompExtensionPath,
						detail: extSourceDir,
					});
				}
			} catch (err) {
				steps.push({
					step: "omp_extension",
					status: "error",
					path: ompExtensionPath,
					detail: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	return {
		mode,
		ok: !steps.some((s) => s.status === "error"),
		dry_run: dryRun,
		plugin_dir: pluginDir,
		steps,
		notes,
	};
}

export function formatSetupReport(report: SetupReport): string {
	const title =
		report.mode === "check"
			? "tern-intercom setup check"
			: report.mode === "uninstall"
				? report.dry_run
					? "tern-intercom uninstall (dry run)"
					: "tern-intercom uninstall"
				: report.dry_run
					? "tern-intercom setup (dry run)"
					: "tern-intercom setup";
	const lines = [title];
	for (const step of report.steps) {
		const extra = [step.path, step.detail].filter(Boolean).join(" — ");
		lines.push(`  [${step.status}] ${step.step}${extra ? `: ${extra}` : ""}`);
	}
	for (const note of report.notes) {
		lines.push(`Note: ${note}`);
	}
	return lines.join("\n");
}
