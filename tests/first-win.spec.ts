import { test, expect } from '@playwright/test';
import { computeCyclePaceSnapshot, type PaceCycle } from '../src/lib/pace';
import { EMPTY_SNOOZES, type SnoozeState } from '../src/lib/drift-nudge';
import { newStarterTask } from '../src/lib/kr-rescue';
import { COLD_START_PROMPT, DRIFT_PROMPT, REVIEW_PROMPT } from '../src/lib/prompt-slot';
import {
  COLD_START_DAYS,
  COLD_START_MAX_SHOWN_DAYS,
  EMPTY_FIRST_WIN,
  coldStartAnchor,
  coldStartHint,
  copySourceCycle,
  dismissColdStart,
  finishSetup,
  formatFirstMove,
  habitTicksCountFrom,
  hideFirstMove,
  isAutoTracked,
  monthKeyOf,
  offersTaskRescue,
  parseFirstWinState,
  recordColdStartShown,
  rescueTaskGoesFirst,
  showStarterForm,
  selectColdStart,
  shouldAutoOpenSetup,
  starterTargetKr,
  stepFirstMove,
  type ColdStartInput,
  type FirstWinState,
} from '../src/lib/first-win';

// RFC 0004: the pure rules behind First-Win setup, the cold-start prompt and the
// first-move line. June 2026 opens Monday Jun 1 and closes Sunday Jun 28.

const JUNE: PaceCycle = { id: 'c-jun', name: 'June 2026', month: 5, year: 2026 };
const MAY: PaceCycle = { id: 'c-may', name: 'May 2026', month: 4, year: 2026 };
const JUN_1 = '2026-06-01T10:00:00.000Z';

const obj = (id: string, order: number, cycleId = 'c-jun') => ({ id, cycleId, title: id, createdAt: JUN_1, order });
const kr = (id: string, objectiveId: string, mode: string, extra: Record<string, unknown> = {}) => ({
  id, objectiveId, title: `KR ${id}`, targetValue: 20, currentValue: 0, unit: 'pomodoros',
  completionMode: mode as never, createdAt: JUN_1, confidence: 'not_set', ...extra,
});
const task = (id: string, keyResultId: string | undefined, extra: Record<string, unknown> = {}) => ({
  id, title: id, keyResultId, isCompleted: false, estimatedPomodoros: 1, completedPomodoros: 0, category: 'do', createdAt: JUN_1, ...extra,
});
const habit = (id: string, ticks: string[] = []) => ({ id, name: `Habit ${id}`, ticks });
const session = (taskId: string) => ({ type: 'focus', completed: true, taskId });

/** An ISO timestamp at local noon, so the local date holds in every timezone. */
const localNoon = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12).toISOString();

interface Setup {
  cycle?: PaceCycle | null;
  cycles?: PaceCycle[];
  objectives?: ReturnType<typeof obj>[];
  krs?: ReturnType<typeof kr>[];
  tasks?: ReturnType<typeof task>[];
  habits?: ReturnType<typeof habit>[];
  history?: Array<{ date: string; sessions: ReturnType<typeof session>[] }>;
  state?: FirstWinState;
  extra?: Partial<ColdStartInput>;
}

function setup(todayISO: string, s: Setup = {}): ColdStartInput {
  const cycle = s.cycle === undefined ? JUNE : s.cycle;
  const objectives = s.objectives ?? [obj('o-1', 0)];
  const keyResults = s.krs ?? [kr('kr-focus', 'o-1', 'focus_pomodoros')];
  const tasks = s.tasks ?? [];
  const habits = s.habits ?? [];
  const history = s.history ?? [];
  const snapshot = computeCyclePaceSnapshot(
    cycle, objectives, keyResults, { tasks, history, habits, reviews: [], focusDurationMinutes: 25 }, todayISO,
  );
  return {
    todayISO,
    cycle,
    cycles: s.cycles ?? (cycle ? [cycle] : []),
    snapshot,
    objectives,
    keyResults,
    tasks,
    habits,
    history,
    plan: { taskIds: [], skippedIds: [] },
    rankedOpenTaskIds: tasks.filter((t) => !t.isCompleted).map((t) => t.id),
    activeTaskId: null,
    state: s.state ?? EMPTY_FIRST_WIN,
    budgetUsedUp: false,
    setupOpen: false,
    pinnedKrId: null,
    ...s.extra,
  };
}

test.describe('which key results count (D6)', () => {
  test('focus and completed-task key results are tracked by themselves; manual ones are not', () => {
    for (const mode of ['focus_pomodoros', 'focus_hours', 'completed_tasks']) {
      expect(isAutoTracked({ completionMode: mode as never }, [])).toBe(true);
    }
    expect(isAutoTracked({ completionMode: 'manual' }, [])).toBe(false);
  });

  test('a habit key result counts only while its habit exists', () => {
    expect(isAutoTracked({ completionMode: 'habit', habitId: 'h-1' }, [{ id: 'h-1' }])).toBe(true);
    expect(isAutoTracked({ completionMode: 'habit', habitId: 'h-1' }, [])).toBe(false);
    expect(isAutoTracked({ completionMode: 'habit' }, [{ id: 'h-1' }])).toBe(false);
  });
});

