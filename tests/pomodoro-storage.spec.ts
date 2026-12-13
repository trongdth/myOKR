import { test, expect } from '@playwright/test';
import * as Automerge from '@automerge/automerge';

// Option C: a pomodoro session is the unit of work — completing the last
// estimated pomodoro finishes the task (flips isCompleted). Tested as a pure
// helper (applyPomodoroCompletion) so the rule is deterministic and not gated
// behind driving the real timer to zero. This is what keeps `isCompleted` from
// drifting out of sync with pomodoro progress, so the Today backlog count
// (`!isCompleted && !delete`) stays honest without a `remaining > 0` gate.

const FIXED = '2026-05-24T12:00:00.000Z';

async function apply(page: import('@playwright/test').Page, task: Record<string, unknown>) {
  return page.evaluate(async ({ task, now }) => {
    const mod = await import('/src/lib/pomodoro-storage.ts') as {
      applyPomodoroCompletion: (t: Record<string, unknown>, now: string) => Record<string, unknown>;
    };
    const r = mod.applyPomodoroCompletion(task, now);
    return {
      completedPomodoros: r.completedPomodoros,
      isCompleted: r.isCompleted,
      completedAt: r.completedAt,
    };
  }, { task, now: FIXED });
}

test.describe('applyPomodoroCompletion', () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(new Date(FIXED));
    await page.addInitScript(() => {
      window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
  });

  test('below the estimate: increments pomodoros, stays open', async ({ page }) => {
    const r = await apply(page, { id: 't', estimatedPomodoros: 3, completedPomodoros: 1, isCompleted: false });
    expect(r).toEqual({ completedPomodoros: 2, isCompleted: false, completedAt: undefined });
  });

  test('reaches the estimate: marks the task complete with a timestamp', async ({ page }) => {
    const r = await apply(page, { id: 't', estimatedPomodoros: 3, completedPomodoros: 2, isCompleted: false });
    expect(r).toEqual({ completedPomodoros: 3, isCompleted: true, completedAt: FIXED });
  });

  test('already complete: keeps incrementing without resetting the completion time', async ({ page }) => {
    const r = await apply(page, {
      id: 't', estimatedPomodoros: 3, completedPomodoros: 3, isCompleted: true,
      completedAt: '2026-05-20T00:00:00.000Z',
    });
    expect(r).toEqual({ completedPomodoros: 4, isCompleted: true, completedAt: '2026-05-20T00:00:00.000Z' });
  });

  test('heals drift: a finished-but-unmarked task completes on the next session', async ({ page }) => {
    // Pre-fix data: pomodoros already at the estimate but isCompletion never flipped.
    // One more recorded completion should heal it.
    const r = await apply(page, { id: 't', estimatedPomodoros: 3, completedPomodoros: 3, isCompleted: false });
    expect(r).toEqual({ completedPomodoros: 4, isCompleted: true, completedAt: FIXED });
  });
});

test.describe('computeFocusStreak', () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(new Date(FIXED));
    await page.addInitScript(() => {
      window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
  });

  test('calculates streak using local dates and explicit sorting', async ({ page }) => {
    const streak = await page.evaluate(async () => {
      const mod = await import('/src/lib/pomodoro-storage.ts') as {
        computeFocusStreak: (
          history: Array<{ date: string; completedPomodoros: number }>,
          now?: Date,
        ) => { current: number; best: number };
      };
      const history = [
        { date: '2026-05-24', completedPomodoros: 1 },
        { date: '2026-05-23', completedPomodoros: 2 },
        { date: '2026-05-22', completedPomodoros: 1 },
      ];
      return mod.computeFocusStreak(history, new Date('2026-05-24T10:00:00'));
    });
    expect(streak).toEqual({ current: 3, best: 3 });
  });
});

