/** The OpenCode bridge against a fake plugin context that freezes what it hands over, like OpenCode. */
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { EventEmitter, on } from "node:events";
import { writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createContextArchive } from "../src/context.js";
import { createJevController } from "../src/controller.js";
import { createOpenCodeHost } from "../src/opencode.js";
import { answeringJudge, boundaryConfig } from "./helpers.js";

const deepFreeze = <T>(value: T): T => {
	if (value !== null && typeof value === "object") {
		for (const child of Object.values(value)) deepFreeze(child);
		Object.freeze(value);
	}
	return value;
};

type Fn = (...args: any[]) => any;
type Metadata = Record<string, unknown>;
type StepMessage = { text: string; description?: string; metadata?: Metadata };
type Message = { role: string; content: { type: string; text: string }[]; metadata?: Metadata };
type Result = {
	content?: unknown;
	output?: unknown;
	metadata?: Metadata;
	error?: string;
	info?: unknown;
	/** What the call does between the two hooks. */
	effect?: () => unknown;
};

async function bridge(parents: Record<string, string> = {}, options: { sidebar?: boolean } = {}) {
	const directory = await mkdtemp(join(tmpdir(), "jev-opencode-"));
	const events = new EventEmitter();
	const tools = new Map<string, { execute: Fn; input: unknown; options: unknown }>();
	const hooks = new Map<string, Fn>();
	const commands = new Map<string, Fn>();
	const synthetic: Record<string, unknown>[] = [];
	const notices: { name: string; data: unknown }[] = [];
	const registration = { dispose: async () => {} };
	const ctx = {
		location: { directory },
		rpc: {
			register: async () => ({
				...registration,
				events: {
					emit: async (name: string, data: unknown) => {
						notices.push({ name, data });
					},
				},
			}),
		},
		tool: {
			transform: async (fn: Fn) => {
				fn({ namespace: () => {}, add: (tool: any) => tools.set(`jev_${tool.name}`, tool) });
				return registration;
			},
			hook: async (name: string, fn: Fn) => {
				hooks.set(`tool.${name}`, fn);
				return registration;
			},
		},
		command: {
			transform: async (fn: Fn) => {
				fn({ add: (command: any) => commands.set(command.name, command.execute) });
				return registration;
			},
		},
		session: {
			hook: async (name: string, fn: Fn) => {
				hooks.set(`session.${name}`, fn);
				return registration;
			},
			synthetic: async (message: Record<string, unknown>) => {
				synthetic.push(message);
				return {};
			},
			get: async ({ sessionID }: { sessionID: string }) => ({
				id: sessionID,
				...(parents[sessionID] ? { parentID: parents[sessionID] } : {}),
			}),
			// Only a prompt has no metadata here; what plugins and OpenCode add is no user message.
			context: async ({ sessionID }: { sessionID: string }) =>
				historyOf(sessionID).map(({ content, metadata }) => ({
					type: metadata === undefined ? "user" : "synthetic",
					text: content[0]!.text,
				})),
		},
		event: {
			subscribe: async function* ({ types, signal }: { types: string[]; signal: AbortSignal }) {
				for await (const [{ handled, ...event }] of on(events, "event", { signal })) {
					if (types.includes(event.type)) yield event;
					// The bridge asks for the next event once it is done with this one.
					handled();
				}
			},
		},
	};
	const archive = createContextArchive(directory);
	const host = createOpenCodeHost(ctx as never, { codemode: false, archive, ...options });
	const { judge, calls } = answeringJudge({
		triage: { probability: 0.95 },
		needs_development: { probability: 0.95 },
		coverage: { label: "complete", probability: 0.95 },
		item_1: { label: "supported", probability: 0.95 },
		objective: { label: "answered" },
		fact_0: { label: "supported" },
		relevance_0: { label: "relevant" },
		section_0: { label: "relevant" },
		requirement_1: { label: "observed" },
		requirement_1_execution: { label: "evidence_1" },
		requirement_1_code: { label: "not_needed" },
		amendment: { label: "continue" },
	});
	let answering = Promise.resolve();
	/** Holds every judge answer until the returned function is called. */
	const holdJudge = () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		answering = promise;
		return resolve;
	};
	createJevController({
		judge: async (...request) => {
			await answering;
			return judge(...request);
		},
		config: boundaryConfig(),
		zod: host.zod,
		context: archive,
		directory,
	}).register(host);
	await host.activate();
	const sessionID = "ses_1";
	/** Emits an OpenCode event and lets the bridge handle it. */
	const publish = async (type: string, data: Metadata = {}) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		events.emit("event", { type, data: { sessionID, ...data }, handled: resolve });
		await promise;
	};
	const call = async (name: string, input: unknown, session: string = sessionID) => {
		const result = await tools
			.get(name)!
			.execute(
				deepFreeze(structuredClone(input)),
				deepFreeze({ id: `call-${Math.random()}`, sessionID: session }),
			);
		return deepFreeze(result) as { content: string; metadata: Record<string, unknown> };
	};
	const hook = (name: string, event: Record<string, unknown>) =>
		hooks.get(name)!({ sessionID, ...event });

	/** Each session's messages, as OpenCode stores them. */
	const histories = new Map<string, Message[]>();
	const historyOf = (id: string) => histories.get(id) ?? histories.set(id, []).get(id)!;
	const record = ({ text, metadata }: StepMessage, id: string) =>
		historyOf(id).push({
			role: "user",
			content: [{ type: "text", text }],
			...(metadata === undefined ? {} : { metadata }),
		});
	/** One request built from the history, shaped by the bridge. */
	const request = async (kind: "context" | "compaction" | "generate", id = sessionID) => {
		const event = {
			sessionID: id,
			system: [] as { type: string; text: string }[],
			messages: [...historyOf(id)],
			tools: { jev_requirements: {}, jev_acceptance: {}, read: {} } as Record<string, unknown>,
		};
		await hooks.get(`session.${kind}`)!(event);
		return {
			...event,
			texts: event.messages.flatMap(entry => entry.content.map(part => part.text)),
		};
	};
	/** One model step: the step hook adds messages, then OpenCode delivers the input and builds the request. */
	const step = async (input: StepMessage[] = [], id = sessionID) => {
		const event = { sessionID: id, first: input.length > 0, messages: [] as StepMessage[] };
		await hooks.get("session.experimental.step")!(event);
		for (const message of [...event.messages, ...input]) record(message, id);
		return { ...(await request("context", id)), added: event.messages };
	};
	const prompt = async (text: string, id = sessionID) => {
		await hook("session.prompt", { sessionID: id, prompt: { text } });
		return step([{ text }], id);
	};
	const idle = (running: unknown[] = [], id = sessionID) =>
		hook("session.experimental.idle", { sessionID: id, background: running });
	/** One tool call through both tool hooks. */
	const tool = async (name: string, input: unknown, result: Result = {}, id = sessionID) => {
		const { content = "ok", output, metadata, error, info, effect } = result;
		const base = { tool: name, input, id: `call-${Math.random()}`, info, sessionID: id };
		await hook("tool.execute.before", deepFreeze({ ...base }));
		await effect?.();
		await hook(
			"tool.execute.after",
			deepFreeze({
				...base,
				...(error === undefined
					? { status: "completed", result: { content, output, metadata } }
					: { status: "error", error: { message: error } }),
			}),
		);
	};
	const shell = (command: string, content: unknown, metadata: Metadata = {}, id = sessionID) =>
		tool("shell", { command }, { content, metadata: { status: "completed", ...metadata } }, id);
	/** Registers a request with one approved requirement, so acceptance has something to judge. */
	const approve = async () => {
		await prompt("Implement a coverage dashboard");
		await call("jev_requirements", {
			items: [{ text: "A coverage dashboard is shown.", source: "coverage dashboard" }],
		});
	};
	/** What each judged acceptance check submitted as evidence. */
	const reviews = () =>
		calls
			.map(entry => entry.state as { check?: string; submittedEvidence?: { quote: string }[] })
			.filter(state => state.check === "observed_outcome")
			.map(state => state.submittedEvidence!.map(item => item.quote));
	const acceptance = async () => (await call("jev_acceptance", { aspect: "outcome" })).content;
	/** The evidence an acceptance check has now. */
	const evidence = async (): Promise<string[]> =>
		(await acceptance()).includes("carry no execution or code evidence") ? [] : reviews().at(-1)!;
	/** What Jev takes for the owner's request. */
	const objective = async () => {
		const { content } = await call("jev_context", { action: "list" });
		return /^Current objective: (.*)$/mu.exec(content)?.[1];
	};
	/** What kind of source a fact check found each quote in, or `unverified excerpt`. */
	const cite = async (...refs: [source: string, quote: string][]): Promise<string[]> => {
		const statement = "The dashboard has a legend.";
		const { content } = await call("jev_fact_check", {
			artifact: statement,
			claims: [{ statement, evidence: refs.map(([source, quote]) => ({ source, quote })) }],
		});
		return Array.from(content.matchAll(/^  (.+?): /gmu), match => match[1]!);
	};
	/** One page of a file, as OpenCode's `read` returns it: exact text, and numbered lines for the model. */
	const read = (path: string, text: string, offset = 1, next?: number, id = sessionID) =>
		tool(
			"read",
			{ path, ...(offset === 1 && next === undefined ? {} : { offset }) },
			{
				output: { type: "text", offset, content: text, ...(next === undefined ? {} : { next }) },
				content: [
					`Read file ${path}`,
					...text.split("\n").map((line, index) => `${offset + index}: ${line}`),
				].join("\n"),
				metadata: { truncated: next !== undefined },
			},
			id,
		);
	/** A finished Code Mode script: what it returned, and a row for each request it made. */
	const script = (text: string, requests: Metadata[], metadata: Metadata = {}) =>
		tool(
			"execute",
			{ code: "return await (await fetch(url)).text()" },
			{
				content: [{ type: "text", text }],
				metadata: {
					toolCalls: requests.map(({ name = "fetch", status = "completed", ...input }) => ({
						tool: name,
						status,
						input: { method: "GET", ...input },
					})),
					...metadata,
				},
			},
		);
	/** A command whose call returned while it still runs. */
	const background = (command: string, shellID: string, input: Metadata = {}, id = sessionID) =>
		tool(
			"shell",
			{ command, ...input },
			{
				content: `Command moved to the background (shell ID: ${shellID}).`,
				metadata: { shellID, status: "running", truncated: false },
			},
			id,
		);
	/** The end of a background command: OpenCode queues a notice, which wakes the session. */
	const end = (shellID: string, command: string, text: string, metadata: Metadata = {}) =>
		publish("session.inbox.enqueued", {
			item: { type: "synthetic", payload: ended(shellID, command, text, metadata) },
		});
	const cancel = (shellID: string) =>
		publish("experimental.job.updated", { info: { kind: "shell", shellID, status: "cancelled" } });
	return {
		directory,
		archive,
		host,
		tools,
		hooks,
		commands,
		synthetic,
		notices,
		calls,
		holdJudge,
		call,
		hook,
		sessionID,
		publish,
		historyOf,
		record,
		request,
		step,
		prompt,
		idle,
		tool,
		shell,
		approve,
		reviews,
		acceptance,
		evidence,
		objective,
		cite,
		read,
		script,
		background,
		end,
		cancel,
	};
}

