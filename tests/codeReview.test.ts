/*
 * The configurable Code Review stage: its settings, the prompt they produce, and
 * whole reviews run on fake `codex` / `grok` CLIs with `gh` stubbed.
 */
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ployd-review-'));
process.env.PLOYD_DATA_DIR = path.join(ROOT, 'data');
const REPO = path.join(ROOT, 'repo');
fs.mkdirSync(REPO, { recursive: true });

const REPLY = [
  '@@PLOYD_COMMENT_START@@', '**Not yet.** "quotes" and', 'a new line.', '@@PLOYD_COMMENT_END@@',
  '@@PLOYD_REVIEW_START@@', '{"grade":2,"summary":"needs work","blockers":["null check"]}', '@@PLOYD_REVIEW_END@@',
].join('\n');

// Each fake prints its backend's documented stream, and records its argv.
function fakeCli(name: string, events: object[]): string {
  const file = path.join(ROOT, name);
  fs.writeFileSync(file, `#!${process.execPath}
require('fs').writeFileSync(${JSON.stringify(path.join(ROOT, `${name}.argv`))}, JSON.stringify(process.argv.slice(2)));
process.stdin.resume();
process.stdin.on('end', () => {
  for (const e of ${JSON.stringify(events)}) process.stdout.write(JSON.stringify(e) + '\\n');
});
`, { mode: 0o755 });
  return file;
}
process.env.CODEX_BIN = fakeCli('codex', [
  { type: 'thread.started', thread_id: 'review-thread' },
  { type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'Reading the diff.' } },
  { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: REPLY } },
  { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } },
]);
process.env.GROK_BIN = fakeCli('grok', [
  // Cut inside a marker: the chunks must be joined with nothing between them.
  { type: 'text', data: REPLY.slice(0, 10) },
  { type: 'text', data: REPLY.slice(10) },
  { type: 'end', sessionId: 'review-session', usage: { input_tokens: 10, output_tokens: 5 } },
]);
process.env.CLAUDE_BIN = path.join(ROOT, 'no-such-claude');

const store = require('../server/store');
const github = require('../server/github');
const runner = require('../server/runner');
const reviewer = require('../server/reviewer');
const settings = require('../server/reviewSettings');

test.after(() => {
  store.flush(); // drops the debounced save, which would otherwise hit a deleted folder
  fs.rmSync(ROOT, { recursive: true, force: true });
});

function mkTask(id: string, extra: Record<string, unknown> = {}) {
  return {
    id, title: id, prompt: 'do it', repoId: 'r', repoName: 'R', repoPath: REPO, agent: 'claude',
    addons: [], personas: [], autoCodeReview: false, useWorktree: false, worktreePath: null, branch: 'ployd/x',
    model: 'opus', permissionMode: 'acceptEdits', allowedTools: '', promptPermissions: false,
    status: 'validation', sessionId: 'impl', resolvedModel: 'claude-opus', costUsd: 0, modelUsage: {}, runCount: 1,
    activeSubagents: 0, lastOutcome: null, lastError: null, codeReview: null, ...extra,
  };
}

interface GhCall { args: string[]; input?: string }

// Review `task` with the given settings, `gh` stubbed; resolves once it settled.
async function review(task: ReturnType<typeof mkTask>, patch: object): Promise<GhCall[]> {
  const calls: GhCall[] = [];
  const prev = store.db.settings.codeReview;
  store.db.settings.codeReview = { ...settings.DEFAULTS, ...patch };
  github._setGhRunner(async (_cwd: string, args: string[], input?: string) => {
    calls.push({ args, input });
    const out = args[1] === 'list' ? JSON.stringify([{ number: 7, state: 'OPEN', baseRefName: 'main' }])
      : args[1] === 'comment' ? 'https://github.com/o/r/pull/7#issuecomment-1\n' : '';
    return { err: null, stdout: out, stderr: '' };
  });
  try {
    runner.codeReview(task, { number: 7, title: 'x', url: '', state: 'open', isDraft: false, updatedAt: null, base: 'main' });
    const start = Date.now();
    while (runner.isRunning(task.id)) {
      if (Date.now() - start > 8000) throw new Error('the review never ended');
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 100)); // the label and the comment are fire-and-forget
  } finally {
    github._setGhRunner(null);
    store.db.settings.codeReview = prev;
  }
  return calls;
}

