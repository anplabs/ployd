/* Ployd — code-review-settings. No build step: native ES module.
 *
 * Settings → Code Review: when the stage runs, who reviews, how, and what it
 * leaves on the pull request. The server validates everything
 * (server/reviewSettings.ts); each control saves only its own key.
 */
import { $, codeReviewTrigger, state } from '../core/state.js';
import { renderBoard } from './board.js';
import { saveSettings } from './settings-modal.js';

const AGENT_LABEL = { claude: 'Claude Code', codex: 'OpenAI Codex', grok: 'xAI Grok' };

// What the chosen model means. "Same as the task" can only carry over when the
// reviewer's backend is the one that ran the task.
const modelHint = (cr) => (cr.model === 'task' && cr.agent !== 'task'
  ? `The task's model when the task ran on ${AGENT_LABEL[cr.agent]}, otherwise the account default.`
  : 'The model the reviewer runs on.');

const STRATEGY_HINT = {
  quick: 'Reads the diff only and skips nits. Fastest and cheapest.',
  standard: 'Reads the diff and the code around it.',
  deep: 'Also checks every caller and the tests, and tries to disprove each finding. Slowest, uses the most tokens.',
};

function renderCodeReviewSettings() {
  const cr = state.settings.codeReview;
  if (!cr) return;
  $('#setting-cr-trigger').value = cr.trigger;
  $('#setting-cr-agent').value = cr.agent;

  // Only the chosen backend's models (custom ones are Claude models). With "same
  // as the task" the backend varies, so no specific model can be picked.
  const sel = $('#setting-cr-model');
  for (const opt of sel.options) {
    const agent = opt.dataset.agent || (opt.dataset.custom ? 'claude' : null);
    opt.hidden = opt.disabled = !!agent && agent !== cr.agent;
  }
  // A model set through the API, or a custom one removed since: show it as it is
  // rather than an empty select.
  sel.querySelector('option[data-unknown]')?.remove();
  if (![...sel.options].some((o) => o.value === cr.model)) {
    const opt = new Option(cr.model, cr.model);
    opt.dataset.unknown = '1';
    sel.append(opt);
  }
  sel.value = cr.model;
  $('#setting-cr-model-desc').textContent = modelHint(cr);

  $('#setting-cr-strategy').value = cr.strategy;
  $('#setting-cr-strategy-desc').textContent = STRATEGY_HINT[cr.strategy] || '';
  $('#setting-cr-comment').checked = cr.postComment;
  $('#setting-cr-label').checked = cr.labelPr;
  // Never replace text being typed: this also runs on every settings broadcast.
  const box = $('#setting-cr-instructions');
  if (document.activeElement !== box) box.value = cr.instructions;

  // state.health lists the CLIs found on this machine; until it loads, say nothing.
  const missing = AGENT_LABEL[cr.agent] && state.health && !state.health[cr.agent];
  const warn = $('#setting-cr-agent-missing');
  warn.classList.toggle('hidden', !missing);
  if (missing) warn.lastElementChild.textContent = `${AGENT_LABEL[cr.agent]} was not found on this machine, so reviews will fail.`;

  const off = cr.trigger === 'off';
  $('#setting-cr-off-note').classList.toggle('hidden', !off);
  $('#setting-cr-options').classList.toggle('settings-dimmed', off);
}

// The per-task opt-in only means something while tasks decide; with the stage
// off, or on for everything, the chip would be a switch that does nothing. Its
// value is kept, so it is back as it was if the setting changes again.
function syncCodeReviewChips() {
  const show = codeReviewTrigger() === 'task';
  $('#task-auto-code-review-chip').classList.toggle('hidden', !show);
  $('#repo-settings-auto-code-review').closest('.opt-chip').classList.toggle('hidden', !show);
  $('#autonomous-review-off').classList.toggle('hidden', codeReviewTrigger() !== 'off');
}

async function save(patch) {
  await saveSettings({ codeReview: patch });
  renderCodeReviewSettings();
  syncCodeReviewChips();
  renderBoard();
}

// Load-time wiring. Called from app.js.
export function init() {
  const on = (id, toPatch) => $(id).addEventListener('change', (e) => save(toPatch(e.target)));
  on('#setting-cr-trigger', (el) => ({ trigger: el.value }));
  on('#setting-cr-agent', (el) => ({ agent: el.value })); // the server resets the model
  on('#setting-cr-model', (el) => ({ model: el.value }));
  on('#setting-cr-strategy', (el) => ({ strategy: el.value }));
  on('#setting-cr-instructions', (el) => ({ instructions: el.value }));
  on('#setting-cr-comment', (el) => ({ postComment: el.checked }));
  on('#setting-cr-label', (el) => ({ labelPr: el.checked }));
}

export { renderCodeReviewSettings, syncCodeReviewChips };
