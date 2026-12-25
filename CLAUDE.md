# CLAUDE.md

Guidance for Claude Code (and any AI agent) working in this repository.

## What Ployd is

Ployd is a **local orchestrator hub for coding-agent tasks**. You queue prompts
against your own git repositories on a Kanban board, dispatch them, and watch each
agent session stream live — tool calls, subagents, cost, and the final diff — from one
place. Each task picks its backend: **Claude Code** (the default), **OpenAI Codex**
or **xAI Grok** (see "Agent backends"). It runs entirely on the user's machine and
drives their existing **subscription** login (never an API key).

The whole point is to let a developer run **many agent sessions in parallel** and
review the results calmly, instead of babysitting one terminal at a time.

Ship changes that keep it: **local-first, dependency-light, and obviously safe.**

## Repository map

The Node-side code (`server/**`, `electron/**`, `tests/**`) is **TypeScript**,
compiled by `tsc` to `dist/` and run in dev with [`tsx`](https://tsx.is) (no
pre-compile step in dev). `public/**` stays vanilla browser JavaScript, served
static with **no build step** (see Conventions).

| Path | Role |
|---|---|
| `server/index.ts` | Express REST API + static UI host. Binds `127.0.0.1` only. |
| `server/runner.ts` | Spawns/kills an agent CLI and streams its output. Provider-agnostic: it drives an `AgentAdapter` and reacts to normalized events (see "Agent backends"). With `Settings.detachedRuns` on, dispatch and Code Review runs are spawned **detached** and tailed from files, and `reattachAll()` picks them back up on boot (see "Detached runs"). |
| `server/detached.ts` | The on-disk side of a detached run: its record under `PLOYD_DATA_DIR/runs/`, pid + start-time liveness, process-group kill, and offset tailing of its output file. Parses nothing itself. |
| `server/agents/types.ts` | The `AgentAdapter` interface + `NormalizedEvent`/`NormalizedResult`/`PromptDelivery` — the seam that lets a task run on `claude`, `codex` or `grok`. |
| `server/agents/claude.ts` | `ClaudeAdapter`: the `claude` CLI backend (bin, subscription env stripping, `buildArgs`/`groomArgs`, permission-bridge wiring, `stream-json` `parseLine`). A verbatim lift of the old inline runner behavior. |
| `server/agents/codex.ts` | `CodexAdapter`: the OpenAI Codex CLI backend (`codex exec --json`, stdin prompt, sandbox/approval mapping, `OPENAI_API_KEY` stripping, JSONL `parseLine`). |
| `server/agents/grok.ts` | `GrokAdapter`: the xAI Grok CLI backend (`grok --output-format streaming-json`, **temp-file prompt**, permission-mode mapping, `--allow` rules, `XAI_API_KEY` stripping, NDJSON `parseLine`). |
| `server/agents/env.ts` | Shared nested-session env scrubbing every adapter builds on. |
| `server/spawnCompat.ts` | `spawnCompat`: a `child_process.spawn` drop-in that also launches `.cmd`/`.bat` shims on Windows (npm-installed CLIs and editor launchers) by routing through a correctly-escaped `cmd.exe /d /s /c` — used everywhere a binary is launched by bare name instead of the raw `spawn`. |
| `server/store.ts` | JSON persistence (`db.json`) + append-only per-task NDJSON logs. |
| `server/tasks.ts` | Task lifecycle service (`createTask`/`dispatchTask` + capacity gate) shared by the REST API and the MCP server, so both queue/run tasks identically. |
| `server/mcp.ts` | **Board MCP server** (see "MCP server" below). Streamable-HTTP MCP endpoint mounted on the Express app at `POST /mcp` so outside MCP clients can drive the board while Ployd runs. |
| `server/git.ts` | Worktree lifecycle (`git worktree add/remove`). |
| `server/worktrees.ts` | Worktree workspaces: worktrees created from Ployd that cards run in (shared) or stack branches on (stacked). Create/remove, Sync, Restack, the workspace PR, the checkout every dispatch prepares, and which branch a card's PR targets (see "Worktree workspaces"). |
| `server/terminal.ts` | In-app shell sessions: a pty per session (a python3 relay, no native module), their status, the resize channel, and the saved list that restores them after a restart (see "Terminal sessions"). |
| `server/programStatus.ts` | OSC 7501 (Program Status Protocol) for terminal sessions: a chunk parser for the reports an agent prints, and the rules that turn them into a session's status. Pure; `terminal.ts` owns the side effects (see "Terminal sessions"). |
| `server/desktop.ts` | Desktop hand-offs for the workspace quick actions: reveal a checkout in the OS file manager, or open it in the user's IDE (see "Workspace quick actions"). |
| `server/scripts.ts` | Reads a checkout's `package.json` scripts and the package manager that runs them, and turns a script *name* into a command line (see "Package scripts"). Runs nothing itself. |
| `server/skills.ts` | Agent skills: finds the `SKILL.md` folders a checkout and the home folder have (`.claude/skills`, `.agents/skills`, `.codex/skills`), and adds the instructions of each skill a prompt names with `/name` to the framed prompt (see "Skills"). Reads files only. |
| `server/voice.ts` | Voice Input plugin: runs whisper.cpp (`whisper-cli`) on a recording the board sends, finds the engine and the models in `PLOYD_DATA_DIR/models`, and downloads a model from a fixed catalog (see "Voice Input"). |
| `server/gitActions.ts` | Quick git actions behind the workspace header's **Git** button: a closed allowlist of ops (fetch / pull `--ff-only` / push / commit-all / stash / stash pop) with fixed argv, the checkout's status (porcelain v2), and a per-checkout lock (see "Quick git actions"). |
| `server/sessionAgents.ts` | The user's own terminal-session agents (`Settings.sessionAgents`): sanitizing the list, the id → command lookup, and the PATH check behind the picker's "not found" mark (see "Terminal sessions"). Runs nothing itself. |
| `server/resources.ts` | Opt-in resource monitor: samples the OS process table and reports what the app and each live agent session cost this machine (see "Resource monitor"). |
| `server/github.ts` | `gh` CLI integration: read-only lookup of a task's pull request, its merge-safety check, the merge itself, and the `mergeable/<n>` grade label. |
| `server/reviewer.ts` | Meta-prompt + verdict parser for the **Code Review** stage (see "Code Review" below). |
| `server/reviewSettings.ts` | The Code Review stage's settings (`Settings.codeReview`): defaults, validation, whether a run is reviewed, and which backend and model reviews it. Pure; imports no store. |
| `server/githubReview.ts` | GitHub plugin: a PR's conversation (review threads via `gh api graphql`, conversation comments and review bodies via `gh pr view`), the unresolved-thread count, and the reply / resolve / unresolve / comment / label writes; also the repo's PR list, its checks and labels, and its task-linking by branch. Pure parsers, the validators and the agent prompts live here too. Takes `(cwd, prNumber)`, never a task, so a PR with no card reuses it (see "GitHub plugin: PR conversations"). |
| `server/pr-threads.ts` | GitHub plugin: the in-memory unresolved-thread count per Validation task, fed by `pr-refresh.ts`'s sweep and broadcast as `pr-threads` on change. |
| `server/pr-refresh.ts` | Background sweep that keeps validation-column tasks' PR status current (broadcasts a `pr` bus event on change) so a PR merged/closed outside Ployd shows up without opening the task. |
| `server/bus.ts` | Server-Sent Events fan-out for the live board + timeline. |
| `server/addons.ts` | Catalog of opt-in task behaviors (see "Add-ons" below). |
| `server/personas.ts` | Catalog of expert-persona role preambles. |
| `server/repoSettings.ts` | Per-workspace (per-repo) defaults: sanitizing them, reading a repo's, and resolving its branch-name template (see "Workspace settings"). |
| `server/permissions.ts` | In-memory registry of pending tool-approval prompts (see "Interactive permissions"). |
| `server/permission-mcp.js` | **Stays plain JS.** Standalone MCP stdio bridge `claude` spawns to ask before running a tool — kept JS so it runs without a TS loader in both dev and the packaged app. `tsc` copies it into `dist/` untouched (`allowJs`). |
| `server/groomer.ts` | Meta-prompt + result parser for "Brief an Idea" (see "Grooming" below). |
| `server/linear.ts` | Linear plugin: reads issues over Linear's GraphQL API and turns one into a grooming brief (see "Linear import"). |
| `server/autoStart.ts` | Starts the tasks of a "Groom & work" import (`task.autoStart`) as slots free up (see "Linear import"). |
| `server/orchestrator.ts` | Meta-prompt + turn-status parser for the orchestrator (see "Goal Orchestration"). |
| `server/orchestrator-engine.ts` | Orchestrator engine: watches the bus and resumes a waiting orchestrator session when its worker tasks land. |
| `server/sessionNotify.ts` | Session notices: when a task an interactive agent created from a terminal session lands, types one sanitized `[ployd] task …` line into that session (see "Terminal sessions"). Owns the line, its sanitizer, the per-session queue and the delivery guards. |
| `server/sentinels.ts` | Tolerant extraction of the sentinel-delimited JSON `groomer.ts`, `orchestrator.ts` and `reviewer.ts` end a turn with. |
| `server/types.ts` | Shared interfaces (`Task`, `Repo`, `Db`, `Decision`, …). Typing only. |
| `server/paths.ts` | Resolves the app root (`public/`, `assets/`, `build/`) from source or `dist/`. |
| `docs/BRAND.md` | Brand direction (lime `#91EF5B` on `#101119`, the converging-paths symbol, the drawn lowercase wordmark) and which vector master each raster comes from. `build/make-icons.sh` regenerates every PNG/ICNS and `docs/hero.png`. |
| `electron/main.ts` | macOS tray/menu-bar app shell; boots the server on a local port. |
| `electron/preload.ts` | Minimal, safe `contextBridge` (folder picker, base URL). |
| `electron/legacy.ts` | One-time migration from the app's old name, Sr. Popo (`com.pauloperego.srpopo`): adopts its userData folder and worktrees on first launch, then trashes the old app and its caches. |
| `public/` | Dependency-free vanilla-JS Kanban UI. No build step — native ES modules (see "The UI module layout"). |
| `public/app.js` | UI **entry only**: imports the feature modules, calls each one's `init()` in a fixed order, then `boot()`. Don't grow it — new behavior belongs in a feature module. |
| `public/core/` | What every feature needs: `state.js` (the shared board state, `$`, `icon`, column constants) and `api.js` (`api()`, `toast()`, `esc()`, `lookup()`). Imports nothing from `features/` — it is the bottom of the graph. |
| `public/core/markdown.js` | GitHub-flavored Markdown to safe HTML for remote text (PR bodies and comments). Pure, so the tests load it directly. |
| `public/features/` | One module per feature (`board.js`, `task-modal.js`, `drawer.js`, `pr.js`, `autonomous.js`, …). A feature change should touch one file here. |
| `public/features/git-actions.js` | The workspace header's Git button: its uncommitted-files badge, the anchored menu (commit box, Pull, Push, Fetch, Stash, Pop stash) and the ⌘K "Git: …" commands. |
| `public/features/voice.js` | Voice Input plugin: the mic button on the task composers (records, encodes a 16 kHz WAV, inserts the transcript at the caret) and the plugin's Settings card. |
| `public/features/pr-panel.js` | GitHub plugin: the pull request panel docked right of the work area (`#pr-panel`): the PR list, its filter controls, and one PR's conversation (see "The pull request panel"). |
| `public/features/pr-filters.js` | GitHub plugin: what the panel's filters and sorts mean. Pure functions with no DOM and no imports, so the tests load it directly. |
| `public/features/pr-review.js` | GitHub plugin: the conversation panel (PR facts, labels, checks, threads, comments, Reply / Resolve / Fix with agent / Create card, the Comment composer) as `createPanel`, the drawer's "Pull request" section, plus the unresolved-thread counts the card chip, list row and sidebar read. |
| `public/features/code-review-settings.js` | Settings → Code Review, and hiding the per-task Code Review chips when the setting makes them moot. |
| `public/features/skills.js` | The `/` menu in the task composers (New Task, Home, both follow-up boxes): lists the checkout's skills at the caret and types `/name ` into the prompt. |
| `public/features/home.js` | The Super View's front door: the centered New-Task composer and the recent-tasks list (see "Home: the Super View's composer"). The workspace grid below them stays in `workspaces.js`. |
| `public/features/worktrees.js` | The board's checkout scope: the header's switcher (repo root or a worktree), the worktree bar (branch, PR, Sync / Restack / Open PR / Remove), the New Worktree dialog, and "New stacked task". |
| `public/features/list-view.js` | The board's list view: the same cards as one table grouped by column, sortable, with collapsible groups. Shares `#board` with the Kanban; which one shows is a per-device preference (see "Board and list views"). |
| `public/features/sidebar-sort.js` | Reordering in the project sidebar: drag, or Alt+↑/↓, moves a row among its siblings only. Knows the `data-sort` markup contract, not what the rows are; `sidebar.js` saves the result. |
| `public/features/tabs.js` | The work area's tab strip in the sidebar layout — one tab per open project board and per shell session, plus the pinned Super View tab. Owns `#workarea`'s pane visibility (`applyPanes`), so `renderView()` and `focusSession()` both defer to it. No-op in the classic layout (see "The tabbed work area"). |
| `public/icons.js` | Inline-SVG icon set (Lucide) + a tiny renderer/hydrator. Loaded as a **classic script before the module graph**, so it publishes `window.ploydIcons` rather than exporting. The only source of UI glyphs — no emojis. |
| `tests/smoke.test.ts` | `node:test` smoke suite, run via `tsx`. |
| `tsconfig.json` | `tsc` config: CommonJS output → `dist/`, `strict`, `rootDir: "."`. |
| `dist/` | Compiled JS (gitignored). What Electron + electron-builder load. |

