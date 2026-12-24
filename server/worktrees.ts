/*
 * Worktree workspaces (docs/specs/worktree-workspaces.md) — the single source of
 * truth for them.
 *
 * A worktree workspace is a worktree the developer created from Ployd and keeps
 * open as a place to work. Cards belong to one in two modes:
 *   - shared  (useWorktree off): the card runs inside the workspace checkout and
 *     commits on its branch. It never owns that checkout, so nothing that
 *     cleans up after a card may delete it — see `sharesWorktree`.
 *   - stacked (useWorktree on): the card gets its own child worktree, cut from
 *     the workspace branch (or another stacked card's branch), and its PR
 *     targets that branch — see `prBaseFor`.
 *
 * Deliberately does not import runner.ts, conflicts.ts or framing.ts: those
 * (directly or not) import this module, and every call here is plain git/gh
 * plus the store. Callers own the HTTP shapes and any agent runs.
 */
import fs from 'fs';
import path from 'path';

import { db, save, id, now, getRepo } from './store';
import { broadcast } from './bus';
import * as git from './git';
import * as github from './github';
import * as repoSettings from './repoSettings';
import type { MergeStrategy, Repo, RepoWorktree, Task } from './types';

const MERGE_STRATEGIES: MergeStrategy[] = ['merge', 'squash', 'rebase'];

// A refusal the caller should answer with a 4xx (`code`), not a 500.
export class WorktreeError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

// ---------- lookup ----------

export function list(repo: Repo): RepoWorktree[] {
  return repo.worktrees || [];
}

// Puts the repo's workspaces in the given order. The board lists them in array
// order everywhere, so the array is the order.
export function reorder(repo: Repo, order: unknown): RepoWorktree[] {
  const current = list(repo);
  const ids = Array.isArray(order) ? order.map(String) : [];
  const byId = new Map(current.map((w) => [w.id, w]));
  if (!ids.length || ids.length !== current.length || new Set(ids).size !== ids.length || !ids.every((i) => byId.has(i))) {
    throw new WorktreeError(400, 'order must list every worktree of this repo exactly once');
  }
  repo.worktrees = ids.map((i) => byId.get(i)!);
  save();
  broadcast({ type: 'repos', repos: db.repos });
  return repo.worktrees;
}

export function find(repoId: string, worktreeId: string | null | undefined): RepoWorktree | null {
  if (!worktreeId) return null;
  const repo = getRepo(repoId);
  return repo ? list(repo).find((w) => w.id === worktreeId) || null : null;
}

// The workspace a card belongs to, if it still exists.
export function forTask(task: Pick<Task, 'repoId' | 'worktreeId'>): RepoWorktree | null {
  return find(task.repoId, task.worktreeId);
}

// The workspace whose checkout is at `wtPath`, if any.
export function byPath(repo: Repo, wtPath: string): RepoWorktree | null {
  const target = path.normalize(wtPath);
  return list(repo).find((w) => path.normalize(w.path) === target) || null;
}

// ---------- a checkout deleted outside Ployd ----------

// Every linked worktree has a `.git` file at its root. Without it the folder is
// gone, or it is no longer a checkout git knows about.
export function checkoutExists(wt: RepoWorktree): boolean {
  return fs.existsSync(path.join(wt.path, '.git'));
}

// Re-reads the disk for one workspace and records the answer on `missing`.
// Returns true when the flag changed (the caller saves and broadcasts).
function markMissing(wt: RepoWorktree): boolean {
  const gone = !checkoutExists(wt);
  if (gone === !!wt.missing) return false;
  if (gone) wt.missing = true;
  else delete wt.missing;
  return true;
}

// Checks every workspace of every repo. Saves and broadcasts only on a change,
// so the board's sidebar and worktree bar catch a checkout deleted by hand.
export function refreshMissing(): boolean {
  let changed = false;
  for (const repo of db.repos) for (const wt of list(repo)) if (markMissing(wt)) changed = true;
  if (changed) {
    save();
    broadcast({ type: 'repos', repos: db.repos });
  }
  return changed;
}

