import { test, expect } from '@playwright/test';
import { computeCyclePaceSnapshot, type PaceCycle } from '../src/lib/pace';
import {
  selectDriftNudge,
  applySnooze,
  parseSnoozes,
  EMPTY_SLOT,
  parseSlot,
  slotStatus,
  recordShown,
  recordRescued,
  recordDismissed,
  recordHandled,
  EMPTY_SNOOZES,
  type DriftNudgeInput,
  type DriftKeyResult,
  type DriftObjective,
  type DriftTask,
  type DriftHabit,
  type DriftReview,
  type DriftHistoryDay,
} from '../src/lib/drift-nudge';

// RFC 0002 drift nudge selector — pure rules, pinned dates.
// June 2026 opens Monday Jun 1 and closes Sunday Jun 28 (27 days, 4 weeks):
// the Pace marker is 22% on Jun 7, 26% on Jun 8, 33% on Jun 10.

const JUNE: PaceCycle = { id: 'c-jun', name: 'June 2026', month: 5, year: 2026 };
const MAY: PaceCycle = { id: 'c-may', name: 'May 2026', month: 4, year: 2026 };
const WRITE: DriftObjective = { id: 'o-write', cycleId: 'c-jun', title: 'Write more', createdAt: '2026-06-01T00:00:00Z', order: 0 };

function kr(overrides: Partial<DriftKeyResult> = {}): DriftKeyResult {
  return {
    id: 'kr-essays', objectiveId: 'o-write', title: 'Write four essays', unit: 'essays',
    targetValue: 4, currentValue: 0, completionMode: 'completed_tasks', confidence: 'not_set',
    createdAt: '2026-06-01T00:00:00Z',
    ...overrides,
  };
}

function task(overrides: Partial<DriftTask> = {}): DriftTask {
  return {
    id: 't-1', title: 'Essay 1', keyResultId: 'kr-essays', isCompleted: false,
    estimatedPomodoros: 2, completedPomodoros: 0, category: 'do', createdAt: '2026-06-01T00:00:00Z',
    ...overrides,
  };
}

/** An ISO timestamp at local noon, so "today" holds in every timezone. */
function localNoon(y: number, m: number, d: number): string {
  return new Date(y, m - 1, d, 12).toISOString();
}

interface Setup {
  cycle?: PaceCycle;
  cycles?: PaceCycle[];
  objectives?: DriftObjective[];
  krs?: DriftKeyResult[];
  tasks?: DriftTask[];
  habits?: DriftHabit[];
  reviews?: DriftReview[];
  history?: DriftHistoryDay[];
  extra?: Partial<DriftNudgeInput>;
}

function setup(todayISO: string, s: Setup = {}): DriftNudgeInput {
  const cycle = s.cycle ?? JUNE;
  const objectives = s.objectives ?? [WRITE];
  const keyResults = s.krs ?? [kr()];
  const tasks = s.tasks ?? [];
  const habits = s.habits ?? [];
  const reviews = s.reviews ?? [];
  const history = s.history ?? [];
  const snapshot = computeCyclePaceSnapshot(
    cycle, objectives, keyResults,
    { tasks, history, habits, reviews, focusDurationMinutes: 25 },
    todayISO,
  );
  return {
    todayISO,
    snapshot,
    cycle,
    cycles: s.cycles ?? [cycle],
    objectives,
    keyResults,
    tasks,
    habits,
    reviews,
    history,
    plan: { taskIds: [], skippedIds: [] },
    rankedOpenTaskIds: tasks.filter(t => !t.isCompleted).map(t => t.id),
    activeTaskId: null,
    budgetUsedUp: false,
    snoozes: EMPTY_SNOOZES,
    pinnedKrId: null,
    ...s.extra,
  };
}

