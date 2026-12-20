import test from 'node:test';
import assert from 'node:assert';
import os from 'os';
import path from 'path';
import fs from 'fs';

// GitHub plugin: PR conversations (server/githubReview.ts, server/pr-threads.ts
// and the /api/tasks/:id/pr/* routes). `gh` is stubbed through
// github._setGhRunner, so nothing here spawns a process or reaches GitHub.
process.env.PLOYD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ployd-ghreview-test-'));

const store = require('../server/store');
const github = require('../server/github');
const githubReview = require('../server/githubReview');
const prThreads = require('../server/pr-threads');
const bus = require('../server/bus');

// ---------- fixtures ----------

const THREADS_PAYLOAD = {
  data: {
    repository: {
      pullRequest: {
        reviewThreads: {
          nodes: [
            {
              id: 'PRRT_open1', isResolved: false, isOutdated: false, path: 'src/a.ts', line: 12, originalLine: 10, diffSide: 'RIGHT',
              comments: { nodes: [
                { id: 'c1', author: { login: 'alice' }, body: 'Rename this\nplease', createdAt: '2026-01-01T00:00:00Z', url: 'https://github.com/o/r/pull/7#discussion_r1', diffHunk: '@@ -1,3 +1,4 @@\n-old\n+new' },
                { id: 'c2', author: null, body: 'agreed', createdAt: '2026-01-02T00:00:00Z', url: 'https://github.com/o/r/pull/7#discussion_r2', diffHunk: '' },
              ] },
            },
            { id: 'PRRT_done', isResolved: true, isOutdated: false, path: 'src/b.ts', line: null, originalLine: 3, diffSide: 'RIGHT', comments: { nodes: [] } },
            { id: 'PRRT_stale', isResolved: false, isOutdated: true, path: 'src/c.ts', line: null, originalLine: 8, diffSide: 'LEFT', comments: { nodes: [] } },
            { id: 'bad id!', isResolved: false, isOutdated: false, path: 'x', comments: { nodes: [] } },
          ],
        },
      },
    },
  },
};

const VIEW_PAYLOAD = {
  number: 7, url: 'https://github.com/o/r/pull/7', title: 'Add things', state: 'OPEN', isDraft: false,
  author: { login: 'bob' }, baseRefName: 'main', headRefName: 'ployd/things', reviewDecision: 'CHANGES_REQUESTED',
  comments: [{ id: 'IC_1', author: { login: 'carol' }, body: 'Looks close', createdAt: '2026-01-03T00:00:00Z', url: 'https://github.com/o/r/pull/7#issuecomment-1' }],
  reviews: [
    { id: 'PRR_1', author: { login: 'alice' }, state: 'CHANGES_REQUESTED', body: 'See inline', submittedAt: '2026-01-01T00:00:00Z', url: 'u' },
    { id: 'PRR_2', author: { login: 'dave' }, state: 'APPROVED', body: '', submittedAt: '2026-01-04T00:00:00Z', url: 'u' },
  ],
};

type Call = { cwd: string | undefined; args: string[]; input?: string };
let calls: Call[] = [];
let failWith: { stderr: string } | null = null;

function stubGh(): void {
  github._setGhRunner(async (cwd: string | undefined, args: string[], input?: string) => {
    calls.push({ cwd, args, input });
    const ok = (o: unknown) => ({ err: null, stdout: JSON.stringify(o), stderr: '' });
    if (failWith) return { err: Object.assign(new Error('gh failed'), { code: 1 }), stdout: '', stderr: failWith.stderr };
    if (args[0] === 'pr' && args[1] === 'list') {
      return ok([{ number: 7, url: VIEW_PAYLOAD.url, state: 'OPEN', title: 'Add things', isDraft: false, updatedAt: 'x' }]);
    }
    if (args[0] === 'repo' && args[1] === 'view') return ok({ owner: { login: 'o' }, name: 'r' });
    if (args[0] === 'pr' && args[1] === 'view') return ok(VIEW_PAYLOAD);
    if (args[0] === 'api' && args.includes('--input')) return ok({ data: {} });
    if (args[0] === 'api') return ok(THREADS_PAYLOAD);
    if (args[0] === 'pr' && args[1] === 'comment') return { err: null, stdout: 'https://github.com/o/r/pull/7#issuecomment-2\n', stderr: '' };
    return { err: Object.assign(new Error('unexpected'), { code: 1 }), stdout: '', stderr: 'unexpected call' };
  });
}

