import { describe, expect, test } from "bun:test";
import { parsePost } from "../../server/post.ts";

const LEFT = 56938381443084;
const RIGHT = 56938381443096;
const REVIEWER = 56938381443108;
const agents = [
	{ pane: LEFT, alias: "left" },
	{ pane: RIGHT, alias: "right" },
	{ pane: REVIEWER, alias: "reviewer" },
	{ pane: 42, alias: null },
];

function tasks(count: number): string {
	return Array.from({ length: count }, (_, i) => `@task(t${i})`).join(" ");
}

describe("parsePost stages", () => {
	test("splits the documented sequential example", () => {
		const body = "首先是@task(查原因)，然后是@task(修复)，@reviewer 注意一下。";
		expect(parsePost(body, agents)).toEqual({
			body,
			stages: [
				{ text: "首先是", targets: [] },
				{ prompt: "查原因", text: "，然后是", targets: [] },
				{ prompt: "修复", text: "，@reviewer 注意一下。", targets: [REVIEWER] },
			],
		});
	});

	test("always keeps the leading stage and preserves text whitespace", () => {
		const body = "@task(left)  x  @task(42) y ";
		expect(parsePost(body, agents)).toEqual({
			body,
			stages: [
				{ text: "", targets: [] },
				{ prompt: "left", text: "  x  ", targets: [] },
				{ prompt: "42", text: " y ", targets: [] },
			],
		});
	});

	test("trims prompts and accepts fullwidth delimiters", () => {
		const body = "@task（  查原因  ）然后 @right 看";
		expect(parsePost(body, agents)).toEqual({
			body,
			stages: [
				{ text: "", targets: [] },
				{ prompt: "查原因", text: "然后 @right 看", targets: [RIGHT] },
			],
		});
	});

	test("handles nested parentheses and keeps nested markers in prompts", () => {
		expect(parsePost("@task(a (b) c) tail", agents).stages[1]).toEqual({
			prompt: "a (b) c",
			text: " tail",
			targets: [],
		});
		expect(parsePost("@task（查（原因））x", agents).stages[1]).toEqual({
			prompt: "查（原因）",
			text: "x",
			targets: [],
		});
		expect(parsePost("@task(A @task(B)) x @left", agents).stages).toEqual([
			{ text: "", targets: [] },
			{ prompt: "A @task(B)", text: " x @left", targets: [LEFT] },
		]);
	});

	test("escaped delimiters do not close or open the prompt", () => {
		expect(parsePost(String.raw`@task(fix \) now) rest`, agents).stages[1]).toEqual({
			prompt: String.raw`fix \) now`,
			text: " rest",
			targets: [],
		});
		expect(parsePost(String.raw`@task(a \( b) c`, agents).stages[1]).toEqual({
			prompt: String.raw`a \( b`,
			text: " c",
			targets: [],
		});
		expect(parsePost(String.raw`@task(x \\) y) tail`, agents).stages[1]).toEqual({
			prompt: String.raw`x \\`,
			text: " y) tail",
			targets: [],
		});
	});

	test("rejects empty, unbalanced and oversized task lists", () => {
		for (const body of ["@task()", "@task( )", "@task（  ）"]) {
			expect(() => parsePost(body, agents)).toThrow(/Empty @task/);
		}
		for (const body of ["@task(foo", "@task(a (b) c", "@task（foo", String.raw`@task(a \) b`]) {
			expect(() => parsePost(body, agents)).toThrow(/Unbalanced @task/);
		}
		expect(parsePost(tasks(16), agents).stages).toHaveLength(17);
		expect(() => parsePost(tasks(17), agents)).toThrow(/at most 16/);
		expect(() => parsePost("@task(ok) @task(late", agents)).toThrow(/Unbalanced @task/);
		expect(() => parsePost("@task(ok) @task()", agents)).toThrow(/Empty @task/);
	});
});

