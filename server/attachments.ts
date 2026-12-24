import { randomBytes } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export interface Attachment {
	id: string;
	path: string;
	mime: string;
	width: number;
	height: number;
	size: number;
}

export interface ImageHeaderInfo {
	mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
	ext: "png" | "jpg" | "gif" | "webp";
	width: number;
	height: number;
}

export type ClipboardImageResult =
	| { kind: "bytes"; bytes: Uint8Array }
	| { kind: "file"; path: string }
	| { kind: "empty" };

export interface ImportImageDeps {
	readClipboard?: () => Promise<ClipboardImageResult>;
	convertToPng?: (srcPath: string, dstPath: string) => Promise<void>;
}

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MiB

const ATTACHMENT_ID_RE = /^att_[A-Za-z0-9_-]{8,64}$/;
const ALLOWED_EXTENSIONS = ["png", "jpg", "gif", "webp", "jpeg"] as const;

const JXA_CLIPBOARD_SCRIPT = [
	'ObjC.import("AppKit");',
	'ObjC.import("Foundation");',
	"function run() {",
	"  const env = $.NSProcessInfo.processInfo.environment;",
	'  const outPath = ObjC.unwrap(env.objectForKey("TERN_CLIP_OUT"));',
	"  const pb = $.NSPasteboard.generalPasteboard;",
	"  const direct = [",
	'    ["public.png", "png"],',
	'    ["Apple PNG pasteboard type", "png"],',
	'    ["public.jpeg", "jpg"],',
	'    ["com.compuserve.gif", "gif"],',
	'    ["org.webmproject.webp", "webp"],',
	"  ];",
	"  for (let i = 0; i < direct.length; i++) {",
	"    const data = pb.dataForType(direct[i][0]);",
	"    if (data && !data.isNil() && Number(data.length) > 0) {",
	"      if (!data.writeToFileAtomically(outPath, true)) {",
	'        return JSON.stringify({ kind: "error", message: "Failed to write clipboard image data" });',
	"      }",
	'      return JSON.stringify({ kind: "data", ext: direct[i][1] });',
	"    }",
	"  }",
	'  const tiff = pb.dataForType("public.tiff") || pb.dataForType("NeXT TIFF v4.0 pasteboard type");',
	"  if (tiff && !tiff.isNil() && Number(tiff.length) > 0) {",
	"    const rep = $.NSBitmapImageRep.imageRepWithData(tiff);",
	"    if (rep && !rep.isNil()) {",
	"      const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));",
	"      if (png && !png.isNil() && Number(png.length) > 0) {",
	"        if (!png.writeToFileAtomically(outPath, true)) {",
	'          return JSON.stringify({ kind: "error", message: "Failed to write converted PNG data" });',
	"        }",
	'        return JSON.stringify({ kind: "data", ext: "png" });',
	"      }",
	"    }",
	"  }",
	'  const fileUrlStr = pb.stringForType("public.file-url");',
	"  if (fileUrlStr && !fileUrlStr.isNil()) {",
	"    const raw = ObjC.unwrap(fileUrlStr);",
	'    if (raw && raw.indexOf("file://") === 0) {',
	"      const nsUrl = $.NSURL.URLWithString(raw);",
	"      const filePath = nsUrl && !nsUrl.isNil() ? ObjC.unwrap(nsUrl.path) : null;",
	"      if (filePath) {",
	'        return JSON.stringify({ kind: "file", path: filePath });',
	"      }",
	"    }",
	"  }",
	'  const fileList = pb.propertyListForType("NSFilenamesPboardType");',
	"  if (fileList && !fileList.isNil() && Number(fileList.count) > 0) {",
	"    const first = fileList.objectAtIndex(0);",
	"    const filePath = first && !first.isNil() ? ObjC.unwrap(first) : null;",
	'    if (typeof filePath === "string" && filePath.length > 0) {',
	'      return JSON.stringify({ kind: "file", path: filePath });',
	"    }",
	"  }",
	'  return JSON.stringify({ kind: "empty" });',
	"}",
].join("\n");

function readUint16BE(buf: Uint8Array, offset: number): number {
	return ((buf[offset]! << 8) | buf[offset + 1]!) >>> 0;
}

function readUint16LE(buf: Uint8Array, offset: number): number {
	return (buf[offset]! | (buf[offset + 1]! << 8)) >>> 0;
}

