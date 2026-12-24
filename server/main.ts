import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { startCompanionServer } from "./http.ts";
import { ensureDataDir, logPath, resolveDataDir } from "./paths.ts";

const dataDir = ensureDataDir(resolveDataDir());
const pluginDir = process.env.TERN_INTERCOM_PLUGIN_DIR?.trim() || resolve(import.meta.dir, "..");
const logFile = logPath(dataDir);

function log(level: string, msg: string): void {
	const line = `${new Date().toISOString()} [${level}] ${msg}\n`;
	try {
		appendFileSync(logFile, line);
	} catch {
		// Ignore log errors.
	}
}

const portOverride = process.env.TERN_INTERCOM_PORT ? Number(process.env.TERN_INTERCOM_PORT) : 0;
const running = startCompanionServer({
	dataDir,
	pluginDir,
	port: Number.isFinite(portOverride) ? portOverride : 0,
	orphanTimeoutMs: process.env.TERN_INTERCOM_NO_ORPHAN_EXIT === "1" ? 0 : 90_000,
	onShutdown: () => {
		log("INFO", `companion stopped (pid=${process.pid})`);
		process.exit(0);
	},
});

log("INFO", `companion started on http://${running.info.host}:${running.info.port} (pid=${running.info.pid}, data=${dataDir})`);

process.on("SIGINT", () => running.stop());
process.on("SIGTERM", () => running.stop());
process.on("uncaughtException", (err) => {
	log("ERROR", `uncaughtException: ${err.stack ?? err.message}`);
});
process.on("unhandledRejection", (reason) => {
	log("ERROR", `unhandledRejection: ${String(reason)}`);
});
