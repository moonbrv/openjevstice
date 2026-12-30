# openjevstice

[Jevstice](https://github.com/veschin/jevstice) for **OpenCode V2**. It is a port of the oh-my-pi (OMP) extension by veschin.

Jev (`jev-1.16.0`, served by the TypeSafe API) is a typed decision judge. The executor submits decisions it can see: requirements, plans, search candidates, acceptance claims and single uncertain choices. Jev returns a typed verdict. Every verdict is a diagnostic record. Failed, inconclusive, unavailable and not checked are distinct results, and none of them blocks a tool call or the end of a turn. OpenCode's permission rules stay authoritative.

## Why use it

Coding agents usually fail in a few predictable ways. They misread the request. They add scope nobody asked for. They report "done" based on a test that ran before the last edit. They quote sources they never opened. Your coding model can't reliably catch its own mistakes like these. Jevstice adds a second, independent check at the points where these mistakes happen. A separate small decision model answers narrow, typed questions about what the agent actually did.

### What it catches

- **Misread or invented requirements.** Before editing, `jev_requirements` checks each obligation the agent derived against an exact quote from your prompt. It also checks whether the set covers the whole request. Obligations nobody asked for and missing parts of the request show up before any code is written.
- **"Done" without evidence.** `jev_acceptance {"aspect":"outcome"}` doesn't judge the agent's summary. It judges the recorded `write`, `edit` and `patch` changes and the literal `shell` commands and output from the session. Any later edit, including a subagent's, makes earlier verification stale, so a test that passed before the last change doesn't count.
- **Plan drift.** `jev_plan_review` approves a plan step by step and binds the approval to the plan file's exact bytes. `jev_course_check` and the automatic background action checks then compare later edits and commands with that plan.
- **Unsupported research claims.** `jev_fact_check` checks each claim in a draft against excerpts from sources the agent actually opened in this session. Search snippets don't count. It reports factual support separately from relevance and from whether the draft answers your question. If the agent researched but skipped the check, it gets one reminder before it finishes.
- **Weak external writing.** `jev_anti_slop` and `jev_text_review` review documents, issues and messages before they leave the project. They flag unsupported claims, broken inferences, hypotheses with no falsifier, and filler or formulaic language. Each finding quotes the affected text and says how to fix it.
- **Vague issues and backlogs.** `jev_issue` checks whether a developer could act on an issue without guessing, and whether an implementation meets its requirements. `jev_todo` checks that each task in a TODO serves the plan and has a check that would catch the wrong result.

### Why it helps day to day

- **It never gets in the way.** Checks are advisory. A failed, inconclusive or unavailable check is reported as exactly that and never blocks a tool call or the end of a turn. If the judge is down or no key is set, work continues and the gap is reported.
- **Honest reports.** Results stay in four classes: failed (an evidenced defect), inconclusive (below the confidence floor, so neither approval nor defect), unavailable, and not checked. Agents are told to report these separately, so "Jev couldn't check it" doesn't get reported as "it passed".
- **Cheap, independent verification.** The judge is a small decision model separate from your coding model. It returns typed answers (a choice, a score or a yes-probability), not prose, so it can't produce a plausible but false explanation. In this repo's smoke tests, a full requirements → edit → verify → acceptance run cost well under $0.001 in judge calls. `/jev-status` shows the running estimate.
- **An audit trail.** Every check has a session-local `resultId`. `jev_context` shows the exact material submitted and the result returned. `/jev-status` separates work coverage (what was checked) from check outcomes (what passed). Owner prompts and approved requirements and plans are kept as an archive in `.opencode/jev/context/`.
- **Little to configure.** Add the plugin, set the key, and the workflow is injected automatically on development requests. Quick reads and questions don't trigger routine checks.

### Typical flow

1. You ask: *"Add a `--dry-run` flag to the export command and document it in `--help`."*
2. The agent calls `jev_requirements` with two obligations, each quoting your words. Jev confirms that they follow from the request and cover it.
3. The agent edits the code and runs the command with and without `--dry-run`. Jevstice records the edits and the shell output.
4. The agent calls `jev_acceptance {"aspect":"outcome"}`. Jev checks each requirement against the recorded evidence and reports met, missing, unresolved or defect, citing the observation for each.
5. The agent reports what ran, what it showed, and anything Jev left open. Run `/jev-status` for the summary.

### What happens when a check fails

A failed check is feedback for the agent, not a stop sign. Nothing is blocked, and the agent decides what to do next.

Every result tells the agent what kind of result it is and what to do next:

- **Failed:** the evidence shows a real problem. Fix it, verify again, then recheck.
- **Inconclusive:** Jev isn't sure, so there's no proven problem and no pass. Look at the evidence and recheck only if something new could change the answer.
- **Unavailable:** Jev couldn't answer. Keep working and say the check didn't run.
- **Prerequisite missing:** nothing was judged. Do the missing step first, for example get the requirements approved.

A few things to know:

- **Rejected requirements:** if Jev rejects the requirements, acceptance has nothing to check against. The agent should revise the requirements and submit them again.
- **Automatic checks:** some checks run in the background, such as checks on edits against an approved plan, or acceptance at the end of a turn. If one finds a problem, the agent sees it at its next step.
- **No loops:** sending the same material again returns the same recorded result for free. The agent is told not to rephrase a check just to get a different answer.
- **Ignored failures:** if the agent ignores a failure, it still shows up for you in `/jev-status`.

How well the agent acts on this feedback depends on the model. Stronger models usually fix the problem and recheck. Weaker ones may just report it.

### Limits

Jevstice sees tool calls and their results, not the model's reasoning. It can't authenticate evidence or prove code correct: a passing check means the recorded evidence supported the claim, nothing more. The 15 short tool descriptions (about 4,500 characters) add to every request's context. Set `"codemode": true` to move them into Code Mode instead. Use `/jev off` for sessions where you don't want checks.

## Install

Requirements: OpenCode 2.6.0 or newer (tested with 2.6.0 and 2.7.0), Bun (for `bun install`), and a TypeSafe key. To use an OpenCode decision model instead of a key, see [Configuration](#configuration).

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

- **15 tools**, `jev_triage` through `jev_todo`. They are the same tools with the same schemas as upstream 2.5.0 (see the [upstream tool table](https://github.com/veschin/jevstice#tools)). In the `detail` phase, `jev_plan_review` takes `topic` for one step or `topics` for several disjoint sections in one call; approved steps stand when others are rejected.
- **Commands**: `/jev` (show the mode), `/jev off`, `/jev on`, `/jev-status` (coverage, findings and estimated spend), and `/jev-sidebar on|off` (show or hide Jev results in this session's sidebar; see [Sidebar](#sidebar)).
- **Skill** `jevstice`, registered by the plugin. Load it with the `skill` tool.
- **Workflow injection**. A short workflow note (requirements first for a project change, `jev_acceptance {"aspect":"outcome"}` at the end, `jev_fact_check` for research) is added to the system prompt. It is the same in every request, including the ones OpenCode sends for a compaction, so the prompt prefix stays cacheable. Whatever changes reaches the agent as a message in the conversation: approved requirements and plan steps as a checklist while they belong to the current task, and findings from automatic checks. Each is sent once, and again only if it changes, if a compaction or revert removed it, or after a move or reload.
- **Automatic triage**. After the first turn of a development request, Jevstice registers the task by itself in the background, so requirements, plan review and the completion review have a task to bind to. A later `jev_triage` reports the registered task without judging again.
- **Subagents stay clean**. A session with a parent session (a subagent) gets no `jev_*` tools, no Jev guidance and no automatic triage. Its changes still count: they make its parent's earlier evidence stale.
- **Moves and reloads**. When a session moves to another directory in the middle of a turn, such as a new worktree, or OpenCode reloads the plugin, Jevstice looks up your last prompt and goes on from there. Approvals and evidence start over, so the agent has to get its requirements approved again. Only after a move in a turn that was compacted before, it has to register your request itself, with `jev_triage`.
- **Observation**. `shell`, `write`, `edit`, `patch` and `read` results are recorded as execution, code and source evidence for acceptance and fact-checks. So are web pages, whether they come from `webfetch` (OpenCode 2.6), from `fetch()` in a Code Mode script (2.7 has no `webfetch`) or from an MCP tool that was given a URL. A page that a script fetched can only be quoted from what the script returned. A command that exits with an error code or is killed is recorded as failed. With an approved plan, consequential calls get background action checks.
- **Stale evidence**. After a change, earlier verification evidence no longer counts. A change is an edit, a command that changed a file, a subagent's change, or the start of a command in the background. A session revert drops all evidence. Tools that only read change nothing. A tool Jevstice doesn't know, such as an MCP tool, is treated like a command, unless its name says it only reads (`get_issue`), or it declares itself read-only and its name doesn't say otherwise.

### How it knows that a command changed files

Jevstice looks at the project's files before and after each command that may write some, and compares sizes and timestamps. It looks at the files Git tracks and at new ones that aren't ignored. So tests, a type check and lint can run one after another without making each other's results stale. A look took about 5 ms in this repository and about 100 ms with 20,000 files.

- If it can't tell, such a command counts as a change. That is the case outside a Git repository, with a submodule or another repository inside the project, with more than 50,000 files, when a look takes more than a second (after three of those it stops looking), and for a command that runs outside the session's directory (`cd ../lib && make`, `make -C ../lib`).
- Changes to ignored files, such as build output, go unnoticed. So do changes outside the repository by a command that runs inside the project, such as `npm --prefix ../lib install`.
- A file that you or a dev server changed counts from the agent's next command on, because there is no extra look when acceptance runs. The same goes for a file that a Code Mode script writes itself, which needs OpenCode's unfinished `full_codemode` flag.

### How OMP concepts map to OpenCode V2

| OMP extension API | OpenCode V2 plugin API |
| --- | --- |
| `registerTool` + `pi.zod` | `ctx.tool.transform` with JSON Schema input (namespace `jev`) |
| `registerCommand` | `ctx.command.transform` |
| `input` | `session.hook("prompt")` |
| `before_agent_start` system prompt | first `session.hook("experimental.step")` after a prompt; the constant text goes into `event.system` in the `context`, `compaction` and `generate` hooks |
| `turn_end` | every later `experimental.step` (not awaited), and `experimental.idle` before `session_stop` |
| `ctx.agent.kind === "sub"` / `setActiveTools` | `parentID` from `ctx.session.get`; `jev_*` keys removed from `event.tools` in the same three hooks |
| `context` hidden messages | `session.hook("experimental.step")`, added to `event.messages` once each |
| `tool_call` / `tool_result` | `tool.hook("execute.before")` / `tool.hook("execute.after")` |
| async job receipts | `session.inbox.enqueued` and `experimental.job.updated` events |
| `session_stop` (`continue`) | `session.hook("experimental.idle")` + `ctx.session.synthetic` |
| `session_shutdown` | `session.deleted` event |
| `sendMessage` (owner-only) | the `jevstice` RPC `notice` event, and an `experimental.step` message tagged `metadata.jevstice = "owner-only"`, which is removed from every model request |
| `local://NAME` session artifact | `.opencode/jev/local/NAME` in the project |

The bridge adds three events that OMP doesn't have: `workspace_change`, when files changed, or may change from now on, other than by a finished call of the session (a subagent, a command in the background, or you), `web_fetch`, when a Code Mode script or an MCP tool returned text from web pages, and `session_revert`, for OpenCode's `session.revert.committed`.

OpenCode tool names are translated for the upstream classifiers: `shell` becomes `bash`, `patch` becomes `edit`, `webfetch` becomes `read` of a URL, `websearch` becomes `web_search`, and `subagent` becomes `task`. The tools that a Code Mode script calls run their own hooks, so of `execute` itself only the pages it fetched are used.

## Configuration

Plugin options are set in `opencode.json(c)`:

```jsonc
{
  "plugins": [
    {
      "package": "~/opencode-plugins/openjevstice",
      "options": {
        "judge": "typesafe",   // default; or "providerID/modelID", e.g. "opencode/jev-1.16"
        "codemode": false,     // true: list the tools in Code Mode (tools.jev.*) instead of directly
        "sidebar": false,      // true: list Jev results and what they found in the TUI sidebar (display only, no model tokens)
      },
    },
  ],
}
```

The default judge is a fixed version, `jev-1.16.0`. The confidence floors depend on the version, and an alias such as `jev-latest` can move to another one at any time.

`judge: "opencode/jev-1.16"` sends checks through `ctx.experimental.generate.decisions`, so no TypeSafe key is needed. That API is experimental, and this route has only been verified in unit tests, not against a live model.

Diagnostic preferences use the upstream file format. The project file `<project>/.opencode/jev.config.json` overrides the user file `~/.config/opencode/jev.config.json`:

```json
{ "antiSlop": { "mode": "advisory" }, "billing": { "balance": 10, "inputCostPerMillion": 0.042, "outputCostPerMillion": 0 } }
```

### Sidebar

With `"sidebar": true`, the plugin's TUI part adds a **Jev** section to the session sidebar the first time a check runs. It shows how many checks passed, failed or stayed open, and the last 10 results, newest first, with what each found:

```text
Jev
2 passed, 1 failed
✗ Fact-check · Findings · result-3
  ✗ contradicted: It can only write CSV.
  ! may not answer your question
  ✓ The export tool writes CSV by default.
✓ Acceptance · outcome · Passed · result-2
  ✓ The export command has a --dry-run flag
  ✓ --help describes --dry-run
✓ Requirements · 2 items · Passed · result-1
  ✓ The export command has a --dry-run flag
  ✓ --help describes --dry-run
  ✓ covers your whole request
```

The lines below a result say what is bad (`✗`), open (`!`) or good (`✓`), in this order. If there are more than four, the first three are shown and the last line counts the others, such as `+ 1 more !, 4 more ✓`. Jev returns verdicts, not explanations, so a line mostly repeats what was checked, such as a requirement or a claim, and a few words in front say what is wrong with it. A result that isn't good always says why.

The sidebar is off by default. `/jev-sidebar on` or `/jev-sidebar off` switches it for the current session only, overriding the option; `/jev-sidebar` alone shows the current state. Turning it off hides the section and stops sending results; turning it on again shows the results kept so far plus new ones. Each session starts from the option again. It is display only: the server part sends each result's verdict, target, result ID and lines to the TUI part over the plugin's RPC channel, and nothing from it enters a model request. While it is off for a session, no result events are sent for that session and its sidebar is unchanged. `jev_context` reads are not listed. Results are kept in memory and start empty when the TUI restarts.

### Files written to the project

- `.opencode/jev/context/`: the immutable archive of owner prompts and approved requirements/plans (`jev_context`).
- `.opencode/jev/local/`: plan artifacts for `jev_plan_review`. Writes here are treated as session artifacts, not project changes.

Add `.opencode/jev/` to `.gitignore` if you don't want to commit them.

## Differences from upstream

- **No strict autonomy supervisor.** Upstream's optional Linux supervisor (`autonomy/`) drives an OMP RPC child process and is not ported. The controller keeps its runtime seam, so the strict-mode tests still run against a fake runtime.
- **Owner notices show in the TUI.** `/jev-status` and `/jev` replies open a dialog in the TUI at once, through the plugin's TUI part and its `jevstice` RPC `notice` event. Jev warnings and `/jev-sidebar` replies show as a toast. No notice makes a model request. With the next model step, each of them except the `/jev-sidebar` replies also leaves one line in the transcript, such as `Jev · Status`; the full text is in that message's `metadata.fullText`. Clients other than the TUI only show that line. Notices are always removed from model requests.
- **Background commands instead of OMP jobs.** The output of a `shell` command in the background becomes evidence when the command ends. If the command was moved there while it was running, for example because it took too long, acceptance waits for it. If the agent started it there itself (`background: true`), such as a dev server, nothing waits for it. The OMP `wait` tool has no OpenCode equivalent.
- **No custom tool rows.** OpenCode has no API for drawing a tool's row, so a Jev call shows as an ordinary tool call. Instead, each result's text starts with a verdict line (`Jev · Plan review · detail · Inconclusive · result-13`), which replaces the `Decision:` and `Jev result:` trailer lines, so results stay about the same length. `metadata.title` carries the same line. Background checks (automatic triage, acceptance and action checks) have no tool row at all; with `"sidebar": true` they appear in the sidebar marked `(auto)`.
- **No `@judge` role.** Upstream 2.5.0 picks the judge model from the host's `judge` role (`ctx.models.resolve("@judge")`). OpenCode has no such role; use the `judge` option.
- **No `git-rev://` citations.** Upstream cites a native `read` with `rev`. OpenCode's `read` has no `rev` argument, so the vendored code is inert and the guidance doesn't mention it.
- **Subagent tools in Code Mode.** With `"codemode": true` the Jev tools live in the Code Mode catalog, which the context hook can't edit, so a subagent can still see them there.
- Jev's own tool calls are never counted as workspace effects. Upstream counted direct `jev_fact_check`, `jev_issue` and `jev_todo` calls as consequential.

## Development

```sh
bun install
bun test           # unit, controller, Gherkin scenarios and the OpenCode bridge; no network
bun run typecheck
```

`src/opencode.ts` (bridge), `src/worktree.ts` (whether files changed), `src/schema.ts` (JSON Schema builder), `src/opencodeJudge.ts`, `src/index.ts`, `src/rpc.ts`, `src/points.ts` (the lines below a result), `src/tui.tsx` and `src/sidebar.ts` (TUI part) are new. `src/presentation.ts` also gains the plain verdict line used by the bridge. Everything else under `src/` is vendored from upstream Jevstice 2.5.0 (commit `e435f84`) with small edits: paths, guidance text, read-only OpenCode tool names and the name rule for unknown tools (`src/gates.ts`), the `workspace_change`, `web_fetch` and `session_revert` events and calls that changed no file (`src/controller.ts`), sources cited by another path or read in parts (`src/sources.ts`), citations split between equivalent items (`src/activities.ts`), a prompt that an instance gets again (`src/context.ts`), `node:fs` instead of `Bun.file`, and a session-bound `sendMessage`.

## License

MIT. See [LICENSE](LICENSE). The upstream copyright is retained.
