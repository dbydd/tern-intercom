import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import type { ServerInfo } from "./types.ts";

export const PLUGIN_ID = "tern-intercom";
export const PROTOCOL_VERSION = 2;

export function resolveDataDir(env: Record<string, string | undefined> = process.env): string {
	const override = env.TERN_INTERCOM_DATA?.trim();
	if (override) return override;
	const home = homedir();
	if (platform() === "darwin") {
		return join(home, "Library", "Application Support", "Tern", "plugin-data", PLUGIN_ID);
	}
	const xdg = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
	return join(xdg, "tern", "plugin-data", PLUGIN_ID);
}

export function ensureDataDir(dataDir: string): string {
	mkdirSync(dataDir, { recursive: true, mode: 0o700 });
	return dataDir;
}

export function serverJsonPath(dataDir: string): string {
	return join(dataDir, "server.json");
}

export function dbPath(dataDir: string): string {
	return join(dataDir, "intercom.sqlite");
}

export function logPath(dataDir: string): string {
	return join(dataDir, "companion.log");
}

export function readServerJson(dataDir: string): ServerInfo | null {
	const path = serverJsonPath(dataDir);
	if (!existsSync(path)) return null;
	try {
		const raw = readFileSync(path, "utf8");
		const parsed = JSON.parse(raw) as Partial<ServerInfo>;
		if (
			typeof parsed.port !== "number" ||
			typeof parsed.token !== "string" ||
			parsed.token.length === 0 ||
			typeof parsed.host !== "string"
		) {
			return null;
		}
		return {
			version: typeof parsed.version === "number" ? parsed.version : 1,
			pid: typeof parsed.pid === "number" ? parsed.pid : 0,
			host: parsed.host,
			port: parsed.port,
			token: parsed.token,
			started_at: typeof parsed.started_at === "string" ? parsed.started_at : "",
		};
	} catch {
		return null;
	}
}

export function writeServerJsonAtomic(dataDir: string, info: ServerInfo): void {
	ensureDataDir(dataDir);
	const target = serverJsonPath(dataDir);
	const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
	try {
		chmodSync(tmp, 0o600);
	} catch {
		// Best effort on platforms that ignore chmod.
	}
	renameSync(tmp, target);
}

export function removeServerJsonIfOwned(dataDir: string, pid: number, token: string): void {
	const current = readServerJson(dataDir);
	if (!current) return;
	if (current.pid === pid && current.token === token) {
		try {
			rmSync(serverJsonPath(dataDir), { force: true });
		} catch {
			// Ignore unlink errors during exit.
		}
	}
}
