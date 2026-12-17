/* Ployd — skills. No build step: native ES module.
 *
 * The `/` menu in the task composers. Type `/` at the start of a word in a
 * prompt and the skills the task's checkout can use show up under the caret:
 * the project's own (.claude/skills, .agents/skills, .codex/skills) and then
 * the user's under the home folder (GET /api/repos/:id/skills). Picking one
 * types `/name ` into the prompt.
 *
 * That token is all the task carries. When the task runs, the server reads the
 * skill's SKILL.md and adds its instructions to the prompt (server/skills.ts),
 * so a skill works the same on Claude, Codex and Grok, whichever of them would
 * find it on its own.
 *
 * Each composer opts in with attachSkillMenu(textarea, context) from its own
 * init(). One menu element is shared: only the focused textarea can show it.
 */
import { api, esc } from '../core/api.js';
import { icon } from '../core/state.js';


// ---------- skills ----------
// How long a fetched list is reused before the next `/` asks the server again.
// Short, because adding a skill is a file write the board hears nothing about.
const CACHE_MS = 15000;
const MAX_ROWS = 50;

const cache = new Map(); // `${repoId}|${path}` -> { at, skills } | { at, promise }

// The open menu: which textarea, where its `/token` starts, the query typed
// after the slash, the rows on screen, and the highlighted row.
let menu = null;
let el = null;

function cacheKey(ctx) { return `${ctx.repoId}|${ctx.path || ''}`; }

// The skill list for a checkout, from cache when it is fresh. Resolves to []
// on any error: a missing menu is better than a toast while typing.
function loadSkills(ctx) {
  const key = cacheKey(ctx);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.promise || Promise.resolve(hit.skills);
  const q = ctx.path ? `?path=${encodeURIComponent(ctx.path)}` : '';
  const promise = api('GET', `/api/repos/${ctx.repoId}/skills${q}`)
    .then((r) => {
      const skills = Array.isArray(r?.skills) ? r.skills : [];
      cache.set(key, { at: Date.now(), skills });
      return skills;
    })
    .catch(() => {
      cache.delete(key);
      // A worktree that is gone answers 404: fall back to the repo root.
      return ctx.path ? loadSkills({ repoId: ctx.repoId }) : [];
    });
  cache.set(key, { at: Date.now(), promise, skills: hit?.skills });
  return promise;
}

function menuEl() {
  if (el) return el;
  el = document.createElement('div');
  el.id = 'skill-menu';
  el.className = 'skill-menu hidden';
  el.setAttribute('role', 'listbox');
  el.setAttribute('aria-label', 'Skills');
  // Keep focus in the textarea: a click on a row must not blur it first.
  el.addEventListener('mousedown', (e) => e.preventDefault());
  el.addEventListener('click', (e) => {
    const row = e.target.closest('[data-skill]');
    if (row) pick(row.dataset.skill);
  });
  document.body.appendChild(el);
  return el;
}