test.describe('the window: days 1-7 from the later of the 1st and the first tracked key result (D5, D20, R17)', () => {
  test('a cycle whose key results were made on the 1st runs Jun 1 to Jun 7', () => {
    expect(COLD_START_DAYS).toBe(7);
    expect(selectColdStart(setup('2026-06-01'))?.krId).toBe('kr-focus');
    expect(selectColdStart(setup('2026-06-07'))?.krId).toBe('kr-focus');
    expect(selectColdStart(setup('2026-06-08'))).toBeNull();
  });

  test('a key result made mid-month starts its own window, so a late install still gets it', () => {
    const late = [kr('kr-focus', 'o-1', 'focus_pomodoros', { createdAt: localNoon(2026, 6, 15) })];
    expect(selectColdStart(setup('2026-06-14', { krs: late }))).toBeNull(); // not made yet
    expect(selectColdStart(setup('2026-06-15', { krs: late }))?.krId).toBe('kr-focus');
    expect(selectColdStart(setup('2026-06-21', { krs: late }))?.krId).toBe('kr-focus');
    expect(selectColdStart(setup('2026-06-22', { krs: late }))).toBeNull();
  });

  test('a manual key result made earlier does not start the window', () => {
    // The manual one is from Jun 1; the tracked one from Jun 20: the window is Jun 20-26.
    const krs = [
      kr('kr-manual', 'o-1', 'manual', { createdAt: JUN_1 }),
      kr('kr-focus', 'o-1', 'focus_pomodoros', { createdAt: localNoon(2026, 6, 20) }),
    ];
    expect(selectColdStart(setup('2026-06-05', { krs }))).toBeNull();
    expect(selectColdStart(setup('2026-06-20', { krs }))?.krId).toBe('kr-focus');
  });

  test('the anchor is the earliest local creation date among the tracked key results', () => {
    const cycle = { month: 5, year: 2026 };
    expect(coldStartAnchor(cycle, [{ createdAt: localNoon(2026, 6, 20) }, { createdAt: localNoon(2026, 6, 12) }])).toBe('2026-06-12');
    expect(coldStartAnchor(cycle, [{ createdAt: '2026-05-20T12:00:00.000Z' }])).toBe('2026-06-01'); // never before the 1st
    expect(coldStartAnchor(cycle, [])).toBeNull();
  });

  test('a cycle that has not reached its 1st does not start early, even if the goal was made before', () => {
    // January 2027 holds the week of Dec 28; its 1st is Jan 1. A key result made Dec 29 waits for the 1st.
    const jan: PaceCycle = { id: 'c-jan', name: 'January 2027', month: 0, year: 2027 };
    const krs = [kr('kr-focus', 'o-1', 'focus_pomodoros', { createdAt: localNoon(2026, 12, 29) })];
    const input = (day: string) => setup(day, { cycle: jan, objectives: [obj('o-1', 0, 'c-jan')], krs });
    expect(selectColdStart(input('2026-12-29'))).toBeNull();
    expect(selectColdStart(input('2027-01-01'))?.krId).toBe('kr-focus');
  });

  test('a closed cycle never shows it', () => {
    const krs = [kr('kr-focus', 'o-1', 'focus_pomodoros', { createdAt: localNoon(2026, 6, 25) })];
    expect(selectColdStart(setup('2026-06-28', { krs }))).toBeNull();
  });

  test('no cycle, no prompt', () => {
    expect(selectColdStart(setup('2026-06-03', { cycle: null }))).toBeNull();
  });
});