test('reviewSettings: merge takes a partial patch and refuses invalid values', () => {
  const ok = (cur: object, patch: object) => settings.merge(cur, patch).settings;
  const base = settings.DEFAULTS;
  assert.deepStrictEqual(ok(base, { trigger: 'always' }), { ...base, trigger: 'always' }, 'other keys are kept');
  assert.strictEqual(ok({ ...base, model: 'opus' }, { agent: 'codex' }).model, 'task', 'a new backend resets the model');
  assert.strictEqual(ok(base, { agent: 'codex', model: 'gpt-5.6-sol' }).model, 'gpt-5.6-sol');
  assert.strictEqual(ok(base, { agent: 'task', model: 'opus' }).model, 'task', 'no single model fits every backend');
  for (const bad of [null, [], { trigger: 'x' }, { agent: 'gemini' }, { strategy: 'x' }, { model: '--yolo' }, { model: '' },
    { model: 'a\nb' }, { instructions: 'x'.repeat(4001) }, { instructions: 5 }, { postComment: 'yes' }, { labelPr: 1 }]) {
    assert.ok('error' in settings.merge(base, bad), `${JSON.stringify(bad)?.slice(0, 40)} is refused`);
  }
});

test('reviewSettings: sanitize fills in what db.json lacks and drops only what is invalid', () => {
  assert.deepStrictEqual(settings.sanitize(undefined), settings.DEFAULTS, 'an older db.json gets the old behavior');
  const s = settings.sanitize({ model: 'gpt-5.6-sol', agent: 'codex', strategy: 'nope', postComment: false });
  assert.deepStrictEqual(s, { ...settings.DEFAULTS, agent: 'codex', model: 'gpt-5.6-sol', postComment: false });
});

test('reviewSettings: the trigger decides which finished runs are reviewed', () => {
  const at = (trigger: string, autoCodeReview: boolean) => settings.autoReviews({ autoCodeReview }, { ...settings.DEFAULTS, trigger });
  assert.deepStrictEqual([at('off', true), at('task', true), at('task', false), at('always', false)], [false, true, false, true]);
});

test('reviewSettings: a task model never leaks to another backend', () => {
  const who = (task: object, patch: object = {}) => settings.reviewerFor(task, { ...settings.DEFAULTS, ...patch });
  assert.deepStrictEqual(who({ agent: 'claude', model: 'opus' }), { agent: 'claude', model: 'opus' });
  assert.deepStrictEqual(who({ model: 'opus' }), { agent: 'claude', model: 'opus' }, 'an unset agent is Claude');
  assert.deepStrictEqual(who({ agent: 'codex', model: 'gpt-5.6-sol' }), { agent: 'claude', model: 'default' });
  assert.deepStrictEqual(who({ agent: 'codex', model: 'gpt-5.6-sol' }, { agent: 'task' }), { agent: 'codex', model: 'gpt-5.6-sol' });
  assert.deepStrictEqual(who({ agent: 'claude', model: 'opus' }, { agent: 'grok', model: 'grok-4.5' }), { agent: 'grok', model: 'grok-4.5' });
});

test('reviewer: the prompt follows the strategy, the instructions and who posts', () => {
  const pr = { number: 7, title: 'x', base: 'main' };
  const p = (o: object, prInfo: object = pr) => reviewer.metaPrompt({ title: 't', prompt: 'p', branch: 'ployd/x' }, prInfo, o);
  assert.strictEqual(new Set(['quick', 'standard', 'deep'].map((strategy) => p({ strategy }))).size, 3);
  assert.ok(p({ instructions: 'Mind the SQL' }).includes('Mind the SQL'));
  assert.ok(!p({}).includes('INSTRUCTIONS FROM THE DEVELOPER'), 'no empty section');
  assert.ok(!p({ postComment: false }).includes('gh pr comment'));
  const noGh = p({ hasGh: false });
  assert.ok(noGh.includes(reviewer.COMMENT_START) && !noGh.includes('gh pr comment'), 'it hands the review back');
  assert.ok(noGh.includes('git diff origin/main...ployd/x'), 'and reads the change with local git');
  assert.ok(!p({ hasGh: false }, { ...pr, base: 'a;rm -rf ~' }).includes('rm -rf'), 'an odd base name stays out of the command');
  assert.ok(!p({ hasGh: false, postComment: false }).includes(reviewer.COMMENT_START));
});