// ---------- parsers ----------

test('githubReview: parseThreads normalizes threads and drops invalid ids', () => {
  const threads = githubReview.parseThreads(JSON.stringify(THREADS_PAYLOAD));
  assert.strictEqual(threads.length, 3, 'the node with a bad id is dropped');
  const [t] = threads;
  assert.strictEqual(t.id, 'PRRT_open1');
  assert.strictEqual(t.path, 'src/a.ts');
  assert.strictEqual(t.line, 12);
  assert.strictEqual(t.comments.length, 2);
  assert.strictEqual(t.comments[0].author, 'alice');
  assert.strictEqual(t.comments[1].author, 'ghost', 'a deleted user reads as ghost');
  assert.strictEqual(threads[1].line, null);
  assert.strictEqual(threads[1].originalLine, 3);
  assert.strictEqual(githubReview.parseThreads('not json'), null);
  assert.strictEqual(githubReview.parseThreads(JSON.stringify({ errors: [{ message: 'x' }] })), null);
});

test('githubReview: parseUnresolvedCount counts unresolved, non-outdated threads; null when unknown', () => {
  assert.strictEqual(githubReview.parseUnresolvedCount(JSON.stringify(THREADS_PAYLOAD)), 2,
    'open1 and the bad-id node are unresolved and current; resolved and outdated are not counted');
  const none = { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } };
  assert.strictEqual(githubReview.parseUnresolvedCount(JSON.stringify(none)), 0);
  assert.strictEqual(githubReview.parseUnresolvedCount(''), null, 'unparsable is unknown, never 0');
  assert.strictEqual(githubReview.parseUnresolvedCount(JSON.stringify({ data: { repository: null } })), null);
});

test('githubReview: parsePrView reads the header, comments and only reviews with a body', () => {
  const v = githubReview.parsePrView(JSON.stringify(VIEW_PAYLOAD));
  assert.strictEqual(v.pr.number, 7);
  assert.strictEqual(v.pr.state, 'open');
  assert.strictEqual(v.pr.author, 'bob');
  assert.strictEqual(v.pr.headRefName, 'ployd/things');
  assert.strictEqual(v.pr.reviewDecision, 'CHANGES_REQUESTED');
  assert.deepStrictEqual(v.comments.map((c: { author: string }) => c.author), ['carol']);
  assert.deepStrictEqual(v.reviews.map((r: { id: string }) => r.id), ['PRR_1'], 'an empty approval is left out');
  assert.strictEqual(githubReview.parsePrView('{}'), null);
  assert.deepStrictEqual(githubReview.parseRepoSlug('{"owner":{"login":"o"},"name":"r"}'), { owner: 'o', name: 'r' });
  assert.strictEqual(githubReview.parseRepoSlug('{"name":"r"}'), null);
});

test('githubReview: fetchConversation reports gh missing / not authed as a reason', async () => {
  github._setGhRunner(async () => ({ err: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }), stdout: '', stderr: '' }));
  githubReview._slugCache.clear();
  assert.strictEqual((await githubReview.fetchConversation('/nowhere', 7)).reason, 'gh-missing');
  github._setGhRunner(async () => ({ err: Object.assign(new Error('x'), { code: 4 }), stdout: '', stderr: 'You are not logged in to any GitHub hosts. Run gh auth login' }));
  assert.strictEqual((await githubReview.fetchConversation('/nowhere', 7)).reason, 'not-authed');
  assert.strictEqual(await githubReview.unresolvedCount('/nowhere', 7), null, 'a failed count is unknown');
  github._setGhRunner(null);
});

