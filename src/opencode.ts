/**
 * OpenCode V2 host bridge.
 *
 * The controller was written against oh-my-pi's ExtensionAPI (`PiApi`): it registers tools and
 * commands and reacts to `input`, `before_agent_start`, `context`, `tool_call`, `tool_result`,
 * `session_stop` and the session lifecycle. This module implements that surface on top of the
 * OpenCode plugin context, so the controller and its tests stay host-neutral:
 *
 * | OMP event            | OpenCode V2                                                 |
 * | -------------------- | ----------------------------------------------------------- |
 * | `input`              | `session.hook("prompt")`                                    |
 * | `before_agent_start` | first `session.hook("experimental.step")` after a prompt    |
 * | `turn_end`           | every later step (not awaited), and                         |
 * |                      | `session.hook("experimental.idle")` before `session_stop`   |
 * | `context`            | every step; additions become messages, each sent once       |
 * | `tool_call`          | `tool.hook("execute.before")`                               |
 * | `tool_result`        | `tool.hook("execute.after")`                                |
 * | `session_stop`       | `session.hook("experimental.idle")`                         |
 * | `session_shutdown`   | `session.deleted` event                                     |
 *
 * Three more events exist only here: `workspace_change` (files changed, or may from now on, other than by
 * a call of the session that ended), `web_fetch` (a Code Mode script or an MCP tool returned text from
 * web pages) and `session_revert` (`session.revert.committed`).
 *
 * Whether a command changed files is seen rather than guessed: the bridge looks at the project's files
 * before and after it (`worktree.ts`). A test run that changed nothing leaves earlier results valid.
 *
 * A command in the background has no result yet when its call returns. OpenCode reports the end in a
 * message, read from the `session.inbox.enqueued` event. One the agent sent there itself then becomes
 * its `tool_result`; one OpenCode moved there after a timeout settles as an OMP background job.
 *
 * Model requests: `context`, `compaction` and `generate` all get the same constant text at the end of
 * `system`, so the prompt prefix stays cacheable. Everything that changes goes into the history as a
 * message, from the step hook. That hook never wakes a session, so a notice for the owner costs no
 * model request.
 *
 * OpenCode tool names and arguments are translated to the vocabulary the classifiers in `gates.ts`
 * read (`shell` -> `bash`, `patch` -> `edit`, `webfetch` -> `read` of a URL, `subagent` -> `task`).
 * OpenCode 2.7 has no `webfetch`: scripts call `fetch()` instead, which only the rows in the metadata of
 * `execute` show. Jev never blocks a call: the hooks only observe.
 *
 * A session with a `parentID` is a subagent: the host context reports `agent.kind = "sub"`, the
 * `jev_*` tools are removed from its requests and it receives no Jev guidance.
 */
import { isAbsolute, join, relative, sep } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { latestPrompt, type ContextArchive } from "./context.js";
import type { PiApi, PiToolDefinition, SchemaBuilder } from "./controller.js";
import { isConsequentialMutation, isFileEdit, namesChange } from "./gates.js";
import { pointsOf } from "./points.js";
import { displayName, verdictLine, verdictSummary, type VerdictSummary } from "./presentation.js";
import {
	CHECK_COUNTS,
	Jevstice,
	type CheckCount,
	type Notice,
	type Point,
	type ResultEvent,
	type SidebarEvent,
} from "./rpc.js";
import { jsonSchemaBuilder, toJsonSchema } from "./schema.js";
import { absolutePath } from "./sources.js";
import { asRecord } from "./types.js";
import { createWorktree } from "./worktree.js";

type Context = Parameters<Plugin.Plugin["setup"]>[0];
type Handler = (event: unknown, ctx: unknown) => unknown;
type Command = { description: string; handler: (args: string, ctx: unknown) => void };

/** Metadata that marks a Jevstice message as owner-facing; the bridge keeps it out of model requests. */
const OWNER_ONLY = "owner-only";

/** A message the step hook adds to the history. OpenCode hides it from transcripts without a `description`. */
interface StepMessage {
	text: string;
	description?: string;
	metadata: Record<string, unknown>;
}

/** What the `context`, `compaction` and `generate` hooks have in common. */
interface ModelRequest {
	readonly sessionID: string;
	system: { type: "text"; text: string }[];
	messages: RequestMessage[];
	tools: Record<string, unknown>;
}
interface RequestMessage {
	readonly content: unknown;
	readonly metadata?: Record<string, unknown>;
}

/** A tool call in the controller's vocabulary. */
interface Call {
	tool: string;
	input: Record<string, unknown>;
}

/** A shell command running in the background, by OpenCode's shell ID. */
interface BackgroundCommand {
	sessionID: string;
	callID: string;
	call: Call;
	/** OpenCode moved it there after a timeout, so the agent still expects its result. */
	awaited: boolean;
}

/** A command or an edit that hasn't ended. All sessions work on the same files. */
interface Running {
	sessionID: string;
	/** Another one ended with changed files while this one ran, so the change may be this one's. */
	suspect: boolean;
}

