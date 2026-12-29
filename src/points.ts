/**
 * What a check found good, bad or left open, as short lines for the sidebar.
 *
 * Jev answers with verdicts, not explanations. So a line mostly repeats what the check was about, such as
 * a requirement or a claim. If that isn't good, a few words in front of it say what the verdict means.
 */
import { basename } from "node:path";
import { clip, sanitize } from "./presentation.js";
import type { Point } from "./rpc.js";
import { diagnosticKind } from "./state.js";
import { asRecord, POLICY, type ToolOutcome } from "./types.js";

type Tone = Point["tone"];
type Row = Record<string, unknown>;
/** What each verdict means, and the words for a line that needs them. */
type Words = Readonly<Record<string, readonly [Tone, string?]>>;

/** A finished check, with the arguments it was called with. */
interface Check {
	details: Row;
	args: Row;
	/** Of the result as a whole. */
	tone: Tone;
}

/** About two lines of the sidebar. */
const MAX_CHARS = 60;

const ORDER: readonly Tone[] = ["error", "warning", "success"];
/** What needs attention comes first. */
const bySeverity = (points: Point[]): Point[] =>
	points.toSorted((a, b) => ORDER.indexOf(a.tone) - ORDER.indexOf(b.tone));

/** A verdict that isn't listed leaves the question open. */
const VERDICTS: Words = {
	met: ["success"],
	approved: ["success"],
	supported: ["success"],
	report_or_proposal: ["success"],
	matched: ["success"],
	complete: ["success"],
	defect: ["error", "not met"],
	gap: ["error", "needs work"],
	wrong_target: ["error"],
	incomplete: ["error"],
	contradicted: ["error", "contradicted"],
	conflicting: ["error", "sources disagree"],
	scope_error: ["error", "too broad"],
	partial: ["error", "only partly true"],
	missing_operation: ["error", "no concrete change"],
	missing_check: ["error", "no check"],
	scope_expansion: ["error", "not part of the task"],
	conflict: ["error", "conflicts with the plan"],
	missing: ["warning", "no evidence"],
	missing_evidence: ["warning", "no evidence"],
	undecidable: ["warning", "no evidence"],
	unverified_excerpt: ["warning", "quote not found"],
	insufficient_context: ["warning", "needs context"],
	bad_task: ["warning", "can't be checked"],
	unavailable: ["warning", "not checked"],
};

/** For a TODO task: its state, or the verdicts on its need, check, dependencies and uniqueness. */
const TASKS: Words = {
	blocked: ["error", "blocked"],
	unsupported_scope: ["error", "not required"],
	missing_check: ["error", "no check"],
	weak_check: ["error", "weak check"],
	reuse_existing: ["error", "already checked elsewhere"],
	missing: ["error", "missing dependency"],
	unnecessary: ["error", "needless dependency"],
	duplicate: ["error", "duplicate"],
	question: ["warning", "open question"],
	unverified_source: ["warning", "source not read"],
	unplanned: ["warning", "no check or purpose"],
	waiting: ["warning", "waiting"],
	unclear: ["warning", "unclear"],
	verified: ["success", "done"],
};

/** What the developer does with one part of an issue. */
const DISPOSITIONS: Readonly<Record<string, string>> = {
	accept: "accepted",
	narrow: "narrowed",
	already_satisfied: "called done",
	disagree: "disputed",
	unresolved: "left open",
};

const MISSING_FROM_ISSUE: Readonly<Record<string, string>> = {
	observation: "doesn't say what happens",
	expected: "doesn't say what should happen",
	reproduction: "doesn't say how to reproduce it",
};

/** Code that Jev would cut. */
const CUTS: Readonly<Record<string, string>> = {
	unnecessary_abstraction: "could be simpler",
	redundant_material: "repeats itself",
	out_of_scope: "does more than asked",
};

const rows = (value: unknown): Row[] =>
	Array.isArray(value) ? value.map(entry => asRecord(entry)).filter(row => row !== undefined) : [];