test.describe('when it applies (D6)', () => {
  test('every tracked key result is at zero: the prompt names the first one in panel order', () => {
    const objectives = [obj('o-1', 0), obj('o-2', 1)];
    const krs = [
      kr('kr-second', 'o-2', 'focus_hours'),
      kr('kr-first', 'o-1', 'completed_tasks', { unit: 'tasks' }),
      kr('kr-first-b', 'o-1', 'focus_pomodoros'),
    ];
    const nudge = selectColdStart(setup('2026-06-03', { objectives, krs }));
    expect(nudge).toMatchObject({
      dateISO: '2026-06-03', cycleId: 'c-jun', month: '2026-06', objectiveId: 'o-1',
      krId: 'kr-first', krTitle: 'KR kr-first', mode: 'completed_tasks', habitName: null,
      rescue: { kind: 'starter_task' },
    });
  });

  test('one tracked key result above zero turns it off for the whole cycle', () => {
    const krs = [kr('kr-a', 'o-1', 'focus_pomodoros'), kr('kr-b', 'o-1', 'completed_tasks')];
    const tasks = [task('t-b', 'kr-b', { isCompleted: true, completedAt: '2026-06-02T10:00:00.000Z' })];
    expect(selectColdStart(setup('2026-06-03', { krs, tasks }))).toBeNull();
  });

  test('manual key results neither trigger it nor block it', () => {
    const onlyManual = [kr('kr-m', 'o-1', 'manual')];
    expect(selectColdStart(setup('2026-06-03', { krs: onlyManual }))).toBeNull();
    // A manual key result with progress does not stop the tracked one at zero.
    const mixed = [kr('kr-m', 'o-1', 'manual', { currentValue: 9 }), kr('kr-focus', 'o-1', 'focus_pomodoros')];
    expect(selectColdStart(setup('2026-06-03', { krs: mixed }))?.krId).toBe('kr-focus');
  });

  test('a habit key result without a habit is not tracked, so it cannot be the target', () => {
    const krs = [kr('kr-habit', 'o-1', 'habit', { habitId: 'h-gone', unit: 'ticks' })];
    expect(selectColdStart(setup('2026-06-03', { krs }))).toBeNull();
  });

  test('a habit key result offers Show habit, with no claim that the habit lapsed', () => {
    const krs = [kr('kr-habit', 'o-1', 'habit', { habitId: 'h-1', unit: 'ticks' })];
    const nudge = selectColdStart(setup('2026-06-03', { krs, habits: [habit('h-1')] }));
    expect(nudge).toMatchObject({ krId: 'kr-habit', mode: 'habit', habitName: 'Habit h-1', rescue: { kind: 'show_habit', habitId: 'h-1' } });
  });
});

test.describe('the rescue is the drift ladder (D7)', () => {
  test('an open task linked to the key result that is not in today\'s plan: Add to today', () => {
    const tasks = [task('t-open', 'kr-focus')];
    expect(selectColdStart(setup('2026-06-03', { tasks }))?.rescue).toMatchObject({ kind: 'add_to_today', taskId: 't-open' });
  });

  test('work already in today\'s plan counts as acted on today: the next key result is named, else none', () => {
    const krs = [kr('kr-a', 'o-1', 'focus_pomodoros'), kr('kr-b', 'o-1', 'completed_tasks')];
    const tasks = [task('t-a', 'kr-a')];
    const planned = { plan: { taskIds: ['t-a'], skippedIds: [] as string[] } };
    expect(selectColdStart(setup('2026-06-03', { krs, tasks, extra: planned }))?.krId).toBe('kr-b');
    expect(selectColdStart(setup('2026-06-03', { krs: [krs[0]], tasks, extra: planned }))).toBeNull();
  });

  test('a task skipped today is a decision the prompt does not undo', () => {
    const tasks = [task('t-a', 'kr-focus')];
    expect(selectColdStart(setup('2026-06-03', { tasks, extra: { plan: { taskIds: [], skippedIds: ['t-a'] } } }))).toBeNull();
  });

  test('a task of the same key result in an earlier cycle: Move to this cycle', () => {
    const mayObjective = obj('o-may', 0, 'c-may');
    const mayKr = kr('kr-may', 'o-may', 'focus_pomodoros');
    const tasks = [task('t-rolled', 'kr-may')];
    const input = setup('2026-06-03', {
      cycles: [MAY, JUNE],
      objectives: [obj('o-1', 0), { ...mayObjective, title: 'o-1' }],
      krs: [kr('kr-focus', 'o-1', 'focus_pomodoros', { title: 'KR kr-may' }), { ...mayKr, title: 'KR kr-may' }],
      tasks,
    });
    expect(selectColdStart(input)?.rescue).toMatchObject({ kind: 'move_to_cycle', taskId: 't-rolled' });
  });

  test('a linked task finished today counts as acted on, though a focus key result still reads zero', () => {
    // A focus key result counts sessions, so a task finished today leaves it at zero: model "zero yet acted".
    // (Sessions on a linked task make the value positive, and the prompt ends by itself.)
    const tasks = [task('t-a', 'kr-focus', { isCompleted: true, completedAt: localNoon(2026, 6, 3) })];
    expect(selectColdStart(setup('2026-06-03', { tasks }))).toBeNull();
  });

  test('once the Pomodoro budget is spent only habit key results are offered (D22)', () => {
    const krs = [kr('kr-focus', 'o-1', 'focus_pomodoros'), kr('kr-habit', 'o-1', 'habit', { habitId: 'h-1', unit: 'ticks' })];
    const spent = { budgetUsedUp: true };
    expect(selectColdStart(setup('2026-06-03', { krs, habits: [habit('h-1')], extra: spent }))?.krId).toBe('kr-habit');
    expect(selectColdStart(setup('2026-06-03', { extra: spent }))).toBeNull();
  });
});

