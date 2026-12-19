/*
 * GitHub plugin: a pull request's conversation — its review threads, its
 * conversation comments and its top-level review bodies — plus the few writes
 * the drawer offers on them (reply, resolve, unresolve, comment).
 *
 * Everything goes through the `gh` CLI via github.ts's `gh()` (execFile with an
 * argv array, never a shell), on the user's own `gh auth login`. No token is
 * stored. GraphQL queries are constant strings: every value travels as a
 * variable — an argv field (`-f`/`-F`) for ids and numbers, or the JSON body on
 * stdin (`--input -`) for anything carrying user text, which also keeps a long
 * reply clear of the OS argv limit. Nothing is ever interpolated into a query.
 *
 * This module knows nothing about tasks: every function takes a checkout (the
 * `gh` cwd) and a PR number, so a PR listed without a card can reuse it. The
 * task routes in index.ts resolve the PR server-side and check that a thread
 * belongs to it before writing.
 *
 * Agents never call any of this. Every write is the user's click.
 *
 * I/O and parsing are kept apart: the parse* functions are pure and tested.
 */
import * as github from './github';

// ---------- shapes ----------

export interface PrHeader {
  number: number;
  url: string;
  title: string;
  state: string;          // open | closed | merged
  isDraft: boolean;
  author: string;
  baseRefName: string;
  headRefName: string;
  reviewDecision: string; // APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | ''
}

export interface ReviewComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  url: string;
  diffHunk: string;
}

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  originalLine: number | null;
  diffSide: string;
  comments: ReviewComment[];
}

export interface IssueComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  url: string;
}

export interface ReviewSummary {
  id: string;
  author: string;
  state: string;
  body: string;
  submittedAt: string;
  url: string;
}

export interface Conversation {
  pr: PrHeader;
  threads: ReviewThread[];
  comments: IssueComment[];
  reviews: ReviewSummary[];
}

export type Failure = { reason: string; message?: string };
export type WriteResult = { ok: true } | ({ ok: false } & Failure);

// ---------- queries (constant strings; values are variables) ----------

const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line originalLine diffSide
          comments(first: 50) { nodes { id author { login } body createdAt url diffHunk } }
        }
      }
    }
  }
}`;

const COUNT_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) { nodes { isResolved isOutdated } }
    }
  }
}`;

const REPLY_MUTATION = `mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id url }
  }
}`;

const RESOLVE_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
}`;

const UNRESOLVE_MUTATION = `mutation($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
}`;

const PR_VIEW_FIELDS = 'number,url,title,state,isDraft,author,baseRefName,headRefName,reviewDecision,comments,reviews';

// ---------- validators ----------

const THREAD_ID_RE = /^[A-Za-z0-9_=-]+$/;
const MAX_BODY = 65536;

function validThreadId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 200 && THREAD_ID_RE.test(id);
}

// Returns an error message, or null when the body is acceptable. Control
// characters other than \n, \r and \t are refused (escape sequences have no
// business in a review reply).
function bodyError(body: unknown): string | null {
  if (typeof body !== 'string' || !body.trim()) return 'The comment is empty';
  if (body.length > MAX_BODY) return `The comment is longer than ${MAX_BODY} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(body)) return 'The comment contains control characters';
  return null;
}

// ---------- pure parsers ----------

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const login = (a: unknown): string => {
  const l = a && typeof a === 'object' ? (a as Record<string, unknown>).login : '';
  return typeof l === 'string' && l ? l : 'ghost';
};

function parseJson(stdout: string): unknown {
  try { return JSON.parse(stdout); } catch { return null; }
}

// `gh repo view --json owner,name` → { owner, name }, or null.
function parseRepoSlug(stdout: string): { owner: string; name: string } | null {
  const j = parseJson(stdout) as Record<string, unknown> | null;
  if (!j || typeof j !== 'object') return null;
  const owner = login(j.owner);
  const name = str(j.name);
  if (!name || owner === 'ghost') return null;
  return { owner, name };
}

