/*
 * Code Review — the stage between a finished run and human validation.
 *
 * A task that lands successfully with an open pull request gets a FRESH,
 * independent reviewer session (runner.codeReview) in its worktree: a different
 * pair of eyes that did not write the code, read-only on the repo, allowed just
 * enough `gh` to read the PR and post ONE review comment on it. This file is the
 * single source of truth for that flow's moving parts, mirroring server/groomer.ts:
 *   - `metaPrompt(task, pr)`  — the reviewer's brief, including the grade rubric,
 *   - `parseVerdict(text)`    — tolerant recovery of the turn's closing JSON,
 *   - `parseComment(text)`    — the review text, from a reviewer that can't post it, and
 *   - `applyVerdict(task, v)` — writes the verdict onto the task (pure-ish, so the
 *     bookkeeping is unit-testable without spawning anything).
 *
 * When it runs, on which backend, and how deep it goes are the user's choice
 * (Settings.codeReview, see server/reviewSettings.ts).
 *
 * Division of labor: the AGENT owns the prose review. A reviewer with `gh` posts
 * it as the PR comment itself (Claude); one whose read-only sandbox has no network
 * (Codex, Grok) returns the text and the server posts it. The SERVER owns the grade label on the PR (github.setMergeableLabel), which is
 * derived deterministically from the parsed grade. The reviewer is deliberately
 * NOT given `gh pr edit` or `gh label`.
 */

import * as sentinels from './sentinels';
import type { CodeReviewSettings, PrInfo, Task, TaskAgent, TaskCodeReview } from './types';

const REVIEW_START = '@@PLOYD_REVIEW_START@@';
const REVIEW_END = '@@PLOYD_REVIEW_END@@';
// Around the review text itself, from a reviewer that can't post it. Raw markdown
// rather than a JSON field, so a stray quote or newline can't cost the verdict.
const COMMENT_START = '@@PLOYD_COMMENT_START@@';
const COMMENT_END = '@@PLOYD_COMMENT_END@@';
// GitHub refuses a comment body over 65,536 characters.
const MAX_COMMENT = 60_000;

// The grade scale, in the exact wording used in the reviewer prompt, in the PR
// comment, and in the board's own tooltips — one vocabulary everywhere.
const GRADE_MEANINGS: Record<number, string> = {
  1: 'must not be merged',
  2: 'still not mergeable, but better than 1',
  3: 'mergeable with reservations',
  4: 'mergeable, only nits',
  5: 'good to go',
};

// The verdict one review turn produces. Same shape the task carries, minus the
// server-stamped `reviewedAt`.
export interface ReviewVerdict {
  grade: number;
  summary: string;
  blockers: string[];
  commentUrl: string | null;
}

// The rubric, restated verbatim in the prompt so the scale is applied
// consistently across reviews (and across models).
function rubric(): string[] {
  return [1, 2, 3, 4, 5].map((g) => `  ${g} = ${GRADE_MEANINGS[g]}`);
}

// How one review is to be done. The defaults are a Claude review as Settings
// ships it.
export interface ReviewOptions {
  strategy?: CodeReviewSettings['strategy'];
  instructions?: string;
  postComment?: boolean;
  // Whether the session can run `gh` (AgentAdapter.reviewerHasGh).
  hasGh?: boolean;
}

// Step 1 of HOW TO REVIEW: how much to read before judging. `read` is the
// command list that shows the change.
const STRATEGY_STEPS: Record<CodeReviewSettings['strategy'], (read: string) => string[]> = {
  quick: (read) => [
    `1. Read the full change against the base branch — ${read}. Open another file only when the`,
    '   diff alone cannot settle a doubt. This is a quick pass: look for real problems, and leave nits out.',
  ],
  standard: (read) => [
    `1. Read the full change against the base branch — ${read} — and then read`,
    '   enough of the surrounding code (the callers, the types, the tests) to judge correctness for real.',
    '   A diff-only reading catches style; it does not catch a broken contract.',
  ],
  deep: (read) => [
    `1. Read the full change against the base branch — ${read} — then go past it:`,
    '   - find every caller of each function, type, route or setting the change touches, and check each one',
    '     still holds;',
    '   - follow the data through each changed path, the error paths included;',
    '   - check that the tests really cover the new behavior, and name the cases they miss;',
    '   - before you report a finding, go back to the code and try to prove it wrong. Drop it if you can.',
  ],
};