test('githubReview: queries pass every value as a variable, never in the query text', async () => {
  calls = [];
  failWith = null;
  stubGh();
  githubReview._slugCache.clear();
  const conv = await githubReview.fetchConversation('/repo', 7);
  assert.ok(!conv.reason, 'conversation fetched');
  const gql = calls.find((c) => c.args[0] === 'api');
  assert.ok(gql);
  assert.ok(gql!.args.includes('owner=o') && gql!.args.includes('name=r') && gql!.args.includes('number=7'));
  const q = gql!.args.find((a) => a.startsWith('query='))!;
  assert.ok(!q.includes('"o"') && !/\b7\b/.test(q), 'no value is interpolated into the query');

  calls = [];
  await githubReview.replyToThread('/repo', 'PRRT_open1', 'hello "there" $(rm -rf /)');
  const reply = calls[0];
  assert.deepStrictEqual(reply.args, ['api', 'graphql', '--input', '-'], 'a body travels on stdin, not argv');
  const sent = JSON.parse(reply.input!);
  assert.deepStrictEqual(sent.variables, { threadId: 'PRRT_open1', body: 'hello "there" $(rm -rf /)' });
  assert.ok(sent.query.includes('addPullRequestReviewThreadReply'));

  calls = [];
  await githubReview.commentOnPr('/repo', 7, 'a comment');
  assert.deepStrictEqual(calls[0].args, ['pr', 'comment', '7', '--body-file', '-']);
  assert.strictEqual(calls[0].input, 'a comment');
  github._setGhRunner(null);
});

// ---------- validators ----------

test('githubReview: threadId and body validators', () => {
  assert.ok(githubReview.validThreadId('PRRT_kwDOAbc-12_=='));
  for (const bad of ['', 'a b', '../x', 'a/b', 'x;y', 'é', null, 42]) {
    assert.ok(!githubReview.validThreadId(bad), `refuses ${JSON.stringify(bad)}`);
  }
  assert.strictEqual(githubReview.bodyError('fine\nmultiline\r\n\twith tab'), null);
  assert.ok(githubReview.bodyError(''));
  assert.ok(githubReview.bodyError('   \n'));
  assert.ok(githubReview.bodyError(42));
  assert.ok(githubReview.bodyError('x'.repeat(githubReview.MAX_BODY + 1)));
  assert.strictEqual(githubReview.bodyError('x'.repeat(githubReview.MAX_BODY)), null);
  assert.ok(githubReview.bodyError('bell\u0007'), 'control characters are refused');
  assert.ok(githubReview.bodyError('esc\u001b[31m'), 'escape sequences are refused');
  assert.ok(githubReview.bodyError('c1\u009b'), 'C1 controls are refused');
});

// ---------- agent prompts ----------

test('githubReview: agent prompts carry the comment and forbid replying or resolving on GitHub', () => {
  const [thread] = githubReview.parseThreads(JSON.stringify(THREADS_PAYLOAD));
  const pr = githubReview.parsePrView(JSON.stringify(VIEW_PAYLOAD)).pr;
  const followup = githubReview.threadPrompt(thread, pr, 'followup');
  assert.ok(followup.includes('src/a.ts:12'), 'file and line');
  assert.ok(followup.includes('+new'), 'the diff hunk');
  assert.ok(followup.includes('@alice wrote:') && followup.includes('Rename this\nplease'), 'comment bodies with authors');
  assert.ok(followup.includes('https://github.com/o/r/pull/7#discussion_r1'), 'the GitHub URL');
  assert.ok(followup.endsWith('Address this review comment, commit and push to the PR branch. Do not reply to or resolve the thread on GitHub; the user does that from Ployd.'));

  const task = githubReview.threadPrompt(thread, pr, 'task');
  assert.ok(task.includes('ployd/things'), 'a new card is told the PR branch');
  assert.ok(task.includes('Do not reply to or resolve the thread on GitHub'));

  const view = githubReview.withPrompts({ pr, threads: [thread], comments: [], reviews: [] });
  assert.ok(view.threads[0].prompts.followup.includes('Do not reply to or resolve'));
  const c = githubReview.commentPrompt({ author: 'carol', body: 'Looks close', url: '' }, pr, 'followup');
  assert.ok(c.includes('@carol wrote:') && c.includes('Do not reply to or resolve'));
});

// ---------- routes ----------