const MISSING_SWEEP_MS = 10_000;
let missingSweep: NodeJS.Timeout | null = null;

// One check now, then a cheap periodic one (a stat per workspace). unref'd so it
// never keeps the process alive.
export function startMissingSweep(): void {
  refreshMissing();
  if (missingSweep) return;
  missingSweep = setInterval(() => { refreshMissing(); }, MISSING_SWEEP_MS);
  missingSweep.unref();
}

export function missingMessage(wt: RepoWorktree): string {
  return `The checkout of the worktree "${wt.name}" no longer exists (${wt.path}). Remove the worktree from Ployd to keep using its cards.`;
}

// Throws a 409 when the workspace's checkout is gone. Checks the disk now
// rather than trusting the last sweep, and updates the flag when it was stale.
export function assertPresent(wt: RepoWorktree): void {
  if (markMissing(wt)) {
    save();
    broadcast({ type: 'repos', repos: db.repos });
  }
  if (wt.missing) throw new WorktreeError(409, missingMessage(wt));
}

// A card that runs inside a workspace checkout it does not own. Pure (no store
// lookup) so the runner and the cleanup paths can ask it cheaply.
export function sharesWorktree(task: Pick<Task, 'worktreeId' | 'useWorktree'>): boolean {
  return !!task.worktreeId && !task.useWorktree;
}

// The cards that belong to a workspace (archived ones excluded).
export function tasksOf(wt: RepoWorktree): Task[] {
  return db.tasks.filter((t) => t.worktreeId === wt.id && !t.archived);
}

// ---------- which branch a card's PR targets ----------

// Shared card: the workspace's own base (its branch is the workspace branch).
// Anything else: the card's base branch. null means "let gh pick the default".
export function prBaseFor(task: Pick<Task, 'repoId' | 'worktreeId' | 'useWorktree' | 'baseBranch'>): string | null {
  if (sharesWorktree(task)) return forTask(task)?.baseBranch || null;
  return task.baseBranch || null;
}

// The merge strategy for a card's PR: the workspace's override inside a stack,
// else the app-wide setting.
export function mergeStrategyFor(task: Pick<Task, 'repoId' | 'worktreeId'>): MergeStrategy {
  return forTask(task)?.mergeStrategy || db.settings.mergeStrategy;
}

// ---------- card input ----------

// Validates a `worktreeId` from a request body against the repo. Returns the
// workspace, null for "none", and throws for an id that names nothing or a
// workspace whose checkout is gone. `current` is the card's workspace today:
// keeping a card where it already is never fails, so it can still be edited.
export function resolveInput(repoId: string, raw: unknown, current?: string | null): RepoWorktree | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const wt = find(repoId, String(raw));
  if (!wt) throw new WorktreeError(400, 'Unknown worktree for this repo');
  if (wt.id !== current) assertPresent(wt);
  return wt;
}

// ---------- the checkout a dispatch runs in ----------

// Why a card cannot be dispatched right now because of its checkout, or null.
// Only shared cards are limited: two runs in one checkout would edit the same
// files under each other. `isLive` is passed in so this module stays clear of
// the runner.
export function busyReason(task: Task, isLive: (taskId: string) => boolean): string | null {
  const waiting = stackWaitReason(task, isLive);
  if (waiting) return waiting;
  const wt = forTask(task);
  if (wt && needsWorkspaceCheckout(task)) {
    try { assertPresent(wt); } catch (e) { return (e as Error).message; }
  }
  if (!sharesWorktree(task) || !wt) return null;
  const other = db.tasks.find((t) => t.id !== task.id && t.worktreeId === wt.id && sharesWorktree(t) && isLive(t.id));
  return other ? `Another card is running in this worktree ("${other.title}"). Wait for it, or stack this card on its own branch.` : null;
}

// ---------- cards stacked on another card ----------

