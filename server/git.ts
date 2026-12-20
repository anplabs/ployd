import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';

const WORKTREES_DIR = path.join(os.homedir(), '.ployd', 'worktrees');

function git(repoPath: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', repoPath, ...args], { timeout: 30000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message));
      else resolve(stdout.trim());
    });
  });
}

// The developer's name from their git config — the one piece of identity the
// app already has locally, used only to address them by name on the home
// screen. Read from the home directory so it resolves the global config even
// when the app's cwd isn't a repo, and never fatal: no config, no name.
async function userName(): Promise<string | null> {
  try {
    return (await git(os.homedir(), ['config', '--get', 'user.name'])) || null;
  } catch {
    return null;
  }
}

async function isGitRepo(dir: string): Promise<boolean> {
  try {
    return (await git(dir, ['rev-parse', '--is-inside-work-tree'])) === 'true';
  } catch {
    return false;
  }
}

async function currentBranch(repoPath: string): Promise<string | null> {
  try {
    return await git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  } catch {
    return null;
  }
}

// The remote's default branch (what `origin/HEAD` points at, e.g. `main`), or
// null when the clone never recorded one (a repo that was `git init`ed and had
// its remote added later has no `origin/HEAD`). Read-only, never throws.
async function defaultBranch(repoPath: string): Promise<string | null> {
  try {
    const ref = await git(repoPath, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
    return ref.replace(/^origin\//, '') || null;
  } catch {
    return null;
  }
}

// The full commit SHA at HEAD in a working directory (a repo or a worktree), or
// null if it can't be read. The autonomous review loop uses it to tell whether a
// review pass actually committed a change (HEAD advanced) or left the branch as-is.
async function headSha(repoPath: string): Promise<string | null> {
  try {
    return await git(repoPath, ['rev-parse', 'HEAD']);
  } catch {
    return null;
  }
}

// Whether `relPath` is tracked by git in `repoPath`. Decides whether a spec
// import can point a task at the file by path: `git worktree add` only checks out
// tracked files, so a git-ignored spec (a common pattern for scratch spec dirs)
// simply won't exist in the run's worktree. False on any error, which keeps the
// caller on the safe path (inline the content) rather than referencing a file
// that may not be there.
async function isTracked(repoPath: string, relPath: string): Promise<boolean> {
  try {
    await git(repoPath, ['ls-files', '--error-unmatch', '--', relPath]);
    return true;
  } catch {
    return false;
  }
}

// Extracts the "org/repo" slug from a git remote URL, e.g.
// "git@github.com:anplabs/platform.git" or "https://github.com/anplabs/platform"
// both become "anplabs/platform". Returns null for URLs that don't fit the
// host/org/repo shape (e.g. a bare local path used as a remote).
function parseRemoteSlug(url: string): string | null {
  const trimmed = url.trim().replace(/\.git$/, '');
  const scpMatch = trimmed.match(/^[\w.-]+@[\w.-]+:(.+)$/);
  const pathname = scpMatch
    ? scpMatch[1]
    : (() => {
        try {
          return new URL(trimmed).pathname;
        } catch {
          return null;
        }
      })();
  if (!pathname) return null;
  const slug = pathname.replace(/^\/+/, '');
  return /^[^/]+\/[^/]+$/.test(slug) ? slug : null;
}

// Best-effort "org/repo" label for a repo, read from its `origin` remote so the
// board can tell same-named repos from different orgs apart. Falls back to the
// directory name when there's no remote or it isn't a recognizable host URL.
async function displayName(repoPath: string): Promise<string> {
  try {
    const url = await git(repoPath, ['remote', 'get-url', 'origin']);
    return parseRemoteSlug(url) || path.basename(repoPath);
  } catch {
    return path.basename(repoPath);
  }
}

// Converts a git remote URL into its https web URL, e.g. both
// "git@github.com:anplabs/platform.git" and "https://github.com/anplabs/platform.git"
// become "https://github.com/anplabs/platform". Returns null for a remote that
// doesn't fit the host/org/repo shape (e.g. a bare local path used as a remote).
function parseRemoteWebUrl(url: string): string | null {
  const trimmed = url.trim().replace(/\.git$/, '');
  const scpMatch = trimmed.match(/^[\w.-]+@([\w.-]+):(.+)$/);
  if (scpMatch) {
    const [, host, slug] = scpMatch;
    return /^[^/]+\/[^/]+$/.test(slug) ? `https://${host}/${slug}` : null;
  }
  try {
    const u = new URL(trimmed);
    const slug = u.pathname.replace(/^\/+/, '');
    return /^[^/]+\/[^/]+$/.test(slug) ? `https://${u.host}/${slug}` : null;
  } catch {
    return null;
  }
}

// The repo's `origin` remote as a browsable web URL (e.g. its GitHub repo page),
// or null with no remote or one that isn't a recognizable hosted URL.
async function remoteWebUrl(repoPath: string): Promise<string | null> {
  try {
    const url = await git(repoPath, ['remote', 'get-url', 'origin']);
    return parseRemoteWebUrl(url);
  } catch {
    return null;
  }
}

// Lists the repo's local branches (sorted most-recently-committed first) plus
// whichever one is currently checked out, so the UI can offer a base-branch
// picker. Returns empty/null on any git failure rather than throwing.
async function listBranches(repoPath: string): Promise<{ current: string | null; branches: string[] }> {
  let branches: string[] = [];
  try {
    const out = await git(repoPath, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname:short)',
      'refs/heads',
    ]);
    branches = out.split('\n').map((s) => s.trim()).filter(Boolean);
  } catch {
    branches = [];
  }
  return { current: await currentBranch(repoPath), branches };
}

