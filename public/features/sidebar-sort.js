/* Ployd — sidebar reordering. No build step: native ES module.
 *
 * The rail is a tree, so an item only moves among its own siblings: a project
 * among the top-level rows, a worktree among its project's worktrees, a session
 * among the shells of its checkout. (`makeSortable` in features/workspaces.js
 * sorts one flat list and would carry an item into another branch.)
 *
 * The markup contract, written by features/sidebar.js:
 *   data-sort="<kind>"    on the element that moves, children included
 *   data-sort-id="<id>"   what onReorder gets back
 *   draggable="true"      on the row you grab: that element or one inside it
 */
const DRAG_TYPE = 'application/x-ployd-sidebar';
let dragEl = null;

// The rail must not be rebuilt under a drag: that would drop the element being
// dragged. A layout switch can empty the rail mid-drag, and then no dragend ever
// comes, hence isConnected.
const isSorting = () => !!dragEl && dragEl.isConnected;

const siblingsOf = (item) => [...item.parentElement.children].filter((el) => el.dataset.sort === item.dataset.sort);
const idsOf = (item) => siblingsOf(item).map((el) => el.dataset.sortId);

// Wire once on the persistent container. `onReorder(item, ids, viaKeyboard)`
// fires when a move changed the order, with every sibling's id in its new order;
// `onDragEnd()` fires after every drag, so skipped renders can catch up.
function makeTreeSortable(container, { onDragStart, onReorder, onDragEnd }) {
  let before = '';

  container.addEventListener('dragstart', (e) => {
    const item = e.target.closest?.('[draggable="true"]')?.closest('[data-sort]');
    if (!item) return;
    onDragStart();
    dragEl = item;
    before = idsOf(item).join('\n');
    item.classList.add('sb-dragging');
    e.dataTransfer.effectAllowed = 'move';
    // A private type: a board column or a text field must not read this drop.
    e.dataTransfer.setData(DRAG_TYPE, item.dataset.sortId);
  });

  container.addEventListener('dragover', (e) => {
    if (!isSorting()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const others = siblingsOf(dragEl).filter((el) => el !== dragEl);
    if (!others.length) return;
    const next = others.find((el) => {
      const box = el.getBoundingClientRect();
      return e.clientY < box.top + box.height / 2;
    });
    // Touch the DOM only when the position changes; dragover fires constantly.
    if (next) {
      if (dragEl.nextElementSibling !== next) next.before(dragEl);
    } else {
      const last = others[others.length - 1];
      if (last.nextElementSibling !== dragEl) last.after(dragEl);
    }
  });

  container.addEventListener('drop', (e) => {
    if (!isSorting()) return;
    e.preventDefault();
    const ids = idsOf(dragEl);
    if (ids.join('\n') !== before) onReorder(dragEl, ids, false);
  });

  // Also the cancel path (Escape, or a drop outside the rail): nothing was
  // committed, so the render puts the row back.
  container.addEventListener('dragend', () => {
    if (!dragEl) return;
    dragEl.classList.remove('sb-dragging');
    dragEl = null;
    onDragEnd();
  });

  // Alt+↑/↓ on a focused row: the same move without a pointer.
  container.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    const item = e.target.closest('[draggable="true"]')?.closest('[data-sort]');
    if (!item || isSorting()) return;
    e.preventDefault();
    const ids = idsOf(item);
    const from = ids.indexOf(item.dataset.sortId);
    const to = from + (e.key === 'ArrowUp' ? -1 : 1);
    if (to < 0 || to >= ids.length) return;
    [ids[from], ids[to]] = [ids[to], ids[from]];
    onReorder(item, ids, true);
  });
}

export { isSorting, makeTreeSortable };
