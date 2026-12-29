/** The sidebar's good and bad lines, for results of the real checks with a fake judge. */
import { describe, expect, test } from "bun:test";
import {
	acceptance,
	antiSlop,
	consult,
	courseCheck,
	planReview,
	reaim,
	requirements,
	review,
	searchRelevance,
	textReview,
	triage,
	type ActivityDeps,
} from "../src/activities.js";
import { factCheck } from "../src/factCheck.js";
import { issueWork } from "../src/issueWork.js";
import { pointsOf } from "../src/points.js";
import { freshState, registerTask, sha256, type JevState } from "../src/state.js";
import { todoWork } from "../src/todoWork.js";
import type { ToolOutcome } from "../src/types.js";
import {
	answeringJudge,
	boundaryConfig,
	cleanProtocolAnswers,
	failingJudge,
	type FakeAnswerSource,
} from "./helpers.js";

type Table = Record<string, FakeAnswerSource>;

const yes = { probability: 0.95 };
const no = { probability: 0.05 };
const undecided = { probability: 0.5 };

const REQUEST = "Add a --dry-run flag to the export command and document it.";
const FLAG = "The export command has a --dry-run flag";
const DOCS = "The usage text describes --dry-run";

const depsFor = (table: Table, plan: string | null = null): ActivityDeps => ({
	judge: answeringJudge(table).judge,
	config: boundaryConfig(),
	readArtifact: async () => plan,
});

/** A session with a registered task and, if given, its approved requirements. */
const sessionWith = (...approved: string[]): JevState => {
	const state = freshState();
	state.request = { text: REQUEST, weight: "judged" };
	const task = registerTask(state, REQUEST);
	if (approved.length > 0)
		state.requirementsApproval = { taskFingerprint: task.fingerprint, items: approved };
	return state;
};

const SYMBOLS = { success: "✓", error: "✗", warning: "!" };
const linesOf = (check: string, outcome: ToolOutcome, args?: unknown): string[] =>
	pointsOf(check, outcome, args).map(({ tone, text }) => `${SYMBOLS[tone]} ${text}`);

