/**
 * Jevstice for OpenCode V2: the server plugin entry.
 *
 * Load it from `opencode.json(c)` (`"plugins": ["/path/to/openjevstice"]`) or place the checkout
 * under `.opencode/plugins/`. Options:
 *
 * - `judge`: `"typesafe"` (default; TypeSafe `jev-1.16.0` with `TYPESAFE_API_KEY`, `JEVI_API_KEY`
 *   or `TYPESAFE_API_KEY_COMMAND`) or `"providerID/modelID"` for an OpenCode decision model such as
 *   `"opencode/jev-1.16"`.
 * - `codemode`: `true` lists the Jev tools in Code Mode (`tools.jev.*`) instead of as direct tools.
 * - `sidebar`: `true` shows each Jev result in the TUI sidebar, with what it found good or bad (default
 *   `false`). Display only; no model tokens.
 *
 * With no judge available the plugin still loads; every submission then reports an unavailable
 * check, which is never an approval and never blocks work.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Plugin, Skill } from "@opencode/plugin";
import { memoizedApiKeyResolver } from "./apikey.js";
import { loadJevConfig } from "./config.js";
import { createContextArchive } from "./context.js";
import { createJevController } from "./controller.js";
import { createTypeSafeJudge } from "./judge.js";
import { createOpenCodeHost } from "./opencode.js";
import { createOpenCodeJudge, type GenerateDecisions } from "./opencodeJudge.js";
import { POLICY } from "./types.js";

const SKILL_URL = new URL("../skills/jevstice/SKILL.md", import.meta.url);

/** The bundled skill, split into its frontmatter description and body. */
const bundledSkill = (): { description: string; content: string } => {
	const text = readFileSync(SKILL_URL, "utf8");
	const match = /^---\n([\s\S]*?)\n---\n/u.exec(text);
	const description =
		/^description:\s*"?(.*?)"?\s*$/mu.exec(match?.[1] ?? "")?.[1] ?? "Jevstice diagnostic workflow";
	return { description, content: match === null ? text : text.slice(match[0].length) };
};

export default Plugin.define({
	id: "jevstice",
	async setup(ctx) {
		const directory = ctx.location.directory;
		const judgeOption =
			typeof ctx.options["judge"] === "string" ? ctx.options["judge"] : "typesafe";
		const judge =
			judgeOption === "typesafe"
				? createTypeSafeJudge({
						resolveKey: memoizedApiKeyResolver(process.env),
						model: POLICY.defaultModel,
					})
				: createOpenCodeJudge(
						ctx.experimental.generate.decisions as unknown as GenerateDecisions,
						judgeOption,
					);
		const archive = createContextArchive(directory);
		const host = createOpenCodeHost(ctx, {
			codemode: ctx.options["codemode"] === true,
			sidebar: ctx.options["sidebar"] === true,
			archive,
		});
		createJevController({
			judge,
			config: loadJevConfig({ cwd: directory }),
			zod: host.zod,
			context: archive,
			directory,
		}).register(host);
		const skill = bundledSkill();
		const skillRegistration = await ctx.skill.transform(editor => {
			// The owner's own copy wins. OpenCode 2.7 has loaded it by now; 2.6 loads it later.
			if (editor.get("jevstice") !== undefined) return;
			editor.add({
				id: Skill.ID.make("jevstice"),
				name: Skill.Name.make("jevstice"),
				description: skill.description,
				path: Skill.Info.fields.path.make(fileURLToPath(SKILL_URL)),
				content: skill.content,
			});
		});
		const deactivate = await host.activate();
		return async () => {
			await Promise.all([deactivate(), skillRegistration.dispose()]);
		};
	},
});
