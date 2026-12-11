# openjevstice

[Jevstice](https://github.com/veschin/jevstice) for **OpenCode V2**. It is a port of the oh-my-pi (OMP) extension by veschin.

Jev (`jev-latest`, served by the TypeSafe API) is a typed decision judge. The executor submits decisions it can see: requirements, plans, search candidates, acceptance claims and single uncertain choices. Jev returns a typed verdict. Every verdict is a diagnostic record. Failed, inconclusive, unavailable and not checked are distinct results, and none of them blocks a tool call or the end of a turn. OpenCode's permission rules stay authoritative.

## Install

Requirements: OpenCode 2.5 or newer, Bun (for `bun install`), and a TypeSafe key. To use an OpenCode decision model instead of a key, see [Configuration](#configuration).

```sh
git clone <this repo> ~/opencode-plugins/openjevstice
cd ~/opencode-plugins/openjevstice && bun install
```

Add the checkout to `plugins` in `opencode.json(c)`. Use the global config for every project, or a project config for one project:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["~/opencode-plugins/openjevstice"],
}
```

Provide the key in the environment of the OpenCode service:

```sh
export TYPESAFE_API_KEY="..."            # or JEVI_API_KEY
# or resolve it lazily:
export TYPESAFE_API_KEY_COMMAND='pass show token/jev'
```

If the key is missing or rejected, checks report `unavailable`. Work continues.

## What it adds

- **15 tools**, `jev_triage` through `jev_todo`. They are the same tools with the same schemas as upstream (see the [upstream tool table](https://github.com/veschin/jevstice#tools)).
- **Commands**: `/jev` (show the mode), `/jev off`, `/jev on`, and `/jev-status` (coverage, findings and estimated spend).
- **Skill** `jevstice`, registered by the plugin. Load it with the `skill` tool.
- **Workflow injection**. After a development request, a short workflow note (requirements first, `jev_acceptance {"aspect":"outcome"}` at the end) is added to the system prompt. Research turns also get a fact-check reminder.
- **Observation**. `shell`, `write`, `edit`, `read` and `webfetch` results are recorded as execution, code and source evidence for acceptance and fact-checks. After an edit, earlier verification evidence counts as stale. With an approved plan, consequential calls get background action checks.

### How OMP concepts map to OpenCode V2

| OMP extension API | OpenCode V2 plugin API |
| --- | --- |
| `registerTool` + `pi.zod` | `ctx.tool.transform` with JSON Schema input (namespace `jev`) |
| `registerCommand` | `ctx.command.transform` |
| `input` | `session.hook("prompt")` |
| `before_agent_start` system prompt | first `session.hook("context")` after a prompt, `event.system` |
| `context` hidden messages | `session.hook("context")`, appended to `event.system` |
| `tool_call` / `tool_result` | `tool.hook("execute.before")` / `tool.hook("execute.after")` |
| `session_stop` (`continue`) | `session.hook("experimental.idle")` + `ctx.session.synthetic` |
| `session_shutdown` | `session.deleted` event |
| `sendMessage` (owner-only) | `ctx.session.synthetic({ resume: false })` tagged `metadata.jevstice = "owner-only"` and removed from every model request |
| `local://NAME` session artifact | `.opencode/jev/local/NAME` in the project |

OpenCode tool names are translated for the upstream classifiers: `shell` becomes `bash`, `webfetch` becomes `read` of a URL, `websearch` becomes `web_search`, and `subagent` becomes `task`. Code Mode's `execute` is skipped because the calls inside it run their own hooks.

## Configuration

Plugin options are set in `opencode.json(c)`:

```jsonc
{
  "plugins": [
    {
      "package": "~/opencode-plugins/openjevstice",
      "options": {
        "judge": "typesafe",   // default; or "providerID/modelID", e.g. "opencode/jev-1.13"
        "codemode": false,     // true: list the tools in Code Mode (tools.jev.*) instead of directly
      },
    },
  ],
}
```

`judge: "opencode/jev-1.13"` sends checks through `ctx.experimental.generate.decisions`, so no TypeSafe key is needed. That API is experimental, and this route has only been verified in unit tests, not against a live model.

Diagnostic preferences use the upstream file format. The project file `<project>/.opencode/jev.config.json` overrides the user file `~/.config/opencode/jev.config.json`:

```json
{ "antiSlop": { "mode": "advisory" }, "billing": { "balance": 10, "inputCostPerMillion": 0.042, "outputCostPerMillion": 0 } }
```

### Files written to the project

- `.opencode/jev/context/`: the immutable archive of owner prompts and approved requirements/plans (`jev_context`).
- `.opencode/jev/local/`: plan artifacts for `jev_plan_review`. Writes here are treated as session artifacts, not project changes.

Add `.opencode/jev/` to `.gitignore` if you don't want to commit them.

## Differences from upstream

- **No strict autonomy supervisor.** Upstream's optional Linux supervisor (`autonomy/`) drives an OMP RPC child process and is not ported. The controller keeps its runtime seam, so the strict-mode tests still run against a fake runtime.
- **Owner notices are queued.** `/jev-status` and `/jev` replies are synthetic messages that start no turn. OpenCode delivers them at the session's next wake. They are always removed from model requests.
- **No OMP background jobs.** OMP async job receipts and the `wait` tool have no OpenCode equivalent. A `shell` call with `background: true` is recorded with a note that its output was not observed.
- **No custom TUI rendering.** Each tool returns its full text plus `metadata` (`title`, `summary`, `kind`, `resultId`, `diagnostics`).
- Jev's own tool calls are never counted as workspace effects. Upstream counted direct `jev_fact_check`, `jev_issue` and `jev_todo` calls as consequential.

## Development

```sh
bun install
bun test           # unit, controller, Gherkin scenarios and the OpenCode bridge; no network
bun run typecheck
```

`src/opencode.ts` (bridge), `src/schema.ts` (JSON Schema builder), `src/opencodeJudge.ts` and `src/index.ts` are new. Everything else under `src/` is vendored from upstream commit `0dddeaf` with small edits: paths, guidance text, read-only OpenCode tool names, `node:fs` instead of `Bun.file`, and a session-bound `sendMessage`.

## License

MIT. See [LICENSE](LICENSE). The upstream copyright is retained.
