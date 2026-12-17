/*
 * Quick git actions — the workspace header's Git button.
 *
 * The everyday "ship what's on this checkout" steps (fetch, pull, commit
 * everything, push, stash) without opening a terminal for each one. This module
 * is the single source of truth for which operations exist and what they run.
 *
 * It is an allowlist, not a git proxy: the board sends an operation *name*
 * (`OPS`), and each one maps to a fixed argv here. Nothing from the request is
 * ever spliced into a command except the commit message, which travels as the
 * value of `-m` through `execFile` (no shell), so it can't become a flag or a
 * second command. No op rewrites history or discards work: pull is
 * fast-forward only, push is never forced, and stash keeps untracked files.
 * Anything past that (rebase, reset, branch surgery) is what the Terminal
 * button next to it is for.
 *
 * Every git call runs with `GIT_TERMINAL_PROMPT=0` so a push or fetch that needs
 * credentials fails with git's own message instead of hanging the request on a
 * prompt nobody can see.
 */

import { execFile } from 'child_process';

const OPS = ['fetch', 'pull', 'push', 'commit', 'stash', 'stash-pop'] as const;
type GitOp = (typeof OPS)[number];

// Ops that change the working tree or the index. They are refused while an
// agent is running in the same checkout (see index.ts): pulling or stashing
// under a live run changes files the agent believes it just read or wrote.
// fetch and push only touch refs.
const TOUCHES_WORKTREE: ReadonlySet<GitOp> = new Set<GitOp>(['pull', 'commit', 'stash', 'stash-pop']);

// A commit subject plus a body is plenty. Longer is a paste accident.
const MAX_MESSAGE = 5000;
// Long enough for a pre-commit hook or a slow remote, short enough that a hung
// network call doesn't hold the request forever.
const TIMEOUT_MS = 120000;

interface GitStatus {
  branch: string | null; // null when HEAD is detached
  detached: boolean;
  upstream: string | null; // e.g. origin/main, null when none is configured
  ahead: number | null; // null without an upstream
  behind: number | null;
  changed: number; // files with staged, unstaged or untracked changes
  conflicted: number;
  stashes: number;
  remotes: string[];
}

interface GitOpResult {
  ok: true;
  op: GitOp;
  message: string;
  status: GitStatus;
}

class GitActionError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function isOp(v: unknown): v is GitOp {
  return typeof v === 'string' && (OPS as readonly string[]).includes(v);
}

function touchesWorktree(op: GitOp): boolean {
  return TOUCHES_WORKTREE.has(op);
}

// git's stderr is the useful part of a failure, but a hook or a rejected push
// can print pages. Keep the last few lines, which is where git says what went
// wrong, and drop the "hint:" noise.
function tidyError(text: string): string {
  const lines = text
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l && !/^hint:/.test(l));
  const tail = lines.slice(-4).join('\n');
  return tail.length > 600 ? `…${tail.slice(-600)}` : tail || 'git failed';
}

function run(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        timeout: TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' },
      },
      (err, stdout, stderr) => {
        if (err) reject(new GitActionError(tidyError(String(stderr || '') || err.message), 409));
        else resolve(String(stdout).trim());
      },
    );
  });
}

// Pure: `git status --porcelain=v2 --branch` → the parts of GitStatus it holds.
// One call answers branch, upstream, ahead/behind and the changed-file count.
function parseStatus(out: string): Pick<GitStatus, 'branch' | 'detached' | 'upstream' | 'ahead' | 'behind' | 'changed' | 'conflicted'> {
  let branch: string | null = null;
  let detached = false;
  let upstream: string | null = null;
  let ahead: number | null = null;
  let behind: number | null = null;
  let changed = 0;
  let conflicted = 0;
  for (const line of out.split('\n')) {
    if (!line) continue;
    if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length);
      detached = head === '(detached)';
      branch = detached ? null : head;
    } else if (line.startsWith('# branch.upstream ')) {
      upstream = line.slice('# branch.upstream '.length);
    } else if (line.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) { ahead = Number(m[1]); behind = Number(m[2]); }
    } else if (!line.startsWith('#')) {
      changed += 1;
      if (line.startsWith('u ')) conflicted += 1;
    }
  }
  return { branch, detached, upstream, ahead, behind, changed, conflicted };
}

