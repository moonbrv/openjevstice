/**
 * OpenCode V2 host bridge.
 *
 * The controller was written against oh-my-pi's ExtensionAPI (`PiApi`): it registers tools and
 * commands and reacts to `input`, `before_agent_start`, `context`, `tool_call`, `tool_result`,
 * `session_stop` and the session lifecycle. This module implements that surface on top of the
 * OpenCode plugin context, so the controller and its tests stay host-neutral:
 *
 * | OMP event            | OpenCode V2                                                   |
 * | -------------------- | ------------------------------------------------------------- |
 * | `input`              | `session.hook("prompt")`                                      |
 * | `before_agent_start` | first `session.hook("context")` after an admitted prompt      |
 * | `turn_end`           | every later `session.hook("context")` (not awaited), and      |
 * |                      | `session.hook("experimental.idle")` before `session_stop`     |
 * | `context`            | every `session.hook("context")`; additions go to `system`     |
 * | `tool_call`          | `tool.hook("execute.before")`                                 |
 * | `tool_result`        | `tool.hook("execute.after")`                                  |
 * | `session_stop`       | `session.hook("experimental.idle")`                           |
 * | `session_shutdown`   | `session.deleted` event                                       |
 *
 * OpenCode tool names and arguments are translated to the vocabulary the classifiers in `gates.ts`
 * read (`shell` -> `bash`, `webfetch` -> `read` of a URL, `subagent` -> `task`). Jev never blocks
 * a call: the hooks only observe.
 *
 * A session with a `parentID` is a subagent: the host context reports `agent.kind = "sub"`, the
 * `jev_*` tools are removed from its requests and it receives no Jev guidance.
 */
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { PiApi, PiToolDefinition, SchemaBuilder } from "./controller.js";
import { Jevstice, type Notice } from "./rpc.js";
import { jsonSchemaBuilder, toJsonSchema } from "./schema.js";
import { asRecord } from "./types.js";

type Context = Parameters<Plugin.Plugin["setup"]>[0];
type Handler = (event: unknown, ctx: unknown) => unknown;
type Command = { description: string; handler: (args: string, ctx: unknown) => void };

/** Metadata that marks a Jevstice message as owner-facing; the bridge keeps it out of model requests. */
const OWNER_ONLY = "owner-only";

export interface BridgeOptions {
	/** Expose the Jev tools in Code Mode (`tools.jev.*`) instead of as direct tools. */
	codemode: boolean;
}

/** The PiApi the controller registers on, plus `activate` to install the OpenCode registrations. */
export interface OpenCodeHost extends PiApi {
	zod: SchemaBuilder;
	activate(): Promise<() => void>;
}

/** Text of an OpenCode tool result's `content`, which is a string or a list of text/file parts. */
const contentText = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(part => {
		const record = asRecord(part);
		return typeof record?.["text"] === "string" ? record["text"] : "";
	}).join("\n");
};