test('routes: 400 without the plugin; 404 for a thread not on the task\'s PR; writes go through', async () => {
  const index = require('../server/index');
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ployd-ghreview-repo-'));
  const task = {
    id: 'ghtask0001', repoId: 'r-gh', repoPath: repoDir, title: 'Things', prompt: 'p', status: 'validation',
    branch: 'ployd/things', createdAt: store.now(), updatedAt: store.now(),
  };
  store.db.tasks.push(task);
  const prev = store.db.settings.installedPlugins;
  calls = [];
  failWith = null;
  stubGh();
  githubReview._slugCache.clear();
  const { server, port } = await index.start(0);
  const base = `http://127.0.0.1:${port}/api/tasks/${task.id}/pr`;
  const post = (p: string, body?: unknown) => fetch(base + p, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  try {
    store.db.settings.installedPlugins = [];
    assert.strictEqual((await fetch(`${base}/conversation`)).status, 400);
    assert.strictEqual((await post('/threads/PRRT_open1/reply', { body: 'hi' })).status, 400);
    assert.strictEqual((await post('/threads/PRRT_open1/resolve')).status, 400);
    assert.strictEqual((await post('/threads/PRRT_open1/unresolve')).status, 400);
    assert.strictEqual((await post('/comments', { body: 'hi' })).status, 400);
    assert.strictEqual((await post('/threads/bad%20id/resolve')).status, 400, 'the plugin gate comes before the id check');
    assert.strictEqual(calls.length, 0, 'no gh call while the plugin is not installed');

    store.db.settings.installedPlugins = ['github'];
    assert.strictEqual((await fetch(`http://127.0.0.1:${port}/api/tasks/nope/pr/conversation`)).status, 404);

    const conv = await (await fetch(`${base}/conversation`)).json();
    assert.strictEqual(conv.pr.number, 7);
    assert.strictEqual(conv.threads.length, 3);
    assert.ok(conv.threads[0].prompts.followup.includes('Do not reply to or resolve'));
    assert.strictEqual(calls[0].cwd, repoDir, 'gh runs in the task checkout');

    // Not on this PR, or not a valid id at all: 404, and nothing is written.
    calls = [];
    assert.strictEqual((await post('/threads/PRRT_elsewhere/resolve')).status, 404);
    assert.strictEqual((await post('/threads/PRRT_elsewhere/reply', { body: 'x' })).status, 404);
    assert.strictEqual((await post('/threads/bad%20id/resolve')).status, 404);
    assert.ok(!calls.some((c) => c.args.includes('--input')), 'no mutation ran');

    assert.strictEqual((await post('/threads/PRRT_open1/reply', { body: '' })).status, 400);
    assert.strictEqual((await post('/threads/PRRT_open1/reply', { body: 'bad\u0007' })).status, 400);
    assert.strictEqual((await post('/comments', { body: 'x'.repeat(65537) })).status, 400);

    calls = [];
    const r = await post('/threads/PRRT_open1/resolve');
    assert.strictEqual(r.status, 200);
    const mutation = calls.find((c) => c.args.includes('--input'));
    assert.ok(mutation && JSON.parse(mutation.input!).query.includes('resolveReviewThread'));
    assert.strictEqual(prThreads._counts.get(task.id), 2, 'the count is refreshed after a write');

    assert.strictEqual((await post('/threads/PRRT_done/unresolve')).status, 200);
    assert.strictEqual((await post('/threads/PRRT_open1/reply', { body: 'done' })).status, 200);
    assert.strictEqual((await post('/comments', { body: 'thanks' })).status, 200);

    // GET /api/state carries the count for a reconnecting board.
    const st = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
    assert.strictEqual(st.tasks.find((t: { id: string }) => t.id === task.id).unresolvedThreads, 2);

    // A shared card's branch is its workspace's: its PR is the workspace PR,
    // so the routes leave it to the workspace, like the other PR routes do.
    const shared = { ...task, id: 'ghtask0003', worktreeId: 'wt-1', useWorktree: false };
    store.db.tasks.push(shared);
    calls = [];
    const sbase = `http://127.0.0.1:${port}/api/tasks/${shared.id}/pr`;
    assert.deepStrictEqual(await (await fetch(`${sbase}/conversation`)).json(), { reason: 'shared' });
    const spost = (p: string, body?: unknown) => fetch(sbase + p, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
    });
    assert.strictEqual((await spost('/threads/PRRT_open1/resolve')).status, 409);
    assert.strictEqual((await spost('/threads/PRRT_open1/reply', { body: 'x' })).status, 409);
    assert.strictEqual((await spost('/comments', { body: 'x' })).status, 409);
    assert.strictEqual(calls.length, 0, 'no gh call for a shared card');

    // gh failing on a write is a 502 with gh's message.
    failWith = { stderr: 'GraphQL: Resource not accessible by integration' };
    const fail = await post('/comments', { body: 'x' });
    assert.strictEqual(fail.status, 502);
  } finally {
    failWith = null;
    store.db.settings.installedPlugins = prev;
    store.db.tasks = store.db.tasks.filter((t: { id: string }) => t.id !== task.id && t.id !== 'ghtask0003');
    github._setGhRunner(null);
    server.close();
  }
});

