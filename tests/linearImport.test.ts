import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.PLOYD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ployd-linear-'));

/* eslint-disable @typescript-eslint/no-require-imports -- loaded after the data dir is set */
const store = require('../server/store');
const index = require('../server/index');
const linear = require('../server/linear');
const addons = require('../server/addons');
const autoStart = require('../server/autoStart');
const worktrees = require('../server/worktrees');
/* eslint-enable @typescript-eslint/no-require-imports */

const spec = (title: string, extra = {}) => ({ title, prompt: title, ready: false, complexity: 'standard', stackedOn: null, ...extra });
const grooming = (extra = {}) => ({
  id: store.id(), title: 'g', idea: 'i', repoId: 'r1', repoName: 'r', repoPath: '/tmp/r', target: 'backlog', branchName: 'ada/eng-1-x',
  linearIssue: { identifier: 'ENG-1', url: 'https://linear.app/a/issue/ENG-1' }, ...extra,
});
const spawn = (g: unknown, specs: unknown[]) => index._spawnGroomedTasks(g, specs).map((id: string) => store.getTask(id));

test.beforeEach(() => { store.db.tasks.length = 0; });
test.afterEach(() => autoStart._setDeps(null));

test('uniqueBranch numbers a name that is taken', () => {
  const taken = new Set(['a/x']);
  assert.deepStrictEqual([linear.uniqueBranch('a/x', taken), linear.uniqueBranch('a/x', taken), linear.uniqueBranch('b', taken)], ['a/x-2', 'a/x-3', 'b']);
});

test('just groom: one task gets the Linear branch and link, and does not start', () => {
  const [t] = spawn(grooming(), [spec('one')]);
  assert.strictEqual(t.branchName, 'ada/eng-1-x');
  assert.deepStrictEqual(t.linearIssue, { identifier: 'ENG-1', url: 'https://linear.app/a/issue/ENG-1' });
  assert.strictEqual(t.status, 'backlog');
  assert.strictEqual(t.autoStart, undefined);
  // The same issue imported again must not reuse the branch.
  assert.strictEqual(spawn(grooming(), [spec('again')])[0].branchName, 'ada/eng-1-x-2');
});

test('groom & work: every task is ready, flagged and on its own Linear branch', () => {
  const tasks = spawn(grooming({ startTasks: true }), [spec('one'), spec('two', { stackedOn: 0 })]);
  assert.deepStrictEqual(tasks.map((t: { branchName: string }) => t.branchName), ['ada/eng-1-x', 'ada/eng-1-x-2']);
  for (const t of tasks) {
    assert.strictEqual(t.status, 'ready');
    assert.strictEqual(t.autoStart, true);
    assert.strictEqual(t.linearIssue.partial, true);
  }
  const [raw] = spawn(grooming({ startTasks: true }), [spec('raw', { unstructured: true })]);
  assert.strictEqual(raw.status, 'backlog');
  assert.strictEqual(raw.autoStart, undefined, 'unparsed output is never started');
});

test('a grooming that is not from Linear keeps the old branch rule', () => {
  const g = grooming({ linearIssue: undefined });
  assert.deepStrictEqual(spawn(g, [spec('a'), spec('b')]).map((t: { branchName: string }) => t.branchName), [null, null]);
});

test('auto start: respects the session cap and the stack, and fires once', async () => {
  const [one, two] = spawn(grooming({ startTasks: true }), [spec('one'), spec('two', { stackedOn: 0 })]);
  const started: string[] = [];
  let full = true;
  autoStart._setDeps({
    atCapacity: () => full,
    isRunning: (id: string) => store.getTask(id).status === 'running',
    dispatch: async (t: { title: string; status: string }) => { started.push(t.title); t.status = 'running'; },
  });
  await autoStart.pump();
  assert.deepStrictEqual(started, [], 'no free slot');
  full = false;
  await autoStart.pump();
  assert.deepStrictEqual(started, ['one'], 'the stacked card waits for its parent');
  one.status = 'validation';
  await autoStart.pump();
  assert.deepStrictEqual(started, ['one', 'two']);
  two.status = 'ready'; // stopped by the user
  await autoStart.pump();
  assert.deepStrictEqual(started, ['one', 'two'], 'a stopped run does not restart');
});

test('auto start: leaves an Autonomous Mode repo alone, fails a card that cannot start, keeps a refused one', async () => {
  const [t] = spawn(grooming({ startTasks: true }), [spec('one')]);
  const base = { atCapacity: () => false, isRunning: () => false };
  autoStart._setDeps({ ...base, autonomousOwns: () => true, dispatch: async () => assert.fail('must not dispatch') });
  await autoStart.pump();
  assert.strictEqual(t.autoStart, true);

  autoStart._setDeps({ ...base, dispatch: async () => { throw new worktrees.WorktreeError(409, 'Task is already starting'); } });
  await autoStart.pump();
  assert.strictEqual(t.status, 'ready');

  t.autoStart = true;
  autoStart._setDeps({ ...base, dispatch: async () => { throw new Error('branch exists'); } });
  await autoStart.pump();
  assert.strictEqual(t.status, 'failed');
  assert.strictEqual(t.lastError, 'branch exists');
});

test('moving a card by hand clears auto start', async () => {
  const [t] = spawn(grooming({ startTasks: true }), [spec('one')]);
  const { server, port } = await index.start(0);
  try {
    const patch = (status: string) => fetch(`http://127.0.0.1:${port}/api/tasks/${t.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }),
    });
    await patch('ready');
    assert.strictEqual(t.autoStart, true, 'same status changes nothing');
    await patch('backlog');
    assert.strictEqual(t.autoStart, undefined);
  } finally {
    autoStart.stop();
    server.close();
  }
});

test('pull request add-on: Linear title and body format, closing the issue only from a lone PR', () => {
  const issue = { identifier: 'ENG-1', url: 'https://linear.app/a/issue/ENG-1' };
  const one = addons.instructionsFor(['pull_request'], { linearIssue: issue });
  assert.match(one, /`ENG-1` in the pull request title/);
  assert.match(one, /`Fixes \[ENG-1\]\(https:\/\/linear\.app\/a\/issue\/ENG-1\)`/);
  const part = addons.instructionsFor(['pull_request'], { linearIssue: { ...issue, partial: true } });
  assert.match(part, /`Part of \[ENG-1\]/);
  assert.ok(!part.includes('`Fixes ['));
  assert.ok(!addons.instructionsFor(['pull_request']).includes('Linear'));
});
