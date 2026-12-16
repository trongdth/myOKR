import { test, expect } from '@playwright/test';
import * as Automerge from '@automerge/automerge';

const FROZEN_MS = Date.UTC(2026, 0, 15, 9, 0, 0); // Thursday 2026-01-15 (UTC)

function createMobileImmutableFixture(): Uint8Array {
  const s = (v: string) => new Automerge.ImmutableString(v);
  let doc = Automerge.init<Record<string, unknown>>();
  doc = Automerge.change(doc, (d) => {
    d.cycles = [
      {
        id: s('mob-cycle-jan'),
        name: s('January 2026'),
        month: 0,
        year: 2026,
        isActive: true,
        createdAt: s('2026-01-01T00:00:00.000Z'),
      },
      {
        id: s('mob-cycle-future'),
        name: s('March 2026'),
        month: 2,
        year: 2026,
        isActive: false,
        createdAt: s('2026-01-02T00:00:00.000Z'),
      },
      {
        id: s('mob-cycle-reviewed'),
        name: s('February 2026'),
        month: 1,
        year: 2026,
        isActive: false,
        createdAt: s('2026-01-03T00:00:00.000Z'),
      },
    ];
    d.objectives = [
      {
        id: s('mob-obj-1'),
        cycleId: s('mob-cycle-jan'),
        title: s('Ship Mobile Parity'),
        order: 0,
        createdAt: s('2026-01-01T00:00:00.000Z'),
      },
    ];
    d.keyResults = [
      {
        id: s('mob-kr-manual'),
        objectiveId: s('mob-obj-1'),
        title: s('Manual KR'),
        targetValue: 100,
        currentValue: 20,
        unit: s('%'),
        confidence: s('on_track'),
        completionMode: s('manual'),
        order: 0,
        createdAt: s('2026-01-01T00:00:00.000Z'),
        updatedAt: s('2026-01-01T00:00:00.000Z'),
      },
      {
        id: s('mob-kr-habit'),
        objectiveId: s('mob-obj-1'),
        title: s('Daily Reading KR'),
        targetValue: 10,
        currentValue: 0,
        unit: s('ticks'),
        confidence: s('not_set'),
        completionMode: s('habit'),
        habitId: s('mob-habit-1'),
        order: 1,
        createdAt: s('2026-01-01T00:00:00.000Z'),
        updatedAt: s('2026-01-01T00:00:00.000Z'),
      },
    ];
    d.habits = [
      {
        id: s('mob-habit-1'),
        name: s('Read 20 pages'),
        status: s('in_progress'),
        ticks: [s('2026-01-10'), s('2026-01-12')],
        createdAt: s('2026-01-01T00:00:00.000Z'),
        updatedAt: s('2026-01-12T00:00:00.000Z'),
      },
    ];
    d.tasks = [
      {
        id: s('mob-task-clean'),
        title: s('Clean Mobile Task'),
        description: s('Original mobile notes'),
        estimatedPomodoros: 3,
        completedPomodoros: 0,
        isCompleted: false,
        bucket: s('today'),
        category: s('do'),
        keyResultId: s('mob-kr-manual'),
        todos: [{ id: s('mob-todo-1'), text: s('Step A'), completed: false, createdAt: s('2026-01-01T00:00:00.000Z') }],
        comments: [],
        createdAt: s('2026-01-01T00:00:00.000Z'),
        updatedAt: s('2026-01-10T00:00:00.000Z'),
      },
      {
        id: s('mob-task-history'),
        title: s('Logged Task'),
        estimatedPomodoros: 2,
        completedPomodoros: 1,
        isCompleted: false,
        bucket: s('this_week'),
        category: s('decide'),
        createdAt: s('2026-01-01T00:00:00.000Z'),
        updatedAt: s('2026-01-10T00:00:00.000Z'),
      },
      {
        id: s('mob-task-unlinked'),
        title: s('Unlinked Work'),
        estimatedPomodoros: 2,
        completedPomodoros: 1,
        isCompleted: false,
        bucket: s('backlog'),
        category: s('decide'),
        createdAt: s('2026-01-06T00:00:00.000Z'),
        updatedAt: s('2026-01-06T00:00:00.000Z'),
      },
    ];
    d.history = [
      {
        date: s('2026-01-07'),
        completedPomodoros: 2,
        totalFocusMinutes: 50,
        tasksCompleted: 0,
        sessions: [
          {
            startedAt: s('2026-01-07T09:00:00.000Z'),
            endedAt: s('2026-01-07T09:25:00.000Z'),
            type: s('focus'),
            taskId: s('mob-task-history'),
            completed: true,
          },
          {
            startedAt: s('2026-01-07T10:00:00.000Z'),
            endedAt: s('2026-01-07T10:25:00.000Z'),
            type: s('focus'),
            taskId: s('mob-task-unlinked'),
            completed: true,
          },
        ],
      },
    ];
    d.reviews = [
      {
        id: s('rev-feb-ref'),
        weekStartDate: s('2026-01-26'),
        weekEndDate: s('2026-02-01'),
        cycleId: s('mob-cycle-reviewed'),
        completedAt: s('2026-02-02T00:00:00.000Z'),
        entries: [],
        prompts: [],
        pomodoroStats: { totalPomodoros: 0, totalFocusMinutes: 0, tasksCompleted: 0, pomodorosByKeyResult: {} },
      },
      {
        id: s('rev-dec-done'),
        weekStartDate: s('2025-12-29'),
        weekEndDate: s('2026-01-04'),
        cycleId: s('mob-cycle-jan'),
        completedAt: s('2026-01-05T08:00:00.000Z'),
        entries: [],
        prompts: [],
        pomodoroStats: { totalPomodoros: 0, totalFocusMinutes: 0, tasksCompleted: 0, pomodorosByKeyResult: {} },
      },
    ];
    d.settings = {
      focusDuration: 25,
      shortBreakDuration: 5,
      longBreakDuration: 15,
      pomosBeforeLongBreak: 4,
      autoStartBreaks: false,
      autoStartFocus: false,
      ambientPreset: s('none'),
    };
  });
  return Automerge.save(doc);
}