test.describe('gate', () => {
  test('a key result with no task gets a starter-task nudge with forward-looking copy', () => {
    expect(selectDriftNudge(setup('2026-06-10'))).toEqual({
      dateISO: '2026-06-10',
      cycleId: 'c-jun',
      krId: 'kr-essays',
      krTitle: 'Write four essays',
      objectiveId: 'o-write',
      paceStatus: 'at_risk',
      zero: true,
      summary: '4 essays to go, 3 weeks left.',
      rescue: { kind: 'starter_task' },
    });
  });

  test('Jun 7 is too early (6 days into the month, marker 22%); Jun 8 qualifies', () => {
    expect(selectDriftNudge(setup('2026-06-07'))).toBeNull();
    expect(selectDriftNudge(setup('2026-06-08'))).not.toBeNull();
  });

  test('no nudge in the first 7 days of the month, even when the span started earlier', () => {
    // February 2026 starts on a Sunday, so its span starts Monday Jan 26 and the
    // marker is already 26% on Feb 2 — one day after the cycle became active.
    const feb: PaceCycle = { id: 'c-feb', name: 'February 2026', month: 1, year: 2026 };
    const obj: DriftObjective = { ...WRITE, cycleId: 'c-feb', createdAt: '2026-01-20T00:00:00Z' };
    const krs = [kr({ createdAt: '2026-01-20T00:00:00Z' })];
    expect(selectDriftNudge(setup('2026-02-02', { cycle: feb, objectives: [obj], krs }))).toBeNull();
    expect(selectDriftNudge(setup('2026-02-07', { cycle: feb, objectives: [obj], krs }))).toBeNull();
    expect(selectDriftNudge(setup('2026-02-08', { cycle: feb, objectives: [obj], krs }))?.krId).toBe('kr-essays');
  });

  test('a closed cycle never nudges (its final Sunday and the trailing days)', () => {
    expect(selectDriftNudge(setup('2026-06-28'))).toBeNull();
    expect(selectDriftNudge(setup('2026-06-30'))).toBeNull();
  });

  test('no active cycle, no nudge', () => {
    const s = setup('2026-06-10');
    expect(selectDriftNudge({ ...s, cycle: null })).toBeNull();
  });
});

test.describe('candidates', () => {
  test('a key result less than one whole unit behind is not nudged', () => {
    // Jun 10 (33%): 1 of 4 essays done is only 0.33 essays behind.
    const tasks = [task({ id: 't-done', isCompleted: true, completedAt: '2026-06-03T10:00:00Z' })];
    expect(selectDriftNudge(setup('2026-06-10', { tasks }))).toBeNull();
    // A binary key result (target 1) is never a whole unit behind before the cycle ends.
    // Jun 21 (74%, outside the final week): 0.74 of a launch behind.
    expect(selectDriftNudge(setup('2026-06-21', { krs: [kr({ targetValue: 1, unit: 'launch' })] }))).toBeNull();
  });

  test('a key result created less than 7 days ago is not nudged', () => {
    const krs = [kr({ createdAt: '2026-06-05T09:00:00Z' })];
    expect(selectDriftNudge(setup('2026-06-10', { krs }))).toBeNull();
    expect(selectDriftNudge(setup('2026-06-12', { krs }))?.krId).toBe('kr-essays');
  });

  test('manual key results are never nudged; the next lagging key result is', () => {
    const manual = kr({ id: 'kr-manual', title: 'Weigh in weekly', completionMode: 'manual', unit: 'times' });
    expect(selectDriftNudge(setup('2026-06-10', { krs: [manual, kr()] }))?.krId).toBe('kr-essays');
    expect(selectDriftNudge(setup('2026-06-10', { krs: [manual] }))).toBeNull();
  });

  test('a key result scored On track in a review completed in the last 14 days is not nudged', () => {
    const review = (completedAt: string | undefined, confidence: string): DriftReview => ({
      weekStartDate: '2026-06-01', completedAt, entries: [{ keyResultId: 'kr-essays', currentValue: 0, confidence }],
    });
    expect(selectDriftNudge(setup('2026-06-10', { reviews: [review('2026-06-07T10:00:00Z', 'on_track')] }))).toBeNull();
    // A later completed review that scores it At risk wins.
    expect(selectDriftNudge(setup('2026-06-10', {
      reviews: [review('2026-06-07T10:00:00Z', 'on_track'), review('2026-06-09T10:00:00Z', 'at_risk')],
    }))?.krId).toBe('kr-essays');
    // Older than 14 days, or still a draft: no longer counts.
    expect(selectDriftNudge(setup('2026-06-10', { reviews: [review('2026-05-25T10:00:00Z', 'on_track')] }))?.krId).toBe('kr-essays');
    expect(selectDriftNudge(setup('2026-06-10', { reviews: [review(undefined, 'on_track')] }))?.krId).toBe('kr-essays');
  });

  test('a snoozed key result waits until its snoozeUntil date', () => {
    const snoozes = { v: 1 as const, entries: { 'c-jun:kr-essays': { snoozeUntil: '2026-06-11', count: 1 } } };
    expect(selectDriftNudge(setup('2026-06-10', { extra: { snoozes } }))).toBeNull();
    expect(selectDriftNudge(setup('2026-06-11', { extra: { snoozes } }))?.krId).toBe('kr-essays');
  });
});