describe("parsePost targets", () => {
	test("resolves aliases and numeric panes, deduping in appearance order", () => {
		const result = parsePost(`@right @${LEFT} @left @right hi`, agents);
		expect(result.stages).toEqual([{ text: `@right @${LEFT} @left @right hi`, targets: [RIGHT, LEFT] }]);
		expect(parsePost("@42 你好", agents).stages[0]!.targets).toEqual([42]);
	});

	test("routes Chinese aliases independently of punctuation, escapes, shared prefixes and pane IDs", () => {
		const peers = [
			{ pane: LEFT, alias: "小基" }, { pane: RIGHT, alias: "小基米" },
			{ pane: REVIEWER, alias: "大笨龙" }, { pane: 42, alias: "dev龙" },
		];
		const body = `请@小基米，找@大笨龙。 @${RIGHT} @dev龙！ \\@小基`;
		expect(parsePost(body, peers).stages[0]!.targets).toEqual([RIGHT, REVIEWER, 42]);
		expect(parsePost("@小基米 @all", peers).stages[0]!.targets).toBe("@all");
		expect(parsePost("@task(问@小基) @大笨龙", peers).stages[1]!.targets).toEqual([REVIEWER]);
		expect(() => parsePost("@小基米甲", peers)).toThrow(/Unknown mention @小基米甲/);
	});

	test("broadcast dominates but every other mention is still validated", () => {
		expect(parsePost("@all @left", agents).stages[0]!.targets).toBe("@all");
		expect(parsePost("@left @all @right", agents).stages[0]!.targets).toBe("@all");
		expect(parsePost("@all @task(x)", agents)).toEqual({
			body: "@all @task(x)",
			stages: [
				{ text: "@all ", targets: "@all" },
				{ prompt: "x", text: "", targets: [] },
			],
		});
		expect(parsePost("@task(x) @all", agents).stages[1]!.targets).toBe("@all");
		expect(() => parsePost("@all @missing", agents)).toThrow(/Unknown mention @missing/);
	});

	test("mirrors Chat boundaries: CJK, email, bare @, ASCII glue and trailing dots", () => {
		const body = "无 @ 仅留言 user@site.org foo.bar@left x@left +@left 请@left看 @left... @.";
		expect(parsePost(body, agents)).toEqual({
			body,
			stages: [{ text: body, targets: [LEFT] }],
		});
		expect(() => parsePost("@Right hi", agents)).toThrow(/Unknown mention @Right/);
	});

	test("only each stage's own mentions are targeted", () => {
		const result = parsePost("@left first @task(p) @right second", agents);
		expect(result.stages).toEqual([
			{ text: "@left first ", targets: [LEFT] },
			{ prompt: "p", text: " @right second", targets: [RIGHT] },
		]);
	});

	test("unknown mentions fail in any stage", () => {
		expect(() => parsePost("hi @missing", agents)).toThrow(/Unknown mention @missing/);
		expect(() => parsePost("@missing @task(ok)", agents)).toThrow(/Unknown mention @missing/);
		expect(() => parsePost("@task(ok) @missing", agents)).toThrow(/Unknown mention @missing/);
		expect(() => parsePost("@note hi", agents)).toThrow(/Unknown mention @note/);
	});
});

describe("parsePost escapes and triggers", () => {
	test("odd backslashes hide a mention and unescape once; even ones expose it", () => {
		const body = String.raw`\@left \\@right \\\@reviewer`;
		const expected = String.raw`@left \\@right \\@reviewer`;
		expect(parsePost(body, agents)).toEqual({
			body: expected,
			stages: [{ text: expected, targets: [RIGHT] }],
		});
	});

	test("task markers need an unescaped token followed immediately by a delimiter", () => {
		expect(parsePost(String.raw`\@task(left) hi`, agents)).toEqual({
			body: "@task(left) hi",
			stages: [{ text: "@task(left) hi", targets: [] }],
		});
		expect(parsePost(String.raw`\\@task(right) hi`, agents)).toEqual({
			body: String.raw`\\@task(right) hi`,
			stages: [
				{ text: String.raw`\\`, targets: [] },
				{ prompt: "right", text: " hi", targets: [] },
			],
		});
		expect(parsePost("foo@task(left) hi", agents)).toEqual({
			body: "foo@task(left) hi",
			stages: [{ text: "foo@task(left) hi", targets: [] }],
		});
		expect(() => parsePost("@task hi", agents)).toThrow(/Unknown mention @task/);
		expect(() => parsePost("@Task(left) hi", agents)).toThrow(/Unknown mention @Task/);
		expect(() => parsePost("@tasks(left) hi", agents)).toThrow(/Unknown mention @tasks/);
	});

	test("plain text and code-like parentheses never start a task", () => {
		const body = "看一下 foo(bar) 即可";
		expect(parsePost(body, agents)).toEqual({
			body,
			stages: [{ text: body, targets: [] }],
		});
		expect(parsePost("", agents)).toEqual({ body: "", stages: [{ text: "", targets: [] }] });
	});

	test("task prompts are plain input for mentions and nested tasks", () => {
		expect(parsePost("@task(ask @missing and @all) @left", agents).stages).toEqual([
			{ text: "", targets: [] },
			{ prompt: "ask @missing and @all", text: " @left", targets: [LEFT] },
		]);
	});
});