describe("planning", () => {
	test("requirements: items, missing needs and whether they cover the request", async () => {
		const args = {
			items: [
				{ text: FLAG, source: "Add a --dry-run flag" },
				{ text: "The release notes are in French", source: "document it" },
				{ text: "The flag is easy to find", source: "document it" },
			],
			candidateNeeds: [DOCS, "The flag has a short form"],
		};
		const table = {
			item_1: yes,
			item_2: no,
			item_3: undecided,
			need_1: yes,
			need_2: undecided,
			coverage: no,
		};
		const outcome = await requirements(depsFor(table), sessionWith(), args);
		expect(linesOf("jev_requirements", outcome, args)).toEqual([
			"✗ doesn't fit your request: The release notes are in French",
			`✗ missing: ${DOCS}`,
			"✗ doesn't cover your whole request",
			"! may not fit your request: The flag is easy to find",
			"! maybe missing: The flag has a short form",
			`✓ ${FLAG}`,
		]);
	});

	test("plan review: steps to revise and why, then how the whole plan fits", async () => {
		let plan = "# Plan\n\n## Flag\nAdd the flag.\n\n## Docs\nDescribe the flag.\n";
		const state = sessionWith(FLAG, DOCS);
		const steps = [
			{ id: "flag", summary: "Add the flag to the export command", requirement: FLAG },
			{ id: "docs", summary: "Describe the flag in the usage text", requirement: DOCS },
		];
		const evidence = [{ kind: "user", quote: REQUEST }];
		const run = async (table: Table, args: Record<string, unknown>) =>
			linesOf(
				"jev_plan_review",
				await planReview(depsFor(table, plan), state, { evidence, ...args }),
				args,
			);

		const outline = { outline_requirement_1: yes, outline_step_1: yes };
		const revised = { ...steps[1]!, summary: "Describe the flag in --help" };
		expect(
			await run(
				{ ...outline, outline_requirement_2: no, outline_step_2: no },
				{ phase: "outline", steps },
			),
		).toEqual([
			`✗ not covered: ${DOCS}`,
			"✗ needs revision: Describe the flag in the usage text",
			"✓ Add the flag to the export command",
		]);
		expect(
			await run(
				{ ...outline, outline_requirement_2: yes, outline_step_2: yes },
				{ phase: "outline", steps: [steps[0], revised] },
			),
		).toEqual(["✓ Add the flag to the export command", "✓ Describe the flag in --help"]);

		const topics = [
			{ id: "flag", section: "## Flag\nAdd the flag.", requirement: FLAG, paths: ["cli.ts"] },
			{ id: "docs", section: "## Docs\nDescribe the flag.", requirement: DOCS, paths: ["cli.ts"] },
		];
		const tested = topics.map(topic => ({ ...topic, paths: ["cli.ts", "cli.test.ts"] }));
		const detail = { phase: "detail", plan: "local://plan.md" };
		expect(
			await run(
				{ detail_1: { label: "missing_check" }, detail_2: { label: "ready", confidence: 0.4 } },
				{ ...detail, topics },
			),
		).toEqual([`✗ no check: ${FLAG}`, `! unclear: ${DOCS}`]);
		expect(
			await run({ detail: { label: "missing_operation" } }, { ...detail, topic: topics[0] }),
		).toEqual([`✗ no concrete change: ${FLAG}`]);
		expect(
			await run(
				{ detail_1: { label: "ready" }, detail_2: { label: "ready" } },
				{ ...detail, topics: tested },
			),
		).toEqual([`✓ ready: ${FLAG}`, `✓ ready: ${DOCS}`]);
		// It is approved already.
		expect(await run({}, { ...detail, topic: tested[0] })).toEqual([`✓ ready: ${FLAG}`]);

		const finalize = { phase: "finalize", plan: "local://plan.md" };
		expect(await run({ finalize_consistency: undecided, finalize_scope: yes }, finalize)).toEqual([
			"! the steps may contradict each other",
			"✓ adds nothing beyond the approved steps",
		]);
		plan += "\n## Summary\nOne flag, documented.\n";
		expect(await run({ finalize_consistency: yes, finalize_scope: yes }, finalize)).toEqual([
			"✓ the steps fit together",
			"✓ adds nothing beyond the approved steps",
		]);
	});

	test.each([
		[yes, yes, ["✓ development task", "✓ written for readers outside the project"]],
		[no, no, ["✓ simple task, needs no plan"]],
		[undecided, no, ["! may ask for a change to the project"]],
	])("triage: what kind of task it is", async (development, external, lines) => {
		const state = freshState();
		state.request = { text: REQUEST, weight: "judged" };
		const table = { needs_development: development, external_deliverable: external };
		const outcome = await triage(depsFor(table), state, { request: REQUEST });
		expect(linesOf("jev_triage", outcome)).toEqual(lines);
		expect(linesOf("jev.auto-triage", outcome)).toEqual(lines);
	});

	test.each([
		[yes, "✓ new direction: Build a dashboard instead."],
		[no, "✗ doesn't replace the task"],
	])("re-aim: whether the task changes", async (answer, line) => {
		const state = sessionWith();
		const interjection = "Build a dashboard instead.";
		state.request = { text: interjection, weight: "judged" };
		const args = { interjection, evidence: [{ kind: "user", quote: interjection }] };
		expect(
			linesOf("jev_reaim", await reaim(depsFor({ reaim: answer }), state, args), args),
		).toEqual([line]);
	});
});

/** The answers that name the evidence for one requirement. */
const basis = (index: number, execution: string): Table => ({
	[`requirement_${index}_execution`]: { label: execution },
	[`requirement_${index}_code`]: { label: "evidence_1" },
});

const actionLines = (details: Record<string, unknown>): string[] =>
	linesOf("jev.diagnostic", { ok: true, text: "", details });

