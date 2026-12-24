/*
 * Auto start: runs the tasks a "Groom & work" import created, with no click.
 *
 * Grooming can split an issue into several tasks, more than there are free
 * session slots, and some of them stacked on others. So a task is not simply
 * dispatched when it is created: it lands in `ready` with `autoStart` set, and
 * this engine dispatches it as soon as a slot is free and the card it is stacked
 * on has finished. The flag is one-shot. Any dispatch clears it (runner.dispatch)
 * and so does moving the card by hand (PATCH status), so a run the user stopped
 * or a card they parked never starts again on its own.
 *
 * The flag lives on the task in db.json, so tasks still waiting are picked up
 * again after a restart.
 */
import { broadcast, subscribe } from './bus';
import { db, now, save } from './store';
import * as autonomous from './autonomous';
import * as runner from './runner';
import * as taskService from './tasks';
import * as worktrees from './worktrees';
import type { Task } from './types';

// Wait a moment after a change before looking for work. A run that lands in
// `validation` may flow into `code_review`, and that review needs its slot.
const DELAY_MS = 4000;

interface Deps {
  dispatch(task: Task): Promise<void>;
  isRunning(id: string): boolean;
  atCapacity(): boolean;
  // Autonomous Mode dispatches this repo's ready tasks itself while it is on.
  autonomousOwns(repoId: string): boolean;
}

const defaultDeps: Deps = {
  dispatch: (task) => taskService.dispatchTask(task),
  isRunning: (id) => runner.isRunning(id),
  atCapacity: () => taskService.atCapacity(),
  autonomousOwns: (repoId) => {
    const s = autonomous.status();
    return !!s.active && s.repoId === repoId;
  },
};
let deps: Deps = defaultDeps;

let timer: NodeJS.Timeout | null = null;
let pumping = false;
let unsubscribe: (() => void) | null = null;

const waiting = (): Task[] => db.tasks.filter((t) => t.autoStart && t.status === 'ready' && !t.archived);

// Dispatch every waiting task that can run now, oldest first.
async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    for (const task of waiting()) {
      if (deps.atCapacity()) return;
      // Look again: the user may have moved the card while another one started.
      if (!task.autoStart || task.status !== 'ready' || task.archived) continue;
      if (deps.isRunning(task.id) || deps.autonomousOwns(task.repoId)) continue;
      if (worktrees.busyReason(task, deps.isRunning)) continue;
      delete task.autoStart;
      try {
        await deps.dispatch(task);
      } catch (e) {
        // A refusal (409) means the card is fine, for example the user started
        // it in the same moment. Anything else is a failed start, as in
        // POST /api/tasks/:id/dispatch.
        if (!(e instanceof worktrees.WorktreeError)) {
          task.status = 'failed';
          task.lastOutcome = 'error';
          task.lastError = (e as Error).message;
        }
        task.updatedAt = now();
        save();
        broadcast({ type: 'task', task });
      }
    }
  } finally {
    pumping = false;
  }
}

// Any board event can free a slot or finish a parent card, so all of them count.
// A timer already set is kept, so a busy stream of events can't postpone it.
function schedule(): void {
  if (timer || !waiting().length) return;
  timer = setTimeout(() => {
    timer = null;
    void pump();
  }, DELAY_MS);
  timer.unref();
}

function start(): void {
  if (!unsubscribe) unsubscribe = subscribe(schedule);
  schedule();
}

function stop(): void {
  unsubscribe?.();
  unsubscribe = null;
  if (timer) clearTimeout(timer);
  timer = null;
}

// Tests drive pump() directly with stubbed boundaries.
function _setDeps(overrides: Partial<Deps> | null): void {
  deps = overrides ? { ...defaultDeps, ...overrides } : defaultDeps;
}

export { start, stop, pump, _setDeps };