test('codex and grok review args are read-only and never resume', () => {
  const codex = require('../server/agents/codex').reviewArgs({ model: 'gpt-5.6-sol' });
  assert.strictEqual(codex[codex.indexOf('--sandbox') + 1], 'read-only');
  assert.strictEqual(codex[codex.indexOf('-m') + 1], 'gpt-5.6-sol');
  assert.ok(!codex.includes('resume'));
  const grok = require('../server/agents/grok').reviewArgs({ model: 'default' });
  assert.strictEqual(grok[grok.indexOf('--sandbox') + 1], 'read-only');
  assert.strictEqual(grok[grok.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(!grok.includes('-m') && !grok.includes('--resume') && !grok.includes('--allow'));
});

for (const agent of ['codex', 'grok']) {
  test(`runner: ${agent} reviews a Claude task, and the server posts its comment`, async () => {
    const task = mkTask(`rv-${agent}`);
    const calls = await review(task, { agent, model: 'some-model' });
    const argv = JSON.parse(fs.readFileSync(path.join(ROOT, `${agent}.argv`), 'utf8'));
    assert.strictEqual(argv[argv.indexOf('-m') + 1], 'some-model');

    const cr = task.codeReview as unknown as Record<string, unknown>;
    assert.strictEqual(cr.grade, 2);
    assert.deepStrictEqual(cr.reviewer, { agent, model: 'some-model' });
    assert.strictEqual(cr.commentUrl, 'https://github.com/o/r/pull/7#issuecomment-1', 'linked from the card');
    const posted = calls.filter((c) => c.args[1] === 'comment');
    assert.deepStrictEqual(posted, [{ args: ['pr', 'comment', '7', '--body-file', '-'], input: '**Not yet.** "quotes" and\na new line.' }]);
    assert.ok(calls.some((c) => c.args.includes('--add-label') && c.args.includes('mergeable/2')));

    assert.strictEqual(task.status, 'validation');
    assert.strictEqual(task.sessionId, 'impl', 'follow-ups still resume the implementing session');
    assert.strictEqual(task.resolvedModel, 'claude-opus', 'the card still names the implementing model');
    assert.deepStrictEqual(Object.keys(task.modelUsage), ['some-model'], 'the tokens go to the model that spent them');
  });
}

test('runner: with the comment and the label off, the PR is not touched', async () => {
  const task = mkTask('rv-quiet');
  const calls = await review(task, { agent: 'codex', postComment: false, labelPr: false });
  assert.strictEqual((task.codeReview as unknown as { grade: number }).grade, 2, 'the grade is still on the card');
  assert.deepStrictEqual(calls, []);
});

test('runner: a reviewer CLI that is not installed leaves the task in validation', async () => {
  const task = mkTask('rv-missing');
  await review(task, { agent: 'claude' });
  assert.strictEqual(task.status, 'validation', 'the work itself did not fail');
  assert.strictEqual(task.lastOutcome, 'review-error');
  assert.match(String(task.lastError), /Failed to launch claude/);
});

test('api: PATCH /api/settings updates codeReview, and off refuses a manual review', async () => {
  const { app } = require('../server/index');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const patch = (codeReview: unknown) => fetch(`${base}/api/settings`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ codeReview }),
  });
  const task = mkTask('rv-off');
  const prevTasks = store.db.tasks;
  store.db.tasks = [task];
  try {
    assert.strictEqual((await patch({ strategy: 'nope' })).status, 400);
    const res = await patch({ trigger: 'off', strategy: 'deep' });
    assert.deepStrictEqual((await res.json()).codeReview, { ...settings.DEFAULTS, trigger: 'off', strategy: 'deep' });
    const refused = await fetch(`${base}/api/tasks/rv-off/code-review`, { method: 'POST' });
    assert.strictEqual(refused.status, 409);
    assert.match((await refused.json()).error, /turned off/);
  } finally {
    store.db.tasks = prevTasks;
    store.db.settings.codeReview = { ...settings.DEFAULTS };
    await new Promise((r) => server.close(r));
  }
});