test.describe('the slot contract', () => {
  test('a pinned key result is the only one considered, and nothing else takes its place', () => {
    const krs = [kr('kr-a', 'o-1', 'focus_pomodoros'), kr('kr-b', 'o-1', 'completed_tasks')];
    expect(selectColdStart(setup('2026-06-03', { krs, extra: { pinnedKrId: 'kr-b' } }))?.krId).toBe('kr-b');
    expect(selectColdStart(setup('2026-06-03', { krs, extra: { pinnedKrId: 'kr-gone' } }))).toBeNull();
  });

  test('it stays quiet while First-Win setup is open, and the day setup was finished or skipped (R15)', () => {
    expect(selectColdStart(setup('2026-06-03', { extra: { setupOpen: true } }))).toBeNull();
    const done = finishSetup(EMPTY_FIRST_WIN, '2026-06-03');
    expect(selectColdStart(setup('2026-06-03', { state: done }))).toBeNull();
    expect(selectColdStart(setup('2026-06-04', { state: done }))?.krId).toBe('kr-focus');
  });
});

test.describe('how often it shows (D18, R16)', () => {
  const month = '2026-06';

  test('"Not this cycle" ends it for that month only', () => {
    const dismissed = dismissColdStart(EMPTY_FIRST_WIN, month);
    expect(selectColdStart(setup('2026-06-03', { state: dismissed }))).toBeNull();
    // A dismissal from May does not follow the user into June.
    expect(selectColdStart(setup('2026-06-03', { state: dismissColdStart(EMPTY_FIRST_WIN, '2026-05') }))?.krId).toBe('kr-focus');
  });

  test('it shows on at most 3 days, counting only the days it was shown', () => {
    expect(COLD_START_MAX_SHOWN_DAYS).toBe(3);
    let state = EMPTY_FIRST_WIN;
    for (const day of ['2026-06-01', '2026-06-02']) state = recordColdStartShown(state, month, day);
    expect(selectColdStart(setup('2026-06-03', { state }))?.krId).toBe('kr-focus');
    state = recordColdStartShown(state, month, '2026-06-03');
    expect(selectColdStart(setup('2026-06-04', { state }))).toBeNull();
  });

  test('the third day still shows on that day itself (the slot pinned it)', () => {
    let state = EMPTY_FIRST_WIN;
    for (const day of ['2026-06-01', '2026-06-02', '2026-06-03']) state = recordColdStartShown(state, month, day);
    expect(selectColdStart(setup('2026-06-03', { state }))?.krId).toBe('kr-focus');
  });

  test('recording a shown day is idempotent, and a new month starts a fresh record', () => {
    const once = recordColdStartShown(EMPTY_FIRST_WIN, month, '2026-06-02');
    expect(recordColdStartShown(once, month, '2026-06-02')).toBe(once);
    const next = recordColdStartShown(once, '2026-07', '2026-07-02');
    expect(next.coldStart).toEqual({ month: '2026-07', shownOn: ['2026-07-02'], dismissed: false });
  });

  test('dismissing keeps the days already shown', () => {
    const state = dismissColdStart(recordColdStartShown(EMPTY_FIRST_WIN, month, '2026-06-02'), month);
    expect(state.coldStart).toEqual({ month, shownOn: ['2026-06-02'], dismissed: true });
  });
});

test.describe('the empty-plan starter target (D17, R11)', () => {
  const target = (day: string, s: Setup = {}, snoozes: SnoozeState = EMPTY_SNOOZES) =>
    starterTargetKr({ ...setup(day, s), snoozes });

  test('the first key result, in panel order, that a task can move', () => {
    const objectives = [obj('o-1', 0), obj('o-2', 1)];
    const krs = [
      kr('kr-manual', 'o-1', 'manual'),
      kr('kr-habit', 'o-1', 'habit', { habitId: 'h-1' }),
      kr('kr-hours', 'o-2', 'focus_hours', { unit: 'hours' }),
    ];
    expect(target('2026-06-03', { objectives, krs, habits: [habit('h-1')] })).toMatchObject({ krId: 'kr-hours', objectiveId: 'o-2' });
  });

  test('none when no key result can be moved by a task', () => {
    expect(target('2026-06-03', { krs: [kr('kr-manual', 'o-1', 'manual')] })).toBeNull();
    expect(target('2026-06-03', { cycle: null })).toBeNull();
  });

  test('skips a key result the user snoozed today, or already acted on', () => {
    const krs = [kr('kr-a', 'o-1', 'focus_pomodoros'), kr('kr-b', 'o-1', 'completed_tasks')];
    const snoozed: SnoozeState = { v: 1, entries: { 'c-jun:kr-a': { snoozeUntil: '2026-06-04', count: 1 } } };
    expect(target('2026-06-03', { krs }, snoozed)?.krId).toBe('kr-b');
    expect(target('2026-06-04', { krs }, snoozed)?.krId).toBe('kr-a'); // the snooze is over

    const tasks = [task('t-a', 'kr-a', { isCompleted: true, completedAt: localNoon(2026, 6, 3) })];
    expect(target('2026-06-03', { krs, tasks })?.krId).toBe('kr-b');
  });

  test('when every one was acted on today it is the first of them: an empty plan is never a dead end', () => {
    // A new install finishes its one task: the key result moved, the plan is empty, and the form is how to keep going.
    const krs = [kr('kr-a', 'o-1', 'completed_tasks'), kr('kr-b', 'o-1', 'focus_pomodoros')];
    const tasks = [
      task('t-a', 'kr-a', { isCompleted: true, completedAt: localNoon(2026, 6, 3) }),
      task('t-b', 'kr-b', { isCompleted: true, completedAt: localNoon(2026, 6, 3) }),
    ];
    expect(target('2026-06-03', { krs, tasks })?.krId).toBe('kr-a');
  });

  test('but a snoozed or finished key result is never the fallback', () => {
    const snoozed: SnoozeState = { v: 1, entries: { 'c-jun:kr-a': { snoozeUntil: '2026-06-04', count: 1 } } };
    const tasks = [task('t-a', 'kr-a', { isCompleted: true, completedAt: localNoon(2026, 6, 3) })];
    expect(target('2026-06-03', { krs: [kr('kr-a', 'o-1', 'focus_pomodoros')], tasks }, snoozed)).toBeNull();
    const done = [kr('kr-a', 'o-1', 'completed_tasks', { targetValue: 1 })];
    expect(target('2026-06-03', { krs: done, tasks })).toBeNull();
  });

  test('skips a key result that is already done', () => {
    const krs = [kr('kr-a', 'o-1', 'completed_tasks', { targetValue: 1 }), kr('kr-b', 'o-1', 'focus_pomodoros')];
    const tasks = [task('t-a', 'kr-a', { isCompleted: true, completedAt: '2026-06-02T10:00:00.000Z' })];
    expect(target('2026-06-03', { krs, tasks })?.krId).toBe('kr-b');
  });
});