test.describe('acted on today', () => {
  // Jun 17 (59%): 1 of 4 essays done is still 1.37 essays behind, so only the
  // acted-on rule can hide the key result.
  const doneBefore = task({ id: 't-old', title: 'Essay 0', isCompleted: true, completedAt: '2026-06-05T10:00:00Z' });
  const open = task({ id: 't-1', title: 'Essay 1' });

  test('a linked task in today\'s plan hides the key result', () => {
    const s = setup('2026-06-17', { tasks: [doneBefore, open] });
    expect(selectDriftNudge(s)?.krId).toBe('kr-essays');
    expect(selectDriftNudge({ ...s, plan: { taskIds: ['t-1'], skippedIds: [] } })).toBeNull();
  });

  test('a linked task completed today hides it; one completed yesterday does not', () => {
    const today = task({ id: 't-today', isCompleted: true, completedAt: localNoon(2026, 6, 17) });
    expect(selectDriftNudge(setup('2026-06-17', { tasks: [today] }))).toBeNull();
    const yesterday = task({ id: 't-y', isCompleted: true, completedAt: localNoon(2026, 6, 16) });
    expect(selectDriftNudge(setup('2026-06-17', { tasks: [yesterday] }))?.krId).toBe('kr-essays');
  });

  test('a focus session today on a linked task hides it', () => {
    const history: DriftHistoryDay[] = [{ date: '2026-06-17', sessions: [{ type: 'focus', completed: true, taskId: 't-1' }] }];
    expect(selectDriftNudge(setup('2026-06-17', { tasks: [doneBefore, open], history }))).toBeNull();
  });

  test('a linked task skipped today hides it: the strip never undoes a skip', () => {
    const s = setup('2026-06-17', { tasks: [doneBefore, open] });
    expect(selectDriftNudge({ ...s, plan: { taskIds: [], skippedIds: ['t-1'] }, rankedOpenTaskIds: [] })).toBeNull();
  });

  test('a linked task that is the active Session task hides it', () => {
    const s = setup('2026-06-17', { tasks: [doneBefore, open] });
    expect(selectDriftNudge({ ...s, activeTaskId: 't-1' })).toBeNull();
  });
});

