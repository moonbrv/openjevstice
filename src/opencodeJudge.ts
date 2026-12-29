/**
 * Judge transport through OpenCode's own decision models (`ctx.experimental.generate.decisions`).
 *
 * The answers are translated into the TypeSafe envelope `normalizeAnswers` already validates, so the
 * same fail-closed reading applies: a missing, unknown or out-of-range answer is never an approval.
 */
import { normalizeAnswers, questionProblem, type Judge, type JudgeQuestion } from "./judge.js";
import { asRecord } from "./types.js";

type DecisionQuestion =
	| {
			type: "predicate";
			name: string;
			instructions: string;
			criteria: { true: string; false: string };
	  }
	| {
			type: "choice";
			name: string;
			instructions: string;
			choices: { value: string; description: string }[];
	  }
	| {
			type: "score";
			name: string;
			instructions: string;
			levels: { label: string; description: string }[];
	  };

/** The slice of the plugin context this judge calls. */
export type GenerateDecisions = (input: {
	model: { providerID: string; id: string };
	input: { type: "json"; value: unknown }[];
	questions: DecisionQuestion[];
}) => Promise<unknown>;

const toDecision = (question: JudgeQuestion): DecisionQuestion => {
	if (question.mode === "choice") {
		return {
			type: "choice",
			name: question.name,
			instructions: question.instructions,
			choices: Object.entries(question.options ?? {}).map(([value, description]) => ({
				value,
				description,
			})),
		};
	}
	if (question.mode === "score") {
		return {
			type: "score",
			name: question.name,
			instructions: question.instructions,
			levels: (question.criteria ?? []).map((description, index) => ({
				label: String(index),
				description,
			})),
		};
	}
	return {
		type: "predicate",
		name: question.name,
		instructions: question.instructions,
		criteria: { true: question.trueMeaning ?? "", false: question.falseMeaning ?? "" },
	};
};

/** OpenCode lists the probability of each choice; TypeSafe names them. */
const toProbabilities = (list: unknown): Record<string, unknown> | undefined =>
	Array.isArray(list)
		? Object.fromEntries(
				list.map(asRecord).map(entry => [String(entry?.["value"]), entry?.["probability"]]),
			)
		: undefined;

/** Re-shape one OpenCode decision answer as the TypeSafe answer `normalizeAnswers` reads. */
const toEnvelopeAnswer = (answer: Record<string, unknown>): unknown => {
	if (answer["type"] === "predicate") return { type: "noul", noul: answer["probability"] };
	if (answer["type"] === "choice")
		return {
			type: "choice",
			choice: answer["choice"],
			confidence: answer["confidence"],
			probabilities: toProbabilities(answer["probabilities"]),
		};
	if (answer["type"] === "score")
		return { type: "score", score: answer["score"], confidence: answer["confidence"] };
	return { type: "error" };
};

/** `model` is `providerID/modelID`, for example `opencode/jev-1.16`. */
export function createOpenCodeJudge(generate: GenerateDecisions, model: string): Judge {
	const slash = model.indexOf("/");
	const ref = { providerID: model.slice(0, slash), id: model.slice(slash + 1) };
	return async (state, questions) => {
		const malformed = questionProblem(questions);
		if (malformed !== undefined) {
			return {
				ok: false,
				kind: "unusable",
				problem: `the judge request was refused before any call: ${malformed}`,
			};
		}
		if (slash <= 0 || slash === model.length - 1) {
			return {
				ok: false,
				kind: "unavailable",
				problem: `judge model ${JSON.stringify(model)} is not providerID/modelID`,
			};
		}
		let raw: unknown;
		try {
			raw = await generate({
				model: ref,
				input: [{ type: "json", value: JSON.parse(JSON.stringify(state ?? null)) }],
				questions: questions.map(toDecision),
			});
		} catch (error) {
			return {
				ok: false,
				kind: "unavailable",
				problem: `the OpenCode decision request failed: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		const result = asRecord(asRecord(raw)?.["data"]) ?? asRecord(raw);
		const list = result?.["answers"];
		if (!Array.isArray(list))
			return { ok: false, kind: "unusable", problem: "the judge response carries no answers" };
		const failed = list.map(asRecord).find(answer => answer?.["type"] === "error");
		if (failed !== undefined) {
			return {
				ok: false,
				kind: "unusable",
				problem: `the judge could not answer '${String(failed["name"])}': ${String(failed["reason"])}`,
			};
		}
		const answers = Object.fromEntries(
			list.flatMap(value => {
				const answer = asRecord(value);
				return typeof answer?.["name"] === "string"
					? [[answer["name"], toEnvelopeAnswer(answer)]]
					: [];
			}),
		);
		const tokens = asRecord(result?.["tokens"]);
		return normalizeAnswers(questions, {
			answers,
			usage: { input_tokens: tokens?.["input"] ?? 0, output_tokens: tokens?.["output"] ?? 0 },
		});
	};
}