test.describe('the empty-plan form hides only for a prompt that offers a task rescue (R11)', () => {
  test('a habit nudge or no prompt leaves the form; a task rescue takes its place', () => {
    expect(offersTaskRescue(null)).toBe(false);
    expect(offersTaskRescue({ kind: 'show_habit', habitId: 'h', habitName: 'H' })).toBe(false);
    for (const kind of ['add_to_today', 'move_to_cycle'] as const) {
      expect(offersTaskRescue({ kind, taskId: 't', taskTitle: 'T' })).toBe(true);
    }
    expect(offersTaskRescue({ kind: 'starter_task' })).toBe(true);
  });
});

test.describe('where Copy takes goals from (D21)', () => {
  const cycle = (id: string, month: number, year: number) => ({ id, month, year, createdAt: '2026-01-01T00:00:00.000Z' });
  const goal = (cycleId: string) => ({ cycleId });

  test('the most recent earlier cycle that has goals, skipping empty months', () => {
    const cycles = [cycle('apr', 3, 2026), cycle('may', 4, 2026), cycle('jun', 5, 2026)];
    expect(copySourceCycle(cycles, [goal('apr')], 5, 2026)?.id).toBe('apr'); // May is empty
    expect(copySourceCycle(cycles, [goal('apr'), goal('may')], 5, 2026)?.id).toBe('may');
  });

  test('never the target month or a later one', () => {
    const cycles = [cycle('jun', 5, 2026), cycle('jul', 6, 2026)];
    expect(copySourceCycle(cycles, [goal('jun'), goal('jul')], 5, 2026)).toBeNull();
  });

  test('across the new year', () => {
    const cycles = [cycle('dec', 11, 2026), cycle('jan', 0, 2027)];
    expect(copySourceCycle(cycles, [goal('dec')], 0, 2027)?.id).toBe('dec');
  });

  test('of twin months, the one that has the goals', () => {
    const cycles = [cycle('may-a', 4, 2026), cycle('may-b', 4, 2026)];
    expect(copySourceCycle(cycles, [goal('may-b')], 5, 2026)?.id).toBe('may-b');
  });

  test('none when nothing earlier has goals', () => {
    expect(copySourceCycle([cycle('may', 4, 2026)], [], 5, 2026)).toBeNull();
    expect(copySourceCycle([], [], 5, 2026)).toBeNull();
  });
});

test.describe('when First-Win opens by itself (D13, R14)', () => {
  test('only with no objectives and no tasks at all, and not once it was skipped or started', () => {
    expect(shouldAutoOpenSetup({ objectives: 0, tasks: 0, state: EMPTY_FIRST_WIN })).toBe(true);
    expect(shouldAutoOpenSetup({ objectives: 1, tasks: 0, state: EMPTY_FIRST_WIN })).toBe(false);
    // A user who only ever used the timer has tasks, so they are not new.
    expect(shouldAutoOpenSetup({ objectives: 0, tasks: 3, state: EMPTY_FIRST_WIN })).toBe(false);
    expect(shouldAutoOpenSetup({ objectives: 0, tasks: 0, state: finishSetup(EMPTY_FIRST_WIN, '2026-06-03') })).toBe(false);
  });
});