export function createOpenCodeHost(ctx: Context, options: BridgeOptions): OpenCodeHost {
	const directory = ctx.location.directory;
	/** `local://NAME` resolves to `<artifactsDir>/local/NAME` (see `artifact.ts`). */
	const artifactsDir = join(directory, ".opencode", "jev");
	const localDir = join(artifactsDir, "local");
	const handlers = new Map<string, Handler[]>();
	const tools: PiToolDefinition[] = [];
	const commands = new Map<string, Command>();
	const seen = new Set<string>();
	const busy = new Set<string>();
	const pendingPrompt = new Map<string, string>();
	const injected = new Map<string, string[]>();
	/** Sessions that have a parent session; looked up once per session. */
	const subagents = new Set<string>();

	const log = (...args: unknown[]): void => console.warn("jevstice:", ...args);

	/** Emits a live notice to the TUI part; set once `activate` registers the RPC. */
	let emitNotice: ((notice: Notice) => Promise<void>) | undefined;

	/**
	 * Owner-facing notice: removed from every model request, starts no turn. The synthetic message
	 * keeps it in the session history but waits in the inbox until the next wake, so the TUI part
	 * also gets it as a live event and shows it at once.
	 */
	const notifyOwner = (sessionID: string, text: string, type: string): void => {
		void ctx.session.synthetic({ sessionID, text, metadata: { jevstice: OWNER_ONLY, type }, resume: false })
			.catch(error => log("could not deliver a session message", error));
		void emitNotice?.({ sessionID, type, text }).catch(error => log("could not emit a notice", error));
	};

	/** The per-call host context the controller reads (`sessionManager`, `ui`, `isIdle`). */
	const hostCtx = (sessionID: string): unknown => ({
		agent: { kind: subagents.has(sessionID) ? "sub" : "main" },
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

	/** OMP had an explicit session start; OpenCode sessions are first seen at a prompt or tool call. */
	const ensureSession = async (sessionID: string): Promise<void> => {
		if (seen.has(sessionID)) return;
		seen.add(sessionID);
		try {
			const info = asRecord(await ctx.session.get({ sessionID }));
			if (typeof info?.["parentID"] === "string" && info["parentID"].length > 0) subagents.add(sessionID);
		} catch (error) {
			// Unknown parentage keeps the main-session behavior.
			log("could not read session info", error);
		}
		await emit("session_start", {}, sessionID);
	};

	const forget = (sessionID: string): void => {
		seen.delete(sessionID);
		busy.delete(sessionID);
		pendingPrompt.delete(sessionID);
		injected.delete(sessionID);
		subagents.delete(sessionID);
	};

	const absolute = (path: string): string => isAbsolute(path) ? path : resolve(directory, path);

	/** A path inside `.opencode/jev/local` is the session artifact `local://NAME`, not a project file. */
	const artifactTarget = (path: string): string => {
		const full = absolute(path);
		const name = relative(localDir, full);
		return name.length > 0 && !name.startsWith("..") && !isAbsolute(name) && !name.includes(sep) ? `local://${name}` : full;
	};

	/** Translate one OpenCode tool call into the controller's tool vocabulary, or skip it. */
	const translate = (tool: string, input: unknown): { tool: string; input: unknown } | undefined => {
		// Jev's own tools are diagnostics, not workspace effects. Code Mode's `execute` is a container:
		// the tools it calls run their own hooks.
		if (tool.startsWith("jev_") || tool === "execute") return undefined;
		// OpenCode hands hooks frozen inputs; the controller owns a private copy.
		const args = asRecord(structuredClone(input)) ?? {};
		if (tool === "shell" || tool === "bash") return { tool: "bash", input: args };
		if (tool === "webfetch") return { tool: "read", input: { path: args["url"] } };
		if (tool === "websearch") return { tool: "web_search", input: args };
		if (tool === "subagent") return { tool: "task", input: args };
		const path = args["path"] ?? args["filePath"];
		if (typeof path === "string" && path.length > 0) return { tool, input: { ...args, path: artifactTarget(path) } };
		return { tool, input: args };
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
		sendMessage(payload) {
			const record = asRecord(payload);
			const sessionID = record?.["sessionId"];
			const text = record?.["content"];
			if (typeof sessionID !== "string" || typeof text !== "string") return;
			notifyOwner(sessionID, text, typeof record?.["customType"] === "string" ? record["customType"] : "jev");
		},
		async activate() {
			const rpc = await ctx.rpc.register(Jevstice, {});
			emitNotice = notice => rpc.events.emit("notice", { ...notice });
			const registrations = [
				rpc,
				await ctx.tool.transform(editor => {
					editor.namespace({ name: "jev", description: "Jevstice diagnostic checks. Advisory only: no verdict grants or withholds permission." });
					for (const tool of tools) {
						editor.add({
							name: tool.name.replace(/^jev_/u, ""),
							description: tool.description,
							input: toJsonSchema(tool.parameters),
							options: { namespace: "jev", codemode: options.codemode },
							execute: async (input, context) => {
								const result = asRecord(await tool.execute(context.id, structuredClone(input), context.signal, undefined, hostCtx(context.sessionID)));
								const details = asRecord(result?.["details"]) ?? {};
								return {
									content: contentText(result?.["content"]),
									// OpenCode freezes results and rejects non-JSON metadata (an undefined
									// value fails the whole session), so hand it a plain JSON copy.
									metadata: JSON.parse(JSON.stringify({
										title: `${tool.label}: ${String(details["summary"] ?? "")}`,
										summary: details["summary"],
										kind: details["kind"],
										resultId: details["resultId"],
										diagnostics: details["diagnostics"],
										isError: result?.["isError"] === true,
									})),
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
								// A mode switch replaces the injected workflow at the next prompt.
								if (name === "jev") injected.delete(sessionID);
								command.handler(prompt.text, hostCtx(sessionID));
							},
						});
					}
				}),
				await ctx.session.hook("prompt", async event => {
					await ensureSession(event.sessionID);
					await emit("input", { source: "interactive", text: event.prompt.text }, event.sessionID);
					pendingPrompt.set(event.sessionID, event.prompt.text);
				}),
				await ctx.session.hook("context", async event => {
					const sessionID = event.sessionID;
					busy.add(sessionID);
					await ensureSession(sessionID);
					const prompt = pendingPrompt.get(sessionID);
					if (prompt !== undefined) {
						pendingPrompt.delete(sessionID);
						const [result] = await emit("before_agent_start", { reason: "prompt", prompt, systemPrompt: [] }, sessionID);
						const policy = asRecord(result)?.["systemPrompt"];
						injected.set(sessionID, Array.isArray(policy) ? policy.filter((entry): entry is string => typeof entry === "string") : []);
					} else {
						// A later request in the same execution means the previous turn ended. Automatic
						// triage runs in the background so the model request is not delayed.
						void emit("turn_end", {}, sessionID);
					}
					const subagent = subagents.has(sessionID);
					if (subagent) {
						// A subagent carries none of the diagnostic schemas.
						for (const name of Object.keys(event.tools)) if (name.startsWith("jev_")) delete event.tools[name];
					}
					// OMP's context event appended hidden custom messages; here they become system text.
					const [extra] = await emit("context", { messages: [] }, sessionID);
					const added = (asRecord(extra)?.["messages"] as unknown[] | undefined ?? []).flatMap(value => {
						const content = asRecord(value)?.["content"];
						return typeof content === "string" ? [content] : [];
					});
					const texts = subagent ? [] : [...(injected.get(sessionID) ?? []), ...added];
					if (texts.length > 0) event.system.push({ type: "text", text: texts.join("\n\n") });
					// Owner-only notices (status, mode) never reach the model.
					for (let index = event.messages.length - 1; index >= 0; index -= 1) {
						if (event.messages[index]?.metadata?.["jevstice"] === OWNER_ONLY) event.messages.splice(index, 1);
					}
				}),
				await ctx.tool.hook("execute.before", async event => {
					const call = translate(event.tool, event.input);
					if (call === undefined) return;
					await ensureSession(event.sessionID);
					await emit("tool_call", { toolCallId: event.id, toolName: call.tool, input: call.input }, event.sessionID);
				}),
				await ctx.tool.hook("execute.after", async event => {
					const call = translate(event.tool, event.input);
					if (call === undefined) return;
					await ensureSession(event.sessionID);
					const background = call.tool === "bash" && asRecord(call.input)?.["background"] === true;
					const text = event.status === "error" ? event.error.message
						: background ? `${contentText(event.result.content)}\n[background job started; its output was not observed]`
							: contentText(event.result.content) || JSON.stringify(event.result.output ?? "");
					await emit("tool_result", {
						toolCallId: event.id, toolName: call.tool, input: call.input,
						content: [{ type: "text", text }], isError: event.status === "error", details: {},
					}, event.sessionID);
				}),
				await ctx.session.hook("experimental.idle", async event => {
					const sessionID = event.sessionID;
					busy.delete(sessionID);
					if (!seen.has(sessionID)) return;
					// A turn without tool calls ends here; triage must exist before the completion review.
					await emit("turn_end", {}, sessionID);
					const [result] = await emit("session_stop", {}, sessionID);
					const decision = asRecord(result);
					// The research reminder gets one follow-up; a synthetic message continues the same execution.
					if (decision?.["continue"] === true && typeof decision["additionalContext"] === "string") {
						await ctx.session.synthetic({ sessionID, text: decision["additionalContext"], metadata: { jevstice: "fact-check-reminder" } });
					}
				}),
			];
			const stop = new AbortController();
			void (async () => {
				for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: stop.signal })) {
					const sessionID = event.data.sessionID;
					await emit("session_shutdown", {}, sessionID);
					forget(sessionID);
				}
			})().catch(error => {
				if (!stop.signal.aborted) log("session event stream ended", error);
			});
			return () => {
				emitNotice = undefined;
				stop.abort();
				for (const registration of registrations) void registration.dispose();
			};
		},
	};
	return api;
}