test('pr-threads: note/prune broadcast only on change, and nothing runs without the plugin', async () => {
  const prev = store.db.settings.installedPlugins;
  calls = [];
  failWith = null;
  stubGh();
  githubReview._slugCache.clear();
  const sent: { type: string; taskId?: string; unresolved?: number | null }[] = [];
  const unsub = bus.subscribe((e: { type: string; taskId?: string }) => { if (e.type === 'pr-threads' && e.taskId === 'ghtask0002') sent.push(e); });
  const task = { id: 'ghtask0002', repoPath: '/repo', status: 'validation', branch: 'b' };
  const pr = { number: 7, url: '', title: '', state: 'open', isDraft: false, updatedAt: null };
  try {
    store.db.settings.installedPlugins = [];
    await prThreads.note(task, pr);
    assert.strictEqual(calls.length, 0, 'no gh call while the plugin is not installed');
    assert.strictEqual(prThreads.get(task.id), undefined);

    store.db.settings.installedPlugins = ['github'];
    await prThreads.note(task, pr);
    assert.strictEqual(prThreads.get(task.id), 2);
    await prThreads.note(task, pr);
    assert.deepStrictEqual(sent.map((e) => e.unresolved), [2], 'an unchanged count is not re-broadcast');

    prThreads.prune(new Set());
    assert.strictEqual(prThreads.get(task.id), undefined, 'a task that left Validation is dropped');
    assert.deepStrictEqual(sent.map((e) => e.unresolved), [2, null], 'the drop is broadcast as null');

    await prThreads.note(task, { ...pr, state: 'merged' });
    assert.strictEqual(prThreads.get(task.id), undefined, 'a merged PR has no count');

    calls = [];
    await prThreads.note({ ...task, worktreeId: 'wt-1', useWorktree: false }, pr);
    assert.strictEqual(prThreads.get(task.id), undefined, 'a shared card is not counted');
    assert.strictEqual(calls.length, 0, 'and costs no gh call');
  } finally {
    unsub();
    store.db.settings.installedPlugins = prev;
    prThreads._counts.clear();
    github._setGhRunner(null);
  }
});

test('githubReview: threads are read page by page, following the cursor', async () => {
  const page = (nodes: unknown[], next: string | null) => JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: {
    pageInfo: { hasNextPage: !!next, endCursor: next }, nodes,
  } } } } });
  const thread = (id: string, resolved = false) => ({ id, isResolved: resolved, isOutdated: false, path: 'a', line: 1, comments: { nodes: [] } });
  const seen: string[][] = [];
  github._setGhRunner(async (_cwd: string | undefined, args: string[]) => {
    if (args[0] === 'repo') return { err: null, stdout: '{"owner":{"login":"o"},"name":"r"}', stderr: '' };
    if (args[0] === 'pr') return { err: null, stdout: JSON.stringify(VIEW_PAYLOAD), stderr: '' };
    seen.push(args);
    const after = args.find((a) => a.startsWith('after='));
    if (!after) return { err: null, stdout: page([thread('T1'), thread('T2', true)], 'CUR_1'), stderr: '' };
    if (after === 'after=CUR_1') return { err: null, stdout: page([thread('T3')], null), stderr: '' };
    return { err: Object.assign(new Error('x'), { code: 1 }), stdout: '', stderr: 'bad cursor' };
  });
  githubReview._slugCache.clear();
  assert.strictEqual(githubReview.parsePageInfo(page([], 'C')), 'C');
  assert.strictEqual(githubReview.parsePageInfo(page([], null)), null);
  try {
    assert.strictEqual(await githubReview.unresolvedCount('/repo', 7), 2, 'counted across both pages');
    assert.strictEqual(seen.length, 2);
    seen.length = 0;
    const conv = await githubReview.fetchConversation('/repo', 7);
    assert.deepStrictEqual(conv.threads.map((t: { id: string }) => t.id), ['T1', 'T2', 'T3'], 'a thread past the first page is visible');
  } finally {
    github._setGhRunner(null);
  }
});