// A groomed idea often splits into steps that build on each other. Such a card
// records the card it builds on (`stackedOn`). It is cut from that card's
// branch on its first dispatch, so it starts with that work and its PR targets
// that branch, instead of an independent branch that lacks the code it needs.

// The card this one is stacked on, while that still decides anything: only
// until the card's own checkout exists (then its baseBranch says it all). A
// deleted parent, or an archived one that never finished, no longer holds the
// card back.
export function stackParent(task: Task): Task | null {
  if (!task.stackedOn || !task.useWorktree || task.worktreePath) return null;
  const parent = db.tasks.find((t) => t.id === task.stackedOn && t.id !== task.id);
  if (!parent) return null;
  if (parent.archived && parent.status !== 'done' && parent.status !== 'validation') return null;
  return parent;
}

// Why a stacked card can't be cut yet, or null. Its parent must have finished:
// in Validation (its branch has the work) or Done. `merged` asks for Done only,
// for Autonomous Mode, which merges each PR before it starts the next card.
export function stackWaitReason(
  task: Task,
  isLive: (taskId: string) => boolean,
  opts: { merged?: boolean } = {},
): string | null {
  const parent = stackParent(task);
  if (!parent) return null;
  const name = `"${parent.title}"`;
  if (isLive(parent.id) || parent.status === 'running' || parent.status === 'code_review') {
    return `This card is stacked on ${name}, which is still running. Dispatch it once that card finishes.`;
  }
  if (parent.status === 'done') return null;
  if (parent.status === 'validation' && !opts.merged) return null;
  if (parent.status === 'validation') return `This card is stacked on ${name}, which is not merged yet.`;
  return `This card is stacked on ${name}, which has not finished yet. Run that card first, or unstack this one.`;
}

// The branch a stacked card is cut from (and its PR targets). A parent still in
// review: its own branch. A parent that is done (merged): whatever it was cut
// from, climbing past every done card, since a merged branch may be gone.
// `merged` says the work landed upstream, so the cut should start from origin.
export function stackBase(parent: Task): { base: string | null; merged: boolean } {
  let t = parent;
  const seen = new Set<string>();
  while (t.status === 'done' && !seen.has(t.id)) {
    seen.add(t.id);
    const base = t.baseBranch;
    if (!base) return { base: null, merged: true };
    const owner = db.tasks.find((o) => o.id !== t.id && o.branch === base);
    if (!owner || owner.status !== 'done') return { base, merged: true };
    t = owner;
  }
  return { base: t.branch || t.baseBranch || null, merged: false };
}

// Where to cut a card whose parent was merged: origin's copy of the base (the
// default branch when there is none), fetched first, because the local branch
// usually doesn't have the merge yet. Falls back to the local base when there
// is no remote or the fetch fails.
async function mergedStartPoint(repoPath: string, base: string | null): Promise<string | null> {
  try { await git.fetchOrigin(repoPath); } catch { /* offline or no remote: use what we have */ }
  const name = base || (await git.defaultBranch(repoPath));
  if (name && (await git.remoteBranchExists(repoPath, name))) return `origin/${name}`;
  return base;
}

// Whether a run of this card needs the workspace checkout itself: a shared card
// runs in it, and a stacked card not yet dispatched is cut from its branch. A
// stacked card with its own checkout already in place does not.
function needsWorkspaceCheckout(task: Task): boolean {
  return sharesWorktree(task) || (!!task.worktreeId && !!task.useWorktree && !task.worktreePath);
}

