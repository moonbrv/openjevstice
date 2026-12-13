/**
 * Jevstice for OpenCode V2: the TUI plugin entry.
 *
 * Shows owner notices (`/jev-status`, `/jev`, Jev warnings) as soon as the server part emits them.
 * Without it, they wait in the session inbox until the owner's next prompt.
 */
import { Plugin } from "@opencode/plugin/tui";
import { Jevstice, type Notice } from "./rpc.js";

/** Replies to an owner command; shown in full. Other notices are short warnings. */
const REPLIES = new Set(["jev.status", "jev.mode", "jev.fact-check-status"]);

export default Plugin.define({
	id: "jevstice.tui",
	setup(context) {
		return context.client.rpc(Jevstice).events.on("notice", event => {
			// The server validates `data` against the event's JSON Schema, so it has this shape.
			const notice = event.data as unknown as Notice;
			const route = context.ui.router.current();
			const open = route.type === "session" && route.sessionID === notice.sessionID;
			if (open && REPLIES.has(notice.type)) {
				void context.ui.dialog.alert({ title: "Jevstice", message: notice.text });
				return;
			}
			context.ui.toast.show({
				title: "Jevstice",
				message: notice.text,
				variant: REPLIES.has(notice.type) ? "info" : "warning",
				sessionID: notice.sessionID,
			});
		});
	},
});
