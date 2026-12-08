import { test, expect } from '@playwright/test';

// Seam tests for the Plan Day OPT-A scoring engine (`src/lib/today-focus.ts`)
// and the shared local-date helper (`getDaysUntilDue` in `src/lib/pomodoro-storage.ts`).
// All date-dependent cases inject a deterministic local `now` so results never
// drift across machines, timezones, or DST transitions.

test.describe('Plan Day OPT-A scoring & deadline math', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
  });

  test('getDaysUntilDue parses YYYY-MM-DD cleanly, honors leap days, and rejects invalid inputs', async ({ page }) => {
    const res = await page.evaluate(async () => {
      const storage = await import('/src/lib/pomodoro-storage.ts');
      const now = new Date(2026, 11, 6, 23, 30, 0); // 2026-12-06 23:30 local
      return {
        today: storage.getDaysUntilDue('2026-12-06', now),
        tomorrow: storage.getDaysUntilDue('2026-12-07', now),
        yesterday: storage.getDaysUntilDue('2026-12-05', now),
        overdue97: storage.getDaysUntilDue('2026-08-31', now),
        leapValid: storage.getDaysUntilDue('2028-02-29', new Date(2028, 1, 28, 12, 0, 0)),
        leapInvalid: storage.getDaysUntilDue('2026-02-29', now),
        impossibleDay: storage.getDaysUntilDue('2026-02-30', now),
        isoWithTime: storage.getDaysUntilDue('2026-12-06T00:00:00Z', now),
        garbage: storage.getDaysUntilDue('not-a-date', now),
        empty: storage.getDaysUntilDue('', now),
        missing: storage.getDaysUntilDue(undefined, now),
        // DST transition check (US spring-forward window March 7 -> March 9)
        dstSpan: storage.getDaysUntilDue('2026-03-09', new Date(2026, 2, 7, 12, 0, 0)),
      };
    });

    expect(res).toEqual({
      today: 0,
      tomorrow: 1,
      yesterday: -1,
      overdue97: -97,
      leapValid: 1,
      leapInvalid: null,
      impossibleDay: null,
      isoWithTime: null,
      garbage: null,
      empty: null,
      missing: null,
      dstSpan: 2,
    });
  });

  test('computeTaskImportance honors local dueDate tiers and defaults omitted category to decide', async ({ page }) => {
    const res = await page.evaluate(async () => {
      const storage = await import('/src/lib/pomodoro-storage.ts');
      const nowDate = new Date(2026, 11, 6, 23, 30, 0); // 2026-12-06 local
      const mk = (overrides: Record<string, unknown>) => ({
        id: 't',
        title: 'Task',
        estimatedPomodoros: 4,
        completedPomodoros: 0,
        isCompleted: false,
        bucket: 'this_week' as const,
        createdAt: '2026-12-01T00:00:00Z',
        ...overrides,
      });

      return {
        omittedCat: storage.computeTaskImportance(mk({}), { nowDate }),
        explicitDecide: storage.computeTaskImportance(mk({ category: 'decide' }), { nowDate }),
        explicitDelegate: storage.computeTaskImportance(mk({ category: 'delegate' }), { nowDate }),
        dueToday: storage.computeTaskImportance(mk({ category: 'decide', dueDate: '2026-12-06' }), { nowDate }),
        due3d: storage.computeTaskImportance(mk({ category: 'decide', dueDate: '2026-12-09' }), { nowDate }),
        due7d: storage.computeTaskImportance(mk({ category: 'decide', dueDate: '2026-12-13' }), { nowDate }),
        dueFar: storage.computeTaskImportance(mk({ category: 'decide', dueDate: '2026-12-25' }), { nowDate }),
      };
    });

    expect(res.omittedCat).toBe(res.explicitDecide);
    expect(res.omittedCat).toBeGreaterThan(res.explicitDelegate);
    expect(res.dueToday).toBeCloseTo(4.5, 5); // 3 * 1.5
    expect(res.due3d).toBeCloseTo(3.9, 5);    // 3 * 1.3
    expect(res.due7d).toBeCloseTo(3.3, 5);    // 3 * 1.1
    expect(res.dueFar).toBeCloseTo(3.0, 5);   // 3 * 1.0
  });

  test('OPT-A ranks real-world importance + deadline scenarios and passes all adversarial invariants', async ({ page }) => {
    const res = await page.evaluate(async () => {
      const tf = await import('/src/lib/today-focus.ts');
      const now = new Date(2026, 11, 6, 9, 0, 0); // 2026-12-06
      const settings = {
        focusDuration: 40, // budget = 8, maxShare = 4
        shortBreakDuration: 5,
        longBreakDuration: 15,
        pomosBeforeLongBreak: 4,
        autoStartBreaks: false,
        autoStartFocus: false,
        ambientPreset: 'none' as const,
      };
      const krs = [
        { id: 'kr-on', objectiveId: 'o1', title: 'Focus', targetValue: 120, currentValue: 76, unit: 'p', confidence: 'on_track' as const, completionMode: 'manual' as const, order: 0, createdAt: '2026-09-01', updatedAt: '2026-09-01' },
        { id: 'kr-risk', objectiveId: 'o2', title: 'CCA', targetValue: 1, currentValue: 0, unit: 'c', confidence: 'at_risk' as const, completionMode: 'manual' as const, order: 0, createdAt: '2026-09-01', updatedAt: '2026-09-01' },
        { id: 'kr-off', objectiveId: 'o3', title: 'Urgent', targetValue: 1, currentValue: 0, unit: 'c', confidence: 'off_track' as const, completionMode: 'manual' as const, order: 0, createdAt: '2026-09-01', updatedAt: '2026-09-01' },
      ];
      const mk = (id: string, overrides: Record<string, unknown>) => ({
        id,
        title: id,
        estimatedPomodoros: 4,
        completedPomodoros: 0,
        isCompleted: false,
        category: 'decide' as const,
        bucket: 'this_week' as const,
        keyResultId: 'kr-on',
        createdAt: '2026-12-01T08:00:00.000Z',
        ...overrides,
      });

      const tasks = [
        // 1. do/today due today — must beat everything
        mk('do-today-due0', { category: 'do', bucket: 'today', dueDate: '2026-12-06', estimatedPomodoros: 4 }),
        // 2. decide/backlog due today — must rescue above undated do/today
        mk('decide-bl-due0', { category: 'decide', bucket: 'backlog', dueDate: '2026-12-06', estimatedPomodoros: 2 }),
        // 3. active do/today in-progress undated (AC Dashboard pattern)
        mk('do-today-prog', { category: 'do', bucket: 'today', estimatedPomodoros: 15, completedPomodoros: 10 }),
        // 4. active do/today unstarted undated (OFT Dev pattern)
        mk('do-today-new', { category: 'do', bucket: 'today', estimatedPomodoros: 10, completedPomodoros: 0 }),
        // 5. stale 97-day overdue backlog zombie ([CCA] Exam pattern) vs fresh 2d overdue backlog
        mk('cca-zombie', { category: 'decide', bucket: 'backlog', dueDate: '2026-08-31', estimatedPomodoros: 30, completedPomodoros: 20, keyResultId: 'kr-risk' }),
        mk('decide-bl-od2', { category: 'decide', bucket: 'backlog', dueDate: '2026-12-04', estimatedPomodoros: 2 }),
        mk('decide-td-od20', { category: 'decide', bucket: 'today', dueDate: '2026-11-16', estimatedPomodoros: 2 }),
        mk('decide-bl-od20', { category: 'decide', bucket: 'backlog', dueDate: '2026-11-16', estimatedPomodoros: 2 }),
        // 6. active do/today 20d overdue (tax bill) — beats undated do/today, trails due today
        mk('do-today-od20', { category: 'do', bucket: 'today', dueDate: '2026-11-16', estimatedPomodoros: 2 }),
        // 7. 30-pomo epic due in 14d vs 2-pomo do due tomorrow — epic must NOT hijack tomorrow
        mk('do-epic-14d', { category: 'do', bucket: 'today', dueDate: '2026-12-20', estimatedPomodoros: 30 }),
        mk('do-small-1d', { category: 'do', bucket: 'today', dueDate: '2026-12-07', estimatedPomodoros: 2 }),
        // 8. 12-pomo decide due in 3d vs 1-pomo decide due in 3d — larger starts earlier via bounded lead shift
        mk('dec-big-3d', { category: 'decide', bucket: 'this_week', dueDate: '2026-12-09', estimatedPomodoros: 12 }),
        mk('dec-small-3d', { category: 'decide', bucket: 'this_week', dueDate: '2026-12-09', estimatedPomodoros: 1 }),
        // 9. worst-case delegate (today, off_track, 1d overdue, 90% done) — MUST stay below bare do/backlog/no_kr (42.0)
        mk('delegate-max', { category: 'delegate', bucket: 'today', dueDate: '2026-12-05', estimatedPomodoros: 10, completedPomodoros: 9, keyResultId: 'kr-off' }),
        mk('do-bare-min', { category: 'do', bucket: 'backlog', keyResultId: undefined, estimatedPomodoros: 4, completedPomodoros: 0 }),
        // 10. malformed dueDate — must not produce NaN
        mk('bad-due', { category: 'decide', bucket: 'this_week', dueDate: '2026-99-99', estimatedPomodoros: 2 }),
      ];

      const ranked = tf.rankTasks(tasks, krs, settings, [], { now });
      const byId = Object.fromEntries(ranked.map((t, idx) => [t.id, { rank: idx, score: t._score }]));
      return { byId, allFinite: ranked.every(t => Number.isFinite(t._score.total)) };
    });

    expect(res.allFinite).toBe(true);
    // do/today due today > zombie 97d backlog
    expect(res.byId['do-today-due0'].score.total).toBeGreaterThan(res.byId['cca-zombie'].score.total);
    // decide/backlog due today rescues above undated do/today unstarted & in-progress
    expect(res.byId['decide-bl-due0'].score.total).toBeGreaterThan(res.byId['do-today-new'].score.total);
    expect(res.byId['decide-bl-due0'].score.total).toBeGreaterThan(res.byId['do-today-prog'].score.total);
    // active do/today 20d overdue beats undated do/today, trails due today
    expect(res.byId['do-today-od20'].score.total).toBeGreaterThan(res.byId['do-today-prog'].score.total);
    expect(res.byId['do-today-due0'].score.total).toBeGreaterThan(res.byId['do-today-od20'].score.total);
    // 30-pomo epic due 14d CANNOT hijack 2-pomo do due tomorrow
    expect(res.byId['do-small-1d'].score.total).toBeGreaterThan(res.byId['do-epic-14d'].score.total);
    // 12-pomo decide due 3d starts earlier than 1-pomo decide due 3d
    expect(res.byId['dec-big-3d'].score.total).toBeGreaterThan(res.byId['dec-small-3d'].score.total);
    // Worst-case delegate (39.2) NEVER beats even bare do/backlog/no_kr (42.0)
    expect(res.byId['delegate-max'].score.total).toBeLessThan(res.byId['do-bare-min'].score.total);
    expect(res.byId['delegate-max'].score.total).toBeLessThan(42);
    expect(res.byId['do-bare-min'].score.total).toBe(42);
    // Stale 97d backlog zombie stays below all active do tasks AND below fresh 2d overdue backlog
    expect(res.byId['cca-zombie'].score.total).toBeLessThan(res.byId['do-today-new'].score.total);
    expect(res.byId['decide-bl-od2'].score.total).toBeGreaterThan(res.byId['cca-zombie'].score.total);
    // Stale >14d backlog damping (~0.25x of non-backlog deadline lift for identical 20d overdue)
    expect(res.byId['decide-bl-od20'].score.deadlineLift).toBeLessThan(res.byId['decide-td-od20'].score.deadlineLift * 0.3);
    // Malformed dueDate safely treated as null
    expect(res.byId['bad-due'].score.daysUntilDue).toBeNull();
  });

  test('getMaxTaskBudgetShare scales to floor(budget/2) so 40m budget=8 fits two large tasks (4+4)', async ({ page }) => {
    const res = await page.evaluate(async () => {
      const tf = await import('/src/lib/today-focus.ts');
      const base = {
        shortBreakDuration: 5, longBreakDuration: 15, pomosBeforeLongBreak: 4,
        autoStartBreaks: false, autoStartFocus: false, ambientPreset: 'none' as const,
      };
      const b25 = tf.getDailyPomodoroBudget({ ...base, focusDuration: 25 });
      const b40 = tf.getDailyPomodoroBudget({ ...base, focusDuration: 40 });
      const b90 = tf.getDailyPomodoroBudget({ ...base, focusDuration: 90 });
      const bZero = tf.getDailyPomodoroBudget({ ...base, focusDuration: 0 });
      const bNeg = tf.getDailyPomodoroBudget({ ...base, focusDuration: -5 });

      const tasks = [
        { id: 'ac', title: 'AC', estimatedPomodoros: 15, completedPomodoros: 10, isCompleted: false, category: 'do' as const, bucket: 'today' as const, createdAt: '2026-12-01' },
        { id: 'oft', title: 'OFT', estimatedPomodoros: 10, completedPomodoros: 0, isCompleted: false, category: 'do' as const, bucket: 'today' as const, createdAt: '2026-12-02' },
        { id: 'rcrm', title: 'RCRM', estimatedPomodoros: 6, completedPomodoros: 4, isCompleted: false, category: 'do' as const, bucket: 'this_week' as const, createdAt: '2026-11-23' },
      ];
      const ranked = tf.rankTasks(tasks, [], { ...base, focusDuration: 40 }, [], { now: new Date(2026, 11, 6) });
      const split = tf.splitByCapacity(ranked, b40, tf.getMaxTaskBudgetShare(b40), 0);

      return {
        b25, m25: tf.getMaxTaskBudgetShare(b25),
        b40, m40: tf.getMaxTaskBudgetShare(b40),
        b90, m90: tf.getMaxTaskBudgetShare(b90),
        bZero, bNeg,
        inIds: split.inCapacity.map(t => t.id),
        ovfIds: split.overflow.map(t => t.id),
      };
    });

    expect(res.b25).toBe(13);
    expect(res.m25).toBe(6);
    expect(res.b40).toBe(8);
    expect(res.m40).toBe(4);
    expect(res.m90).toBeLessThanOrEqual(res.b90);
    expect(res.bZero).toBe(320);
    expect(res.bNeg).toBe(320);
    expect(res.inIds).toEqual(['ac', 'oft']);
    expect(res.ovfIds).toEqual(['rcrm']);
  });

  test('splitByCapacity and buildTodayList subtract completedToday and keep reopened tasks plannable', async ({ page }) => {
    const res = await page.evaluate(async () => {
      const tf = await import('/src/lib/today-focus.ts');
      const settings = {
        focusDuration: 40, // budget = 8, maxShare = 4
        shortBreakDuration: 5, longBreakDuration: 15, pomosBeforeLongBreak: 4,
        autoStartBreaks: false, autoStartFocus: false, ambientPreset: 'none' as const,
      };
      const now = new Date(2026, 11, 6);
      const tasks = [
        { id: 't1', title: 'T1', estimatedPomodoros: 4, completedPomodoros: 0, isCompleted: false, category: 'do' as const, bucket: 'today' as const, createdAt: '2026-12-01' },
        { id: 't2', title: 'T2', estimatedPomodoros: 4, completedPomodoros: 0, isCompleted: false, category: 'do' as const, bucket: 'today' as const, createdAt: '2026-12-02' },
        // Reopened task: !isCompleted but completed === estimated
        { id: 'reopened', title: 'Reopened', estimatedPomodoros: 2, completedPomodoros: 2, isCompleted: false, category: 'decide' as const, bucket: 'today' as const, createdAt: '2026-12-03' },
      ];
      const ranked = tf.rankTasks(tasks, [], settings, [], { now });
      // 4 pomos already done today → remainingBudget = 4 → only T1 (4) fits, T2 & Reopened overflow
      const splitMidDay = tf.splitByCapacity(ranked, 8, 4, 4);
      // Reopened task alone must still be plannable (slice >= 1), never dropped to 0
      const onlyReopened = tf.rankTasks([tasks[2]], [], settings, [], { now });
      const splitReopened = tf.splitByCapacity(onlyReopened, 8, 4, 0);
      // buildTodayList respects completedToday = 4
      const built = tf.buildTodayList(tasks, [], settings, null, { completedToday: 4, now });

      return {
        midDayIn: splitMidDay.inCapacity.map(t => t.id),
        midDayOvf: splitMidDay.overflow.map(t => t.id),
        reopenedRem: tf.remainingPomodoros(tasks[2]),
        reopenedIn: splitReopened.inCapacity.map(t => t.id),
        builtIds: built.picked.map(t => t.id),
        builtDate: built.plan.date,
      };
    });

    expect(res.midDayIn).toEqual(['t1']);
    expect(res.midDayOvf).toEqual(['t2', 'reopened']);
    expect(res.reopenedRem).toBe(1);
    expect(res.reopenedIn).toEqual(['reopened']);
    expect(res.builtIds).toEqual(['t1']);
    expect(res.builtDate).toBe('2026-12-06');
  });

  test('PlanDayModal honors completedToday on open, renders Overdue/Due labels with risk color, and preserves prior-cycle KRs (ADR-0012)', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-12-06T09:00:00.000Z'));
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });

    await page.evaluate(async () => {
      const anyWin = window as unknown as { __updateAutomergeDoc: (msg: string, fn: (d: unknown) => void) => Promise<void> };
      await anyWin.__updateAutomergeDoc('mid-day + rollover KR fixture', (doc) => {
        const d = doc as Record<string, unknown>;
        d.settings = {
          focusDuration: 40, // budget = 8, maxShare = 4
          shortBreakDuration: 5,
          longBreakDuration: 15,
          pomosBeforeLongBreak: 4,
          autoStartBreaks: false,
          autoStartFocus: false,
          ambientPreset: 'none',
        };
        d.cycles = [
          { id: 'c-sep', name: 'September 2026', month: 8, year: 2026, isActive: false, createdAt: '2026-09-01T00:00:00Z' },
          { id: 'c-dec', name: 'December 2026', month: 11, year: 2026, isActive: true, createdAt: '2026-12-01T00:00:00Z' },
        ];
        d.objectives = [
          { id: 'o-sep', cycleId: 'c-sep', title: 'Prior Cycle Goal', order: 0, createdAt: '2026-09-01T00:00:00Z' },
        ];
        d.keyResults = [
          { id: 'kr-sep', objectiveId: 'o-sep', title: 'Carryover KR', targetValue: 10, currentValue: 4, unit: 'p', confidence: 'at_risk', completionMode: 'manual', order: 0, createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z' },
        ];
        d.tasks = [
          { id: 't-due', title: 'Ship hotfix', estimatedPomodoros: 4, completedPomodoros: 0, isCompleted: false, category: 'do', bucket: 'today', dueDate: '2026-12-06', keyResultId: 'kr-sep', createdAt: '2026-12-05T08:00:00Z', todos: [], comments: [] },
          { id: 't-tmr', title: 'Prep release notes', estimatedPomodoros: 4, completedPomodoros: 0, isCompleted: false, category: 'do', bucket: 'today', dueDate: '2026-12-07', createdAt: '2026-12-05T08:30:00Z', todos: [], comments: [] },
          { id: 't-ovf', title: 'Backlog follow-up', estimatedPomodoros: 4, completedPomodoros: 0, isCompleted: false, category: 'do', bucket: 'today', dueDate: '2026-12-09', createdAt: '2026-12-05T09:00:00Z', todos: [], comments: [] },
        ];
        d.history = [
          { date: '2026-12-06', completedPomodoros: 4, totalFocusMinutes: 160, tasksCompleted: 1, sessions: [] },
        ];
      });
    });

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });

    // Day plan NOW card must still resolve the prior-cycle KR (ADR-0012)
    await expect(page.locator('.today-now-title')).toHaveText('Ship hotfix');
    await expect(page.locator('.today-now-card')).toContainText('Carryover KR');
    await expect(page.locator('.today-now-status-pill')).toHaveText('At Risk');

    // Open Plan day modal mid-day (4 already completed of 8 budget):
    // remaining capacity = 4 -> Ship hotfix (4) fits, Backlog follow-up (4) overflows -> 8/8 NOT red!
    await page.locator('.focus-plan-day-btn').click();
    const modal = page.locator('.planday-modal');
    await expect(modal).toBeVisible();
    await expect(modal.locator('.planday-card')).toHaveCount(1);
    await expect(modal.locator('.planday-overflow-card')).toHaveCount(2);
    await expect(modal.locator('.planday-capacity-count')).toHaveText('8/8');
    await expect(modal.locator('.planday-capacity-fill')).not.toHaveClass(/is-over/);

    // Subline shows prior-cycle KR + Due today in --color-risk (rgb(244, 63, 94));
    // overflow shows neutral Due tomorrow and Due Dec 9
    const dueRisk = modal.locator('.planday-card .planday-sub-due.is-risk');
    await expect(dueRisk).toHaveText('Due today');
    const riskRgb = await dueRisk.evaluate(el => getComputedStyle(el).color);
    expect(riskRgb).toBe('rgb(244, 63, 94)');
    await expect(modal.locator('.planday-card .planday-card-sub')).toContainText('Carryover KR');
    await expect(modal.locator('.planday-overflow-card').nth(0).locator('.planday-sub-due')).toHaveText('Due tomorrow');
    await expect(modal.locator('.planday-overflow-card').nth(1).locator('.planday-sub-due')).toHaveText('Due Dec 9');
  });

  test('PlanDayModal keeps inline deadline unclipped with long KR titles and does not open red when remainingBudget < maxShare', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-12-06T09:00:00.000Z'));
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });

    const longKr = 'Ship the completely redesigned quarterly enterprise authentication and billing migration milestone before year end';
    await page.evaluate(async (krTitle) => {
      const anyWin = window as unknown as { __updateAutomergeDoc: (msg: string, fn: (d: unknown) => void) => Promise<void> };
      await anyWin.__updateAutomergeDoc('long KR + partial remaining budget fixture', (doc) => {
        const d = doc as Record<string, unknown>;
        d.settings = {
          focusDuration: 40, // budget = 8, maxShare = 4
          shortBreakDuration: 5,
          longBreakDuration: 15,
          pomosBeforeLongBreak: 4,
          autoStartBreaks: false,
          autoStartFocus: false,
          ambientPreset: 'none',
        };
        d.cycles = [
          { id: 'c-dec', name: 'December 2026', month: 11, year: 2026, isActive: true, createdAt: '2026-12-01T00:00:00Z' },
        ];
        d.objectives = [
          { id: 'o-dec', cycleId: 'c-dec', title: 'Enterprise Goal', order: 0, createdAt: '2026-12-01T00:00:00Z' },
        ];
        d.keyResults = [
          { id: 'kr-long', objectiveId: 'o-dec', title: krTitle, targetValue: 10, currentValue: 2, unit: 'p', confidence: 'at_risk', completionMode: 'manual', order: 0, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' },
        ];
        d.tasks = [
          // 10 pomos remaining (normal maxShare=4 > remainingBudget=3)
          { id: 't-big', title: 'OFT Dev / Test Product', estimatedPomodoros: 10, completedPomodoros: 0, isCompleted: false, category: 'do', bucket: 'today', dueDate: '2026-12-06', keyResultId: 'kr-long', createdAt: '2026-12-05T08:00:00Z', todos: [], comments: [] },
          { id: 't-ovf', title: 'Audit Report', estimatedPomodoros: 4, completedPomodoros: 0, isCompleted: false, category: 'do', bucket: 'today', dueDate: '2026-12-09', keyResultId: 'kr-long', createdAt: '2026-12-05T09:00:00Z', todos: [], comments: [] },
        ];
        // 5 of 8 already done -> remainingBudget = 3 (< maxShare 4)
        d.history = [
          { date: '2026-12-06', completedPomodoros: 5, totalFocusMinutes: 200, tasksCompleted: 1, sessions: [] },
        ];
      });
    }, longKr);

    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });

    await page.locator('.focus-plan-day-btn').click();
    const modal = page.locator('.planday-modal');
    await expect(modal).toBeVisible();

    // 5 done + 3 remaining effective share = 8/8 cyan (NOT 9/8 red!)
    await expect(modal.locator('.planday-capacity-count')).toHaveText('8/8');
    await expect(modal.locator('.planday-capacity-fill')).not.toHaveClass(/is-over/);

    // Deadline labels remain completely inside their subline containers (not clipped by long KR)
    const inSubBox = (await modal.locator('.planday-card .planday-card-sub').boundingBox())!;
    const inDueBox = (await modal.locator('.planday-card .planday-sub-due.is-risk').boundingBox())!;
    expect(inDueBox.width).toBeGreaterThan(20);
    expect(inDueBox.x + inDueBox.width).toBeLessThanOrEqual(inSubBox.x + inSubBox.width + 1);

    const ovfSubBox = (await modal.locator('.planday-overflow-card .planday-overflow-sub').boundingBox())!;
    const ovfDueBox = (await modal.locator('.planday-overflow-card .planday-sub-due').boundingBox())!;
    expect(ovfDueBox.width).toBeGreaterThan(20);
    expect(ovfDueBox.x + ovfDueBox.width).toBeLessThanOrEqual(ovfSubBox.x + ovfSubBox.width + 1);
  });
});