/** OpenCode's notice that a background shell command ended. */
const ended = (
	shellID: string,
	command: string,
	text: string,
	metadata: Metadata = {},
): StepMessage => {
	const state = metadata["state"] ?? "completed";
	return {
		text: `<background-result kind="shell" id="${shellID}" state="${state}" command="${command}">\n${text}\n</background-result>`,
		description: command,
		metadata: { source: "shell", shellID, jobID: shellID, truncated: false, state, ...metadata },
	};
};

/** Let a background (not awaited) hook handler finish. */
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
const triageQuestions = (calls: readonly { questions: readonly { name: string }[] }[]) =>
	calls.filter(entry => entry.questions.some(question => question.name === "needs_development"))
		.length;
const results = (notices: { name: string; data: unknown }[]) =>
	notices
		.filter(entry => entry.name === "result")
		.map(entry => entry.data as Record<string, unknown>);
const sidebarEvents = (notices: { name: string; data: unknown }[]) =>
	notices
		.filter(entry => entry.name === "sidebar")
		.map(entry => entry.data as Record<string, unknown>);

describe("OpenCode bridge", () => {
	test("registers every Jev tool with a JSON Schema input and the owner commands", async () => {
		const { tools, commands } = await bridge();
		expect(tools.size).toBe(15);
		const triage = tools.get("jev_triage")!;
		expect(triage.input).toMatchObject({
			type: "object",
			required: ["request"],
			properties: { request: { type: "string" } },
		});
		expect(triage.options).toEqual({ namespace: "jev", codemode: false });
		expect([...commands.keys()].toSorted()).toEqual(["jev", "jev-sidebar", "jev-status"]);
	});

	test("a frozen tool result does not break later checks", async () => {
		const { prompt, call } = await bridge();
		await prompt("Add a --dry-run flag");
		const first = await call("jev_consult", {
			mode: "boolean",
			question: "Is it?",
			trueMeaning: "yes",
			falseMeaning: "no",
		});
		const second = await call("jev_consult", {
			mode: "boolean",
			question: "Is it really?",
			trueMeaning: "yes",
			falseMeaning: "no",
		});
		for (const result of [first, second]) {
			expect(typeof result.content).toBe("string");
			expect(result.content).not.toContain("readonly");
			expect(result.metadata["diagnostics"]).toBeDefined();
		}
	});

	test("tool metadata is plain JSON even when the result has no kind or resultId", async () => {
		const { call } = await bridge();
		// OpenCode validates metadata as JSON and fails the whole session on an undefined value.
		const isJson = (value: unknown): boolean =>
			value === null ||
			["string", "number", "boolean"].includes(typeof value) ||
			(Array.isArray(value)
				? value.every(isJson)
				: typeof value === "object" && Object.values(value as object).every(isJson));
		const result = await call("jev_context", { action: "list" });
		expect(isJson(result.metadata)).toBe(true);
	});

	test("/jev-status also emits a live notice, so the TUI can show it before the next prompt", async () => {
		const { commands, notices, sessionID } = await bridge();
		await commands.get("jev-status")!({ sessionID, prompt: { text: "" }, delivery: "queue" });
		await Promise.resolve();
		expect(notices.at(-1)).toMatchObject({
			name: "notice",
			data: { sessionID, type: "jev.status" },
		});
		expect((notices.at(-1)!.data as { text: string }).text).toContain("Session mode: on.");
	});

	const asked = "Implement a coverage dashboard";
	const moved = { text: "The working directory has been changed.", metadata: { source: "move" } };

	test("an instance that takes over in the middle of a turn knows the prompt", async () => {
		const host = await bridge();
		for (const message of [{ text: "Fix the legend" }, { text: asked }, moved])
			host.record(message, host.sessionID);
		await host.step();
		expect(await host.objective()).toBe(asked);
		await host.read("docs.md", "The legend is optional.");
		expect(await host.cite(["docs.md", "The legend is optional."])).toEqual(["local material"]);
	});

	test("a prompt that a compaction took out of the session is read from the archive", async () => {
		const host = await bridge();
		const prompts = [
			["ses_1", "Fix the legend"],
			["ses_1", asked],
			["ses_2", "Remove the legend"],
		] as const;
		for (const [sequence, [sessionId, content]] of prompts.entries())
			host.archive.put({ kind: "owner", origin: "interactive", sessionId, content, sequence });
		host.record(moved, host.sessionID);
		await host.step();
		expect(await host.objective()).toBe(asked);
		expect(host.archive.list()).toHaveLength(prompts.length);
	});

	test.each([
		["again after a reload", [asked], [asked]],
		["for the first time after a move", [], [asked]],
		["after another one", ["Fix the legend"], ["Fix the legend", asked]],
	])("a prompt that an instance gets %s is archived once", async (_name, before, after) => {
		const { record, step, archive, sessionID } = await bridge();
		for (const [index, content] of before.entries())
			archive.put({
				kind: "owner",
				origin: "interactive",
				sessionId: sessionID,
				content,
				sequence: index + 1,
			});
		record({ text: asked }, sessionID);
		await step();
		await step();
		expect(archive.list().map(source => source.content)).toEqual(after);
	});

	test("a new prompt replaces the ones another instance saw", async () => {
		const { record, prompt, archive, sessionID } = await bridge();
		record({ text: "Fix the legend" }, sessionID);
		await prompt(asked);
		expect(archive.list().map(source => source.content)).toEqual([asked]);
	});

	test("every request carries the same workflow text, whatever Jev has to say", async () => {
		const { prompt, step, request, call, tool, evidence, publish, idle } = await bridge();
		const systems = [(await prompt("Implement a coverage dashboard")).system];
		expect(systems[0]!.map(part => part.text).join("\n")).toContain("jev_requirements");
		await call("jev_requirements", {
			items: [{ text: "A coverage dashboard is shown.", source: "coverage dashboard" }],
		});
		systems.push((await step()).system);
		await tool("webfetch", { url: "https://example.com/docs" }, { content: "Docs" });
		systems.push((await step()).system);
		await evidence();
		systems.push((await step()).system);
		await idle();
		systems.push((await prompt("What is the latest stable Node.js release?")).system);
		systems.push((await request("compaction")).system);
		await publish("session.compaction.ended");
		systems.push((await step()).system);
		systems.push((await request("generate")).system);
		for (const system of systems) expect(system).toEqual(systems[0]!);
	});

	test("an owner notice waits for the next step instead of waking the session, and no request has it", async () => {
		const { prompt, step, request, commands, synthetic, notices, historyOf, sessionID } =
			await bridge();
		await prompt("Implement a coverage dashboard");
		await commands.get("jev-status")!({ sessionID, prompt: { text: "" }, delivery: "queue" });
		// A synthetic message would make OpenCode send a request that ends with the previous answer.
		expect(synthetic).toEqual([]);
		const shown = notices.at(-1)!.data as { text: string };
		const { added, texts } = await step();
		expect(added).toEqual([
			{
				text: "Jev · Status",
				description: "Jev · Status",
				metadata: { jevstice: "owner-only", type: "jev.status", fullText: shown.text },
			},
		]);
		expect(historyOf(sessionID)).toHaveLength(2);
		expect(texts).toEqual(["Implement a coverage dashboard"]);
		for (const kind of ["compaction", "generate"] as const)
			expect((await request(kind)).texts).toEqual(["Implement a coverage dashboard"]);
		expect((await step()).added).toEqual([]);
	});

	test("a notice recorded by an earlier version stays out of requests", async () => {
		const { prompt, step, record, sessionID } = await bridge();
		await prompt("Implement a coverage dashboard");
		record(
			{
				text: "Session mode: on.",
				metadata: { jevstice: "owner-only", type: "jev.status" },
			},
			sessionID,
		);
		expect((await step()).texts).toEqual(["Implement a coverage dashboard"]);
	});

	test("/jev off stops the injected workflow and tools report a skipped check", async () => {
		const { prompt, step, commands, call, sessionID } = await bridge();
		await prompt("Implement a coverage dashboard");
		await commands.get("jev")!({ sessionID, prompt: { text: "off" }, delivery: "queue" });
		const { system, texts } = await step();
		expect(system).toEqual([]);
		expect(texts.join("\n")).toContain("The owner turned Jev checks off.");
		const result = await call("jev_context", { action: "list" });
		expect(result.content).toContain("Jevstice is off");
	});

	test("/jev and a repeated /jev on keep the injected workflow", async () => {
		const { prompt, step, commands, sessionID } = await bridge();
		const { system } = await prompt("Implement a coverage dashboard");
		for (const text of ["", "on"]) {
			await commands.get("jev")!({ sessionID, prompt: { text }, delivery: "queue" });
			expect((await step()).system).toEqual(system);
		}
	});

	test("shell and write calls are observed as execution and code; Jev's own calls are not", async () => {
		const { prompt, tool, call } = await bridge();
		await prompt("Implement a coverage dashboard");
		await tool(
			"write",
			{ path: "dash.ts", content: "export {}" },
			{ content: "Created file successfully: dash.ts" },
		);
		await tool("jev_context", { action: "list" }, { content: "listed" });
		const status = await call("jev_context", { action: "list" });
		expect(status.content).toMatch(/Work: 1 total/u);
	});

	test("research without a fact-check gets one continuation at idle, then is reported as not checked", async () => {
		const { prompt, step, tool, idle, synthetic, notices, sessionID } = await bridge();
		await prompt("What is the latest stable Node.js release?");
		await tool(
			"webfetch",
			{ url: "https://nodejs.org/en/about/previous-releases" },
			{ content: "Node.js 24 LTS" },
		);
		await idle();
		expect(synthetic).toHaveLength(1);
		expect(synthetic[0]).toMatchObject({
			sessionID,
			metadata: { jevstice: "fact-check-reminder" },
		});
		expect(String(synthetic[0]!["text"])).toContain("jev_fact_check");
		expect(synthetic[0]!["resume"]).toBeUndefined();
		await idle();
		expect(synthetic).toHaveLength(1);
		expect(notices.at(-1)?.data).toMatchObject({ type: "jev.fact-check-status" });
		expect((await step()).added[0]).toMatchObject({
			description: "Jev · Fact-check · Not checked",
			metadata: { jevstice: "owner-only", type: "jev.fact-check-status" },
		});
	});

	test("a write into .opencode/jev/local is the session artifact, not a project change", async () => {
		const { prompt, tool, call, directory } = await bridge();
		await prompt("Implement a coverage dashboard");
		const path = join(directory, ".opencode", "jev", "local", "PLAN.md");
		await tool("write", { path, content: "# Plan" });
		await tool("patch", {
			patchText:
				"*** Begin Patch\n*** Add File: .opencode/jev/local/PLAN-2.md\n+# Plan\n*** End Patch",
		});
		const status = await call("jev_context", { action: "list" });
		expect(status.content).toMatch(/Work: 0 total/u);
	});

	test("the approved obligations are sent as a message when they change", async () => {
		const { prompt, step, call, commands, sessionID } = await bridge();
		await prompt("Implement a coverage dashboard");
		const approved = await call("jev_requirements", {
			items: [{ text: "A coverage dashboard is shown.", source: "coverage dashboard" }],
		});
		expect(approved.content).toContain("Requirements approved");
		const { added, texts } = await step();
		expect(added).toHaveLength(1);
		expect(added[0]!.text).toStartWith("<system-update>\nApproved obligations for this task");
		expect(added[0]!.text).toContain("- A coverage dashboard is shown.");
		expect(added[0]!.description).toBeUndefined();
		expect(texts).toContain(added[0]!.text);
		expect((await prompt("Also add a legend to it")).added).toEqual([]);
		await commands.get("jev")!({ sessionID, prompt: { text: "off" }, delivery: "queue" });
		const after = (await prompt("Now rename it")).added.map(message => message.text).join("\n");
		expect(after).toContain("no longer apply");
		expect(after).not.toContain("A coverage dashboard is shown.");
	});

	test("a later model request ends the turn and triages the judged request once, in the background", async () => {
		const { prompt, step, call, calls } = await bridge();
		await prompt("Implement a coverage dashboard");
		expect(triageQuestions(calls)).toBe(0);
		await step();
		await step();
		await settle();
		expect(triageQuestions(calls)).toBe(1);
		const manual = await call("jev_triage", { request: "Implement a coverage dashboard" });
		expect(manual.content).toContain("development task already registered");
		expect(triageQuestions(calls)).toBe(1);
	});

	test("a turn without tool calls is triaged at idle before the completion review", async () => {
		const { prompt, idle, call, calls } = await bridge();
		await prompt("Implement a coverage dashboard");
		await idle();
		expect(triageQuestions(calls)).toBe(1);
		const manual = await call("jev_triage", { request: "Implement a coverage dashboard" });
		expect(manual.content).toContain("development task already registered");
	});

	test("a subagent session gets no Jev tools, guidance, feedback, reminder or automatic triage", async () => {
		const { prompt, step, tool, idle, synthetic, calls } = await bridge({ ses_child: "ses_1" });
		const child = "ses_child";
		const first = await prompt("Research how to implement a coverage dashboard", child);
		expect(Object.keys(first.tools)).toEqual(["read"]);
		expect(first.system).toEqual([]);
		expect(first.added).toEqual([]);
		await tool("webfetch", { url: "https://example.com/docs" }, { content: "Docs" }, child);
		const second = await step([], child);
		expect(second.added).toEqual([]);
		expect(second.system).toEqual([]);
		await idle([], child);
		await settle();
		expect(synthetic).toEqual([]);
		expect(triageQuestions(calls)).toBe(0);
	});

	test("a main session keeps its Jev tools", async () => {
		const { prompt } = await bridge();
		const { tools } = await prompt("Implement a coverage dashboard");
		expect(Object.keys(tools)).toEqual(["jev_requirements", "jev_acceptance", "read"]);
	});

	test("a Jev result starts with its verdict line and drops the trailer lines", async () => {
		const { prompt, call } = await bridge();
		await prompt("Implement a coverage dashboard");
		const result = await call("jev_requirements", {
			items: [{ text: "A coverage dashboard is shown.", source: "coverage dashboard" }],
		});
		const [first, ...rest] = result.content.split("\n");
		expect(first).toMatch(/^Jev · Requirements · 1 item · Passed · result-\d+$/u);
		expect(rest.join("\n")).toContain("Requirements approved");
		expect(result.content).not.toMatch(/\n(Decision|Jev result): /u);
		expect(result.metadata["title"]).toBe(first);
	});

	test("with the default options no sidebar event is sent", async () => {
		const { prompt, idle, call, notices, host } = await bridge();
		await prompt("Implement a coverage dashboard");
		await call("jev_requirements", {
			items: [{ text: "A coverage dashboard is shown.", source: "coverage dashboard" }],
		});
		host.appendEntry!("jev.acceptance", {
			subject: "Jev · Observed outcome",
			sessionId: "ses_1",
			outcome: { ok: true, text: "ok", details: { approved: true } },
		});
		await idle();
		await settle();
		expect(results(notices)).toEqual([]);
	});

	test("with sidebar on, each check sends one short event and context reads send none", async () => {
		const { prompt, call, notices, sessionID } = await bridge({}, { sidebar: true });
		await prompt("Implement a coverage dashboard");
		await call("jev_requirements", {
			items: [{ text: "A coverage dashboard is shown.", source: "coverage dashboard" }],
		});
		await call("jev_context", { action: "list" });
		const sent = results(notices);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			sessionID,
			name: "Requirements",
			verdict: "Passed",
			tone: "success",
			automatic: false,
			target: "1 item",
			points: [
				{ tone: "success", text: "A coverage dashboard is shown." },
				{ tone: "success", text: "covers your whole request" },
			],
		});
		expect(sent[0]!["resultId"]).toMatch(/^result-\d+$/u);
		expect(Object.keys(sent[0]!)).not.toContain("text");
	});

	test("the sidebar counts Jev's checks, not the edits and commands that needed none", async () => {
		const { prompt, call, tool, shell, notices } = await bridge({}, { sidebar: true });
		await prompt("Implement a coverage dashboard");
		await tool("write", { path: "src/dash.ts", content: "export {};" });
		await shell("bun test", "1 pass");
		const none = { passed: 0, failed: 0, inconclusive: 0, unavailable: 0, not_checked: 0 };
		await call("jev_requirements", { items: [] });
		expect(results(notices).at(-1)!["checks"]).toEqual({ ...none, not_checked: 1 });
		await call("jev_requirements", {
			items: [{ text: "A coverage dashboard is shown.", source: "coverage dashboard" }],
		});
		expect(results(notices).at(-1)!["checks"]).toEqual({ ...none, passed: 1, not_checked: 1 });
	});

	test("with sidebar on, automatic triage and background checks are sent as automatic", async () => {
		const { prompt, idle, host, notices, sessionID } = await bridge({}, { sidebar: true });
		await prompt("Implement a coverage dashboard");
		await idle();
		host.appendEntry!("jev.diagnostic", {
			subject: "Jev · edit src/dash.ts",
			sessionId: sessionID,
			outcome: { ok: true, text: "off course", details: { kind: "refusal", approved: false } },
		});
		const sent = results(notices);
		expect(sent.map(event => [event["name"], event["automatic"]])).toEqual([
			["Triage", true],
			["Action check", true],
		]);
		expect(sent[0]!["points"]).toEqual([{ tone: "success", text: "development task" }]);
		expect(sent[1]).toMatchObject({
			target: "edit src/dash.ts",
			verdict: "Findings",
			tone: "error",
			points: [{ tone: "error", text: "not part of the approved task" }],
		});
	});

	const requirementsCall = {
		items: [{ text: "A coverage dashboard is shown.", source: "coverage dashboard" }],
	};

	test("/jev-sidebar on shows results for this session only, off stops them again", async () => {
		const { prompt, call, commands, notices, sessionID } = await bridge();
		await prompt("Implement a coverage dashboard");
		await commands.get("jev-sidebar")!({ sessionID, prompt: { text: "on" }, delivery: "queue" });
		await Promise.resolve();
		expect(sidebarEvents(notices)).toEqual([{ sessionID, visible: true }]);
		expect(notices.findLast(entry => entry.name === "notice")?.data).toMatchObject({
			sessionID,
			type: "jev.sidebar",
			text: expect.stringContaining("on for this session"),
		});
		await call("jev_requirements", requirementsCall);
		expect(results(notices)).toHaveLength(1);
		await call("jev_requirements", requirementsCall, "ses_other");
		expect(results(notices).map(event => event["sessionID"])).toEqual([sessionID]);
		await commands.get("jev-sidebar")!({ sessionID, prompt: { text: " OFF " }, delivery: "queue" });
		await Promise.resolve();
		expect(sidebarEvents(notices).at(-1)).toEqual({ sessionID, visible: false });
		await call("jev_requirements", requirementsCall);
		expect(results(notices)).toHaveLength(1);
	});

	test("/jev-sidebar off overrides the sidebar option for one session", async () => {
		const { prompt, call, commands, notices, sessionID } = await bridge({}, { sidebar: true });
		await prompt("Implement a coverage dashboard");
		await commands.get("jev-sidebar")!({ sessionID, prompt: { text: "off" }, delivery: "queue" });
		await call("jev_requirements", requirementsCall);
		await call("jev_requirements", requirementsCall, "ses_other");
		expect(results(notices).map(event => event["sessionID"])).toEqual(["ses_other"]);
	});

	test("/jev-sidebar without an argument reports the state, and a wrong one shows usage", async () => {
		const { step, commands, notices, sessionID } = await bridge();
		await commands.get("jev-sidebar")!({ sessionID, prompt: { text: "" }, delivery: "queue" });
		await Promise.resolve();
		expect(notices.at(-1)?.data).toMatchObject({
			type: "jev.sidebar",
			text: expect.stringContaining("off for this session"),
		});
		await commands.get("jev-sidebar")!({ sessionID, prompt: { text: "maybe" }, delivery: "queue" });
		await Promise.resolve();
		expect(notices.at(-1)?.data).toMatchObject({
			type: "jev.sidebar",
			text: expect.stringContaining("Usage: /jev-sidebar on|off"),
		});
		expect(sidebarEvents(notices)).toEqual([]);
		// They are about the display only, so the session history doesn't get them.
		expect((await step()).added).toEqual([]);
	});
});