const names = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter(entry => typeof entry === "string") : [];

/** One line, or none if there is nothing to say. */
const point = (tone: Tone, statement: unknown, words?: string): Point[] => {
	if (typeof statement !== "string" || sanitize(statement).length === 0) return [];
	const text = words === undefined ? statement : `${words}: ${statement}`;
	return [{ tone, text: clip(sanitize(text), MAX_CHARS) }];
};

const judged = (verdict: unknown, statement: unknown, words?: string): Point[] => {
	const [tone, usual] = VERDICTS[String(verdict)] ?? ["warning", "unclear"];
	return point(tone, statement, words ?? usual);
};

/** Picks what to say if it is good, bad or open. */
const pick = (tone: Tone, good: string, bad: string, open: string): string =>
	({ success: good, error: bad, warning: open })[tone];

/** A line for a question every check of a kind asks, or none if it had no reason to ask. */
const told = (tone: Tone | undefined, good: string, bad: string, open: string): Point[] =>
	tone === undefined ? [] : point(tone, pick(tone, good, bad, open));

const toneOf = (verdict: unknown): Tone | undefined =>
	verdict === undefined ? undefined : (VERDICTS[String(verdict)]?.[0] ?? "warning");

const quoted = (text: unknown): string | undefined =>
	typeof text === "string" ? `"${text.trim()}"` : undefined;

/** A claim or paragraph of a draft that the answer may not need. */
const offTopic = (relevance: unknown, text: unknown): Point[] =>
	relevance === "extraneous"
		? point("error", text, "off topic")
		: relevance === "unclear"
			? point("warning", text, "maybe off topic")
			: [];

const acceptance = ({ details, args, tone }: Check): Point[] => {
	const { aspect } = details;
	// The claim itself passed if only evidence is missing.
	const claimTone = details["unmet"] === undefined ? tone : "success";
	const overall = asRecord(details["overall"]);
	const reviews = [...rows(details["requirements"]), ...rows(details["tasks"])];
	const quotes = asRecord(details["evidenceQuestions"]);
	const unquoted = (kind: string) =>
		quotes !== undefined && Number(quotes[kind] ?? 0) < POLICY.minProbabilityToApprove;
	return [
		...reviews.flatMap(({ status, requirement, localFailure }) =>
			judged(status, requirement, localFailure === undefined ? undefined : "a command failed"),
		),
		...told(
			// It waits until every task has passed.
			overall?.["status"] === "not_checked" ? undefined : toneOf(overall?.["status"]),
			"the parts work together",
			"the parts don't work together",
			"not shown that the parts work together",
		),
		...[...reviews, ...rows([overall])]
			.flatMap(({ cleanup }) => rows(asRecord(cleanup)?.["recommendations"]))
			.flatMap(({ kind, basis }) =>
				point("warning", basename(String(asRecord(basis)?.["source"] ?? "")), CUTS[String(kind)]),
			),
		...(aspect === undefined
			? []
			: point(
					claimTone,
					args["claim"],
					aspect === "business"
						? pick(
								claimTone,
								"serves your need",
								"doesn't serve your need",
								"may not serve your need",
							)
						: pick(claimTone, "sound design", "design defect", "design unclear"),
				)),
		...rows(details["basis"]).flatMap(({ met, requirement, execution, code }) => {
			const shown = [execution, code].every(item => asRecord(item)?.["status"] === "selected");
			return judged(met === true && shown ? "met" : "missing", requirement);
		}),
		...(unquoted("execution") ? point("warning", "no command output quoted") : []),
		...(unquoted("code") ? point("warning", "no code quoted") : []),
	];
};

const triage = ({ details }: Check): Point[] => [
	...(details["pending"] === true
		? point("warning", "may ask for a change to the project")
		: point(
				"success",
				details["needsDevelopment"] === true ? "development task" : "simple task, needs no plan",
			)),
	...(details["externalDeliverable"] === true
		? point("success", "written for readers outside the project")
		: []),
];