test.describe('the device-local state', () => {
  test('anything unreadable reads as empty', () => {
    expect(parseFirstWinState(null)).toEqual(EMPTY_FIRST_WIN);
    expect(parseFirstWinState('not json')).toEqual(EMPTY_FIRST_WIN);
    expect(parseFirstWinState('{"v":2,"setupDone":true}')).toEqual(EMPTY_FIRST_WIN);
    expect(parseFirstWinState('[]')).toEqual(EMPTY_FIRST_WIN);
  });

  test('a field is read on its own: a bad one does not take the others with it', () => {
    const raw = JSON.stringify({
      v: 1, setupDone: true, handledOn: 'yesterday',
      coldStart: { month: 'June', shownOn: 'x', dismissed: 1 },
      zeroSeen: { month: '2026-06', date: '2026-06-02' },
      firstMove: 7,
    });
    const state = parseFirstWinState(raw);
    expect(state.setupDone).toBe(true);
    expect(state.handledOn).toBeNull();
    expect(state.coldStart).toBeNull();
    expect(state.zeroSeen).toEqual({ month: '2026-06', date: '2026-06-02' });
    expect(state.firstMove).toBeNull();
  });

  test('a valid state round-trips', () => {
    const state: FirstWinState = {
      v: 1, setupDone: true, handledOn: '2026-06-03',
      coldStart: { month: '2026-06', shownOn: ['2026-06-02', '2026-06-03'], dismissed: false },
      zeroSeen: { month: '2026-06', date: '2026-06-01' },
      firstMove: { month: '2026-06', krId: 'kr-a', value: 2, date: '2026-06-04', hidden: false },
    };
    expect(parseFirstWinState(JSON.stringify(state))).toEqual(state);
  });

  test('the month key is the cycle month as YYYY-MM', () => {
    expect(monthKeyOf({ month: 0, year: 2027 })).toBe('2027-01');
    expect(monthKeyOf({ month: 11, year: 2026 })).toBe('2026-12');
  });
});

