/** The OpenCode bridge against a fake plugin context that freezes what it hands over, like OpenCode. */
import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

async function bridge(parents: Record<string, string> = {}, options: { sidebar?: boolean } = {}) {
	const directory = await mkdtemp(join(tmpdir(), "jev-opencode-"));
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
		},
		event: { subscribe: async function* () {} },
	};
	const host = createOpenCodeHost(ctx as never, { codemode: false, ...options });
	const { judge, calls } = answeringJudge({
		triage: { probability: 0.95 },
		needs_development: { probability: 0.95 },
		coverage: { probability: 0.95 },
		item_1: { label: "supported", probability: 0.95 },
	});
	createJevController({ judge, config: boundaryConfig(), zod: host.zod }).register(host);
	await host.activate();
	const sessionID = "ses_1";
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
	return {
		directory,
		host,
		tools,
		hooks,
		commands,
		synthetic,
		notices,
		calls,
		call,
		hook,
		sessionID,
	};
}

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
		const { call, hook } = await bridge();
		await hook("session.prompt", { prompt: { text: "Add a --dry-run flag" } });
		await hook("session.context", { system: [], messages: [] });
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

	test("the prompt injects the workflow once and owner-only notices never reach the model", async () => {
		const { hook, commands, synthetic, sessionID } = await bridge();
		await hook("session.prompt", { prompt: { text: "Implement a coverage dashboard" } });
		const system: { text: string }[] = [];
		await hook("session.context", { system, messages: [] });
		expect(system.map(part => part.text).join("\n")).toContain("jev_requirements");
		await commands.get("jev-status")!({ sessionID, prompt: { text: "" }, delivery: "queue" });
		expect(synthetic.at(-1)).toMatchObject({
			sessionID,
			resume: false,
			metadata: { jevstice: "owner-only" },
		});
		const messages = [{ role: "user", metadata: { jevstice: "owner-only" } }, { role: "user" }];
		await hook("session.context", { system: [], messages });
		expect(messages).toEqual([{ role: "user" }]);
	});

	test("/jev off stops the injected workflow and tools report a skipped check", async () => {
		const { hook, commands, call, sessionID } = await bridge();
		await hook("session.prompt", { prompt: { text: "Implement a coverage dashboard" } });
		await hook("session.context", { system: [], messages: [] });
		await commands.get("jev")!({ sessionID, prompt: { text: "off" }, delivery: "queue" });
		const system: { text: string }[] = [];
		await hook("session.context", { system, messages: [] });
		expect(system.map(part => part.text).join("\n")).not.toContain("jev_requirements");
		const result = await call("jev_context", { action: "list" });
		expect(result.content).toContain("Jevstice is off");
	});

	test("shell and write calls are observed as execution and code; Jev's own calls are not", async () => {
		const { hook, call } = await bridge();
		await hook("session.prompt", { prompt: { text: "Implement a coverage dashboard" } });
		await hook("session.context", { system: [], messages: [] });
		const observe = async (tool: string, input: unknown, content: string) => {
			await hook("tool.execute.before", deepFreeze({ tool, input, id: `${tool}-1` }));
			await hook(
				"tool.execute.after",
				deepFreeze({ tool, input, id: `${tool}-1`, status: "completed", result: { content } }),
			);
		};
		await observe(
			"write",
			{ path: "dash.ts", content: "export {}" },
			"Created file successfully: dash.ts",
		);
		await observe("jev_context", { action: "list" }, "listed");
		const status = await call("jev_context", { action: "list" });
		expect(status.content).toMatch(/Work: 1 total/u);
	});

	test("research without a fact-check gets one continuation at idle, then is reported as not checked", async () => {
		const { hook, synthetic, sessionID } = await bridge();
		await hook("session.prompt", {
			prompt: { text: "What is the latest stable Node.js release?" },
		});
		await hook("session.context", { system: [], messages: [] });
		const input = { url: "https://nodejs.org/en/about/previous-releases" };
		await hook("tool.execute.before", deepFreeze({ tool: "webfetch", input, id: "f-1" }));
		await hook(
			"tool.execute.after",
			deepFreeze({
				tool: "webfetch",
				input,
				id: "f-1",
				status: "completed",
				result: { content: "Node.js 24 LTS" },
			}),
		);
		await hook("session.experimental.idle", { background: [] });
		const reminder = synthetic.at(-1);
		expect(reminder).toMatchObject({ sessionID, metadata: { jevstice: "fact-check-reminder" } });
		expect(String(reminder?.["text"])).toContain("jev_fact_check");
		expect(reminder?.["resume"]).toBeUndefined();
		await hook("session.experimental.idle", { background: [] });
		expect(synthetic.at(-1)).toMatchObject({
			metadata: { jevstice: "owner-only", type: "jev.fact-check-status" },
		});
	});

	test("a write into .opencode/jev/local is the session artifact, not a project change", async () => {
		const { hook, call, directory } = await bridge();
		await hook("session.prompt", { prompt: { text: "Implement a coverage dashboard" } });
		await hook("session.context", { system: [], messages: [] });
		const input = {
			path: join(directory, ".opencode", "jev", "local", "PLAN.md"),
			content: "# Plan",
		};
		await hook("tool.execute.before", deepFreeze({ tool: "write", input, id: "w-1" }));
		await hook(
			"tool.execute.after",
			deepFreeze({
				tool: "write",
				input,
				id: "w-1",
				status: "completed",
				result: { content: "ok" },
			}),
		);
		const status = await call("jev_context", { action: "list" });
		expect(status.content).toMatch(/Work: 0 total/u);
	});

	test("approved obligations are added to the system prompt of the next prompt", async () => {
		const { hook, call } = await bridge();
		await hook("session.prompt", { prompt: { text: "Implement a coverage dashboard" } });
		await hook("session.context", { system: [], messages: [] });
		const approved = await call("jev_requirements", {
			items: [{ text: "A coverage dashboard is shown.", source: "coverage dashboard" }],
		});
		expect(approved.content).toContain("Requirements approved");
		await hook("session.prompt", { prompt: { text: "Also add a legend to it" } });
		const system: { text: string }[] = [];
		await hook("session.context", { system, messages: [] });
		const text = system.map(part => part.text).join("\n");
		expect(text).toContain("Approved obligations for this task");
		expect(text).toContain("- A coverage dashboard is shown.");
	});

	test("a later model request ends the turn and triages the judged request once, in the background", async () => {
		const { hook, call, calls } = await bridge();
		await hook("session.prompt", { prompt: { text: "Implement a coverage dashboard" } });
		await hook("session.context", { system: [], messages: [] });
		expect(triageQuestions(calls)).toBe(0);
		await hook("session.context", { system: [], messages: [] });
		await hook("session.context", { system: [], messages: [] });
		await settle();
		expect(triageQuestions(calls)).toBe(1);
		const manual = await call("jev_triage", { request: "Implement a coverage dashboard" });
		expect(manual.content).toContain("development task already registered");
		expect(triageQuestions(calls)).toBe(1);
	});

	test("a turn without tool calls is triaged at idle before the completion review", async () => {
		const { hook, call, calls } = await bridge();
		await hook("session.prompt", { prompt: { text: "Implement a coverage dashboard" } });
		await hook("session.context", { system: [], messages: [] });
		await hook("session.experimental.idle", { background: [] });
		expect(triageQuestions(calls)).toBe(1);
		const manual = await call("jev_triage", { request: "Implement a coverage dashboard" });
		expect(manual.content).toContain("development task already registered");
	});

	test("a subagent session gets no Jev tools, no Jev guidance and no automatic triage", async () => {
		const { hook, calls } = await bridge({ ses_child: "ses_1" });
		const sessionID = "ses_child";
		await hook("session.prompt", { sessionID, prompt: { text: "Implement a coverage dashboard" } });
		const tools: Record<string, unknown> = {
			jev_requirements: {},
			jev_acceptance: {},
			read: {},
			shell: {},
		};
		const system: { text: string }[] = [];
		await hook("session.context", { sessionID, system, messages: [], tools });
		expect(Object.keys(tools).toSorted()).toEqual(["read", "shell"]);
		expect(system).toEqual([]);
		await hook("session.context", { sessionID, system: [], messages: [], tools: {} });
		await hook("session.experimental.idle", { sessionID, background: [] });
		await settle();
		expect(triageQuestions(calls)).toBe(0);
	});

	test("a main session keeps its Jev tools", async () => {
		const { hook } = await bridge();
		await hook("session.prompt", { prompt: { text: "Implement a coverage dashboard" } });
		const tools: Record<string, unknown> = { jev_requirements: {}, read: {} };
		await hook("session.context", { system: [], messages: [], tools });
		expect(Object.keys(tools).toSorted()).toEqual(["jev_requirements", "read"]);
	});

	test("a Jev result starts with its verdict line and drops the trailer lines", async () => {
		const { hook, call } = await bridge();
		await hook("session.prompt", { prompt: { text: "Implement a coverage dashboard" } });
		await hook("session.context", { system: [], messages: [] });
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
		const { hook, call, notices, host } = await bridge();
		await hook("session.prompt", { prompt: { text: "Implement a coverage dashboard" } });
		await hook("session.context", { system: [], messages: [] });
		await call("jev_requirements", {
			items: [{ text: "A coverage dashboard is shown.", source: "coverage dashboard" }],
		});
		host.appendEntry!("jev.acceptance", {
			subject: "Jev · Observed outcome",
			sessionId: "ses_1",
			outcome: { ok: true, text: "ok", details: { approved: true } },
		});
		await hook("session.experimental.idle", { background: [] });
		await settle();
		expect(results(notices)).toEqual([]);
	});

	test("with sidebar on, each check sends one short event and context reads send none", async () => {
		const { hook, call, notices, sessionID } = await bridge({}, { sidebar: true });
		await hook("session.prompt", { prompt: { text: "Implement a coverage dashboard" } });
		await hook("session.context", { system: [], messages: [] });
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
		});
		expect(sent[0]!["resultId"]).toMatch(/^result-\d+$/u);
		expect(sent[0]!["checks"]).toMatchObject({
			passed: expect.any(Number),
			failed: expect.any(Number),
		});
		expect(Object.keys(sent[0]!)).not.toContain("text");
	});

	test("with sidebar on, automatic triage and background checks are sent as automatic", async () => {
		const { hook, host, notices, sessionID } = await bridge({}, { sidebar: true });
		await hook("session.prompt", { prompt: { text: "Implement a coverage dashboard" } });
		await hook("session.context", { system: [], messages: [] });
		await hook("session.experimental.idle", { background: [] });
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
		expect(sent[1]).toMatchObject({
			target: "edit src/dash.ts",
			verdict: "Findings",
			tone: "error",
		});
	});

	const requirementsCall = {
		items: [{ text: "A coverage dashboard is shown.", source: "coverage dashboard" }],
	};

	test("/jev-sidebar on shows results for this session only, off stops them again", async () => {
		const { hook, call, commands, notices, sessionID } = await bridge();
		await hook("session.prompt", { prompt: { text: "Implement a coverage dashboard" } });
		await hook("session.context", { system: [], messages: [] });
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
		const { hook, call, commands, notices, sessionID } = await bridge({}, { sidebar: true });
		await hook("session.prompt", { prompt: { text: "Implement a coverage dashboard" } });
		await hook("session.context", { system: [], messages: [] });
		await commands.get("jev-sidebar")!({ sessionID, prompt: { text: "off" }, delivery: "queue" });
		await call("jev_requirements", requirementsCall);
		await call("jev_requirements", requirementsCall, "ses_other");
		expect(results(notices).map(event => event["sessionID"])).toEqual(["ses_other"]);
	});

	test("/jev-sidebar without an argument reports the state, and a wrong one shows usage", async () => {
		const { commands, notices, sessionID } = await bridge();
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
	});
});