/** By the name of the tool, or the type of an automatic check. */
const READERS: Readonly<Record<string, (check: Check) => Point[]>> = {
	jev_triage: triage,
	"jev.auto-triage": triage,

	jev_requirements({ details, args }) {
		const rejected = names(details["rejectedItems"]);
		const unsettled = names(details["unsettledItems"]);
		const uncovered = 1 - Number(details["coverage"] ?? 1);
		return [
			...rows(args["items"]).flatMap(({ text }, index) => {
				const name = `item_${index + 1}`;
				if (rejected.includes(name)) return point("error", text, "doesn't fit your request");
				if (unsettled.includes(name)) return point("warning", text, "may not fit your request");
				return point("success", text);
			}),
			...names(details["uncoveredNeeds"]).flatMap(need => point("error", need, "missing")),
			...names(details["unresolvedNeeds"]).flatMap(need => point("warning", need, "maybe missing")),
			...told(
				details["covered"] === true
					? "success"
					: uncovered >= POLICY.minRequirementsCoverageConfidence
						? "error"
						: "warning",
				"covers your whole request",
				"doesn't cover your whole request",
				"may not cover your whole request",
			),
		];
	},

	jev_plan_review({ details, args, tone }) {
		const steps = rows([args["steps"], args["topics"], [args["topic"]]].flat());
		const about = (id: unknown) => {
			const step = steps.find(entry => entry["id"] === id);
			return step?.["summary"] ?? step?.["requirement"] ?? id;
		};
		const { assessment } = details;
		const ready = args["phase"] === "detail" ? "ready" : undefined;
		const failed = names(details["failed"]);
		return [
			...names(details["uncoveredRequirements"]).flatMap(requirement =>
				point("error", requirement, "not covered"),
			),
			...rows(details["rejectedSteps"]).flatMap(({ id, verdict, unclear }) =>
				// Only a review of the details says why.
				verdict === undefined
					? point("error", about(id), "needs revision")
					: judged(unclear === true ? "unclear" : verdict, about(id)),
			),
			...(assessment === undefined
				? [details["approvedSteps"], details["steps"], details["approvedStep"], details["step"]]
						.flat()
						.flatMap(id => point("success", about(id), ready))
				: judged(tone === "error" ? assessment : "unclear", about(details["step"]))),
			...(details["planUrl"] === undefined
				? []
				: [
						...told(
							failed.includes("cross-section consistency") ? tone : "success",
							"the steps fit together",
							"the steps contradict each other",
							"the steps may contradict each other",
						),
						...told(
							failed.includes("additional material scope") ? tone : "success",
							"adds nothing beyond the approved steps",
							"goes beyond the approved steps",
							"may go beyond the approved steps",
						),
					]),
		];
	},

	jev_acceptance: acceptance,
	"jev.acceptance": acceptance,

	jev_review: ({ args, tone }) =>
		point(tone, args["claim"], pick(tone, "safe to keep", "has a defect", "may not be safe")),

	jev_course_check: ({ args, tone }) =>
		point(tone, args["claim"], pick(tone, "on course", "off course", "maybe off course")),

	"jev.diagnostic": ({ details, tone }) =>
		details["antiSlopRequired"] === true
			? point("warning", "may have sent text that Jev didn't review")
			: told(
					tone,
					"", // The result already names the call.
					"not part of the approved task",
					"may not be part of the approved task",
				),

	jev_reaim: ({ details, tone }) =>
		tone === "success"
			? point(tone, details["interjection"], "new direction")
			: told(tone, "", "doesn't replace the task", "may not replace the task"),

	jev_consult({ details, args, tone }) {
		const { mode, verdict } = details;
		const answer = asRecord(details["candidate"]) ?? details;
		const maybe = tone === "warning" ? "maybe " : "";
		if (mode === "choice")
			return point(tone, answer["meaning"], `${maybe}${String(answer["label"])}`);
		if (mode === "score")
			return point(tone, names(args["criteria"])[Number(answer["level"])], `${maybe}closest to`);
		return point(tone, args["question"], tone === "warning" ? "unclear" : String(verdict));
	},

	jev_search_relevance({ details, tone }) {
		const { title, reason } = details;
		if (typeof title !== "string")
			return tone === "success"
				? point("error", "none of the results answers the query")
				: point("warning", "a result may answer the query");
		return tone === "success"
			? point(tone, reason, title)
			: point(tone, title, "may answer the query");
	},

	jev_text_review({ details, args }) {
		const at = (key: string, rule: unknown) =>
			rows(details[key]).filter(row => (asRecord(row["rule"])?.["rule"] ?? row["rule"]) === rule);
		return rows(args["rules"]).flatMap(({ class: name, rule }) => {
			const broken = at("defects", rule);
			const unsettled = at("unsettled", rule);
			if (broken.length + unsettled.length === 0) return point("success", rule);
			return [
				...broken.flatMap(row => point("error", quoted(row["fragment"]), String(name))),
				...unsettled.flatMap(row =>
					point("warning", quoted(row["fragment"]), `maybe ${String(name)}`),
				),
			];
		});
	},

	jev_anti_slop({ details, args }) {
		const problems = [
			...rows(details["findings"]).flatMap(({ severity, kind, quote }) =>
				point(
					severity === "blocker" ? "error" : "warning",
					quoted(quote),
					String(kind).replaceAll("_", " "),
				),
			),
			...names(details["uncertain"]).flatMap(text => point("warning", text)),
		];
		const claims = rows(args["claims"]);
		return [
			...problems,
			...rows(details["claims"])
				.filter(row => row["verdict"] === "supported")
				.flatMap(row =>
					point("success", claims.find(claim => claim["id"] === row["id"])?.["text"]),
				),
			...(problems.length === 0 ? point("success", "reads well") : []),
		];
	},

	jev_fact_check({ details }) {
		const { coverage, objective } = details;
		return [
			...rows(details["claims"]).flatMap(({ verdict, relevance, quote, statement }) =>
				bySeverity([
					...(verdict === "nonfactual" ? [] : judged(verdict, statement)),
					...offTopic(relevance, quote),
				]).slice(0, 1),
			),
			...rows(details["sections"]).flatMap(({ relevance, quote }) => offTopic(relevance, quote)),
			...told(
				toneOf(coverage),
				"",
				"leaves out some of the draft's claims",
				"may leave out some of the draft's claims",
			),
			...told(
				objective === "answered" ? "success" : objective === "unclear" ? "warning" : "error",
				"answers your question",
				objective === "partial"
					? "answers only part of your question"
					: objective === "proxy"
						? "answers a different question"
						: "doesn't answer your question",
				"may not answer your question",
			),
		];
	},

	jev_issue({ details, args }) {
		const { targetCheck, inventoryCheck, coverage } = details;
		const outcomes = new Map(
			rows(details["obligations"]).map(row => [row["id"], row["outcome"]] as const),
		);
		return [
			...point("error", details["duplicate"], "already reported"),
			...rows(details["duplicates"])
				.filter(row => row["verdict"] === "unclear")
				.flatMap(row => point("warning", row["url"], "maybe already reported")),
			...names(details["missing"]).flatMap(entry =>
				args["phase"] === "prepare"
					? point("error", MISSING_FROM_ISSUE[entry])
					: args["phase"] === "develop"
						? point("error", outcomes.get(entry) ?? entry, "no step")
						: point("warning", entry, "no current run"),
			),
			...rows(details["fields"]).flatMap(({ verdict, quote }) => judged(verdict, quote)),
			// Jev judges what the developer does with it, not whether it is true.
			...rows(details["segments"]).flatMap(({ verdict, quote, disposition }) => {
				const tone = toneOf(verdict) ?? "warning";
				const basis = pick(tone, "", " without basis", ", basis unclear");
				return point(tone, quote, `${DISPOSITIONS[String(disposition)]}${basis}`);
			}),
			...rows(details["steps"]).flatMap(({ verdict, change }) => judged(verdict, change)),
			...rows(details["checks"]).flatMap(({ verdict, command }) =>
				judged(verdict, command, verdict === "gap" ? "shows a problem" : undefined),
			),
			...told(
				toneOf(targetCheck),
				"goes to the right project",
				"goes to the wrong project",
				"may go to the wrong project",
			),
			...told(
				toneOf(inventoryCheck),
				"searched for duplicates",
				"the search misses duplicates",
				"the search may miss duplicates",
			),
			...told(
				toneOf(coverage),
				"covers the whole issue",
				"doesn't cover the whole issue",
				"may not cover the whole issue",
			),
		];
	},

	jev_todo({ details }) {
		const graph = asRecord(details["graph"]);
		const authority = asRecord(details["authority"]);
		const cycles = graph?.["cycles"];
		const uncovered = rows(details["coverage"])
			.filter(row => row["verdict"] === "missing_coverage")
			.map(row => row["id"]);
		return [
			...[...names(details["unmapped"]), ...uncovered].flatMap(id =>
				point("error", id, "not covered"),
			),
			...rows(graph?.["missingPredecessors"]).flatMap(({ task, predecessor }) =>
				point("error", `${String(task)} needs the unknown task ${String(predecessor)}`),
			),
			...rows(graph?.["invalidRequirements"]).flatMap(({ task, requirement }) =>
				point("error", `${String(task)} serves the unknown requirement ${String(requirement)}`),
			),
			...(Array.isArray(cycles) ? cycles : []).flatMap(cycle =>
				point("error", names(cycle).join(" → "), "dependency loop"),
			),
			...rows(details["tasks"]).flatMap(task => {
				const verdicts = ["necessity", "check", "dependencies", "duplicate"].map(
					key => asRecord(task[key])?.["verdict"],
				);
				const lines = [task["state"], ...verdicts].flatMap(verdict => {
					const [tone, words] = TASKS[String(verdict)] ?? [];
					return tone === undefined ? [] : point(tone, task["result"] ?? task["id"], words);
				});
				if (lines.length > 0) return bySeverity(lines).slice(0, 1);
				return task["state"] === undefined ? point("success", task["result"]) : [];
			}),
			...point("success", details["next"], "next"),
			...names(details["proposedArchive"]).flatMap(id => point("success", id, "can be archived")),
			...(authority?.["planObserved"] === false ? point("warning", "the plan wasn't read") : []),
			...names(authority?.["unobservedRequirements"]).flatMap(id =>
				point("warning", id, "source not read"),
			),
			...told(
				toneOf(asRecord(details["inventory"])?.["verdict"]),
				"covers the whole plan",
				"leaves out part of the plan",
				"may leave out part of the plan",
			),
		];
	},
};

/** The first sentence of a result, without the label in front of it. */
const reasonOf = (text: string): string =>
	sanitize(text)
		.replace(/^[A-Z][\w\s-]{0,30}: /u, "")
		.replace(/[.;](?:\s.*|$)/u, "");

/** The lines for one result: what is bad, what is open, then what is good. */
export const pointsOf = (check: string, outcome: ToolOutcome, args?: unknown): Point[] => {
	const details = asRecord(outcome.details) ?? {};
	const kind = diagnosticKind(outcome);
	if (details["enabled"] === false) return [];
	if (details["repeated"] === true)
		return point("warning", "nothing new since the last check, so not judged again");
	const tone = kind === "passed" ? "success" : kind === "failed" ? "error" : "warning";
	const points =
		kind === "not_checked" || kind === "unavailable" || details["kind"] === "unusable"
			? []
			: (READERS[check]?.({ details, args: asRecord(args) ?? {}, tone }) ?? []);
	// A result that isn't good always says why.
	if (tone !== "success" && points.every(entry => entry.tone === "success"))
		points.push(...point(tone, reasonOf(outcome.text)));
	return bySeverity(points).filter(
		({ text }, index, all) => all.findIndex(other => other.text === text) === index,
	);
};