test.describe('rescue', () => {
  test('an open linked task outside today\'s plan is offered, top-ranked first', () => {
    const a = task({ id: 't-a', title: 'Essay A' });
    const b = task({ id: 't-b', title: 'Essay B' });
    const s = setup('2026-06-10', { tasks: [a, b] });
    expect(selectDriftNudge({ ...s, rankedOpenTaskIds: ['t-b', 't-a'] })?.rescue)
      .toEqual({ kind: 'add_to_today', taskId: 't-b', taskTitle: 'Essay B' });
  });

  test('a Delegate task is never offered for today', () => {
    const delegated = task({ id: 't-d', title: 'Ask editor', category: 'delegate' });
    expect(selectDriftNudge(setup('2026-06-10', { tasks: [delegated] }))?.rescue).toEqual({ kind: 'starter_task' });
  });

  test('an open task on the same key result last cycle is offered to move to this cycle', () => {
    const mayWrite: DriftObjective = { id: 'o-write-may', cycleId: 'c-may', title: 'Write more', createdAt: '2026-05-01T00:00:00Z', order: 0 };
    const mayKr = kr({ id: 'kr-essays-may', objectiveId: 'o-write-may', createdAt: '2026-05-01T00:00:00Z' });
    const rolled = task({ id: 't-may', title: 'Essay 3', keyResultId: 'kr-essays-may' });
    const s = setup('2026-06-10', { cycles: [MAY, JUNE], objectives: [WRITE, mayWrite], krs: [kr(), mayKr], tasks: [rolled] });
    expect(selectDriftNudge(s)?.rescue).toEqual({ kind: 'move_to_cycle', taskId: 't-may', taskTitle: 'Essay 3' });
    // Rolled-over tasks usually sit in today's plan already; moving still helps.
    expect(selectDriftNudge({ ...s, plan: { taskIds: ['t-may'], skippedIds: [] } })?.rescue)
      .toEqual({ kind: 'move_to_cycle', taskId: 't-may', taskTitle: 'Essay 3' });
    // A rolled-over task the user skipped today is respected too.
    expect(selectDriftNudge({ ...s, plan: { taskIds: [], skippedIds: ['t-may'] }, rankedOpenTaskIds: [] })).toBeNull();
  });

  test('an own open task wins over a rolled-over one', () => {
    const mayWrite: DriftObjective = { id: 'o-write-may', cycleId: 'c-may', title: 'Write more', createdAt: '2026-05-01T00:00:00Z', order: 0 };
    const mayKr = kr({ id: 'kr-essays-may', objectiveId: 'o-write-may', createdAt: '2026-05-01T00:00:00Z' });
    const rolled = task({ id: 't-may', title: 'Essay 3', keyResultId: 'kr-essays-may' });
    const own = task({ id: 't-own', title: 'Essay 4' });
    const s = setup('2026-06-10', { cycles: [MAY, JUNE], objectives: [WRITE, mayWrite], krs: [kr(), mayKr], tasks: [rolled, own] });
    expect(selectDriftNudge(s)?.rescue).toEqual({ kind: 'add_to_today', taskId: 't-own', taskTitle: 'Essay 4' });
  });

  test('moving a task with logged focus work would carry that work over, so it is not offered for focus key results', () => {
    const mayWrite: DriftObjective = { id: 'o-write-may', cycleId: 'c-may', title: 'Write more', createdAt: '2026-05-01T00:00:00Z', order: 0 };
    const focusKr = (id: string, objectiveId: string, createdAt: string) =>
      kr({ id, objectiveId, createdAt, completionMode: 'focus_pomodoros', unit: 'pomodoros', targetValue: 20 });
    const worked = task({ id: 't-may', title: 'Essay 3', keyResultId: 'kr-essays-may', completedPomodoros: 2 });
    const fresh = task({ id: 't-may', title: 'Essay 3', keyResultId: 'kr-essays-may' });
    const at = (t: DriftTask, history: DriftHistoryDay[] = []) => setup('2026-06-10', {
      cycles: [MAY, JUNE], objectives: [WRITE, mayWrite],
      krs: [focusKr('kr-essays', 'o-write', '2026-06-01T00:00:00Z'), focusKr('kr-essays-may', 'o-write-may', '2026-05-01T00:00:00Z')],
      tasks: [t], history,
    });
    expect(selectDriftNudge(at(worked))?.rescue).toEqual({ kind: 'starter_task' });
    const mayFocus: DriftHistoryDay[] = [{ date: '2026-05-20', sessions: [{ type: 'focus', completed: true, taskId: 't-may' }] }];
    expect(selectDriftNudge(at(fresh, mayFocus))?.rescue).toEqual({ kind: 'starter_task' });
    expect(selectDriftNudge(at(fresh))?.rescue).toEqual({ kind: 'move_to_cycle', taskId: 't-may', taskTitle: 'Essay 3' });
  });

  test('the old key result\'s mode counts too: worked tasks never leave a focus key result', () => {
    // May's key result counts focus; June's clone was switched to completed tasks.
    const mayWrite: DriftObjective = { id: 'o-write-may', cycleId: 'c-may', title: 'Write more', createdAt: '2026-05-01T00:00:00Z', order: 0 };
    const mayFocusKr = kr({ id: 'kr-essays-may', objectiveId: 'o-write-may', createdAt: '2026-05-01T00:00:00Z', completionMode: 'focus_pomodoros', unit: 'pomodoros', targetValue: 20 });
    const worked = task({ id: 't-may', title: 'Essay 3', keyResultId: 'kr-essays-may', completedPomodoros: 3 });
    const s = setup('2026-06-10', { cycles: [MAY, JUNE], objectives: [WRITE, mayWrite], krs: [kr(), mayFocusKr], tasks: [worked] });
    expect(selectDriftNudge(s)?.rescue).toEqual({ kind: 'starter_task' });
  });

  test('for a completed-tasks key result an open task carries no counted work, so it can always move', () => {
    const mayWrite: DriftObjective = { id: 'o-write-may', cycleId: 'c-may', title: 'Write more', createdAt: '2026-05-01T00:00:00Z', order: 0 };
    const mayKr = kr({ id: 'kr-essays-may', objectiveId: 'o-write-may', createdAt: '2026-05-01T00:00:00Z' });
    const worked = task({ id: 't-may', title: 'Essay 3', keyResultId: 'kr-essays-may', completedPomodoros: 2 });
    const s = setup('2026-06-10', { cycles: [MAY, JUNE], objectives: [WRITE, mayWrite], krs: [kr(), mayKr], tasks: [worked] });
    expect(selectDriftNudge(s)?.rescue).toEqual({ kind: 'move_to_cycle', taskId: 't-may', taskTitle: 'Essay 3' });
  });

  test('the newest earlier cycle\'s rolled-over task is offered first, whatever the Day plan rank', () => {
    const APR: PaceCycle = { id: 'c-apr', name: 'April 2026', month: 3, year: 2026 };
    const aprWrite: DriftObjective = { id: 'o-write-apr', cycleId: 'c-apr', title: 'Write more', createdAt: '2026-04-01T00:00:00Z', order: 0 };
    const mayWrite: DriftObjective = { id: 'o-write-may', cycleId: 'c-may', title: 'Write more', createdAt: '2026-05-01T00:00:00Z', order: 0 };
    const aprKr = kr({ id: 'kr-essays-apr', objectiveId: 'o-write-apr', createdAt: '2026-04-01T00:00:00Z' });
    const mayKr = kr({ id: 'kr-essays-may', objectiveId: 'o-write-may', createdAt: '2026-05-01T00:00:00Z' });
    const fromApr = task({ id: 't-apr', title: 'Essay 2', keyResultId: 'kr-essays-apr' });
    const fromMay = task({ id: 't-may', title: 'Essay 3', keyResultId: 'kr-essays-may' });
    const s = setup('2026-06-10', {
      cycles: [APR, MAY, JUNE], objectives: [WRITE, mayWrite, aprWrite], krs: [kr(), mayKr, aprKr], tasks: [fromApr, fromMay],
    });
    expect(selectDriftNudge({ ...s, rankedOpenTaskIds: ['t-apr', 't-may'] })?.rescue)
      .toEqual({ kind: 'move_to_cycle', taskId: 't-may', taskTitle: 'Essay 3' });
  });
});