// Puts the card's checkout in place before a run, in one place for every path
// that dispatches (REST, MCP, Autonomous Mode, orchestrator workers):
//   - shared card: point it at the workspace checkout, no `git worktree add`;
//   - worktree card (stacked or not): materialize its own worktree on first
//     dispatch, named by the task's override, then the workspace's branch
//     convention, then git.addWorktree's default — and record the commit it was
//     cut from, which Restack needs;
//   - direct card with a base branch: check that branch out in the repo.
export async function prepareCheckout(task: Task, slug: string): Promise<void> {
  const ws = forTask(task);
  if (ws && needsWorkspaceCheckout(task)) assertPresent(ws);
  if (sharesWorktree(task)) {
    const wt = ws;
    if (!wt) throw new Error('This card\'s worktree no longer exists');
    if (task.worktreePath !== wt.path || task.branch !== wt.branch) {
      task.worktreePath = wt.path;
      task.branch = wt.branch;
      save();
    }
    return;
  }
  if (task.useWorktree && !task.worktreePath) {
    // A card stacked on another one starts from where that card ended.
    let startPoint = task.baseBranch;
    const parent = stackParent(task);
    if (parent) {
      const { base, merged } = stackBase(parent);
      task.baseBranch = base;
      startPoint = merged ? await mergedStartPoint(task.repoPath, base) : base;
    }
    const template = repoSettings.forRepo(task.repoId).branchTemplate;
    const branchName = task.branchName
      || (template ? repoSettings.resolveBranchName(template, { slug, id: task.id }) : null);
    const { wtPath, branch } = await git.addWorktree(task.repoPath, task.id, slug, branchName, startPoint);
    task.worktreePath = wtPath;
    task.branch = branch;
    task.baseSha = startPoint ? await git.revParse(task.repoPath, startPoint) : null;
    save();
  } else if (!task.useWorktree && task.baseBranch) {
    // Direct run: put the repo on the chosen branch first, but only when it
    // isn't already there — git errors loudly (dirty tree, branch busy in
    // another worktree) rather than clobbering anything.
    const current = await git.currentBranch(task.repoPath);
    if (current !== task.baseBranch) await git.checkoutBranch(task.repoPath, task.baseBranch);
  }
}

// ---------- create / update / remove ----------

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'worktree';
}

export async function create(repo: Repo, input: { branch?: unknown; name?: unknown; base?: unknown }): Promise<RepoWorktree> {
  const branch = String(input.branch ?? '').trim();
  if (!branch) throw new WorktreeError(400, 'Branch name is required');
  if (!(await git.isValidBranchName(repo.path, branch))) throw new WorktreeError(400, `Not a valid branch name: ${branch}`);
  const same = list(repo).find((w) => w.branch === branch);
  if (same) {
    throw new WorktreeError(409, same.missing
      ? `The worktree "${same.name}" on ${branch} lost its checkout. Remove it from Ployd first, then open the branch again.`
      : `A worktree already works on ${branch}`);
  }
  const base = String(input.base ?? '').trim() || null;
  if (base && !(await git.revParse(repo.path, base))) throw new WorktreeError(400, `Unknown base branch: ${base}`);

  const wid = id();
  let wtPath = path.join(git.WORKTREES_DIR, `${path.basename(repo.path)}--ws-${slugify(branch)}-${wid}`);
  let adopted = false;
  const at = (await git.checkedOutBranches(repo.path)).get(branch);
  if (at && path.normalize(at) === path.normalize(repo.path)) {
    // git refuses a second checkout of a branch, and moving the repo root off
    // it is the developer's call, not ours.
    throw new WorktreeError(409, `${branch} is checked out in the repo root. Switch the repo root to another branch first, or work on it from the repo root.`);
  }
  if (at && db.tasks.some((t) => !sharesWorktree(t) && t.worktreePath && path.normalize(t.worktreePath) === path.normalize(at))) {
    throw new WorktreeError(409, `${branch} is a card's own worktree. Stack a task on it instead.`);
  }
  if (at) {
    // Already open in a worktree made outside Ployd: adopt that checkout.
    wtPath = at;
    adopted = true;
  } else {
    const local = await git.branchExists(repo.path, branch);
    // A branch that exists only on origin becomes a local branch that tracks
    // it, never a new empty branch with the same name.
    const remote = !local && (await git.remoteBranchExists(repo.path, branch));
    try {
      if (local) await git.addWorktreeAt(repo.path, wtPath, branch, { create: false });
      else if (remote) await git.addWorktreeAt(repo.path, wtPath, branch, { create: true, base: `origin/${branch}`, track: true });
      else await git.addWorktreeAt(repo.path, wtPath, branch, { create: true, base });
    } catch (e) {
      throw new WorktreeError(400, (e as Error).message);
    }
  }
  const wt: RepoWorktree = {
    id: wid,
    name: String(input.name ?? '').trim().slice(0, 80) || branch,
    branch,
    baseBranch: base || (await git.currentBranch(repo.path)),
    path: wtPath,
    ...(adopted ? { adopted: true } : {}),
    createdAt: now(),
  };
  repo.worktrees = [...list(repo), wt];
  save();
  broadcast({ type: 'repos', repos: db.repos });
  return wt;
}

