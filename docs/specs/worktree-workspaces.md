# Worktree workspaces and stacked pull requests

Status: implemented.

## The problem

Today one task maps to one worktree, one branch and one pull request (PR). A
worktree is a second checkout of the same repo on its own branch. Ployd creates
it when a task first runs, and removes it when the task is done.

A larger feature does not fit that shape. The developer wants one long-lived
branch for the feature, and wants to do all of the feature's work on it:

- several cards, one after another, in the same checkout,
- interactive agent sessions in the in-app terminal on that checkout,
- smaller PRs that land on the feature branch first (stacked PRs), and one
  final PR from the feature branch to `main`.

Ployd can list and remove worktrees, but it cannot create one on its own. A card
also cannot run inside a worktree that it does not own.

A second, older gap makes stacking unsafe today. The "Create a Pull Request"
add-on tells the agent to run `gh pr create` with no `--base`. GitHub then uses
the default branch. A card cut from `feat/billing` opens a PR to `main`, and
that PR carries every commit of `feat/billing`.

## Concepts

A worktree workspace is a worktree that the developer creates from Ployd and
keeps open as a place to work. Ployd stores a small record for it. The record
gives it a name, the branch it checks out, and the base branch that its PR
targets.

A card can belong to a worktree workspace in one of two modes:

- Shared. The card runs inside the workspace's checkout and commits on the
  workspace's branch. It does not get a worktree of its own.
- Stacked. The card gets its own child worktree. Its branch is cut from the
  workspace's branch (or from another stacked card's branch), and its PR
  targets that branch.

The existing "Worktree" checkbox on a card selects the mode. Off means shared.
On means stacked. Outside a workspace the checkbox keeps its current meaning.

A stack is the tree of branches that starts at the workspace branch. Each
stacked card's parent is the branch it was cut from.

## Data model

`Repo.worktrees?: RepoWorktree[]`. The key is absent until the first workspace
exists, so old `db.json` files load with no migration.

```ts
interface RepoWorktree {
  id: string;
  name: string;            // label shown in the UI, defaults to the branch
  branch: string;          // the branch the worktree checks out
  baseBranch: string | null; // what the workspace PR targets
  path: string;            // absolute path of the checkout
  adopted?: boolean;       // the checkout existed before Ployd used it
  mergeStrategy?: MergeStrategy; // overrides Settings.mergeStrategy in this stack
  createdAt: string;
}
```

New optional task fields:

- `worktreeId?: string | null`. The workspace the card belongs to.
- `baseSha?: string | null`. For a stacked card, the commit its branch was cut
  from. Restack uses it (see "Restack").

`server/worktrees.ts` is the single source of truth for the feature: lookup,
create, remove, sync, restack, the workspace PR, how a card's checkout is
prepared at dispatch, and which branch a card's PR targets.

## Server behavior

### Creating and removing a workspace

`POST /api/repos/:id/worktrees` with `{ branch, name?, base? }`:

- `branch` is required and must pass `git check-ref-format --branch`.
- If the branch exists locally, the new checkout opens it as it is.
- If the branch exists only on origin, Ployd creates a local branch that
  tracks `origin/<branch>`. It never creates a new empty branch with that name.
- If the branch is already checked out in a worktree made outside Ployd, the
  workspace adopts that checkout (`adopted: true`). Nothing new is created.
- If the branch is checked out in the repo root, or in a card's own worktree,
  the route answers `409` with a message that says so.
- Otherwise Ployd creates the branch from `base`, or from the repo's current
  HEAD.
- A new checkout goes under `~/.ployd/worktrees/<repo>--ws-<slug>-<id>`.
- The record stores `baseBranch` as `base`, or as the repo's current branch
  when `base` is absent. That is the branch the workspace PR targets.
- If a workspace already uses the branch, the route answers `409`.

`PATCH /api/repos/:id/worktrees/:wid` with `{ name?, mergeStrategy? }`.
An empty `name` sets the name back to the branch. The branch and the checkout
folder never change.

`DELETE /api/repos/:id/worktrees/:wid`:

- `409` while any card of the workspace is live (`running` or `code_review`).
- If the checkout is dirty and the body does not have `force: true`, the route
  answers `409` with the message for uncommitted changes.
- Removes the checkout and the record. The branch stays. For an adopted
  workspace, only the record goes: the checkout stays on disk as it is, and
  the check for uncommitted changes does not apply.
- Every card of the workspace loses its `worktreeId`. Shared cards also lose
  their `worktreePath`. Stacked cards keep their own worktrees.

`GET /api/repos/:id/worktree-branches` lists the branches the dialog can
open: local ones, each with where it is checked out (`root`, `workspace`,
`card`, `worktree` or nothing), and the ones only on origin. With `?fetch=1`
the route runs `git fetch --prune origin` first. A failed fetch is reported in
`fetchError`, and the list is still returned.

`POST /api/repos/:id/worktrees/remove` (the Workspace details list) refuses a
path that belongs to a workspace, with a message to remove it from the
workspace instead.

### Cards in a workspace

`POST /api/tasks` and the MCP `create_task` tool accept `worktreeId`
(`worktree_id` in MCP). An unknown id is a `400`. For a stacked card without a
`baseBranch`, the base defaults to the workspace branch.

`PATCH /api/tasks/:id` accepts `worktreeId` until the card's checkout exists.