describe("OpenCode bridge evidence", () => {
	const passed = "12 tests passed";
	const unobserved = "Acceptance is not checked while background effects are unobserved";
	const patch = [
		"*** Begin Patch",
		"*** Update File: dash.ts",
		"@@",
		"-old",
		"+new",
		"*** Add File: legend.ts",
		"+legend",
		"*** End Patch",
	].join("\n");

	// OpenCode completes the call of a failed command. Only its metadata and a last line tell how it ended.
	test.each([
		["a non-zero exit code", { exit: 1 }, "Exit code: 1", "[exit code 1]"],
		["a signal", { signal: "SIGKILL" }, "Exit code: 137 (SIGKILL)", "[exit code 137]"],
		[
			"a timeout",
			{ timeout: true, signal: "SIGTERM" },
			"Command timed out after 120 seconds.\nExit code: 143 (SIGTERM)",
			"[exit code 143]",
		],
		["a lost process", { killed: true }, "The process stopped.", "The process stopped."],
	])("a command that ended with %s is failed evidence", async (_name, metadata, notice, last) => {
		const { approve, shell, evidence } = await bridge();
		await approve();
		const parts = ["1 test failed\n", notice].map(text => ({ type: "text", text }));
		await shell("bun test", parts, metadata);
		const [quote, ...rest] = await evidence();
		expect(rest).toEqual([]);
		expect(quote).toStartWith("Failed: bash bun test\n");
		expect(quote).toContain("1 test failed");
		expect(quote).toEndWith(last);
	});

	test("a command that succeeded stays a success, whatever it printed last", async () => {
		const { approve, shell, evidence } = await bridge();
		await approve();
		await shell("cat ci.log", "Exit code: 1", { exit: 0 });
		const [quote] = await evidence();
		expect(quote).toStartWith("Succeeded: bash cat ci.log\n");
		expect(quote).toEndWith("Exit code: 1");
	});

	const readOnly = { options: { codemode: { idempotent: true } } };
	test.each([
		["read", { path: "dash.ts" }, undefined],
		["shell", { command: "git status" }, undefined],
		["classify", { mode: "boolean" }, undefined],
		["cd", { path: "src" }, undefined],
		["github_get_issue", { number: 1 }, undefined],
		["linear_issue", { id: "A-1" }, readOnly],
	])("%s after the tests leaves them valid", async (name, input, info) => {
		const { approve, shell, tool, evidence } = await bridge();
		await approve();
		await shell("bun test", passed, { exit: 0 });
		await tool(name, input, { info });
		expect((await evidence())[0]).toEndWith(passed);
	});

	test.each([
		["edit", { path: "dash.ts", oldString: "a", newString: "b" }, undefined],
		["shell", { command: "bun run build" }, undefined],
		["github_create_issue", { title: "Bug" }, undefined],
		["linear_issue", { id: "A-1" }, undefined],
		["linear_update_issue", { id: "A-1" }, readOnly],
	])("%s after the tests makes them stale", async (name, input, info) => {
		const { approve, shell, tool, evidence } = await bridge();
		await approve();
		await shell("bun test", passed, { exit: 0 });
		await tool(name, input, { info });
		expect((await evidence()).join("\n")).not.toContain(passed);
	});

	test("a patch is code evidence until one of its files changes again", async () => {
		const { approve, tool, evidence } = await bridge();
		await approve();
		await tool("patch", { patchText: patch });
		const [quote] = await evidence();
		expect(quote).toStartWith("Succeeded: edit ");
		expect(quote).toContain("legend.ts");
		expect(quote).toContain("+new");
		await tool("write", { path: "other.ts", content: "other" });
		expect(await evidence()).toHaveLength(2);
		await tool("write", { path: "legend.ts", content: "changed" });
		expect((await evidence()).join("\n")).not.toContain("+new");
	});

	test("a command OpenCode moved to the background holds acceptance until its result is in", async () => {
		const { approve, background, end, acceptance, evidence } = await bridge();
		await approve();
		await background("bun test", "sh_1");
		expect(await acceptance()).toContain(unobserved);
		await end("sh_1", "bun test", `1 test failed\n\nExit code: 1`, { exit: 1 });
		const [quote, ...rest] = await evidence();
		expect(rest).toEqual([]);
		expect(quote).toStartWith("Failed: bash bun test\n");
		expect(quote).toContain("1 test failed\n\n[exit code 1]");
		expect(quote).not.toContain("background-result");
	});

	test("truncated background output is marked incomplete", async () => {
		const { approve, background, end, evidence } = await bridge();
		await approve();
		await background("bun test", "sh_1");
		await end("sh_1", "bun test", passed, { exit: 0, truncated: true });
		expect((await evidence())[0]).toEndWith(`${passed}\n[host output incomplete]`);
	});

	test("a cancelled background command no longer holds acceptance", async () => {
		const { approve, background, cancel, shell, acceptance, evidence } = await bridge();
		await approve();
		await background("bun test", "sh_1");
		await cancel("sh_1");
		await shell("bun test tests/dash.test.ts", passed, { exit: 0 });
		expect(await acceptance()).not.toContain(unobserved);
		expect((await evidence()).at(-1)).toEndWith(passed);
	});

	test("a command the agent sends to the background is evidence once it ended, not before", async () => {
		const { approve, shell, background, end, evidence } = await bridge();
		await approve();
		await shell("bun test", passed, { exit: 0 });
		await background("bun run build", "sh_1", { background: true });
		// It may change files as long as it runs, and nothing is known about it yet.
		expect(await evidence()).toEqual([]);
		await end("sh_1", "bun run build", "built in 2 s", { exit: 0 });
		const [quote, ...rest] = await evidence();
		expect(rest).toEqual([]);
		expect(quote).toStartWith("Succeeded: bash bun run build\n");
		expect(quote).toEndWith("built in 2 s");
	});

	test("a running dev server holds nothing, and stopping it leaves later evidence valid", async () => {
		const { approve, shell, background, end, cancel, evidence } = await bridge();
		await approve();
		await background("bun run dev", "sh_1", { background: true });
		await background("bun run docs", "sh_2", { persistent: true });
		await shell("curl localhost:3000", "<h1>Coverage</h1>", { exit: 0 });
		expect(await evidence()).toHaveLength(1);
		await cancel("sh_1");
		await end("sh_2", "bun run docs", "Exit code: 143 (SIGTERM)", { signal: "SIGTERM" });
		const quotes = await evidence();
		expect(quotes).toHaveLength(1);
		expect(quotes[0]).toEndWith("<h1>Coverage</h1>");
	});

	test("a background command that ends before its call returns is read from the history", async () => {
		const { approve, background, end, record, step, evidence, sessionID } = await bridge();
		await approve();
		await end("sh_1", "bun test", passed, { exit: 0 });
		await background("bun test", "sh_1");
		record(ended("sh_1", "bun test", passed, { exit: 0 }), sessionID);
		await step();
		expect((await evidence())[0]).toEndWith(passed);
	});

	test("the completion review waits for the session's own background work", async () => {
		const { approve, tool, background, end, idle, reviews, sessionID } = await bridge();
		await approve();
		await tool("write", { path: "dash.ts", content: "export {}" });
		await background("bun test", "sh_1");
		await idle([{ kind: "shell", sessionID, shellID: "sh_1", command: "bun test" }]);
		await settle();
		expect(reviews()).toEqual([]);
		await end("sh_1", "bun test", passed, { exit: 0 });
		await idle([{ kind: "subagent", sessionID, childSessionID: "ses_2", agent: "general" }]);
		await settle();
		expect(reviews()).toEqual([]);
		await idle();
		await settle();
		expect(reviews()).toHaveLength(1);
		expect(reviews()[0]!.at(-1)).toEndWith(passed);
	});

	test("the completion review doesn't wait for a dev server or for work a subagent left running", async () => {
		const { approve, tool, background, idle, reviews, sessionID } = await bridge();
		await approve();
		await background("bun run dev", "sh_1", { background: true });
		await tool("write", { path: "dash.ts", content: "export {}" });
		await idle([
			{ kind: "shell", sessionID, shellID: "sh_1", command: "bun run dev" },
			{ kind: "subagent", sessionID: "ses_2", childSessionID: "ses_3", agent: "general" },
		]);
		await settle();
		expect(reviews()).toHaveLength(1);
	});

	test("a subagent's edits make its parents' evidence stale; its reads and its start don't", async () => {
		const { approve, tool, shell, evidence } = await bridge({ ses_2: "ses_1", ses_3: "ses_2" });
		await approve();
		await shell("bun test", passed, { exit: 0 });
		await tool("subagent", { agent: "general", prompt: "Fix it" }, { content: "Working" });
		for (const id of ["ses_2", "ses_3"]) {
			await tool("subagent", { agent: "general", prompt: "Fix it" }, {}, id);
			await tool("read", { path: "dash.ts" }, {}, id);
			await shell("git status", "clean", { exit: 0 }, id);
			expect(await evidence()).toHaveLength(1);
			await tool("edit", { path: "dash.ts", oldString: "a", newString: id }, {}, id);
			// The parent didn't make the edit, so it isn't the parent's evidence either.
			expect(await evidence()).toEqual([]);
			await shell("bun test", passed, { exit: 0 });
		}
	});

	test("a subagent's background command can change files until it ends", async () => {
		const { approve, shell, background, end, evidence } = await bridge({ ses_2: "ses_1" });
		await approve();
		await background("bun run codegen", "sh_1", {}, "ses_2");
		await shell("bun test", passed, { exit: 0 });
		expect(await evidence()).toHaveLength(1);
		await end("sh_1", "bun run codegen", "written", { exit: 0 });
		expect(await evidence()).toEqual([]);
	});

	test("a revert drops the evidence and sends the approved list again", async () => {
		const { approve, step, prompt, tool, shell, publish, evidence } = await bridge();
		await approve();
		const [list] = (await step()).added;
		await tool("write", { path: "dash.ts", content: "export {}" });
		await shell("bun test", passed, { exit: 0 });
		expect(await evidence()).toHaveLength(2);
		await publish("session.revert.committed", { to: "msg_1" });
		expect(await evidence()).toEqual([]);
		expect((await prompt("Continue")).added[0]).toEqual(list!);
	});

	test("a compaction sends the approved list again, once", async () => {
		const { approve, step, publish } = await bridge();
		await approve();
		const { added } = await step();
		expect(added).toHaveLength(1);
		expect((await step()).added).toEqual([]);
		await publish("session.compaction.ended");
		expect((await step()).added).toEqual(added);
		expect((await step()).added).toEqual([]);
	});

	test("the model gets an automatic review once, and its own results never again", async () => {
		const { approve, step, shell, idle, evidence, holdJudge } = await bridge();
		await approve();
		await step();
		await shell("bun test", passed, { exit: 0 });
		const answer = holdJudge();
		await idle();
		// The review still runs, so there is nothing to say yet.
		expect((await step()).added).toEqual([]);
		answer();
		await settle();
		const { added } = await step();
		expect(added).toHaveLength(1);
		expect(added[0]).toMatchObject({ metadata: { jevstice: "feedback", type: "jev.feedback" } });
		expect(added[0]!.text).toMatch(/^<system-update>\nOutcome: [\s\S]*\n<\/system-update>$/u);
		expect((await step()).added).toEqual([]);
		await shell("bun test tests/dash.test.ts", passed, { exit: 0 });
		expect((await evidence())[0]).toContain("tests/dash.test.ts");
		expect((await step()).added).toEqual([]);
	});

	test("after /jev off and on, a review with an ID from before still reaches the model", async () => {
		const { approve, step, shell, idle, acceptance, commands, sessionID } = await bridge();
		await approve();
		await shell("bun test", passed, { exit: 0 });
		expect(await acceptance()).toContain("result-2");
		for (const text of ["off", "on"])
			await commands.get("jev")!({ sessionID, prompt: { text }, delivery: "queue" });
		await approve();
		await step();
		await shell("bun test", passed, { exit: 0 });
		await idle();
		await settle();
		const { added } = await step();
		expect(added).toHaveLength(1);
		expect(added[0]!.text).toContain("Jev result: result-2\n");
	});
});

