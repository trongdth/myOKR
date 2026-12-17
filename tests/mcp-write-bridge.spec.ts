import { test, expect } from '@playwright/test';
import * as Automerge from '@automerge/automerge';
import { canonicalizeId } from '../src/lib/normalizers';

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
        params: { estimatedPomodoros: 2, title: 'Idempotent Task' },
        idempotencyKey: 'idem-create-1',
      });
      const paramConflict = await dispatch({
        requestId: 'req-2b',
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
        paramConflict,
        conflict,
        delDenied,
        matchingTasks: doc.tasks.filter((t) => t.title.startsWith('Idempotent Task')).length,
      };
    });

    expect(idemRes.first.ok).toBe(true);
    expect(idemRes.second.ok).toBe(true);
    expect((idemRes.second.data as any).task.id).toBe((idemRes.first.data as any).task.id);
    expect(idemRes.paramConflict.ok).toBe(false);
    expect(idemRes.paramConflict.status).toBe(409);
    expect(idemRes.paramConflict.code).toBe('IDEMPOTENCY_CONFLICT');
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
    const t0 = Date.UTC(2026, 0, 15, 9, 0, 0);
    await page.clock.install({ time: t0 });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });

    // 1. Block updateQueue with a preceding operation, then dispatch a write with a FUTURE deadline
    // so it passes dispatchBridgeEnvelope's initial check and genuinely enters Automerge's queue.
    const queuedState = await page.evaluate((bytesArr) => {
      const q = window.__getQueueInfoForTesting!();
      q.setIsUpdating(true);
      const mergePromise = window.__mergeExternalBinary!(new Uint8Array(bytesArr));
      const writePromise = window.__dispatchMockMcpBridgeRequest!({
        requestId: 'req-queued-expired',
        deadlineEpochMs: Date.now() + 300,
        kind: 'write',
        op: 'plan_create_task',
        params: { title: 'Ghost Late Task' },
      });
      (window as any).__queuedTestHandles = { mergePromise, writePromise };
      return { queueLength: q.getQueueLength() };
    }, mobileBytes);

    // Must still be queued behind the blocked queue (not rejected at entry point).
    expect(queuedState.queueLength).toBeGreaterThanOrEqual(2);

    // 2. Advance clock past deadlineEpochMs (+400ms > +300ms) while still < mock outer timer (+500ms),
    // then release the queue so updateAutomergeDocWithDeadline runs and catches the expired deadline in queue.
    await page.clock.fastForward(400);

    const out = await page.evaluate(async () => {
      const q = window.__getQueueInfoForTesting!();
      q.setIsUpdating(false);
      const { mergePromise, writePromise } = (window as any).__queuedTestHandles;
      const expiredRes = await writePromise;
      await mergePromise;
      const doc = await window.__getAutomergeDoc!();
      return {
        expiredRes,
        hasGhost: doc.tasks.some((t) => String(t.title) === 'Ghost Late Task'),
      };
    });

    expect(out.expiredRes.ok).toBe(false);
    expect(out.expiredRes.status).toBe(504);
    expect(out.expiredRes.code).toBe('TIMEOUT');
    expect(out.expiredRes.error).toMatch(/before Automerge mutation/i);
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

  test('app-quit-requested flushes queued Automerge writes before invoking quit_app', async ({ page }) => {
    const mobileBytes = Array.from(createMobileImmutableFixture());
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });

    const writeResolvedBeforeQuit = await page.evaluate(async (bytesArr) => {
      (window as any).__tauriInvokes = [];
      const mergeP = window.__mergeExternalBinary!(new Uint8Array(bytesArr));
      const writeP = window.__updateAutomergeDoc!('Queued before tray quit', (d: any) => {
        if (!Array.isArray(d.tasks)) d.tasks = [];
        d.tasks.push({
          id: 'quit-flush-task',
          title: 'Survived Tray Quit',
          estimatedPomodoros: 1,
          completedPomodoros: 0,
          isCompleted: false,
          createdAt: '2026-01-01T00:00:00.000Z',
        });
      });
      window.__triggerTauriEvent!('app-quit-requested');
      await Promise.all([mergeP, writeP]);
      return !((window as any).__tauriInvokes ?? []).includes('quit_app');
    }, mobileBytes);
    expect(writeResolvedBeforeQuit).toBe(true);

    await expect.poll(
      () => page.evaluate(() => (window as any).__tauriInvokes ?? []),
      { timeout: 3000 },
    ).toContain('quit_app');

    const persisted = await page.evaluate(async () => {
      const doc = await window.__getAutomergeDoc!();
      const q = window.__getQueueInfoForTesting!();
      return {
        hasTask: doc.tasks.some((t) => String(t.id) === 'quit-flush-task'),
        queueLength: q.getQueueLength(),
        isUpdating: q.getIsUpdating(),
      };
    });
    expect(persisted.hasTask).toBe(true);
    expect(persisted.queueLength).toBe(0);
    expect(persisted.isUpdating).toBe(false);
  });

  test('concurrent identical idempotencyKey coalesces into one mutation and 200-entry capacity does not evict retry key before lookup', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });

    const out = await page.evaluate(async () => {
      const dispatch = window.__dispatchMockMcpBridgeRequest!;
      const deadline = Date.now() + 15_000;

      // 1. Dispatch two concurrent creates + param conflict + op conflict with the same idempotencyKey
      const [c1, c2, concParamConflict, conflict] = await Promise.all([
        dispatch({
          requestId: 'conc-1',
          deadlineEpochMs: deadline,
          kind: 'write',
          op: 'plan_create_task',
          params: { title: 'Concurrent Safe Task' },
          idempotencyKey: 'conc-key-1',
        }),
        dispatch({
          requestId: 'conc-2',
          deadlineEpochMs: deadline,
          kind: 'write',
          op: 'plan_create_task',
          params: { title: 'Concurrent Safe Task' },
          idempotencyKey: 'conc-key-1',
        }),
        dispatch({
          requestId: 'conc-param-conflict',
          deadlineEpochMs: deadline,
          kind: 'write',
          op: 'plan_create_task',
          params: { title: 'Concurrent Safe Task Duplicate' },
          idempotencyKey: 'conc-key-1',
        }),
        dispatch({
          requestId: 'conc-conflict',
          deadlineEpochMs: deadline,
          kind: 'write',
          op: 'focus_create_habit',
          params: { name: 'Conflict Op' },
          idempotencyKey: 'conc-key-1',
        }),
      ]);

      // 2. Fill remaining 199 idempotency cache slots (total = 200 = IDEMPOTENCY_MAX_ENTRIES),
      // then retry 'conc-key-1' (which sits at entry index 0) -> must hit cache, NOT evict before lookup!
      const taskId = (c1.data as any)?.task?.id;
      for (let i = 0; i < 199; i++) {
        await dispatch({
          requestId: `fill-${i}`,
          deadlineEpochMs: Date.now() + 10_000,
          kind: 'write',
          op: 'focus_update_day_plan',
          params: { action: 'set_plan', taskIds: [taskId] },
          idempotencyKey: `fill-key-${i}`,
        });
      }

      const retry200 = await dispatch({
        requestId: 'retry-200',
        deadlineEpochMs: Date.now() + 10_000,
        kind: 'write',
        op: 'plan_create_task',
        params: { title: 'Concurrent Safe Task' },
        idempotencyKey: 'conc-key-1',
      });
      const retryParamConflict = await dispatch({
        requestId: 'retry-param-conflict',
        deadlineEpochMs: Date.now() + 10_000,
        kind: 'write',
        op: 'plan_create_task',
        params: { title: 'Concurrent Safe Task After 200' },
        idempotencyKey: 'conc-key-1',
      });

      const doc = await window.__getAutomergeDoc!();
      return {
        c1,
        c2,
        concParamConflict,
        conflict,
        retry200,
        retryParamConflict,
        matchingCount: doc.tasks.filter((t) => String(t.title).startsWith('Concurrent Safe Task')).length,
      };
    });

    expect(out.c1.ok).toBe(true);
    expect(out.c2.ok).toBe(true);
    expect((out.c2.data as any).task.id).toBe((out.c1.data as any).task.id);
    expect(out.concParamConflict.ok).toBe(false);
    expect(out.concParamConflict.status).toBe(409);
    expect(out.concParamConflict.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(out.conflict.ok).toBe(false);
    expect(out.conflict.status).toBe(409);
    expect(out.conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(out.retry200.ok).toBe(true);
    expect((out.retry200.data as any).task.id).toBe((out.c1.data as any).task.id);
    expect(out.retryParamConflict.ok).toBe(false);
    expect(out.retryParamConflict.status).toBe(409);
    expect(out.retryParamConflict.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(out.matchingCount).toBe(1);
  });

  test('BridgeDiskPersistError retry returns cached DISK_PERSIST_FAILED without duplicating in-memory mutation', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });

    const res = await page.evaluate(async () => {
      const dispatch = window.__dispatchMockMcpBridgeRequest!;
      const dl = () => Date.now() + 10_000;
      (window as any).__SIMULATE_WRITE_FAILURE = true;

      const firstFail = await dispatch({
        requestId: 'disk-fail-req-1',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_create_task',
        params: { title: 'Disk Persist Retry Task' },
        idempotencyKey: 'disk-fail-1',
      });
      // __SIMULATE_WRITE_FAILURE auto-cleared inside mock writeFile; retrying same key must NOT re-execute & duplicate
      const retryFail = await dispatch({
        requestId: 'disk-fail-req-2',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_create_task',
        params: { title: 'Disk Persist Retry Task' },
        idempotencyKey: 'disk-fail-1',
      });
      const paramConflict = await dispatch({
        requestId: 'disk-fail-req-3',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_create_task',
        params: { title: 'Disk Persist Other Params' },
        idempotencyKey: 'disk-fail-1',
      });
      const doc = await window.__getAutomergeDoc!();
      return {
        firstFail,
        retryFail,
        paramConflict,
        matchingCount: doc.tasks.filter((t) => String(t.title).startsWith('Disk Persist')).length,
      };
    });

    expect(res.firstFail.ok).toBe(false);
    expect(res.firstFail.status).toBe(500);
    expect(res.firstFail.code).toBe('DISK_PERSIST_FAILED');

    expect(res.retryFail.ok).toBe(false);
    expect(res.retryFail.status).toBe(500);
    expect(res.retryFail.code).toBe('DISK_PERSIST_FAILED');

    expect(res.paramConflict.ok).toBe(false);
    expect(res.paramConflict.status).toBe(409);
    expect(res.paramConflict.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(res.matchingCount).toBe(1);
  });

  test('gates destructive sub-ops (todoOps/commentOps removeIds, reset_auto) and blocks set_plan skipping running focus task', async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem('myokr_mcp_allow_delete', 'false');
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });

    const out = await page.evaluate(async () => {
      const dispatch = window.__dispatchMockMcpBridgeRequest!;
      const dl = () => Date.now() + 10_000;

      // Seed task with todo & comment + another task + running focus timer on t-running
      await window.__updateAutomergeDoc!('Seed destructive gate and set_plan focus guard', (d: any) => {
        d.tasks = [
          {
            id: 't-running',
            title: 'Running Task',
            estimatedPomodoros: 2,
            completedPomodoros: 0,
            isCompleted: false,
            bucket: 'today',
            category: 'do',
            todos: [{ id: 'td-1', text: 'Subtask 1', completed: false, createdAt: '2026-01-01T00:00:00.000Z' }],
            comments: [{ id: 'cm-1', text: 'Comment 1', createdAt: '2026-01-01T00:00:00.000Z' }],
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 't-other',
            title: 'Other Task',
            estimatedPomodoros: 1,
            completedPomodoros: 0,
            isCompleted: false,
            bucket: 'today',
            category: 'decide',
            todos: [],
            comments: [],
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ];
      });
      window.localStorage.setItem(
        'myokr_timer_state',
        JSON.stringify({
          sessionType: 'focus',
          timeLeft: 900,
          isRunning: true,
          lastUpdated: new Date().toISOString(),
          activeTaskId: 't-running',
          completedPomos: 0,
          sessionStartedAt: new Date().toISOString(),
        }),
      );
      const now = new Date();
      const localToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      window.localStorage.setItem('myokr_today_plan', JSON.stringify({
        date: localToday,
        taskIds: ['t-running', 't-other'],
        skippedIds: [],
      }));

      // Issue 10: set_plan attempting to put running focus task in skippedIds must conflict (409)
      const setPlanSkipRunning = await dispatch({
        requestId: 'sp-skip-running',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_update_day_plan',
        params: {
          action: 'set_plan',
          taskIds: ['t-other'],
          skippedIds: ['t-running'],
          respectRunningFocus: true,
        },
      });

      // Re-run Issue 3: set_plan omitting skippedIds while running task was previously skipped must clear stale skip & keep running task
      window.localStorage.setItem('myokr_today_plan', JSON.stringify({
        date: localToday,
        taskIds: ['t-other'],
        skippedIds: ['t-running'],
      }));
      const setPlanPreSkippedRunning = await dispatch({
        requestId: 'sp-preskip-running',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_update_day_plan',
        params: {
          action: 'set_plan',
          taskIds: ['t-other'],
          respectRunningFocus: true,
        },
      });
      const planAfterPreSkipped = JSON.parse(window.localStorage.getItem('myokr_today_plan') || '{}');

      // Re-run Issue 5: set_plan empty taskIds=[] with delete OFF -> 403 DELETE_DISABLED; non-today today/date rejected without wiping plan
      const deniedEmptySetPlan = await dispatch({
        requestId: 'sp-empty-off',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_update_day_plan',
        params: { action: 'set_plan', taskIds: [] },
      });
      const deniedImplicitEmptySetPlan = await dispatch({
        requestId: 'sp-empty-implicit-off',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_update_day_plan',
        params: { taskIds: [] },
      });
      const nonLocalTodayWrite = await dispatch({
        requestId: 'sp-nonlocal-today',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_update_day_plan',
        params: { action: 'set_plan', taskIds: ['t-other'], today: '2026-01-20' },
      });
      const nonLocalLegacyDateWrite = await dispatch({
        requestId: 'sp-nonlocal-date',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_update_day_plan',
        params: { action: 'set_plan', taskIds: ['t-other'], date: '2026-01-20' },
      });
      const planAfterNonLocalAttempt = JSON.parse(window.localStorage.getItem('myokr_today_plan') || '{}');

      // Issue 8 with delete disabled -> 403 DELETE_DISABLED even with confirm: true
      const deniedTodoRem = await dispatch({
        requestId: 'del-td-off',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_update_task',
        params: { taskId: 't-running', todoOps: { removeIds: ['td-1'] }, confirm: true },
      });
      const deniedCommentRem = await dispatch({
        requestId: 'del-cm-off',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_update_task',
        params: { taskId: 't-running', commentOps: { removeIds: ['cm-1'] }, confirm: true },
      });
      const deniedResetAuto = await dispatch({
        requestId: 'del-reset-off',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_update_day_plan',
        params: { action: 'reset_auto', confirm: true },
      });

      // Enable delete opt-in -> missing confirm: true rejects (400), confirm: true succeeds (200)
      window.localStorage.setItem('myokr_mcp_allow_delete', 'true');
      const unconfirmedTodoRem = await dispatch({
        requestId: 'del-td-unconf',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_update_task',
        params: { taskId: 't-running', todoOps: { removeIds: ['td-1'] } },
      });
      const unconfirmedResetAuto = await dispatch({
        requestId: 'del-reset-unconf',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_update_day_plan',
        params: { action: 'reset_auto' },
      });
      const confirmedTodoAndCommentRem = await dispatch({
        requestId: 'del-td-ok',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_update_task',
        params: {
          taskId: 't-running',
          todoOps: { removeIds: ['td-1'] },
          commentOps: { removeIds: ['cm-1'] },
          confirm: true,
        },
      });
      const emptySetPlanDeleteOn = await dispatch({
        requestId: 'sp-empty-on',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_update_day_plan',
        params: { action: 'set_plan', taskIds: [], confirm: true },
      });
      const confirmedResetAuto = await dispatch({
        requestId: 'del-reset-ok',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'focus_update_day_plan',
        params: { action: 'reset_auto', confirm: true },
      });

      return {
        setPlanSkipRunning,
        setPlanPreSkippedRunning,
        planAfterPreSkipped,
        deniedEmptySetPlan,
        deniedImplicitEmptySetPlan,
        nonLocalTodayWrite,
        nonLocalLegacyDateWrite,
        planAfterNonLocalAttempt,
        emptySetPlanDeleteOn,
        localToday,
        deniedTodoRem,
        deniedCommentRem,
        deniedResetAuto,
        unconfirmedTodoRem,
        unconfirmedResetAuto,
        confirmedTodoAndCommentRem,
        confirmedResetAuto,
      };
    });

    expect(out.setPlanSkipRunning.ok).toBe(false);
    expect(out.setPlanSkipRunning.status).toBe(409);
    expect(out.setPlanSkipRunning.code).toBe('CONFLICT');

    expect(out.setPlanPreSkippedRunning.ok).toBe(true);
    expect(out.planAfterPreSkipped.taskIds).toContain('t-running');
    expect(out.planAfterPreSkipped.taskIds).toContain('t-other');
    expect(out.planAfterPreSkipped.skippedIds).not.toContain('t-running');

    expect(out.deniedEmptySetPlan.ok).toBe(false);
    expect(out.deniedEmptySetPlan.status).toBe(403);
    expect(out.deniedEmptySetPlan.code).toBe('DELETE_DISABLED');
    expect(out.deniedImplicitEmptySetPlan.ok).toBe(false);
    expect(out.deniedImplicitEmptySetPlan.status).toBe(403);
    expect(out.deniedImplicitEmptySetPlan.code).toBe('DELETE_DISABLED');

    expect(out.nonLocalTodayWrite.ok).toBe(false);
    expect(out.nonLocalTodayWrite.status).toBe(400);
    expect(out.nonLocalLegacyDateWrite.ok).toBe(false);
    expect(out.nonLocalLegacyDateWrite.status).toBe(400);
    expect(out.planAfterNonLocalAttempt.date).toBe(out.localToday);

    expect(out.emptySetPlanDeleteOn.ok).toBe(false);
    expect(out.emptySetPlanDeleteOn.status).toBe(400);
    expect(String(out.emptySetPlanDeleteOn.error)).toMatch(/reset_auto/i);

    expect(out.deniedTodoRem.status).toBe(403);
    expect(out.deniedTodoRem.code).toBe('DELETE_DISABLED');
    expect(out.deniedCommentRem.status).toBe(403);
    expect(out.deniedCommentRem.code).toBe('DELETE_DISABLED');
    expect(out.deniedResetAuto.status).toBe(403);
    expect(out.deniedResetAuto.code).toBe('DELETE_DISABLED');

    expect(out.unconfirmedTodoRem.ok).toBe(false);
    expect(out.unconfirmedTodoRem.status).toBe(400);
    expect(out.unconfirmedResetAuto.ok).toBe(false);
    expect(out.unconfirmedResetAuto.status).toBe(400);

    expect(out.confirmedTodoAndCommentRem.ok).toBe(true);
    expect((out.confirmedTodoAndCommentRem.data as any).task.todos).toHaveLength(0);
    expect((out.confirmedTodoAndCommentRem.data as any).task.comments).toHaveLength(0);
    expect(out.confirmedResetAuto.ok).toBe(true);
  });

  test('rejects duplicate cycle id collision, unknown prompt keyResultId, and resolves canonical cycleId in analytics_link_unlinked_tasks', async ({ page }) => {
    const longCycleId = 'mob-cycle-very-long-' + 'x'.repeat(200);
    const canonicalCycleId = canonicalizeId(longCycleId, { maxIdChars: 160 });
    expect(canonicalCycleId).not.toBe(longCycleId);
    expect(canonicalCycleId.length).toBeLessThanOrEqual(160);

    await page.addInitScript((ms) => {
      const RealDate = Date;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Date = class extends RealDate {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        constructor(...args: any[]) { super(...(args.length ? args : [ms])); }
        static now() { return ms; }
      } as unknown as DateConstructor;
    }, FROZEN_MS);

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });

    const out = await page.evaluate(async ({ rawLongCycleId, canonCycleId }) => {
      await window.__updateAutomergeDoc!('Seed S7 invariants', (d: any) => {
        d.cycles = [
          { id: 'c-jan', name: 'January 2026', month: 0, year: 2026, isActive: true, createdAt: '2026-01-01T00:00:00.000Z' },
          { id: rawLongCycleId, name: 'February 2026', month: 1, year: 2026, isActive: false, createdAt: '2026-01-02T00:00:00.000Z' },
        ];
        d.objectives = [
          { id: 'o-jan', cycleId: 'c-jan', title: 'Jan Obj', order: 0, createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 'o-feb', cycleId: rawLongCycleId, title: 'Feb Obj', order: 0, createdAt: '2026-01-02T00:00:00.000Z' },
        ];
        d.keyResults = [
          {
            id: 'kr-at-risk',
            objectiveId: 'o-jan',
            title: 'At Risk KR',
            targetValue: 10,
            currentValue: 1,
            unit: '%',
            confidence: 'at_risk',
            completionMode: 'manual',
            order: 0,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'kr-feb',
            objectiveId: 'o-feb',
            title: 'Feb KR',
            targetValue: 5,
            currentValue: 0,
            unit: 'tasks',
            confidence: 'on_track',
            completionMode: 'completed_tasks',
            order: 0,
            createdAt: '2026-01-02T00:00:00.000Z',
            updatedAt: '2026-01-02T00:00:00.000Z',
          },
        ];
        d.tasks = [
          {
            id: 't-feb-unlinked',
            title: 'Unlinked Feb Task',
            estimatedPomodoros: 1,
            completedPomodoros: 0,
            isCompleted: false,
            bucket: 'today',
            todos: [],
            comments: [],
            createdAt: '2026-01-05T00:00:00.000Z',
          },
        ];
        d.history = [
          {
            date: '2026-01-06',
            completedPomodoros: 1,
            totalFocusMinutes: 25,
            tasksCompleted: 0,
            sessions: [{ taskId: 't-feb-unlinked', startedAt: '2026-01-06T09:00:00.000Z', durationMinutes: 25 }],
          },
        ];
        d.reviews = [
          {
            id: 'draft-2026-01-05',
            weekStartDate: '2026-01-05',
            weekEndDate: '2026-01-11',
            cycleId: 'c-jan',
            entries: [{ keyResultId: 'kr-at-risk', previousValue: 0, currentValue: 1, confidence: 'at_risk' }],
            prompts: [
              { id: 'at_risk-kr-at-risk', type: 'at_risk', keyResultId: 'kr-at-risk', text: 'What happened?', answer: 'Existing reflection must stay untouched' },
            ],
            pomodoroStats: { totalPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0, pomodorosByKeyResult: {} },
          },
        ];
      });

      const dispatch = window.__dispatchMockMcpBridgeRequest!;
      const dl = () => Date.now() + 10_000;

      // Issue 9: Client-supplied cycle id colliding with existing c-jan for a different month must 409 CONFLICT
      const cycleCollisionNewMonth = await dispatch({
        requestId: 's7-cyc-1',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_create_cycle',
        params: { month: 5, year: 2026, id: 'c-jan' },
      });
      // And passing canonical ID belonging to Feb while targeting Jan must also 409 CONFLICT
      const cycleCollisionExistingMonth = await dispatch({
        requestId: 's7-cyc-2',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'plan_create_cycle',
        params: { month: 0, year: 2026, id: canonCycleId },
      });

      // Issue 11: Unknown prompts[].keyResultId must NOT fall back and overwrite existing at_risk prompt
      const badPromptKr = await dispatch({
        requestId: 's7-rev-bad-kr',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'analytics_save_review_draft',
        params: {
          weekStart: '2026-01-05',
          cycleId: 'c-jan',
          prompts: [{ type: 'at_risk', keyResultId: 'nonexistent-kr-id', answer: 'Should NOT overwrite!' }],
        },
      });

      // Issue 12: Canonicalized >160-char cycleId works in analytics_link_unlinked_tasks
      const linkCanonCycle = await dispatch({
        requestId: 's7-link-canon',
        deadlineEpochMs: dl(),
        kind: 'write',
        op: 'analytics_link_unlinked_tasks',
        params: {
          cycleId: canonCycleId,
          assignments: { 't-feb-unlinked': 'kr-feb' },
        },
      });

      const doc = await window.__getAutomergeDoc!();
      return {
        cycleCollisionNewMonth,
        cycleCollisionExistingMonth,
        cJanCount: doc.cycles.filter((c: any) => String(c.id) === 'c-jan').length,
        badPromptKr,
        atRiskPromptAnswer: String((doc.reviews[0] as any).prompts[0].answer),
        linkCanonCycle,
      };
    }, { rawLongCycleId: longCycleId, canonCycleId: canonicalCycleId });

    expect(out.cycleCollisionNewMonth.ok).toBe(false);
    expect(out.cycleCollisionNewMonth.status).toBe(409);
    expect(out.cycleCollisionNewMonth.code).toBe('CONFLICT');
    expect(out.cycleCollisionExistingMonth.ok).toBe(false);
    expect(out.cycleCollisionExistingMonth.status).toBe(409);
    expect(out.cycleCollisionExistingMonth.code).toBe('CONFLICT');
    expect(out.cJanCount).toBe(1);

    expect(out.badPromptKr.ok).toBe(false);
    expect(out.badPromptKr.status).toBe(404);
    expect(out.badPromptKr.code).toBe('NOT_FOUND');
    expect(out.atRiskPromptAnswer).toBe('Existing reflection must stay untouched');

    expect(out.linkCanonCycle.ok).toBe(true);
    expect((out.linkCanonCycle.data as any).updatedTaskIds).toEqual(['t-feb-unlinked']);
  });

  test('cleanupCloseHandler unregisters window-close-requested and app-quit-requested exactly once each', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10_000 });

    const unlistenCalls = await page.evaluate(async () => {
      (window as any).__mockUnlistenCalls = [];
      window.__cleanupCloseHandler!();
      window.__cleanupCloseHandler!();
      await Promise.resolve();
      await Promise.resolve();
      return [...(window.__mockUnlistenCalls ?? [])];
    });

    expect(unlistenCalls.filter((e) => e === 'window-close-requested')).toHaveLength(1);
    expect(unlistenCalls.filter((e) => e === 'app-quit-requested')).toHaveLength(1);
  });
});