## Commands

```bash
npm start          # build (tsc) then launch the Electron desktop app (dev, fixed port 7777)
npm run server     # plain web server only, via tsx — http://localhost:7777
npm run server:dev # server with tsx watch reload
npm run build      # tsc → compile server/ + electron/ to dist/
npm run typecheck  # tsc --noEmit (type-check only, no output)
npm run lint       # ESLint (flat config, eslint.config.js — TS + public/ JS)
npm test           # node:test smoke suite, run through tsx
npm run pack       # build, then unpacked app (quick local check)
npm run dist:mac   # build, then signed-less macOS .dmg/.zip → release/
npm run dist:win   # build, then Windows installer → release/
```

Always run `npm run typecheck && npm run lint && npm test` before proposing a
change is done. `npm run server` / `npm test` run the TypeScript directly with
`tsx` (no build needed); the Electron and `dist:*`/`pack` scripts compile to
`dist/` first.

## The task lifecycle (the product's core "workflow")

A task moves through fixed board columns. Preserve these names and semantics — the
UI, the API, and `runner.ts` all agree on them:

`backlog` → `ready` → **`running`** → **`code_review`** → `validation` → `done`, with
`failed` as a side state. (Grooming cards are a separate entity with their own
lifecycle — see "Grooming" below — and live in their own locked, leftmost column.)

- **backlog / ready** — configured but not dispatched.
- **running** — a live `claude -p --output-format stream-json` process. Set only by
  `runner.dispatch`, never via `PATCH /api/tasks/:id` (the API rejects that on purpose).
- **code_review** — a **fresh, read-only reviewer session** grading the branch (see
  "Code Review" below). Like `running` it is a live child process and is therefore
  **runner-owned**: set only by `runner.codeReview`, never via `PATCH` (which rejects
  it and points at `POST /api/tasks/:id/code-review`).
- **validation** — the human validates and accepts the work: the diff, the log, and
  the code-review grade. This is the old `review` column, renamed; `store.ts` migrates
  a legacy `'review'` status to `'validation'` on load.
- **failed** — non-zero exit or `is_error` result; shown in Validation with a red badge.
- **done** — accepted by the user.

Dispatch runs the prompt fresh; a follow-up with an existing `sessionId` resumes the
same session (`claude --resume`). A worktree is materialized lazily on first dispatch
when `useWorktree` is set.

`task.branch` is the key for every PR lookup (`gh pr list --head <branch>`). The
server sets it when it creates the worktree. When a dispatch run ends,
`runner.trackCheckoutBranch` reads the branch of the checkout again. A run without a
worktree often pushes a branch of its own and opens its PR from it. The pure function
`branchToTrack` holds the rule. It never adopts a detached HEAD, `main`, `master`, the
default branch of the remote, or the base branch of the task. The reason is that
`--head main` can match an unrelated PR.

With `Settings.detachedRuns` on, a `running` or `code_review` card can outlive the
server: on boot it is reattached to its still-live process, or settled from the output
the run left behind (see "Detached runs"). Either way the status is still set only by
the runner.

## Detached runs: task runs that survive a server restart

Opt-in (`Settings.detachedRuns`, default **off**, a strict boolean in
`PATCH /api/settings`, toggle in Settings → General → Performance). Off means
byte-for-byte the old pipe spawn. Spec: `docs/specs/detached-runner.md`.

- **Scope:** `runner.dispatch` and `runner.codeReview` only (they pass `detach` to
  `launch()`). Grooming, orchestration, Ask and memory distillation stay attached. The
  setting is read when a run starts; a run keeps the mode it started in.