function readUint24LE(buf: Uint8Array, offset: number): number {
	return (buf[offset]! | (buf[offset + 1]! << 8) | (buf[offset + 2]! << 16)) >>> 0;
}

function readUint32BE(buf: Uint8Array, offset: number): number {
	return (
		((buf[offset]! << 24) |
			(buf[offset + 1]! << 16) |
			(buf[offset + 2]! << 8) |
			buf[offset + 3]!) >>>
		0
	);
}

function readUint32LE(buf: Uint8Array, offset: number): number {
	return (
		(buf[offset]! |
			(buf[offset + 1]! << 8) |
			(buf[offset + 2]! << 16) |
			(buf[offset + 3]! << 24)) >>>
		0
	);
}

function asciiAt(buf: Uint8Array, offset: number, length: number): string {
	let out = "";
	for (let i = 0; i < length; i++) {
		out += String.fromCharCode(buf[offset + i]!);
	}
	return out;
}

/**
 * Inspect raw raster image bytes (PNG, JPEG, GIF, WebP) and extract verified
 * MIME type, canonical extension, and pixel dimensions from binary headers.
 */
export function inspectImageBytes(bytes: Uint8Array): ImageHeaderInfo | null {
	if (bytes.length < 12) return null;

	// PNG: 8-byte signature + IHDR chunk (width @ 16, height @ 20)
	if (
		bytes.length >= 24 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a &&
		asciiAt(bytes, 12, 4) === "IHDR"
	) {
		const width = readUint32BE(bytes, 16);
		const height = readUint32BE(bytes, 20);
		if (width > 0 && height > 0) {
			return { mime: "image/png", ext: "png", width, height };
		}
		return null;
	}

	// GIF: GIF87a / GIF89a + logical screen descriptor (width @ 6, height @ 8 LE)
	if (bytes.length >= 10) {
		const sig = asciiAt(bytes, 0, 6);
		if (sig === "GIF87a" || sig === "GIF89a") {
			const width = readUint16LE(bytes, 6);
			const height = readUint16LE(bytes, 8);
			if (width > 0 && height > 0) {
				return { mime: "image/gif", ext: "gif", width, height };
			}
			return null;
		}
	}

	// WebP: RIFF....WEBP + VP8X / VP8L / VP8 chunk
	if (
		bytes.length >= 24 &&
		asciiAt(bytes, 0, 4) === "RIFF" &&
		asciiAt(bytes, 8, 4) === "WEBP"
	) {
		const chunk = asciiAt(bytes, 12, 4);
		if (chunk === "VP8X" && bytes.length >= 30) {
			const width = readUint24LE(bytes, 24) + 1;
			const height = readUint24LE(bytes, 27) + 1;
			if (width > 0 && height > 0) {
				return { mime: "image/webp", ext: "webp", width, height };
			}
			return null;
		}
		if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
			const bits = readUint32LE(bytes, 21);
			const width = (bits & 0x3fff) + 1;
			const height = ((bits >> 14) & 0x3fff) + 1;
			if (width > 0 && height > 0) {
				return { mime: "image/webp", ext: "webp", width, height };
			}
			return null;
		}
		if (
			chunk === "VP8 " &&
			bytes.length >= 30 &&
			bytes[23] === 0x9d &&
			bytes[24] === 0x01 &&
			bytes[25] === 0x2a
		) {
			const width = readUint16LE(bytes, 26) & 0x3fff;
			const height = readUint16LE(bytes, 28) & 0x3fff;
			if (width > 0 && height > 0) {
				return { mime: "image/webp", ext: "webp", width, height };
			}
			return null;
		}
		return null;
	}

	// JPEG: SOI (FF D8), then walk segments to first SOF frame header
	if (bytes[0] === 0xff && bytes[1] === 0xd8) {
		let pos = 2;
		while (pos + 1 < bytes.length) {
			while (pos < bytes.length && bytes[pos] !== 0xff) {
				pos++;
			}
			while (pos < bytes.length && bytes[pos] === 0xff) {
				pos++;
			}
			if (pos >= bytes.length) break;
			const marker = bytes[pos]!;
			pos++;

			// EOI or SOS (scan data follows)
			if (marker === 0xd9 || marker === 0xda) break;
			// Standalone markers without length payload
			if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;

			if (pos + 1 >= bytes.length) break;
			const segLen = readUint16BE(bytes, pos);
			if (segLen < 2 || pos + segLen > bytes.length) break;

			const isSof =
				(marker >= 0xc0 && marker <= 0xc3) ||
				(marker >= 0xc5 && marker <= 0xc7) ||
				(marker >= 0xc9 && marker <= 0xcb) ||
				(marker >= 0xcd && marker <= 0xcf);
			if (isSof) {
				if (segLen < 7) return null;
				const height = readUint16BE(bytes, pos + 3);
				const width = readUint16BE(bytes, pos + 5);
				if (width > 0 && height > 0) {
					return { mime: "image/jpeg", ext: "jpg", width, height };
				}
				return null;
			}
			pos += segLen;
		}
	}

	return null;
}