describe("finished work", () => {
	const code = { kind: "code", source: "/repo/src/cli.ts", quote: "flags.add('--dry-run')" };
	const passed = { kind: "execution", quote: "bun test cli.test.ts\n3 pass" };
	const failed = { kind: "execution", quote: "Failed: bash bun test docs.test.ts\n1 fail" };

	test("acceptance without a plan: each requirement, and why it isn't shown", async () => {
		const [writes, names, exits] = [
			"It writes no files",
			"It names the files it would write",
			"It exits with 0",
		];
		const args = { aspect: "outcome", evidence: [code, passed, failed] };
		const table = {
			requirement_1: { label: "observed" },
			...basis(1, "evidence_2"),
			requirement_2: { label: "deviates" },
			...basis(2, "evidence_2"),
			requirement_3: { label: "not_observed" },
			...basis(3, "none"),
			requirement_4: { label: "observed" },
			...basis(4, "evidence_3"),
		};
		const outcome = await acceptance(depsFor(table), sessionWith(FLAG, writes, names, exits), args);
		const lines = [
			`✗ not met: ${writes}`,
			`! no evidence: ${names}`,
			`! a command failed: ${exits}`,
			`✓ ${FLAG}`,
		];
		expect(linesOf("jev_acceptance", outcome, args)).toEqual(lines);
		// An automatic check has no arguments.
		expect(linesOf("jev.acceptance", outcome)).toEqual(lines);
	});

	test("acceptance of a plan: its tasks, the parts together, and code to cut", async () => {
		const plan = "## Flag\nAdd the flag.";
		const state = sessionWith(FLAG);
		state.plan = {
			taskFingerprint: state.task!.fingerprint,
			planUrl: "local://plan.md",
			planDigest: sha256(plan),
		};
		state.planTopics = [{ id: "flag", section: plan, requirement: FLAG, paths: ["cli.ts"] }];
		const args = { aspect: "outcome", evidence: [code, passed] };
		const run = async (table: Table) =>
			linesOf("jev_acceptance", await acceptance(depsFor(table, plan), state, args), args);
		const task = {
			task_definition: { label: "checkable" },
			task_review: { label: "observed" },
			task_basis: { label: "evidence_2" },
			cleanup_evidence_1: { label: "none" },
			integration: { label: "observed" },
			integration_basis: { label: "evidence_2" },
		};
		expect(await run(task)).toEqual([`✓ ${FLAG}`, "✓ the parts work together"]);
		expect(
			await run({
				...task,
				integration: { label: "not_observed" },
				integration_basis: { label: "none" },
				cleanup_evidence_1: { label: "unnecessary_abstraction" },
			}),
		).toEqual([
			"! not shown that the parts work together",
			"! could be simpler: cli.ts",
			`✓ ${FLAG}`,
		]);
		expect(await run({ ...task, task_review: { label: "deviates" } })).toEqual([
			`✗ not met: ${FLAG}`,
		]);
	});

	test("business acceptance: the claim, and evidence that is only told", async () => {
		const state = sessionWith();
		state.planTopics = [DOCS, FLAG].map((requirement, index) => ({
			id: `t${index}`,
			section: requirement,
			requirement,
			paths: ["cli.ts"],
		}));
		const args = {
			aspect: "business",
			claim: "The export can be tried without risk",
			evidence: [code, passed],
		};
		const table = {
			acceptance: { label: "serves_business_need" },
			execution_evidence: no,
			code_evidence: yes,
			topic_1: no,
			topic_1_execution: { label: "evidence_2" },
			topic_1_code: { label: "evidence_1" },
			topic_2: yes,
			topic_2_execution: { label: "none" },
			topic_2_code: { label: "evidence_1" },
		};
		expect(linesOf("jev_acceptance", await acceptance(depsFor(table), state, args), args)).toEqual([
			`! no evidence: ${DOCS}`,
			`! no evidence: ${FLAG}`,
			"! no command output quoted",
			"✓ serves your need: The export can be tried without risk",
		]);
		const design = { ...args, aspect: "architecture", claim: "New formats need no new flag" };
		const defect = { ...table, acceptance: { label: "architecture_defect" } };
		expect(
			linesOf("jev_acceptance", await acceptance(depsFor(defect), state, design), design)[0],
		).toBe("✗ design defect: New formats need no new flag");
	});

	test.each([
		["sound", "✓ safe to keep: Empty exports are handled"],
		["defect", "✗ has a defect: Empty exports are handled"],
		["unsupported", "! may not be safe: Empty exports are handled"],
	])("review %s: whether the change can stay", async (label, line) => {
		const args = {
			kind: "diff",
			target: "cli.ts",
			claim: "Empty exports are handled",
			evidence: [code, passed],
		};
		const outcome = await review(depsFor({ review: { label } }), sessionWith(), args);
		expect(linesOf("jev_review", outcome, args)).toEqual([line]);
	});

	test.each([
		["on_course", "✓ on course: Adding the flag"],
		["off_course", "✗ off course: Adding the flag"],
		["unclear", "! maybe off course: Adding the flag"],
	])("course check %s: whether the work follows the plan", async (label, line) => {
		const state = sessionWith(FLAG);
		state.plan = {
			taskFingerprint: state.task!.fingerprint,
			planUrl: "local://plan.md",
			planDigest: sha256("plan"),
		};
		state.planTopics = [{ id: "flag", section: "Flag", requirement: FLAG, paths: ["cli.ts"] }];
		const args = { claim: "Adding the flag" };
		const outcome = await courseCheck(depsFor({ course: { label } }, "plan"), state, args);
		expect(linesOf("jev_course_check", outcome, args)).toEqual([line]);
	});

	test("action check: only what is wrong, because the result names the action", () => {
		expect(actionLines({ approved: true, label: "on_course" })).toEqual([]);
		expect(actionLines({ approved: false, kind: "defect" })).toEqual([
			"✗ not part of the approved task",
		]);
		expect(actionLines({ approved: false, kind: "unclear" })).toEqual([
			"! may not be part of the approved task",
		]);
		expect(actionLines({ approved: false, kind: "unclear", antiSlopRequired: true })).toEqual([
			"! may have sent text that Jev didn't review",
		]);
	});
});