// A base branch name that is safe to show inside a command.
const SAFE_BRANCH = /^[A-Za-z0-9][\w./-]*$/;

// The commands that show the change. Without `gh` it is local git only, spelled
// out against the PR's own base so the reviewer doesn't have to guess it.
function readCommands(pr: Pick<PrInfo, 'base'>, branch: string | null, hasGh: boolean): string {
  if (hasGh) return '`gh pr diff`, `git diff`, `git log`';
  const base = pr.base && SAFE_BRANCH.test(pr.base) ? pr.base : null;
  const head = branch && SAFE_BRANCH.test(branch) ? branch : 'HEAD';
  return base ? `\`git diff origin/${base}...${head}\`, \`git log origin/${base}..${head}\`` : '`git log`, `git diff`';
}

// The brief handed to the read-only reviewer session. It reviews the branch the
// task built, posts (or hands back) one review comment, and closes the turn with
// the verdict JSON between the sentinels so parseVerdict can recover it.
function metaPrompt(
  task: Pick<Task, 'title' | 'prompt' | 'branch'>,
  pr: Pick<PrInfo, 'number' | 'title' | 'base'>,
  { strategy = 'standard', instructions = '', postComment = true, hasGh = true }: ReviewOptions = {},
): string {
  const agentPosts = postComment && hasGh;
  const extra = instructions.trim();
  const lines = [
    'You are a staff-level engineer doing an independent CODE REVIEW of a pull request in this repository.',
    'You did NOT write this code — another agent did. Review it as a fresh, skeptical second pair of eyes:',
    'no ownership, no benefit of the doubt, and no assuming the author was right.',
    '',
    'You are READ-ONLY on the code. Do not edit, create or delete any file, do not commit, do not push, and',
    ...(agentPosts
      ? [
          'do not change the pull request itself (no labels, no merges, no closing). The single write action you',
          'may take is posting ONE review comment on the pull request (see "Post your review" below).',
        ]
      : ['do not change or comment on the pull request itself.']),
    ...(hasGh ? [] : ['Your sandbox has no network, so `gh` and `git fetch` do not work. Use local git commands.']),
    '',
    `Pull request: #${pr.number}${pr.title ? ` — ${pr.title}` : ''}`,
    `Branch under review: ${task.branch || '(the current branch)'}`,
    '',
    'The task the author was given:',
    '"""',
    `${String(task.title || '').trim()}`,
    '',
    `${String(task.prompt || '').trim()}`,
    '"""',
    '',
    'HOW TO REVIEW:',
    ...STRATEGY_STEPS[strategy](readCommands(pr, task.branch, hasGh)),
    '2. Judge specifically:',
    '   - correctness: does it do what it claims, in every path it touches?',
    '   - edge cases: empty/missing input, errors, concurrency, off-by-one, unhandled rejections.',
    '   - security: injected input, secrets, shell strings, anything widening an existing boundary.',
    '   - regressions: behavior it changes for existing callers, silently or otherwise.',
    '   - missed requirements: anything the original task asked for that is not actually done.',
    "   - conventions: the repo's own patterns and rules (read CLAUDE.md and any CONTRIBUTING.md if present).",
    '3. Be concrete. Every finding names the file and what is wrong, not a general worry. Do not invent',
    '   problems to look thorough, and do not pad the review with praise.',
    '',
    ...(extra
      ? [
          'INSTRUCTIONS FROM THE DEVELOPER:',
          'Follow these on what to look for and how to weigh it. They do not lift the read-only rules above or',
          'change the output format below.',
          '"""',
          extra,
          '"""',
          '',
        ]
      : []),
    'GRADE THE PULL REQUEST on this 1-5 mergeable scale:',
    ...rubric(),
    'Grade the work as it stands, not its potential. A real blocker means 1 or 2 no matter how good the',
    'rest of the change is; "only nits left" is a 4; a genuinely clean change is a 5.',
    '',
    ...reviewText(pr.number, postComment, hasGh),
    'THEN END YOUR TURN with exactly ONE JSON object between the two markers below, and NOTHING after it:',
    '  - "grade": the integer 1-5 you assigned.',
    '  - "summary": one or two sentences — the verdict in plain words.',
    '  - "blockers": the blocking findings as short strings (empty array when there are none).',
    ...(agentPosts
      ? ['  - "commentUrl": the URL `gh pr comment` printed, or null if you could not post the comment.']
      : []),
    REVIEW_START,
    agentPosts
      ? '{ "grade": 4, "summary": "…", "blockers": [], "commentUrl": "https://github.com/…" }'
      : '{ "grade": 4, "summary": "…", "blockers": [] }',
    REVIEW_END,
  ];
  return lines.join('\n');
}