test.describe('completePomodoroForTask', () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(new Date(FIXED));
    await page.addInitScript(() => {
      window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
  });

  test('preserves newly added tasks when completing a pomodoro for an active task', async ({ page }) => {
    const result = await page.evaluate(async ({ now }) => {
      const pomoStorage = await import('/src/lib/pomodoro-storage.ts');
      
      // Seed initial active task
      await pomoStorage.saveTasks([
        { id: 'task-active', title: 'Active Task', estimatedPomodoros: 2, completedPomodoros: 0, isCompleted: false, createdAt: now },
      ]);

      // Concurrently add a new task (simulating task added while timer was running)
      const currentTasks = await pomoStorage.loadTasks();
      await pomoStorage.saveTasks([
        ...currentTasks,
        { id: 'task-new', title: 'Newly Added Task', estimatedPomodoros: 1, completedPomodoros: 0, isCompleted: false, createdAt: now },
      ]);

      // Complete a pomodoro session for task-active
      const updated = await pomoStorage.completePomodoroForTask('task-active', now);

      // Verify Automerge persistence contains BOTH tasks
      const loaded = await pomoStorage.loadTasks();
      return { updated, loaded };
    }, { now: FIXED });

    expect(result.loaded).toHaveLength(2);
    expect(result.loaded.find(t => t.id === 'task-active')?.completedPomodoros).toBe(1);
    expect(result.loaded.find(t => t.id === 'task-new')?.title).toBe('Newly Added Task');
  });
});

test.describe('appendTask (rule 11 — in place, never a root-array overwrite)', () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(new Date(FIXED));
    await page.addInitScript(() => {
      window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
  });

  test('keeps an edit another device made to the same task list', async ({ page }) => {
    // Seed one task and capture the doc as the other device last saw it.
    const base = await page.evaluate(async ({ now }) => {
      const pomo = await import('/src/lib/pomodoro-storage.ts');
      const store = await import('/src/lib/automerge-storage.ts');
      await pomo.saveTasks([
        { id: 'task-a', title: 'Draft essay', estimatedPomodoros: 2, completedPomodoros: 0, isCompleted: false, createdAt: now },
      ]);
      return Array.from(await store.getAutomergeBinary());
    }, { now: FIXED });

    // The other device renames task-a in place, without seeing the append below.
    let remote = Automerge.load<{ tasks: Array<{ id: string; title: string }> }>(new Uint8Array(base));
    remote = Automerge.change(remote, d => {
      const t = d.tasks.find(x => x.id === 'task-a');
      if (t) t.title = 'Draft essay 1';
    });
    const remoteBytes = Array.from(Automerge.save(remote));

    const loaded = await page.evaluate(async ({ now, remoteBytes }) => {
      const pomo = await import('/src/lib/pomodoro-storage.ts');
      await pomo.appendTask({
        id: 'task-b', title: 'First step for essays', estimatedPomodoros: 1, completedPomodoros: 0,
        isCompleted: false, createdAt: now, category: 'do', bucket: 'today', keyResultId: 'kr-1',
      });
      await (window as unknown as { __mergeExternalBinary: (b: Uint8Array) => Promise<Uint8Array> })
        .__mergeExternalBinary(new Uint8Array(remoteBytes));
      return pomo.loadTasks();
    }, { now: FIXED, remoteBytes });

    expect(loaded.map(t => t.id).sort()).toEqual(['task-a', 'task-b']);
    expect(loaded.find(t => t.id === 'task-a')?.title).toBe('Draft essay 1');
  });

  test('survives a pomodoro completion queued in the same moment', async ({ page }) => {
    const loaded = await page.evaluate(async ({ now }) => {
      const pomo = await import('/src/lib/pomodoro-storage.ts');
      await pomo.saveTasks([
        { id: 'task-active', title: 'Active', estimatedPomodoros: 3, completedPomodoros: 0, isCompleted: false, createdAt: now },
      ]);
      // A timer completion and a rescue click can both be queued before either lands.
      await Promise.all([
        pomo.completePomodoroForTask('task-active', now),
        pomo.appendTask({ id: 'task-new', title: 'Starter', estimatedPomodoros: 1, completedPomodoros: 0, isCompleted: false, createdAt: now }),
      ]);
      return pomo.loadTasks();
    }, { now: FIXED });

    expect(loaded.map(t => t.id).sort()).toEqual(['task-active', 'task-new']);
    expect(loaded.find(t => t.id === 'task-active')?.completedPomodoros).toBe(1);
  });

  test('returns the stored task list and never writes undefined fields (rule 7)', async ({ page }) => {
    const result = await page.evaluate(async ({ now }) => {
      const pomo = await import('/src/lib/pomodoro-storage.ts');
      await pomo.saveTasks([]);
      const returned = await pomo.appendTask({
        id: 'task-c', title: 'Starter', estimatedPomodoros: 1, completedPomodoros: 0,
        isCompleted: false, createdAt: now, dueDate: undefined,
      });
      const loaded = await pomo.loadTasks();
      return { returnedIds: returned.map(t => t.id), loaded };
    }, { now: FIXED });

    // Automerge throws on an undefined field, so reaching this point is the
    // rule-7 check: appendTask sanitized the task before writing it.
    expect(result.returnedIds).toEqual(['task-c']);
    expect(result.loaded).toHaveLength(1);
  });
});

