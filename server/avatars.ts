import { randomBytes } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { loadVerifiedImage, MAX_ATTACHMENT_BYTES, type ImportImageDeps } from "./attachments.ts";
import type { HubAvatarEntry } from "./types.ts";

const AVATAR_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const EXT_TO_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};
const ALLOWED_EXTS = ["png", "jpg", "jpeg", "webp", "gif"] as const;

const KEY_ALIASES: Record<string, string> = {
	antigravity: "agy",
	"claude-code": "claude",
	claude_code: "claude",
	pi: "pi-acp",
	you: "human",
};

export interface AvatarCatalog {
	custom_dir: string;
	builtin_dir: string | null;
	avatars: Record<string, HubAvatarEntry>;
}

export function normalizeAvatarKey(raw: string): string {
	const trimmed = raw.trim().toLowerCase();
	const mapped = KEY_ALIASES[trimmed] ?? trimmed;
	if (!AVATAR_KEY_RE.test(mapped) || mapped.includes("..")) {
		throw new Error(
			`Invalid avatar key "${raw}": expected lowercase letters, digits, ".", "_" or "-" (e.g. agy, omp, claude, human)`,
		);
	}
	return mapped;
}

export function customAvatarsDir(dataDir: string): string {
	return resolve(dataDir, "avatars");
}

export function builtinAvatarsDir(pluginDir?: string): string | null {
	if (!pluginDir || !pluginDir.trim()) return null;
	return resolve(pluginDir, "resources");
}

function scanAvatarDir(
	dir: string,
	source: "custom" | "builtin",
	out: Record<string, HubAvatarEntry>,
): void {
	if (!existsSync(dir)) return;
	let dirReal: string;
	try {
		const lst = lstatSync(dir);
		if (source === "custom" && (lst.isSymbolicLink() || !lst.isDirectory())) return;
		if (!statSync(dir).isDirectory()) return;
		dirReal = realpathSync(dir);
	} catch {
		return;
	}
	const prefix = dirReal.endsWith(sep) ? dirReal : dirReal + sep;
	let names: string[];
	try {
		names = readdirSync(dirReal).sort();
	} catch {
		return;
	}

	for (const name of names) {
		if (name.startsWith(".")) continue;
		const ext = extname(name).toLowerCase();
		const mime = EXT_TO_MIME[ext];
		if (!mime) continue;
		const base = name.slice(0, -ext.length).trim().toLowerCase();
		if (!base) continue;
		const key = KEY_ALIASES[base] ?? base;
		if (!AVATAR_KEY_RE.test(key) || key.includes("..")) continue;

		const candidate = join(dirReal, name);
		try {
			const lst = lstatSync(candidate);
			if (!lst.isFile() || lst.isSymbolicLink()) continue;
			const realFile = realpathSync(candidate);
			if (!realFile.startsWith(prefix)) continue;
			if (lst.size <= 0 || lst.size > MAX_ATTACHMENT_BYTES) continue;
			out[key] = {
				key,
				path: realFile,
				mime,
				source,
				version: `${Math.trunc(lst.mtimeMs)}-${lst.size}`,
			};
		} catch {
			// Skip unreadable or racing files.
		}
	}
}

export function listAvatars(dataDir?: string, pluginDir?: string): AvatarCatalog {
	const customDir = dataDir && dataDir.trim() ? customAvatarsDir(dataDir) : "";
	const builtinDir = builtinAvatarsDir(pluginDir);
	const avatars: Record<string, HubAvatarEntry> = {};

	if (builtinDir) {
		scanAvatarDir(builtinDir, "builtin", avatars);
	}
	if (customDir) {
		scanAvatarDir(customDir, "custom", avatars);
	}

	return {
		custom_dir: customDir,
		builtin_dir: builtinDir,
		avatars,
	};
}