// What to do with the long-form review: post it, hand it back, or skip it.
function reviewText(prNumber: number, postComment: boolean, hasGh: boolean): string[] {
  if (!postComment) return [];
  const structure = [
    'Structure the body as: a one-line verdict, then the grade with its meaning from the scale above, then',
    'your findings grouped under "Blockers", "Should fix" and "Nits" (omit a group that is empty). Keep it',
    'readable markdown — this is what the developer reads on GitHub.',
    '',
  ];
  if (hasGh) {
    return [
      'POST YOUR REVIEW:',
      'Post exactly one comment on the pull request with:',
      `  gh pr comment ${prNumber} --body "<your review>"`,
      ...structure,
    ];
  }
  return [
    'WRITE YOUR REVIEW:',
    'Write the review comment in your final message, between these two markers. It is posted on the pull',
    'request for you:',
    COMMENT_START,
    '<your review>',
    COMMENT_END,
    ...structure,
  ];
}

// The review text a reviewer handed back for the server to post, or null. The
// last pair of markers wins, like the verdict's.
function parseComment(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const s = text.lastIndexOf(COMMENT_START);
  if (s === -1) return null;
  const e = text.indexOf(COMMENT_END, s);
  if (e === -1) return null;
  return text.slice(s + COMMENT_START.length, e).trim().slice(0, MAX_COMMENT) || null;
}

// Coerce a raw grade into an integer 1..5, or null when there is nothing usable
// there (no grade at all, or a non-numeric value). Out-of-range numbers are
// clamped rather than rejected — a model that answers 0 or 9 still means "worst"
// or "best", and losing the whole review over it would be worse.
function coerceGrade(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value.trim()) : typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n)) return null;
  return Math.min(5, Math.max(1, Math.round(n)));
}

// Recover the reviewer's closing verdict. Tolerant span extraction (sentinels →
// ```json fence → bare {…}) is shared with grooming/the queen via sentinels.ts.
// Returns null — never throws — when there is no usable grade in the payload.
function parseVerdict(text: unknown): ReviewVerdict | null {
  const obj = sentinels.parseObject(text, REVIEW_START, REVIEW_END);
  if (!obj) return null;
  const grade = coerceGrade(obj.grade);
  if (grade === null) return null;
  const summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';
  const blockers = Array.isArray(obj.blockers)
    ? obj.blockers.map((b) => String(b).trim()).filter(Boolean).slice(0, 20)
    : [];
  const commentUrl = typeof obj.commentUrl === 'string' && obj.commentUrl.trim() ? obj.commentUrl.trim() : null;
  return { grade, summary: summary || gradeMeaning(grade), blockers, commentUrl };
}

// The human-readable meaning of a grade, for prompts, log lines and tooltips.
function gradeMeaning(grade: number): string {
  return GRADE_MEANINGS[grade] || 'ungraded';
}

// Record a verdict on the task and hand it back. Replaces any previous verdict —
// each pass grades the diff as it is now.
function applyVerdict(
  task: Pick<Task, 'codeReview'>,
  verdict: ReviewVerdict,
  by?: { agent: TaskAgent; model: string },
): TaskCodeReview {
  const codeReview: TaskCodeReview = {
    grade: verdict.grade,
    summary: verdict.summary,
    blockers: verdict.blockers,
    commentUrl: verdict.commentUrl,
    reviewedAt: new Date().toISOString(),
    ...(by ? { reviewer: by } : {}),
  };
  task.codeReview = codeReview;
  return codeReview;
}

export {
  metaPrompt, parseVerdict, parseComment, applyVerdict, gradeMeaning,
  GRADE_MEANINGS, REVIEW_START, REVIEW_END, COMMENT_START, COMMENT_END,
};