// Makes `branch` from origin available as a local branch, so a card can be cut
// from a teammate's PR branch. Fast-forward only (no `+` in the refspec): local
// commits are never overwritten. `local` is whether the branch exists here
// afterwards, `current` whether the fetch also brought it up to date. The
// caller vets the name (githubReview.safeBranch).
async function fetchBranch(repoPath: string, branch: string): Promise<{ local: boolean; current: boolean }> {
  try {
    await git(repoPath, ['fetch', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
    return { local: true, current: true };
  } catch {
    // Checked out somewhere, diverged, or not on origin.
    return { local: !!(await revParse(repoPath, `refs/heads/${branch}`)), current: false };
  }
}

// Creates a new branch off `from` (defaulting to the repo's current HEAD) and
// checks it out in the repo, so the user can spin up a fresh branch from the
// board. `git checkout -b` fails loudly if the name already exists or the tree
// can't be switched, and the caller surfaces that message verbatim. Returns the
// resulting current branch so the caller can refresh its snapshot.
async function createBranch(repoPath: string, name: string, from?: string | null): Promise<string | null> {
  const branch = name.trim();
  if (!branch) throw new Error('Branch name is required');
  const args = ['checkout', '-b', branch];
  if (from?.trim()) args.push(from.trim());
  await git(repoPath, args);
  return currentBranch(repoPath);
}

// Checks out an existing branch in the repo itself (used for non-worktree tasks
// that should run against a specific branch). Fails loudly if the working tree
// is dirty in a way git won't carry over, or the branch is already checked out
// in another worktree — the caller surfaces the message.
async function checkoutBranch(repoPath: string, name: string): Promise<string | null> {
  const branch = name.trim();
  if (!branch) throw new Error('Branch name is required');
  await git(repoPath, ['checkout', branch]);
  return currentBranch(repoPath);
}

// Creates a worktree with a new branch. Without `baseBranch` the branch is cut
// from the repo's current HEAD (historical behavior); with it, from that branch
// instead — so a task can be based on a branch other than whatever the repo
// happens to have checked out. `branchOverride`, when given, is used verbatim as
// the branch name (e.g. a repo's own naming convention, or a Linear issue
// identifier) instead of the auto-generated one; the worktree directory name is
// still derived from the task's slug/id so it stays filesystem-safe regardless
// of what the branch name looks like.
async function addWorktree(
  repoPath: string,
  taskId: string,
  slug: string,
  branchOverride?: string | null,
  baseBranch?: string | null,
): Promise<{ wtPath: string; branch: string }> {
  fs.mkdirSync(WORKTREES_DIR, { recursive: true });
  const repoName = path.basename(repoPath);
  const wtPath = path.join(WORKTREES_DIR, `${repoName}--${slug}-${taskId}`);
  const branch = branchOverride?.trim() || `ployd/${slug}-${taskId}`;
  const args = ['worktree', 'add', wtPath, '-b', branch];
  // --no-track: cut from a remote-tracking ref (a stacked card whose parent was
  // merged starts at origin/<base>), the new branch must not adopt it as its
  // upstream, or a bare `git push` would aim at the base branch.
  if (baseBranch?.trim()) args.push('--no-track', baseBranch.trim());
  await git(repoPath, args);
  return { wtPath, branch };
}

// Whether git still tracks `wtPath` as a worktree of `repoPath` — the only
// authority on "does this worktree still exist", since the directory can
// outlive the registration (and vice versa).
async function isWorktreeRegistered(repoPath: string, wtPath: string): Promise<boolean> {
  try {
    const out = await git(repoPath, ['worktree', 'list', '--porcelain']);
    const target = path.normalize(wtPath);
    return out
      .split('\n')
      .some((line) => line.startsWith('worktree ') && path.normalize(line.slice('worktree '.length).trim()) === target);
  } catch {
    return false;
  }
}

/**
 * Drop a worktree, and report whether files were left behind on disk.
 *
 * `git worktree remove` deletes the checkout and *then* deregisters it, and it
 * deregisters even when the delete only partly succeeded — a build daemon
 * writing into the directory while git walks it (an `.nx`/`node_modules` cache
 * is the classic one), a file git can't unlink — in which case it still exits
 * non-zero with "failed to delete '<path>'". Treating that exit code as a
 * failure was wrong twice over: the worktree really is gone from git, so the
 * caller kept a `worktreePath` pointing at nothing, and the *next* attempt
 * failed differently ("is not a working tree"), which is what made the
 * Move-to-Done flow look like it was merging and removing twice.
 *
 * So: an error only counts as a failure while git still has the worktree
 * registered (locked worktree, bad path, …). Otherwise the removal stands and
 * we report `leftover: true` when the directory survived, so the caller can say
 * so rather than pretend the disk is clean.
 */
async function removeWorktree(repoPath: string, wtPath: string): Promise<{ leftover: boolean }> {
  try {
    await git(repoPath, ['worktree', 'remove', '--force', wtPath]);
  } catch (e) {
    // Belt and braces for git versions that leave the admin entry behind when
    // the checkout is already gone; harmless when there's nothing to prune.
    await git(repoPath, ['worktree', 'prune']).catch(() => { /* best effort */ });
    if (await isWorktreeRegistered(repoPath, wtPath)) throw e;
  }
  return { leftover: fs.existsSync(wtPath) };
}

// Merges `branch` straight into `baseBranch` inside `repoPath` with a plain
// `git merge` — no PR, no `gh`. Always runs in `repoPath` (the repo's primary
// clone), never a worktree: `branch` is checked out live in its own worktree,
// and `baseBranch` is normally what's left checked out in `repoPath` (the
// state `git worktree add` leaves behind), so `repoPath` is the only working
// directory that can actually check out `baseBranch` and receive the merge —
// same convention as the direct-run branch switch in `tasks.dispatchTask`.
// Throws loudly on a dirty tree, like `checkoutBranch`/`createBranch`. On a
// real merge conflict, aborts the half-finished merge before rethrowing so
// `repoPath` is left clean on `baseBranch` rather than stuck mid-merge.
async function mergeBranch(repoPath: string, baseBranch: string, branch: string): Promise<void> {
  const current = await currentBranch(repoPath);
  if (current !== baseBranch) await git(repoPath, ['checkout', baseBranch]);
  try {
    await git(repoPath, ['merge', '--no-edit', branch]);
  } catch (e) {
    await git(repoPath, ['merge', '--abort']).catch(() => {});
    throw e;
  }
}

async function worktreeStatus(wtPath: string): Promise<{ dirty: boolean; files: number } | null> {
  try {
    const status = await git(wtPath, ['status', '--porcelain']);
    return { dirty: status.length > 0, files: status ? status.split('\n').length : 0 };
  } catch {
    return null;
  }
}

// How far the branch checked out at `dirPath` has diverged from its upstream
// tracking branch — the same "ahead N, behind M" `git status -sb` reports, so
// the board can badge a branch that has unpushed commits (ahead) or an
// upstream that has moved past it (behind) without shelling out to `push
// --dry-run`. Null when there's no upstream configured (a fresh local branch,
// or one with tracking turned off) rather than `{0, 0}`, so the UI can tell
// "nothing to compare against" from "in sync".
async function aheadBehind(dirPath: string): Promise<{ ahead: number; behind: number } | null> {
  try {
    const upstream = await git(dirPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (!upstream) return null;
    const out = await git(dirPath, ['rev-list', '--left-right', '--count', `${upstream}...HEAD`]);
    const [behind, ahead] = out.split(/\s+/).map((n) => parseInt(n, 10) || 0);
    return { ahead, behind };
  } catch {
    return null;
  }
}

// Lists every worktree `git worktree list` knows about for a repo, except the
// main one (whose path is the repo itself) — ground truth for what's actually
// checked out on disk, since a task's own `worktreePath` can go stale (removed
// externally, etc.). Each entry is annotated with its dirty/file-count status.
async function listWorktrees(repoPath: string): Promise<{ path: string; branch: string | null; dirty: boolean; files: number; ahead: number | null; behind: number | null }[]> {
  let out: string;
  try {
    out = await git(repoPath, ['worktree', 'list', '--porcelain']);
  } catch {
    return [];
  }

  // git always prints worktree paths with forward slashes, even on Windows
  // (its internal path representation is POSIX-style) — normalize to the
  // native separator so these compare equal to the backslash paths `path.join`
  // produces elsewhere (task.worktreePath, repo.path), or every `===` against
  // this list silently fails to match on Windows.
  const entries: { path: string; branch: string | null }[] = [];
  let current: { path: string; branch: string | null } | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      current = { path: path.normalize(line.slice('worktree '.length).trim()), branch: null };
      entries.push(current);
    } else if (line.startsWith('branch ') && current) {
      current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    }
  }

  const others = entries.filter((e) => e.path !== path.normalize(repoPath));
  const results = [];
  for (const e of others) {
    const status = await worktreeStatus(e.path);
    const ab = await aheadBehind(e.path);
    results.push({
      path: e.path,
      branch: e.branch,
      dirty: status?.dirty ?? false,
      files: status?.files ?? 0,
      ahead: ab?.ahead ?? null,
      behind: ab?.behind ?? null,
    });
  }
  return results;
}

// ---------- worktree workspaces (server/worktrees.ts) ----------

// Whether `name` is a valid branch name, by git's own rules
// (`git check-ref-format --branch`). Never throws.
async function isValidBranchName(repoPath: string, name: string): Promise<boolean> {
  if (!name || name.startsWith('-')) return false;
  try {
    await git(repoPath, ['check-ref-format', '--branch', name]);
    return true;
  } catch {
    return false;
  }
}

// Whether a local branch exists. Never throws.
async function branchExists(repoPath: string, name: string): Promise<boolean> {
  try {
    await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]);
    return true;
  } catch {
    return false;
  }
}