async function status(cwd: string): Promise<GitStatus> {
  const [porcelain, stashList, remoteList] = await Promise.all([
    run(cwd, ['status', '--porcelain=v2', '--branch']),
    run(cwd, ['stash', 'list']).catch(() => ''),
    run(cwd, ['remote']).catch(() => ''),
  ]);
  return {
    ...parseStatus(porcelain),
    stashes: stashList ? stashList.split('\n').length : 0,
    remotes: remoteList ? remoteList.split('\n').filter(Boolean) : [],
  };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// The remote a first push publishes to: origin when there is one, else the
// only remote. Several remotes and no origin is ambiguous, so it's refused.
function publishRemote(remotes: string[]): string | null {
  if (remotes.includes('origin')) return 'origin';
  return remotes.length === 1 ? remotes[0] : null;
}

function cleanMessage(raw: unknown): string {
  const message = typeof raw === 'string' ? raw.replace(/\r\n?/g, '\n').trim() : '';
  if (!message) throw new GitActionError('Write a commit message first');
  if (message.length > MAX_MESSAGE) throw new GitActionError(`Commit message is over ${MAX_MESSAGE} characters`);
  // NUL can't go through argv, and a message of control characters is a paste
  // accident, not a commit message.
  for (const ch of message) {
    const c = ch.charCodeAt(0);
    if ((c < 0x20 && ch !== '\n' && ch !== '\t') || c === 0x7f) {
      throw new GitActionError('Commit message has control characters');
    }
  }
  return message;
}

// Runs one allowlisted operation on the checkout at `cwd` and returns what it
// did, plus the fresh status so the board can redraw without a second request.
async function perform(cwd: string, op: GitOp, input: { message?: unknown } = {}): Promise<GitOpResult> {
  const before = await status(cwd);
  let message: string;

  switch (op) {
    case 'fetch': {
      if (!before.remotes.length) throw new GitActionError('This repository has no remote to fetch from');
      await run(cwd, ['fetch', '--all', '--prune']);
      break;
    }
    case 'pull': {
      if (before.detached) throw new GitActionError('HEAD is detached. Check out a branch to pull');
      if (!before.upstream) throw new GitActionError(`${before.branch} has no upstream to pull from. Push it first`);
      await run(cwd, ['pull', '--ff-only']);
      break;
    }
    case 'push': {
      if (before.detached) throw new GitActionError('HEAD is detached. Check out a branch to push');
      if (before.upstream) {
        await run(cwd, ['push']);
      } else {
        const remote = publishRemote(before.remotes);
        if (!remote) throw new GitActionError('No origin remote to publish this branch to');
        // `--` keeps a branch name that starts with a dash from reading as a flag.
        await run(cwd, ['push', '--set-upstream', remote, '--', `HEAD:refs/heads/${before.branch}`]);
      }
      break;
    }
    case 'commit': {
      const text = cleanMessage(input.message);
      if (before.conflicted) throw new GitActionError('Resolve the merge conflicts before committing');
      if (!before.changed) throw new GitActionError('Nothing to commit');
      await run(cwd, ['add', '--all']);
      await run(cwd, ['commit', '-m', text]);
      break;
    }
    case 'stash': {
      if (!before.changed) throw new GitActionError('Nothing to stash');
      await run(cwd, ['stash', 'push', '--include-untracked', '-m', 'ployd: quick stash']);
      break;
    }
    case 'stash-pop': {
      if (!before.stashes) throw new GitActionError('No stash to restore');
      await run(cwd, ['stash', 'pop']);
      break;
    }
  }

  const after = await status(cwd);
  switch (op) {
    case 'fetch':
      message = after.behind ? `Fetched. ${plural(after.behind, 'commit')} to pull` : 'Fetched. Up to date';
      break;
    case 'pull': {
      const pulled = (before.behind || 0) - (after.behind || 0);
      message = pulled > 0 ? `Pulled ${plural(pulled, 'commit')}` : 'Already up to date';
      break;
    }
    case 'push':
      message = before.upstream
        ? (before.ahead ? `Pushed ${plural(before.ahead, 'commit')} to ${before.upstream}` : 'Everything up to date')
        : `Published ${after.branch} to ${after.upstream || 'the remote'}`;
      break;
    case 'commit': {
      const sha = await run(cwd, ['rev-parse', '--short', 'HEAD']).catch(() => '');
      message = `Committed ${plural(before.changed, 'file')}${sha ? ` as ${sha}` : ''}`;
      break;
    }
    case 'stash':
      message = `Stashed ${plural(before.changed, 'file')}`;
      break;
    case 'stash-pop':
      message = 'Restored the latest stash';
      break;
  }
  return { ok: true, op, message, status: after };
}

// One operation per checkout at a time: a double click, or two boards, must
// not run `pull` and `commit` over each other on the same index.
const inFlight = new Set<string>();

async function performExclusive(cwd: string, op: GitOp, input: { message?: unknown } = {}): Promise<GitOpResult> {
  if (inFlight.has(cwd)) throw new GitActionError('Another git action is still running on this checkout', 409);
  inFlight.add(cwd);
  try {
    return await perform(cwd, op, input);
  } finally {
    inFlight.delete(cwd);
  }
}

export { OPS, GitActionError, isOp, parseStatus, performExclusive as perform, status, touchesWorktree };
export type { GitOp, GitOpResult, GitStatus };
