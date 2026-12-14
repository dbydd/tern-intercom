import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	importImage,
	inspectImageBytes,
	MAX_ATTACHMENT_BYTES,
	resolveAttachment,
} from "../../server/attachments";

function makePngBytes(width: number, height: number): Uint8Array {
	const buf = new Uint8Array(33);
	// PNG signature
	buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
	// IHDR length = 13
	buf.set([0x00, 0x00, 0x00, 0x0d], 8);
	// "IHDR"
	buf.set([0x49, 0x48, 0x44, 0x52], 12);
	// Width (BE)
	buf[16] = (width >>> 24) & 0xff;
	buf[17] = (width >>> 16) & 0xff;
	buf[18] = (width >>> 8) & 0xff;
	buf[19] = width & 0xff;
	// Height (BE)
	buf[20] = (height >>> 24) & 0xff;
	buf[21] = (height >>> 16) & 0xff;
	buf[22] = (height >>> 8) & 0xff;
	buf[23] = height & 0xff;
	// Bit depth=8, color type=6 (RGBA)
	buf[24] = 8;
	buf[25] = 6;
	return buf;
}

function makeJpegBytes(width: number, height: number): Uint8Array {
	return new Uint8Array([
		0xff, 0xd8, // SOI
		0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46, // APP0 segment (len 6)
		0xff, 0xc0, 0x00, 0x0b, // SOF0 segment (len 11)
		0x08, // precision
		(height >>> 8) & 0xff, height & 0xff,
		(width >>> 8) & 0xff, width & 0xff,
		0x03, 0x01, 0x11, 0x00,
		0xff, 0xd9, // EOI
	]);
}

function makeGifBytes(width: number, height: number): Uint8Array {
	const buf = new Uint8Array(14);
	// "GIF89a"
	buf.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
	buf[6] = width & 0xff;
	buf[7] = (width >>> 8) & 0xff;
	buf[8] = height & 0xff;
	buf[9] = (height >>> 8) & 0xff;
	return buf;
}

function makeWebpVp8xBytes(width: number, height: number): Uint8Array {
	const buf = new Uint8Array(30);
	// "RIFF"
	buf.set([0x52, 0x49, 0x46, 0x46], 0);
	buf[4] = 22;
	// "WEBP"
	buf.set([0x57, 0x45, 0x42, 0x50], 8);
	// "VP8X"
	buf.set([0x56, 0x50, 0x38, 0x58], 12);
	buf[16] = 10;
	const wm1 = width - 1;
	const hm1 = height - 1;
	buf[24] = wm1 & 0xff;
	buf[25] = (wm1 >>> 8) & 0xff;
	buf[26] = (wm1 >>> 16) & 0xff;
	buf[27] = hm1 & 0xff;
	buf[28] = (hm1 >>> 8) & 0xff;
	buf[29] = (hm1 >>> 16) & 0xff;
	return buf;
}

function makeWebpVp8lBytes(width: number, height: number): Uint8Array {
	const buf = new Uint8Array(25);
	buf.set([0x52, 0x49, 0x46, 0x46], 0);
	buf.set([0x57, 0x45, 0x42, 0x50], 8);
	buf.set([0x56, 0x50, 0x38, 0x4c], 12);
	buf[20] = 0x2f; // VP8L signature
	const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
	buf[21] = bits & 0xff;
	buf[22] = (bits >>> 8) & 0xff;
	buf[23] = (bits >>> 16) & 0xff;
	buf[24] = (bits >>> 24) & 0xff;
	return buf;
}

function makeWebpVp8Bytes(width: number, height: number): Uint8Array {
	const buf = new Uint8Array(30);
	buf.set([0x52, 0x49, 0x46, 0x46], 0);
	buf.set([0x57, 0x45, 0x42, 0x50], 8);
	buf.set([0x56, 0x50, 0x38, 0x20], 12);
	buf[23] = 0x9d;
	buf[24] = 0x01;
	buf[25] = 0x2a;
	buf[26] = width & 0xff;
	buf[27] = (width >>> 8) & 0x3f;
	buf[28] = height & 0xff;
	buf[29] = (height >>> 8) & 0x3f;
	return buf;
}