test.describe('habit key results', () => {
  const meditate = (overrides: Partial<DriftKeyResult> = {}) => kr({
    id: 'kr-med', title: 'Meditate 20 days', unit: 'ticks', targetValue: 20,
    completionMode: 'habit', habitId: 'h-med', ...overrides,
  });
  const days = (from: number, to: number, month = '06') =>
    Array.from({ length: to - from + 1 }, (_, i) => `2026-${month}-${String(from + i).padStart(2, '0')}`);
  const habit = (ticks: string[]): DriftHabit => ({ id: 'h-med', name: 'Meditate', ticks });

  test('behind and lapsed for two days: Show habit, which writes nothing', () => {
    // Jun 17 (59%): 8 ticks of 20 is 40%, and nothing since Jun 8.
    const s = setup('2026-06-17', { krs: [meditate()], habits: [habit(days(1, 8))] });
    expect(selectDriftNudge(s)).toMatchObject({
      krId: 'kr-med',
      paceStatus: 'behind_pace',
      summary: '12 ticks to go, 2 weeks left.',
      rescue: { kind: 'show_habit', habitId: 'h-med', habitName: 'Meditate' },
    });
  });

  test('a tick yesterday, the day before, or today means no nudge', () => {
    for (const recent of ['2026-06-16', '2026-06-15', '2026-06-17']) {
      const s = setup('2026-06-17', { krs: [meditate()], habits: [habit([...days(1, 8), recent])] });
      expect(selectDriftNudge(s), recent).toBeNull();
    }
  });

  test('pace counts only days that can be ticked in the month, so a steady habit is not flagged', () => {
    // February 2026's span starts Jan 26 but ticks count from Feb 1. On Feb 17
    // the span marker is 81% while 76% of the countable days have passed.
    const feb: PaceCycle = { id: 'c-feb', name: 'February 2026', month: 1, year: 2026 };
    const obj: DriftObjective = { ...WRITE, cycleId: 'c-feb', createdAt: '2026-01-20T00:00:00Z' };
    const ticks = habit(days(1, 14, '02'));
    const at = (targetValue: number) => setup('2026-02-17', {
      cycle: feb, objectives: [obj], krs: [meditate({ targetValue, createdAt: '2026-01-20T00:00:00Z' })], habits: [ticks],
    });
    expect(selectDriftNudge(at(19))).toBeNull(); // 14/19 = 74%: on pace for the countable days
    expect(selectDriftNudge(at(22))?.krId).toBe('kr-med'); // 14/22 = 64%: really behind
  });

  test('a habit key result whose habit is missing is never nudged', () => {
    expect(selectDriftNudge(setup('2026-06-17', { krs: [meditate({ habitId: 'h-gone' })], habits: [habit([])] }))).toBeNull();
    expect(selectDriftNudge(setup('2026-06-17', { krs: [meditate({ habitId: undefined })], habits: [habit([])] }))).toBeNull();
  });

  test('once today\'s Pomodoro budget is used up, only habit nudges show', () => {
    const s = setup('2026-06-17', { krs: [kr(), meditate()], habits: [habit(days(1, 8))] });
    expect(selectDriftNudge(s)?.krId).toBe('kr-essays');
    expect(selectDriftNudge({ ...s, budgetUsedUp: true })?.krId).toBe('kr-med');
  });
});