function threadNodes(stdout: string): Record<string, unknown>[] | null {
  const j = parseJson(stdout) as { data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: unknown } } } } } | null;
  const nodes = j?.data?.repository?.pullRequest?.reviewThreads?.nodes;
  if (!Array.isArray(nodes)) return null;
  return nodes.filter((n) => n && typeof n === 'object') as Record<string, unknown>[];
}

// The GraphQL reviewThreads payload → ReviewThread[], or null when unparsable.
function parseThreads(stdout: string): ReviewThread[] | null {
  const nodes = threadNodes(stdout);
  if (!nodes) return null;
  const out: ReviewThread[] = [];
  for (const n of nodes) {
    if (!validThreadId(n.id)) continue;
    const cs = (n.comments as { nodes?: unknown } | undefined)?.nodes;
    const comments: ReviewComment[] = (Array.isArray(cs) ? cs : [])
      .filter((c) => c && typeof c === 'object')
      .map((c: Record<string, unknown>) => ({
        id: str(c.id),
        author: login(c.author),
        body: str(c.body),
        createdAt: str(c.createdAt),
        url: str(c.url),
        diffHunk: str(c.diffHunk),
      }));
    out.push({
      id: n.id as string,
      isResolved: !!n.isResolved,
      isOutdated: !!n.isOutdated,
      path: str(n.path),
      line: num(n.line),
      originalLine: num(n.originalLine),
      diffSide: str(n.diffSide),
      comments,
    });
  }
  return out;
}

// The count query's payload → unresolved, non-outdated threads; null = unknown.
function parseUnresolvedCount(stdout: string): number | null {
  const nodes = threadNodes(stdout);
  if (!nodes) return null;
  return nodes.filter((n) => !n.isResolved && !n.isOutdated).length;
}

// `gh pr view --json PR_VIEW_FIELDS` → header, conversation comments and the
// reviews that carry a body (an empty "approved" review says nothing to read).
function parsePrView(stdout: string): { pr: PrHeader; comments: IssueComment[]; reviews: ReviewSummary[] } | null {
  const j = parseJson(stdout) as Record<string, unknown> | null;
  if (!j || typeof j !== 'object' || typeof j.number !== 'number') return null;
  const pr: PrHeader = {
    number: j.number,
    url: str(j.url),
    title: str(j.title),
    state: str(j.state).toLowerCase(),
    isDraft: !!j.isDraft,
    author: login(j.author),
    baseRefName: str(j.baseRefName),
    headRefName: str(j.headRefName),
    reviewDecision: str(j.reviewDecision),
  };
  const comments: IssueComment[] = (Array.isArray(j.comments) ? j.comments : [])
    .filter((c) => c && typeof c === 'object')
    .map((c: Record<string, unknown>) => ({
      id: str(c.id), author: login(c.author), body: str(c.body), createdAt: str(c.createdAt), url: str(c.url),
    }));
  const reviews: ReviewSummary[] = (Array.isArray(j.reviews) ? j.reviews : [])
    .filter((r) => r && typeof r === 'object' && str((r as Record<string, unknown>).body).trim())
    .map((r: Record<string, unknown>) => ({
      id: str(r.id), author: login(r.author), state: str(r.state), body: str(r.body),
      submittedAt: str(r.submittedAt), url: str(r.url),
    }));
  return { pr, comments, reviews };
}

// ---------- agent prompts ----------

const DO_NOT_POST = 'Do not reply to or resolve the thread on GitHub; the user does that from Ployd.';
const HUNK_LINES = 40;

function hunkExcerpt(hunk: string): string {
  const lines = hunk.split('\n');
  return lines.length > HUNK_LINES ? ['…', ...lines.slice(-HUNK_LINES)].join('\n') : hunk;
}

