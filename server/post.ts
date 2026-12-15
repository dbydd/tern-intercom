import type { AgentRecord } from "./types.ts";

export interface PostStage {
	prompt?: string;
	text: string;
	targets: number[] | "@all";
}

type Handle = Pick<AgentRecord, "pane" | "alias">;

interface TaskMarker {
	start: number;
	end: number;
	prompt: string;
}

// Mirrors Chat's `handle` cap; one post can launch a bounded sequence.
const MAX_TASKS = 16;
const TASK_TOKEN = "@task";

function countBackslashes(text: string, index: number): number {
	let count = 0;
	while (index - count > 0 && text[index - count - 1] === "\\") count++;
	return count;
}

// Chat skips `\@` escapes and mentions glued to an ASCII word, email or operator token.
function isMentionStart(text: string, at: number): boolean {
	if (countBackslashes(text, at) % 2 === 1) return false;
	if (at === 0) return true;
	const code = text.charCodeAt(at - 1);
	return !(
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 95 ||
		code === 46 ||
		code === 43 ||
		code === 45
	);
}

function isTokenCode(code: number): boolean {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 95 ||
		code === 46 ||
		code === 45
	);
}

// Chat reads `[%w_.-]*` after `@` and drops trailing dots.
function mentionToken(text: string, at: number): string {
	let end = at + 1;
	while (end < text.length && isTokenCode(text.charCodeAt(end))) end++;
	while (end > at + 1 && text.charCodeAt(end - 1) === 46) end--;
	return text.slice(at + 1, end);
}

function unescapeMentions(text: string): string {
	if (!text.includes("@")) return text;
	return text.replace(/(\\+)@/g, (match: string, slashes: string): string =>
		slashes.length % 2 === 1 ? slashes.slice(0, -1) + "@" : match,
	);
}

function findTaskEnd(text: string, open: number): number {
	const opener = text[open];
	const closer = opener === "(" ? ")" : "）";
	let depth = 1;
	for (let i = open + 1; i < text.length; i++) {
		const ch = text[i];
		if (ch !== opener && ch !== closer) continue;
		if (countBackslashes(text, i) % 2 === 1) continue;
		if (ch === opener) depth++;
		else if (--depth === 0) return i;
	}
	return -1;
}

function scanTasks(text: string): TaskMarker[] {
	const markers: TaskMarker[] = [];
	let at = text.indexOf("@");
	while (at >= 0) {
		if (
			isMentionStart(text, at) &&
			(text.startsWith(`${TASK_TOKEN}(`, at) || text.startsWith(`${TASK_TOKEN}（`, at))
		) {
			const open = at + TASK_TOKEN.length;
			const close = findTaskEnd(text, open);
			if (close < 0) throw new Error(`Unbalanced @task(...) in post at offset ${at}`);
			const prompt = text.slice(open + 1, close).trim();
			if (!prompt) throw new Error(`Empty @task(...) prompt in post at offset ${at}`);
			markers.push({ start: at, end: close + 1, prompt });
			if (markers.length > MAX_TASKS) {
				throw new Error(`A post allows at most ${MAX_TASKS} @task(...) stages`);
			}
			// Everything inside the prompt is plain task input, including nested markers.
			at = text.indexOf("@", close + 1);
			continue;
		}
		at = text.indexOf("@", at + 1);
	}
	return markers;
}

function stageTargets(text: string, agents: readonly Handle[]): number[] | "@all" {
	const panes: number[] = [];
	if (!text.includes("@")) return panes;
	const seen = new Set<number>();
	let broadcast = false;
	let at = text.indexOf("@");
	while (at >= 0) {
		if (!isMentionStart(text, at)) {
			at = text.indexOf("@", at + 1);
			continue;
		}
		const token = mentionToken(text, at);
		const end = at + 1 + token.length;
		at = text.indexOf("@", end > at + 1 ? end : at + 1);
		if (!token) continue;
		if (token === "all") {
			broadcast = true;
			continue;
		}
		// Resolve every mention even when @all already dominates, so typos never pass silently.
		const agent = agents.find((a) => a.alias === token || String(a.pane) === token);
		if (!agent) throw new Error(`Unknown mention @${token} in post`);
		if (!seen.has(agent.pane)) {
			seen.add(agent.pane);
			panes.push(agent.pane);
		}
	}
	return broadcast ? "@all" : panes;
}

function makeTextStage(text: string, agents: readonly Handle[]): PostStage {
	return { text: unescapeMentions(text), targets: stageTargets(text, agents) };
}

/**
 * Splits one shared board post into Chat-addressed text and ordered `@task(...)`
 * stages. Escapes are resolved once; markers stay in `body` and prompts are plain
 * input, so nested parentheses, mentions and `@task` never leak into targets.
 */
export function parsePost(
	body: string,
	agents: readonly Pick<AgentRecord, "pane" | "alias">[],
): { body: string; stages: PostStage[] } {
	const markers = scanTasks(body);
	const stages: PostStage[] = [makeTextStage(body.slice(0, markers[0]?.start ?? body.length), agents)];
	for (let i = 0; i < markers.length; i++) {
		const marker = markers[i]!;
		const end = markers[i + 1]?.start ?? body.length;
		const text = body.slice(marker.end, end);
		stages.push({ prompt: marker.prompt, text: unescapeMentions(text), targets: stageTargets(text, agents) });
	}
	return { body: unescapeMentions(body), stages };
}
