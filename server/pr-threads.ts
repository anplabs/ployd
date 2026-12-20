/*
 * GitHub plugin: the unresolved review-thread count of each Validation-column
 * task's open PR. The card's badge and the sidebar's "Needs you" read it.
 *
 * It rides server/pr-refresh.ts's 60 s sweep, which already resolves each
 * candidate's PR: `note()` is called with that PR, so the count costs one
 * GraphQL call per open PR and nothing more. Nothing runs (and no `gh` call is
 * made) while the `github` plugin isn't installed.
 *
 * Counts live in memory only (never db.json). A change is broadcast as
 * `{ type: 'pr-threads', taskId, unresolved }`; `unresolved: null` means the
 * entry was dropped (the task left Validation, was archived or deleted, or the
 * plugin was removed) and the board forgets it. An unknown count (gh failed)
 * keeps the last known one rather than pretending it is 0.
 */
import { db } from './store';
import { broadcast } from './bus';
import * as plugins from './plugins';
import * as githubReview from './githubReview';
import { sharesWorktree } from './worktrees';
import type { PrInfo, Task } from './types';

const counts = new Map<string, number>();

function installed(): boolean {
  return plugins.sanitize(db.settings.installedPlugins).includes('github');
}

function cwdOf(task: Partial<Task>): string | undefined {
  return task.worktreePath || task.repoPath || undefined;
}

function set(taskId: string, n: number): void {
  if (counts.get(taskId) === n) return;
  counts.set(taskId, n);
  broadcast({ type: 'pr-threads', taskId, unresolved: n });
}

function drop(taskId: string): void {
  if (!counts.has(taskId)) return;
  counts.delete(taskId);
  broadcast({ type: 'pr-threads', taskId, unresolved: null });
}

// One task's count, from a PR its caller already resolved. Only an open PR
// is counted; a merged or closed one has nothing left to answer. A shared
// card is skipped: its branch is the workspace's, so its PR is the workspace
// PR, which would otherwise put every shared card there under "Needs you"
// (and cost one GraphQL call each) for the same threads.
async function note(task: Task, pr: PrInfo | null): Promise<void> {
  if (!installed()) return;
  if (!pr || pr.state !== 'open' || sharesWorktree(task)) { drop(task.id); return; }
  const cwd = cwdOf(task);
  if (!cwd) return;
  const n = await githubReview.unresolvedCount(cwd, pr.number);
  if (n !== null) set(task.id, n);
}

// Forget every task that is no longer a sweep candidate — or everything, when
// the plugin was removed.
function prune(eligible: Set<string>): void {
  const all = !installed();
  for (const id of [...counts.keys()]) if (all || !eligible.has(id)) drop(id);
}

// After a reply/resolve from the drawer: recount now rather than on the next
// sweep, so the badge follows the click.
async function refreshNow(task: Task, prNumber: number): Promise<void> {
  if (!installed() || task.status !== 'validation' || sharesWorktree(task)) return;
  const cwd = cwdOf(task);
  if (!cwd) return;
  const n = await githubReview.unresolvedCount(cwd, prNumber);
  if (n !== null) set(task.id, n);
}

function get(taskId: string): number | undefined {
  return installed() ? counts.get(taskId) : undefined;
}

export { note, prune, refreshNow, get, installed, counts as _counts };