test.describe('the first-move line (D4, R13)', () => {
  const krs = [kr('kr-focus', 'o-1', 'focus_pomodoros')];
  const ran = (date: string) => ({ date, sessions: [session('t-1')] });
  const tasks = [task('t-1', 'kr-focus')];

  /** What the Day plan passes on a day: the snapshot of that day's data. */
  function step(todayISO: string, state: FirstWinState, history: Array<ReturnType<typeof ran>> = [], s: Setup = {}) {
    const input = setup(todayISO, { krs, tasks, history, ...s });
    return stepFirstMove({
      todayISO,
      cycle: input.cycle,
      snapshot: input.snapshot,
      keyResults: input.keyResults,
      habits: input.habits,
      ctx: { tasks: input.tasks, history: input.history, habits: input.habits, reviews: [], focusDurationMinutes: 25 },
      state,
    });
  }

  test('a cycle seen at zero is remembered', () => {
    const { state, line } = step('2026-06-02', EMPTY_FIRST_WIN);
    expect(line).toBeNull();
    expect(state.zeroSeen).toEqual({ month: '2026-06', date: '2026-06-02' });
  });

  test('the first time it moves, the line shows that day with the key result and its value', () => {
    const seen = step('2026-06-02', EMPTY_FIRST_WIN).state;
    const { state, line } = step('2026-06-03', seen, [ran('2026-06-03')]);
    expect(line).toEqual({ krId: 'kr-focus', krTitle: 'KR kr-focus', value: 1, target: 20, unit: 'pomodoros' });
    expect(state.firstMove).toEqual({ month: '2026-06', krId: 'kr-focus', value: 1, date: '2026-06-03', hidden: false });
    expect(formatFirstMove(line!)).toBe('First progress this cycle: KR kr-focus, 1 of 20 pomodoros.');
  });

  test('progress made the day it was first seen at zero is a first move', () => {
    const seen = step('2026-06-02', EMPTY_FIRST_WIN).state;
    const { line, state } = step('2026-06-02', seen, [ran('2026-06-02')]);
    expect(line?.krId).toBe('kr-focus');
    expect(state.firstMove).toMatchObject({ date: '2026-06-02', hidden: false });
  });

  test('progress from earlier days, found when the screen is first opened later, is consumed without a line', () => {
    // The app can start on Session: days of pomodoros pass with Day plan closed. "First progress" must not claim day 5.
    const seen = step('2026-06-01', EMPTY_FIRST_WIN).state;
    const { line, state } = step('2026-06-05', seen, [ran('2026-06-02'), ran('2026-06-03'), ran('2026-06-04')]);
    expect(line).toBeNull();
    expect(state.firstMove).toMatchObject({ month: '2026-06', date: '2026-06-05', hidden: true });
    // And it never comes back for the cycle.
    expect(step('2026-06-06', state, [ran('2026-06-02')]).line).toBeNull();
  });

  test("yesterday's record is not taken back when the key result reads zero today", () => {
    const record = { month: '2026-06', krId: 'kr-focus', value: 1, date: '2026-06-03', hidden: false };
    const state: FirstWinState = { ...EMPTY_FIRST_WIN, zeroSeen: { month: '2026-06', date: '2026-06-02' }, firstMove: record };
    // No sessions in the data today (say a task was reopened): the record of the day it happened stays, so it cannot re-fire.
    const out = step('2026-06-04', state, []);
    expect(out.state.firstMove).toEqual(record);
    expect(out.line).toBeNull();
  });

  test('the line is for that day only, and once per cycle', () => {
    const seen = step('2026-06-02', EMPTY_FIRST_WIN).state;
    const fired = step('2026-06-03', seen, [ran('2026-06-03')]).state;
    expect(step('2026-06-04', fired, [ran('2026-06-03')]).line).toBeNull();
    // A second key result moving later does not bring it back.
    expect(step('2026-06-05', fired, [ran('2026-06-03'), ran('2026-06-05')]).line).toBeNull();
  });

  test('hiding it keeps it hidden for the rest of the day', () => {
    const seen = step('2026-06-02', EMPTY_FIRST_WIN).state;
    const fired = step('2026-06-03', seen, [ran('2026-06-03')]).state;
    expect(step('2026-06-03', hideFirstMove(fired), [ran('2026-06-03')]).line).toBeNull();
  });

  test('a cycle that was never seen at zero never fires (an existing user with progress on upgrade)', () => {
    const { state, line } = step('2026-06-10', EMPTY_FIRST_WIN, [ran('2026-06-09')]);
    expect(line).toBeNull();
    expect(state.zeroSeen).toBeNull();
    expect(state.firstMove).toBeNull();
  });

  test('progress that predates the sighting (a stale local doc that later merged it) is consumed silently', () => {
    // Seen at zero on Jun 10 from a doc that lacked Jun 5's session; the merge then brings it.
    const stale: FirstWinState = { ...EMPTY_FIRST_WIN, zeroSeen: { month: '2026-06', date: '2026-06-10' } };
    const { state, line } = step('2026-06-11', stale, [ran('2026-06-05')]);
    expect(line).toBeNull();
    expect(state.firstMove).toMatchObject({ month: '2026-06', hidden: true });
    expect(step('2026-06-12', state, [ran('2026-06-05'), ran('2026-06-12')]).line).toBeNull();
  });

  test('a key result that drops back to zero the same day takes its line back, and the real first move still fires', () => {
    const seen = step('2026-06-02', EMPTY_FIRST_WIN).state;
    const fired = step('2026-06-03', seen, [ran('2026-06-03')]).state;
    // The session is deleted: the key result is at zero again.
    const undone = step('2026-06-03', fired, []);
    expect(undone.line).toBeNull();
    expect(undone.state.firstMove).toBeNull();
    // A real first move later that day fires.
    expect(step('2026-06-03', undone.state, [ran('2026-06-03')]).line?.krId).toBe('kr-focus');
  });

  test('manual progress does not count as a move, nor does it hide the zero sighting', () => {
    const manual = [kr('kr-manual', 'o-1', 'manual', { currentValue: 9 }), kr('kr-focus', 'o-1', 'focus_pomodoros')];
    const { state } = step('2026-06-02', EMPTY_FIRST_WIN, [], { krs: manual });
    expect(state.zeroSeen).toEqual({ month: '2026-06', date: '2026-06-02' });
  });

  test('a cycle with nothing tracked records nothing', () => {
    const manualOnly = [kr('kr-manual', 'o-1', 'manual')];
    const { state, line } = step('2026-06-02', EMPTY_FIRST_WIN, [], { krs: manualOnly });
    expect(line).toBeNull();
    expect(state).toBe(EMPTY_FIRST_WIN);
  });

  test('nothing changes when nothing happened: the same state object comes back', () => {
    const seen = step('2026-06-02', EMPTY_FIRST_WIN).state;
    expect(step('2026-06-03', seen).state).toBe(seen);
  });

  test('a new month can fire again', () => {
    const june: FirstWinState = {
      ...EMPTY_FIRST_WIN,
      zeroSeen: { month: '2026-06', date: '2026-06-02' },
      firstMove: { month: '2026-06', krId: 'kr-focus', value: 1, date: '2026-06-03', hidden: false },
    };
    const julyCycle: PaceCycle = { id: 'c-jul', name: 'July 2026', month: 6, year: 2026 };
    const julyKrs = [kr('kr-focus', 'o-j', 'focus_pomodoros', { createdAt: localNoon(2026, 7, 1) })];
    const julyObjectives = [obj('o-j', 0, 'c-jul')];
    const stepJuly = (day: string, state: FirstWinState, history: Array<ReturnType<typeof ran>> = []) => {
      const input = setup(day, { cycle: julyCycle, objectives: julyObjectives, krs: julyKrs, tasks, history });
      return stepFirstMove({
        todayISO: day, cycle: input.cycle, snapshot: input.snapshot, keyResults: input.keyResults, habits: [],
        ctx: { tasks: input.tasks, history: input.history, habits: [], reviews: [], focusDurationMinutes: 25 }, state,
      });
    };
    const seen = stepJuly('2026-07-02', june).state;
    expect(seen.zeroSeen).toEqual({ month: '2026-07', date: '2026-07-02' });
    expect(stepJuly('2026-07-03', seen, [ran('2026-07-03')]).line?.krId).toBe('kr-focus');
  });

  test('a fractional value is shown without a long tail', () => {
    expect(formatFirstMove({ krId: 'k', krTitle: 'Deep work', value: 0.4166, target: 10, unit: 'hours' })).toBe(
      'First progress this cycle: Deep work, 0.42 of 10 hours.',
    );
    expect(formatFirstMove({ krId: 'k', krTitle: 'Deep work', value: 2, target: 10, unit: '' })).toBe(
      'First progress this cycle: Deep work, 2 of 10.',
    );
  });
});