function removeKeyFiles(dirReal: string, key: string): boolean {
	const prefix = dirReal.endsWith(sep) ? dirReal : dirReal + sep;
	let removed = false;
	for (const ext of ALLOWED_EXTS) {
		const file = join(dirReal, `${key}.${ext}`);
		try {
			const lst = lstatSync(file);
			if (!lst.isFile() || lst.isSymbolicLink()) continue;
			const realFile = realpathSync(file);
			if (!realFile.startsWith(prefix)) continue;
			rmSync(realFile);
			removed = true;
		} catch {
			// File does not exist or cannot be removed.
		}
	}
	return removed;
}

export async function setCustomAvatar(
	dataDir: string,
	rawKey: string,
	path?: string,
	deps?: ImportImageDeps,
): Promise<HubAvatarEntry> {
	if (!dataDir || !dataDir.trim()) {
		throw new Error("dataDir is required");
	}
	const key = normalizeAvatarKey(rawKey);
	const dir = customAvatarsDir(dataDir);
	mkdirSync(dir, { recursive: true });
	const dirReal = realpathSync(dir);

	const { bytes, info } = await loadVerifiedImage(dirReal, path, deps);
	const finalPath = join(dirReal, `${key}.${info.ext}`);
	const tmpPath = join(dirReal, `.${key}.${randomBytes(4).toString("hex")}.tmp`);

	try {
		writeFileSync(tmpPath, bytes);
		// Remove any other extensions for the same key before moving the replacement into place.
		for (const ext of ALLOWED_EXTS) {
			if (ext === info.ext) continue;
			const stale = join(dirReal, `${key}.${ext}`);
			try {
				const lst = lstatSync(stale);
				if (lst.isFile() && !lst.isSymbolicLink()) rmSync(stale);
			} catch {
				// ignore
			}
		}
		renameSync(tmpPath, finalPath);
	} catch (err) {
		if (existsSync(tmpPath)) {
			try {
				rmSync(tmpPath, { force: true });
			} catch {
				// ignore
			}
		}
		throw err;
	}

	const realFinal = realpathSync(finalPath);
	const st = statSync(realFinal);
	return {
		key,
		path: realFinal,
		mime: info.mime,
		source: "custom",
		version: `${Math.trunc(st.mtimeMs)}-${st.size}`,
	};
}

export function resetCustomAvatar(dataDir: string, rawKey: string): { key: string; removed: boolean } {
	if (!dataDir || !dataDir.trim()) {
		throw new Error("dataDir is required");
	}
	const key = normalizeAvatarKey(rawKey);
	const dir = customAvatarsDir(dataDir);
	if (!existsSync(dir)) return { key, removed: false };
	const lst = lstatSync(dir);
	if (lst.isSymbolicLink() || !lst.isDirectory()) return { key, removed: false };
	const dirReal = realpathSync(dir);
	return { key, removed: removeKeyFiles(dirReal, key) };
}

export function resetAllCustomAvatars(dataDir: string): { removed: number } {
	if (!dataDir || !dataDir.trim()) {
		throw new Error("dataDir is required");
	}
	const dir = customAvatarsDir(dataDir);
	if (!existsSync(dir)) return { removed: 0 };
	const lst = lstatSync(dir);
	if (lst.isSymbolicLink() || !lst.isDirectory()) return { removed: 0 };
	const dirReal = realpathSync(dir);
	const prefix = dirReal.endsWith(sep) ? dirReal : dirReal + sep;
	let removed = 0;
	for (const name of readdirSync(dirReal)) {
		if (name.startsWith(".")) continue;
		const ext = extname(name).toLowerCase();
		if (!EXT_TO_MIME[ext]) continue;
		const file = join(dirReal, name);
		try {
			const flst = lstatSync(file);
			if (!flst.isFile() || flst.isSymbolicLink()) continue;
			const realFile = realpathSync(file);
			if (!realFile.startsWith(prefix)) continue;
			rmSync(realFile);
			removed++;
		} catch {
			// ignore
		}
	}
	return { removed };
}
