/** The server plugin entry with a fake OpenCode context: what it registers, and what it removes again. */
import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../src/index.js";

type Fn = (...args: any[]) => any;

/** Loads the plugin into a host that already has these skills. */
const load = async (skills: Record<string, unknown> = {}) => {
	const loaded = new Map(Object.entries(skills));
	let active = 0;
	const register = async (install?: Fn, editor?: unknown) => {
		install?.(editor);
		active += 1;
		// Each one takes longer to remove than the one before it.
		const delay = active;
		const dispose = async () => {
			await new Promise(resolve => setTimeout(resolve, delay));
			active -= 1;
		};
		return { dispose, events: { emit: async () => {} } };
	};
	const hook = () => register();
	const editor = { namespace: () => {}, add: () => {} };
	const unload = (await plugin.setup({
		options: {},
		location: { directory: await mkdtemp(join(tmpdir(), "jev-plugin-")) },
		rpc: { register: () => register() },
		tool: { hook, transform: (install: Fn) => register(install, editor) },
		command: { transform: (install: Fn) => register(install, editor) },
		session: { hook },
		skill: {
			transform: (install: Fn) =>
				register(install, {
					get: (id: string) => loaded.get(id),
					add: (skill: { id: string }) => loaded.set(skill.id, skill),
				}),
		},
		event: { subscribe: async function* () {} },
	} as never)) as () => Promise<void>;
	return { skill: loaded.get("jevstice"), unload, active: () => active };
};

describe("OpenCode server plugin", () => {
	test("brings its skill, unless the owner has one of that name", async () => {
		const bundled = (await load()).skill as { path: string; content: string; description: string };
		expect(bundled.path).toEndWith("/skills/jevstice/SKILL.md");
		expect(bundled.content).toContain("jev_requirements");
		expect(bundled.description).toContain("Jev");
		const own = { id: "jevstice", content: "My own workflow." };
		expect((await load({ jevstice: own })).skill).toBe(own);
	});

	test("unloading waits until everything it registered is gone", async () => {
		const { unload, active } = await load();
		expect(active()).toBeGreaterThan(5);
		await unload();
		expect(active()).toBe(0);
	});
});
