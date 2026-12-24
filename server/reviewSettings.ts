/*
 * Settings for the Code Review stage (`Settings.codeReview`) — the single source
 * of truth for what they may be and what they mean:
 *   - when a finished run is reviewed (`trigger`),
 *   - which backend and model does it (`agent`, `model`),
 *   - how it reviews (`strategy`, `instructions`), and
 *   - what it leaves on the pull request (`postComment`, `labelPr`).
 *
 * Pure on purpose: store.ts reads the defaults from here while it loads db.json,
 * so this module must not import the store. Callers pass the settings in.
 * The prompt each strategy produces lives in server/reviewer.ts.
 */
import type { CodeReviewSettings, Task, TaskAgent } from './types';

const TRIGGERS: CodeReviewSettings['trigger'][] = ['off', 'task', 'always'];
const AGENTS: CodeReviewSettings['agent'][] = ['claude', 'codex', 'grok', 'task'];
const STRATEGIES: CodeReviewSettings['strategy'][] = ['quick', 'standard', 'deep'];
const MAX_INSTRUCTIONS = 4000;
const MAX_MODEL = 200;

// The stage exactly as it was before it was configurable.
const DEFAULTS: CodeReviewSettings = {
  trigger: 'task',
  agent: 'claude',
  model: 'task',
  strategy: 'standard',
  instructions: '',
  postComment: true,
  labelPr: true,
};

// eslint-disable-next-line no-control-regex -- refusing control chars is the point
const CONTROL = /[\x00-\x1f\x7f]/;

/**
 * Merge a partial update (a PATCH body) into `current`. An invalid value is an
 * error rather than dropped, since the board only sends values it was offered.
 *
 * Changing the backend without naming a model resets the model: every backend
 * has its own vocabulary, so the old name could not run on the new one.
 */
function merge(current: CodeReviewSettings, patch: unknown): { settings: CodeReviewSettings } | { error: string } {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { error: 'codeReview must be an object' };
  const p = patch as Record<string, unknown>;
  const next: CodeReviewSettings = { ...current };

  if ('trigger' in p) {
    if (!TRIGGERS.includes(p.trigger as never)) return { error: `codeReview.trigger must be one of ${TRIGGERS.join(', ')}` };
    next.trigger = p.trigger as CodeReviewSettings['trigger'];
  }
  if ('agent' in p) {
    if (!AGENTS.includes(p.agent as never)) return { error: `codeReview.agent must be one of ${AGENTS.join(', ')}` };
    if (p.agent !== current.agent) next.model = 'task';
    next.agent = p.agent as CodeReviewSettings['agent'];
  }
  if ('model' in p) {
    const model = typeof p.model === 'string' ? p.model.trim() : '';
    // It becomes a CLI argument, so it must never read as a flag.
    if (!model || model.length > MAX_MODEL || CONTROL.test(model) || model.startsWith('-')) {
      return { error: 'codeReview.model must be a model name, "task" or "default"' };
    }
    next.model = model;
  }
  if ('strategy' in p) {
    if (!STRATEGIES.includes(p.strategy as never)) return { error: `codeReview.strategy must be one of ${STRATEGIES.join(', ')}` };
    next.strategy = p.strategy as CodeReviewSettings['strategy'];
  }
  if ('instructions' in p) {
    if (typeof p.instructions !== 'string' || p.instructions.length > MAX_INSTRUCTIONS) {
      return { error: `codeReview.instructions must be text of at most ${MAX_INSTRUCTIONS} characters` };
    }
    next.instructions = p.instructions.trim();
  }
  for (const key of ['postComment', 'labelPr'] as const) {
    if (!(key in p)) continue;
    if (typeof p[key] !== 'boolean') return { error: `codeReview.${key} must be true or false` };
    next[key] = p[key] as boolean;
  }

  // "Same as the task" spans every backend, so no specific model can fit it.
  if (next.agent === 'task' && next.model !== 'default') next.model = 'task';
  return { settings: next };
}

// Complete whatever db.json holds: a missing or invalid key falls back to its
// default on its own, so one bad value never costs the user the others.
function sanitize(raw: unknown): CodeReviewSettings {
  let out: CodeReviewSettings = { ...DEFAULTS };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  // `agent` before `model` (the order of DEFAULTS), because it resets the model.
  for (const key of Object.keys(DEFAULTS)) {
    if (!(key in raw)) continue;
    const res = merge(out, { [key]: (raw as Record<string, unknown>)[key] });
    if ('settings' in res) out = res.settings;
  }
  return out;
}

// Whether a run that just finished flows into the stage on its own.
function autoReviews(task: Pick<Task, 'autoCodeReview'>, s: CodeReviewSettings): boolean {
  if (s.trigger === 'off') return false;
  return s.trigger === 'always' || !!task.autoCodeReview;
}

// Who reviews this task: a concrete backend, and a model that backend knows
// ('default' = its account default). The task's own model carries over only when
// the same backend implemented the task.
function reviewerFor(task: Pick<Task, 'agent' | 'model'>, s: CodeReviewSettings): { agent: TaskAgent; model: string } {
  const taskAgent = task.agent || 'claude';
  const agent = s.agent === 'task' ? taskAgent : s.agent;
  if (s.model !== 'task') return { agent, model: s.model };
  return { agent, model: (agent === taskAgent && task.model) || 'default' };
}

export { AGENTS, DEFAULTS, MAX_INSTRUCTIONS, STRATEGIES, TRIGGERS, autoReviews, merge, reviewerFor, sanitize };
