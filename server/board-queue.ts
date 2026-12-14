import type { BoardCard, BoardSnapshot } from "./types.ts";

/**
 * Serializes mutations per board path/spec so concurrent agents editing the same
 * Tern native Markdown board never collide or observe stale opaque card IDs.
 */
export class BoardQueue {
	private readonly tails = new Map<string, Promise<unknown>>();

	run<T>(boardKey: string, task: () => Promise<T>): Promise<T> {
		const key = boardKey.trim() || "__default__";
		const prev = this.tails.get(key) ?? Promise.resolve();
		const next = prev.then(task, task);
		const settled = next.then(
			() => undefined,
			() => undefined,
		);
		this.tails.set(key, settled);
		settled.finally(() => {
			if (this.tails.get(key) === settled) {
				this.tails.delete(key);
			}
		});
		return next;
	}
}

export function resolveCardInSnapshot(
	snapshot: BoardSnapshot,
	opts: { card_id?: string; card_match?: string },
): { card: BoardCard; laneTitle: string; laneId: string } {
	const all: Array<{ card: BoardCard; laneTitle: string; laneId: string }> = [];
	for (const lane of snapshot.lanes) {
		const laneTitle = lane.title || lane.id;
		for (const card of lane.cards) {
			all.push({ card, laneTitle, laneId: lane.id });
		}
	}

	if (opts.card_id) {
		const exact = all.find((x) => x.card.id === opts.card_id);
		if (exact) return exact;
		// Fall through to card_match if card_id went stale after an external reload.
		if (!opts.card_match) {
			throw new Error(
				`Card id "${opts.card_id}" was not found in board "${snapshot.path}" (board IDs refresh after external file reloads; pass card_match or re-read board).`,
			);
		}
	}

	if (opts.card_match) {
		const needle = opts.card_match.toLowerCase();
		const matches = all.filter((x) => x.card.text.toLowerCase().includes(needle));
		if (matches.length === 1) return matches[0]!;
		if (matches.length === 0) {
			throw new Error(`No card matching "${opts.card_match}" in board "${snapshot.path}".`);
		}
		const preview = matches
			.slice(0, 5)
			.map((m) => `${m.card.id}: "${m.card.text}" (${m.laneTitle})`)
			.join("; ");
		throw new Error(`Ambiguous card_match "${opts.card_match}" matched ${matches.length} cards: ${preview}`);
	}

	throw new Error("Either card_id or card_match is required.");
}