describe("server/attachments", () => {
	let dataDir: string;
	let srcDir: string;

	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "tern-intercom-att-data-"));
		srcDir = mkdtempSync(join(tmpdir(), "tern-intercom-att-src-"));
	});

	afterEach(() => {
		rmSync(dataDir, { recursive: true, force: true });
		rmSync(srcDir, { recursive: true, force: true });
	});

	test("inspectImageBytes parses PNG, JPEG, GIF, and all WebP variants", () => {
		expect(inspectImageBytes(makePngBytes(640, 480))).toEqual({
			mime: "image/png",
			ext: "png",
			width: 640,
			height: 480,
		});
		expect(inspectImageBytes(makeJpegBytes(1920, 1080))).toEqual({
			mime: "image/jpeg",
			ext: "jpg",
			width: 1920,
			height: 1080,
		});
		expect(inspectImageBytes(makeGifBytes(320, 240))).toEqual({
			mime: "image/gif",
			ext: "gif",
			width: 320,
			height: 240,
		});
		expect(inspectImageBytes(makeWebpVp8xBytes(800, 600))).toEqual({
			mime: "image/webp",
			ext: "webp",
			width: 800,
			height: 600,
		});
		expect(inspectImageBytes(makeWebpVp8lBytes(512, 256))).toEqual({
			mime: "image/webp",
			ext: "webp",
			width: 512,
			height: 256,
		});
		expect(inspectImageBytes(makeWebpVp8Bytes(1024, 768))).toEqual({
			mime: "image/webp",
			ext: "webp",
			width: 1024,
			height: 768,
		});

		expect(inspectImageBytes(new TextEncoder().encode("not an image at all"))).toBeNull();
		expect(inspectImageBytes(makePngBytes(0, 100))).toBeNull();
	});

	test("importImage imports local paths (plain, quoted, file://, escaped spaces) and resolves synchronously", async () => {
		const pngPath = join(srcDir, "My Screenshot.png");
		const pngBytes = makePngBytes(1280, 720);
		writeFileSync(pngPath, pngBytes);

		const att1 = await importImage(dataDir, pngPath);
		expect(att1.id).toMatch(/^att_[a-f0-9]{16}$/);
		expect(att1.mime).toBe("image/png");
		expect(att1.width).toBe(1280);
		expect(att1.height).toBe(720);
		expect(att1.size).toBe(pngBytes.length);
		expect(att1.path.startsWith(realpathSync(join(dataDir, "attachments")))).toBe(true);
		expect(existsSync(att1.path)).toBe(true);

		// Synchronous resolution matches imported attachment verbatim
		expect(resolveAttachment(dataDir, att1.id)).toEqual(att1);

		// Quoted path, file:// URL, and shell-escaped space path
		const attQuoted = await importImage(dataDir, `"${pngPath}"`);
		expect(attQuoted.width).toBe(1280);
		expect(attQuoted.id).not.toBe(att1.id);

		const attFileUrl = await importImage(dataDir, pathToFileURL(pngPath).toString());
		expect(attFileUrl.height).toBe(720);

		const escaped = pngPath.replace(/ /g, "\\ ");
		const attEscaped = await importImage(dataDir, escaped);
		expect(attEscaped.mime).toBe("image/png");

		// JPEG import
		const jpgPath = join(srcDir, "photo.jpeg");
		writeFileSync(jpgPath, makeJpegBytes(400, 300));
		const attJpg = await importImage(dataDir, jpgPath);
		expect(attJpg.mime).toBe("image/jpeg");
		expect(attJpg.path.endsWith(".jpg")).toBe(true);
		expect(resolveAttachment(dataDir, attJpg.id)).toEqual(attJpg);
	});

	test("importImage converts TIFF via injected converter without reading real clipboard", async () => {
		const tiffPath = join(srcDir, "capture.tiff");
		const fakeTiff = new Uint8Array(16);
		fakeTiff.set([0x49, 0x49, 0x2a, 0x00], 0);
		writeFileSync(tiffPath, fakeTiff);

		let converted = false;
		const att = await importImage(dataDir, tiffPath, {
			convertToPng: async (_src, dst) => {
				converted = true;
				writeFileSync(dst, makePngBytes(222, 111));
			},
		});
		expect(converted).toBe(true);
		expect(att.mime).toBe("image/png");
		expect(att.width).toBe(222);
		expect(att.height).toBe(111);
		expect(resolveAttachment(dataDir, att.id)).toEqual(att);
	});

	test("importImage without path uses injected clipboard reader (bytes, file, empty)", async () => {
		const clipBytes = makePngBytes(300, 200);
		const fromBytes = await importImage(dataDir, undefined, {
			readClipboard: async () => ({ kind: "bytes", bytes: clipBytes }),
		});
		expect(fromBytes.mime).toBe("image/png");
		expect(fromBytes.width).toBe(300);
		expect(fromBytes.height).toBe(200);
		expect(resolveAttachment(dataDir, fromBytes.id)).toEqual(fromBytes);

		const gifPath = join(srcDir, "anim.gif");
		writeFileSync(gifPath, makeGifBytes(64, 64));
		const fromFile = await importImage(dataDir, undefined, {
			readClipboard: async () => ({ kind: "file", path: gifPath }),
		});
		expect(fromFile.mime).toBe("image/gif");
		expect(fromFile.width).toBe(64);
		expect(fromFile.height).toBe(64);

		await expect(
			importImage(dataDir, undefined, {
				readClipboard: async () => ({ kind: "empty" }),
			})
		).rejects.toThrow("Clipboard does not contain an image");
	});

	test("importImage rejects non-images, missing files, and oversized payloads", async () => {
		const txtPath = join(srcDir, "notes.txt");
		writeFileSync(txtPath, "hello world not an image");
		await expect(importImage(dataDir, txtPath)).rejects.toThrow("Unsupported or invalid image format");
		await expect(importImage(dataDir, join(srcDir, "missing.png"))).rejects.toThrow("Image file not found");

		const huge = new Uint8Array(MAX_ATTACHMENT_BYTES + 1);
		huge.set(makePngBytes(10, 10), 0);
		await expect(
			importImage(dataDir, undefined, {
				readClipboard: async () => ({ kind: "bytes", bytes: huge }),
			})
		).rejects.toThrow("exceeds");
	});

	test("resolveAttachment strictly rejects traversal, forged paths, symlinks, and fake image files", async () => {
		// Ensure managed dir exists
		const validPath = join(srcDir, "valid.png");
		writeFileSync(validPath, makePngBytes(50, 50));
		const valid = await importImage(dataDir, validPath);
		expect(resolveAttachment(dataDir, valid.id).path).toBe(valid.path);

		// Invalid IDs / path traversal / absolute paths
		expect(() => resolveAttachment(dataDir, "")).toThrow("Invalid attachment id");
		expect(() => resolveAttachment(dataDir, "../outside")).toThrow("Invalid attachment id");
		expect(() => resolveAttachment(dataDir, "att_../escape")).toThrow("Invalid attachment id");
		expect(() => resolveAttachment(dataDir, "/etc/passwd")).toThrow("Invalid attachment id");
		expect(() => resolveAttachment(dataDir, "att_1234567890abcdef.png")).toThrow("Invalid attachment id");
		expect(() => resolveAttachment(dataDir, "att_0000000000000000")).toThrow("Attachment not found");

		// Symlink inside managed dir pointing outside must be rejected
		const outsidePng = join(srcDir, "outside.png");
		writeFileSync(outsidePng, makePngBytes(99, 99));
		const symlinkTarget = join(dataDir, "attachments", "att_aaaa1111bbbb2222.png");
		symlinkSync(outsidePng, symlinkTarget);
		expect(() => resolveAttachment(dataDir, "att_aaaa1111bbbb2222")).toThrow("non-regular");

		// Non-image content disguised with .png extension inside managed dir must be rejected
		const fakePng = join(dataDir, "attachments", "att_cccc3333dddd4444.png");
		writeFileSync(fakePng, "not really a png");
		expect(() => resolveAttachment(dataDir, "att_cccc3333dddd4444")).toThrow("not a valid image");
	});
});