/** What the model already has from Jevstice in its history. A compaction or a revert drops it. */
interface Sent {
	/** Feedback messages, and the result IDs the model got from its own Jev calls. */
	feedback: Set<string>;
	checklist?: string;
}

/** A message for the model, in the tags OpenCode uses for its own reminders, so it doesn't read as the owner's. */
const modelMessage = (text: string, type: string): StepMessage => ({
	text: `<system-update>\n${text}\n</system-update>`,
	metadata: { jevstice: "feedback", type },
});

export interface BridgeOptions {
	/** Expose the Jev tools in Code Mode (`tools.jev.*`) instead of as direct tools. */
	codemode: boolean;
	/**
	 * Send each Jev result to the TUI part for the sidebar. Off by default; never reaches the model.
	 * This is the default for every session; `/jev-sidebar on|off` overrides it for one session.
	 */
	sidebar?: boolean;
	/** Has the prompts of this directory's sessions, also after a compaction took them out of a session. */
	archive: ContextArchive;
}

/** Background checks the controller archives with `appendEntry`, and their sidebar names. */
const AUTOMATIC: Readonly<Record<string, string>> = {
	"jev.acceptance": "Acceptance",
	"jev.diagnostic": "Action check",
	"jev.auto-triage": "Triage",
};

const removeLast = (text: string, part: string): string => {
	const index = text.lastIndexOf(part);
	return index === -1 ? text : text.slice(0, index) + text.slice(index + part.length);
};

/**
 * Drops the `Decision:` and `Jev result:` trailer lines that the verdict line replaces, so the
 * header costs about no extra tokens. Only the exact lines built from `details` are removed.
 */
export const withoutTrailers = (text: string, details: Record<string, unknown>): string => {
	let body = text;
	const resultId = details["resultId"];
	if (typeof resultId === "string") body = removeLast(body, `\nJev result: ${resultId}`);
	const decision = details["decision"];
	if (typeof decision === "string") {
		const dotted = removeLast(body, `\nDecision: ${decision}.`);
		body = dotted !== body ? dotted : removeLast(body, `\nDecision: ${decision}`);
	}
	return body;
};

/**
 * How Jev's checks ended, for the sidebar. The controller also counts every edit and command that needed no
 * automatic check as not checked. That is work coverage, which `/jev-status` shows.
 */
const checksOf = (diagnostics: unknown): Record<CheckCount, number> | undefined => {
	const { checks, work } = asRecord(diagnostics) ?? {};
	const counts = asRecord(checks);
	if (counts === undefined) return undefined;
	const count = (key: CheckCount) => Number(counts[key] ?? 0);
	return {
		...(Object.fromEntries(CHECK_COUNTS.map(key => [key, count(key)])) as Record<
			CheckCount,
			number
		>),
		not_checked: count("not_checked") - Number(asRecord(work)?.["not_checked"] ?? 0),
	};
};

/** The PiApi the controller registers on, plus `activate` to install the OpenCode registrations. */
export interface OpenCodeHost extends PiApi {
	zod: SchemaBuilder;
	/** Returns what removes them again. */
	activate(): Promise<() => Promise<void>>;
}

/** Text of an OpenCode tool result's `content`, which is a string or a list of text/file parts. */
const contentText = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => {
			const record = asRecord(part);
			return typeof record?.["text"] === "string" ? record["text"] : "";
		})
		.join("\n");
};

/** The files an OpenCode patch adds, updates, deletes or moves to. */
const patchPaths = (patch: string): string[] =>
	Array.from(
		patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gmu),
		match => match[1]!.trim(),
	);

/** The lines a `read` asks for, as OMP writes them after the path. Each part is a source of its own. */
const lineRange = ({ offset, limit }: Record<string, unknown>): string => {
	if (typeof offset !== "number" && typeof limit !== "number") return "";
	return `:${typeof offset === "number" ? offset : 1}${typeof limit === "number" ? `+${limit}` : "-"}`;
};

/** The exact text a `read` returned. What the model sees has a header and line numbers in it. */
const fileText = (output: unknown): { text: string; whole: boolean } | undefined => {
	const page = asRecord(output);
	const text = page?.["content"];
	return page?.["type"] === "text" && typeof text === "string" && text.length > 0
		? { text, whole: page["offset"] === 1 && page["next"] === undefined }
		: undefined;
};

