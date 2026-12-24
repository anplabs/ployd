import test from 'node:test';
import assert from 'node:assert';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { execFileSync } from 'child_process';
import type { Repo } from '../server/types';

// Worktree workspaces (docs/specs/worktree-workspaces.md), against real git in
// a temp folder. HOME is moved before any server module loads, because
// git.WORKTREES_DIR lives under it and these tests must not touch the real one.
// realpath: macOS's tmpdir is a symlink, and git reports the resolved path.
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ployd-worktrees-test-')));
process.env.PLOYD_DATA_DIR = path.join(ROOT, 'data');
process.env.HOME = path.join(ROOT, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
for (const k of ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']) process.env[k] = 'Ployd Test';
for (const k of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) process.env[k] = 'test@example.invalid';

const REPO = path.join(ROOT, 'repo');
fs.mkdirSync(REPO, { recursive: true });
const sh = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
sh(REPO, 'init', '-q', '-b', 'main');
fs.writeFileSync(path.join(REPO, 'a.txt'), 'one\n');
sh(REPO, 'add', '.');
sh(REPO, 'commit', '-q', '-m', 'init');

const store = require('../server/store');
const worktrees = require('../server/worktrees');
const tasks = require('../server/tasks');
const addons = require('../server/addons');
const git = require('../server/git');

const repo: Repo = { id: 'r1', path: REPO, name: 'repo', branch: 'main', addedAt: new Date().toISOString() };
store.db.repos.push(repo);

const commit = (dir: string, file: string, text: string, msg: string): void => {
  fs.writeFileSync(path.join(dir, file), text);
  sh(dir, 'add', '.');
  sh(dir, 'commit', '-q', '-m', msg);
};
const never = (): boolean => false;

test('worktrees: create checks out a new branch cut from the base, under HOME', async () => {
  const wt = await worktrees.create(repo, { branch: 'feat/billing', name: 'Billing' });
  assert.strictEqual(wt.name, 'Billing');
  assert.strictEqual(wt.baseBranch, 'main', 'base defaults to the repo\'s current branch');
  assert.ok(wt.path.startsWith(process.env.HOME!), 'the checkout lives under HOME');
  assert.strictEqual(sh(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/billing');
  assert.strictEqual(repo.worktrees?.length, 1);

  await assert.rejects(worktrees.create(repo, { branch: 'feat/billing' }), (e: { code: number }) => e.code === 409,
    'one workspace per branch');
  await assert.rejects(worktrees.create(repo, { branch: 'bad..name' }), (e: { code: number }) => e.code === 400,
    'git\'s branch-name rules apply');
  await assert.rejects(worktrees.create(repo, { branch: 'x', base: 'nope' }), (e: { code: number }) => e.code === 400,
    'an unknown base is refused before anything is created');
});

test('worktrees: a shared card runs in the workspace checkout and never owns it', async () => {
  const wt = repo.worktrees![0];
  const card = tasks.createTask({ repoId: repo.id, prompt: 'shared work', worktreeId: wt.id, useWorktree: false, baseBranch: 'main' });
  assert.strictEqual(card.worktreeId, wt.id);
  assert.strictEqual(card.baseBranch, null, 'a shared card has no base of its own');
  assert.ok(worktrees.sharesWorktree(card));

  await worktrees.prepareCheckout(card, 'shared-work');
  assert.strictEqual(card.worktreePath, wt.path);
  assert.strictEqual(card.branch, 'feat/billing');
  assert.strictEqual(worktrees.prBaseFor(card), 'main', 'its PR is the workspace PR, targeting the workspace base');

  const second = tasks.createTask({ repoId: repo.id, prompt: 'more shared work', worktreeId: wt.id, useWorktree: false });
  assert.match(worktrees.busyReason(second, (tid: string) => tid === card.id) || '', /Another card is running/);
  assert.strictEqual(worktrees.busyReason(second, never), null);
});

test('worktrees: reorder saves the given order and refuses a mismatched id set', () => {
  const wt = (id: string) => ({ id, repoId: 'order', name: id, branch: id, path: `/tmp/${id}` });
  const other = { id: 'order', path: '/tmp/order', name: 'order', branch: 'main', addedAt: '', worktrees: ['a', 'b', 'c'].map(wt) } as unknown as Repo;
  const ids = () => other.worktrees!.map((w) => w.id);
  worktrees.reorder(other, ['c', 'a', 'b']);
  assert.deepStrictEqual(ids(), ['c', 'a', 'b']);
  for (const bad of [['a', 'b'], ['a', 'b', 'nope'], ['a', 'a', 'b'], [], undefined, 'abc']) {
    assert.throws(() => worktrees.reorder(other, bad), (e: { code: number }) => e.code === 400);
  }
  assert.deepStrictEqual(ids(), ['c', 'a', 'b'], 'a refused reorder changes nothing');
});

test('worktrees: unknown worktree ids are refused on create', () => {
  assert.throws(() => tasks.createTask({ repoId: repo.id, prompt: 'x', worktreeId: 'nope' }), /Unknown worktree/);
});

test('worktrees: a stacked card is cut from the workspace branch and its PR targets it', async () => {
  const wt = repo.worktrees![0];
  commit(wt.path, 'b.txt', 'billing\n', 'billing base');
  const card = tasks.createTask({ repoId: repo.id, prompt: 'invoices', title: 'Invoices', worktreeId: wt.id, useWorktree: true });
  assert.strictEqual(card.baseBranch, 'feat/billing', 'the base defaults to the workspace branch');
  assert.strictEqual(worktrees.prBaseFor(card), 'feat/billing');

  await worktrees.prepareCheckout(card, 'invoices');
  assert.ok(card.worktreePath && card.worktreePath !== wt.path, 'it gets its own child worktree');
  assert.strictEqual(card.baseSha, sh(wt.path, 'rev-parse', 'HEAD'), 'records the commit it was cut from');
  assert.ok(fs.existsSync(path.join(card.worktreePath, 'b.txt')), 'it starts from the workspace branch');

  const block = addons.instructionsFor(['pull_request'], { prBase: worktrees.prBaseFor(card) });
  assert.match(block, /--base feat\/billing/, 'the PR instruction names the parent branch');
  assert.doesNotMatch(addons.instructionsFor(['pull_request']), /--base/, 'no base, no flag');
});

test('worktrees: restack replays a stacked card onto its moved parent and records the new base', async () => {
  const wt = repo.worktrees![0];
  const card = store.db.tasks.find((t: { title: string }) => t.title === 'Invoices');
  commit(card.worktreePath, 'c.txt', 'invoice\n', 'invoices');
  commit(wt.path, 'd.txt', 'parent moved\n', 'parent moves on');

  assert.deepStrictEqual(worktrees.stackOrder(wt).map((t: { id: string }) => t.id), [card.id]);
  const [row] = await worktrees.restack(wt, never);
  assert.strictEqual(row.status, 'rebased', JSON.stringify(row));
  assert.strictEqual(card.baseSha, sh(wt.path, 'rev-parse', 'HEAD'));
  assert.ok(fs.existsSync(path.join(card.worktreePath, 'd.txt')), 'the parent\'s new commit is under the card');
  assert.ok(fs.existsSync(path.join(card.worktreePath, 'c.txt')), 'the card keeps its own commit');

  const [again] = await worktrees.restack(wt, never);
  assert.strictEqual(again.status, 'up-to-date');
});

test('worktrees: restack aborts a conflicting rebase and leaves the checkout clean', async () => {
  const wt = repo.worktrees![0];
  const card = store.db.tasks.find((t: { title: string }) => t.title === 'Invoices');
  commit(card.worktreePath, 'a.txt', 'card side\n', 'card edits a');
  commit(wt.path, 'a.txt', 'parent side\n', 'parent edits a');
  const before = sh(card.worktreePath, 'rev-parse', 'HEAD');

  const [row] = await worktrees.restack(wt, never);
  assert.strictEqual(row.status, 'conflict');
  assert.strictEqual(sh(card.worktreePath, 'rev-parse', 'HEAD'), before, 'the branch did not move');
  assert.strictEqual(sh(card.worktreePath, 'status', '--porcelain'), '', 'no half-finished rebase is left behind');

  const [skipped] = await worktrees.restack(wt, (tid: string) => tid === card.id);
  assert.strictEqual(skipped.status, 'skipped', 'a live card is never rebased under its run');
});

test('worktrees: sync reports a branch the remote does not have', async () => {
  const wt = repo.worktrees![0];
  const remote = path.join(ROOT, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  sh(REPO, 'remote', 'add', 'origin', remote);
  assert.deepStrictEqual(await worktrees.sync(wt), { status: 'missing' });
  sh(wt.path, 'push', '-q', 'origin', 'feat/billing');
  assert.deepStrictEqual(await worktrees.sync(wt), { status: 'up-to-date' });
});

test('worktrees: remove refuses live cards and dirty checkouts, then unlinks every card', async () => {
  const wt = repo.worktrees![0];
  const shared = store.db.tasks.find((t: { prompt: string }) => t.prompt === 'shared work');
  await assert.rejects(worktrees.remove(repo, wt, { isLive: (tid: string) => tid === shared.id }),
    (e: { code: number }) => e.code === 409);

  fs.writeFileSync(path.join(wt.path, 'dirty.txt'), 'x');
  await assert.rejects(worktrees.remove(repo, wt, { isLive: never }), /uncommitted changes/);

  await worktrees.remove(repo, wt, { force: true, isLive: never });
  assert.ok(!fs.existsSync(wt.path), 'the checkout is gone');
  assert.ok(await git.branchExists(REPO, 'feat/billing'), 'the branch stays');
  assert.strictEqual(repo.worktrees, undefined, 'the key goes away with the last workspace');
  assert.strictEqual(shared.worktreeId, null);
  assert.strictEqual(shared.worktreePath, null, 'a shared card drops the path it never owned');
  const stacked = store.db.tasks.find((t: { title: string }) => t.title === 'Invoices');
  assert.ok(stacked.worktreePath && fs.existsSync(stacked.worktreePath), 'a stacked card keeps its own worktree');
});

test('worktrees: an existing branch can be opened as a workspace', async () => {
  const wt = await worktrees.create(repo, { branch: 'feat/billing' });
  assert.strictEqual(sh(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/billing');
  assert.ok(fs.existsSync(path.join(wt.path, 'd.txt')), 'it checks out the branch as it is');
  await worktrees.remove(repo, wt, { isLive: never });
});

test('worktrees: renaming changes only the label, and an empty name goes back to the branch', async () => {
  const wt = await worktrees.create(repo, { branch: 'feat/a-very-long-branch-name' });
  const { path: wtPath, branch } = wt;
  assert.strictEqual(worktrees.update(repo, wt, { name: '  Short  ' }).name, 'Short');
  assert.strictEqual(wt.branch, branch);
  assert.strictEqual(wt.path, wtPath);
  worktrees.update(repo, wt, { mergeStrategy: 'squash' });
  assert.strictEqual(wt.name, 'Short', 'an update without a name keeps it');
  assert.strictEqual(worktrees.update(repo, wt, { name: ' ' }).name, branch);
  await worktrees.remove(repo, wt, { isLive: never });
});

test('worktrees: a branch only on origin becomes a local branch that tracks it', async () => {
  const other = path.join(ROOT, 'other');
  execFileSync('git', ['clone', '-q', path.join(ROOT, 'remote.git'), other]);
  sh(other, 'checkout', '-q', '-b', 'feat/remote');
  commit(other, 'r.txt', 'from elsewhere\n', 'pushed by a teammate');
  sh(other, 'push', '-q', 'origin', 'feat/remote');
  await git.fetchOrigin(REPO);

  const listed = await git.branchCandidates(REPO);
  assert.ok(listed.remote.includes('feat/remote'), 'listed as only on origin');
  assert.ok(!listed.local.some((b: { name: string }) => b.name === 'feat/remote'));

  const wt = await worktrees.create(repo, { branch: 'feat/remote', base: 'main' });
  assert.ok(fs.existsSync(path.join(wt.path, 'r.txt')), 'the teammate\'s commit is there, not a new empty branch');
  assert.strictEqual(sh(wt.path, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/feat/remote');
  assert.strictEqual(wt.baseBranch, 'main');
  assert.ok(!wt.adopted);
  await worktrees.remove(repo, wt, { isLive: never });
});

test('worktrees: the branch checked out in the repo root is refused with a clear message', async () => {
  await assert.rejects(worktrees.create(repo, { branch: 'main' }),
    (e: { code: number; message: string }) => e.code === 409 && /repo root/.test(e.message));
});

test('worktrees: a worktree made outside Ployd is adopted, and Remove leaves it on disk', async () => {
  const outside = path.join(ROOT, 'outside');
  sh(REPO, 'worktree', 'add', '-q', '-b', 'feat/outside', outside);
  const listed = await git.branchCandidates(REPO);
  assert.strictEqual(listed.local.find((b: { name: string }) => b.name === 'feat/outside')?.checkedOutAt, outside);

  const wt = await worktrees.create(repo, { branch: 'feat/outside' });
  assert.strictEqual(wt.path, outside, 'the existing checkout is used as it is');
  assert.strictEqual(wt.adopted, true);

  fs.writeFileSync(path.join(outside, 'wip.txt'), 'work in progress');
  await worktrees.remove(repo, wt, { isLive: never });
  assert.ok(fs.existsSync(path.join(outside, 'wip.txt')), 'the checkout and its changes stay');
  assert.ok(!(repo.worktrees || []).some((w) => w.id === wt.id), 'only the record goes');
});

test('worktrees: a card\'s own worktree cannot become a workspace', async () => {
  const stacked = store.db.tasks.find((t: { title: string }) => t.title === 'Invoices');
  await assert.rejects(worktrees.create(repo, { branch: stacked.branch }),
    (e: { code: number; message: string }) => e.code === 409 && /card's own worktree/.test(e.message));
});

test('conflicts: the resolve prompt names the branch the PR targets', () => {
  const conflicts = require('../server/conflicts');
  assert.match(conflicts.conflictPrompt('feat/billing'), /conflicts with feat\/billing/);
  assert.match(conflicts.CONFLICT_PROMPT, /conflicts with main/);
});

test.after(() => {
  store.flush?.();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

test('worktrees: a checkout deleted outside Ployd is marked missing and blocks work in it', async () => {
  const wt = await worktrees.create(repo, { branch: 'feat/gone' });
  const shared = tasks.createTask({ repoId: repo.id, prompt: 'shared', worktreeId: wt.id, useWorktree: false });
  const stacked = tasks.createTask({ repoId: repo.id, prompt: 'stacked', worktreeId: wt.id, useWorktree: true });
  assert.strictEqual(worktrees.refreshMissing(), false, 'a present checkout is not flagged');
  assert.strictEqual(wt.missing, undefined);

  // Deleted by hand, the way a user or another tool would.
  fs.rmSync(wt.path, { recursive: true, force: true });
  assert.strictEqual(worktrees.refreshMissing(), true, 'the sweep notices the deleted checkout');
  assert.strictEqual(wt.missing, true);

  assert.throws(() => tasks.createTask({ repoId: repo.id, prompt: 'x', worktreeId: wt.id }),
    (e: { code: number }) => e.code === 409, 'no new card goes into a missing worktree');
  assert.strictEqual(worktrees.resolveInput(repo.id, wt.id, wt.id), wt, 'a card already there can keep it (edits still work)');
  assert.match(worktrees.busyReason(shared, never) || '', /no longer exists/, 'a shared card cannot run');
  assert.match(worktrees.busyReason(stacked, never) || '', /no longer exists/, 'a stacked card cannot be cut from it');
  await assert.rejects(worktrees.prepareCheckout(shared, 'shared'), (e: { code: number }) => e.code === 409);
  await assert.rejects(worktrees.sync(wt), (e: { code: number }) => e.code === 409);
  await assert.rejects(worktrees.openPr(wt), (e: { code: number }) => e.code === 409);
  await assert.rejects(worktrees.create(repo, { branch: 'feat/gone' }), /Remove it from Ployd first/);

  // Removing it still works with the checkout gone; the cards stay, unlinked.
  await worktrees.remove(repo, wt, { isLive: never });
  assert.ok(!worktrees.list(repo).some((w: { id: string }) => w.id === wt.id));
  assert.strictEqual(shared.worktreeId, null);
  assert.strictEqual(stacked.worktreeId, null);
});

test('stacking: a card stacked on another waits for it, then is cut from its branch', async () => {
  const api = tasks.createTask({ repoId: repo.id, prompt: 'add the endpoint', title: 'Stack API', useWorktree: true });
  const ui = tasks.createTask({ repoId: repo.id, prompt: 'call the endpoint', title: 'Stack UI', useWorktree: true });
  ui.stackedOn = api.id;

  assert.match(worktrees.busyReason(ui, never) || '', /stacked on "Stack API", which has not finished/);
  assert.match(worktrees.busyReason(ui, (tid: string) => tid === api.id) || '', /still running/);

  await worktrees.prepareCheckout(api, 'stack-api');
  commit(api.worktreePath, 'api.txt', 'endpoint\n', 'endpoint');
  api.status = 'validation';
  assert.strictEqual(worktrees.busyReason(ui, never), null, 'a parent in Validation lets it run');
  assert.match(worktrees.stackWaitReason(ui, never, { merged: true }) || '', /not merged yet/,
    'Autonomous Mode waits for the merge');

  await worktrees.prepareCheckout(ui, 'stack-ui');
  assert.strictEqual(ui.baseBranch, api.branch, 'cut from the parent\'s branch');
  assert.strictEqual(worktrees.prBaseFor(ui), api.branch, 'its PR targets the parent\'s branch');
  assert.ok(fs.existsSync(path.join(ui.worktreePath, 'api.txt')), 'it starts with the parent\'s work');
  assert.strictEqual(ui.baseSha, sh(api.worktreePath, 'rev-parse', 'HEAD'));
  assert.strictEqual(worktrees.stackParent(ui), null, 'once cut, the link no longer decides anything');
});

test('stacking: a parent that is done hands its own base down, past every done card', () => {
  const base = tasks.createTask({ repoId: repo.id, prompt: 'x', title: 'Done base', useWorktree: true });
  Object.assign(base, { status: 'done', branch: 'ployd/done-base', baseBranch: 'main' });
  const mid = tasks.createTask({ repoId: repo.id, prompt: 'y', title: 'Done mid', useWorktree: true });
  Object.assign(mid, { status: 'done', branch: 'ployd/done-mid', baseBranch: 'ployd/done-base' });
  assert.deepStrictEqual(worktrees.stackBase(mid), { base: 'main', merged: true });

  const open = tasks.createTask({ repoId: repo.id, prompt: 'z', title: 'In review', useWorktree: true });
  Object.assign(open, { status: 'validation', branch: 'ployd/in-review', baseBranch: 'ployd/done-base' });
  assert.deepStrictEqual(worktrees.stackBase(open), { base: 'ployd/in-review', merged: false });

  const child = tasks.createTask({ repoId: repo.id, prompt: 'w', useWorktree: true });
  child.stackedOn = 'deleted-task';
  assert.strictEqual(worktrees.busyReason(child, never), null, 'a deleted parent no longer holds it back');
});