test.describe('ranking and the pinned key result', () => {
  const posts = kr({ id: 'kr-posts', title: 'Publish 10 posts', unit: 'posts', targetValue: 10 });
  const run = kr({ id: 'kr-run', title: 'Run 20 times', unit: 'runs', targetValue: 20 });
  const done = (krId: string, n: number) => Array.from({ length: n }, (_, i) =>
    task({ id: `t-${krId}-${i}`, keyResultId: krId, isCompleted: true, completedAt: '2026-06-05T10:00:00Z' }));
  const tasks = [...done('kr-posts', 6), ...done('kr-run', 15)];

  test('the lowest projected landing goes first, wherever it sits in the list', () => {
    // Jun 21 (74%): posts 6/10 lands at 81%, essays 0/4 lands at 0%.
    expect(selectDriftNudge(setup('2026-06-21', { krs: [posts, run, kr()], tasks }))?.krId).toBe('kr-essays');
  });

  test('in the last 7 days of the span, 0% key results drop out and the smallest remaining gap goes first', () => {
    // Jun 24 (85%): essays 0% is skipped; run 15/20 (25% to go) beats posts 6/10 (40% to go).
    expect(selectDriftNudge(setup('2026-06-24', { krs: [posts, run, kr()], tasks }))?.krId).toBe('kr-run');
  });

  test('the same final-week rule holds for December 2026 (span Nov 30 to Dec 27)', () => {
    const dec: PaceCycle = { id: 'c-dec', name: 'December 2026', month: 11, year: 2026 };
    const obj: DriftObjective = { ...WRITE, cycleId: 'c-dec', createdAt: '2026-12-01T00:00:00Z' };
    const at = '2026-12-01T00:00:00Z';
    const decDone = (krId: string, n: number) => Array.from({ length: n }, (_, i) =>
      task({ id: `t-${krId}-${i}`, keyResultId: krId, isCompleted: true, completedAt: '2026-12-05T10:00:00Z' }));
    const krs = [{ ...posts, createdAt: at }, { ...run, createdAt: at }, kr({ createdAt: at })];
    const decTasks = [...decDone('kr-posts', 6), ...decDone('kr-run', 15)];
    // Dec 20 is outside the final week: lowest landing (essays 0%) goes first.
    expect(selectDriftNudge(setup('2026-12-20', { cycle: dec, objectives: [obj], krs, tasks: decTasks }))?.krId).toBe('kr-essays');
    // Dec 23 (85%) is inside it: run 15/20 is closest to done.
    expect(selectDriftNudge(setup('2026-12-23', { cycle: dec, objectives: [obj], krs, tasks: decTasks }))?.krId).toBe('kr-run');
  });

  test('a pinned key result keeps the slot all day; when it stops qualifying nothing replaces it', () => {
    const openPost = task({ id: 't-post-open', title: 'Post 7', keyResultId: 'kr-posts' });
    const s = setup('2026-06-21', { krs: [posts, run, kr()], tasks: [...tasks, openPost] });
    expect(selectDriftNudge({ ...s, pinnedKrId: 'kr-posts' })?.krId).toBe('kr-posts');
    expect(selectDriftNudge({ ...s, pinnedKrId: 'kr-posts', plan: { taskIds: ['t-post-open'], skippedIds: [] } })).toBeNull();
    expect(selectDriftNudge({ ...s, pinnedKrId: 'kr-deleted' })).toBeNull();
  });
});

