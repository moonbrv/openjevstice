/**
 * What the TUI sidebar shows for one session: the latest Jev results and the running check counts.
 * Pure functions, so the TUI component stays a thin renderer and the logic is testable without a TUI.
 */
import { CHECK_COUNTS, type CheckCount, type ResultEvent } from "./rpc.js";

/** Results kept per session; older ones drop off. */
export const MAX_RESULTS = 10;

export interface SessionResults {
	/** Newest first. */
	results: readonly ResultEvent[];
	checks?: Readonly<Record<CheckCount, number>>;
	/** Set by `/jev-sidebar off`; the results are kept for a later `/jev-sidebar on`. */
	hidden?: boolean;
}

export function addResult(current: SessionResults | undefined, event: ResultEvent): SessionResults {
	const results = [event, ...(current?.results ?? [])].slice(0, MAX_RESULTS);
	const checks = event.checks ?? current?.checks;
	return { ...current, results, ...(checks === undefined ? {} : { checks }) };
}

export function setVisible(current: SessionResults | undefined, visible: boolean): SessionResults {
	return { ...(current ?? { results: [] }), hidden: !visible };
}

const SYMBOLS: Readonly<Record<ResultEvent["tone"], string>> = {
	success: "✓",
	error: "✗",
	warning: "!",
	info: "•",
	muted: "–",
};

/** `✓ Plan review · detail · Passed · result-4`; automatic checks are marked `(auto)`. */
export function resultRow(event: ResultEvent): string {
	const name = event.automatic ? `${event.name} (auto)` : event.name;
	const parts = [name, event.target, event.verdict, event.resultId].filter(
		(part): part is string => part !== undefined && part.length > 0,
	);
	return `${SYMBOLS[event.tone]} ${parts.join(" · ")}`;
}

const COUNT_LABELS: Readonly<Record<CheckCount, string>> = {
	passed: "passed",
	failed: "failed",
	inconclusive: "inconclusive",
	unavailable: "unavailable",
	not_checked: "not checked",
};

/** `4 passed, 1 failed, 1 inconclusive`: only non-zero counts, or `no checks yet`. */
export function countsRow(checks: Readonly<Record<CheckCount, number>>): string {
	const parts = CHECK_COUNTS.filter(key => checks[key] > 0).map(
		key => `${checks[key]} ${COUNT_LABELS[key]}`,
	);
	return parts.length === 0 ? "no checks yet" : parts.join(", ");
}