export function update(repo: Repo, wt: RepoWorktree, input: { name?: unknown; mergeStrategy?: unknown }): RepoWorktree {
  if ('name' in input) {
    // An empty name goes back to the default, the branch.
    wt.name = String(input.name ?? '').trim().slice(0, 80) || wt.branch;
  }
  if ('mergeStrategy' in input) {
    const s = input.mergeStrategy;
    if (s === null || s === '') delete wt.mergeStrategy;
    else if (MERGE_STRATEGIES.includes(s as MergeStrategy)) wt.mergeStrategy = s as MergeStrategy;
    else throw new WorktreeError(400, 'mergeStrategy must be merge, squash or rebase');
  }
  save();
  broadcast({ type: 'repos', repos: db.repos });
  return wt;
}

// Removes the checkout and the record; the branch stays. Cards keep existing:
// they drop their link, and shared ones their path (it pointed at this checkout).
export async function remove(
  repo: Repo,
  wt: RepoWorktree,
  opts: { force?: boolean; isLive: (taskId: string) => boolean },
): Promise<{ leftover: boolean }> {
  const cards = db.tasks.filter((t) => t.worktreeId === wt.id);
  if (cards.some((t) => !t.archived && opts.isLive(t.id))) throw new WorktreeError(409, 'Stop the cards running in this worktree first');
  const status = await git.worktreeStatus(wt.path);
  if (!wt.adopted && status?.dirty && !opts.force) throw new WorktreeError(409, 'Worktree has uncommitted changes');

  // A checkout already deleted by hand is not an error: the record still goes.
  // An adopted checkout was not made by Ployd, so it stays on disk.
  let leftover = false;
  if (!wt.adopted && (fs.existsSync(wt.path) || (await git.isWorktreeRegistered(repo.path, wt.path)))) {
    try {
      ({ leftover } = await git.removeWorktree(repo.path, wt.path));
    } catch (e) {
      throw new WorktreeError(500, (e as Error).message);
    }
  }
  for (const t of cards) {
    if (sharesWorktree(t)) t.worktreePath = null;
    t.worktreeId = null;
    t.updatedAt = now();
  }
  repo.worktrees = list(repo).filter((w) => w.id !== wt.id);
  if (!repo.worktrees.length) delete repo.worktrees;
  save();
  for (const t of cards) broadcast({ type: 'task', task: t });
  broadcast({ type: 'repos', repos: db.repos });
  return { leftover };
}

// ---------- sync / restack ----------

export async function sync(wt: RepoWorktree): Promise<{ status: 'updated' | 'up-to-date' | 'missing' }> {
  assertPresent(wt);
  try {
    return await git.syncFromOrigin(wt.path, wt.branch);
  } catch (e) {
    throw new WorktreeError(409, (e as Error).message);
  }
}

export interface RestackResult {
  taskId: string;
  title: string;
  branch: string | null;
  parent: string | null;
  status: 'rebased' | 'up-to-date' | 'skipped' | 'conflict';
  reason?: string;
  pushed?: boolean;
}