test.describe('snooze store', () => {
  test('Not today walks the ladder 1, 3, 7, 7 days and keeps counting after a snooze expires', () => {
    let s = applySnooze(EMPTY_SNOOZES, 'c-jun', 'kr-essays', '2026-06-10');
    expect(s.entries['c-jun:kr-essays']).toEqual({ snoozeUntil: '2026-06-11', count: 1 });
    s = applySnooze(s, 'c-jun', 'kr-essays', '2026-06-11');
    expect(s.entries['c-jun:kr-essays']).toEqual({ snoozeUntil: '2026-06-14', count: 2 });
    s = applySnooze(s, 'c-jun', 'kr-essays', '2026-06-14');
    expect(s.entries['c-jun:kr-essays']).toEqual({ snoozeUntil: '2026-06-21', count: 3 });
    s = applySnooze(s, 'c-jun', 'kr-essays', '2026-06-21');
    expect(s.entries['c-jun:kr-essays']).toEqual({ snoozeUntil: '2026-06-28', count: 4 });
  });

  test('snoozing in a new cycle drops the old cycle\'s entries and keeps this cycle\'s', () => {
    let s = applySnooze(EMPTY_SNOOZES, 'c-jun', 'kr-essays', '2026-06-10');
    s = applySnooze(s, 'c-jul', 'kr-a', '2026-07-10');
    s = applySnooze(s, 'c-jul', 'kr-b', '2026-07-11');
    expect(Object.keys(s.entries).sort()).toEqual(['c-jul:kr-a', 'c-jul:kr-b']);
  });

  test('a malformed or unknown-version store reads as empty; bad entries are dropped', () => {
    expect(parseSnoozes(null)).toEqual(EMPTY_SNOOZES);
    expect(parseSnoozes('not json')).toEqual(EMPTY_SNOOZES);
    expect(parseSnoozes(JSON.stringify({ v: 2, entries: {} }))).toEqual(EMPTY_SNOOZES);
    expect(parseSnoozes(JSON.stringify({
      v: 1,
      entries: { 'c:k': { snoozeUntil: '2026-06-11', count: 1 }, 'c:bad': { snoozeUntil: 7, count: 'x' } },
    }))).toEqual({ v: 1, entries: { 'c:k': { snoozeUntil: '2026-06-11', count: 1 } } });
  });
});