function isConvertibleMacImage(bytes: Uint8Array): boolean {
	if (bytes.length < 12) return false;
	// TIFF (little-endian II*\0 or big-endian MM\0*)
	if (
		(bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
		(bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
	) {
		return true;
	}
	// BMP
	if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
		return true;
	}
	// ISO BMFF (HEIC / HEIF / AVIF): ....ftyp(heic|heix|hevc|mif1|msf1|avif)
	if (asciiAt(bytes, 4, 4) === "ftyp") {
		const brand = asciiAt(bytes, 8, 4).toLowerCase();
		if (
			brand === "heic" ||
			brand === "heix" ||
			brand === "hevc" ||
			brand === "mif1" ||
			brand === "msf1" ||
			brand === "avif"
		) {
			return true;
		}
	}
	return false;
}

function managedAttachmentsDir(dataDir: string): string {
	return resolve(dataDir, "attachments");
}

/** Only remove the managed copy. Never follow a symlink or use a path from message metadata. */
export function removeAttachment(dataDir: string, id: string): boolean {
	if (!ATTACHMENT_ID_RE.test(id)) return false;
	const dir = managedAttachmentsDir(dataDir);
	if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
	for (const ext of ALLOWED_EXTENSIONS) {
		const file = join(dir, id + "." + ext);
		if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
			rmSync(file);
			return true;
		}
	}
	return false;
}
function ensureManagedDir(dataDir: string): string {
	const dir = managedAttachmentsDir(dataDir);
	mkdirSync(dir, { recursive: true });
	return realpathSync(dir);
}

function normalizeUserPath(rawPath: string): string {
	let p = rawPath.trim();
	if (
		(p.startsWith('"') && p.endsWith('"') && p.length >= 2) ||
		(p.startsWith("'") && p.endsWith("'") && p.length >= 2)
	) {
		p = p.slice(1, -1);
	}
	if (p.startsWith("file://")) {
		p = fileURLToPath(p);
	}
	if (p === "~") {
		p = homedir();
	} else if (p.startsWith("~/")) {
		p = join(homedir(), p.slice(2));
	}
	// macOS drag-and-drop / terminal path paste often escapes spaces as "\ "
	if (!existsSync(p) && p.includes("\\")) {
		const unescaped = p.replace(/\\(.)/g, "$1");
		if (existsSync(unescaped)) {
			p = unescaped;
		}
	}
	return resolve(p);
}

