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
	opts: { card?: string; card_id?: string; card_match?: string },
): { card: BoardCard; laneTitle: string; laneId: string } {
	const all: Array<{ card: BoardCard; laneTitle: string; laneId: string }> = [];
	for (const lane of snapshot.lanes) {
		const laneTitle = lane.title || lane.id;
		for (const card of lane.cards) {
			all.push({ card, laneTitle, laneId: lane.id });
		}
	}

	const rawCard = typeof opts.card === "string" ? opts.card.trim() : "";
	const cardId = typeof opts.card_id === "string" && opts.card_id.trim() ? opts.card_id.trim() : undefined;
	const cardMatch = typeof opts.card_match === "string" && opts.card_match.trim() ? opts.card_match.trim() : undefined;

	if (cardId) {
		const exact = all.find((x) => x.card.id === cardId);
		if (exact) return exact;
		// Fall through to card_match if card_id went stale after an external reload.
		if (!cardMatch && !rawCard) {
			throw new Error(
				`Card id "${cardId}" was not found in board "${snapshot.path}" (board IDs refresh after external file reloads; pass card_match or re-read board).`,
			);
		}
	}

	if (!cardId && rawCard) {
		const exact = all.find((x) => x.card.id === rawCard);
		if (exact) return exact;
	}

	const matchNeedle = cardMatch || rawCard;
	if (matchNeedle) {
		const needle = matchNeedle.toLowerCase();
		const matches = all.filter((x) => x.card.text.toLowerCase().includes(needle));
		if (matches.length === 1) return matches[0]!;
		if (matches.length === 0) {
			throw new Error(`No card matching "${matchNeedle}" in board "${snapshot.path}".`);
		}
		const preview = matches
			.slice(0, 5)
			.map((m) => `${m.card.id}: "${m.card.text}" (${m.laneTitle})`)
			.join("; ");
		throw new Error(`Ambiguous card_match "${matchNeedle}" matched ${matches.length} cards: ${preview}`);
	}

	throw new Error("Either card, card_id, or card_match is required.");
}
