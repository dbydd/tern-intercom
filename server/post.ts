import type { AgentRecord } from "./types.ts";

export interface PostStage {
	prompt?: string;
	text: string;
	targets: number[] | "@all";
}

type Handle = Pick<AgentRecord, "pane" | "alias">;

const MAX_TASKS = 16;
const TASK_TOKEN = "@task";

function countBackslashes(text: string, index: number): number {
	let count = 0;
	while (index - count > 0 && text[index - count - 1] === "\\") count++;
	return count;
}

function unescapeMentions(text: string): string {
	if (!text.includes("\\@")) return text;
	return text.replace(/\\+@?/g, run => run.endsWith("@") && run.length % 2 === 0 ? run.slice(1) : run);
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

// Match lib/chat_view.luau's ASCII boundaries. Skip prompts in the same pass
// that resolves addresses so that their contents can never trigger a delivery.
export function parsePost(body: string, agents: readonly Handle[]): { body: string; stages: PostStage[] } {
	let stage: PostStage = { text: "", targets: [] };
	const stages = [stage];
	const token = /[\w.-]+/y;
	let start = 0;
	for (let at = body.indexOf("@"); at >= 0; at = body.indexOf("@", at + 1)) {
		if ((at > 0 && /[\w.+-]/.test(body[at - 1]!)) || countBackslashes(body, at) % 2) continue;
		const open = at + TASK_TOKEN.length;
		if (body.startsWith(TASK_TOKEN, at) && (body[open] === "(" || body[open] === "（")) {
			if (stages.length > MAX_TASKS) throw new Error(`A post allows at most ${MAX_TASKS} tasks`);
			const close = findTaskEnd(body, open);
			if (close < 0) throw new Error(`Unbalanced @task(...) at offset ${at}`);
			const prompt = body.slice(open + 1, close).trim();
			if (!prompt) throw new Error(`Empty @task(...) prompt at offset ${at}`);
			stage.text = unescapeMentions(body.slice(start, at));
			stage = { prompt, text: "", targets: [] };
			stages.push(stage);
			start = close + 1;
			at = close;
			continue;
		}
		token.lastIndex = at + 1;
		const name = token.exec(body)?.[0].replace(/\.+$/, "");
		if (!name) continue;
		if (name === "all") {
			stage.targets = "@all";
			continue;
		}
		const agent = agents.find(a => a.alias === name || String(a.pane) === name);
		if (!agent) throw new Error(`Unknown mention @${name} in post`);
		if (stage.targets !== "@all" && !stage.targets.includes(agent.pane)) stage.targets.push(agent.pane);
	}
	stage.text = unescapeMentions(body.slice(start));
	return { body: start ? unescapeMentions(body) : stage.text, stages };
}
