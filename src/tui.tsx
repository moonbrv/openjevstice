/**
 * Jevstice for OpenCode V2: the TUI plugin entry.
 *
 * Shows owner notices (`/jev-status`, `/jev`, Jev warnings) as soon as the server part emits them.
 * Without it, only one line per notice appears in the transcript, with the next model step.
 *
 * With the server option `sidebar: true`, the server part also emits one `result` event per Jev
 * result, and this part lists them in the session sidebar, each with what it found good or bad. The
 * section is added on the first event, so with the option off (the default) the sidebar is unchanged.
 * Nothing here reaches the model.
 */
import { Plugin } from "@opencode/plugin/tui";
import { createSignal, For, Show } from "solid-js";
import { Jevstice, type Notice, type ResultEvent, type SidebarEvent } from "./rpc.js";
import {
	addResult,
	countsRow,
	pointRows,
	resultRow,
	setVisible,
	type SessionResults,
} from "./sidebar.js";

/** Replies to an owner command; shown in full. Other notices are short warnings. */
const REPLIES = new Set(["jev.status", "jev.mode", "jev.fact-check-status"]);
/** Short confirmations: an info toast, not a dialog. */
const CONFIRMATIONS = new Set(["jev.sidebar"]);

export default Plugin.define({
	id: "jevstice.tui",
	setup(context) {
		const rpc = context.client.rpc(Jevstice);
		const stopNotices = rpc.events.on("notice", event => {
			// The server validates `data` against the event's JSON Schema, so it has this shape.
			const notice = event.data as unknown as Notice;
			const route = context.ui.router.current();
			const open = route.type === "session" && route.sessionID === notice.sessionID;
			if (open && REPLIES.has(notice.type) && !CONFIRMATIONS.has(notice.type)) {
				void context.ui.dialog.alert({ title: "Jevstice", message: notice.text });
				return;
			}
			context.ui.toast.show({
				title: "Jevstice",
				message: notice.text,
				variant: REPLIES.has(notice.type) || CONFIRMATIONS.has(notice.type) ? "info" : "warning",
				sessionID: notice.sessionID,
			});
		});

		const [sessions, setSessions] = createSignal<Readonly<Record<string, SessionResults>>>({});
		const color = (tone: ResultEvent["tone"]) =>
			tone === "muted" ? context.theme.text.muted : context.theme.text.feedback[tone].base;
		const Section = (props: { sessionID: string }) => {
			const entry = () => sessions()[props.sessionID];
			return (
				<Show when={entry() !== undefined && entry()?.hidden !== true}>
					<box flexDirection="column" paddingTop={1}>
						<text fg={context.theme.text.base}>Jev</text>
						<Show when={entry()?.checks !== undefined}>
							<text fg={context.theme.text.muted}>{countsRow(entry()!.checks!)}</text>
						</Show>
						<Show when={(entry()?.results.length ?? 0) === 0}>
							<text fg={context.theme.text.muted}>no checks yet</text>
						</Show>
						<For each={entry()?.results ?? []}>
							{result => (
								<box flexDirection="column">
									<text fg={color(result.tone)}>{resultRow(result)}</text>
									<For each={pointRows(result)}>
										{row => (
											<box flexDirection="row" gap={1} paddingLeft={2}>
												<text flexShrink={0} fg={color(row.tone)}>
													{row.symbol}
												</text>
												<text flexGrow={1} wrapMode="word" fg={context.theme.text.muted}>
													{row.text}
												</text>
											</box>
										)}
									</For>
								</box>
							)}
						</For>
					</box>
				</Show>
			);
		};
		let removeSection: (() => void) | undefined;
		const showSection = () => {
			removeSection ??= context.ui.slot({
				append: "sidebar.content",
				render: input => <Section sessionID={input.sessionID} />,
			});
		};
		const stopResults = rpc.events.on("result", event => {
			const result = event.data as unknown as ResultEvent;
			setSessions(all => ({
				...all,
				[result.sessionID]: addResult(all[result.sessionID], result),
			}));
			showSection();
		});
		const stopSidebar = rpc.events.on("sidebar", event => {
			const change = event.data as unknown as SidebarEvent;
			setSessions(all => ({
				...all,
				[change.sessionID]: setVisible(all[change.sessionID], change.visible),
			}));
			if (change.visible) showSection();
		});

		return () => {
			for (const stop of [stopNotices, stopResults, stopSidebar])
				if (typeof stop === "function") stop();
			removeSection?.();
		};
	},
});