test.describe('recordSessionInHistory (rule 11 — in-place, no root-array overwrite)', () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(new Date(FIXED));
    await page.addInitScript(() => {
      window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
  });

  test('appends a focus session to today in-place, preserving other days', async ({ page }) => {
    const result = await page.evaluate(async ({ now }) => {
      const pomoStorage = await import('/src/lib/pomodoro-storage.ts');
      const today = pomoStorage.getTodayRecord([]);
      const otherDay = {
        date: '2026-05-10', completedPomodoros: 5, totalFocusMinutes: 125, tasksCompleted: 1,
        sessions: [{ startedAt: now, endedAt: now, type: 'focus', completed: true }],
      };
      await pomoStorage.saveHistory([today, otherDay]);
      // Record a focus session — must mutate today in-place, never overwrite d.history.
      const updated = await pomoStorage.recordSessionInHistory(
        { startedAt: now, endedAt: now, type: 'focus', taskId: 't1', completed: true },
        25,
      );
      return { updated, todayDate: today.date };
    }, { now: FIXED });

    const today = result.updated.find(r => r.date === result.todayDate)!;
    expect(today.sessions).toHaveLength(1);
    expect(today.sessions[0].type).toBe('focus');
    expect(today.completedPomodoros).toBe(1);
    expect(today.totalFocusMinutes).toBe(25);

    const other = result.updated.find(r => r.date === '2026-05-10');
    expect(other?.completedPomodoros).toBe(5); // preserved — not blown away
  });

  test('records a break session without bumping focus counts', async ({ page }) => {
    const result = await page.evaluate(async ({ now }) => {
      const pomoStorage = await import('/src/lib/pomodoro-storage.ts');
      const today = pomoStorage.getTodayRecord([]);
      today.completedPomodoros = 1;
      today.totalFocusMinutes = 25;
      today.sessions = [{ startedAt: now, endedAt: now, type: 'focus', taskId: 't1', completed: true }];
      await pomoStorage.saveHistory([today]);
      const updated = await pomoStorage.recordSessionInHistory(
        { startedAt: now, endedAt: now, type: 'shortBreak', completed: true },
        0,
      );
      return { updated, todayDate: today.date };
    }, { now: FIXED });

    const today = result.updated.find(r => r.date === result.todayDate)!;
    expect(today.sessions).toHaveLength(2);
    expect(today.completedPomodoros).toBe(1); // a break doesn't bump focus counts
    expect(today.totalFocusMinutes).toBe(25); // a break doesn't add focus minutes
  });
});