test.describe('prompt slot day record', () => {
  test('the slot pins its prompt for the day and closes after a rescue or a dismissal until tomorrow', () => {
    expect(slotStatus(EMPTY_SLOT, '2026-06-10')).toEqual({ kind: 'open' });
    const shown = recordShown(EMPTY_SLOT, '2026-06-10', 'drift', 'kr-essays');
    expect(slotStatus(shown, '2026-06-10')).toEqual({ kind: 'pinned', promptId: 'drift', krId: 'kr-essays' });
    expect(slotStatus(recordRescued(shown, '2026-06-10'), '2026-06-10')).toEqual({ kind: 'closed' });
    expect(slotStatus(recordDismissed(shown, '2026-06-10'), '2026-06-10')).toEqual({ kind: 'closed' });
    expect(slotStatus(recordDismissed(shown, '2026-06-10'), '2026-06-11')).toEqual({ kind: 'open' });
  });

  test('three dismissals in a row back the slot off to once a week; a rescue ends the backoff', () => {
    let s = EMPTY_SLOT;
    for (const day of ['2026-06-10', '2026-06-11', '2026-06-12']) {
      s = recordDismissed(recordShown(s, day, 'drift', 'kr-essays'), day);
    }
    expect(slotStatus(s, '2026-06-13')).toEqual({ kind: 'closed' });
    expect(slotStatus(s, '2026-06-18')).toEqual({ kind: 'closed' });
    expect(slotStatus(s, '2026-06-19')).toEqual({ kind: 'open' });
    // Dismissed again: another week off. A rescue resets everything.
    s = recordDismissed(recordShown(s, '2026-06-19', 'drift', 'kr-essays'), '2026-06-19');
    expect(slotStatus(s, '2026-06-25')).toEqual({ kind: 'closed' });
    s = recordRescued(recordShown(s, '2026-06-26', 'drift', 'kr-essays'), '2026-06-26');
    expect(slotStatus(s, '2026-06-27')).toEqual({ kind: 'open' });
    expect(s.dismissStreak).toBe(0);
  });

  test('a day the prompt was shown but ignored breaks the dismissal streak', () => {
    let s = EMPTY_SLOT;
    s = recordDismissed(recordShown(s, '2026-06-10', 'drift', 'kr-a'), '2026-06-10');
    s = recordDismissed(recordShown(s, '2026-06-11', 'drift', 'kr-a'), '2026-06-11');
    s = recordShown(s, '2026-06-12', 'drift', 'kr-a'); // shown, no action
    s = recordDismissed(recordShown(s, '2026-06-13', 'drift', 'kr-a'), '2026-06-13');
    expect(s.dismissStreak).toBe(1);
    expect(slotStatus(s, '2026-06-14')).toEqual({ kind: 'open' });
  });

  test('in the weekly backoff, a prompt that is shown and ignored still waits a week', () => {
    let s = EMPTY_SLOT;
    for (const day of ['2026-06-10', '2026-06-11', '2026-06-12']) {
      s = recordDismissed(recordShown(s, day, 'drift', 'kr-a'), day);
    }
    s = recordShown(s, '2026-06-19', 'drift', 'kr-a'); // the weekly showing, ignored
    expect(slotStatus(s, '2026-06-20')).toEqual({ kind: 'closed' });
    expect(slotStatus(s, '2026-06-25')).toEqual({ kind: 'closed' });
    expect(slotStatus(s, '2026-06-26')).toEqual({ kind: 'open' });
  });

  test('a pinned key result handled elsewhere closes the slot for the rest of the day', () => {
    const s = recordHandled(recordShown(EMPTY_SLOT, '2026-06-11', 'drift', 'kr-a'), '2026-06-11');
    expect(slotStatus(s, '2026-06-11')).toEqual({ kind: 'closed' });
    expect(slotStatus(s, '2026-06-12')).toEqual({ kind: 'open' });
    expect(parseSlot(JSON.stringify(s))).toEqual(s);
  });

  test('a handled day also breaks the dismissal streak, and in the backoff a handled showing still waits a week', () => {
    let s = EMPTY_SLOT;
    s = recordDismissed(recordShown(s, '2026-06-10', 'drift', 'kr-a'), '2026-06-10');
    s = recordHandled(recordShown(s, '2026-06-11', 'drift', 'kr-a'), '2026-06-11');
    s = recordShown(s, '2026-06-12', 'drift', 'kr-a');
    expect(s.dismissStreak).toBe(0);

    let b = EMPTY_SLOT;
    for (const day of ['2026-06-10', '2026-06-11', '2026-06-12']) {
      b = recordDismissed(recordShown(b, day, 'drift', 'kr-a'), day);
    }
    b = recordHandled(recordShown(b, '2026-06-19', 'drift', 'kr-a'), '2026-06-19');
    expect(slotStatus(b, '2026-06-25')).toEqual({ kind: 'closed' });
    expect(slotStatus(b, '2026-06-26')).toEqual({ kind: 'open' });
  });

  test('a malformed slot record reads as empty', () => {
    expect(parseSlot(null)).toEqual(EMPTY_SLOT);
    expect(parseSlot('{')).toEqual(EMPTY_SLOT);
    expect(parseSlot(JSON.stringify({ v: 9 }))).toEqual(EMPTY_SLOT);
  });
});