test.describe('MCP Write Bridge Handler & Guardrails', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript((ms) => {
      const RealDate = Date;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Date = class extends RealDate {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        constructor(...args: any[]) { super(...(args.length ? args : [ms])); }
        static now() { return ms; }
      } as unknown as DateConstructor;
      window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    }, FROZEN_MS);
  });

  test('registers Channel on mount, enforces idempotencyKey, delete gate, and auto-starts when opted in', async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem('myokr_mcp_bridge_enabled', 'true');
      window.localStorage.setItem('myokr_mcp_allow_delete', 'false');
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });

    const calls = await page.evaluate(() => window.__tauriInvokeCalls ?? []);
    expect(calls.some((c) => c.cmd === 'mcp_webview_ready')).toBe(true);
    expect(calls.some((c) => c.cmd === 'mcp_bridge_start' && c.args?.deleteEnabled === false)).toBe(true);

    const idemRes = await page.evaluate(async () => {
      const dispatch = window.__dispatchMockMcpBridgeRequest!;
      const deadline = Date.now() + 10_000;
      const first = await dispatch({
        requestId: 'req-1',
        deadlineEpochMs: deadline,
        kind: 'write',
        op: 'plan_create_task',
        params: { title: 'Idempotent Task', estimatedPomodoros: 2 },
        idempotencyKey: 'idem-create-1',
      });
      const second = await dispatch({
        requestId: 'req-2',
        deadlineEpochMs: deadline,
        kind: 'write',
        op: 'plan_create_task',
        params: { title: 'Idempotent Task Renamed', estimatedPomodoros: 4 },
        idempotencyKey: 'idem-create-1',
      });
      const conflict = await dispatch({
        requestId: 'req-3',
        deadlineEpochMs: deadline,
        kind: 'write',
        op: 'focus_create_habit',
        params: { name: 'Reused Key Conflict' },
        idempotencyKey: 'idem-create-1',
      });
      const delDenied = await dispatch({
        requestId: 'req-4',
        deadlineEpochMs: deadline,
        kind: 'write',
        op: 'plan_delete_task',
        params: { taskId: (first.data as any).task.id, confirm: true },
      });
      const doc = await window.__getAutomergeDoc!();
      return {
        first,
        second,
        conflict,
        delDenied,
        matchingTasks: doc.tasks.filter((t) => t.title.startsWith('Idempotent Task')).length,
      };
    });

    expect(idemRes.first.ok).toBe(true);
    expect(idemRes.second.ok).toBe(true);
    expect((idemRes.second.data as any).task.id).toBe((idemRes.first.data as any).task.id);
    expect(idemRes.matchingTasks).toBe(1);
    expect(idemRes.conflict.ok).toBe(false);
    expect(idemRes.conflict.status).toBe(409);
    expect(idemRes.conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(idemRes.delDenied.ok).toBe(false);
    expect(idemRes.delDenied.status).toBe(403);
    expect(idemRes.delDenied.code).toBe('DELETE_DISABLED');
  });

  test('deadlineEpochMs aborts queued late write before Automerge.change behind slow mergeExternalBinary', async ({ page }) => {
    const mobileBytes = Array.from(createMobileImmutableFixture());
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });

    const out = await page.evaluate(async (bytesArr) => {
      const bytes = new Uint8Array(bytesArr);
      const mergePromise = window.__mergeExternalBinary!(bytes);
      // Enqueue bridge request immediately with an expired deadline relative to frozen clock / queued execution
      const expiredRes = await window.__dispatchMockMcpBridgeRequest!({
        requestId: 'req-expired',
        deadlineEpochMs: Date.now() - 1,
        kind: 'write',
        op: 'plan_create_task',
        params: { title: 'Ghost Late Task' },
      });
      await mergePromise;
      const doc = await window.__getAutomergeDoc!();
      return {
        expiredRes,
        hasGhost: doc.tasks.some((t) => String(t.title) === 'Ghost Late Task'),
      };
    }, mobileBytes);

    expect(out.expiredRes.ok).toBe(false);
    expect(out.expiredRes.status).toBe(504);
    expect(out.expiredRes.code).toBe('TIMEOUT');
    expect(out.hasGhost).toBe(false);
  });

  test('handles mobile ImmutableString fixtures via plainId, enforces all domain guardrails & delete safety', async ({ page }) => {
    const mobileBytes = Array.from(createMobileImmutableFixture());
    await page.addInitScript(() => {
      window.localStorage.setItem('myokr_mcp_allow_delete', 'true');
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });

    const res = await page.evaluate(async (bytesArr) => {
      await window.__mergeExternalBinary!(new Uint8Array(bytesArr));
      const dispatch = window.__dispatchMockMcpBridgeRequest!;
      const dl = () => Date.now() + 10_000;

      // 1. Update task written with ImmutableString + guardrails (clear notes, expectedUpdatedAt, derived KR)
      const clearBlocked = await dispatch({
        requestId: 'w-1',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_update_task',
        params: { taskId: 'mob-task-clean', notes: '' },
      });
      const conflictUpdate = await dispatch({
        requestId: 'w-2',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_update_task',
        params: { taskId: 'mob-task-clean', title: 'Stale', expectedUpdatedAt: '1999-01-01T00:00:00.000Z' },
      });
      const taskUpd = await dispatch({
        requestId: 'w-3',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_update_task',
        params: {
          taskId: 'mob-task-clean',
          title: 'Updated Mobile Task',
          todoOps: { toggleIds: ['mob-todo-1'], add: [{ text: 'Step B' }] },
          commentOps: { add: [{ text: 'Checked via MCP' }] },
        },
      });
      const derivedKrBlocked = await dispatch({
        requestId: 'w-4',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_update_key_result',
        params: { keyResultId: 'mob-kr-habit', currentValue: 99 },
      });

      // 2. Habits: future date blocked, set tick idempotent, delete converts linked KR to manual preserving 3 ticks
      const futureTick = await dispatch({
        requestId: 'w-5',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_set_habit_tick',
        params: { habitId: 'mob-habit-1', date: '2026-01-20', ticked: true },
      });
      const setTick1 = await dispatch({
        requestId: 'w-6',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_set_habit_tick',
        params: { habitId: 'mob-habit-1', date: '2026-01-15', ticked: true },
      });
      const setTickDup = await dispatch({
        requestId: 'w-7',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_set_habit_tick',
        params: { habitId: 'mob-habit-1', date: '2026-01-15', ticked: true },
      });
      const delHabit = await dispatch({
        requestId: 'w-8',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_delete_habit',
        params: { habitId: 'mob-habit-1', confirm: true },
      });

      // 3. Delete guardrails: task with history blocked, active today cycle blocked, reviewed cycle blocked, empty future cycle ok
      const delHistTask = await dispatch({
        requestId: 'w-9',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_delete_task',
        params: { taskId: 'mob-task-history', confirm: true },
      });
      const delActiveCycle = await dispatch({
        requestId: 'w-10',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_delete_cycle',
        params: { cycleId: 'mob-cycle-jan', confirm: true },
      });
      const delReviewedCycle = await dispatch({
        requestId: 'w-11',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_delete_cycle',
        params: { cycleId: 'mob-cycle-reviewed', confirm: true },
      });
      const delFutureCycle = await dispatch({
        requestId: 'w-12',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_delete_cycle',
        params: { cycleId: 'mob-cycle-future', confirm: true },
      });

      // 4. Analytics guardrails: unfinished week blocked, completed review blocked, valid draft + link unlinked tasks succeed
      const unfinishedDraft = await dispatch({
        requestId: 'w-13',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'analytics_save_review_draft',
        params: { weekStart: '2026-01-12', cycleId: 'mob-cycle-jan' },
      });
      const completedDraft = await dispatch({
        requestId: 'w-14',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'analytics_save_review_draft',
        params: { weekStart: '2025-12-29', cycleId: 'mob-cycle-jan' },
      });
      const linkedTasks = await dispatch({
        requestId: 'w-15',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'analytics_link_unlinked_tasks',
        params: { cycleId: 'mob-cycle-jan', assignments: { 'mob-task-unlinked': 'mob-kr-manual' } },
      });
      const validDraft = await dispatch({
        requestId: 'w-16',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'analytics_save_review_draft',
        params: {
          weekStart: '2026-01-05',
          cycleId: 'mob-cycle-jan',
          entries: [{ keyResultId: 'mob-kr-manual', currentValue: 45, confidence: 'at_risk' }],
          prompts: [{ type: 'one_change', answer: 'Protect morning deep work' }],
        },
      });

      // 5. Focus day plan live read & respectRunningFocus guard
      window.localStorage.setItem(
        'myokr_timer_state',
        JSON.stringify({
          sessionType: 'focus',
          timeLeft: 900,
          isRunning: true,
          lastUpdated: new Date().toISOString(),
          activeTaskId: 'mob-task-clean',
          completedPomos: 0,
          sessionStartedAt: new Date().toISOString(),
        }),
      );
      const skipRunningBlocked = await dispatch({
        requestId: 'w-17',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_update_day_plan',
        params: { action: 'skip_tasks', taskIds: ['mob-task-clean'], respectRunningFocus: true },
      });
      const pinOtherKeepsRunningFirst = await dispatch({
        requestId: 'w-18',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_update_day_plan',
        params: { action: 'pin_first', taskIds: ['mob-task-unlinked'], respectRunningFocus: true },
      });
      const liveFocus = await dispatch({
        requestId: 'r-1',
        deadlineEpochMs: dl(),
        kind: 'read',
        op: 'focus_get_day_plan',
        params: {},
      });

      const doc = await window.__getAutomergeDoc!();
      const convertedKr = doc.keyResults.find((k) => String(k.id) === 'mob-kr-habit');
      return {
        clearBlocked,
        conflictUpdate,
        taskUpd,
        derivedKrBlocked,
        futureTick,
        setTick1,
        setTickDup,
        delHabit,
        convertedKr: convertedKr ? JSON.parse(JSON.stringify(convertedKr)) : null,
        delHistTask,
        delActiveCycle,
        delReviewedCycle,
        delFutureCycle,
        unfinishedDraft,
        completedDraft,
        linkedTasks,
        validDraft,
        skipRunningBlocked,
        pinOtherKeepsRunningFirst,
        liveFocus,
      };
    }, mobileBytes);

    expect(res.clearBlocked.status).toBe(400);
    expect(res.clearBlocked.code).toBe('CLEAR_NOTES_GUARD');
    expect(res.conflictUpdate.status).toBe(409);
    expect(res.conflictUpdate.code).toBe('CONFLICT');
    expect(res.taskUpd.ok).toBe(true);
    expect((res.taskUpd.data as any).task.todos).toHaveLength(2);
    expect((res.taskUpd.data as any).task.comments).toHaveLength(1);
    expect(res.derivedKrBlocked.status).toBe(400);
    expect(res.derivedKrBlocked.code).toBe('DERIVED_KR_READONLY');

    expect(res.futureTick.status).toBe(400);
    expect(res.futureTick.code).toBe('FUTURE_DATE_FORBIDDEN');
    expect((res.setTick1.data as any).habit.ticks).toEqual(['2026-01-10', '2026-01-12', '2026-01-15']);
    expect((res.setTickDup.data as any).habit.ticks).toEqual(['2026-01-10', '2026-01-12', '2026-01-15']);
    expect(res.delHabit.ok).toBe(true);
    expect((res.delHabit.data as any).convertedKrIds).toEqual(['mob-kr-habit']);
    expect(res.convertedKr.completionMode).toBe('manual');
    expect(res.convertedKr.currentValue).toBe(3);

    expect(res.delHistTask.status).toBe(409);
    expect(res.delHistTask.code).toBe('TASK_HAS_HISTORY');
    expect(res.delActiveCycle.status).toBe(409);
    expect(res.delReviewedCycle.status).toBe(409);
    expect(res.delReviewedCycle.code).toBe('CYCLE_HAS_REVIEWS');
    expect(res.delFutureCycle.ok).toBe(true);

    expect(res.unfinishedDraft.status).toBe(400);
    expect(res.unfinishedDraft.code).toBe('WEEK_NOT_FINISHED');
    expect(res.completedDraft.status).toBe(409);
    expect(res.completedDraft.code).toBe('REVIEW_COMPLETED');
    expect(res.linkedTasks.ok).toBe(true);
    expect((res.linkedTasks.data as any).updatedTaskIds).toEqual(['mob-task-unlinked']);
    expect(res.validDraft.ok).toBe(true);
    expect((res.validDraft.data as any).review.pomodoroStats.totalPomodoros).toBeGreaterThanOrEqual(2);
    expect((res.validDraft.data as any).review.pomodoroStats.pomodorosByKeyResult['mob-kr-manual']).toBe(1);

    expect(res.skipRunningBlocked.status).toBe(409);
    expect(res.pinOtherKeepsRunningFirst.ok).toBe(true);
    expect((res.liveFocus.data as any).source).toBe('live_bridge');
    expect((res.liveFocus.data as any).nowTask.id).toBe('mob-task-clean');
    expect((res.liveFocus.data as any).activeTimer.isRunning).toBe(true);
  });
});