describe("questions and texts", () => {
	const boolean = { mode: "boolean", trueMeaning: "ready", falseMeaning: "not ready" };
	const choice = {
		mode: "choice",
		alternatives: [
			{ label: "keep", meaning: "Keep the old parser" },
			{ label: "replace", meaning: "Write a new parser" },
		],
	};
	const score = { mode: "score", criteria: ["Too risky", "Some risk", "No risk"] };
	test.each([
		[boolean, yes, "✓ yes: Is it ready?"],
		[boolean, no, "✓ no: Is it ready?"],
		[boolean, undecided, "! unclear: Is it ready?"],
		[choice, { label: "keep" }, "✓ keep: Keep the old parser"],
		[choice, { label: "keep", confidence: 0.4 }, "! maybe keep: Keep the old parser"],
		[score, { score: 1.1 }, "✓ closest to: Some risk"],
		[score, { score: 1.9, confidence: 0.4 }, "! maybe closest to: No risk"],
	])("consult: the answer", async (mode, answer, line) => {
		const args = { ...mode, question: "Is it ready?", context: "All tests pass." };
		const outcome = await consult(depsFor({ consult: answer }), sessionWith(), args);
		expect(linesOf("jev_consult", outcome, args)).toEqual([line]);
	});

	test.each([
		[{ label: "candidate_1" }, "✓ Bun docs: explains the test flags"],
		[{ label: "candidate_1", confidence: 0.4 }, "! may answer the query: Bun docs"],
		[{ label: "none_relevant" }, "✗ none of the results answers the query"],
		[{ label: "none_relevant", confidence: 0.4 }, "! a result may answer the query"],
	])("search relevance: the result to use", async (answer, line) => {
		const args = {
			query: "bun test flags",
			candidates: [
				{ title: "Bun docs", evidence: "bun test --watch", reason: "explains the test flags" },
				{ title: "A blog", evidence: "Bun is fast", reason: "mentions Bun" },
			],
		};
		const outcome = await searchRelevance(depsFor({ candidate: answer }), sessionWith(), args);
		expect(linesOf("jev_search_relevance", outcome, args)).toEqual([line]);
	});

	test("text review: the fragments that break a rule, and the rules that hold", async () => {
		const args = {
			text: "We leverage synergies.\n\nIt works.",
			rules: [
				{ class: "jargon", rule: "Use plain words.", scope: "fragment" },
				{ class: "tense", rule: "Use the present tense.", scope: "fragment" },
				{ class: "length", rule: "Keep it short." },
			],
		};
		const table = {
			fragment_1_1: yes,
			fragment_1_2: no,
			fragment_2_1: no,
			fragment_2_2: undecided,
			text_rule_1: no,
			text_rule_3: no,
		};
		const outcome = await textReview(depsFor(table), sessionWith(), args);
		expect(linesOf("jev_text_review", outcome, args)).toEqual([
			'✗ jargon: "We leverage synergies."',
			'! maybe tense: "It works."',
			"✓ Keep it short.",
		]);
	});

	test("anti-slop: what to fix, or that it reads well", async () => {
		const state = freshState();
		state.request = { text: "Write the launch memo", weight: "judged" };
		registerTask(state, "Write the launch memo", true);
		const claim = "The launch is on 1 March.";
		const args = {
			artifact: claim,
			language: "en",
			register: "plain English",
			purpose: "announce the launch",
			audience: "customers",
			rules: [{ class: "tone", rule: "Stay neutral." }],
			claims: [
				{
					id: "date",
					text: claim,
					kind: "fact",
					evidence: [{ kind: "documentation", quote: "Launch: 1 March.", sourceClass: "official" }],
				},
			],
		};
		const clean = {
			...cleanProtocolAnswers(),
			language_1: no,
			meta_1: no,
			relevance_1: { label: "serves" },
			rule_1_1: no,
			claim_1: { label: "supported" },
		};
		const run = async (table: Table) =>
			linesOf("jev_anti_slop", await antiSlop(depsFor(table), state, args), args);
		expect(await run(clean)).toEqual([`✓ ${claim}`, "✓ reads well"]);
		expect(await run({ ...clean, rule_1_1: yes, claim_1: { label: "refuted" } })).toEqual([
			`✗ contradicted claim: "${claim}"`,
			`! register violation: "${claim}"`,
		]);
	});

	test("fact-check: each claim, what is off topic, and whether it answers the owner", async () => {
		const source = "Latency fell from 80 ms to 60 ms.";
		const args = {
			artifact: "Latency fell by 25%.\n\nIt also fell for uploads.\n\nThe office moved.",
			claims: [
				{ statement: "Latency fell by 25%.", evidence: [{ source: "bench.md", quote: source }] },
				{
					statement: "Upload latency fell.",
					quote: "It also fell for uploads.",
					evidence: [{ source: "bench.md", quote: "uploads: 40 ms" }],
				},
				{ statement: "The office moved.", evidence: [] },
			],
		};
		const table = {
			coverage: { label: "incomplete" },
			objective: { label: "partial" },
			// One line per claim, so only the worse problem of these two shows.
			fact_0: { label: "contradicted" },
			relevance_0: { label: "extraneous" },
			fact_1: { label: "supported" },
			relevance_1: { label: "relevant" },
			fact_2: { label: "supported" },
			relevance_2: { label: "extraneous" },
			section_0: { label: "relevant" },
			section_1: { label: "relevant" },
			section_2: { label: "extraneous" },
		};
		const outcome = await factCheck(
			answeringJudge(table).judge,
			freshState(),
			args,
			"How much faster is it?",
			() => ({ kind: "local material", text: source }),
		);
		expect(linesOf("jev_fact_check", outcome, args)).toEqual([
			"✗ contradicted: Latency fell by 25%.",
			"✗ off topic: The office moved.",
			"✗ leaves out some of the draft's claims",
			"✗ answers only part of your question",
			"! quote not found: Upload latency fell.",
		]);
	});
});