// reorderTodoItems — sub-task click-select reorder (ADR-0010: no drag-drop).
// Pure array helper: lift `movingId` to sit immediately ABOVE `targetId`.
test.describe('reorderTodoItems', () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(new Date(FIXED));
    await page.addInitScript(() => {
      window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
  });

  const call = (page: import('@playwright/test').Page, ids: string[], movingId: string, targetId: string) =>
    page.evaluate(async ({ ids, movingId, targetId }) => {
      const mod = await import('/src/lib/pomodoro-storage.ts') as {
        reorderTodoItems: (todos: Array<{ id: string; text: string }>, movingId: string, targetId: string) => Array<{ id: string }>;
      };
      const todos = ids.map(id => ({ id, text: id.toUpperCase() }));
      return mod.reorderTodoItems(todos, movingId, targetId).map(t => t.id);
    }, { ids, movingId, targetId });

  test('lifts an item above the target (C above A)', async ({ page }) => {
    expect(await call(page, ['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
  });

  test('lifts a middle item above the first (B above A)', async ({ page }) => {
    expect(await call(page, ['a', 'b', 'c'], 'b', 'a')).toEqual(['b', 'a', 'c']);
  });

  test('already directly above the target → unchanged', async ({ page }) => {
    expect(await call(page, ['a', 'b', 'c'], 'a', 'b')).toEqual(['a', 'b', 'c']);
  });

  test('movingId === targetId → no-op', async ({ page }) => {
    expect(await call(page, ['a', 'b', 'c'], 'b', 'b')).toEqual(['a', 'b', 'c']);
  });

  test('unknown movingId → unchanged', async ({ page }) => {
    expect(await call(page, ['a', 'b', 'c'], 'x', 'a')).toEqual(['a', 'b', 'c']);
  });

  test('unknown targetId → unchanged', async ({ page }) => {
    expect(await call(page, ['a', 'b', 'c'], 'a', 'x')).toEqual(['a', 'b', 'c']);
  });
});


test.describe('resolveSessionEndedAt', () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(new Date(FIXED));
    await page.addInitScript(() => {
      window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
  });

  const THRESHOLD = 30_000;

  async function endedAt(
    page: import('@playwright/test').Page,
    estimateEndMs: number | null,
    nowMs: number,
  ): Promise<string> {
    return page.evaluate(async ({ estimateEndMs, nowMs, THRESHOLD }) => {
      const mod = await import('/src/lib/pomodoro-storage.ts') as {
        resolveSessionEndedAt: (e: number | null, n: number, t: number) => string;
      };
      return mod.resolveSessionEndedAt(estimateEndMs, nowMs, THRESHOLD);
    }, { estimateEndMs, nowMs, THRESHOLD });
  }

  test('on-time completion (delivered ~1s after the end) uses now', async ({ page }) => {
    const now = new Date(FIXED).getTime();
    // The tick placed the true end 1s ago; the completion arrives on schedule.
    expect(await endedAt(page, now - 1000, now)).toBe(new Date(now).toISOString());
  });

  test('late completion (missed event, processed much later) uses the true end', async ({ page }) => {
    const now = new Date(FIXED).getTime();
    // The timer ended 2h ago; the completion is only processed now.
    expect(await endedAt(page, now - 2 * 3600_000, now)).toBe(new Date(now - 2 * 3600_000).toISOString());
  });

  test('no estimate (never started / estimate cleared) uses now', async ({ page }) => {
    const now = new Date(FIXED).getTime();
    expect(await endedAt(page, null, now)).toBe(new Date(now).toISOString());
  });

  test('boundary: late by exactly the threshold is still on time', async ({ page }) => {
    const now = new Date(FIXED).getTime();
    expect(await endedAt(page, now - THRESHOLD, now)).toBe(new Date(now).toISOString());
    expect(await endedAt(page, now - THRESHOLD - 1, now)).toBe(new Date(now - THRESHOLD - 1).toISOString());
  });
});

test('assignTaskKeyResults changes only the link: another device\'s edit to the same task survives the merge', async ({ page }) => {
  // Regression (rule 11): the helper used to assign a copied task object back
  // into the list, which orphans concurrent in-place edits to that task.
  await page.addInitScript(() => {
    window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
  });
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  const base = await page.evaluate(async ({ now }) => {
    const pomo = await import('/src/lib/pomodoro-storage.ts');
    const store = await import('/src/lib/automerge-storage.ts');
    await pomo.saveTasks([
      { id: 't-may', title: 'Essay 3', keyResultId: 'kr-may', isCompleted: false, completedPomodoros: 0, estimatedPomodoros: 2, createdAt: now },
    ]);
    return Array.from(await store.getAutomergeBinary());
  }, { now: FIXED });

  let remote = Automerge.load<{ tasks: Array<{ id: string; title: string }> }>(new Uint8Array(base));
  remote = Automerge.change(remote, d => {
    const t = d.tasks.find(x => x.id === 't-may');
    if (t) t.title = 'Essay 3: final draft';
  });
  const remoteBytes = Array.from(Automerge.save(remote));

  const loaded = await page.evaluate(async (bytes) => {
    const pomo = await import('/src/lib/pomodoro-storage.ts');
    await pomo.assignTaskKeyResults({ 't-may': 'kr-jun' });
    await (window as unknown as { __mergeExternalBinary: (b: Uint8Array) => Promise<Uint8Array> })
      .__mergeExternalBinary(new Uint8Array(bytes));
    return pomo.loadTasks();
  }, remoteBytes);

  expect(loaded).toHaveLength(1);
  expect(loaded[0]).toMatchObject({ title: 'Essay 3: final draft', keyResultId: 'kr-jun' });
});

test('assignTaskKeyResults: an empty id unlinks — the field leaves the task', async ({ page }) => {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  // A linked task and an "unlinked" assignment (the modal sends '' for
  // "Leave unlinked"): the write must drop the field, not persist ''.
  await page.evaluate(async () => {
    const pomo = await import('/src/lib/pomodoro-storage.ts');
    await pomo.saveTasks([
      { id: 't-1', title: 'Linked', keyResultId: 'kr-1', isCompleted: false, completedPomodoros: 0, estimatedPomodoros: 2, createdAt: new Date().toISOString() },
    ] as any[]);
  });
  await page.evaluate(async () => {
    const pomo = await import('/src/lib/pomodoro-storage.ts');
    await pomo.assignTaskKeyResults({ 't-1': '' });
  });
  const stored = await page.evaluate(async () => {
    const doc = await (window as any).__getAutomergeDoc();
    const t = (doc.tasks as any[]).find(x => x.id === 't-1');
    return { hasField: Object.prototype.hasOwnProperty.call(t, 'keyResultId'), value: t?.keyResultId ?? null };
  });
  expect(stored.hasField).toBe(false);
  expect(stored.value).toBeNull();
});

test.describe('normalizeSettings — session posture default', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
  });

  // Posture revision (2026-09-26, superseding posture ii): a fresh doc
  // auto-starts the focus after a break — rest auto-starts, work resumes.
  // A doc storing an explicit value keeps it (the existing-user wrinkle: the
  // mock seed stores `false` and keeps pinning the staged/manual path).
  test('a fresh doc auto-starts focus after a break (autoStartFocus: true)', async ({ page }) => {
    const r = await page.evaluate(async () => {
      const mod = await import('/src/lib/pomodoro-storage.ts') as {
        normalizeSettings: (raw: unknown) => Record<string, unknown>;
      };
      return mod.normalizeSettings({});
    });
    expect(r.autoStartFocus).toBe(true);
    // The break side of the posture is unchanged.
    expect(r.autoStartBreaks).toBe(true);
  });
});