// The stacked cards of a workspace in the order to rebase them: parents before
// children, starting from the workspace branch. A card whose parent branch is
// not in the stack (it was cut from something else) is ignored.
export function stackOrder(wt: RepoWorktree): Task[] {
  const stacked = tasksOf(wt).filter((t) => t.useWorktree && t.branch);
  const ordered: Task[] = [];
  const queue = [wt.branch];
  const seen = new Set<string>();
  while (queue.length) {
    const parent = queue.shift()!;
    if (seen.has(parent)) continue;
    seen.add(parent);
    for (const t of stacked.filter((c) => (c.baseBranch || wt.branch) === parent)) {
      ordered.push(t);
      queue.push(t.branch!);
    }
  }
  return ordered;
}

// Rebases every stacked card onto its parent, bottom of the stack first. A card
// that conflicts (and every card above it) is left as it was. Returns one row
// per card; the caller decides what to do about conflicts.
export async function restack(wt: RepoWorktree, isLive: (taskId: string) => boolean): Promise<RestackResult[]> {
  const results: RestackResult[] = [];
  const blocked = new Set<string>(); // branches whose children must not move
  for (const t of stackOrder(wt)) {
    const parent = t.baseBranch || wt.branch;
    const row: RestackResult = { taskId: t.id, title: t.title, branch: t.branch, parent, status: 'skipped' };
    results.push(row);
    const skip = (reason: string): void => {
      row.reason = reason;
      if (t.branch) blocked.add(t.branch);
    };
    if (blocked.has(parent)) { skip('its parent was not restacked'); continue; }
    if (isLive(t.id)) { skip('it is running'); continue; }
    if (t.status === 'done') { row.reason = 'it is done'; continue; }
    if (!t.worktreePath) { skip('it has no checkout yet'); continue; }
    const status = await git.worktreeStatus(t.worktreePath);
    if (!status) { skip('its checkout is missing'); continue; }
    if (status.dirty) { skip('it has uncommitted changes'); continue; }

    const parentSha = await git.revParse(t.repoPath, parent);
    if (!parentSha) { skip(`${parent} does not exist`); continue; }
    if (t.baseSha === parentSha) { row.status = 'up-to-date'; continue; }
    try {
      await git.rebaseOnto(t.worktreePath, parent, t.baseSha || null);
    } catch (e) {
      row.status = 'conflict';
      row.reason = (e as Error).message.split('\n')[0];
      if (t.branch) blocked.add(t.branch);
      continue;
    }
    row.status = 'rebased';
    t.baseSha = parentSha;
    t.updatedAt = now();
    save();
    broadcast({ type: 'task', task: t });
    if (t.branch && (await git.hasUpstream(t.worktreePath))) {
      try {
        await git.pushBranch(t.worktreePath, t.branch, { forceWithLease: true });
        row.pushed = true;
      } catch (e) {
        row.pushed = false;
        row.reason = `rebased, but the push failed: ${(e as Error).message.split('\n')[0]}`;
      }
    }
  }
  return results;
}

// ---------- the workspace PR ----------

// The workspace seen as a task-shaped object, so the card PR helpers in
// github.ts (lookup, merge) work on it unchanged.
function prTarget(wt: RepoWorktree): Partial<Task> {
  return { branch: wt.branch, worktreePath: wt.path };
}

export function prFor(wt: RepoWorktree): ReturnType<typeof github.prForTask> {
  return github.prForTask(prTarget(wt));
}

export async function openPr(wt: RepoWorktree, opts: { draft?: boolean } = {}): Promise<{ url: string }> {
  assertPresent(wt);
  try {
    await git.pushBranch(wt.path, wt.branch, { setUpstream: true });
  } catch (e) {
    throw new WorktreeError(502, `Could not push ${wt.branch}: ${(e as Error).message}`);
  }
  const res = await github.createPr(wt.path, { head: wt.branch, base: wt.baseBranch, draft: !!opts.draft });
  if (!res.ok) throw new WorktreeError(502, res.message || 'Could not open the pull request');
  return { url: res.url || '' };
}

export function mergePr(wt: RepoWorktree): ReturnType<typeof github.mergePrForTask> {
  assertPresent(wt);
  return github.mergePrForTask(prTarget(wt), wt.mergeStrategy || db.settings.mergeStrategy);
}