async function defaultConvertToPng(srcPath: string, dstPath: string): Promise<void> {
	if (process.platform !== "darwin") {
		throw new Error("Unsupported image format; PNG, JPEG, GIF, and WebP are supported");
	}
	const proc = Bun.spawn(["/usr/bin/sips", "-s", "format", "png", srcPath, "--out", dstPath], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const code = await proc.exited;
	if (code !== 0 || !existsSync(dstPath)) {
		const errText = await new Response(proc.stderr).text();
		throw new Error(`Failed to convert image to PNG: ${errText.trim() || `exit ${code}`}`);
	}
}

async function defaultReadMacClipboard(tempDir: string): Promise<ClipboardImageResult> {
	if (process.platform !== "darwin") {
		throw new Error("Clipboard image paste is currently supported on macOS");
	}
	const tmpOut = join(tempDir, `.clip_${randomBytes(6).toString("hex")}.bin`);
	try {
		const proc = Bun.spawn(["/usr/bin/osascript", "-l", "JavaScript", "-e", JXA_CLIPBOARD_SCRIPT], {
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				TERN_CLIP_OUT: tmpOut,
			},
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (code !== 0) {
			throw new Error(`Clipboard read failed: ${stderr.trim() || `exit ${code}`}`);
		}
		const trimmed = stdout.trim();
		if (!trimmed) {
			return { kind: "empty" };
		}
		const parsed = JSON.parse(trimmed) as {
			kind?: string;
			path?: string;
			message?: string;
		};
		if (parsed.kind === "error") {
			throw new Error(parsed.message || "Clipboard image extraction failed");
		}
		if (parsed.kind === "data") {
			if (!existsSync(tmpOut)) {
				throw new Error("Clipboard image extraction produced no file");
			}
			const st = statSync(tmpOut);
			if (st.size === 0) {
				return { kind: "empty" };
			}
			if (st.size > MAX_ATTACHMENT_BYTES) {
				throw new Error(`Image exceeds ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB limit`);
			}
			return { kind: "bytes", bytes: new Uint8Array(readFileSync(tmpOut)) };
		}
		if (parsed.kind === "file" && typeof parsed.path === "string" && parsed.path.trim() !== "") {
			return { kind: "file", path: parsed.path };
		}
		return { kind: "empty" };
	} finally {
		if (existsSync(tmpOut)) {
			try {
				rmSync(tmpOut, { force: true });
			} catch {
				// ignore cleanup failure
			}
		}
	}
}

export interface VerifiedImage {
	bytes: Uint8Array;
	info: ImageHeaderInfo;
}

async function resolveVerifiedBytes(
	tempDir: string,
	rawBytes: Uint8Array,
	convertToPng: (srcPath: string, dstPath: string) => Promise<void>
): Promise<VerifiedImage> {
	if (rawBytes.length === 0) {
		throw new Error("Image file is empty");
	}
	if (rawBytes.length > MAX_ATTACHMENT_BYTES) {
		throw new Error(`Image exceeds ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB limit`);
	}

	let finalBytes = rawBytes;
	let info = inspectImageBytes(finalBytes);

	if (!info && isConvertibleMacImage(rawBytes)) {
		const tmpSrc = join(tempDir, `.conv_src_${randomBytes(6).toString("hex")}`);
		const tmpDst = join(tempDir, `.conv_dst_${randomBytes(6).toString("hex")}.png`);
		try {
			writeFileSync(tmpSrc, rawBytes);
			await convertToPng(tmpSrc, tmpDst);
			const st = statSync(tmpDst);
			if (st.size === 0) {
				throw new Error("Converted image is empty");
			}
			if (st.size > MAX_ATTACHMENT_BYTES) {
				throw new Error(`Converted image exceeds ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB limit`);
			}
			finalBytes = new Uint8Array(readFileSync(tmpDst));
			info = inspectImageBytes(finalBytes);
		} finally {
			for (const p of [tmpSrc, tmpDst]) {
				if (existsSync(p)) {
					try {
						rmSync(p, { force: true });
					} catch {
						// ignore
					}
				}
			}
		}
	}

	if (!info) {
		throw new Error("Unsupported or invalid image format (expected PNG, JPEG, GIF, or WebP)");
	}

	return { bytes: finalBytes, info };
}

async function storeVerifiedBytes(
	managedReal: string,
	rawBytes: Uint8Array,
	convertToPng: (srcPath: string, dstPath: string) => Promise<void>
): Promise<Attachment> {
	const { bytes: finalBytes, info } = await resolveVerifiedBytes(managedReal, rawBytes, convertToPng);

	const id = `att_${randomBytes(8).toString("hex")}`;
	const finalPath = join(managedReal, `${id}.${info.ext}`);
	const tmpPath = join(managedReal, `.${id}.${randomBytes(4).toString("hex")}.tmp`);
	try {
		writeFileSync(tmpPath, finalBytes);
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

	return {
		id,
		path: realpathSync(finalPath),
		mime: info.mime,
		width: info.width,
		height: info.height,
		size: finalBytes.length,
	};
}

/**
 * Load and verify an image from an explicit local file path or (when omitted)
 * the system clipboard, returning verified raster bytes and header metadata.
 */
export async function loadVerifiedImage(
	tempDir: string,
	path?: string,
	deps?: ImportImageDeps
): Promise<VerifiedImage> {
	mkdirSync(tempDir, { recursive: true });
	const tempReal = realpathSync(tempDir);
	const convertToPng = deps?.convertToPng ?? defaultConvertToPng;

	if (typeof path === "string" && path.trim() !== "") {
		const bytes = readLocalSourceFile(path);
		return resolveVerifiedBytes(tempReal, bytes, convertToPng);
	}

	const readClipboard = deps?.readClipboard ?? (() => defaultReadMacClipboard(tempReal));
	const clip = await readClipboard();
	if (clip.kind === "empty") {
		throw new Error("Clipboard does not contain an image");
	}
	if (clip.kind === "file") {
		const bytes = readLocalSourceFile(clip.path);
		return resolveVerifiedBytes(tempReal, bytes, convertToPng);
	}
	return resolveVerifiedBytes(tempReal, clip.bytes, convertToPng);
}

function readLocalSourceFile(rawPath: string): Uint8Array {
	const resolvedPath = normalizeUserPath(rawPath);
	if (!existsSync(resolvedPath)) {
		throw new Error(`Image file not found: ${resolvedPath}`);
	}
	const st = statSync(resolvedPath);
	if (!st.isFile()) {
		throw new Error(`Image path is not a regular file: ${resolvedPath}`);
	}
	if (st.size === 0) {
		throw new Error("Image file is empty");
	}
	if (st.size > MAX_ATTACHMENT_BYTES) {
		throw new Error(`Image exceeds ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB limit`);
	}
	return new Uint8Array(readFileSync(resolvedPath));
}

/**
 * Import an image from an explicit local file path, or (when `path` is omitted)
 * from the system clipboard. Writes a verified raster copy into `<dataDir>/attachments`.
 */
export async function importImage(
	dataDir: string,
	path?: string,
	deps?: ImportImageDeps
): Promise<Attachment> {
	if (!dataDir || !dataDir.trim()) {
		throw new Error("dataDir is required");
	}
	const managedReal = ensureManagedDir(dataDir);
	const convertToPng = deps?.convertToPng ?? defaultConvertToPng;

	if (typeof path === "string" && path.trim() !== "") {
		const bytes = readLocalSourceFile(path);
		return storeVerifiedBytes(managedReal, bytes, convertToPng);
	}

	const readClipboard = deps?.readClipboard ?? (() => defaultReadMacClipboard(managedReal));
	const clip = await readClipboard();
	if (clip.kind === "empty") {
		throw new Error("Clipboard does not contain an image");
	}
	if (clip.kind === "file") {
		const bytes = readLocalSourceFile(clip.path);
		return storeVerifiedBytes(managedReal, bytes, convertToPng);
	}
	return storeVerifiedBytes(managedReal, clip.bytes, convertToPng);
}

/**
 * Synchronously resolve and validate an attachment strictly inside `<dataDir>/attachments`.
 * Rejects invalid IDs, traversal attempts, symlinks, forged paths, and non-image files.
 */
export function resolveAttachment(dataDir: string, id: string): Attachment {
	if (!dataDir || !dataDir.trim()) {
		throw new Error("dataDir is required");
	}
	if (typeof id !== "string" || !ATTACHMENT_ID_RE.test(id)) {
		throw new Error(`Invalid attachment id: ${String(id)}`);
	}

	const dir = managedAttachmentsDir(dataDir);
	if (!existsSync(dir)) {
		throw new Error(`Attachment not found: ${id}`);
	}
	const managedReal = realpathSync(dir);
	const managedPrefix = managedReal.endsWith(sep) ? managedReal : managedReal + sep;

	for (const ext of ALLOWED_EXTENSIONS) {
		const candidate = join(managedReal, `${id}.${ext}`);
		let lst: ReturnType<typeof lstatSync>;
		try {
			lst = lstatSync(candidate);
		} catch {
			continue;
		}
		if (!lst.isFile() || lst.isSymbolicLink()) {
			throw new Error(`Refusing non-regular attachment file: ${id}`);
		}
		const realCandidate = realpathSync(candidate);
		if (!realCandidate.startsWith(managedPrefix)) {
			throw new Error(`Attachment escapes managed directory: ${id}`);
		}
		if (lst.size === 0) {
			throw new Error(`Attachment file is empty: ${id}`);
		}
		if (lst.size > MAX_ATTACHMENT_BYTES) {
			throw new Error(`Attachment exceeds size limit: ${id}`);
		}
		const bytes = new Uint8Array(readFileSync(realCandidate));
		const info = inspectImageBytes(bytes);
		if (!info) {
			throw new Error(`Attachment is not a valid image: ${id}`);
		}
		return {
			id,
			path: realCandidate,
			mime: info.mime,
			width: info.width,
			height: info.height,
			size: bytes.length,
		};
	}

	throw new Error(`Attachment not found: ${id}`);
}