At dispatch (`tasks.dispatchTask` and Autonomous Mode's dispatch), the checkout
is prepared in one place, `worktrees.prepareCheckout`:

- Shared card: `worktreePath` is the workspace path and `branch` is the
  workspace branch. Ployd does not run `git worktree add`.
- Stacked card: the existing worktree creation, cut from `baseBranch`. Ployd
  also records `baseSha`.

One live run per shared checkout. If another shared card of the same workspace
is live, dispatch answers `409` ("Another card is running in this worktree").
The card is not marked failed. Stacked cards and terminal sessions are never
limited by this rule.

A shared card works on the workspace branch, so the workspace owns its PR:

- `POST /api/tasks/:id/pr/merge` and `POST /api/tasks/:id/merge` answer `409`.
- `POST /api/tasks/:id/worktree/remove` is a no-op that answers `200`. It never
  deletes the shared checkout.
- The automatic Code Review is skipped, and the manual route answers `409`.
- Autonomous Mode does not pick up shared cards. It never removes a shared
  checkout after a merge.

### Which branch a PR targets

`worktrees.prBaseFor(task)` decides it:

- Shared card: the workspace's `baseBranch`.
- Any other card: the card's `baseBranch`.

If there is a value, the "Create a Pull Request" instruction tells the agent to
pass `--base <branch>`. If the remote does not have that branch yet, the agent
pushes it first. This also fixes cards outside workspaces that have a base
branch.

The conflict-resolution prompt (`server/conflicts.ts`) names the same branch
instead of always naming `main`.

If the workspace has a `mergeStrategy`, a stacked card merges with it.
Otherwise it merges with `Settings.mergeStrategy`.

### Sync

`POST /api/repos/:id/worktrees/:wid/sync` runs `git fetch origin <branch>` and
then `git merge --ff-only FETCH_HEAD` in the checkout. It brings in the stacked
PRs merged on GitHub. If the branch is not on the remote, it reports that there
is nothing to sync. If the two histories diverged, it fails with git's message,
and the developer resolves it in the terminal.

### Restack

`POST /api/repos/:id/worktrees/:wid/restack` rebases every stacked card of the
workspace onto its parent branch, from the bottom of the stack up:

1. Skip a card that is live, archived, done, dirty, or has no checkout yet.
2. Rebase with `git rebase --onto <parent> <baseSha>`. This replays only the
   card's own commits, so it also works after a squash merge. A card without a
   `baseSha` uses `git rebase <parent>`.
3. On a conflict, run `git rebase --abort`, report the card, and skip its
   children. If `Settings.autoResolveConflicts` is on, resume the card's
   session to resolve it, as for a PR conflict.
4. On success, store the new `baseSha`. If the branch has an upstream, push
   with `--force-with-lease`.

The answer lists each card with `rebased`, `up-to-date`, `skipped` or
`conflict`, and a reason.

### The workspace PR

`GET /api/repos/:id/worktrees/:wid/pr` looks up the PR for the workspace
branch, like the card lookup.

`POST /api/repos/:id/worktrees/:wid/pr` with `{ draft? }` pushes the branch
with `git push -u origin <branch>`, then runs
`gh pr create --head <branch> --base <baseBranch> --fill`.

`POST /api/repos/:id/worktrees/:wid/pr/merge` merges it with `gh pr merge`.

## UI

The project board gets a checkout scope. The workspace header shows a switcher
next to the branch chip: "Repo root" or one of the repo's worktree
workspaces, and "New worktree…" at the end. The scope is part of `state.view`
(`{ mode: 'workspace', repoId, worktreeId? }`), so it is saved with the view
and restored after a reload.

In the root scope the board is unchanged and shows every card. Cards that
belong to a workspace show a chip with the workspace name.

In a worktree scope:

- The board and the list show only the workspace's cards.
- A bar under the header shows the branch, the base it targets, the PR chip,
  and the actions Sync, Restack, Open PR or Merge PR, and Remove.
- Terminal, Run, Reveal and Open in IDE act on the workspace checkout.
- New Task defaults to the workspace, in shared mode.

The New Task dialog gets a "Checkout" picker under the repository. When a
workspace is picked, the "Worktree" checkbox reads "Stack on its own branch".
Stacked mode shows the base branch picker, preset to the workspace branch.

A card with a branch gets "New stacked task on this branch" in its context
menu. It opens the dialog in stacked mode, with that branch as the base.

The project sidebar lists each workspace under its project, above the
project's terminal sessions. Clicking it opens the board in that scope. Each
project row has a "New worktree" button that opens the same dialog.

The New Worktree dialog has two modes. "New branch" asks for a name and the
branch to cut it from. "Existing branch" lists the local branches and the ones
only on origin, with a Fetch button to refresh them from origin. Branches that
cannot be opened are listed but disabled, with the reason next to the name.
In both modes you also pick the branch the workspace PR goes into.

Each workspace in the sidebar is a tree that you can fold. Under the workspace
row come its cards and then the terminal sessions open in its checkout. A
stacked card sits under the card whose branch it was cut from. A "+" on the
workspace row opens New Task with that workspace as the checkout.

You can rename a workspace at any time: right-click its sidebar row, click the
pencil in the worktree bar, or use "Rename Worktree" in ⌘K. When the name
differs from the branch, the sidebar row shows the branch in small text under
the name.

## Out of scope

- A Code Review run for the workspace PR. Cards in stacked mode are reviewed
  as today.
- Queueing a shared card until the checkout is free. Dispatch refuses instead.