// The prompt for an agent asked to act on one review thread. `mode` 'followup'
// resumes the card's own session (already on the PR branch); 'task' is a new
// card cut from the PR's head branch, so it is told where to push. Both end
// with the rule that the agent never posts to or resolves anything on GitHub.
function threadPrompt(thread: ReviewThread, pr: Pick<PrHeader, 'number' | 'url' | 'headRefName'>, mode: 'followup' | 'task'): string {
  const line = thread.line ?? thread.originalLine;
  const where = thread.path ? `${thread.path}${line ? `:${line}` : ''}` : '(the whole pull request)';
  const first = thread.comments[0];
  const parts: string[] = [
    `A reviewer left a comment on pull request #${pr.number} (${pr.url}).`,
    '',
    `File: ${where}${thread.isOutdated ? ' (the comment is on an outdated diff; the code may have moved)' : ''}`,
  ];
  if (first?.url) parts.push(`Thread: ${first.url}`);
  if (first?.diffHunk) parts.push('', 'Diff hunk:', '```diff', hunkExcerpt(first.diffHunk), '```');
  parts.push('', 'Comments:');
  for (const c of thread.comments) parts.push('', `@${c.author} wrote:`, c.body.trim());
  parts.push('');
  if (mode === 'task') {
    parts.push(`Work on top of the PR branch \`${pr.headRefName}\`. Address this review comment, commit and push to the PR branch (\`git push origin HEAD:${pr.headRefName}\`). ${DO_NOT_POST}`);
  } else {
    parts.push(`Address this review comment, commit and push to the PR branch. ${DO_NOT_POST}`);
  }
  return parts.join('\n');
}

// The same for a conversation comment (not tied to a line of code).
function commentPrompt(c: Pick<IssueComment, 'author' | 'body' | 'url'>, pr: Pick<PrHeader, 'number' | 'url' | 'headRefName'>, mode: 'followup' | 'task'): string {
  const parts = [`A reviewer left a comment on pull request #${pr.number} (${pr.url}).`];
  if (c.url) parts.push(`Comment: ${c.url}`);
  parts.push('', `@${c.author} wrote:`, c.body.trim(), '');
  parts.push(mode === 'task'
    ? `Work on top of the PR branch \`${pr.headRefName}\`. Address this review comment, commit and push to the PR branch (\`git push origin HEAD:${pr.headRefName}\`). ${DO_NOT_POST}`
    : `Address this review comment, commit and push to the PR branch. ${DO_NOT_POST}`);
  return parts.join('\n');
}

// A conversation as the drawer gets it: every thread and comment carries the
// two prompts its agent actions use, built here so the UI holds no copy of the
// wording (and the "do not reply/resolve" rule can't drift between them).
export type Prompts = { prompts: { followup: string; task: string } };
export interface ConversationView {
  pr: PrHeader;
  threads: (ReviewThread & Prompts)[];
  comments: (IssueComment & Prompts)[];
  reviews: (ReviewSummary & Prompts)[];
}

function withPrompts(conv: Conversation): ConversationView {
  const both = (fn: (mode: 'followup' | 'task') => string) => ({ followup: fn('followup'), task: fn('task') });
  return {
    pr: conv.pr,
    threads: conv.threads.map((t) => ({ ...t, prompts: both((m) => threadPrompt(t, conv.pr, m)) })),
    comments: conv.comments.map((c) => ({ ...c, prompts: both((m) => commentPrompt(c, conv.pr, m)) })),
    reviews: conv.reviews.map((r) => ({ ...r, prompts: both((m) => commentPrompt(r, conv.pr, m)) })),
  };
}

// ---------- I/O ----------

// owner/name per checkout. Stable for a checkout's life, and the sweep asks
// every minute, so only a successful answer is kept.
const slugCache = new Map<string, { owner: string; name: string }>();

async function repoSlug(cwd: string): Promise<{ owner: string; name: string } | Failure> {
  const hit = slugCache.get(cwd);
  if (hit) return hit;
  const res = await github.gh(cwd, ['repo', 'view', '--json', 'owner,name']);
  if (res.err) return { reason: github.classifyError(res), message: res.stderr.trim() || undefined };
  const slug = parseRepoSlug(res.stdout);
  if (!slug) return { reason: 'not-github' };
  slugCache.set(cwd, slug);
  return slug;
}