describe("parsePost Carly recipient", () => {
	test("marks explicit @carly without changing the shape of agent targets", () => {
		expect(parsePost("@carly hi", agents)).toEqual({
			body: "@carly hi",
			stages: [{ text: "@carly hi", targets: [], carly: true }],
		});
		expect(parsePost("@right @carly @left", agents).stages).toEqual([
			{ text: "@right @carly @left", targets: [RIGHT, LEFT], carly: true },
		]);
		const nonCarly = parsePost("@right @all hi", agents).stages[0]!;
		expect(nonCarly.targets).toBe("@all");
		expect("carly" in nonCarly).toBe(false);
		const noteStage = parsePost("plain note", agents).stages[0]!;
		expect(noteStage.targets).toEqual([]);
		expect("carly" in noteStage).toBe(false);
		expect(parsePost("@all @carly hi", agents).stages).toEqual([
			{ text: "@all @carly hi", targets: "@all", carly: true },
		]);
		expect(parsePost("@carly @all hi", agents).stages).toEqual([
			{ text: "@carly @all hi", targets: "@all", carly: true },
		]);
		expect(parsePost("@all hi @carly", agents).stages).toEqual([
			{ text: "@all hi @carly", targets: "@all", carly: true },
		]);
	});

	test("recognizes CJK boundaries and duplicates as one explicit Carly recipient", () => {
		expect(parsePost("请@carly看看，再问@carly。", agents).stages).toEqual([
			{ text: "请@carly看看，再问@carly。", targets: [], carly: true },
		]);
		expect(parsePost("@carly @carly @right @carly", agents).stages).toEqual([
			{ text: "@carly @carly @right @carly", targets: [RIGHT], carly: true },
		]);
		expect(parsePost("@carly... hi", agents).stages).toEqual([
			{ text: "@carly... hi", targets: [], carly: true },
		]);
	});

	test("does not treat escaped, email or task-prompt Carly as explicit recipients", () => {
		expect(parsePost(String.raw`\@carly hi`, agents)).toEqual({
			body: "@carly hi",
			stages: [{ text: "@carly hi", targets: [] }],
		});
		expect(parsePost("user@carly x@carly @carly", agents).stages).toEqual([
			{ text: "user@carly x@carly @carly", targets: [], carly: true },
		]);
		expect(parsePost("user@carly x@carly", agents)).toEqual({
			body: "user@carly x@carly",
			stages: [{ text: "user@carly x@carly", targets: [] }],
		});
		expect(parsePost("@task(ask @carly) hi @carly", agents).stages).toEqual([
			{ text: "", targets: [] },
			{ prompt: "ask @carly", text: " hi @carly", targets: [], carly: true },
		]);
		expect(parsePost("@carly @task(x) @carly", agents).stages).toEqual([
			{ text: "@carly ", targets: [], carly: true },
			{ prompt: "x", text: " @carly", targets: [], carly: true },
		]);
	});

	test("rejects unknown Carly-like tokens case-sensitively", () => {
		expect(() => parsePost("@Carly hi", agents)).toThrow(/Unknown mention @Carly/);
		expect(() => parsePost("@carly2 hi", agents)).toThrow(/Unknown mention @carly2/);
		expect(() => parsePost("@carlyx hi", agents)).toThrow(/Unknown mention @carlyx/);
	});
});
