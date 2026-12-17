/* Ployd — git-actions. No build step: native ES module. */
import { api, esc, toast } from '../core/api.js';
import { $, icon, scopePath, state } from '../core/state.js';
import { anchorMenu, menuArrowNav } from './desktop.js';
import { openTerminalAt } from './terminal.js';
import { refreshRepoBranchCard } from './workspaces.js';


// ---- quick git actions (the workspace header's Git button) ----
// Agents leave work on a checkout and you mostly want to do one of five things
// with it: pull, commit everything, push, fetch, or stash it out of the way.
// The Git button does those without a trip to the terminal. Its badge counts
// uncommitted files, so a checkout with work on it is visible from the header.
//
// The board only ever sends an op *name* (server/gitActions.ts owns the
// allowlist and the argv), and acts on the checkout in scope: the open worktree,
// or the repo root. Anything past these five is what the Terminal item at the
// bottom of the menu is for.

// checkout key -> { status, at } | 'loading'. A status is re-read when the
// menu opens, after every action, on window focus, and when it is older than
// STALE_MS on a header redraw — git status is cheap, but not free on every
// SSE tick.
const statuses = new Map();
const STALE_MS = 20000;
let pending = null; // the op in flight, so the menu can show it and refuse a second

const keyOf = (repoId) => `${repoId}|${scopePath() || ''}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const workspaceRepoId = () => (state.view.mode === 'workspace' ? state.view.repoId : null);

function statusFor(repoId) {
  const s = statuses.get(keyOf(repoId));
  return s && s !== 'loading' ? s.status : null;
}

async function loadStatus(repoId, force) {
  if (!repoId) return;
  const key = keyOf(repoId);
  const cached = statuses.get(key);
  if (cached === 'loading') return;
  if (!force && cached && Date.now() - cached.at < STALE_MS) return;
  statuses.set(key, 'loading');
  const path = scopePath();
  let status = null;
  try {
    status = await api('GET', `/api/repos/${repoId}/git${path ? `?path=${encodeURIComponent(path)}` : ''}`);
  } catch { /* not a git checkout, or it went away: no badge */ }
  statuses.set(key, { status, at: Date.now() });
  if (workspaceRepoId() === repoId) {
    renderGitButton();
    if (gitMenuOpen()) renderGitMenu(repoId);
  }
}

// Called from renderWorkspaceHeader, so the button follows the workspace and
// the checkout in scope.
function renderGitButton() {
  const repoId = workspaceRepoId();
  const btn = $('#workspace-git');
  if (!repoId) { closeGitMenu(); return; }
  loadStatus(repoId);
  const s = statusFor(repoId);
  const badge = $('#workspace-git-badge');
  const changed = s ? s.changed : 0;
  badge.textContent = changed > 99 ? '99+' : String(changed);
  badge.classList.toggle('hidden', !changed);
  btn.title = !s
    ? 'Git: commit, pull, push'
    : [
      s.branch ? `On ${s.branch}` : 'Detached HEAD',
      changed ? `${plural(changed, 'uncommitted file')}` : 'No uncommitted changes',
      s.ahead ? `${plural(s.ahead, 'commit')} to push` : '',
      s.behind ? `${plural(s.behind, 'commit')} to pull` : '',
    ].filter(Boolean).join(' · ');
}

// ---- the menu ----
function gitMenuOpen() { return !$('#git-menu').classList.contains('hidden'); }

function item(op, glyph, label, hint, { disabled = false } = {}) {
  const busy = pending === op;
  return `
    <button class="quick-menu-item${disabled ? ' disabled' : ''}" role="menuitem" data-git-op="${op}"
            ${disabled || pending ? 'aria-disabled="true"' : ''}>
      ${busy ? icon('loader', { spin: true }) : icon(glyph)}
      <span class="quick-menu-item-body">
        <span class="quick-menu-item-label">${esc(label)}</span>
        <span class="quick-menu-item-hint">${esc(busy ? 'Working…' : hint)}</span>
      </span>
    </button>`;
}

function renderGitMenu(repoId) {
  const menu = $('#git-menu');
  const s = statusFor(repoId);
  if (!s) {
    menu.innerHTML = `<div class="quick-menu-title">Git</div>
      <div class="quick-menu-empty"><p class="muted">${statuses.get(keyOf(repoId)) === 'loading' ? 'Reading the checkout…' : 'Not a git checkout, or git could not read it.'}</p></div>`;
    return;
  }
  // Keep a half-typed commit message across a redraw.
  const draft = menu.querySelector('#git-commit-msg')?.value || '';
  const hadFocus = document.activeElement?.id === 'git-commit-msg';
  const head = s.branch ? esc(s.branch) : '<em>detached HEAD</em>';
  const sync = s.upstream
    ? [s.ahead ? `${icon('arrow-up')}${s.ahead}` : '', s.behind ? `${icon('arrow-down')}${s.behind}` : ''].join(' ') || 'in sync'
    : 'no upstream';
  const busyNote = s.busy ? `<div class="quick-menu-note">${icon('loader')} “${esc(s.busy)}” is running here, so pull, commit and stash wait for it.</div>` : '';
  const blocked = !!s.busy;
  const noRemote = !s.remotes.length;

  const pushHint = noRemote ? 'No remote configured'
    : !s.upstream ? `Publish ${s.branch || 'this branch'} to ${s.remotes.includes('origin') ? 'origin' : s.remotes[0]}`
    : s.ahead ? `${plural(s.ahead, 'commit')} to ${s.upstream}` : `Nothing to push to ${s.upstream}`;
  const pullHint = !s.upstream ? 'No upstream to pull from'
    : s.behind ? `Fast-forward ${plural(s.behind, 'commit')} from ${s.upstream}` : `Fast-forward from ${s.upstream}`;

  menu.innerHTML = `
    <div class="quick-menu-title git-menu-head">${icon('git-branch')}<span class="git-menu-branch">${head}</span><span class="git-menu-sync">${sync}</span></div>
    <form class="git-commit" id="git-commit-form" autocomplete="off">
      <input id="git-commit-msg" type="text" spellcheck="true" maxlength="5000"
             placeholder="${s.changed ? `Commit message for ${plural(s.changed, 'file')}` : 'Nothing to commit'}"
             aria-label="Commit message" ${!s.changed || blocked || pending ? 'disabled' : ''} />
      <button class="btn primary" type="submit" id="git-commit-btn" ${!s.changed || blocked || pending ? 'disabled' : ''}
              title="Stage every change (git add --all) and commit">${pending === 'commit' ? icon('loader', { spin: true }) : icon('check')}Commit</button>
    </form>
    ${s.conflicted ? `<div class="quick-menu-note">${plural(s.conflicted, 'file')} with merge conflicts. Resolve them in a terminal.</div>` : ''}
    ${item('pull', 'arrow-down', 'Pull', pullHint, { disabled: blocked || !s.upstream || s.detached })}
    ${item('push', 'upload', s.upstream ? 'Push' : 'Publish branch', pushHint, { disabled: noRemote || s.detached })}
    ${item('fetch', 'refresh-cw', 'Fetch', noRemote ? 'No remote configured' : 'Update remote branches, prune deleted ones', { disabled: noRemote })}
    ${item('stash', 'archive', 'Stash changes', s.changed ? `Set ${plural(s.changed, 'file')} aside, untracked included` : 'Nothing to stash', { disabled: blocked || !s.changed })}
    ${s.stashes ? item('stash-pop', 'archive-restore', 'Pop stash', `Restore the latest of ${plural(s.stashes, 'stash')}`, { disabled: blocked }) : ''}
    ${busyNote}
    <div class="quick-menu-title quick-menu-sep">More</div>
    <button class="quick-menu-item" role="menuitem" data-git-terminal>
      ${icon('terminal')}
      <span class="quick-menu-item-body">
        <span class="quick-menu-item-label">Open terminal here</span>
        <span class="quick-menu-item-hint">Rebase, reset, branches: anything else</span>
      </span>
    </button>`;
  const input = menu.querySelector('#git-commit-msg');
  if (draft) input.value = draft;
  if (hadFocus && !input.disabled) input.focus();
}

function openGitMenu(focusFirst) {
  const repoId = workspaceRepoId();
  if (!repoId) return;
  const menu = $('#git-menu');
  renderGitMenu(repoId);
  menu.classList.remove('hidden');
  anchorMenu(menu, $('#workspace-git'));
  $('#workspace-git').setAttribute('aria-expanded', 'true');
  const input = menu.querySelector('#git-commit-msg');
  if (focusFirst) (input && !input.disabled ? input : menu.querySelector('.quick-menu-item:not(.disabled)'))?.focus();
  // Always re-read on open: an agent or your editor may have changed the tree.
  loadStatus(repoId, true).then(() => { if (gitMenuOpen()) anchorMenu(menu, $('#workspace-git')); });
}

function closeGitMenu(refocus) {
  if (!gitMenuOpen()) return;
  $('#git-menu').classList.add('hidden');
  $('#workspace-git').setAttribute('aria-expanded', 'false');
  if (refocus) $('#workspace-git').focus();
}

// Runs one op on the checkout in scope. The menu stays open (with the item
// spinning) so a commit-then-push is two clicks in a row.
async function runGit(op, body = {}) {
  const repoId = workspaceRepoId();
  if (!repoId || pending) return;
  const path = scopePath();
  const key = keyOf(repoId);
  pending = op;
  if (gitMenuOpen()) renderGitMenu(repoId);
  try {
    const result = await api('POST', `/api/repos/${repoId}/git/${op}`, { ...body, path });
    statuses.set(key, { status: { ...result.status, busy: null }, at: Date.now() });
    toast(result.message, 'info');
    if (op === 'commit') { const input = $('#git-commit-msg'); if (input) input.value = ''; }
  } catch (e) {
    toast(e.message || `git ${op} failed`, 'error');
    statuses.delete(key);
  } finally {
    pending = null;
  }
  // The header's branch chip shows ahead/behind for the repo root.
  if (!path) refreshRepoBranchCard(repoId, true);
  if (workspaceRepoId() === repoId) {
    renderGitButton();
    if (gitMenuOpen()) renderGitMenu(repoId);
  }
}

function commitFromMenu() {
  const message = $('#git-commit-msg')?.value.trim();
  if (!message) { toast('Write a commit message first', 'info'); $('#git-commit-msg')?.focus(); return; }
  runGit('commit', { message });
}

// ⌘K entries for the workspace in front, so the common ones are a keystroke away.
function gitCommands() {
  const repoId = workspaceRepoId();
  if (!repoId) return [];
  return [
    { label: 'Git: Commit All…', hint: 'Open the Git menu with the commit message focused', icon: 'git-commit', run: () => openGitMenu(true) },
    { label: 'Git: Pull', hint: 'Fast-forward this checkout from its upstream', icon: 'arrow-down', run: () => runGit('pull') },
    { label: 'Git: Push', hint: 'Push this checkout\'s branch (publishes it the first time)', icon: 'upload', run: () => runGit('push') },
    { label: 'Git: Fetch', hint: 'Update remote branches and prune deleted ones', icon: 'refresh-cw', run: () => runGit('fetch') },
    { label: 'Git: Stash Changes', hint: 'Set uncommitted work aside, untracked files included', icon: 'archive', run: () => runGit('stash') },
  ];
}

// Load-time wiring. Called from app.js in the original source order.
export function init() {

  $('#workspace-git').addEventListener('click', (e) => {
    e.stopPropagation();
    gitMenuOpen() ? closeGitMenu() : openGitMenu();
  });
  $('#workspace-git').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' || gitMenuOpen()) return;
    e.preventDefault();
    openGitMenu(true);
  });
  const menu = $('#git-menu');
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeGitMenu(true); return; }
    // Arrow keys move the caret inside the message box, not the menu focus.
    if (e.target.id === 'git-commit-msg') return;
    menuArrowNav(menu, e);
  });
  menu.addEventListener('submit', (e) => {
    e.preventDefault();
    commitFromMenu();
  });
  menu.addEventListener('click', (e) => {
    if (e.target.closest('[data-git-terminal]')) {
      closeGitMenu();
      const repoId = workspaceRepoId();
      if (repoId) openTerminalAt(repoId, scopePath());
      return;
    }
    const btn = e.target.closest('[data-git-op]');
    if (!btn || btn.getAttribute('aria-disabled') === 'true') return;
    runGit(btn.dataset.gitOp);
  });
  document.addEventListener('click', (e) => {
    if (!gitMenuOpen()) return;
    if (e.target.closest('#git-menu') || $('#workspace-git').contains(e.target)) return;
    closeGitMenu();
  });
  // Coming back from the editor or a terminal is when the tree most likely
  // changed, so the badge is re-read then rather than waiting out the TTL.
  window.addEventListener('focus', () => {
    const repoId = workspaceRepoId();
    if (repoId) loadStatus(repoId, true);
  });
}


export { closeGitMenu, gitCommands, gitMenuOpen, renderGitButton };
