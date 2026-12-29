/** The OpenCode verdict line and sidebar rows: plain text, no host rendering. */
import { describe, expect, test } from "bun:test";
import { displayName, verdictLine, verdictSummary } from "../src/presentation.js";
import { withoutTrailers } from "../src/opencode.js";
import {
	addResult,
	countsRow,
	MAX_POINTS,
	MAX_RESULTS,
	pointRows,
	resultRow,
	setVisible,
} from "../src/sidebar.js";
import type { Point, ResultEvent } from "../src/rpc.js";

describe("verdict line", () => {
	test("names the tool, target, verdict and result ID", () => {
		const summary = verdictSummary(
			displayName("Jev plan review"),
			{ ok: true, text: "", details: { kind: "unclear", resultId: "result-13" } },
			{ phase: "detail" },
		);
		expect(verdictLine(summary)).toBe("Jev · Plan review · detail · Inconclusive · result-13");
		expect(summary.tone).toBe("warning");
	});

	test.each([
		[{ approved: true }, "Passed", "success"],
		[{ kind: "refusal", approved: false }, "Findings", "error"],
		// A fact-check with a false claim says only this.
		[{ kind: "defect" }, "Findings", "error"],
		[{ kind: "unclear" }, "Inconclusive", "warning"],
		[{ kind: "unavailable" }, "Unavailable", "warning"],
		[{ kind: "invalid" }, "Invalid input", "warning"],
		[{ enabled: false, skipped: true }, "Off", "muted"],
	])("classifies %p as %s", (details, verdict, tone) => {
		const summary = verdictSummary("Requirements", { ok: true, text: "", details });
		expect(summary.verdict).toBe(verdict);
		expect(summary.tone).toBe(tone as typeof summary.tone);
		expect(verdictLine(summary)).toBe(`Jev · Requirements · ${verdict}`);
	});

	test("replaces the trailer lines, so a result is about as long as before", () => {
		const original =
			"requirement planning for task 57aaa2f765d6:\ncoverage: established (probability 0.63)\nRequirements approved. Next: jev_plan_review with phase outline.\nDecision: jev_requirements.\nJev result: result-4";
		const details = { decision: "jev_requirements", resultId: "result-4", approved: true };
		const body = withoutTrailers(original, details);
		expect(body).not.toContain("Decision:");
		expect(body).not.toContain("Jev result:");
		expect(body).toContain("Next: jev_plan_review with phase outline.");
		const shown = `${verdictLine(verdictSummary("Requirements", { ok: true, text: original, details }))}\n${body}`;
		expect(shown.startsWith("Jev · Requirements · Passed · result-4\n")).toBe(true);
		expect(shown.length).toBeLessThanOrEqual(original.length + 10);
	});

	test("removes a consultation's undotted Decision line and leaves other text alone", () => {
		const text = "Answer: yes.\nDecision: Is it ready?\nNext: proceed.";
		expect(withoutTrailers(text, { decision: "Is it ready?" })).toBe(
			"Answer: yes.\nNext: proceed.",
		);
		expect(
			withoutTrailers("Decision: kept, because it is not a trailer", { decision: "other" }),
		).toBe("Decision: kept, because it is not a trailer");
	});
});

const event = (id: number, extra: Partial<ResultEvent> = {}): ResultEvent => ({
	sessionID: "s",
	name: "Requirements",
	verdict: "Passed",
	tone: "success",
	automatic: false,
	resultId: `result-${id}`,
	...extra,
});

describe("sidebar rows", () => {
	test("keeps the newest results first and at most MAX_RESULTS", () => {
		let state = addResult(undefined, event(1));
		for (let id = 2; id <= MAX_RESULTS + 3; id += 1) state = addResult(state, event(id));
		expect(state.results).toHaveLength(MAX_RESULTS);
		expect(state.results[0]?.resultId).toBe(`result-${MAX_RESULTS + 3}`);
	});

	test("keeps the last known counts when an automatic result carries none", () => {
		const checks = { passed: 2, failed: 1, inconclusive: 0, unavailable: 0, not_checked: 3 };
		const state = addResult(
			addResult(undefined, event(1, { checks })),
			event(2, { automatic: true, name: "Acceptance" }),
		);
		expect(state.checks).toEqual(checks);
		expect(countsRow(checks)).toBe("2 passed, 1 failed, 3 not checked");
		expect(
			countsRow({ passed: 0, failed: 0, inconclusive: 0, unavailable: 0, not_checked: 0 }),
		).toBe("no checks yet");
	});

	test("hiding keeps the results, and new results keep the hidden state", () => {
		const hidden = setVisible(addResult(undefined, event(1)), false);
		expect(hidden).toMatchObject({ hidden: true, results: [{ resultId: "result-1" }] });
		expect(addResult(hidden, event(2)).hidden).toBe(true);
		expect(setVisible(hidden, true).hidden).toBe(false);
		expect(setVisible(undefined, true)).toEqual({ results: [], hidden: false });
	});

	test("draws one line per result with a status symbol and an automatic marker", () => {
		expect(resultRow(event(4, { target: "detail" }))).toBe(
			"✓ Requirements · detail · Passed · result-4",
		);
		expect(
			resultRow({
				sessionID: "s",
				name: "Acceptance",
				verdict: "Findings",
				tone: "error",
				automatic: true,
			}),
		).toBe("✗ Acceptance (auto) · Findings");
	});

	test("lists the first points of a result and counts the others", () => {
		const points: Point[] = (["error", "warning", "success", "success"] as const).map(
			(tone, index) => ({ tone, text: `point ${index + 1}` }),
		);
		const rows = (shown: readonly Point[]) =>
			pointRows(event(1, { points: shown })).map(row => `${row.symbol} ${row.text}`);
		expect(pointRows(event(1))).toEqual([]);
		const all = ["✗ point 1", "! point 2", "✓ point 3", "✓ point 4"];
		// The fourth takes no more room than a line that counts it.
		expect(rows(points)).toEqual(all);
		expect(points).toHaveLength(MAX_POINTS + 1);
		expect(rows([...points.slice(0, 1), ...points])).toEqual([
			"✗ point 1",
			"✗ point 1",
			"! point 2",
			"+ 2 more ✓",
		]);
		expect(rows([points[0]!, points[0]!, points[0]!, ...points])).toEqual([
			"✗ point 1",
			"✗ point 1",
			"✗ point 1",
			"+ 1 more ✗, 1 more !, 2 more ✓",
		]);
	});
});