const webPages = (values: unknown[]): string[] =>
	values.filter((url): url is string => typeof url === "string" && /^https?:\/\//iu.test(url));

/** The pages a Code Mode script read with `fetch()`, which has no tool hook of its own. */
const fetchedPages = (metadata: Record<string, unknown>): string[] => {
	const calls = metadata["toolCalls"];
	// A failed script returns its error instead of what it read.
	if (!Array.isArray(calls) || metadata["error"] === true) return [];
	return webPages(
		calls.map(entry => {
			const call = asRecord(entry);
			const request = asRecord(call?.["input"]);
			const read =
				call?.["tool"] === "fetch" &&
				call["status"] === "completed" &&
				request?.["method"] === "GET";
			return read ? request["url"] : undefined;
		}),
	);
};

/**
 * Whether a tool only reads, by its name or because it says so. OpenCode marks a tool that is safe to
 * repeat. That covers every MCP tool that declares itself read-only, and some writes, so the tool's
 * name must not say it changes something.
 */
const onlyReads = (tool: string, input: unknown, info: unknown): boolean =>
	!isConsequentialMutation(tool, input) ||
	(asRecord(asRecord(asRecord(info)?.["options"])?.["codemode"])?.["idempotent"] === true &&
		!namesChange(tool));

/** The pages a call returned text from, besides a `webfetch`, which is a `read` to the controller. */
const pagesOf = (
	tool: string,
	input: unknown,
	info: unknown,
	metadata: Record<string, unknown>,
): string[] => {
	if (tool === "execute") return fetchedPages(metadata);
	const args = asRecord(input);
	const urls = webPages([args?.["url"], args?.["urls"]].flat());
	return urls.length > 0 && tool !== "webfetch" && onlyReads(tool, input, info) ? urls : [];
};

/** OpenCode returns a failed command as a completed call; only the metadata tells how it ended. */
const commandFailed = (metadata: Record<string, unknown>): boolean =>
	(typeof metadata["exit"] === "number" && metadata["exit"] !== 0) ||
	typeof metadata["signal"] === "string" ||
	metadata["timeout"] === true ||
	metadata["killed"] === true;

/** The controller reads a failed command's exit status as `[exit code N]`. */
const commandText = (text: string, metadata: Record<string, unknown>): string =>
	commandFailed(metadata)
		? text.replace(/(^|\n)Exit code: (\d+)(?: \(\w+\))?$/u, "$1[exit code $2]")
		: text;

/** The output in the `<background-result ...>` notice of a finished command. */
const noticeOutput = (text: string, command: unknown): string => {
	const opening = `command="${String(command)}">\n`;
	const start = text.indexOf(opening);
	return text
		.slice(start === -1 ? 0 : start + opening.length)
		.replace(/\n<\/background-result>$/u, "");
};

/** A command the agent itself sends to the background, such as a dev server. It may never end. */
const isDetached = ({ tool, input }: Call): boolean =>
	tool === "bash" && (input["background"] === true || input["persistent"] === true);

const log = (...args: unknown[]): void => console.warn("jevstice:", ...args);

export function createOpenCodeHost(ctx: Context, options: BridgeOptions): OpenCodeHost {
	const directory = ctx.location.directory;
	/** `local://NAME` resolves to `<artifactsDir>/local/NAME` (see `artifact.ts`). */
	const artifactsDir = join(directory, ".opencode", "jev");
	const localDir = join(artifactsDir, "local");
	const handlers = new Map<string, Handler[]>();
	const tools: PiToolDefinition[] = [];
	const commands = new Map<string, Command>();
	/** Known sessions, each with its one lookup. */
	const seen = new Map<string, Promise<void>>();
	const busy = new Set<string>();
	const pendingPrompt = new Map<string, string>();
	/** The parent of every known subagent session. */
	const parents = new Map<string, string>();
	/** Owner notices waiting for the next model step. */
	const notices = new Map<string, StepMessage[]>();
	const sent = new Map<string, Sent>();
	const background = new Map<string, BackgroundCommand>();
	const worktree = createWorktree(directory);
	/** The state of the project's files when each session last looked at them. */
	const looks = new Map<string, string>();
	const running = new Map<string, Running>();

	/** Emits a live notice to the TUI part; set once `activate` registers the RPC. */
	let emitNotice: ((notice: Notice) => Promise<void>) | undefined;
	/** Emit to the TUI part; set by `activate`. */
	let emitResult: ((event: ResultEvent) => Promise<void>) | undefined;
	let emitSidebar: ((event: SidebarEvent) => Promise<void>) | undefined;
	/** Per-session `/jev-sidebar` choices; the `sidebar` option is the default. */
	const sidebarChoice = new Map<string, boolean>();
	const sidebarOn = (sessionID: string): boolean =>
		sidebarChoice.get(sessionID) ?? options.sidebar === true;

	const publishResult = (
		sessionID: string,
		summary: VerdictSummary,
		points: readonly Point[],
		automatic: boolean,
		diagnostics?: unknown,
	): void => {
		if (emitResult === undefined || !sidebarOn(sessionID)) return;
		const checks = checksOf(diagnostics);
		void emitResult({
			sessionID,
			name: summary.name,
			verdict: summary.verdict,
			tone: summary.tone,
			automatic,
			...(summary.target === undefined ? {} : { target: summary.target }),
			...(summary.resultId === undefined ? {} : { resultId: summary.resultId }),
			...(points.length === 0 ? {} : { points }),
			...(checks === undefined ? {} : { checks }),
		}).catch(error => log("could not emit a result", error));
	};

	/** Shows a notice in the TUI at once. */
	const showNotice = (sessionID: string, text: string, type: string): void => {
		void emitNotice?.({ sessionID, type, text }).catch(error =>
			log("could not emit a notice", error),
		);
	};

	/**
	 * Owner-facing notice: shown in the TUI at once and kept in the session history from the next model
	 * step on. The step hook records it without waking the session, unlike a synthetic message, which
	 * would make OpenCode send a request that ends with the previous answer. The message is removed from
	 * every model request; its text is only the label, because a compaction copies recent texts. The
	 * metadata has the full text.
	 */
	const notifyOwner = (
		sessionID: string,
		text: string,
		type: string,
		label = text.split("\n", 1)[0]!.slice(0, 160),
	): void => {
		showNotice(sessionID, text, type);
		notices.set(sessionID, [
			...(notices.get(sessionID) ?? []),
			{
				text: label,
				description: label,
				metadata: { jevstice: OWNER_ONLY, type, fullText: text },
			},
		]);
	};

	/** The per-call host context the controller reads (`sessionManager`, `ui`, `isIdle`). */
	const hostCtx = (sessionID: string): unknown => ({
		agent: { kind: parents.has(sessionID) ? "sub" : "main" },
		sessionManager: { getSessionId: () => sessionID, getArtifactsDir: () => artifactsDir },
		ui: {
			notify: (text: string, level?: string) => {
				if (level === "warning") notifyOwner(sessionID, text, "jev.notice");
			},
		},
		isIdle: () => !busy.has(sessionID),
	});

	const emit = async (event: string, payload: unknown, sessionID: string): Promise<unknown[]> => {
		const results: unknown[] = [];
		for (const handler of handlers.get(event) ?? []) {
			try {
				results.push(await handler(payload, hostCtx(sessionID)));
			} catch (error) {
				// A diagnostic failure must never break the host's own work.
				log(`${event} handler failed`, error);
			}
		}
		return results;
	};

	/** Whether files changed since this session last looked, by anyone; `undefined` if nobody can tell. */
	const filesChanged = async (sessionID: string): Promise<boolean | undefined> => {
		const now = await worktree.look();
		const before = looks.get(sessionID);
		if (now === undefined) looks.delete(sessionID);
		else looks.set(sessionID, now);
		return now === undefined || before === undefined ? undefined : now !== before;
	};

	/**
	 * After a reload, or when a session moves to this directory, its first event here comes in the middle of
	 * a turn. Another instance saw the prompt of that turn then, so this one looks it up (`prompted` is false).
	 */
	const startSession = async (sessionID: string, prompted: boolean): Promise<void> => {
		let prompt: string | undefined;
		try {
			const info = asRecord(await ctx.session.get({ sessionID }));
			if (typeof info?.["parentID"] === "string" && info["parentID"].length > 0)
				parents.set(sessionID, info["parentID"]);
			else if (!prompted) {
				const messages = await ctx.session.context({ sessionID });
				prompt =
					messages.findLast(message => message.type === "user")?.text ??
					latestPrompt(options.archive, sessionID)?.content;
			}
		} catch (error) {
			// Unknown parentage keeps the main-session behavior.
			log("could not read session info", error);
		}
		// Later looks compare with this one; they wait for it, but nothing else has to.
		void filesChanged(sessionID);
		await emit("session_start", {}, sessionID);
		if (prompt !== undefined) await policyFor(sessionID, prompt);
	};

	/** OMP had an explicit session start; OpenCode sessions are first seen at a prompt or tool call. */
	const ensureSession = (sessionID: string, prompted = false): Promise<void> => {
		const known = seen.get(sessionID) ?? startSession(sessionID, prompted);
		seen.set(sessionID, known);
		return known;
	};

	const forget = (sessionID: string): void => {
		seen.delete(sessionID);
		busy.delete(sessionID);
		pendingPrompt.delete(sessionID);
		parents.delete(sessionID);
		notices.delete(sessionID);
		sent.delete(sessionID);
		looks.delete(sessionID);
		sidebarChoice.delete(sessionID);
		for (const calls of [background, running])
			for (const [id, call] of calls) if (call.sessionID === sessionID) calls.delete(id);
	};

	const sentTo = (sessionID: string): Sent => {
		const known = sent.get(sessionID) ?? { feedback: new Set<string>() };
		sent.set(sessionID, known);
		return known;
	};

	/** `/jev-sidebar on|off`: show or hide Jev results in this session's sidebar; no argument reports the state. */
	const sidebarCommand = (sessionID: string, args: string): void => {
		const choice = args.trim().toLowerCase();
		if (choice === "on" || choice === "off") {
			const visible = choice === "on";
			sidebarChoice.set(sessionID, visible);
			void emitSidebar?.({ sessionID, visible }).catch(error =>
				log("could not update the sidebar", error),
			);
		} else if (choice.length > 0) {
			showNotice(
				sessionID,
				`Usage: /jev-sidebar on|off. The Jev sidebar is ${sidebarOn(sessionID) ? "on" : "off"} for this session.`,
				"jev.sidebar",
			);
			return;
		}
		showNotice(
			sessionID,
			`The Jev sidebar is ${sidebarOn(sessionID) ? "on" : "off"} for this session. It is display only and uses no model tokens.`,
			"jev.sidebar",
		);
	};

	/** A path inside `.opencode/jev/local` is the session artifact `local://NAME`, not a project file. */
	const artifactTarget = (path: string): string => {
		const full = absolutePath(path, directory);
		const name = relative(localDir, full);
		return name.length > 0 && !name.startsWith("..") && !isAbsolute(name) && !name.includes(sep)
			? `local://${name}`
			: full;
	};

	/** Translate one OpenCode tool call into the controller's tool vocabulary, or skip it. */
	const translate = (tool: string, input: unknown, info: unknown): Call | undefined => {
		// Jev's own tools are diagnostics, not workspace effects. Code Mode's `execute` is a container:
		// the tools it calls run their own hooks.
		if (tool.startsWith("jev_") || tool === "execute") return undefined;
		// OpenCode hands hooks frozen inputs; the controller owns a private copy.
		const args = asRecord(structuredClone(input)) ?? {};
		if (tool === "shell" || tool === "bash") return { tool: "bash", input: args };
		if (tool === "webfetch") return { tool: "read", input: { path: args["url"] } };
		if (tool === "websearch") return { tool: "web_search", input: args };
		if (tool === "subagent") return { tool: "task", input: args };
		if (tool === "patch" && typeof args["patchText"] === "string") {
			const patch = args["patchText"];
			return {
				tool: "edit",
				input: { paths: patchPaths(patch).map(artifactTarget), input: patch },
			};
		}
		const path = args["path"] ?? args["filePath"];
		const call: Call =
			typeof path === "string" && path.length > 0
				? { tool, input: { ...args, path: artifactTarget(path) } }
				: { tool, input: args };
		if (tool === "read" && typeof call.input["path"] === "string")
			call.input["path"] += lineRange(args);
		return isConsequentialMutation(tool, call.input) && onlyReads(tool, call.input, info)
			? undefined
			: call;
	};

	/**
	 * A subagent works in the same directory, so its changes make its parents' evidence stale. A parent
	 * that has seen these files itself has only evidence from after the change, unless the call `mayGoOn`
	 * or its change was already there before it ended.
	 */
	const reportChange = async (sessionID: string, call: Call, mayGoOn = false): Promise<void> => {
		const files = looks.get(sessionID);
		for (let id = parents.get(sessionID); id !== undefined; id = parents.get(id)) {
			if (!mayGoOn && files !== undefined && looks.get(id) === files) continue;
			if (files !== undefined) looks.set(id, files);
			await ensureSession(id);
			await emit("workspace_change", { toolName: call.tool, input: call.input }, id);
		}
	};

	/** Whether a call that ended is known to have left the project's files as they were. */
	const changedNothing = async (
		{ sessionID, callID, call }: Omit<BackgroundCommand, "awaited">,
		succeeded: boolean,
	): Promise<boolean> => {
		// Starting a subagent changes nothing by itself: the subagent reports its own changes.
		if (call.tool === "task") return true;
		if (!isConsequentialMutation(call.tool, call.input)) return false;
		const changed = await filesChanged(sessionID);
		const suspect = running.get(callID)?.suspect === true;
		running.delete(callID);
		// An edit that succeeded changed its file, wherever that is.
		const edited = isFileEdit(call.tool) && succeeded;
		if (changed === false && !suspect && !edited && worktree.covers(call.input)) return true;
		// The change counts as this call's. If it was made by one that still runs, it counts again when
		// that one ends, because the results until then may be from before it.
		if (changed === true && !edited) for (const other of running.values()) other.suspect = true;
		await reportChange(sessionID, call, suspect);
		return false;
	};

	/** Record how a background command ended, as evidence of the session that ran it. */
	const finishCommand = async (
		shellID: string,
		status: "completed" | "failed" | "cancelled",
		text: string,
		truncated = false,
	): Promise<void> => {
		const command = background.get(shellID);
		if (command === undefined) return;
		background.delete(shellID);
		const { sessionID, callID, call, awaited } = command;
		// Stopping a dev server says nothing about the work.
		if (!awaited && status === "cancelled") {
			running.delete(callID);
			return;
		}
		const unchanged = await changedNothing(command, status === "completed");
		const files = unchanged ? { filesChanged: false } : {};
		if (awaited) {
			const resultText = truncated ? `${text}\n[host output incomplete]` : text;
			const job = { jobId: shellID, type: call.tool, status, resultText, ...files };
			await emit(
				"context",
				{
					messages: [
						{
							role: "custom",
							customType: "async-result",
							details: { jobs: [job] },
							timestamp: Date.now(),
						},
					],
				},
				sessionID,
			);
		} else {
			await emit(
				"tool_result",
				{
					toolCallId: callID,
					toolName: call.tool,
					input: call.input,
					content: [{ type: "text", text }],
					isError: status === "failed",
					details: { ...files, ...(truncated ? { meta: { limits: { truncated } } } : {}) },
				},
				sessionID,
			);
		}
	};

	/** Reads OpenCode's message that a background command ended. Other messages change nothing. */
	const readNotice = async (
		text: string,
		metadata: Readonly<Record<string, unknown>> | undefined,
	): Promise<void> => {
		const shellID = metadata?.["shellID"];
		if (metadata?.["source"] !== "shell" || typeof shellID !== "string") return;
		const command = background.get(shellID);
		if (command === undefined) return;
		const exit = metadata["exit"];
		const stopped =
			metadata["state"] === "cancelled" ||
			metadata["killed"] === true ||
			typeof metadata["signal"] === "string" ||
			(typeof exit === "number" && exit > 128);
		await finishCommand(
			shellID,
			stopped
				? "cancelled"
				: metadata["state"] === "error" || commandFailed(metadata)
					? "failed"
					: "completed",
			commandText(noticeOutput(text, command.call.input["command"]), metadata),
			metadata["truncated"] === true,
		);
	};

	/** The controller's prompt texts: the constant guidance, then the approved obligations. None while Jev is off. */
	const policyFor = async (sessionID: string, prompt?: string): Promise<string[]> => {
		const [result] = await emit(
			"before_agent_start",
			{ reason: prompt === undefined ? "revive" : "prompt", prompt, systemPrompt: [] },
			sessionID,
		);
		const texts = asRecord(result)?.["systemPrompt"];
		return Array.isArray(texts)
			? texts.filter((entry): entry is string => typeof entry === "string")
			: [];
	};

	/** The approved obligations, sent when they change. */
	const checklistUpdate = (sessionID: string, checklist: string | undefined): StepMessage[] => {
		const known = sentTo(sessionID);
		const previous = known.checklist;
		if (checklist === previous) return [];
		known.checklist = checklist;
		const text =
			checklist === undefined
				? "The approved Jev obligations and plan steps listed earlier no longer apply."
				: previous === undefined
					? checklist
					: `This replaces the approved list from earlier.\n\n${checklist}`;
		return [modelMessage(text, "jev.checklist")];
	};

	/** The controller's feedback for the model, each message once: later requests find it in the history. */
	const newFeedback = async (sessionID: string): Promise<StepMessage[]> => {
		const [result] = await emit("context", { messages: [] }, sessionID);
		const known = sentTo(sessionID).feedback;
		const messages = asRecord(result)?.["messages"];
		return (Array.isArray(messages) ? messages : []).flatMap((value: unknown) => {
			const message = asRecord(value);
			const text = message?.["content"];
			const type = message?.["customType"];
			if (typeof text !== "string" || typeof type !== "string") return [];
			const details = asRecord(message?.["details"]);
			const resultId = details?.["resultId"];
			// The model saw its own check's result already, and a pending one says nothing yet.
			if (details?.["status"] === "pending") return [];
			if (typeof resultId === "string" && known.has(resultId)) return [];
			const key = `${type}\n${String(message?.["timestamp"])}\n${text}`;
			if (known.has(key)) return [];
			known.add(key);
			return [modelMessage(text, type)];
		});
	};

	/** Give one model request the constant guidance, and take out what the model must not see. */
	const shapeRequest = async (event: ModelRequest): Promise<void> => {
		const { sessionID, messages } = event;
		await ensureSession(sessionID);
		if (parents.has(sessionID)) {
			// A subagent carries none of the diagnostic schemas.
			for (const name of Object.keys(event.tools))
				if (name.startsWith("jev_")) delete event.tools[name];
		} else {
			const [guidance] = await policyFor(sessionID);
			if (guidance !== undefined) event.system.push({ type: "text", text: guidance });
		}
		// Owner-only notices (status, mode) never reach the model.
		for (let index = messages.length - 1; index >= 0; index -= 1)
			if (messages[index]?.metadata?.["jevstice"] === OWNER_ONLY) messages.splice(index, 1);
		// The event brings a notice sooner, but a command can end before its call has even returned.
		for (const { content, metadata } of messages) await readNotice(contentText(content), metadata);
	};

	const api: OpenCodeHost = {
		zod: jsonSchemaBuilder(),
		logger: { warn: log },
		on(event, handler) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerTool(tool) {
			tools.push(tool);
		},
		registerCommand(name, command) {
			commands.set(name, command);
		},
		appendEntry(type, data) {
			// Background checks have no tool row in OpenCode; the sidebar is their only display.
			const name = AUTOMATIC[type];
			const record = asRecord(data);
			const outcome = asRecord(record?.["outcome"]);
			const sessionID = record?.["sessionId"];
			if (name === undefined || outcome === undefined || typeof sessionID !== "string") return;
			const result = {
				ok: outcome["ok"] !== false,
				text: typeof outcome["text"] === "string" ? outcome["text"] : "",
				details: asRecord(outcome["details"]) ?? {},
			};
			const summary = verdictSummary(name, result);
			const subject =
				typeof record?.["subject"] === "string"
					? record["subject"].replace(/^Jev\s*·\s*/u, "")
					: "";
			const target =
				type === "jev.diagnostic" && subject.length > 0 ? subject.slice(0, 40) : summary.target;
			publishResult(
				sessionID,
				{ ...summary, ...(target === undefined ? {} : { target }) },
				pointsOf(type, result),
				true,
			);
		},
		sendMessage(payload) {
			const record = asRecord(payload);
			const sessionID = record?.["sessionId"];
			const text = record?.["content"];
			if (typeof sessionID !== "string" || typeof text !== "string") return;
			const summary = asRecord(record?.["details"])?.["summary"];
			notifyOwner(
				sessionID,
				text,
				typeof record?.["customType"] === "string" ? record["customType"] : "jev",
				typeof summary === "string" ? summary : undefined,
			);
		},
		async activate() {
			const rpc = await ctx.rpc.register(Jevstice, {});
			emitNotice = notice => rpc.events.emit("notice", { ...notice });
			emitResult = event => rpc.events.emit("result", { ...event });
			emitSidebar = event => rpc.events.emit("sidebar", { ...event });
			const registrations = [
				rpc,
				await ctx.tool.transform(editor => {
					editor.namespace({
						name: "jev",
						description:
							"Jevstice diagnostic checks. Advisory only: no verdict grants or withholds permission.",
					});
					for (const tool of tools) {
						editor.add({
							name: tool.name.replace(/^jev_/u, ""),
							description: tool.description,
							input: toJsonSchema(tool.parameters),
							options: { namespace: "jev", codemode: options.codemode },
							execute: async (input, context) => {
								const result = asRecord(
									await tool.execute(
										context.id,
										structuredClone(input),
										context.signal,
										undefined,
										hostCtx(context.sessionID),
									),
								);
								const details = asRecord(result?.["details"]) ?? {};
								const text = contentText(result?.["content"]);
								if (typeof details["resultId"] === "string")
									sentTo(context.sessionID).feedback.add(details["resultId"]);
								// OpenCode draws no custom tool row, so the verdict leads the result text.
								const outcome = { ok: result?.["isError"] !== true, text, details };
								const summary = verdictSummary(displayName(tool.label), outcome, input);
								const line = verdictLine(summary);
								if (tool.name !== "jev_context")
									publishResult(
										context.sessionID,
										summary,
										pointsOf(tool.name, outcome, input),
										false,
										details["diagnostics"],
									);
								return {
									content: `${line}\n${withoutTrailers(text, details)}`,
									// OpenCode freezes results and rejects non-JSON metadata (an undefined
									// value fails the whole session), so hand it a plain JSON copy.
									metadata: JSON.parse(
										JSON.stringify({
											title: line,
											summary: details["summary"],
											kind: details["kind"],
											resultId: details["resultId"],
											diagnostics: details["diagnostics"],
											isError: result?.["isError"] === true,
										}),
									),
								};
							},
						});
					}
				}),
				await ctx.command.transform(editor => {
					for (const [name, command] of commands) {
						editor.add({
							name,
							description: command.description,
							execute: async ({ sessionID, prompt }) => {
								await ensureSession(sessionID);
								// A mode switch restarts the result IDs, so an old one must not hide a new result.
								if (name === "jev" && prompt.text.trim().length > 0)
									sentTo(sessionID).feedback.clear();
								command.handler(prompt.text, hostCtx(sessionID));
							},
						});
					}
					editor.add({
						name: "jev-sidebar",
						description: "Show or hide Jev results in this session's sidebar: /jev-sidebar on|off",
						execute: async ({ sessionID, prompt }) => {
							await ensureSession(sessionID);
							sidebarCommand(sessionID, prompt.text);
						},
					});
				}),
				await ctx.session.hook("prompt", async event => {
					await ensureSession(event.sessionID, true);
					await emit("input", { source: "interactive", text: event.prompt.text }, event.sessionID);
					pendingPrompt.set(event.sessionID, event.prompt.text);
				}),
				await ctx.session.hook("experimental.step", async event => {
					const sessionID = event.sessionID;
					busy.add(sessionID);
					await ensureSession(sessionID);
					event.messages.push(...(notices.get(sessionID) ?? []));
					notices.delete(sessionID);
					const prompt = pendingPrompt.get(sessionID);
					pendingPrompt.delete(sessionID);
					const [, checklist] = await policyFor(sessionID, prompt);
					// A later step in the same execution means the previous turn ended. Automatic triage runs in
					// the background so the model request is not delayed.
					if (prompt === undefined) void emit("turn_end", {}, sessionID);
					if (parents.has(sessionID)) return;
					event.messages.push(
						...checklistUpdate(sessionID, checklist),
						...(await newFeedback(sessionID)),
					);
				}),
				await ctx.session.hook("context", shapeRequest),
				await ctx.session.hook("compaction", shapeRequest),
				await ctx.session.hook("generate", shapeRequest),
				await ctx.tool.hook("execute.before", async event => {
					const call = translate(event.tool, event.input, event.info);
					if (call === undefined) return;
					const { sessionID } = event;
					const { tool: toolName, input } = call;
					await ensureSession(sessionID);
					const consequential = toolName !== "task" && isConsequentialMutation(toolName, input);
					// The owner or a dev server can change files between two calls.
					const changed =
						consequential && !isFileEdit(toolName) && (await filesChanged(sessionID)) === true;
					if (consequential) running.set(event.id, { sessionID, suspect: false });
					// A command in the background may change files for as long as it runs.
					if (changed || isDetached(call))
						await emit("workspace_change", { toolName, input }, sessionID);
					if (changed) await reportChange(sessionID, call);
					await emit("tool_call", { toolCallId: event.id, toolName, input }, sessionID);
				}),
				await ctx.tool.hook("execute.after", async event => {
					const { sessionID } = event;
					const metadata = event.status === "error" ? {} : (asRecord(event.result.metadata) ?? {});
					const pages = pagesOf(event.tool, event.input, event.info, metadata);
					if (event.status !== "error" && pages.length > 0) {
						await ensureSession(sessionID);
						const text = contentText(event.result.content);
						const script = event.tool === "execute";
						await emit("web_fetch", { urls: pages, text, script }, sessionID);
					}
					const call = translate(event.tool, event.input, event.info);
					if (call === undefined) return;
					await ensureSession(sessionID);
					const started = { sessionID, callID: event.id, call };
					const shellID = metadata["shellID"];
					const goesOn =
						call.tool === "bash" && metadata["status"] === "running" && typeof shellID === "string";
					if (goesOn) {
						const awaited = !isDetached(call);
						background.set(shellID, { ...started, awaited });
						if (isConsequentialMutation(call.tool, call.input))
							await reportChange(sessionID, call, true);
						// Nothing is known about it yet. Its notice brings the result.
						if (!awaited) return;
					}
					const unchanged = !goesOn && (await changedNothing(started, event.status !== "error"));
					const file =
						call.tool === "read" && event.status !== "error"
							? fileText(event.result.output)
							: undefined;
					const text =
						event.status === "error"
							? event.error.message
							: (file?.text ??
								(contentText(event.result.content) || JSON.stringify(event.result.output ?? "")));
					const failed = call.tool === "bash" && commandFailed(metadata);
					await emit(
						"tool_result",
						{
							toolCallId: event.id,
							toolName: call.tool,
							input: call.input,
							content: [{ type: "text", text: failed ? commandText(text, metadata) : text }],
							isError: event.status === "error" || failed,
							details: {
								...(goesOn ? { async: { jobId: shellID, type: call.tool } } : {}),
								...(metadata["truncated"] === true
									? { meta: { limits: { truncated: true } } }
									: {}),
								...(unchanged ? { filesChanged: false } : {}),
								...(file?.whole === true ? { wholeFile: true } : {}),
							},
						},
						sessionID,
					);
				}),
				await ctx.session.hook("experimental.idle", async event => {
					const sessionID = event.sessionID;
					busy.delete(sessionID);
					if (!seen.has(sessionID)) return;
					// A turn without tool calls ends here; triage must exist before the completion review.
					await emit("turn_end", {}, sessionID);
					// A subagent has no Jev tools, and its parent reviews the work.
					if (parents.has(sessionID)) return;
					// The session's own background work wakes it again, so the turn isn't over. A command the
					// agent sent there itself, such as a dev server, may run on.
					const waiting = event.background.some(
						item =>
							item.sessionID === sessionID &&
							(item.kind !== "shell" || background.get(item.shellID)?.awaited === true),
					);
					if (waiting) return;
					const [result] = await emit("session_stop", {}, sessionID);
					const decision = asRecord(result);
					// The research reminder gets one follow-up; a synthetic message continues the same execution.
					if (
						decision?.["continue"] === true &&
						typeof decision["additionalContext"] === "string"
					) {
						await ctx.session.synthetic({
							sessionID,
							text: decision["additionalContext"],
							metadata: { jevstice: "fact-check-reminder" },
						});
					}
				}),
			];
			const stop = new AbortController();
			void (async () => {
				for await (const event of ctx.event.subscribe({
					types: [
						"experimental.job.updated",
						"session.inbox.enqueued",
						"session.compaction.ended",
						"session.revert.committed",
						"session.deleted",
					],
					signal: stop.signal,
				})) {
					if (event.type === "experimental.job.updated") {
						// A cancelled command may send no notice.
						const { info } = event.data;
						if (info.kind === "shell" && info.status === "cancelled")
							await finishCommand(info.shellID, "cancelled", "");
						continue;
					}
					if (event.type === "session.inbox.enqueued") {
						const { item } = event.data;
						if (item.type === "synthetic")
							await readNotice(item.payload.text, item.payload.metadata);
						continue;
					}
					const { sessionID } = event.data;
					// The messages sent so far left the history; whatever still applies is sent again.
					sent.delete(sessionID);
					if (event.type === "session.revert.committed") {
						await filesChanged(sessionID);
						await emit("session_revert", {}, sessionID);
					}
					if (event.type === "session.deleted") {
						await emit("session_shutdown", {}, sessionID);
						forget(sessionID);
					}
				}
			})().catch(error => {
				if (!stop.signal.aborted) log("session event stream ended", error);
			});
			return async () => {
				emitNotice = undefined;
				emitResult = undefined;
				emitSidebar = undefined;
				stop.abort();
				await Promise.all(registrations.map(registration => registration.dispose()));
			};
		},
	};
	return api;
}
