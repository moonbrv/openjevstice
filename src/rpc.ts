/**
 * The contract between the server part and the TUI part.
 *
 * The session history gets an owner notice only with the next model step, so a `/jev-status` reply
 * would stay hidden until the owner's next prompt. The server part also emits each notice as a live
 * `notice` event, and the TUI part shows it at once.
 */
import { Rpc } from "@opencode/plugin/rpc";

/** Session check counts, as `/jev-status` reports them. */
export const CHECK_COUNTS = [
	"passed",
	"failed",
	"inconclusive",
	"unavailable",
	"not_checked",
] as const;
export type CheckCount = (typeof CHECK_COUNTS)[number];

export const Jevstice = Rpc.define({
	id: "jevstice",
	methods: {},
	events: {
		notice: {
			schema: {
				type: "object",
				properties: {
					sessionID: { type: "string" },
					type: { type: "string" },
					text: { type: "string" },
				},
				required: ["sessionID", "type", "text"],
				additionalProperties: false,
			},
		},
		/** `/jev-sidebar on|off` shows or hides the Jev section of one session's sidebar. */
		sidebar: {
			schema: {
				type: "object",
				properties: { sessionID: { type: "string" }, visible: { type: "boolean" } },
				required: ["sessionID", "visible"],
				additionalProperties: false,
			},
		},
		/** One Jev result for the sidebar; sent only while the sidebar is on for its session. */
		result: {
			schema: {
				type: "object",
				properties: {
					sessionID: { type: "string" },
					name: { type: "string" },
					target: { type: "string" },
					verdict: { type: "string" },
					tone: { type: "string", enum: ["success", "warning", "error", "info", "muted"] },
					resultId: { type: "string" },
					automatic: { type: "boolean" },
					points: {
						type: "array",
						items: {
							type: "object",
							properties: {
								tone: { type: "string", enum: ["success", "warning", "error"] },
								text: { type: "string" },
							},
							required: ["tone", "text"],
							additionalProperties: false,
						},
					},
					checks: {
						type: "object",
						properties: Object.fromEntries(CHECK_COUNTS.map(key => [key, { type: "number" }])),
						required: [...CHECK_COUNTS],
						additionalProperties: false,
					},
				},
				required: ["sessionID", "name", "verdict", "tone", "automatic"],
				additionalProperties: false,
			},
		},
	},
});

/** What the TUI part receives when `/jev-sidebar` changes a session's sidebar. */
export interface SidebarEvent {
	sessionID: string;
	visible: boolean;
}

/** One thing a check found good, bad or left open. */
export interface Point {
	tone: "success" | "warning" | "error";
	text: string;
}

/** What the TUI part receives for one Jev result. */
export interface ResultEvent {
	sessionID: string;
	name: string;
	target?: string;
	verdict: string;
	tone: "success" | "warning" | "error" | "info" | "muted";
	resultId?: string;
	automatic: boolean;
	/** What needs attention comes first. */
	points?: readonly Point[];
	checks?: Record<CheckCount, number>;
}

/** What the TUI part receives for one owner notice. */
export interface Notice {
	sessionID: string;
	type: string;
	text: string;
}