// Whether `origin/<name>` exists as a remote-tracking branch.
async function remoteBranchExists(repoPath: string, name: string, remote = 'origin'): Promise<boolean> {
  try {
    await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${name}`]);
    return true;
  } catch {
    return false;
  }
}

// Refreshes the remote-tracking branches, so a branch pushed from elsewhere can
// be picked. Throws with git's message (no remote, no network, no auth).
async function fetchOrigin(repoPath: string): Promise<void> {
  await git(repoPath, ['fetch', '--prune', '--quiet', 'origin']);
}

// Where each local branch is checked out right now: branch name -> checkout
// path. The repo root is included, so a caller can tell the two apart.
async function checkedOutBranches(repoPath: string): Promise<Map<string, string>> {
  const at = new Map<string, string>();
  let out = '';
  try { out = await git(repoPath, ['worktree', 'list', '--porcelain']); } catch { return at; }
  let current: string | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) current = path.normalize(line.slice('worktree '.length).trim());
    else if (line.startsWith('branch ') && current) at.set(line.slice('branch '.length).trim().replace(/^refs\/heads\//, ''), current);
  }
  return at;
}

// The branches a worktree workspace can be opened on, most recent first: every
// local branch (with where it is checked out, if anywhere) and the branches
// that exist only on origin.
async function branchCandidates(repoPath: string): Promise<{
  current: string | null;
  local: { name: string; checkedOutAt: string | null }[];
  remote: string[];
}> {
  const refs = async (ns: string): Promise<string[]> => {
    try {
      const out = await git(repoPath, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', ns]);
      return out.split('\n').map((x) => x.trim()).filter(Boolean);
    } catch { return []; }
  };
  const at = await checkedOutBranches(repoPath);
  const localNames = await refs('refs/heads');
  const local = localNames.map((name) => ({ name, checkedOutAt: at.get(name) || null }));
  const known = new Set(localNames);
  const remote = (await refs('refs/remotes/origin'))
    .map((r) => r.replace(/^origin\//, ''))
    .filter((r) => r && r !== 'HEAD' && r !== 'origin' && !known.has(r));
  return { current: await currentBranch(repoPath), local, remote };
}

// The commit a ref points at, or null when it does not resolve.
async function revParse(dirPath: string, ref: string): Promise<string | null> {
  try {
    return (await git(dirPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])) || null;
  } catch {
    return null;
  }
}

// Adds a worktree at an explicit path. With `create`, the branch is new and
// cut from `base` (or HEAD); without it, the worktree checks out an existing
// branch. Used for worktree workspaces, whose path is not derived from a task.
async function addWorktreeAt(
  repoPath: string,
  wtPath: string,
  branch: string,
  opts: { create: boolean; base?: string | null; track?: boolean },
): Promise<void> {
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  const args = opts.create ? ['worktree', 'add', wtPath, '-b', branch] : ['worktree', 'add', wtPath, branch];
  // `track` makes the new local branch follow origin's copy of it.
  if (opts.create && opts.track) args.splice(2, 0, '--track');
  if (opts.create && opts.base?.trim()) args.push(opts.base.trim());
  await git(repoPath, args);
}

// Whether the branch checked out at `dirPath` has an upstream configured.
async function hasUpstream(dirPath: string): Promise<boolean> {
  try {
    return !!(await git(dirPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']));
  } catch {
    return false;
  }
}

// Brings `branch` (checked out at `dirPath`) up to date with its copy on
// `origin`, fast-forward only. `missing` when origin has no such branch, which
// is not an error: there is just nothing to sync. A diverged history throws
// git's own message, and the developer resolves it by hand.
async function syncFromOrigin(dirPath: string, branch: string): Promise<{ status: 'updated' | 'up-to-date' | 'missing' }> {
  try {
    await git(dirPath, ['fetch', 'origin', branch]);
  } catch (e) {
    if (/couldn't find remote ref|no such ref/i.test((e as Error).message)) return { status: 'missing' };
    throw e;
  }
  const before = await revParse(dirPath, 'HEAD');
  await git(dirPath, ['merge', '--ff-only', 'FETCH_HEAD']);
  const after = await revParse(dirPath, 'HEAD');
  return { status: before === after ? 'up-to-date' : 'updated' };
}

// Rebases the branch checked out at `dirPath` onto `parent`. With `from` (the
// commit the branch was cut from), only the commits after it are replayed
// (`--onto`), which stays correct after the parent was squash-merged. A
// conflict aborts the rebase, so the checkout is never left mid-rebase.
async function rebaseOnto(dirPath: string, parent: string, from?: string | null): Promise<void> {
  const args = from ? ['rebase', '--onto', parent, from] : ['rebase', parent];
  try {
    await git(dirPath, args);
  } catch (e) {
    await git(dirPath, ['rebase', '--abort']).catch(() => {});
    throw e;
  }
}

// Pushes the branch checked out at `dirPath`. `setUpstream` sets the tracking
// branch on the first push; `forceWithLease` is for a branch that was rebased.
async function pushBranch(
  dirPath: string,
  branch: string,
  opts: { setUpstream?: boolean; forceWithLease?: boolean } = {},
): Promise<void> {
  const args = ['push'];
  if (opts.setUpstream) args.push('-u');
  if (opts.forceWithLease) args.push('--force-with-lease');
  args.push('origin', branch);
  await git(dirPath, args);
}

export {
  isValidBranchName,
  branchExists,
  remoteBranchExists,
  fetchOrigin,
  checkedOutBranches,
  branchCandidates,
  revParse,
  addWorktreeAt,
  hasUpstream,
  syncFromOrigin,
  rebaseOnto,
  pushBranch,
  isGitRepo,
  userName,
  currentBranch,
  defaultBranch,
  listBranches,
  fetchBranch,
  createBranch,
  checkoutBranch,
  headSha,
  isTracked,
  displayName,
  remoteWebUrl,
  addWorktree,
  removeWorktree,
  isWorktreeRegistered,
  mergeBranch,
  worktreeStatus,
  aheadBehind,
  listWorktrees,
  WORKTREES_DIR,
};