const todoTask = (id: string, requirement: string, extra: Record<string, unknown> = {}) => ({
	id,
	result: `Result of ${id}`,
	requirements: [requirement],
	check: { procedure: "Run it.", wrongResult: "Nothing happens." },
	...extra,
});
/** Runs a TODO check on tasks for the requirements R1 and R2. */
const todo = async (action: string, tasks: unknown[], table: Table = {}, read = true) => {
	const artifact = JSON.stringify({
		version: 1,
		plan: { source: "PLAN.md", quote: "Ship it." },
		requirements: ["R1", "R2"].map(id => ({ id, source: "SPEC.md", quote: id })),
		epics: [{ id: "E1", tasks }],
	});
	const outcome = await todoWork(
		answeringJudge(table).judge,
		{ action, source: "TODO.md", artifact },
		source => source === "TODO.md" || read,
	);
	return linesOf("jev_todo", outcome);
};

describe("issues and TODO files", () => {
	const target = { platform: "github", host: "github.com", destination: "a/b" };
	const issue = { target, title: "Export drops a row", body: "The last row is missing." };

	test("issue draft: what it leaves out and where it goes", async () => {
		const inventory = {
			source: "gh issue list",
			quote: JSON.stringify({ target, query: "gh issue list --state all", issues: [] }),
		};
		const args = {
			phase: "prepare",
			...issue,
			inventory,
			fields: [{ kind: "observation", quote: issue.body }],
		};
		const table = {
			target: { label: "supported" },
			inventory: { label: "gap" },
			field_0: { label: "report_or_proposal" },
			overall: { label: "gap" },
		};
		const outcome = await issueWork(answeringJudge(table).judge, args, () => true);
		expect(linesOf("jev_issue", outcome, args)).toEqual([
			"✗ doesn't say what should happen",
			"✗ doesn't say how to reproduce it",
			"✗ the search misses duplicates",
			`✓ ${issue.body}`,
			"✓ goes to the right project",
		]);
	});

	test("issue reading: how each part is answered, not whether it is true", async () => {
		const url = "https://github.com/a/b/issues/7";
		const readback = {
			source: "gh api --hostname github.com repos/a/b/issues/7",
			quote: JSON.stringify({ html_url: url, number: 7, title: issue.title, body: issue.body }),
		};
		const args = {
			phase: "understand",
			...issue,
			readback,
			segments: [
				{ kind: "observation", quote: issue.body, disposition: "accept", basis: "Reported." },
				{ kind: "hypothesis", quote: issue.title, disposition: "disagree", basis: "No proof." },
			],
		};
		const table = {
			coverage: { label: "supported" },
			segment_0: { label: "supported" },
			segment_1: { label: "supported" },
		};
		const outcome = await issueWork(answeringJudge(table).judge, args, () => true);
		expect(linesOf("jev_issue", outcome, args)).toEqual([
			`✗ disputed without basis: ${issue.title}`,
			`✓ accepted: ${issue.body}`,
			"✓ covers the whole issue",
		]);
	});

	test("issue work: requirements without a step, and checks without a result", async () => {
		const [rows, excel] = ["All rows are exported.", "The file opens in Excel."];
		const body = `${rows}\n${excel}`;
		const quote = JSON.stringify({
			html_url: "https://github.com/a/b/issues/7",
			number: 7,
			title: issue.title,
			body,
		});
		const readback = { source: "gh api --hostname github.com repos/a/b/issues/7", quote };
		const base = { ...issue, body, readback, priorResult: "result-1" };
		const { judge } = answeringJudge({
			coverage: { label: "supported" },
			segment_0: { label: "supported" },
			segment_1: { label: "supported" },
			step_0: { label: "supported" },
			step_1: { label: "gap" },
			check_0: { label: "supported" },
			check_1: { label: "gap" },
		});
		let previous: Record<string, unknown> = {};
		let ran = false;
		const run = async (args: Record<string, unknown>) => {
			const outcome = await issueWork(judge, { ...base, ...args }, () => true, undefined, {
				prior: () => ({ details: previous, observations: 0 }),
				execution: source =>
					ran ? { kind: "execution", source, quote: "Succeeded: 1 pass" } : undefined,
				code: [{ kind: "code", source: "export.ts", quote: "rows.length" }],
				pending: false,
			});
			return { details: outcome.details!, lines: linesOf("jev_issue", outcome, args) };
		};
		const segments = [rows, excel].map(text => ({
			kind: "expected",
			quote: text,
			disposition: "accept",
			basis: "The README says so.",
		}));
		previous = (await run({ phase: "understand", segments })).details;
		const steps = [1, 2].map(id => ({
			segment: `segment-${id}`,
			change: `Fix ${id}`,
			command: `bun test ${id}`,
			expected: "1 pass",
			rejects: "1 fail",
		}));
		expect((await run({ phase: "develop", steps: steps.slice(0, 1) })).lines).toEqual([
			`✗ no step: ${excel}`,
		]);
		const developed = await run({ phase: "develop", steps });
		expect(developed.lines).toEqual(["✗ needs work: Fix 2", "✓ Fix 1"]);
		previous = developed.details;
		expect((await run({ phase: "accept" })).lines).toEqual([
			"! no current run: bun test 1",
			"! no current run: bun test 2",
		]);
		ran = true;
		expect((await run({ phase: "accept" })).lines).toEqual([
			"✗ shows a problem: bun test 2",
			"✓ bun test 1",
		]);
	});

	test("TODO resume: what is next, waiting, unread or wired wrong", async () => {
		const later = todoTask("T2", "R2", { needs: [{ id: "T1", output: "The parser" }] });
		expect(await todo("resume", [todoTask("T1", "R1"), later])).toEqual([
			"! waiting: T2",
			"✓ next: T1",
		]);
		expect(await todo("resume", [todoTask("T1", "R1"), later], {}, false)).toEqual([
			"! source not read: T1",
			"! source not read: T2",
			"! the plan wasn't read",
			"! source not read: R1",
			"! source not read: R2",
		]);
		expect(
			await todo("resume", [todoTask("T1", "R1", { needs: [{ id: "T9", output: "The parser" }] })]),
		).toEqual(["✗ not covered: R2", "✗ T1 needs the unknown task T9"]);
		expect(await todo("resume", [todoTask("T1", "R9")])).toEqual([
			"✗ not covered: R1",
			"✗ not covered: R2",
			"✗ T1 serves the unknown requirement R9",
		]);
		expect(
			await todo("resume", [todoTask("T1", "R1", { needs: [{ id: "T2", output: "A" }] }), later]),
		).toEqual(["✗ dependency loop: T1 → T2 → T1"]);
	});

	test("TODO review: the worst about each task", async () => {
		const table = {
			necessity_0: { label: "required" },
			check_0: { label: "weak_check" },
			dependencies_0: { label: "unclear" },
			necessity_1: { label: "required" },
			check_1: { label: "falsifiable" },
			dependencies_1: { label: "necessary" },
			duplicate_1: { label: "distinct" },
			coverage_0: { label: "covered" },
			coverage_1: { label: "missing_coverage" },
			inventory: { label: "complete" },
		};
		expect(await todo("review", [todoTask("T1", "R1"), todoTask("T2", "R2")], table)).toEqual([
			"✗ not covered: R2",
			"✗ weak check: Result of T1",
			"✓ Result of T2",
			"✓ covers the whole plan",
		]);
	});
});

