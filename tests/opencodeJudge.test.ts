import { describe, expect, test } from "bun:test";
import type { JudgeQuestion } from "../src/judge.js";
import { createOpenCodeJudge, type GenerateDecisions } from "../src/opencodeJudge.js";

const questions: JudgeQuestion[] = [
	{ name: "yes", mode: "noul", instructions: "Is it?", trueMeaning: "yes", falseMeaning: "no" },
	{ name: "pick", mode: "choice", instructions: "Which?", options: { a: "first", b: "second" } },
	{ name: "rate", mode: "score", instructions: "How good?", criteria: ["bad", "ok", "good"] },
];

const reply = (answers: unknown[]) =>
	createOpenCodeJudge(async () => ({ answers }), "opencode/jev-1.16");

describe("OpenCode decision judge", () => {
	test("translates questions and reads typed answers", async () => {
		let request: Parameters<GenerateDecisions>[0] | undefined;
		const judge = createOpenCodeJudge(async input => {
			request = input;
			return {
				answers: [
					{ type: "predicate", name: "yes", probability: 0.9 },
					{
						type: "choice",
						name: "pick",
						choice: "b",
						probabilities: [
							{ value: "a", probability: 0.1 },
							{ value: "b", probability: 0.9 },
						],
						confidence: 0.8,
					},
					{ type: "score", name: "rate", score: 2, probabilities: [], confidence: 0.7 },
				],
				tokens: { input: 10, output: 2 },
			};
		}, "opencode/jev-1.16");
		const outcome = await judge({ task: "x" }, questions);
		expect(request?.model).toEqual({ providerID: "opencode", id: "jev-1.16" });
		expect(request?.questions.map(question => question.type)).toEqual([
			"predicate",
			"choice",
			"score",
		]);
		expect(outcome).toEqual({
			ok: true,
			answers: [
				{ name: "yes", mode: "noul", probability: 0.9, confidence: 0.9 },
				{
					name: "pick",
					mode: "choice",
					label: "b",
					probabilities: { a: 0.1, b: 0.9 },
					confidence: 0.8,
				},
				{ name: "rate", mode: "score", score: 2, confidence: 0.7 },
			],
			usage: { inputTokens: 10, outputTokens: 2 },
		});
	});

	test("an error answer, an unoffered label or a failed request is never an approval", async () => {
		expect(
			(await reply([{ type: "error", name: "yes", reason: "refused" }])(null, questions)).ok,
		).toBe(false);
		const unoffered = await reply([
			{ type: "predicate", name: "yes", probability: 0.9 },
			{ type: "choice", name: "pick", choice: "z", confidence: 0.9 },
			{ type: "score", name: "rate", score: 1, confidence: 0.9 },
		])(null, questions);
		expect(unoffered.ok).toBe(false);
		const failed = await createOpenCodeJudge(async () => {
			throw new Error("offline");
		}, "opencode/jev-1.16")(null, questions);
		expect(failed).toMatchObject({ ok: false, kind: "unavailable" });
		expect(await createOpenCodeJudge(async () => ({}), "no-slash")(null, questions)).toMatchObject({
			ok: false,
			kind: "unavailable",
		});
	});
});