describe("OpenCode bridge sources", () => {
	const legend = "export const legend = {\n\tposition: 'top',\n};";
	const page = "https://example.com/docs";
	const local = "local material";
	const unverified = "unverified excerpt";

	test("a quote over several lines of a file is found without OpenCode's line numbers", async () => {
		const { prompt, read, cite } = await bridge();
		await prompt("Implement a coverage dashboard");
		await read("legend.ts", legend);
		expect(await cite(["legend.ts", legend], ["legend.ts", "1: export const"])).toEqual([
			local,
			unverified,
		]);
	});

	test("a file can be cited by its relative or absolute path, with or without the lines", async () => {
		const { prompt, read, cite, directory } = await bridge();
		await prompt("Implement a coverage dashboard");
		await read("src/legend.ts", legend);
		const full = join(directory, "src/legend.ts");
		for (const source of ["src/legend.ts", "./src/legend.ts", full, `${full}:1-3`])
			expect(await cite([source, legend])).toEqual([local]);
		expect(await cite(["legend.ts", legend])).toEqual([unverified]);
		await read("~/notes.md", "At home");
		expect(await cite([join(homedir(), "notes.md"), "At home"])).toEqual([local]);
	});

	test("reading another part of a file keeps the parts read before", async () => {
		const { prompt, read, cite } = await bridge();
		await prompt("Implement a coverage dashboard");
		await read("legend.ts", "first", 1, 2);
		await read("legend.ts", "second\nthird", 2);
		expect(
			await cite(
				["legend.ts", "first"],
				["legend.ts", "second\nthird"],
				["legend.ts", "first\nsecond"],
			),
		).toEqual([local, local, unverified]);
	});

	test("a file that changed since loses every part read before", async () => {
		const { prompt, read, cite, directory } = await bridge();
		await prompt("Implement a coverage dashboard");
		const path = join(directory, "legend.ts");
		await Bun.write(path, "first\nsecond");
		await read(path, "first", 1, 2);
		// Not a change the bridge sees, such as one made in an editor.
		await Bun.write(path, "changed\nsecond\nthird");
		await read(path, "second\nthird", 2);
		expect(await cite([path, "first"], [path, "second\nthird"])).toEqual([unverified, local]);
	});

	test.each([
		["legend.ts", "legend.ts"],
		[".opencode/jev/local/PLAN.md", "local://PLAN.md"],
	])("writing %s again drops every part read of it", async (path, source) => {
		const { prompt, read, tool, cite } = await bridge();
		await prompt("Implement a coverage dashboard");
		await read(path, "first", 1, 2);
		await read(path, "second", 2);
		expect(await cite([source, "first"], [source, "second"])).toEqual([local, local]);
		await tool("write", { path, content: "new" });
		expect(await cite([source, "first"], [source, "second"])).toEqual([unverified, unverified]);
	});

	test("jev_todo takes a TODO file that was read whole, and not a part of one", async () => {
		const { prompt, read, call } = await bridge();
		await prompt("Implement a coverage dashboard");
		const todo = JSON.stringify({ version: 1, plan: { source: "PLAN.md", quote: "Legend" } });
		const resume = async () =>
			(await call("jev_todo", { action: "resume", source: "TODO.md" })).content;
		const missing = "the current whole project TODO artifact";
		await read("TODO.md", todo.slice(0, 20), 1, 2);
		expect(await resume()).toContain(missing);
		await read("TODO.md", todo);
		expect(await resume()).not.toContain(missing);
	});

	test("a page a script fetched can be cited by what the scripts returned of it", async () => {
		const { prompt, script, cite } = await bridge();
		await prompt("Implement a coverage dashboard");
		const quote = 'Set "legend"\nto top.';
		await script("The legend is optional.", [{ url: `${page}#legend` }]);
		await script(JSON.stringify({ quote }), [{ url: page }]);
		expect(
			await cite([page, "The legend is optional."], [page, quote], [page, "It is required."]),
		).toEqual([
			"script output from a public document",
			"script output from a public document",
			unverified,
		]);
	});

	test("text of several pages isn't presented as the text of one", async () => {
		const { prompt, script, tool, cite } = await bridge();
		await prompt("Implement a coverage dashboard");
		const other = "https://example.org/";
		await script("The legend is optional.", [{ url: page }, { url: other }]);
		const several = "output from several public documents";
		expect(await cite([page, "optional"], [other, "optional"])).toEqual([several, several]);
		await tool("exa_web_fetch_exa", { urls: [page] }, { content: "The legend is optional." });
		expect(await cite([page, "optional"])).toEqual([several]);
	});

	test.each<[string, Metadata, Metadata]>([
		["a failed script", { url: page }, { error: true }],
		["a script that still runs", { url: page }, { toolCalls: undefined, jobID: "job_1" }],
		["a request that failed", { url: page, status: "error" }, {}],
		["a request that sends data", { url: page, method: "POST" }, {}],
		["another tool's call", { url: page, name: "github.fetch" }, {}],
	])("the output of %s is no page text", async (_name, request, metadata) => {
		const { prompt, script, cite } = await bridge();
		await prompt("Implement a coverage dashboard");
		await script("The legend is optional.", [request], metadata);
		expect(await cite([page, "The legend is optional."])).toEqual([unverified]);
	});

	const readOnly = { options: { codemode: { idempotent: true } } };
	test.each([
		["exa_web_fetch_exa", { urls: [page] }, undefined, "public document"],
		["firecrawl_scrape", { url: page }, readOnly, "public document"],
		["browser_open", { url: page }, undefined, unverified],
	])("a page given to %s is a source only if the tool reads", async (name, input, info, kind) => {
		const { prompt, tool, cite } = await bridge();
		await prompt("Implement a coverage dashboard");
		await tool(name, input, { content: "The legend is optional.", info });
		expect(await cite([page, "The legend is optional."])).toEqual([kind]);
	});

	type Bridge = Awaited<ReturnType<typeof bridge>>;
	test.each<[number, string, (host: Bridge) => Promise<void>]>([
		[1, "webfetch", ({ tool }) => tool("webfetch", { url: page }, { content: "Docs" })],
		[1, "a script's fetch", ({ script }) => script("Docs", [{ url: page }])],
		[1, "curl", ({ shell }) => shell(`curl -s ${page}`, "Docs")],
		[
			0,
			"a script's fetch of a local server",
			({ script }) => script("Docs", [{ url: "http://localhost:3000/" }]),
		],
		[0, "curl of a local server", ({ shell }) => shell("curl -s http://127.0.0.1:3000/api", "{}")],
		[
			0,
			"curl of a local server without a scheme",
			({ shell }) => shell("curl localhost:3000", "{}"),
		],
		[0, "an MCP tool's URL", ({ tool }) => tool("figma_get_design", { url: page })],
	])("%d fact-check reminder after %s", async (reminders, _name, act) => {
		const host = await bridge();
		await host.prompt("Implement a coverage dashboard");
		await act(host);
		await host.idle();
		expect(host.synthetic).toHaveLength(reminders);
	});

	test("a local server's page can still be cited", async () => {
		const { prompt, script, cite } = await bridge();
		await prompt("Implement a coverage dashboard");
		await script("<h1>Coverage</h1>", [{ url: "http://localhost:3000/" }]);
		expect(await cite(["http://localhost:3000", "<h1>Coverage</h1>"])).toEqual([local]);
	});
});

