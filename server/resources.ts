import { basename } from "node:path";
import type {
	HubBoardSummary,
	HubResourceSummary,
	MessageResourceRef,
	TernResourceKind,
} from "./types.ts";

export const RESOURCE_KIND_ALIASES: Record<string, TernResourceKind> = {
	board: "board",
	kanban: "board",
	whiteboard: "whiteboard",
	wb: "whiteboard",
	canvas: "whiteboard",
	pane: "pane",
	term: "pane",
	terminal: "pane",
	doc: "doc",
	note: "doc",
	file: "doc",
	notebook: "notebook",
	nb: "notebook",
	browser: "browser",
	web: "browser",
	git: "git",
	db: "db",
	database: "db",
	session: "session",
};

const RESOURCE_TOKEN_RE =
	/([A-Za-z]+)(?:\.((?:[\w./:@~-]|[^\x00-\x7f\u00a0\u2000-\u206f\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65])+))?/uy;

function countBackslashes(text: string, index: number): number {
	let count = 0;
	while (index - count > 0 && text[index - count - 1] === "\\") count++;
	return count;
}

export function unescapeResourceRefs(text: string): string {
	if (!text.includes("\\#")) return text;
	return text.replace(/\\+#?/g, (run) => (run.endsWith("#") && run.length % 2 === 0 ? run.slice(1) : run));
}

export function normalizeResourceKind(raw: string): TernResourceKind | null {
	return RESOURCE_KIND_ALIASES[raw.trim().toLowerCase()] ?? null;
}

function splitTargetAndSubref(kind: TernResourceKind, ref: string | null): { target: string | null; subref: string | null } {
	if (!ref) return { target: null, subref: null };
	// Line number suffix on doc/file: #doc.README.md.L42 or #doc.README.md:42
	if (kind === "doc") {
		const lineDot = /^(.+)\.L(\d+)$/i.exec(ref);
		if (lineDot) return { target: lineDot[1]!, subref: `L${lineDot[2]!}` };
		const lineColon = /^(.+):(\d+)$/.exec(ref);
		if (lineColon) return { target: lineColon[1]!, subref: `L${lineColon[2]!}` };
		return { target: ref, subref: null };
	}
	// Selection suffix on pane: #pane.12.sel
	if (kind === "pane") {
		const selMatch = /^(.+)\.(sel|selection)$/i.exec(ref);
		if (selMatch) return { target: selMatch[1]!, subref: "sel" };
		return { target: ref, subref: null };
	}
	// Notebook cell suffix: #notebook.18.cell_3 or #notebook.18.3
	if (kind === "notebook") {
		const cellMatch = /^(.+)\.(cell_?\d+|\d+)$/i.exec(ref);
		if (cellMatch) return { target: cellMatch[1]!, subref: cellMatch[2]! };
		return { target: ref, subref: null };
	}
	// Whiteboard shape suffix: #whiteboard.14.shape_1
	if (kind === "whiteboard") {
		const dotIdx = ref.indexOf(".");
		if (dotIdx > 0 && dotIdx < ref.length - 1) {
			return { target: ref.slice(0, dotIdx), subref: ref.slice(dotIdx + 1) };
		}
		return { target: ref, subref: null };
	}
	// Board lane / card suffix: #board.TODO.md.Doing or #board.TODO.md.card_1
	if (kind === "board") {
		const mdSub = /^(.+\.md)\.(.+)$/i.exec(ref);
		if (mdSub) return { target: mdSub[1]!, subref: mdSub[2]! };
		return { target: ref, subref: null };
	}
	return { target: ref, subref: null };
}

export interface ParsedResourceToken {
	raw: string;
	kind: TernResourceKind;
	ref: string | null;
	target: string | null;
	subref: string | null;
}

export function parseSingleResourceRef(input: string): ParsedResourceToken | null {
	const cleaned = input.trim();
	if (!cleaned) return null;
	const withHash = cleaned.startsWith("#") ? cleaned : `#${cleaned}`;
	const found = parseResourceRefs(withHash);
	if (found.length === 0) return null;
	const first = found[0]!;
	return {
		raw: first.raw,
		kind: first.kind,
		ref: first.ref,
		target: first.target,
		subref: first.subref,
	};
}

export function parseResourceRefs(
	text: string,
	liveResources: readonly HubResourceSummary[] = [],
	cachedBoard?: HubBoardSummary | null,
): MessageResourceRef[] {
	const out: MessageResourceRef[] = [];
	const seen = new Set<string>();

	for (let hash = text.indexOf("#"); hash >= 0; hash = text.indexOf("#", hash + 1)) {
		if ((hash > 0 && /[\w.-]/.test(text[hash - 1]!)) || countBackslashes(text, hash) % 2 === 1) continue;
		RESOURCE_TOKEN_RE.lastIndex = hash + 1;
		const match = RESOURCE_TOKEN_RE.exec(text);
		if (!match) continue;
		const rawKind = match[1]!;
		const kind = normalizeResourceKind(rawKind);
		if (!kind) continue;

		let rawRef = match[2] ? match[2].replace(/[.:]+$/, "") : null;
		if (rawRef === "") rawRef = null;
		const raw = rawRef ? `#${rawKind}.${rawRef}` : `#${rawKind}`;
		const canonicalKey = `${kind}:${(rawRef ?? "").toLowerCase()}`;
		if (seen.has(canonicalKey)) continue;
		seen.add(canonicalKey);

		const { target, subref } = splitTargetAndSubref(kind, rawRef);
		const resolved = resolveAgainstLive(kind, target, subref, liveResources, cachedBoard);
		out.push({
			raw,
			kind,
			ref: rawRef,
			target,
			subref,
			resolved: resolved !== null,
			...(resolved ? {
				label: resolved.label,
				pane: resolved.pane ?? null,
				path: resolved.path ?? null,
				detail: resolved.detail ?? null,
			} : {}),
		});
	}
	return out;
}

function resolveAgainstLive(
	kind: TernResourceKind,
	target: string | null,
	subref: string | null,
	liveResources: readonly HubResourceSummary[],
	cachedBoard?: HubBoardSummary | null,
): { label: string; pane?: number | null; path?: string | null; detail?: string | null } | null {
	const candidates = liveResources.filter((r) => r.kind === kind);
	const tLower = target?.toLowerCase() ?? null;

	// Exact match by id, pane, title, or basename(path)
	if (tLower) {
		const exact = candidates.find((r) => {
			if (r.id.toLowerCase() === `#${kind}.${tLower}` || r.id.toLowerCase() === tLower) return true;
			if (r.pane != null && String(r.pane) === target) return true;
			if (r.label.toLowerCase() === tLower) return true;
			if (r.path && (r.path.toLowerCase() === tLower || basename(r.path).toLowerCase() === tLower)) return true;
			return false;
		});
		if (exact) {
			return {
				label: subref ? `${exact.label} · ${subref}` : exact.label,
				pane: exact.pane ?? null,
				path: exact.path ?? null,
				detail: exact.detail ?? null,
			};
		}
		// Board lane/card shorthand: #board.Todo or #board.Wishlist against cachedBoard
		if (kind === "board" && cachedBoard) {
			const lane = cachedBoard.lanes.find((l) => l.title.toLowerCase() === tLower);
			if (lane) {
				return {
					label: `${basename(cachedBoard.path)} · ${lane.title}`,
					path: cachedBoard.path,
					detail: `${lane.count} cards`,
				};
			}
		}
		return null;
	}

	// Bare kind (#board, #whiteboard, #notebook, #browser, #git, #db) -> resolve to first/default live resource
	if (candidates.length > 0) {
		const first = candidates[0]!;
		return {
			label: first.label,
			pane: first.pane ?? null,
			path: first.path ?? null,
			detail: first.detail ?? null,
		};
	}
	if (kind === "board" && cachedBoard) {
		return {
			label: basename(cachedBoard.path),
			path: cachedBoard.path,
			detail: `${cachedBoard.open_count} open · ${cachedBoard.done_count} done`,
		};
	}
	return null;
}

export function formatResourcesForPush(resources: readonly MessageResourceRef[] | undefined): string[] {
	if (!resources || resources.length === 0) return [];
	return resources.map((r) => {
		const infoParts: string[] = [];
		if (r.label) infoParts.push(r.label);
		if (r.pane != null) infoParts.push(`pane ${r.pane}`);
		if (r.path) infoParts.push(r.path);
		if (r.detail) infoParts.push(r.detail);
		const info = infoParts.length > 0 ? ` -> ${infoParts.join(" · ")}` : "";
		const readHint =
			r.kind === "board"
				? `intercom_board_read`
				: r.kind === "whiteboard"
					? `intercom_whiteboard(op="read")`
					: `intercom_resource_read(ref="${r.raw}")`;
		return `[Resource ${r.raw}${info} · inspect via ${readHint}]`;
	});
}