const isFailure = (x: unknown): x is Failure => !!x && typeof x === 'object' && 'reason' in x;

function graphqlArgs(query: string, slug: { owner: string; name: string }, prNumber: number): string[] {
  return [
    'api', 'graphql',
    '-f', `query=${query}`,
    '-f', `owner=${slug.owner}`,
    '-f', `name=${slug.name}`,
    '-F', `number=${Math.trunc(prNumber)}`,
  ];
}

async function fetchConversation(cwd: string, prNumber: number): Promise<Conversation | Failure> {
  const slug = await repoSlug(cwd);
  if (isFailure(slug)) return slug;
  const [threadsRes, viewRes] = await Promise.all([
    github.gh(cwd, graphqlArgs(THREADS_QUERY, slug, prNumber)),
    github.gh(cwd, ['pr', 'view', String(Math.trunc(prNumber)), '--json', PR_VIEW_FIELDS]),
  ]);
  for (const r of [threadsRes, viewRes]) {
    if (r.err) return { reason: github.classifyError(r), message: r.stderr.trim() || undefined };
  }
  const threads = parseThreads(threadsRes.stdout);
  const view = parsePrView(viewRes.stdout);
  if (!threads || !view) return { reason: 'error', message: 'Could not read the pull request from gh' };
  return { pr: view.pr, threads, comments: view.comments, reviews: view.reviews };
}

async function unresolvedCount(cwd: string, prNumber: number): Promise<number | null> {
  const slug = await repoSlug(cwd);
  if (isFailure(slug)) return null;
  const res = await github.gh(cwd, graphqlArgs(COUNT_QUERY, slug, prNumber));
  if (res.err) return null;
  return parseUnresolvedCount(res.stdout);
}

// A GraphQL call whose variables travel as the JSON body on stdin.
async function graphqlStdin(cwd: string, query: string, variables: Record<string, unknown>): Promise<WriteResult> {
  const res = await github.gh(cwd, ['api', 'graphql', '--input', '-'], JSON.stringify({ query, variables }));
  if (res.err) return { ok: false, reason: github.classifyError(res), message: res.stderr.trim() || undefined };
  const j = parseJson(res.stdout) as { errors?: { message?: string }[] } | null;
  if (j && Array.isArray(j.errors) && j.errors.length) {
    return { ok: false, reason: 'error', message: j.errors.map((e) => e.message || '').filter(Boolean).join('; ') || undefined };
  }
  return { ok: true };
}

function replyToThread(cwd: string, threadId: string, body: string): Promise<WriteResult> {
  return graphqlStdin(cwd, REPLY_MUTATION, { threadId, body });
}

function resolveThread(cwd: string, threadId: string): Promise<WriteResult> {
  return graphqlStdin(cwd, RESOLVE_MUTATION, { threadId });
}

function unresolveThread(cwd: string, threadId: string): Promise<WriteResult> {
  return graphqlStdin(cwd, UNRESOLVE_MUTATION, { threadId });
}

async function commentOnPr(cwd: string, prNumber: number, body: string): Promise<WriteResult> {
  const res = await github.gh(cwd, ['pr', 'comment', String(Math.trunc(prNumber)), '--body-file', '-'], body);
  if (res.err) return { ok: false, reason: github.classifyError(res), message: res.stderr.trim() || undefined };
  return { ok: true };
}

export {
  fetchConversation,
  unresolvedCount,
  replyToThread,
  resolveThread,
  unresolveThread,
  commentOnPr,
  validThreadId,
  bodyError,
  parseRepoSlug,
  parseThreads,
  parseUnresolvedCount,
  parsePrView,
  threadPrompt,
  commentPrompt,
  withPrompts,
  isFailure,
  slugCache as _slugCache,
  THREADS_QUERY,
  COUNT_QUERY,
  MAX_BODY,
};