// The `/token` that ends at the caret, if the caret sits in one: a slash at
// the start of the text or after whitespace or an opening bracket, then the
// name typed so far. Mirrors the server's referencedNames() boundary rule.
function tokenAtCaret(ta) {
  if (ta.selectionStart !== ta.selectionEnd) return null;
  const before = ta.value.slice(0, ta.selectionStart);
  const m = before.match(/(^|[\s([{])\/([a-z0-9_-]{0,64})$/i);
  if (!m) return null;
  return { start: ta.selectionStart - m[2].length - 1, query: m[2].toLowerCase() };
}

// Rank the list for the query: names that start with it, then names that
// contain it, then descriptions that mention it.
function filterSkills(skills, query) {
  if (!query) return skills.slice(0, MAX_ROWS);
  const starts = [], inName = [], inDesc = [];
  for (const s of skills) {
    const name = s.name.toLowerCase();
    if (name.startsWith(query)) starts.push(s);
    else if (name.includes(query)) inName.push(s);
    else if ((s.description || '').toLowerCase().includes(query)) inDesc.push(s);
  }
  return [...starts, ...inName, ...inDesc].slice(0, MAX_ROWS);
}

// Where the caret is on screen, measured with a mirror element that copies the
// textarea's box and text styles. A textarea has no API for this.
function caretRect(ta, pos) {
  const cs = getComputedStyle(ta);
  const mirror = document.createElement('div');
  for (const prop of ['boxSizing', 'width', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'fontFamily', 'fontSize',
    'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight', 'textTransform', 'wordSpacing', 'tabSize']) {
    mirror.style[prop] = cs[prop];
  }
  Object.assign(mirror.style, {
    position: 'fixed', visibility: 'hidden', top: '0', left: '-9999px',
    whiteSpace: 'pre-wrap', overflowWrap: 'break-word', overflow: 'hidden',
  });
  mirror.textContent = ta.value.slice(0, pos);
  const mark = document.createElement('span');
  mark.textContent = '\u200b';
  mirror.appendChild(mark);
  document.body.appendChild(mirror);
  const top = mark.offsetTop - ta.scrollTop;
  const left = mark.offsetLeft - ta.scrollLeft;
  const lineHeight = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4;
  mirror.remove();
  const box = ta.getBoundingClientRect();
  return {
    left: box.left + Math.max(0, Math.min(left, box.width - 16)),
    top: box.top + Math.max(0, Math.min(top, box.height - lineHeight)),
    height: lineHeight,
  };
}

function place() {
  if (!menu) return;
  const m = menuEl();
  const caret = caretRect(menu.ta, menu.start);
  const width = Math.min(380, window.innerWidth - 16);
  const left = Math.max(8, Math.min(caret.left, window.innerWidth - width - 8));
  m.style.width = `${width}px`;
  m.style.left = `${left}px`;
  // Below the line when it fits, above it otherwise.
  const below = caret.top + caret.height + 4;
  const h = m.offsetHeight || 260;
  if (below + h > window.innerHeight - 8 && caret.top - h - 4 > 8) {
    m.style.top = `${caret.top - h - 4}px`;
  } else {
    m.style.top = `${below}px`;
  }
}

function render() {
  if (!menu) return;
  const m = menuEl();
  const { rows, loading, total } = menu;
  let body;
  if (loading && !rows.length) {
    body = '<div class="skill-none">Looking for skills…</div>';
  } else if (!total) {
    body = '<div class="skill-none">No skills in this project or your home folder. ' +
      'Add one as <code>.claude/skills/&lt;name&gt;/SKILL.md</code>.</div>';
  } else {
    body = rows.map((s, i) => `<div class="skill-option${i === menu.active ? ' active' : ''}" role="option"
        id="skill-opt-${i}" aria-selected="${i === menu.active}" data-skill="${esc(s.name)}">
        <span class="skill-name">/${esc(s.name)}</span>
        <span class="skill-root${s.source === 'project' ? ' project' : ''}">${esc(s.source === 'project' ? 'project' : s.root)}</span>
        ${s.description ? `<span class="skill-desc">${esc(s.description)}</span>` : ''}
      </div>`).join('');
  }
  m.innerHTML = `<div class="skill-head">${icon('zap')} Skills</div>
    <div class="skill-options">${body}</div>
    <div class="skill-foot">The skill's instructions go with the task, for every agent.</div>`;
  m.classList.remove('hidden');
  menu.ta.setAttribute('aria-expanded', 'true');
  menu.ta.setAttribute('aria-activedescendant', rows.length ? `skill-opt-${menu.active}` : '');
  m.querySelector('.skill-option.active')?.scrollIntoView({ block: 'nearest' });
  place();
}

function close() {
  if (!menu) return;
  menu.ta.setAttribute('aria-expanded', 'false');
  menu.ta.removeAttribute('aria-activedescendant');
  menu = null;
  if (el) el.classList.add('hidden');
}

// Re-read the token under the caret and open, update or close the menu.
function sync(ta, ctxFn) {
  const tok = tokenAtCaret(ta);
  const ctx = ctxFn();
  if (!tok || !ctx?.repoId) { close(); return; }
  const key = cacheKey(ctx);
  const sameToken = menu && menu.ta === ta && menu.start === tok.start && menu.key === key;
  const prev = sameToken ? menu : null;
  menu = { ta, key, start: tok.start, query: tok.query, rows: [], total: 0, loading: true, active: 0 };
  const hit = cache.get(key);
  const apply = (skills) => {
    if (!menu || menu.ta !== ta || menu.key !== key) return;
    menu.loading = false;
    menu.total = skills.length;
    menu.rows = filterSkills(skills, menu.query);
    // A query with no match is most likely not a skill at all (a path, a
    // fraction), so the menu steps out of the way instead of saying so.
    if (menu.query && !menu.rows.length) { close(); return; }
    menu.active = prev && prev.query === menu.query ? Math.max(0, Math.min(prev.active, menu.rows.length - 1)) : 0;
    render();
  };
  if (hit?.skills) apply(hit.skills);
  else render();
  loadSkills(ctx).then(apply);
}

function pick(name) {
  if (!menu) return;
  const ta = menu.ta;
  const end = ta.selectionStart;
  const insert = `/${name} `;
  ta.setRangeText(insert, menu.start, end, 'end');
  close();
  ta.focus();
  // Let the composer react as if it was typed (auto-grow, drafts).
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

// Wire one composer. `context()` answers { repoId, path? } for the checkout the
// prompt will run in, read fresh each time (the project picker can change).
function attachSkillMenu(ta, context) {
  ta.setAttribute('aria-autocomplete', 'list');
  ta.setAttribute('aria-controls', 'skill-menu');
  ta.setAttribute('aria-expanded', 'false');
  ta.addEventListener('input', () => sync(ta, context));
  ta.addEventListener('click', () => sync(ta, context));
  ta.addEventListener('blur', () => { if (menu?.ta === ta) close(); });
  ta.addEventListener('scroll', () => { if (menu?.ta === ta) place(); });
  // Capture phase, so the menu sees its keys before the composer's own
  // handlers (Enter to submit) and the document's (Escape closes the dialog).
  ta.addEventListener('keydown', (e) => {
    if (!menu || menu.ta !== ta) return;
    const take = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    if (e.key === 'Escape') { take(); close(); return; }
    if (e.metaKey || e.ctrlKey || e.altKey) { close(); return; }
    if (!menu.rows.length) return;
    if (e.key === 'ArrowDown') { take(); menu.active = (menu.active + 1) % menu.rows.length; render(); }
    else if (e.key === 'ArrowUp') { take(); menu.active = (menu.active - 1 + menu.rows.length) % menu.rows.length; render(); }
    else if (e.key === 'Enter' || e.key === 'Tab') { take(); pick(menu.rows[menu.active].name); }
  }, true);
  // Arrow keys and Home/End move the caret out of (or into) a token.
  ta.addEventListener('keyup', (e) => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) sync(ta, context);
  });
}

// Load-time wiring. Called from app.js in the original source order.
export function init() {
  window.addEventListener('resize', close);
  // A scrolling dialog or page moves the caret, so the menu follows it.
  document.addEventListener('scroll', (e) => { if (!el?.contains(e.target)) place(); }, true);
}


export { attachSkillMenu };