const consulted = (details: Record<string, unknown>, text = ""): string[] =>
	linesOf("jev_consult", { ok: false, text, details }, { question: "Is it ready?" });

describe("every check", () => {
	test("without a verdict, the first sentence of the result says why", async () => {
		const args = { mode: "boolean", trueMeaning: "ready", falseMeaning: "not ready" };
		const unavailable = await consult(
			{ judge: failingJudge("the service is down"), config: boundaryConfig() },
			sessionWith(),
			{ ...args, question: "Is it ready?", context: "All tests pass." },
		);
		expect(linesOf("jev_consult", unavailable, args)).toEqual(["! the service is down"]);
		const invalid = await consult(depsFor({}), sessionWith(), args);
		expect(linesOf("jev_consult", invalid, args)).toEqual(["! a non-empty question is required"]);
		// An answer the plugin can't use says nothing about the question.
		expect(
			consulted({ kind: "unusable" }, "No usable judge decision: no answer. Work may continue."),
		).toEqual(["! no answer"]);
		expect(consulted({ skipped: true, repeated: true, attempts: 2 })).toEqual([
			"! nothing new since the last check, so not judged again",
		]);
		expect(consulted({ skipped: true, enabled: false })).toEqual([]);
	});

	test("a result that isn't good always says why, even if its own lines are all good", () => {
		const outcome = {
			ok: false,
			text: "Issue draft has a material gap; this tool did not file it.",
			details: { kind: "defect", targetCheck: "supported" },
		};
		expect(linesOf("jev_issue", outcome, { phase: "prepare" })).toEqual([
			"✗ Issue draft has a material gap",
			"✓ goes to the right project",
		]);
	});

	test("a line is one clean, short row", () => {
		const [line] = pointsOf(
			"jev_review",
			{ ok: true, text: "", details: { kind: "diff" } },
			{ claim: `It\u001b[31m prints\nall ${"very ".repeat(20)}long lines` },
		);
		expect(line!.text).toStartWith("safe to keep: It prints all very very");
		expect(line!.text).toEndWith("...");
		expect(line!.text).toHaveLength(60);
		// The words in front can come from the agent, too.
		const found = { title: "Bun\u001b[31m docs\n", reason: "explains it" };
		expect(linesOf("jev_search_relevance", { ok: true, text: "", details: found })).toEqual([
			"✓ Bun docs : explains it",
		]);
	});
});
