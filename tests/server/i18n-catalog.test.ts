import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");

type LeafMap = Map<string, string>;

function flattenCatalog(obj: unknown, prefix = "", out: LeafMap = new Map()): LeafMap {
	if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
		throw new Error(`Invalid catalog table at "${prefix || "<root>"}"`);
	}
	for (const [k, v] of Object.entries(obj)) {
		const key = prefix ? `${prefix}.${k}` : k;
		if (typeof v === "string") {
			out.set(key, v);
		} else if (typeof v === "object" && v !== null && !Array.isArray(v)) {
			flattenCatalog(v, key, out);
		} else {
			throw new Error(`Unexpected value type at "${key}": ${typeof v}`);
		}
	}
	return out;
}

function findMatchingBrace(s: string, openPos: number): number {
	let depth = 1;
	for (let i = openPos + 1; i < s.length; i++) {
		if (s[i] === "{") depth++;
		else if (s[i] === "}") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

function splitTopLevelTwoCommas(s: string): [string, string, string] | null {
	let depth = 0;
	let first = -1;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (ch === "{") depth++;
		else if (ch === "}") depth = Math.max(0, depth - 1);
		else if (ch === "," && depth === 0) {
			if (first === -1) first = i;
			else return [s.slice(0, first), s.slice(first + 1, i), s.slice(i + 1)];
		}
	}
	return null;
}

function parseIcuCases(body: string): Record<string, string> {
	const cases: Record<string, string> = {};
	let i = 0;
	while (i < body.length) {
		while (i < body.length && /\s/.test(body[i]!)) i++;
		if (i >= body.length) break;
		let keyEnd = i;
		while (keyEnd < body.length && !/[\s{}]/.test(body[keyEnd]!)) keyEnd++;
		const caseKey = body.slice(i, keyEnd);
		if (!caseKey) break;
		i = keyEnd;
		while (i < body.length && /\s/.test(body[i]!)) i++;
		if (body[i] !== "{") {
			throw new Error(`Expected '{' after ICU case "${caseKey}" in: ${body}`);
		}
		const closePos = findMatchingBrace(body, i);
		if (closePos === -1) {
			throw new Error(`Unbalanced '{' in ICU case "${caseKey}" in: ${body}`);
		}
		cases[caseKey] = body.slice(i + 1, closePos);
		i = closePos + 1;
	}
	return cases;
}

function extractPlaceholdersAndValidateIcu(template: string, out = new Set<string>()): Set<string> {
	let i = 0;
	while (i < template.length) {
		const openPos = template.indexOf("{", i);
		if (openPos === -1) break;
		const closePos = findMatchingBrace(template, openPos);
		if (closePos === -1) {
			throw new Error(`Unbalanced '{' in template: ${template}`);
		}
		const inner = template.slice(openPos + 1, closePos);
		const parts = splitTopLevelTwoCommas(inner);
		if (!parts) {
			const arg = inner.trim();
			if (!arg) throw new Error(`Empty placeholder in template: ${template}`);
			out.add(arg);
		} else {
			const arg = parts[0].trim();
			const kind = parts[1].trim();
			out.add(arg);
			if (kind !== "plural" && kind !== "select") {
				throw new Error(`Unsupported ICU type "${kind}" in template: ${template}`);
			}
			const cases = parseIcuCases(parts[2]);
			if (!("other" in cases)) {
				throw new Error(`ICU ${kind} missing "other" branch in template: ${template}`);
			}
			for (const branchBody of Object.values(cases)) {
				extractPlaceholdersAndValidateIcu(branchBody, out);
			}
		}
		i = closePos + 1;
	}
	return out;
}

interface ExtractedCall {
	file: string;
	key: string;
	defaultValue?: string;
}

function readLuaString(src: string, start: number): { value: string; next: number } | null {
	const quote = src[start];
	if (quote !== '"' && quote !== "'") return null;
	let out = "";
	let i = start + 1;
	while (i < src.length) {
		const ch = src[i]!;
		if (ch === "\\") {
			const next = src[i + 1];
			if (next === undefined) return null;
			if (next === "n") out += "\n";
			else if (next === "r") out += "\r";
			else if (next === "t") out += "\t";
			else if (next === "\\") out += "\\";
			else if (next === '"') out += '"';
			else if (next === "'") out += "'";
			else out += `\\${next}`;
			i += 2;
			continue;
		}
		if (ch === quote) {
			return { value: out, next: i + 1 };
		}
		out += ch;
		i++;
	}
	return null;
}

function skipWhitespaceAndComments(src: string, idx: number): number {
	let i = idx;
	while (i < src.length) {
		if (/\s/.test(src[i]!)) {
			i++;
		} else if (src.slice(i, i + 2) === "--") {
			const nl = src.indexOf("\n", i);
			i = nl === -1 ? src.length : nl + 1;
		} else {
			break;
		}
	}
	return i;
}

function extractI18nCalls(relPath: string): ExtractedCall[] {
	const src = readFileSync(join(ROOT, relPath), "utf8");
	const calls: ExtractedCall[] = [];
	const needle = "i18n.t(";
	let searchFrom = 0;

	while (true) {
		const idx = src.indexOf(needle, searchFrom);
		if (idx === -1) break;
		searchFrom = idx + needle.length;

		// Skip definition `function M.t(` or `i18n.t(` inside comments if not a literal call
		const arg1Start = skipWhitespaceAndComments(src, idx + needle.length);
		const keyLit = readLuaString(src, arg1Start);
		if (!keyLit) continue;

		let pos = skipWhitespaceAndComments(src, keyLit.next);
		let defaultValue: string | undefined;

		if (src[pos] === ",") {
			// Skip arg 2 (`args`) respecting nested (), {}, [], and strings
			pos = skipWhitespaceAndComments(src, pos + 1);
			let depthParen = 0;
			let depthBrace = 0;
			let depthBracket = 0;
			let foundThirdComma = false;

			while (pos < src.length) {
				const ch = src[pos]!;
				if (ch === '"' || ch === "'") {
					const str = readLuaString(src, pos);
					if (!str) break;
					pos = str.next;
					continue;
				}
				if (src.slice(pos, pos + 2) === "--") {
					const nl = src.indexOf("\n", pos);
					pos = nl === -1 ? src.length : nl + 1;
					continue;
				}
				if (ch === "(") depthParen++;
				else if (ch === ")") {
					if (depthParen === 0 && depthBrace === 0 && depthBracket === 0) break;
					depthParen--;
				} else if (ch === "{") depthBrace++;
				else if (ch === "}") depthBrace--;
				else if (ch === "[") depthBracket++;
				else if (ch === "]") depthBracket--;
				else if (ch === "," && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
					foundThirdComma = true;
					pos = skipWhitespaceAndComments(src, pos + 1);
					break;
				}
				pos++;
			}

			if (foundThirdComma) {
				const defLit = readLuaString(src, pos);
				if (defLit) {
					defaultValue = defLit.value;
				}
			}
		}

		calls.push({ file: relPath, key: keyLit.value, defaultValue });
	}

	return calls;
}

describe("i18n catalogs and Luau call sites", () => {
	const enRaw = readFileSync(join(ROOT, "locales/en.toml"), "utf8");
	const zhRaw = readFileSync(join(ROOT, "locales/zh-CN.toml"), "utf8");
	const enParsed = Bun.TOML.parse(enRaw);
	const zhParsed = Bun.TOML.parse(zhRaw);
	const enLeaves = flattenCatalog(enParsed);
	const zhLeaves = flattenCatalog(zhParsed);

	test("en.toml and zh-CN.toml have 100% key parity", () => {
		expect(enLeaves.size).toBeGreaterThan(200);
		const missingInZh = [...enLeaves.keys()].filter((k) => !zhLeaves.has(k));
		const extraInZh = [...zhLeaves.keys()].filter((k) => !enLeaves.has(k));
		expect(missingInZh).toEqual([]);
		expect(extraInZh).toEqual([]);
		expect(zhLeaves.size).toBe(enLeaves.size);
	});

	test("en.toml and zh-CN.toml have 100% placeholder parity and valid ICU syntax", () => {
		for (const [key, enVal] of enLeaves.entries()) {
			const zhVal = zhLeaves.get(key);
			expect(zhVal).toBeDefined();
			const enPlaceholders = extractPlaceholdersAndValidateIcu(enVal);
			const zhPlaceholders = extractPlaceholdersAndValidateIcu(zhVal!);
			expect([...zhPlaceholders].sort()).toEqual([...enPlaceholders].sort());
		}
	});

	test("every i18n.t() call across lib/*.luau, host.luau, and window.luau resolves in both catalogs and matches en.toml defaults", () => {
		const luauFiles = [
			...readdirSync(join(ROOT, "lib"))
				.filter((f) => f.endsWith(".luau"))
				.map((f) => `lib/${f}`),
			"host.luau",
			"window.luau",
		];

		const allCalls = luauFiles.flatMap((file) => extractI18nCalls(file));
		expect(allCalls.length).toBeGreaterThan(150);

		for (const call of allCalls) {
			expect(enLeaves.has(call.key)).toBe(true);
			expect(zhLeaves.has(call.key)).toBe(true);
			if (call.defaultValue !== undefined) {
				expect(call.defaultValue).toBe(enLeaves.get(call.key)!);
			}
		}
	});
});