- **Spawn:** `launchDetached` starts the CLI with `detached: true` (its own process
  group). Stdin is a prompt file, stdout/stderr are files in
  `PLOYD_DATA_DIR/runs/<taskId>-<n>/` — never pipes, so a dead server can't SIGPIPE it.
  `run.json` there records pid, process start time (`ps -o lstart=`), paths, read
  offsets, temp files (Grok's prompt file), the review's implementing session id, and
  `stopped`.
- **Watching:** the file is polled (250 ms) and every complete line goes through the
  same `streamInto` handlers the pipe path uses, so the log, ledger and SSE are
  identical. The offset is written after each batch, and db.json is flushed first when
  a line changed the task, so nothing is parsed twice and the offset is never ahead of
  the task.
- **Outcome:** decided from the stream (a result event) plus a recorded stop — never a
  signal or exit code, because after a restart the server isn't the parent and can't
  read one. Both paths of a detached run agree. A detached run killed by a signal
  nobody sent through Ployd is therefore `failed`, not "stopped by user".
- **Boot:** `reattachAll()` runs in `index.start()` *before* listening. It replays the
  already-handled lines for state only (open subagents, a result already seen), then
  either reattaches (pid alive **and** start time matches) or finishes the run from
  the rest of the file. It runs whatever the setting says now — a record describes a
  real detached process.
- **Stop / quit:** `stop` signals the process **group** (`kill(-pid)`), before and
  after a restart. `runner.shutdown()` (Electron `before-quit`, dev-server SIGINT)
  leaves detached runs alone when the setting is on, and is `stopAll()` otherwise.
- **Windows:** no process groups to signal, so runs stay attached there even with the
  setting on (the settings checkbox is disabled with a note).
- The record folder is removed only after the task's final state is flushed to
  db.json, so a crash mid-finish just finishes it again on the next boot.

## Code Review: grading the branch before a human looks at it

By default the stage is **opt-in per task**: `task.autoCodeReview` (a checkbox in New Task, off
by default, editable via `PATCH`) is what lets a finished run flow on into
`code_review`. A task without it goes straight to `validation` — the stage costs one
extra short read-only session, so nothing pays for it unasked. `Settings.codeReview.trigger` can also turn it off or on for every task (see
"Configuring the stage" below). Autonomous Mode forces
the flag on for the tasks it dispatches (`dispatchOne`), since it can only merge graded
work.

When it is on, a successful run parks the task in `validation` and then, **if the task
has an open pull request**, flows into `code_review` (`runner.maybeCodeReview`, called
next to `maybeDistill` in `dispatch`'s success branch). Every guard failing — the flag
off, no branch, no open PR, the parallel-session cap already reached — just leaves the
task in `validation`, with a `proc` log line when there was something to explain.
Nothing is ever retried. The manual route below ignores the flag: an explicit request
always reviews.

- **The run** (`runner.codeReview`) streams into the **same task card**: same NDJSON
  log, one more `runCount`, cost through `usage.applyResult`. It is a *different*
  session though, so it passes `trackSession: false` to `launch()` — `task.sessionId`
  must keep pointing at the implementing session or follow-ups and Autonomous Mode's
  review pass would resume the reviewer instead.
- **The prompt + parser** live in `server/reviewer.ts` (the single source of truth,
  like `groomer.ts` is for grooming): a fresh independent reviewer, read-only on the
  code, that reads the full diff plus surrounding code, posts **one** PR comment (or hands
  it back, see below), and closes its turn with `{ grade, summary, blockers, commentUrl }`
  between the `@@PLOYD_REVIEW_*@@` sentinels. `reviewArgs` in
  `server/agents/claude.ts` allows only the research tools plus `git status` and
  `gh pr view/diff/comment` — never `Write`/`Edit`, never `--resume`, never the
  permission bridge, so anything else is auto-denied by the headless run.
- **The grade** is `1..5`: **1** must not be merged, **2** still not mergeable but
  better than 1, **3** mergeable with reservations, **4** mergeable with only nits,
  **5** good to go. It is recorded in two places — `task.codeReview` (rendered as a
  chip on the card and a verdict block in the drawer) and a `mergeable/<n>` **PR
  label** written by the *server* (`github.setMergeableLabel`, which creates the label
  if missing and removes the other four grades). The agent writes the comment, the
  server owns the label; the reviewer is deliberately not given `gh pr edit`/`gh label`.
- **However it ends** — verdict, unparsable output, failure, or a user stop — the card
  lands in `validation`, never `failed`: the implementation succeeded and the human
  still has to validate it. A review run never triggers another review.
- **Any** dispatch (fresh or a resume — follow-up, review pass, conflict fix) clears
  `task.codeReview`: the verdict describes a diff the run is about to change. It comes
  back on the next code review. A code-review run doesn't go through `dispatch`, so it
  never clears its own verdict.

**Configuring the stage.** `Settings.codeReview` (Settings → Code Review) is app-wide.
`server/reviewSettings.ts` owns it: `PATCH /api/settings { codeReview }` merges a
partial object and answers `400` for an invalid value. The defaults are the stage as it
was before it was configurable, down to the exact prompt.

- `trigger`: `task` (default, the per-task flag decides), `always`, or `off`. Off also
  refuses the manual route (`409`) and hides the empty column. **Off never loosens a
  merge:** Autonomous Mode settles an ungraded task with
  `left-in-validation:code-review-off`.
- `agent` + `model`: the reviewer's backend, or `task` for the one that implemented the
  task. `model: 'task'` carries the task's model over only when the backend is the same.
  Changing `agent` resets the model. The run's tokens go to the reviewer's model, and
  `task.resolvedModel` keeps naming the implementing one.
- `strategy` (`quick` | `standard` | `deep`, `STRATEGY_STEPS` in `reviewer.ts`) and
  `instructions` (at most 4,000 characters) only change the prompt.
- `postComment` / `labelPr`: what is written on the PR. With `postComment` off, Claude
  is not given `gh pr comment` at all.

**Who posts the comment.** Claude can be allowed single `gh` commands, so it posts its
own. Codex and Grok review in a read-only sandbox, which has no network
(`AgentAdapter.reviewerHasGh` is false): they read the change with local git, return the
review between `@@PLOYD_COMMENT_*@@` markers, and `runner.postReviewComment` posts it.
Don't give them the network instead: on Codex that means a sandbox that can write.
Their result event carries no text, so the runner joins `NormalizedEvent.message`.

A reviewer CLI that can't be started leaves the card in `validation`, like any other
review that ends without a verdict.

**Starting one by hand.** `POST /api/tasks/:id/code-review` is the manual equivalent
(the board's `Code Review` action, and dropping a card on the Code Review column):
`404` unknown task, `409` while a run is live or the stage is off, `409 Code Review needs an open pull
request`, `409` at the parallel-session cap. There is no way to fake the status —
`PATCH /api/tasks/:id` accepts only `backlog | ready | validation | done | failed`.

**Autonomous Mode gates its merge on the grade.** Settings > `minMergeGrade`
(`DEFAULT_SETTINGS`, default **4**, validated as an integer 1..5 in
`PATCH /api/settings`) is the lowest grade the engine will merge. In `mergeFlow`, before
the PR check: an ungraded task is sent through `deps.codeReview` once and revisited when
it lands back in `validation`; a task graded below the minimum is never merged — it is
settled with the reason `left-in-validation:grade-<n>` and left for the human. The
engine also treats `code_review` exactly like `running` in `onBus` (still in flight), so
it never drops ownership of a task while the reviewer holds the card.

## Agent backends (Claude, Codex & Grok)

A task carries `task.agent` (`'claude'` — the default — `'codex'` or `'grok'`).
`runner.ts` is provider-agnostic: it picks an **`AgentAdapter`** (`server/agents/*`)
by `task.agent` and reacts only to `NormalizedEvent`s the adapter's `parseLine`
produces. The adapter owns everything provider-specific — the binary, the
subscription-only env stripping, `buildArgs`/`groomArgs`, how the prompt is
delivered, and the JSONL normalizer. Adding a backend means adding an adapter; the
runner doesn't change. Every backend keeps Ployd's ergonomics: local-only,
**subscription login (never an API key)**, streamed to the board, no new runtime
dependency.

- **`ClaudeAdapter`** — `claude -p --output-format stream-json`. Strips
  `ANTHROPIC_API_KEY`; owns the interactive permission bridge
  (`--permission-prompt-tool`, see "Interactive permissions"). Behavior is a
  verbatim lift of the old inline runner code, so Claude runs are unchanged.
- **`CodexAdapter`** — `codex exec --json` (subscription auth is `codex login`).
  Strips `OPENAI_API_KEY`. Prompt is delivered on **stdin** (trailing `-`);
  resume maps onto `codex exec resume <sessionId>`. `permissionMode` maps onto a
  Codex **sandbox** (`--sandbox read-only|workspace-write|danger-full-access` +
  `--ask-for-approval never`), since Codex has no per-tool approval hook — the
  board's Allow/Deny prompt UI is hidden for Codex tasks (safety is the sandbox).
  Grooming always runs on Claude. Codex subscription runs report **tokens, not a
  dollar cost**, so the usage ledger records tokens with `costUsd: 0` and the UI
  shows "—" for cost rather than a misleading $0.
- **`GrokAdapter`** — `grok --output-format streaming-json` (subscription auth is
  `grok login`). Strips `XAI_API_KEY`. Three things make it the odd one out:
  - **The prompt is not on stdin.** Grok's headless mode ignores piped stdin (it
    falls through to the TUI and dies with "Device not configured"), so the adapter
    implements the optional `AgentAdapter.promptArgs` hook: it writes the prompt to
    a **0600 temp file** outside the repo and returns `--prompt-file <path>` plus a
    `cleanup` the runner calls when the child exits. `--prompt-file` rather than an
    inline `-p` on purpose — a framed prompt can exceed the OS argv limit (32 KB for
    a whole Windows command line), which would break the biggest tasks. This is the
    only reason `launch()` knows about prompt delivery at all; every other backend
    takes the default stdin path.
  - **Permission modes map almost 1:1** (Grok takes `acceptEdits` / `plan` /
    `bypassPermissions` verbatim), with one deliberate translation: Ployd's
    `default` means "ask", and a headless run has nobody to ask, so it becomes Grok's
    **`dontAsk`** — which *denies* anything outside the allow-list instead of waiting
    on a prompt that can never be shown. That reproduces `claude -p`'s auto-deny.
    `plan` additionally gets `--sandbox read-only`; a **resume never re-passes
    `--sandbox`**, because Grok pins a session's profile at creation and refuses a
    resume that passes a different one. Like Codex there is no per-tool approval
    hook, so the board's Allow/Deny prompt UI is hidden for Grok tasks.
  - `--allow` takes **one rule per flag** but understands the same `Tool(pattern)`
    syntax Claude does (`--allowedTools` is a documented compat alias), so the task's
    merged allow-list — user patterns + package-manager defaults + add-on tools —
    carries over verbatim via `claude.effectiveAllowedTools`.
  Its streaming JSON has **no tool-call events** (only `text`/`thought` deltas, `end`,
  `error`), so a Grok run has no subagent tracking and its timeline is the response
  text; the board folds consecutive deltas into one block. The **session id arrives on
  `end`**, i.e. at the end of the run, so a run that dies earlier can't be resumed.
  Its spend fields already use the exact names `server/usage.ts` reads, so the `end`
  event goes to the ledger untouched — but a subscription run usually reports **no
  dollar cost** (Grok stamps cost for API-key traffic), and an absent cost means
  "unreported", never free, so the UI shows "—" plus tokens whenever `costUsd` is 0.

The Codex JSONL schema (`thread.started` → session id, `item.completed`,
`turn.completed`/`turn.failed`) was verified against a live `codex exec --json`
run — see the header comment in `server/agents/codex.ts` for the captured shapes.
Grok's flags, its headless-vs-TUI stdin behavior and its `error` event were verified
against a live `grok 0.2.114`; its **success-path `end` event is the documented
shape, not a captured one** (the machine it was written on wasn't signed in to Grok)
— `server/agents/grok.ts`'s header says exactly which is which. If you change that
parsing, re-verify against a signed-in run.

## Non-negotiable invariants

Breaking any of these is a security or trust regression — call it out loudly if a task
would require it.

1. **The localhost boundary is two things, and it needs both.** The API can start a
   shell (`POST /api/terminal/:tid/input`) and spawn agents with the user's git and
   `gh` credentials, with no user accounts behind it — so what is allowed to reach it
   *is* the security model.
   - **Bind `127.0.0.1` by default** (`bindHost`). The one exception is the opt-in
     **Remote Access (LAN)** setting, which binds `0.0.0.0` and is then *always*
     gated by the shared-token middleware (`authorizeRemote`). Never widen the bind
     without that gate, and never trust a forwardable header (`X-Forwarded-For`, and
     so on) to decide who is local — `isLocalRequest` reads the raw socket address on
     purpose.
   - **Validate the `Host` header** (`isHostAllowed`) in front of everything else.
     Binding loopback keeps other *machines* out but not other *websites*: under DNS
     rebinding a page on `evil.com` re-resolves to `127.0.0.1`, so the browser hits
     our socket while the request stays same-origin — no CORS, no preflight, and the
     socket address says localhost. The Host header is the only thing that separates
     a real local client from a rebound one. Allowlist the hosts we actually serve
     (loopback always; the LAN addresses only while remote access is on).

   Both halves are covered by tests named for this invariant; if you change the
   middleware order or the bind, keep them passing rather than adjusting them.
2. **Never use an API key.** Each backend's adapter strips its provider key from every
   spawned task — `ANTHROPIC_API_KEY` for Claude, `OPENAI_API_KEY` for Codex,
   `XAI_API_KEY` for Grok — so runs always use the subscription login (`claude` /
   `codex login` / `grok login`). Keep them stripped.
3. **Strip nested-session env** (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`) so Ployd can
   itself be launched from Claude Code without confusing the child. Shared by every
   backend (`server/agents/env.ts`).
4. **Data stays local and per-user.** `PLOYD_DATA_DIR` (Electron `userData`) holds
   `db.json` + `logs/`. Don't send task content anywhere off-machine.
5. **Renderer stays sandboxed.** `contextIsolation: true`, `nodeIntegration: false`.
   The UI talks to the server over HTTP; the preload bridge stays minimal.

## Conventions

- **TypeScript, CommonJS output** for all Node-side code (`server/**`,
  `electron/**`, `tests/**`), Node 18+. `tsconfig.json` emits `module: commonjs`
  so `require`/`module.exports` still resolve exactly as before — `dist/` must
  stay loadable the same way today's JS is. Write ESM `import`/`export` in the
  `.ts` sources; keep `strict` on and type things properly. Dev/test run via
  `tsx` (no pre-compile); `tsc` builds `dist/` for Electron and packaging.
  Exception: `server/permission-mcp.js` stays plain JS (it's spawned as a
  standalone Node process and must run without a TS loader).
- **`public/**` stays vanilla browser JS with no build step** — no bundler, no
  framework, served static. That invariant is unchanged by the TS migration, and
  unchanged by the ES-module split: the browser resolves the imports itself.
- **Keep runtime dependencies minimal.** `express` is the only entry in
  `dependencies`. Everything TypeScript-related (`typescript`, `tsx`,
  `typescript-eslint`, `@types/*`) is a **devDependency** — nothing new ships at
  runtime. Don't add a frontend framework.
- 2-space indent, single quotes, semicolons — match the existing files and ESLint.
- **No emojis in the UI — use icons.** Glyphs come from `public/icons.js`, a small
  inline-SVG set of [Lucide](https://lucide.dev) icons (the same open source set
  shadcn/ui uses; ISC-licensed, inlined so there's no icon font, network fetch, or
  build step). They inherit `currentColor`, so they theme for free. In static HTML
  drop a placeholder — `<span class="i" data-icon="play"></span>` — that
  `hydrate()` fills on load; in dynamic markup call `ploydIcons.svg('play')`
  inside the template string (its output is trusted markup — never pass it through
  `esc()`). Need a new glyph? Add one entry to the `ICONS` map in `icons.js`. Emojis
  are still acceptable where SVG can't reach — e.g. OS notification text — but avoid
  them there too when a plain phrase reads just as well.
- Persist state through `store.save()` and broadcast changes via `bus.broadcast()` so
  every connected board updates live. New task fields go in the object built in
  `POST /api/tasks` (and, if user-editable, the `allowed` list in `PATCH`).
- Prefer small, single-purpose modules in `server/`; keep the API thin.

## The UI module layout (why `public/` is many small files)

The board used to be one 6,300-line `app.js`. It was the single worst file in the
repo to work in: **65% of all commits touched it**, and because a feature's markup
lived in `index.html` and its styling in `styles.css`, **58% of commits touched two
or more of those three files**. Every parallel change collided.

It is now **native ES modules** — still no bundler, no build step, no runtime
dependency. `index.html` loads the entry with `<script type="module" src="app.js">`,
and the browser resolves the graph.

- **`core/state.js`** — the shared `state` object, `$`, `icon`, the column
  constants, and the small predicates over them (`isLive`, `pendingPermissions`).
  It imports nothing from `features/`; keep it that way.
- **`core/api.js`** — `api()`, `toast()`, `esc()`, `lookup()`.
- **`features/<name>.js`** — one feature each. A feature module owns its rendering,
  its event wiring, and its modal.
- **`app.js`** — wiring only. It imports each feature's `init` and calls them.

**The `init()` contract.** A module's load-time side effects (the
`addEventListener` wiring) must live inside an exported `init()`, never at module
top level. Module evaluation order follows the import graph, which changes as
imports change; the `init()` call order in `app.js` is explicit and stable, and
some of those handlers are order-sensitive (several `document`-level `click` and
`keydown` listeners). **Keep the `init()` calls in `app.js` in their current
order** unless you have a specific reason, and add new ones at the position the
feature's wiring should run.

**Working here:** a feature change should touch one file under `features/`. If it
needs a second, that usually means the boundary is wrong — or that the thing you
are adding belongs in `core/`. Note that exports are **read-only bindings**: a
module that needs another module's mutable state changed must call a setter
(see `setSavedAttachments` in `features/task-modal.js`), not assign to the import.

**Import cycles are fine here, and there are several** (`board` ↔ `workspaces`,
`tabs` ↔ `terminal`, `theme` → `workspaces` → `tabs` → `theme`). They work because
no module *calls* an imported function while the graph is still evaluating — every
module's top level is only declarations, and everything else runs from `init()` or
later. Keep it that way: a top-level call into another feature module is what would
turn one of those cycles into a `ReferenceError`.

`styles.css` and `index.html` are **not yet split** — that is the next phase, and
until then a feature's markup and CSS still live in those two shared files.

## Skills: `/name` in a task prompt

A skill is a folder with a `SKILL.md` file. The file has YAML frontmatter
(`name`, `description`) and then markdown instructions. Claude Code, Codex and
other agents use this format, but each CLI looks in its own folders, and some
backends do not look at all.

- **Discovery.** `server/skills.ts` scans `.claude/skills`, `.agents/skills`
  and `.codex/skills` in the checkout, then the same three folders under the
  home folder. A name is listed once. The project copy wins over the user copy,
  and an earlier folder wins over a later one. `GET /api/repos/:id/skills`
  returns the list (name, description, source, root, no absolute paths). The
  checkout goes through `resolveRepoTarget`, like the other checkout routes.
- **The menu.** In a composer, type `/` at the start of a word. The menu
  (`public/features/skills.js`) shows the skills at the caret, and Enter or Tab
  types `/name ` into the prompt. A query that matches no skill closes the
  menu, so a path such as `/usr` does not get in the way.
- **The run.** The task stores only its prompt. At dispatch,
  `framing.framePrompt` (and `frameFollowUp` for a follow-up) finds each
  `/name` token that names a skill, reads its `SKILL.md` from this machine, and
  appends the instructions under a `# Skills` heading with the skill folder.
  Ployd does this for every backend, so a skill behaves the same on Claude,
  Codex and Grok. A prompt with no skill token is framed exactly as before.
- **Limits.** At most 5 skills per prompt, 24,000 characters of instructions
  per skill, and `SKILL.md` files over 512 KB are skipped. A token is a slash at
  the start of the text or after whitespace or a bracket. A slash inside a word
  or followed by another path segment is not a token.

## Add-ons: how to extend task behavior

`server/addons.ts` is the single source of truth for optional per-task behaviors
(e.g. "open a PR at the end", "self-review the diff"). Each entry drives **both** the
UI chip (`GET /api/addons`) and the extra prompt text injected at dispatch. To add
one, append an entry with `{ id, label, short?, hint, icon?, instruction, allow?,
hidden? }` — nothing else changes. The `instruction` is appended to the user's prompt,
so write it as a clear, standalone directive to Claude; `label` doubles as that block's
heading, while `short` + `icon` (a `public/icons.js` glyph) are what the New Task
modal's chip row renders. The optional `allow` array lists the `--allowedTools`
patterns the behavior needs auto-approved (e.g. the "open a PR" add-on allows `gh` and
git commit/push) so the headless run doesn't silently finish without doing the work;
`runner.effectiveAllowedTools` merges these on top of the task's own allow-list and the
safe package-manager defaults (`DEFAULT_ALLOWED_TOOLS`: npm/pnpm/yarn) at dispatch.

`hidden: true` keeps an add-on out of `catalog()` — it stays applicable by id but is
never offered as a checkbox. `code_review` is the one such entry: it isn't a per-task
choice any more, but Autonomous Mode (`REQUIRED_ADDONS`) and the orchestrator's worker
recipe still apply it, so it must keep working.

## Personas (who the agent is)

`server/personas.ts` is the matching catalog for the *start* of the prompt — an expert
role preamble prepended by `framing.framePrompt`. A task either names its personas
(`task.personas`, chosen in the modal's picker) **or** sets `task.autoPersona`, which
swaps `personas.preambleFor` for `personas.autoPreamble()`: the catalog is handed to
the run and it picks its own hat before starting. The two are mutually exclusive — when
`autoPersona` is on, `personas` is kept (so toggling it off restores the selection) but
ignored at dispatch, and the board's card chip shows one or the other, never both.

## Interactive permissions (ask instead of auto-deny)

This whole section is **Claude-only**: `--permission-prompt-tool` is a `claude` CLI
feature, and neither Codex nor Grok exposes an approval hook to bridge (see "Agent
backends"), so their runs are governed by a sandbox / permission mode instead and the
board hides the Allow/Deny UI, the "asks" chip and AUTO MODE for them (one predicate,
`hasPermissionBridge`, in `public/core/api.js`).

A headless `claude -p` run auto-**denies** any tool it isn't told to allow, so a task
can otherwise "finish" without doing the work. `promptPermissions` defaults to `true`
for every task — there's no UI toggle for it, since the only case where you *don't*
want the run to ask is `bypassPermissions` (YOLO), which already skips the prompt on
its own. When set, the run **asks the user** before running an unapproved tool.
Whitelisted tools (task allow-list, add-on `allow`, defaults) still auto-approve; only
the leftovers prompt. Skipped under `bypassPermissions`. Unattended paths that have no
human to answer (autonomous mode's dispatch/review passes, `server/autonomous.ts`)
force it to `false` explicitly.

The wiring:
- **`runner.buildArgs`** adds `--permission-prompt-tool mcp__ployd__approve` and a
  `--mcp-config` that registers **`server/permission-mcp.js`** — a tiny, dependency-free
  MCP **stdio** bridge (newline-delimited JSON-RPC 2.0). It runs as plain Node even
  inside the packaged Electron binary via `ELECTRON_RUN_AS_NODE=1`.
- When `claude` needs approval it calls the bridge's `approve` tool; the bridge POSTs
  `{ tool_name, input }` to `POST /api/tasks/:id/permission` (the server's base URL is
  handed to the runner via `runner.setBaseUrl` on boot) and **blocks** on the response.
- That endpoint registers a pending request in **`server/permissions.ts`**, broadcasts a
  `permission` event, and holds the connection open until the user answers. The board
  renders Allow/Deny; `POST /api/tasks/:id/permissions/:reqId` resolves it. The reply to
  the bridge is the CLI's contract: `{ behavior:'allow', updatedInput? }` or
  `{ behavior:'deny', message }`. Unanswered prompts auto-deny after 30 minutes; a
  stopped/exited run (`runner` exit → `permissions.rejectForTask`) or a dropped bridge
  connection (`res` close) denies any still pending.
- **Through a restart.** A detached run (see "Detached runs") outlives the server, so the
  bridge retries a refused/reset POST with backoff (1 s doubling to 10 s) for up to the
  same 30 minutes, then denies. A retried POST simply re-registers the prompt on the new
  server. Limitation: the bridge only knows the URL it was started with — a server that
  comes back on another port of the ladder is never found. The bridge exits when its
  stdin closes, so it can't linger retrying for a dead run.
- Pending prompts are **process-local and never persisted** — they only make sense while
  the `claude` child is alive. `GET /api/state` annotates each task with its live
  `pendingPermissions` so a reconnecting board rebuilds the prompts.
- **Auto-approve ("AUTO MODE").** While a run is live the user can flip it into
  auto-approve (a drawer toggle, or **Shift+Tab** with the task's drawer focused).
  `POST /api/tasks/:id/auto-approve` calls `permissions.setAutoApprove`: any tool that
  would otherwise prompt is allowed immediately (still logged with `reason:'auto'`), and
  turning it on approves the whole pending backlog at once. Process-local, but **sticky
  per task**: it deliberately survives `rejectForTask` (a stop, or a run ending to await
  another turn), so redispatching or resuming the same task keeps auto-approve on
  instead of re-prompting — it only turns off via an explicit toggle or
  `permissions.forgetTask` (called when a task is archived, to stop the set growing
  forever). Surfaced on `GET /api/state` as `autoApprovePermissions` plus a live
  `permission`/`action:'auto'` broadcast.

Note: `--permission-prompt-tool` is a stable but undocumented CLI flag; the request/reply
shapes here match what the CLI expects. If you change the bridge protocol, re-verify the
handshake against a real run — the smoke suite covers the pieces but not the live CLI.

## Workspace quick actions (terminal / file manager / IDE)

The workspace header carries the "work on this here" escape hatches, all acting on a
**checkout** — the repo root, or one of the live worktrees listed in the Workspace details
modal (each row has the same three buttons):

- **Terminal** — the in-app shell (`server/terminal.ts`), docked at the bottom. The
  header button focuses the live shell already open on that checkout rather than
  stacking up a second one; see "Terminal sessions" for the rest.
- **Reveal** — the OS file manager (`open` / `explorer` / `xdg-open`).
- **Open in IDE** — VS Code or a JetBrains IDE.

**How they're surfaced.** Only **Terminal** is a labeled button in the header; Reveal, Open
in IDE, Project memory and Workspace details live behind the adjacent **"…" overflow menu**
(`#workspace-menu`, a `.quick-menu` like the "New Task ▾" one), where each gets a written
name and a line of what it does. They were once five unlabeled glyphs fused into a segmented
pill, which read as a toggle group and said nothing about what any of them did — don't put
a new workspace action back into the header as a bare icon; add a `.quick-menu-item` to that
menu (and, if it's worth a keystroke, a `paletteCommands()` entry under `state.view.repoId`,
where all five are also reachable from ⌘K).

The last two live in `server/desktop.ts` and are exposed as `POST /api/repos/:id/reveal`
and `POST /api/repos/:id/editor` (plus `GET /api/desktop`, which tells the board what this
OS calls its file manager and which editors are actually installed, so the buttons can be
labeled honestly — "Reveal in Finder", "Open in WebStorm"). All three routes resolve their
target through `resolveRepoTarget`, which accepts only the repo root or a path `git
worktree list` reports — these routes can't be pointed at an arbitrary filesystem location.

Editors are launched **server-side**, never from the renderer, so the actions behave the
same in the Electron app and in a browser tab. `desktop.ts` resolves a launcher by scanning
`PATH` plus JetBrains Toolbox's generated-scripts directory (usually absent from a GUI app's
`PATH`), and falls back to `open -a` on the macOS app bundle — so an IDE installed without a
CLI launcher still opens. When neither exists the route 400s with the message that says how
to install the launcher; the board toasts it verbatim. To support another editor, append one
entry to `EDITORS` — nothing else changes.

The chosen IDE is `Settings > defaultEditor` (Settings → General → External tools). It
starts empty: the first click on **Open in IDE** opens an anchored picker of the detected
editors and remembers the pick as the default, so the button works without a detour through
Settings. `POST /api/repos/:id/editor` returns **409** (not 400) when no editor is
configured — that's the board's signal to open the picker rather than toast an error.

## Appearance: two layouts for the same board

Settings → General → **Appearance** holds the two device-local UI preferences.
Both live in `localStorage`, never in `db.json` — the desktop app and a phone
paired over the LAN each keep their own (and there is no server round-trip to
change one).

- **Theme** — `ployd.theme`: System / Light / Dark, read by an inline `<head>`
  script so the first paint already matches.
- **Color theme** — `ployd.palette`: Ployd (the brand look and the default, no
  attribute — see `docs/BRAND.md`) / Paper (the original warm look) / Graphite /
  Nord / Solarized / Rosé Pine, set as `data-palette` on `<html>`.
  Orthogonal to the theme: each palette has a light and a dark block keyed off
  `data-scheme`, the *resolved* light/dark (the OS preference included) that
  `theme.js` and the `<head>` script keep current. A palette overrides only the
  tokens it changes and falls through to the brand's for the rest; adding one is a
  CSS block pair, an `<option>`, and a `PALETTES` entry.
- **Layout** — `ployd.layout`: `sidebar` (**the default**) is the integrated
  shell — a persistent project rail on the left, and a **tabbed work area** to
  its right; `classic` is the older shape, the Super View grid plus one repo's
  board with a terminal docked at the bottom of the window. Applied by
  `applyLayout()` in `public/features/theme.js`, which sets `body[data-layout]`,
  shows/empties `#sidebar`, re-parents the terminal mount (`syncTerminalHost()`)
  and re-renders; `toggleLayout()` backs the ⌘K "Toggle Layout" command. The key
  is written for **both** values, the default included — clearing it for the
  default would hand a user's choice back to whatever the next release defaults to.

**Every one of these preferences is keyed to the page's origin, so the port has
to be stable.** Theme, layout, the open tabs, the workspace you were on, the
terminal height and the task modal's last-used settings are all `localStorage`
under `http://127.0.0.1:<port>`. The packaged app used to boot on an OS-assigned
free port, which meant a fresh empty origin — and a silently forgotten setup —
on every launch. `startServer()` in `electron/main.ts` walks a fixed ladder
(`PREFERRED_PORTS`, 7777…7782) and takes the first free one instead, falling back
to an OS-assigned port only if the whole ladder is busy. Don't hand `0` back to
`server.start()` as the normal path.

The **project sidebar** (`renderSidebar` and friends in `public/features/sidebar.js`) is
modeled on [herdr](https://herdr.dev/)'s rail: it answers "which agent needs me?"
first, and is not a second board. It used to list every card of every project grouped
by board column, which read as a cramped Kanban you had to scan top to bottom. Under a
**Home** row (the Super View) it now has two sections:

- **Agents** — only the work in motion or waiting on you, across every project, in
  three groups sorted by urgency: **Needs you** (a pending tool approval, a grooming
  or orchestration with questions), **Working** (`running`, `code_review`, a live
  grooming or orchestration, an orchestration waiting on its workers) and **Done**
  (a run that finished in `validation`/`failed`, or a finished grooming/orchestration,
  that you have **not opened yet**). Each row is the title over
  `project · state · agent`. Backlog, Ready, Done-status tasks and anything already
  seen stay on the board only.
- **Projects** — one row per repo: avatar, name, the checked-out branch, and a status
  rolled up from its agents (a Needs-you or Working count pill, else a Done/idle glyph).
  The repo's **terminal sessions** nest under it like tabs under a herdr space, and a
  terminal button on hover starts a new one. Repos whose `origin` remote shares an
  owner (`anplabs/intranet`, `anplabs/platform`) fold under one collapsible
  **organization** heading — a container only, never a workspace, never for a lone
  repo — which shows the group's rolled-up glyph while folded.

**"Seen" is per device** (`localStorage['ployd.sidebarSeen']`, card id → the
`finishedAt` you saw). The drawer calls `markSeen` when it stops showing a card
(closed, or swapped for another), not when it opens, so the row doesn't vanish under
the cursor. A new run stamps a new `finishedAt`, so the card comes back to Done when it
finishes again (a Code Review pass included). The first run on a device seeds the map
with everything already finished, so Done starts empty rather than listing the whole
Validation column; the Done heading's **Clear** marks every finished card seen.

It is still **navigation only**: clicking a row opens the same drawer (switching to
that card's workspace first), right-clicking a task opens the same context menu,
clicking a project enters that workspace. Nothing there can change a task's state —
no dispatch, no moving a card — so the board stays the single place work moves. The
one thing the rail creates is a terminal session, which is not a card. Each Agents
group and each project's session list is capped at `SIDEBAR_MAX_ROWS` (**5**) rows
and expands in place past that.

**Its order is yours.** Drag a project, an organization, a worktree or a terminal
session, or focus the row and press Alt+↑/↓ (`features/sidebar-sort.js`). A row moves
only among its siblings, never into another project or worktree. The order is saved on
the server, so every board shows it: `db.repos` (`POST /api/repos/reorder`),
`Repo.worktrees` (`POST /api/repos/:id/worktrees/reorder`) and the session list in
`terminal.ts` (`POST /api/terminal/reorder`, kept across a restart). The Agents section
and the cards under a worktree are not sortable: urgency and the PR stack order them.
`renderSidebar()` does nothing while a drag is in progress and catches up on `dragend`.

It re-renders off `renderBoard()`, the same choke point the board uses (a no-op in the
classic layout), plus `focusSession()` and `markSeen()`, preserving its scroll
position. Its highlight follows `activeTabKey()`, so the rail and the tab strip agree
on what is in front. The classic layout is untouched by all of it: with
`layout=classic` the rail is hidden *and* emptied.

### The tabbed work area (sidebar layout)

`public/features/tabs.js` owns everything right of the rail (`#workarea`): a tab strip
on top, and below it the workspace header, the filter bar and whichever pane is in
front. A tab is one of three kinds — a pinned, non-closable **`super`** tab (the Super
View), a **`repo`** tab (that project's full board, header and filters included), or a
**`session`** tab (an in-app shell). The rail is where you *find* things; a tab is
where one of them stays open while you go look at another. `state.tabs` + `state.activeTab`
are the open set; `ployd.tabs` in `localStorage` persists it per device, next to the
theme and layout — it never reaches `db.json`.

Three rules keep it honest and cheap:

- **One board element, re-rendered.** A repo tab shows the *same* `#board`, drawn for
  whichever project is in front. Nothing on a board is per-tab state (every card is
  redrawn from `state` on each SSE tick), so materializing one board per tab would
  cost N renders to show one.
- **`state.view` stays the authority for super-vs-board.** Only a session tab owns its
  own selection outright (`activeTabKey()` / `activePane()`); a project tab *is* that
  workspace. So a strip pointing at a repo or session that no longer exists highlights
  nothing rather than showing the wrong pane, and `pruneTabs()` — called from the SSE
  handlers, never from a render — is what actually drops dead tabs and lands you on a
  neighbour.
- **`enterWorkspace`/`exitWorkspace`/`focusSession` are the only ways in.** Every
  surface (rail, ⌘K, header switcher, Super View card, a tab, a hotkey) goes through
  them, and each calls the matching `note*Tab()` before rendering — which is why the
  rail, the strip and the board can't disagree about what's in focus.

`Ctrl+Alt+←/→` walks the strip; ←/→/Home/End move focus within it and Enter/Space
opens (**manual** activation on purpose — focusing a session tab hands the keyboard to
its shell, so auto-activating on arrow would type the next arrow into the terminal).
Delete/Backspace and middle-click close a tab, as does ⌘K → "Close Tab". Closing a
project tab is a view change; closing a session tab **ends that shell**, exactly like
the × on the docked panel's tab. The strip is deliberately *not* dropped on narrow
windows the way the rail is — once the rail is gone it's the only thing left showing
what's open.

**⌘W closes the tab in front, ⌘D duplicates it** (`tabHotkey()` in `tabs.js`, which
every xterm's key handler also consults so the chord isn't typed into a shell).
Duplicating means *another session on the same checkout* — same repo, cwd and kind,
the way ⌘D splits a pane in a terminal app; a board tab can't be duplicated (there is
one `#board`, re-rendered), so from one you get a plain shell on that project instead.
Both work in the classic layout too, acting on the docked panel's session. Two
deliberate wrinkles: the chord is the **platform** modifier, not the usual `metaKey ||
ctrlKey`, because off macOS it is Ctrl+W / Ctrl+D — which a focused shell keeps
(kill-word and EOF) — and the Electron menu carries the same two items with
`registerAccelerator: false`, so the keystroke reaches the page instead of the system
menu (which is also why **Close Window** moved to ⇧⌘W).

## Worktree workspaces and stacked PRs

Spec: `docs/specs/worktree-workspaces.md`. A worktree workspace is a worktree
the developer creates from Ployd (`Repo.worktrees`, absent until the first one)
and keeps open as a place to work. A card belongs to one through
`task.worktreeId`, in one of two modes picked by the existing `useWorktree`:

- Shared (`useWorktree` off). The card runs inside the workspace checkout and
  commits on its branch. It never owns that checkout: every cleanup path
  (`/worktree/remove`, Autonomous Mode's post-merge removal, Move to Done)
  leaves it alone, its PR actions answer `409`, Code Review skips it, and only
  one shared card per workspace runs at a time (dispatch answers `409` and the
  card is not failed). Check `worktrees.sharesWorktree(task)` before you touch
  `task.worktreePath`.
- Stacked (`useWorktree` on). The card gets its own child worktree cut from
  `baseBranch` (the workspace branch by default), records `baseSha`, and its PR
  targets that branch.

`worktrees.prepareCheckout` is the one place a dispatch prepares its checkout
(REST, MCP and Autonomous Mode all call it). `worktrees.prBaseFor` decides the
PR target, and the "Create a Pull Request" add-on passes it as `--base`. This
also fixes cards outside workspaces that have a base branch. Restack rebases
stacked cards bottom-up with `git rebase --onto <parent> <baseSha>`, aborts on
a conflict, and pushes with `--force-with-lease` when the branch has an
upstream.

On the board a workspace is a checkout scope of its project
(`state.view.worktreeId`), switched only through `enterWorkspace(repoId,
worktreeId)`. Left out, the scope stays as it was. The root scope is the board
as it always was.

A workspace can open an existing branch: a local one, one only on origin
(it becomes a local branch that tracks it), or one already checked out in a
worktree made outside Ployd. That last case is adopted (`adopted: true`):
Remove only forgets it and never deletes the checkout.

A workspace whose checkout is deleted outside Ployd (by hand, or with
`git worktree remove`) is marked `missing` (`worktrees.refreshMissing`: on
boot, every 10 s, and on `GET /api/state`). Nothing can start in it any more:
no new card goes into it, a shared card or a stacked card not yet cut cannot
dispatch (a `409` that leaves the card as it was), and Sync / Open PR / Merge
PR answer `409`. Each of these checks the disk again first, so they do not
depend on the sweep. Remove still works. The sidebar strikes the row out, and
the worktree bar offers only "Remove from Ployd".

In the sidebar each project row has a "New worktree" button, and each
worktree is a foldable tree under its project: its cards (a stacked card sits
under the card whose branch it was cut from), then the terminal sessions open
in its checkout. A worktree row's "+" opens New Task in that worktree.
`RepoWorktree.name` is a label only: rename it from the row's right-click menu,
the worktree bar's pencil or ⌘K (an empty name goes back to the branch). A row
whose name differs from its branch shows the branch in small text under it.

## Board and list views

A workspace shows its cards in one of two shapes. The **Board** is the Kanban.
The **List** (`public/features/list-view.js`) is one table: a group per column
in board order, one row per card, with Agent, Branch / PR, Grade, Cost and
Updated columns. You pick the shape with the Board / List switch at the right
end of the filter bar, or with the ⌘K command "Switch to List View".

- **Same data.** `renderBoard()` hands the list the cards it would draw, already
  scoped to the workspace and filtered by the search box. The two views cannot
  disagree about what exists.
- **Same actions.** A row opens the same drawer. Right-click, or the row's "…"
  button, opens the same context menu a card has. The list has no drag-and-drop,
  so a status change goes through that menu.
- **Per-device preferences.** `ployd.boardView` (`board` | `list`, written for
  both values), `ployd.listSort` and `ployd.listCollapsed` live in
  `localStorage`, never in `db.json`. Done starts collapsed. Empty groups are
  not shown.
- **Redrawn on every tick.** The list keeps the focused row and the scroll
  position across a redraw. For this reason `renderBoard()` empties `#board`
  only on the Kanban path. Keyboard: ↑/↓ or j/k move between rows, Enter opens,
  Shift+F10 opens the menu.

## Home: the Super View's composer

The Super View is the app's home screen, and queueing work is what you come to it for
— so it leads with a **centered composer** (`public/features/home.js`) instead of only
a grid of projects: a greeting, a prompt box, and one row of chips (project, agent,
model, worktree) ending in **More options / Backlog / Create & Run**. Below it sit the
**last five tasks across every project**, most recently touched first, each opening the
same drawer a card does; the workspace grid follows under a "Projects" heading.

Three things keep it honest:

- **It is the short form of the New Task dialog, not a second one.** Only the five
  fields above are shown. Everything else — permissions, allowed tools, add-ons,
  personas, code review, PR mode — comes from exactly where the dialog would take it:
  the **workspace's settings** when that repo has any, the browser's **last-used**
  memory otherwise (see "Workspace settings"), and the line under the composer says
  which of the two is in force. `saveLastUsed` is called on create, so the two
  surfaces share one memory. **More options** hands what you've typed to the real
  dialog (`openTaskModalWith`) rather than making you start over — that is also the
  route to attachments, a base branch, or a branch-name override.
- **The markup is static in `index.html`.** `renderSuperView()` runs on every SSE
  tick; a composer rendered from JS would wipe whatever was being typed on each one.
  `renderHome()` therefore only refills what changes (greeting, the recent list, the
  hint) and rebuilds the project `<select>` **only when the repo set itself changed**,
  so a tick can't collapse an open picker. `renderSuperView()` owns just the grid,
  which it draws into `#super-view-grid`.
- **Create & Run opens the drawer, not a board.** The task it just started streams in
  the drawer over Home, so closing it lands you back where you were instead of inside
  a workspace you didn't ask to open. "Backlog" creates and stays put.

## Workspace settings (per-repo defaults)

A registered repo can carry its own `settings` (`RepoSettings` in `types.ts`, absent
until configured — so there is no `db.json` migration). `server/repoSettings.ts` is the
single source of truth for them: `sanitize` (drop unknown keys and invalid values
rather than erroring — a stray value must never produce an unrunnable task), `forRepo`,
`configured`, and `resolveBranchName`. They are edited through **`PATCH /api/repos/:id`**
with `{ settings }`, which *replaces* rather than deep-merges and **deletes the key**
when the sanitized result is empty (that's how the modal's "Reset to app defaults"
works). The UI is its own modal (`#modal-repo-settings`, `public/features/repo-settings.js`),
opened from the workspace "…" menu and ⌘K.

They are **defaults, not overrides**, and only two things read them:

- **The branch convention.** `branchTemplate` (tokens `{slug}` `{id}` `{date}`) is
  applied at exactly one call site — `tasks.dispatchTask`, where the worktree is
  materialized — so every path that dispatches a task (REST, MCP, Autonomous Mode,
  orchestrator workers, grooming-spawned tasks) gets it for free. Precedence there is
  **`task.branchName` > the workspace template > `git.addWorktree`'s own
  `ployd/<slug>-<id>`**, which stays untouched as the last resort. Uniqueness is not
  this module's problem: a template without `{id}`/`{slug}` can collide, and `git
  worktree add` then fails loudly through the existing dispatch error path.
- **New-task / new-grooming defaults.** `tasks.createTask` and `index.createGrooming`
  fill a field from the workspace **only when the key is absent from the input**
  (`'key' in input`, not truthiness — same idiom as `promptPermissions`). The board
  always sends every field explicitly, so its own prefill is what the user sees; lean
  callers (MCP `create_task`) omit most keys and inherit. The deliberate paths that set
  their fields themselves — `spawnGroomedTasks`, the orchestrator, Linear and spec
  imports — are *not* given repo defaults; they still pick up the branch convention.

In the board, a workspace with anything configured **beats the browser's last-used
memory** (`localStorage['ployd.lastTaskSettings']`) outright for that repo, falling
back to the hardcoded defaults for whatever it leaves unset; a repo with nothing
configured keeps today's last-used behavior unchanged. The app-wide `Settings`
(`mergeStrategy`, `minMergeGrade`, `autoResolveConflicts`, `assignPrToSelf`,
`defaultEditor`, `memory`, `maxParallelSessions`, the autonomous budget) are **not**
affected by any of this — they stay global.

## Package scripts: the workspace's Run button

Ployd is an ops surface for a checkout, not only a task queue — and half of "does
this work?" is starting the thing. An **installable plugin** (`node-scripts` in
`server/plugins.ts`) gives a workspace whose checkout has a `package.json` a **Run**
split button in the header, next to Terminal: the main half starts the project, the
caret lists every script in the manifest. Nothing surfaces until it's installed, and
it hides itself again for a checkout with no scripts.

- **`server/scripts.ts`** is the single source of truth and **runs nothing**. `read(cwd)`
  returns `{ manager, scripts, primary }` — the package manager from the manifest's
  corepack `packageManager` field, else the lockfile on disk (pnpm/yarn/bun/npm), else
  npm; and `primary`, the first of `dev`/`start`/`serve`/`develop` present, which is
  what a bare click on Run starts. No cache: package.json is edited far more often than
  the board is reloaded. An unreadable or unparsable manifest degrades to "no scripts",
  never an error.
- **A run is a terminal session, not a managed process.** `commandFor` builds the
  command line and `POST /api/repos/:id/scripts/run` hands it to `terminal.create` as
  its `command` — typed at a fresh shell's prompt exactly like a session's agent CLI
  is, so Ctrl-C'ing the dev server leaves you at a live prompt instead of killing the
  tab. The board therefore gets watching, resizing, scrollback and ⌘K search for free,
  and there is no new lifecycle to babysit. The session is labeled with the command
  (`npm run dev`, then `npm run dev 2`) and shows the play glyph in the tab strip.
- **The client sends a script name, never a command.** `commandFor` refuses anything
  not in that checkout's manifest, which is the only thing between a request body and
  a shell — keep it a lookup. Both routes resolve their checkout through
  `resolveRepoTarget` like the reveal/editor ones, so they can't be pointed at an
  arbitrary directory, and both 400 while the plugin is uninstalled.
- **The UI** is `public/features/scripts.js`: it owns the split button, the anchored
  menu, the per-repo manifest cache (refreshed each time the menu opens) and the ⌘K
  "Run <script>" commands. `renderRunButton()` is called from `renderWorkspaceHeader()`
  and `renderPluginState()`; the session itself is spawned through `terminal.openSession`,
  the shared "mount the pane, size it, POST, put the view back on failure" path that
  `newSession` also uses.

## Voice Input: dictate a task

An **installable plugin** (`voice` in `server/plugins.ts`). It puts a mic button
on the New Task, Home and follow-up composers. Click to record, click again to
stop; Escape cancels. The text goes in at the caret.

- **Speech-to-text runs on this machine.** The board records with the Web Audio
  API, encodes a 16 kHz mono WAV (`public/features/voice.js`) and posts it to
  `POST /api/voice/transcribe`. `server/voice.ts` writes it to a 0600 temp file,
  runs `whisper-cli -m <model> -f <file> -l <lang> -nt -np` through `execFile`,
  deletes the file and returns the text. The browser's Web Speech API is not used
  on purpose: Chrome sends the audio to Google (invariant #4), and Electron has no
  speech service.
- **What the user installs.** The engine (`brew install whisper-cpp`, found on
  PATH, in the Homebrew folders or at `$PLOYD_WHISPER_BIN`) and a ggml model.
  The plugin's Settings card downloads one from a fixed `MODELS` catalog into
  `PLOYD_DATA_DIR/models` (temp name, then rename). A request names a model id,
  never a URL. That download is the feature's only network call.
- **Request values are allowlisted.** `voiceModel` must be a catalog id and
  `voiceLanguage` must match `^(auto|[a-z]{2,3})$` (`PATCH /api/settings` 400s
  otherwise). The body must be a RIFF/WAVE file of at most 20 MB. One
  transcription runs at a time (409 while busy). Every route 400s while the plugin
  is uninstalled.
- **Electron.** The window's session grants `media` only to the app's own origin
  and only for audio. The macOS build carries `NSMicrophoneUsageDescription` and
  the `com.apple.security.device.audio-input` entitlement; the hardened runtime
  blocks the mic without it. In a browser, `getUserMedia` needs a secure context,
  so the mic works on `127.0.0.1`/`localhost` but not over plain-HTTP LAN access.

## Quick git actions: the workspace's Git button

Agents leave work on a checkout, and what you do with it next is usually one of
five things. The header's **Git** button (next to Terminal, core rather than a
plugin) does them on the checkout in scope (the open worktree, or the repo root)
without a terminal. Its badge counts uncommitted files.

- **`server/gitActions.ts`** is the single source of truth, and it is an
  **allowlist, not a git proxy**. `POST /api/repos/:id/git/:op` takes one of
  `OPS` (`fetch`, `pull`, `push`, `commit`, `stash`, `stash-pop`), and each maps
  to a fixed argv. The only request text that reaches git is a commit message,
  passed as the value of `-m` through `execFile` (no shell, control characters
  refused). An unknown op 404s. `GET /api/repos/:id/git` returns the status the
  menu draws (branch, upstream, ahead/behind, changed, conflicted, stashes,
  remotes, and `busy`).
- **Nothing destroys work.** Pull is `--ff-only`, push is never forced (the
  first push publishes with `--set-upstream`), commit is `add --all` + `commit`,
  and stash keeps untracked files. Rebase, reset and branch surgery stay in the
  terminal (the header's Terminal button). Every call runs with
  `GIT_TERMINAL_PROMPT=0`, so a missing credential fails with git's message
  instead of hanging the request.
- **It stays out of a live run's way.** Ops that change the tree (pull, commit,
  stash, pop) answer `409` while a task is running in that same checkout
  (`liveTaskIn` in `index.ts`). Fetch and push only move refs, so they are
  allowed. One op per checkout at a time (`inFlight`), so a double click can't
  interleave two writes to the index.
- Both routes resolve their checkout through `resolveRepoTarget`, like the
  reveal/editor/scripts ones, so they can't be pointed at an arbitrary
  directory.

## Terminal sessions (drive an agent by hand)

Not everything is a task. A **session** is a real shell on a checkout that you jump
into and operate yourself — including `claude`, `codex` or `grok` running
interactively. It has no card, no column, and no lifecycle on the board; the whole
point is that it's the escape hatch *next to* the board, not another thing to manage.

`server/terminal.ts` owns them. The **processes** are process-local: they die with the
server, and a reloading board rebuilds its tabs from `GET /api/terminal/sessions`. The
**list of live sessions** is persisted, so a restart (app quit, crash, auto-update
relaunch) doesn't lose the tabs — see "Restored after a restart" below.

- **The pty.** Each session runs the user's login shell on a real pseudo-terminal,
  allocated by a small **python3 relay** (`PTY_RELAY`) rather than a native module
  like node-pty — express stays the only runtime dependency. The relay is hand-rolled
  instead of `pty.spawn` for one reason: **fd 3 is a resize channel**. Writing
  `"<cols> <rows>\n"` to it runs a real `TIOCSWINSZ` on the master, which is what
  makes the kernel raise SIGWINCH — so claude's TUI actually re-lays-out when the
  panel is dragged. The old approach (pushing an `stty` through stdin) only worked at
  a bare prompt and echoed itself across the screen. Windows has no pty here and
  falls back to a plain-pipe `cmd.exe`, where resize is a no-op.
- **`kind`** (`shell` | `claude` | `codex` | `grok` | `custom`) is *typed at the shell's
  prompt*, not exec'd — so quitting the agent leaves you at a live prompt instead of
  killing the tab. The picker only offers a built-in CLI `/api/health` actually found on
  this machine.
- **Custom agents** (`kind: 'custom'`) are the user's own commands — `aider`,
  `opencode`, `gemini`, `claude --model opus` — saved in `Settings.sessionAgents`
  (`[{ id, label, command }]`, empty by default) and edited in Settings → General →
  Session agents (`public/features/settings-modal.js`). `server/sessionAgents.ts`
  sanitizes the list the way custom models are: a row needs a non-empty label (≤ 40
  chars) and a single-line command (≤ 500 chars, no control characters), malformed
  rows are dropped, and an id is kept when it is a valid unused slug, minted from the
  label otherwise. **The id-only rule** is the Run button's: the board sends
  `{ kind: 'custom', agentId }`, the route looks the command up in Settings
  (`sessionAgents.find`), an unknown id is a 404, and a `command` in the body is
  ignored — `POST /api/repos/:id/terminal` never types a line it got from a request.
  The session carries `agentId` (so ⌘D duplicates it) and is labeled and numbered
  after the agent's label ("Aider", "Aider 2"), with the `square-terminal` glyph. The
  picker lists them after the built-ins under "Your agents", and ⌘K gets a
  "New <label> Session" per agent. Whether each one's program is on PATH comes from a
  filesystem lookup (`PublicSettings.sessionAgentsFound`, derived on every read) —
  never a `--version` probe, since these are arbitrary commands. A missing one is
  **still offered, dimmed and marked**: the login shell it is typed into may resolve an
  alias, a function or a PATH entry the server can't see. Like any other agent session,
  a restart brings it back as a plain shell (no `agentId`), with a notice that names
  the agent's label.
- **Status** is the green/amber/red bullet every surface shows: `active` (alive and
  working), `idle` (alive and waiting for you), `exited` (the process is gone; the tab
  stays red and its scrollback readable until dismissed). A live session's status has
  two sources:
  - **The agent's own report (OSC 7501).** An agent that speaks the
    [Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status)
    (rev 0.4) prints `ESC ] 7501 ; state=<word>:app=<name> ST` (ST is `ESC \` or BEL).
    `server/programStatus.ts` finds these in the pty output — a sequence cut across two
    reads is carried over — and passes the bytes through untouched (xterm.js ignores
    the OSC, so replay and rendering don't change). `working` → `active`; `idle`,
    `done`, `blocked`, `error` → `idle`. Only the root record (no `id`) counts. Once a
    session has reported, **the silence timer doesn't override it**: a thinking agent
    stays green however quiet it is. The report ends — and the timer takes back over —
    on the agent's own `state=clear` (Claude and Codex send it on exit), a full reset
    (`ESC c`), a new shell prompt (`OSC 133;A`, if the shell has integration; `done` /
    `error` survive that, per the spec), a line submitted with Enter while the state is
    anything but `working` (the agent re-reports `working` the moment it takes the line;
    a crashed one leaves a plain shell the timer grades), or 10 minutes of total
    silence on a `working` report (an agent TUI redraws a spinner while it works, so
    that long means it died without saying so).
  - **The silence timer**, for everything that never reports: `idle` after 30s with no
    output. One sweep timer turns "went quiet" into a `terminal` bus event; every other
    transition (a report included) is broadcast by whatever caused it.

  **Who reports today.** Claude Code (2.1.295+) asks first — `OSC 7501 ; ?` then
  `CSI c` — and reports only if the 7501 answer arrives before the device-attributes
  one. xterm.js doesn't answer it, so the server does: `terminal.ts` writes the spec's
  fixed reply (`QUERY_REPLY`) into the pty, on a real pty only. That's the only thing
  this feature ever writes into a session. Codex (0.163.0+) reports without asking
  whenever its stdout is a terminal. Grok 0.2.114 doesn't report, so it stays on the
  timer. None of them needs a hook, flag or env var, and Ployd sets none.
- **Closing vs dismissing.** Leaving a session (hiding the panel, or switching to
  another tab) is a *view* change — it keeps running. `POST /api/terminal/:id/close`
  kills the shell but keeps it listed as exited; `DELETE /api/terminal/:id` (the tab's
  ×) forgets it for good. Exited sessions are capped at `MAX_EXITED` so a long day
  doesn't grow forever.
- **One SSE stream for all of them** (`GET /api/terminal/stream?ids=a,b,c`). A browser
  allows only ~6 connections per host, so a stream per tab would starve the board's
  own feed and the keystroke POSTs. The client reopens it whenever the set of mounted
  panes changes and repaints from the replay — which is also why a dropped-and-
  reconnected stream doesn't paint the scrollback twice.
- **Restored after a restart.** Every create / close / dismiss / exit rewrites
  `terminal-sessions.json` under `PLOYD_DATA_DIR` (a sibling of `db.json`, atomic temp
  file + rename, debounced 250 ms). It holds only sessions that were **alive** — id,
  repoId, cwd, kind, label, the label's numbering base, any command, createdAt — and
  never scrollback. On boot `index.start()` calls `restoreTerminalSessions()` **before
  listening** (and once per process, since Electron's port ladder can call `start()`
  again), so the first board to connect already sees them. Each row is recreated as a
  **plain login shell** at its cwd under the **same id and label**, so `ployd.tabs` in
  `localStorage` still points at it. Nothing is re-typed: the agent or script is *not*
  resumed, and the pane opens with a dim notice ("Restored after restart. The previous
  Claude session ended."). A restored session's `kind` becomes `shell` and its
  `command` is dropped, so the board shows a terminal glyph rather than claiming an
  agent or a dev server is running in it; the label is what tells you what it was.
  Rows are validated through `resolveRepoTarget` (repo still registered, path is the
  root or a live worktree) plus a directory-exists check, and a row that fails is
  dropped — so the file can never open a shell anywhere a route couldn't. Exited
  sessions are never saved, so a red tab is pruned by `pruneTabs()` after a restart.
  `closeAll()` (Electron's `before-quit`, the dev server's SIGINT) flushes the list
  *before* killing the shells and keeps those deaths out of the file: the server going
  away is not the user closing tabs.

### Reporting back: a session hears about the tasks it created

An agent running in a session can queue board tasks through the `/mcp` server (see
"MCP server"). Ployd remembers which session asked and, when the task lands, types a
one-line notice into that session, so the agent reads the result as a message and
nobody copies output between windows. `Settings.notifySessions` (Settings → General →
Terminal sessions, **on** by default, a strict boolean in `PATCH /api/settings`) turns
all of it off; off, a claude session's typed line is exactly what it was before.

- **The link** is `task.originSessionId` (plus `originSessionLabel`, the label at the
  time, which the card's chip shows). Only `create_task` sets it, never `PATCH`, and
  only after `terminal.isLive` says the id names a session that exists and hasn't
  exited; anything else is ignored, never an error. Two ways in:
  - **Automatic, for a claude session.** `terminal.startupLine` types
    `claude --mcp-config '{"mcpServers":{"ployd":{"type":"http","url":"<base>/mcp?session=<id>"}}}'`,
    so the agent has the board tools with no `claude mcp add` and every task it creates
    over that URL is linked. The query only tags the caller: the request still goes
    through the Host allowlist, the loopback bind and the remote-access gate in front
    of `/mcp`, like any other client (invariant #1). The server is named `ployd`, like
    the one users add by hand. No `--strict-mcp-config`: an interactive session keeps
    the user's own servers.
  - **By argument, for anything else** (codex, grok, a custom agent, a claude the
    user started themselves). Every session's shell starts with `PLOYD_SESSION_ID` and `PLOYD_URL`
    (`terminal.sessionEnv`), and `create_task` takes an optional `origin_session`
    whose description tells the agent to pass `$PLOYD_SESSION_ID`. The URL's session
    wins when both are given.
- **When.** `server/sessionNotify.ts` watches the bus. A linked task reaching
  `validation`, `failed` or `done` is a landing; `code_review` is still in flight (the
  orchestrator engine's rule), and a 4 s debounce keeps a run that parks in validation
  and flows into code review from reporting twice. One notice per landing: the same
  status re-broadcast is ignored, `validation` → `done` is a landing of its own, and a
  task dispatched again starts over. Tasks already landed at boot are never announced.
- **What.** One server-built line:
  `[ployd] task <id> "<title>" finished: validation, grade 4/5, PR <url> - get_task <id> for details`
  (`error "<lastError>"` instead of a grade on a failure). **The sanitizing rule is the
  security-critical part:** every piece of task text (title, error) goes through
  `sanitizeText` — escape sequences (CSI, OSC/DCS/APC strings, the 8-bit C1 forms)
  removed whole, every other control character (newlines, CR, ESC, DEL, C1, U+2028/9,
  zero-width and bidi marks) turned into a space, length capped (title 80, error 160,
  line 400) — and then `quotedText` drops what a POSIX shell expands inside double
  quotes (`"` and backquote become `'`; `$`, `\`, `!` go). The PR URL is typed only if
  it is a plain `https://host/path` with no query or shell characters. So a title can
  never add a keystroke, end the line early, or run anything even if the line reached a
  shell. Tests cover hostile titles; keep them passing.
- **Who.** Only agent sessions (`claude` / `codex` / `grok` / `custom`), never a plain
  shell — typing into bash runs a command. A custom agent's foreground check matches the
  program its saved command starts (`sessionAgents.programOf`); one removed from
  Settings matches nothing, so it gets no notice. An exited (or dismissed) session drops its queue.
- **How it's delivered.** The notice is queued per session (process-local, capped at
  10, never persisted) and written only when every guard passes, re-checked right
  before the write: the session is `idle` (from the agent's own OSC 7501 report when it
  sends one, otherwise the 30 s silence timer), the user has no half-typed line
  (`draft`, tracked by `terminal.write`: printable input since the last Enter / Ctrl-C
  / Ctrl-U), **no menu or yes/no prompt is what the program drew last**
  (`menuOnScreen` over the output since the last keystroke, capped at 8 KB — input answers or closes a menu, so what is drawn after it is what counts: a highlighted `❯ 1.` / `› 1.` option,
  "Do you want to…", "Press enter to…", `(y/n)`), and the agent itself is the
  terminal's foreground program (`agentInForeground`: the shell's `tpgid` from `ps`
  must be a process group running the agent's bin, so an agent session whose agent was
  quit back to the shell gets nothing). The menu guard exists because an Enter typed
  into a picker chooses the highlighted option — a live test typed into codex's
  "Update available" picker and ran `npm install -g @openai/codex`. It is a heuristic
  that errs towards waiting. One notice goes out per idle transition; the agent taking
  it makes the session active, and the next idle sends the next. Windows (no pty, no
  process groups) never delivers.
- **The write** is the line as a **bracketed paste** (`ESC[200~ … ESC[201~`) when the
  program switched that mode on (`terminal.ts` tracks `ESC[?2004h/l` in the output),
  then Enter (`\r`). Verified against a live interactive `claude` 2.1.316: typed text
  plus `\r` in one write is taken as a paste and is **not** submitted; the
  bracketed-paste form is submitted as a user message, with the `\r` in the same write
  or a separate one.

On the board (`public/features/terminal.js`) a session has **two possible homes, one
per layout**: a tab in the panel docked at the bottom of the window (classic), or a
full-height tab in the work area (sidebar — see "The tabbed work area"). The
difference is only where `#terminal-mount` is parented, and `syncTerminalHost()`
moves *the mount*, not each pane — so every xterm, its scrollback and its stream
survive a layout switch untouched. Either way a session is also one row in the project
sidebar, nested under its project's row, and searchable in ⌘K.

**Joining a card's session.** Every task card carries a Terminal icon button (and a
matching `terminal` entry in `taskCoreActions`, so the drawer and the right-click menu
offer it too). It calls `openTaskTerminal(t)` → `openTerminalAt(t.repoId,
t.worktreePath)`: a shell on **that task's** checkout — its worktree once one has been
materialized, the repo root otherwise — and, like the workspace header's button, it
*joins* the shell already open on that directory rather than stacking a second one on
it. That's the whole point: sit down next to a run instead of only watching it. It is
the one card affordance that isn't board state — opening a shell doesn't touch the
task, so it works while the task is live too.

`Ctrl+\`` shows/hides the docked panel — or, in the tabbed layout, jumps to the
terminal and back to the tab you came from; `Ctrl+Shift+\`` opens the new-session
picker on whichever `+` is on screen; `Ctrl+Alt+←/→` cycles sessions in the docked
panel and every open tab in the tabbed layout. All recognized in one place
(`hotkey()`) so the document listener and every xterm's custom key handler agree on
what the terminal owns.

Two sizing rules are load-bearing, both learned the hard way: a pane is **mounted and
fitted before its session is spawned** (an agent CLI reads the width once at startup,
and an xterm opened into a `display:none` element silently falls back to 80x24), and
every pane keeps its own xterm for as long as the session lives, so switching tabs
preserves scrollback.

## Resource monitor (how much of this machine we're using)

Running several agents at once is the whole point of Ployd, so the board can show
what that costs: `server/resources.ts` samples the OS process table and reports CPU +
memory for **this app** and for **each live agent session**, attributed per
task/grooming/orchestration/ask card.

- **Opt-in.** `Settings > resourceMonitor` (Settings → General → Performance → Resource monitor,
  default **off**). Nothing is sampled while it's off — `GET /api/resources` answers
  `{ enabled: false }` rather than an error, which is also what tells the board to hide
  its chip. Turning it off calls `resources.reset()` so a re-enable starts from a clean
  CPU baseline instead of a stale delta.
- **How it's attributed.** `runner.liveChildren()` hands over the pid of every live
  agent child (the shared `running` map, so tasks *and* grooming/orchestration/ask
  sessions). Each child's **subtree** is that session's usage; the rest of the tree
  rooted at `process.pid` — board, server, in-app terminals, Electron helpers — is the
  app's. The two partition the same tree, so nothing is double-counted.
- **Units.** CPU is a share of the machine's **total** capacity (all cores), so the
  system, app, and session numbers are comparable. Memory is RSS summed per process
  (shared pages count once per process) — the same caveat every activity monitor has.
- **Platforms.** `ps` on macOS/Linux; a `Get-CimInstance Win32_Process` query on
  Windows, where per-process CPU is derived from cumulative-time deltas (so a cold
  start takes a throwaway baseline first). A platform that can't answer degrades to
  `null` figures plus a `note`, never a failed request.
- **UX.** A top-bar chip (`#btn-resources`) next to the health chip shows
  `CPU · memory` for app + agents and warms/reddens with machine load; clicking it
  opens the breakdown panel (`#resource-panel`). Poll-based, not SSE — this is sampled
  state, not an event: 6s with just the chip, 2s while the panel is open, paused on a
  hidden tab, and parked after a few failed polls until the SSE stream reconnects.
  The panel is a passive read-out; stopping a session is still the card's job.

No new runtime dependency, nothing persisted, nothing leaves the machine (invariant #4).

## What a session is allowed to cost this machine

Running many agents at once is the point, so a single session must not be free to
grow into the whole machine. Two controls in `server/agents/claude.ts` bound what
one `claude` child costs; both apply to *every* Claude session (dispatch, grooming,
Code Review, orchestration, memory distillation, Ask), and both are in Settings →
General → Performance.

- **Per-session memory budget** (`Settings.sessionMemoryMb`, default `'auto'`).
  The `claude` CLI ships as a **Bun/JavaScriptCore binary, not Node** — `NODE_OPTIONS`
  and `--max-old-space-size` do nothing to it, and JSC sizes its GC heuristics against
  the RAM it thinks the machine has. Every parallel session therefore assumes it may
  grow into all of it, which is how a busy board ends up swapping. `memoryEnv()` hands
  each child `BUN_JSC_forceRAMSize` (the working lever — it collects earlier) plus
  `BUN_JSC_gcMaxHeapSize` at 2× as a ceiling. Both names are validated by the binary
  (an unknown `BUN_JSC_*` makes it exit), so they're supported knobs, not guesses.
  `'auto'` is 40% of RAM split across `maxParallelSessions`, clamped to 1–6 GB; `0`
  turns the budget off; an explicit `BUN_JSC_*` in the environment always wins.
- **MCP isolation** (`Settings.isolateMcpServers`, default **on**). Every arg builder
  ends with `--strict-mcp-config` (`mcpIsolationArgs()`), so a session loads only the
  MCP servers *we* register — the permission bridge for a task, the board server for an
  orchestration, none at all for grooming and Code Review. Without it each session also
  connects to the developer's own global/project MCP servers: a child process per local
  one, per session, and every one of their tools described in every request. Measured on
  a typical install, that was **122 tools from 7 servers vs 29 with isolation on**.
  Turning it off is the escape hatch for a task that genuinely needs them.

Neither is a hard stop — a runaway session is still a runaway session, just a bounded
one. Killing it is `runner.stop`'s job, and the resource monitor above is where you
watch for it.

## MCP server: drive the board from outside

Ployd exposes its own board as an **MCP server** for as long as it's running, so
an outside MCP client — e.g. a separate Claude Code session — can list, create,
dispatch, and stop tasks. It's mounted straight onto the Express app at `POST /mcp`
using MCP's **Streamable HTTP** transport (`server/mcp.ts`); connect with:

```bash
claude mcp add --transport http ployd http://127.0.0.1:7777/mcp
```

Don't confuse this with `server/permission-mcp.js`: that one is a per-task **stdio**
bridge the CLI spawns to *ask the user* about a tool; this one is a long-lived
**HTTP** server that *lets a client drive the board*. Both are hand-rolled JSON-RPC
2.0 to keep the app dependency-light — no MCP SDK.

- **Tools:** `list_repos`, `list_tasks`, `get_task`, `create_task`, `dispatch_task`,
  `stop_task`. They go through `server/tasks.ts` (the same code path as the REST
  routes), so a task queued over MCP is identical to one queued from the board.
- **Stateless** — no `Mcp-Session-Id`; a client just POSTs each JSON-RPC message and
  gets a single JSON reply (or `202` for a notification-only batch). `GET`/`DELETE
  /mcp` return `405` (no server-initiated stream, no sessions).
- **No new security boundary.** There's no auth — the endpoint rides the same
  `127.0.0.1`-only bind as `/api`, which *is* the boundary (invariant #1). It exposes
  exactly the task-control power the local REST API already does. Keep it localhost.
- **Who's asking (`?session=<id>`).** A claude terminal session Ployd starts gets this
  server on `/mcp?session=<its id>`; `handlePost` passes the id to `callTool` as
  context, and `create_task` links the new task to that session
  (`task.originSessionId`) when the id names a live one. `create_task` also takes an
  optional `origin_session` argument for clients on the plain URL (an agent in a
  session passes `$PLOYD_SESSION_ID`). Neither is a credential, and neither changes
  what the request may do — it only decides which session hears back when the task
  lands. See "Reporting back" under "Terminal sessions".
- To add a tool, append a `TOOL_DEFS` entry (name + JSON `inputSchema`) and a `case`
  in `callTool`; the pure `respond()` handler and the smoke tests cover the protocol.

## GitHub plugin: PR conversations

An **installable plugin** (`github` in `server/plugins.ts`). It brings a card's pull
request conversation into its drawer and keeps a count of unresolved review threads
on the card. It uses the user's `gh auth login`. Nothing is stored and no token is used.

- **The click-only rule.** Agents never post to GitHub or resolve threads on their
  own. Every reply, resolve, unresolve, comment and label change comes from the user's
  click in the drawer or the PR panel. The prompts this feature hands to an agent (built in
  `githubReview.threadPrompt` / `commentPrompt`, never in the UI) end with "Do not
  reply to or resolve the thread on GitHub; the user does that from Ployd." Keep
  that line, and never give an agent these routes or `gh` rights to post.
- **Lookup, not proxy.** The task routes (`GET /api/tasks/:id/pr/conversation`,
  `POST …/pr/threads/:threadId/reply|resolve|unresolve`, `POST …/pr/comments`,
  `POST …/pr/labels`)
  answer 400 while the plugin is not installed. They resolve the PR on the server
  (`prForTask`); on these routes a client never sends a PR number. A `threadId` must match
  `^[A-Za-z0-9_=-]+$` **and** appear in a fresh read of this task's PR, or the
  route answers 404. A body must be a non-empty string of at most 65,536
  characters, with no control characters other than `\n`, `\r` and `\t`. GraphQL
  queries are constant strings. Ids and numbers go as `-f`/`-F` argv fields. Text
  goes as the JSON body on stdin (`--input -`), and `gh pr comment` uses
  `--body-file -`. Nothing is interpolated into a query. Threads are read 100 per
  page, following `pageInfo` for up to 10 pages, so the count and the membership
  check see every thread on a large PR.
- **Shared cards are left out.** A shared card's branch is its workspace's, so its
  PR is the workspace PR. As with the other PR routes, `GET …/conversation`
  answers `{ reason: 'shared' }`, the writes answer 409, and the sweep doesn't
  count it. Otherwise every shared card in a workspace would show the same
  threads and sit in **Needs you** for them.
- **Agent actions.** **Fix with agent** sends the thread's `prompts.followup` as a
  follow-up (`POST /api/tasks/:id/dispatch`). It shows only when the card has a
  session and is not running. **Create card** opens New Task prefilled with
  `prompts.task`, on the PR's head branch, with the "open a PR" add-on turned off
  (the prompt pushes to the PR branch itself). A head branch that isn't local can't
  be picked as a base, so the board says so instead. Nothing is created until the
  user clicks Create. The feature never changes a task's column.
- **The count.** `server/pr-threads.ts` piggybacks on `pr-refresh.ts`'s 60 s sweep,
  so it costs one GraphQL call per open PR. It counts unresolved, non-outdated
  threads, keeps them in memory (`Map`, never `db.json`), broadcasts
  `{ type: 'pr-threads', taskId, unresolved }` on change (`null` = dropped), and
  annotates `GET /api/state` tasks with `unresolvedThreads`. An unknown count (gh
  failed) keeps the last known one, never 0. Without the plugin it makes no `gh`
  call. A Validation card with a count above 0 shows a chip and sits in the
  sidebar's **Needs you** until the count reaches 0. Opening the card does not
  clear it.
- **Labels.** `POST …/labels` takes `{ name, on }` for one label. The name must be a
  label the repo already has (a fresh `gh label list`), or the route answers 404:
  GitHub would create any name it is sent. The write uses the REST endpoints, not
  `gh pr edit --add-label`, which splits a name on its commas.
- **Checks** are read in their own `gh` call (`fetchChecks`), because some tokens can
  read a PR but not its checks. `null` means unknown, never "no checks".
- **Remote text is escaped, then bodies are formatted.** Every body, path, hunk and
  login is rendered through `esc()`. `formatBodies` then turns each body (description,
  comments, reviews) from Markdown into HTML in place with `public/core/markdown.js`.
  Its `sanitize()` is the security boundary: only allowlisted tags come out, with
  attributes it writes itself, https-only links, and an image as a link (never an
  `<img>`, so opening a PR calls no host a comment names). Each body is parsed inside
  its own element; never splice the result into a template, because its tags may be
  unbalanced.
  A label color reaches a `style` attribute, so anything but six hex digits is dropped.

### The pull request panel

The workspace header's **PRs** button (and ⌘K "Toggle Pull Requests") opens a panel
docked on the right (`public/features/pr-panel.js`). It lists all PRs of the repo,
teammates' included. It sits next to the board, not over it, so you can answer a review
while cards move. Below 1100px it floats over the board.

- **It follows the project in front.** `applyPanes()` calls `syncPrPanel()` on every
  view change. On a terminal tab the panel shows the project of that session. On Home it
  is hidden. The PR of the branch checked out in front (the open worktree, or the repo
  root) leads the list and carries a "This checkout" chip.
- **The list.** `GET /api/repos/:id/prs?state=open|closed` runs `gh pr list --limit 100`.
  "Closed" includes merged PRs. For open PRs, one GraphQL query adds the unresolved
  count, the CI verdict and the requested reviewers. It is best-effort: a part it cannot
  read is left out of the row, never guessed (a PR with more than 100 threads falls back
  to the sweep's cached count). `viewer` is the `gh` login behind "Mine" and "Review
  requested". `linkPrTasks` adds `taskId` when a non-archived task of the repo has that
  head branch, preferring a resumable card with its own checkout. A PR from a fork is
  never linked: the same branch name there is not the card's branch.
- **Filters** run in the browser (`pr-filters.js`): text, quick filters with counts
  (All, Mine, Review requested, Unresolved, Failing), labels (a PR must carry all of
  them), author and sort. A click on a row's label also filters by it.
- **Per-device preferences.** `ployd.prPanel` (open, width) and `ployd.prFilters` (per
  repo, without the text) live in `localStorage`, never in `db.json`.
- **Drafts.** Text you typed and did not send is kept per PR while the page is open, so
  a tab switch does not lose it. The panel refreshes after 90 s while visible, but never
  while you type or have focus in the conversation.
- **The conversation.** The same panel as the drawer, over
  `/api/repos/:id/prs/:number/…`. Here the client names the PR, so `:number` must be
  a positive integer that `gh pr view` finds in that repo, and a `threadId` must be
  in that PR's fresh threads. The write handlers are shared with the task routes
  (`mountPrWrites`).
- **Fix with agent** shows only for a linked card with a session that is not running
  and does not share a workspace checkout.
- **Create card** first calls `POST …/:number/fetch-branch`, which fetches the head
  branch from origin as a local branch (fast-forward only, never for a fork), so the
  new card can be based on a teammate's branch.
- **Forks and odd names.** For a fork PR, or a head branch name that is not safe in
  a command (`githubReview.safeBranch`), the new-card prompt says to commit locally
  and not push. `git push origin HEAD:<name>` could otherwise hit an unrelated
  branch.

## Grooming: "Brief an Idea"

Grooming is an **installable plugin** (`grooming` in `server/plugins.ts`) — the
"Brief an Idea" button, the board's Grooming column, and `POST /api/groomings` only
surface once it's installed. (The Linear import routes through the same pipeline but
is gated on its own plugin, not this one.)

A grooming is **not a task** — it's its own entity (`db.groomings`, `Grooming` in
`types.ts`) with its own lifecycle and REST routes (`/api/groomings/...`): **draft**
(gray, parked) → **running** (purple, set only by `runner.groom`) → **awaiting**
(amber — see below) → **finished** (green) or **failed**. Its card never leaves the
Grooming column — the first, locked column on the board (no drag in or out); the
status only recolors the card in place. Finished cards link to the tasks they spawned
and can be archived or deleted (deletion also drops the session log; spawned tasks are
independent and are kept).

Running a card kicks off a **read-only** `claude -p` session in the repo (only
research tools are auto-approved — see `groomArgs`; no worktree is ever created and
nothing is written, so there's nothing on disk to clean up). Its job is to think the
idea through and propose **one or more** self-contained task prompts.
`server/groomer.ts` owns the meta-prompt and the parser that recovers the
`{ tasks: [{ title, prompt, ready }] }` spec (emitted between `@@PLOYD_SPEC_*@@`
sentinels). On success `spawnGroomedTasks` (in `index.ts`) creates the tasks — in
`backlog` or `ready` per the card's `target` (`backlog` | `ready` | `auto`, where
`auto` honors each spec's own `ready` flag) — and the card finishes with their ids on
`grooming.taskIds`; each spawned task keeps the original idea on `task.brief` and a
back-pointer on `task.groomingId`. To change how ideas are groomed, edit
`groomer.ts` — it is the single source of truth for that flow.

**Stacked groomed tasks.** When an idea splits into steps that build on each other,
the spec marks it: `stackedOn` is the 1-based position of an earlier task in the
list (`parseResult` turns it into a 0-based index and drops any link that is not to
an earlier, kept task, so there are no cycles). `spawnGroomedTasks` stores it as
`task.stackedOn` (the parent's id). `worktrees.ts` owns the rest. A stacked card
can't be dispatched until its parent has finished (`stackWaitReason`, checked in
`busyReason`: the parent must be in `validation` or `done`). On its first dispatch
`prepareCheckout` cuts it from the parent's branch, so it starts with that work and
its PR targets it (`stackBase`). If the parent is `done`, the card is cut from the
parent's own base instead, climbing past done cards, from origin after a fetch,
because the merge is usually not in the local branch yet. Autonomous Mode starts a
stacked card only after its parent is merged (`merged: true`). Independent tasks
stay independent and can run in parallel. The link stops mattering once the card's
checkout exists. `PATCH { stackedOn }` changes it until then (null unstacks, and
cycles are refused), and the card menu has **Unstack**.

**Clarification loop (`awaiting`).** Rather than always inferring, the session may
pause and ask the developer to clarify a genuine decision (scope, product behavior, a
fork in the approach) before writing a spec. It emits `{ questions: [{ question,
options, allowText }] }` between the same sentinels (parsed by `groomer.parseQuestions`,
checked before `parseResult`); each question can carry suggested `options` and/or a
free-text answer (`allowText`), mirroring Claude Desktop's ask-with-choices prompt.
The card lands in `awaiting` with the questions on `grooming.questions` and its
`sessionId` **kept** (the only grooming state that keeps one), and the drawer renders a
form. Answering `POST /api/groomings/:id/answers` builds `groomer.answersPrompt(...)`
and **resumes** the same session (`runner.groom` with a `resumePrompt` → `claude
--resume`), which then finishes (or, rarely, asks again). An `awaiting` card survives a
server restart (the claude session is resumable); `POST /api/groomings/:id/run`
re-grooms from scratch, discarding the pending questions.

## Linear import: "From Linear"

The `linear` plugin imports an issue as a grooming card (`POST /api/linear/briefs`).
The card and every task it creates keep `linearIssue`, which the cards, the list view
and the drawer show as a link to the issue (`linearChipHtml` in `cards.js`).

- **Groom & work, or just groom.** The dialog sends `startTasks`. With it on, the
  tasks land in `ready` with `task.autoStart`, and `server/autoStart.ts` dispatches
  each one when a session slot is free and its stack parent has finished. It leaves
  a repo alone while Autonomous Mode drives it. The flag is one-shot: any dispatch or
  any status change by the user clears it, so a stopped run never restarts by itself.
  It survives a restart. Raw session output kept as a prompt goes to `backlog` instead.
- **Linear's branch name.** The worktree branch is the issue's `branchName` from the
  API, which follows the format set in Linear. A name typed in the dialog wins, and
  both win over the workspace's `branchTemplate`. When the issue becomes several tasks,
  or the name is already used by a card, a number is added (`linear.uniqueBranch`).
- **Pull request format.** For a task with `linearIssue`, the "Create a Pull Request"
  add-on asks for the identifier in the title and `Fixes [ID](url)` in the body. One of
  several tasks (`linearIssue.partial`) uses `Part of`, so its merge does not close the
  issue. Ployd itself writes nothing to Linear.

## Goal Orchestration: "Orchestrate a Goal"

Another **installable plugin** (`orchestration` in `server/plugins.ts`) — the
"Orchestrate a Goal" button and the board's Orchestration column only surface once
it's installed. (`store.ts` migrates the plugin's old internal id, `hive`, to
`orchestration` on load, so an existing install isn't silently dropped.)

An orchestration is its own entity (`db.orchestrations`, `Orchestration` in `types.ts`)
with its own REST routes (`/api/orchestrations/...`) and lifecycle: **draft** (gray) →
**running** (purple, set only by `runner.orchestrate`) → **waiting** (blue — watching
worker tasks) or **awaiting** (amber — it asked the developer something) →
**finished** (green) or **failed** (red). Like a grooming card it never leaves its
locked column; the status only recolors it in place.

The **orchestrator** is a read-only `claude -p` session scoped to one repo and one
high-level goal. It plans, and **workers do all the editing** — it is given the
grooming research tools plus Ployd's own board tools and nothing else
(`orchestrateArgs` in `server/agents/claude.ts`), so a write tool is auto-denied by the
headless run. It reaches the board through the **`/mcp` server** (`server/mcp.ts`),
registered via `--mcp-config` as an **HTTP** MCP server named `board` pointing at the
app's own `127.0.0.1` base URL — verified against a live `claude` CLI, so no stdio
proxy is needed. Never confuse that name with the per-task permission bridge
(`ployd`); the orchestrator gets no permission bridge and no worktree.

Every orchestrator turn ends with ONE JSON object between `@@PLOYD_ORCH_START@@` /
`@@PLOYD_ORCH_END@@` (parsed by `orchestrator.parseStatus`): `waiting` (with the
worker task ids to watch), `question`, `done`, or `blocked`.
`server/orchestrator-engine.ts` is the engine: it subscribes to the SSE bus and, when
a watched worker reaches `validation`/`done`/`failed` (the last covering Autonomous Mode's
merge → done, with `code_review` deliberately *not* terminal — a worker being graded is still
in flight), debounces a few seconds and **resumes the same session** with a status digest from
`orchestrator.statusPrompt`. It never resumes a session that is already running,
re-arms `waiting` orchestrations from the store on boot
(`orchestratorEngine.start()` in `index.start`), and hard-stops an orchestrator after
`orchestratorEngine.MAX_TURNS` turns. To change how goals are orchestrated, edit
`orchestrator.ts`; to change when the orchestrator wakes up, edit
`orchestrator-engine.ts`.

**Autonomous hand-off.** `POST /api/orchestrations/:id/run` takes an optional
`{ autonomous: { budgetUsd, reviewMode } }`: it starts an Autonomous Mode session for
the repo first, and the orchestrator is told to create `ready` tasks with the engine's
`REQUIRED_ADDONS` and let it dispatch/review/merge them. Without it the orchestrator
runs in manual mode — it dispatches its own tasks and a human merges.

## Maintaining this repo with Claude (the meta-workflow)

Ployd is built to maintain itself. Prefer this loop for non-trivial changes:

1. **Register this repo** in Ployd (📁 Repos) and open a **New Task** with a focused
   prompt. Enable **Worktree** so work runs isolated on a `ployd/<slug>` branch.
2. Turn on the **"self code review"** add-on for anything non-trivial, and the
   **"open a PR"** add-on when you want the run to finish with a `gh pr create`.
3. **Dispatch**, then read the streamed session in the **Validation** column: the
   diff, the tool calls, the Code Review grade, and the final cost/turns before
   accepting.
4. Locally, whether the change came from Ployd or a direct session, gate it on:
   ```bash
   npm run typecheck && npm run lint && npm test
   ```
5. Keep commits small and conventional; open a PR (see `CONTRIBUTING.md`). CI
   (`.github/workflows/ci.yml`) re-runs typecheck/lint/test and packages on macOS + Windows.

When you (Claude) work here directly: make the smallest change that satisfies the task,
respect the invariants above, run lint + test, and summarize the diff and any risks.

## Gotchas

- Ployd shipped as **Sr. Popo** with another bundle id, so to the OS it is a different
  app. `electron/legacy.ts` takes over an old install on first launch (userData,
  `~/.srpopo/worktrees`, the old bundle and caches); a still-running Sr. Popo makes
  that launch quit with a dialog instead of booting an empty board.
- The `appId` is `io.anplabs.ployd` (it was `com.pauloperego.ployd` until the move to
  ANP Labs). Keep it stable from here on. The rename was safe only because userData is
  keyed by the app *name* (`app.setName('Ployd')`), not the id, and because
  `nsis.guid` is pinned to the GUID electron-builder derived from the **old** id —
  without it, the Windows installer registers a second "Ployd" next to the old one
  instead of upgrading it. Never change or drop `nsis.guid`.
- Orphaned `running` tasks from a crash are auto-marked `failed` on server start
  (`store.ts`, and orphaned `code_review` ones parked in `validation`) — don't "fix"
  that by resurrecting them as running. The one exception is a task with a detached
  run record in `PLOYD_DATA_DIR/runs/`: `store.ts` leaves it as it is and
  `runner.reattachAll()` decides, from the process (pid + start time) and its output
  file, whether to reattach it, finish it from the result it left, or fail it. A task
  with no record keeps the old rule.
- `db.json` is written atomically (temp file + rename) and debounced; go through
  `store.save()` rather than writing it directly.
- The packaged app runs from a read-only bundle — never write inside the app dir; use
  `PLOYD_DATA_DIR`.
- macOS release builds are signed with the ANP Labs **Developer ID** and notarized
  (hardened runtime, `build/entitlements.mac.plist`); `release.yml` reads the
  certificate and the App Store Connect key from repo secrets — see
  `docs/RELEASING.md`. Without the secrets it falls back to `dist:mac:unsigned`
  (ad-hoc), which is also the local path for anyone without the certificate.
  Windows stays unsigned. Squirrel.Mac (the native installer electron-updater
  drives on macOS) refuses to apply an update the running app's code requirement
  doesn't accept — always the case for an ad-hoc build, including every install
  from before signing was turned on. `electron/main.ts` detects the failure and
  swaps the "Relaunch to update" banner for a manual-download link
  (`ployd:update-install-failed`) instead of leaving a button that does nothing.
  Don't "fix" it by ignoring the error. If you add an entitlement, keep it to
  what the hardened runtime actually blocks — the app is not sandboxed.
- **A terminal session's programs use Ployd's privacy permissions.** macOS charges
  a child's microphone use to the app that launched it, so `claude`'s voice
  dictation (hold Space) in a session is checked against *Ployd*, not against
  `claude`'s own entitlements. That is why `build/entitlements.mac.plist` carries
  `com.apple.security.device.audio-input` and `extendInfo` has
  `NSMicrophoneUsageDescription`. Without the entitlement, the hardened runtime
  denies the microphone with no prompt, and voice mode does nothing.