test.describe('the cold-start hint follows the key result', () => {
  test('a focus key result asks for a session, a task one for a finished task, a habit one for a tick', () => {
    expect(coldStartHint('focus_pomodoros', null)).toBe('One focus session gets it moving.');
    expect(coldStartHint('focus_hours', null)).toBe('One focus session gets it moving.');
    expect(coldStartHint('completed_tasks', null)).toBe('Finishing one task gets it moving.');
    expect(coldStartHint('habit', 'Meditate')).toBe('One tick of Meditate gets it moving.');
  });
});

test.describe('where a rescue puts its task (D25)', () => {
  test('only the cold-start prompt puts it first; drift keeps the end of Up next', () => {
    expect(rescueTaskGoesFirst(COLD_START_PROMPT)).toBe(true);
    expect(rescueTaskGoesFirst(DRIFT_PROMPT)).toBe(false);
    expect(rescueTaskGoesFirst(REVIEW_PROMPT)).toBe(false);
  });
});

test.describe('the starter task every first-step surface adds', () => {
  test('one pomodoro, Do, today, linked to the key result, with the id and clock it was given', () => {
    const t = newStarterTask({ id: 't-1', title: 'Outline it', keyResultId: 'kr-9', now: '2026-06-03T09:00:00.000Z' });
    expect(t).toEqual({
      id: 't-1', title: 'Outline it', estimatedPomodoros: 1, completedPomodoros: 0, isCompleted: false,
      createdAt: '2026-06-03T09:00:00.000Z', category: 'do', bucket: 'today', keyResultId: 'kr-9', todos: [], comments: [],
    });
  });

  test('two calls never share their lists', () => {
    const a = newStarterTask({ id: 'a', title: 'A', keyResultId: 'k' });
    const b = newStarterTask({ id: 'b', title: 'B', keyResultId: 'k' });
    a.todos.push({ id: 'x', text: 'x', completed: false, createdAt: '' } as never);
    expect(b.todos).toHaveLength(0);
  });
});

test.describe('when a habit tick first counts for the cycle', () => {
  // Ticks count only inside the cycle's calendar month (pace.ts), and Day plan's cycle is next month in the last days of one.
  const JANUARY = { month: 0, year: 2027 };

  test('in the last days of December the first tick that counts for January is 1 January', () => {
    expect(habitTicksCountFrom('2026-12-28', JANUARY)).toBe('2027-01-01');
    expect(habitTicksCountFrom('2026-12-31', JANUARY)).toBe('2027-01-01');
  });

  test('from the 1st on, and for any cycle of the month being lived, today already counts', () => {
    expect(habitTicksCountFrom('2027-01-01', JANUARY)).toBeNull();
    expect(habitTicksCountFrom('2027-01-20', JANUARY)).toBeNull();
    expect(habitTicksCountFrom('2026-06-03', { month: 5, year: 2026 })).toBeNull();
  });

  test('the year rolls with the month key', () => {
    expect(habitTicksCountFrom('2026-11-30', { month: 11, year: 2026 })).toBe('2026-12-01');
  });
});

test.describe("the empty plan's starter form (R11)", () => {
  const base = { hasTarget: true, stepAside: false, hasText: false, focused: false };

  test('it shows when a task can move a key result and no prompt offers its own rescue', () => {
    expect(showStarterForm(base)).toBe(true);
  });

  test('it never shows without a key result a task can move', () => {
    expect(showStarterForm({ ...base, hasTarget: false })).toBe(false);
    expect(showStarterForm({ ...base, hasTarget: false, hasText: true, focused: true, stepAside: true })).toBe(false);
  });

  test('it steps aside while a prompt offers a task rescue', () => {
    expect(showStarterForm({ ...base, stepAside: true })).toBe(false);
  });

  test('but not while it holds text or has focus: that would swallow what is being typed', () => {
    expect(showStarterForm({ ...base, stepAside: true, hasText: true })).toBe(true);
    expect(showStarterForm({ ...base, stepAside: true, focused: true })).toBe(true);
  });
});
