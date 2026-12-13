/**
 * The contract between the server part and the TUI part.
 *
 * A synthetic message with `resume: false` waits in the session inbox until the next wake, so a
 * `/jev-status` reply would stay hidden until the owner's next prompt. The server part also emits
 * each owner notice as a live `notice` event, and the TUI part shows it at once.
 */
import { Rpc } from "@opencode/plugin/rpc";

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
	},
});

/** What the TUI part receives for one owner notice. */
export interface Notice {
	sessionID: string;
	type: string;
	text: string;
}
