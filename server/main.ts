import { appendFileSync } from "node:fs";
import { startCompanionServer } from "./http.ts";
import { MeshBridge } from "./mesh-bridge.ts";
import { createOmpIrcAdapter } from "./omp-mesh.ts";
import { ensureDataDir, logPath, resolveDataDir } from "./paths.ts";

const dataDir = ensureDataDir(resolveDataDir());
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
	port: Number.isFinite(portOverride) ? portOverride : 0,
	orphanTimeoutMs: process.env.TERN_INTERCOM_NO_ORPHAN_EXIT === "1" ? 0 : 90_000,
	onShutdown: () => {
		log("INFO", `companion stopped (pid=${process.pid})`);
		process.exit(0);
	},
});

if (process.env.TERN_INTERCOM_DISABLE_OMP_MESH !== "1") {
	const mesh = new MeshBridge(
		({ clientPid, initialState }) => createOmpIrcAdapter({ clientPid, initialState }),
		running.service.createMeshCallbacks(),
	);
	void mesh
		.start()
		.then(() => {
			running.service.attachMesh(mesh);
			log("INFO", "omp IRC mesh bridge connected");
		})
		.catch((err) => {
			log("WARN", `omp IRC mesh unavailable: ${err instanceof Error ? err.message : String(err)}`);
		});
}

log("INFO", `companion started on http://${running.info.host}:${running.info.port} (pid=${running.info.pid}, data=${dataDir})`);

process.on("SIGINT", () => running.stop());
process.on("SIGTERM", () => running.stop());
process.on("uncaughtException", (err) => {
	log("ERROR", `uncaughtException: ${err.stack ?? err.message}`);
});
process.on("unhandledRejection", (reason) => {
	log("ERROR", `unhandledRejection: ${String(reason)}`);
});