type Gate = ReturnType<typeof Promise.withResolvers<void>>;

/** A bridge whose project is a Git repository, with an approved requirement. */
const repository = async (parents: Record<string, string> = {}) => {
	const host = await bridge(parents);
	execFileSync("git", ["init", "-q"], { cwd: host.directory });
	let version = 0;
	/** Writes a file; each version has another size, so no clock can hide a change. */
	const change = (name = "dash.ts") =>
		writeFileSync(join(host.directory, name), "x".repeat((version += 1)));
	change();
	await host.approve();
	// Looks at the files run one after another, so this waits for the one the session started with.
	await host.tool("browser_click", {}, {}, "ses_other");
	/** A command that ran to its end. */
	const run = (command: string, effect?: () => unknown, id = host.sessionID) =>
		host.tool(
			"shell",
			{ command },
			{ content: `${command}: done`, metadata: { status: "completed", exit: 0 }, effect },
			id,
		);
	/** The commands whose results acceptance can still use. */
	const kept = async () =>
		(await host.evidence()).flatMap(quote => /^\w+: bash (.*)$/mu.exec(quote)?.[1] ?? []);
	return { ...host, change, run, kept };
};

describe("OpenCode bridge file changes", () => {
	const checks = ["bun test", "bun run typecheck", "bun run lint"];

	test("checks that change no file leave each other's results valid", async () => {
		const { run, kept } = await repository();
		for (const command of checks) await run(command);
		expect(await kept()).toEqual(checks);
	});

	test("so do checks that run at the same time", async () => {
		const { run, kept } = await repository();
		await Promise.all(checks.map(command => run(command)));
		expect((await kept()).toSorted()).toEqual(checks.toSorted());
	});

	test("a command that changes a file leaves only its own result", async () => {
		const { run, kept, change } = await repository();
		await run("bun test");
		await run("bun test -u", () => change("dash.snap"));
		expect(await kept()).toEqual(["bun test -u"]);
		await run("bun run lint");
		expect(await kept()).toEqual(["bun test -u", "bun run lint"]);
	});

	test("checks after an edit count, whatever ran before it doesn't", async () => {
		const { run, tool, kept, change } = await repository();
		await run("bun test");
		await tool("edit", { path: "dash.ts", oldString: "a", newString: "b" }, { effect: change });
		await run("git diff");
		await Promise.all(checks.map(command => run(command)));
		expect((await kept()).toSorted()).toEqual([...checks, "git diff"].toSorted());
	});

	test("an edit that failed without a change leaves results valid, a successful one never does", async () => {
		const { run, tool, kept } = await repository();
		await run("bun test");
		const input = { path: "dash.ts", oldString: "a", newString: "b" };
		await tool("edit", input, { error: "No match" });
		expect(await kept()).toEqual(["bun test"]);
		// A look doesn't show a change of a file that git ignores.
		await tool("edit", { ...input, path: "dist/dash.js" });
		expect(await kept()).toEqual([]);
	});

	test("a file someone else changes between two calls makes earlier results stale", async () => {
		const { run, kept, change, publish } = await repository();
		// The first command that may change files comes after the edit; the look at the start shows it.
		await run("git diff");
		change();
		await run("bun test");
		expect(await kept()).toEqual(["bun test"]);
		change();
		await run("bun run lint");
		expect(await kept()).toEqual(["bun run lint"]);
		await publish("session.revert.committed", { to: "msg_1" });
		await run("git diff");
		change();
		await run("bun test");
		expect(await kept()).toEqual(["bun test"]);
	});

	test.each([
		["the same session", "ses_1"],
		["a subagent", "ses_2"],
	])("a result from during a command of %s that changed files is stale", async (_name, id) => {
		const { run, kept, change } = await repository({ ses_2: "ses_1" });
		const [formatting, testing, formatted, tested] = Array.from({ length: 4 }, () =>
			Promise.withResolvers<void>(),
		) as [Gate, Gate, Gate, Gate];
		const format = run(
			"bun run format",
			async () => {
				formatting.resolve();
				await testing.promise;
				change();
				formatted.resolve();
				await tested.promise;
			},
			id,
		);
		await formatting.promise;
		await run("bun test", async () => {
			testing.resolve();
			await formatted.promise;
		});
		tested.resolve();
		await format;
		expect(await kept()).toEqual([]);
	});

	test("a result from during a background command that changed files is stale once that ends", async () => {
		const { run, kept, change, background, end } = await repository();
		await background("bun run codegen", "sh_1", { background: true });
		await run("bun test", change);
		await run("bun run lint");
		expect(await kept()).toEqual(["bun test", "bun run lint"]);
		await end("sh_1", "bun run codegen", "written", { exit: 0 });
		expect(await kept()).toEqual([]);
	});

	test("a parent's results are stale as soon as its subagent's command goes on in the background", async () => {
		const { run, kept, background } = await repository({ ses_2: "ses_1" });
		await run("bun test");
		await background("bun run codegen", "sh_1", {}, "ses_2");
		expect(await kept()).toEqual([]);
	});

	test("an unknown tool counts by what it did", async () => {
		const { run, tool, kept, change } = await repository();
		await run("bun test");
		await tool("browser_click", { selector: "#export" });
		expect(await kept()).toEqual(["bun test"]);
		await tool("browser_click", { selector: "#save" }, { effect: change });
		expect(await kept()).toEqual([]);
		// What it does elsewhere can't be seen.
		await run("bun test");
		await tool("files_create", { path: "/srv/dash.ts" });
		expect(await kept()).toEqual([]);
	});

	test.each([
		["in another directory", { command: "make", workdir: "/tmp" }],
		["after a cd to one", { command: "cd /tmp && make" }],
		["after a cd only the shell can follow", { command: 'cd "$TARGET" && make' }],
		["with -C for one", { command: 'make -C "/srv/my lib" all' }],
	])("a command %s counts as a change", async (_name, input) => {
		const { run, tool, kept } = await repository();
		await run("bun test");
		await tool("shell", input, { content: "done", metadata: { status: "completed", exit: 0 } });
		expect(await kept()).toEqual([input.command]);
	});

	test.each([
		["in a directory of the project", { command: "make", workdir: "docs" }],
		["after a cd to one", { command: "cd docs && make" }],
		["with -C for one", { command: "make -C docs all" }],
	])("a command %s that changes no file leaves results valid", async (_name, input) => {
		const { run, tool, kept } = await repository();
		await run("bun test");
		await tool("shell", input, { content: "done", metadata: { status: "completed", exit: 0 } });
		expect(await kept()).toEqual(["bun test", input.command]);
	});

	test("a subagent's command makes its parent's results stale only if it changed a file", async () => {
		const { run, tool, kept, change } = await repository({ ses_2: "ses_1", ses_3: "ses_2" });
		await run("git status");
		await run("bun test", undefined, "ses_2");
		expect(await kept()).toEqual(["git status"]);
		for (const id of ["ses_2", "ses_3"]) {
			await run("bun test");
			await run("bun test", undefined, id);
			expect((await kept()).at(-1)).toBe("bun test");
			await run("bun run format", change, id);
			expect(await kept()).toEqual([]);
			await run("git diff");
			await run("bun run lint");
			expect(await kept()).toEqual(["git diff", "bun run lint"]);
			await tool("write", { path: "ses.txt", content: id }, { effect: change });
			await run("git status");
			await run("bun test", undefined, id);
			expect(await kept()).toEqual(["git status"]);
			await tool("write", { path: "ses.txt", content: "" }, { effect: change }, id);
		}
	});

	test("a parent's own edit, noticed by its subagent, leaves later results valid", async () => {
		const { run, kept, change } = await repository({ ses_2: "ses_1" });
		await run("make", undefined, "ses_2");
		await run("bun run format", change);
		await run("bun test");
		await run("make", undefined, "ses_2");
		expect(await kept()).toEqual(["bun run format", "bun test"]);
	});

	test("a command that ends in the background counts by what changed since the last look", async () => {
		const { run, kept, change, background, end } = await repository();
		for (const [shellID, input] of [
			["sh_1", {}],
			["sh_2", { background: true }],
		] as const) {
			await background("bun test", shellID, input);
			await run("bun run lint");
			await end(shellID, "bun test", "12 tests passed", { exit: 0 });
			expect(await kept()).toEqual(["bun run lint", "bun test"]);
		}
		await background("bun run codegen", "sh_3");
		await run("bun run lint");
		change();
		await end("sh_3", "bun run codegen", "written", { exit: 0 });
		expect(await kept()).toEqual(["bun run codegen"]);
	});

	test("a rolled back session starts over", async () => {
		const { run, kept, publish, change } = await repository();
		await run("bun test");
		change();
		await publish("session.revert.committed", { to: "msg_1" });
		await run("git diff");
		await run("bun run lint");
		expect(await kept()).toEqual(["git diff", "bun run lint"]);
	});
});
