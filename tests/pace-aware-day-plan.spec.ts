import { test, expect, type Page } from '@playwright/test';

const SEP_MONDAYS = ['2026-08-31', '2026-09-07', '2026-09-14', '2026-09-21'];

async function seedRichCycle(page: Page, opts: { day1?: boolean; fiveObjectives?: boolean } = {}) {
  await page.evaluate(async ({ sepMondays, day1, fiveObjectives }) => {
    const okr = await import('/src/lib/okr-storage.ts');
    const pomo = await import('/src/lib/pomodoro-storage.ts');
    const habit = await import('/src/lib/habit-storage.ts');

    await okr.saveCycles([
      { id: 'c-sep', name: 'September 2026', month: 8, year: 2026, isActive: true, createdAt: '2026-08-31T00:00:00Z' },
    ]);

    const objectives = [
      { id: 'o-on', cycleId: 'c-sep', title: 'On pace objective', order: 0, createdAt: '2026-08-31T00:00:00Z' },
      { id: 'o-behind', cycleId: 'c-sep', title: 'Behind objective', order: 1, createdAt: '2026-08-31T00:00:00Z' },
      { id: 'o-risk', cycleId: 'c-sep', title: 'At risk objective', order: 2, createdAt: '2026-08-31T00:00:00Z' },
      { id: 'o-zero', cycleId: 'c-sep', title: 'Zero objective', order: 3, createdAt: '2026-08-31T00:00:00Z' },
    ];
    if (fiveObjectives) {
      objectives.push({ id: 'o-fifth', cycleId: 'c-sep', title: 'Fifth objective', order: 4, createdAt: '2026-08-31T00:00:00Z' });
    }
    await okr.saveObjectives(objectives as any);

    const krs: any[] = [
      { id: 'kr-on', objectiveId: 'o-on', title: 'KR on pace', targetValue: 100, currentValue: day1 ? 0 : 42, unit: 'items', confidence: 'not_set', completionMode: 'manual', order: 0, createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-08-31T00:00:00Z' },
      { id: 'kr-behind', objectiveId: 'o-behind', title: 'KR behind', targetValue: 100, currentValue: day1 ? 0 : 30, unit: 'items', confidence: 'not_set', completionMode: 'manual', order: 0, createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-08-31T00:00:00Z' },
      { id: 'kr-risk', objectiveId: 'o-risk', title: 'KR at risk', targetValue: 100, currentValue: day1 ? 0 : 5, unit: 'items', confidence: 'not_set', completionMode: 'manual', order: 0, createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-08-31T00:00:00Z' },
      { id: 'kr-zero', objectiveId: 'o-zero', title: 'KR zero', targetValue: 10, currentValue: 0, unit: 'pomodoros', confidence: 'not_set', completionMode: 'focus_pomodoros', order: 0, createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-08-31T00:00:00Z' },
    ];
    if (fiveObjectives) {
      krs.push({ id: 'kr-fifth', objectiveId: 'o-fifth', title: 'KR fifth', targetValue: 10, currentValue: 0, unit: 'items', confidence: 'not_set', completionMode: 'habit', habitId: 'h-link', order: 0, createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-08-31T00:00:00Z' });
    }
    await okr.saveKeyResults(krs);
    await okr.saveReviews([]);

    await habit.saveHabits([
      { id: 'h-link', name: 'Read 20 pages', status: 'in_progress', ticks: [], order: 0, createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-08-31T00:00:00Z' },
    ]);

    // Equal decide/backlog tasks linked to not_set KRs with distinct derived pace statuses
    await pomo.saveTasks([
      { id: 't-on', title: 'Task On Pace', estimatedPomodoros: 2, completedPomodoros: 0, isCompleted: false, category: 'decide', bucket: 'backlog', keyResultId: 'kr-on', createdAt: '2026-09-01T01:00:00Z', todos: [], comments: [] },
      { id: 't-behind', title: 'Task Behind Pace', estimatedPomodoros: 2, completedPomodoros: 0, isCompleted: false, category: 'decide', bucket: 'backlog', keyResultId: 'kr-behind', createdAt: '2026-09-01T02:00:00Z', todos: [], comments: [] },
      { id: 't-risk', title: 'Task Pace Risk', estimatedPomodoros: 2, completedPomodoros: 0, isCompleted: false, category: 'decide', bucket: 'backlog', keyResultId: 'kr-risk', createdAt: '2026-09-01T03:00:00Z', todos: [], comments: [] },
    ]);
    await pomo.saveHistory([
      { date: sepMondays[0], completedPomodoros: 0, totalFocusMinutes: 0, tasksCompleted: 0, sessions: [] },
    ]);
    window.localStorage.removeItem('myokr_today_plan');
  }, { sepMondays: SEP_MONDAYS, day1: !!opts.day1, fiveObjectives: !!opts.fiveObjectives });
}

test.describe('RFC 0001: Pace-aware Day plan & Current cycle card', () => {
  test('Day 1 (markerPct === 0) renders neutral grey 0% bars — never false At risk red', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-08-31T12:00:00.000Z'));
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });

    await seedRichCycle(page, { day1: true });
    await page.reload();
    await page.waitForLoadState('networkidle');

    const cyclePanel = page.locator('.area-cycle');
    await expect(cyclePanel.locator('.today-cycle-title-btn')).toHaveText('September cycle');
    await expect(cyclePanel.locator('.today-okr-pace-meta')).toHaveCount(0);
    await expect(cyclePanel.locator('.today-panel-pct')).toHaveText('0%');
    await expect(cyclePanel.locator('.today-okr-pace-tick')).toHaveCount(0);

    const firstFill = cyclePanel.locator('.today-okr-progress-fill').first();
    await expect(firstFill).toHaveClass(/zero/);
    await expect(firstFill).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(cyclePanel.locator('.today-okr-pct').first()).toHaveCSS('color', 'rgb(124, 135, 155)');
  });

  test('mid-cycle shows 4-state colors, Pace N%, pace ticks, +N more, and parity with Objectives tab', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-09-12T12:00:00.000Z')); // 44% elapsed
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });

    await seedRichCycle(page, { day1: false, fiveObjectives: true });
    await page.reload();
    await page.waitForLoadState('networkidle');

    const cyclePanel = page.locator('.area-cycle');
    await expect(cyclePanel.locator('.today-cycle-title-btn')).toHaveText('September cycle');
    await expect(cyclePanel.locator('.today-okr-pace-meta')).toHaveText('Pace 44%');
    // (42 + 30 + 5 + 0 + 0) / 5 = 15.4 -> 15%
    await expect(cyclePanel.locator('.today-panel-pct')).toHaveText('15%');
    await expect(cyclePanel.locator('.today-okr-item')).toHaveCount(4);
    await expect(cyclePanel.locator('.today-okr-pace-tick')).toHaveCount(4);
    await expect(cyclePanel.locator('.today-okr-more-link')).toHaveText('+1 more');

    const fillOf = (idx: number) => cyclePanel.locator('.today-okr-item').nth(idx).locator('.today-okr-progress-fill');
    await expect(fillOf(0)).toHaveCSS('background-color', 'rgb(16, 185, 129)');  // --color-success (On pace)
    await expect(fillOf(1)).toHaveCSS('background-color', 'rgb(245, 165, 36)');  // --color-pace-behind
    await expect(fillOf(2)).toHaveCSS('background-color', 'rgb(244, 63, 94)');   // --color-risk
    await expect(fillOf(3)).toHaveClass(/zero/);

    // Verify exact parity with Progress -> Objectives (+1 more navigates there cleanly)
    await cyclePanel.locator('.today-okr-more-link').click();
    await expect(page.locator('.obj-rollup-number')).toHaveText(/^15%/);
    await expect(page.locator('.obj-pace-meta')).toContainText('pace marker at 44%');
  });

  test('clicking an objective row deep-links to Progress -> Objectives with it selected & expanded, and never hijacks later visits', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-09-12T12:00:00.000Z'));
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });

    await seedRichCycle(page, { day1: false });
    await page.reload();
    await page.waitForLoadState('networkidle');

    // Click "Behind objective" (NOT the worst-off objective/KR!)
    await page.locator('.area-cycle .today-okr-item', { hasText: 'Behind objective' }).click();

    await expect(page.locator('.obj-board')).toBeVisible();
    await expect(page.locator('.obj-trajectory-title')).toHaveText('Behind objective');
    await expect(page.locator('.obj-card', { hasText: 'Behind objective' }).locator('.obj-kr-row')).toHaveCount(1);

    // Navigate back to Day plan and return via card header — default worst-off KR selection resumes (no stale hijack)
    await page.locator('button[title="Day plan"]').first().click();
    await expect(page.locator('.area-cycle')).toBeVisible();
    await page.locator('.area-cycle .today-cycle-title-btn').click();
    await expect(page.locator('.obj-trajectory-title')).toHaveText('KR zero');
  });

  test('updates Current cycle live on habit tick and Pomodoro completion while staying on Day plan', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-09-12T12:00:00.000Z'));
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });

    await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const pomo = await import('/src/lib/pomodoro-storage.ts');
      const habit = await import('/src/lib/habit-storage.ts');

      await okr.saveCycles([
        { id: 'c-sep', name: 'September 2026', month: 8, year: 2026, isActive: true, createdAt: '2026-08-31T00:00:00Z' },
      ]);
      await okr.saveObjectives([
        { id: 'o-habit', cycleId: 'c-sep', title: 'Daily Reading', order: 0, createdAt: '2026-08-31T00:00:00Z' },
        { id: 'o-pomo', cycleId: 'c-sep', title: 'Deep Sessions', order: 1, createdAt: '2026-08-31T00:00:00Z' },
      ]);
      await okr.saveKeyResults([
        { id: 'kr-h', objectiveId: 'o-habit', title: 'Read 10 days', targetValue: 10, currentValue: 0, unit: 'ticks', confidence: 'not_set', completionMode: 'habit', habitId: 'h-read', order: 0, createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-08-31T00:00:00Z' },
        { id: 'kr-p', objectiveId: 'o-pomo', title: 'Log 4 pomos', targetValue: 4, currentValue: 0, unit: 'pomodoros', confidence: 'not_set', completionMode: 'focus_pomodoros', order: 0, createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-08-31T00:00:00Z' },
      ]);
      await okr.saveReviews([]);
      await habit.saveHabits([
        { id: 'h-read', name: 'Read 20 pages', status: 'in_progress', ticks: [], order: 0, createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-08-31T00:00:00Z' },
      ]);
      await pomo.saveSettings({
        focusDuration: 1, shortBreakDuration: 1, longBreakDuration: 1, pomosBeforeLongBreak: 4,
        autoStartBreaks: false, autoStartFocus: false, ambientPreset: 'none',
      });
      await pomo.saveTasks([
        { id: 't-deep', title: 'Deep task', estimatedPomodoros: 2, completedPomodoros: 0, isCompleted: false, category: 'do', bucket: 'today', keyResultId: 'kr-p', createdAt: '2026-09-01T00:00:00Z', todos: [], comments: [] },
        { id: 't-next', title: 'Followup task', estimatedPomodoros: 1, completedPomodoros: 0, isCompleted: false, category: 'decide', bucket: 'backlog', createdAt: '2026-09-02T00:00:00Z', todos: [], comments: [] },
      ]);
      await pomo.saveHistory([]);
      window.localStorage.removeItem('myokr_today_plan');
      window.localStorage.removeItem('myokr_timer_state');
    });
    await page.reload();
    await page.waitForLoadState('networkidle');

    const cyclePanel = page.locator('.area-cycle');
    await expect(cyclePanel.locator('.today-panel-pct')).toHaveText('0%');
    await expect(page.locator('.today-now-title')).toHaveText('Deep task');
    await expect(page.locator('.today-now-pomo-count')).toHaveText('0/2 pomodoros');

    // 1. Tick habit directly on Day plan -> Daily Reading immediately jumps to 10%, rollup -> 5%
    await page.locator('.today-habit-item', { hasText: 'Read 20 pages' }).click();
    await expect(cyclePanel.locator('.today-okr-item').nth(0).locator('.today-okr-pct')).toHaveText('10%');
    await expect(cyclePanel.locator('.today-panel-pct')).toHaveText('5%');

    // 2. Start focus session from Day plan, return to Day plan while SessionWidget runs, and complete 1-min focus
    await page.locator('.today-btn-start').click();
    await expect(page.locator('.timer-section')).toBeVisible();
    await page.locator('.timer-section button:has-text("Start")').click();
    await page.locator('button[title="Day plan"]').first().click();
    await expect(cyclePanel).toBeVisible();

    await expect(page.locator('.session-widget')).toHaveAttribute('aria-label', 'Session timer: Focus');
    await page.clock.runFor(62_000);
    await expect(page.locator('.session-widget')).toHaveAttribute('aria-label', 'Session timer: Short Break', { timeout: 10000 });
    await expect(cyclePanel.locator('.today-okr-item').nth(1).locator('.today-okr-pct')).toHaveText('25%');
    await expect(cyclePanel.locator('.today-panel-pct')).toHaveText('18%');
    await expect(page.locator('.today-now-pomo-count')).toHaveText('1/2 pomodoros');

    // 3. Finish Short Break and Focus #2 via SessionWidget while staying on Day plan -> Deep task completes and drops out
    await page.locator('.session-widget .sw-play').click();
    await page.clock.runFor(62_000);
    await expect(page.locator('.session-widget')).toHaveAttribute('aria-label', 'Session timer: Focus', { timeout: 10000 });

    await page.locator('.session-widget .sw-play').click();
    await page.clock.runFor(62_000);
    await expect(cyclePanel.locator('.today-okr-item').nth(1).locator('.today-okr-pct')).toHaveText('50%');
    await expect(cyclePanel.locator('.today-panel-pct')).toHaveText('30%');
    await expect(page.locator('.today-now-title')).toHaveText('Followup task');
  });

  test('Day plan and PlanDayModal (open + Re-rank) agree when unscored KRs lag behind pace', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-09-12T12:00:00.000Z'));
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });

    await seedRichCycle(page, { day1: false });
    await page.reload();
    await page.waitForLoadState('networkidle');

    // Pace ranking on Day plan: Task Pace Risk (#1 NOW) -> Task Behind Pace (#2) -> Task On Pace (#3)
    await expect(page.locator('.today-now-title')).toHaveText('Task Pace Risk');
    await expect(page.locator('.today-upnext-title').nth(0)).toHaveText('Task Behind Pace');
    await expect(page.locator('.today-upnext-title').nth(1)).toHaveText('Task On Pace');

    // PlanDayModal agrees on initial open AND preserves pace order after Re-rank
    await page.locator('.focus-plan-day-btn').click();
    const modal = page.locator('.planday-modal');
    await expect(modal).toBeVisible();
    await expect(modal.locator('.planday-card-title').nth(0)).toHaveText('Task Pace Risk');
    await expect(modal.locator('.planday-card-title').nth(1)).toHaveText('Task Behind Pace');
    await expect(modal.locator('.planday-card-title').nth(2)).toHaveText('Task On Pace');

    await modal.locator('.planday-rerank-btn').click();
    await expect(modal.locator('.planday-card-title').nth(0)).toHaveText('Task Pace Risk');
    await expect(modal.locator('.planday-card-title').nth(1)).toHaveText('Task Behind Pace');
    await expect(modal.locator('.planday-card-title').nth(2)).toHaveText('Task On Pace');
  });

  test('Current cycle header with custom name and Pace 100% never overflows at 1024px or 600px', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-09-27T12:00:00.000Z')); // closed -> Pace 100%
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });

    await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const pomo = await import('/src/lib/pomodoro-storage.ts');
      await okr.saveCycles([
        { id: 'c-custom', name: 'Q3 Product Launch & Retention Reset', month: 8, year: 2026, isActive: true, createdAt: '2026-08-31T00:00:00Z' },
      ]);
      await okr.saveObjectives([
        { id: 'o1', cycleId: 'c-custom', title: 'Ship every milestone cleanly across engineering and design systems with zero regressions', order: 0, createdAt: '2026-08-31T00:00:00Z' },
      ]);
      await okr.saveKeyResults([
        { id: 'k1', objectiveId: 'o1', title: 'Done', targetValue: 10, currentValue: 10, unit: 'p', confidence: 'on_track', completionMode: 'manual', order: 0, createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-08-31T00:00:00Z' },
      ]);
      await pomo.saveTasks([
        { id: 't1', title: 'Anchor task', estimatedPomodoros: 1, completedPomodoros: 0, isCompleted: false, category: 'do', bucket: 'today', keyResultId: 'k1', createdAt: '2026-09-01T00:00:00Z', todos: [], comments: [] },
      ]);
    });
    await page.reload();
    await page.waitForLoadState('networkidle');

    for (const width of [1024, 901, 800, 600]) {
      await page.setViewportSize({ width, height: 800 });
      await page.waitForTimeout(200);
      const metrics = await page.evaluate(() => {
        const main = document.querySelector('.app-main') as HTMLElement | null;
        const header = document.querySelector('.area-cycle .today-panel-header') as HTMLElement | null;
        const meta = document.querySelector('.area-cycle .today-cycle-header-meta') as HTMLElement | null;
        const item = document.querySelector('.area-cycle .today-okr-item') as HTMLElement | null;
        const okrTitle = document.querySelector('.area-cycle .today-okr-title') as HTMLElement | null;
        return {
          mainSW: main?.scrollWidth ?? 0,
          mainCW: main?.clientWidth ?? 0,
          headerBottom: header?.getBoundingClientRect().bottom ?? 0,
          headerTop: header?.getBoundingClientRect().top ?? 0,
          metaRight: meta?.getBoundingClientRect().right ?? 0,
          headerRight: header?.getBoundingClientRect().right ?? 0,
          okrTitleOverflow: okrTitle ? window.getComputedStyle(okrTitle).textOverflow : '',
          okrTitleRight: okrTitle?.getBoundingClientRect().right ?? 0,
          itemRight: item?.getBoundingClientRect().right ?? 0,
        };
      });
      expect(metrics.mainSW).toBeLessThanOrEqual(metrics.mainCW + 1);
      expect(metrics.metaRight).toBeLessThanOrEqual(metrics.headerRight + 1);
      expect(metrics.headerBottom - metrics.headerTop).toBeLessThan(36); // stays on one line
      expect(metrics.okrTitleOverflow).toBe('ellipsis');
      expect(metrics.okrTitleRight).toBeLessThanOrEqual(metrics.itemRight + 1);
    }
  });

  test('deleted deep-link target falls back gracefully to Objectives default selection', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-09-12T12:00:00.000Z'));
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });

    await seedRichCycle(page, { day1: false });
    await page.reload();
    await page.waitForLoadState('networkidle');

    await page.evaluate(async () => {
      const nav = await import('/src/lib/navigation.ts');
      nav.requestObjectiveFocus('c-sep', 'deleted-objective-id');
    });

    await expect(page.locator('.obj-board')).toBeVisible();
    // Missing objective does not crash; defaults cleanly to worst-off KR
    await expect(page.locator('.obj-trajectory-title')).toHaveText('KR zero');
  });

  test('mid-week manual KR edit shows identical progress on Day plan and Progress -> Objectives', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-09-12T12:00:00.000Z'));
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });

    await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      await okr.saveCycles([
        { id: 'c-sep', name: 'September 2026', month: 8, year: 2026, isActive: true, createdAt: '2026-08-31T00:00:00Z' },
      ]);
      await okr.saveObjectives([
        { id: 'o1', cycleId: 'c-sep', title: 'Publish essays', order: 0, createdAt: '2026-08-31T00:00:00Z' },
      ]);
      await okr.saveKeyResults([
        {
          id: 'kr-m', objectiveId: 'o1', title: '4 essays', targetValue: 4, currentValue: 3,
          unit: 'essays', confidence: 'not_set', completionMode: 'manual', order: 0,
          createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-09-10T14:00:00Z',
        },
      ]);
      await okr.saveReviews([
        {
          id: 'rev-1', cycleId: 'c-sep', weekStartDate: '2026-08-31',
          entries: [{ keyResultId: 'kr-m', currentValue: 1, confidence: 'not_set', notes: '' }],
          completedAt: '2026-09-06T20:00:00Z', createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-09-06T20:00:00Z',
        },
      ]);
    });
    await page.reload();
    await page.waitForLoadState('networkidle');

    const cyclePanel = page.locator('.area-cycle');
    await expect(cyclePanel.locator('.today-panel-pct')).toHaveText('75%');
    await expect(cyclePanel.locator('.today-okr-pct').first()).toHaveText('75%');

    await cyclePanel.locator('.today-cycle-title-btn').click();
    await expect(page.locator('.obj-rollup-number')).toHaveText(/^75%/);
  });

  test('closed cycle on its closing day excludes post-close activity, keeps Pace 100% tick inside track, and empties krPaceMap', async ({ page }) => {
    // Sep 2026 closes Sun 2026-09-27, the last day of its span. Day plan shows the cycle that holds
    // today's week (RFC 0004), so Mon 09-28 already belongs to October and this is the last day it is September.
    await page.clock.setFixedTime(new Date('2026-09-27T12:00:00.000Z'));
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });

    await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const pomo = await import('/src/lib/pomodoro-storage.ts');
      await okr.saveCycles([
        { id: 'c-sep', name: 'September 2026', month: 8, year: 2026, isActive: true, createdAt: '2026-08-31T00:00:00Z' },
      ]);
      await okr.saveObjectives([
        { id: 'o1', cycleId: 'c-sep', title: 'Closed tasks objective', order: 0, createdAt: '2026-08-31T00:00:00Z' },
      ]);
      await okr.saveKeyResults([
        { id: 'kr-t', objectiveId: 'o1', title: '4 tasks', targetValue: 4, currentValue: 0, unit: 'tasks', confidence: 'not_set', completionMode: 'completed_tasks', order: 0, createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-08-31T00:00:00Z' },
        { id: 'kr-on', objectiveId: 'o1', title: 'Explicit on track', targetValue: 4, currentValue: 4, unit: 'tasks', confidence: 'on_track', completionMode: 'manual', order: 1, createdAt: '2026-08-31T00:00:00Z', updatedAt: '2026-08-31T00:00:00Z' },
      ]);
      await okr.saveReviews([]);
      await pomo.saveTasks([
        // Done before close (counts -> 1/4 = 25%) and after close (excluded)
        { id: 't-pre', title: 'Pre-close task', estimatedPomodoros: 1, completedPomodoros: 0, isCompleted: true, completedAt: '2026-09-20', category: 'do', bucket: 'backlog', keyResultId: 'kr-t', createdAt: '2026-09-01T00:00:00Z', todos: [], comments: [] },
        { id: 't-post', title: 'Post-close task', estimatedPomodoros: 1, completedPomodoros: 0, isCompleted: true, completedAt: '2026-09-29', category: 'do', bucket: 'backlog', keyResultId: 'kr-t', createdAt: '2026-09-01T00:00:00Z', todos: [], comments: [] },
        // Active competing tasks: explicit on_track (weight 2) must beat not_set (weight 1) because krPaceMap is empty on closed cycles!
        { id: 't-active-notset', title: 'Not set closed KR task', estimatedPomodoros: 2, completedPomodoros: 0, isCompleted: false, category: 'decide', bucket: 'backlog', keyResultId: 'kr-t', createdAt: '2026-09-01T01:00:00Z', todos: [], comments: [] },
        { id: 't-active-ontrack', title: 'On track KR task', estimatedPomodoros: 2, completedPomodoros: 0, isCompleted: false, category: 'decide', bucket: 'backlog', keyResultId: 'kr-on', createdAt: '2026-09-01T02:00:00Z', todos: [], comments: [] },
      ]);
      window.localStorage.removeItem('myokr_today_plan');
    });
    await page.reload();
    await page.waitForLoadState('networkidle');

    const cyclePanel = page.locator('.area-cycle');
    await expect(cyclePanel.locator('.today-okr-pace-meta')).toHaveText('Pace 100%');
    // kr-t = 25%, kr-on = 100% -> avg 63%
    await expect(cyclePanel.locator('.today-panel-pct')).toHaveText('63%');

    // 100% pace tick stays inside its track bounding box
    const trackBox = (await cyclePanel.locator('.today-okr-progress-track').first().boundingBox())!;
    const tickBox = (await cyclePanel.locator('.today-okr-pace-tick').first().boundingBox())!;
    expect(tickBox.x).toBeGreaterThanOrEqual(trackBox.x - 1);
    expect(tickBox.x + tickBox.width).toBeLessThanOrEqual(trackBox.x + trackBox.width + 1);

    // Closed cycle leaves krPaceMap empty, so on_track (2) beats not_set (1)
    await expect(page.locator('.today-now-title')).toHaveText('On track KR task');
  });

  test('honors same-day TodayPlan lock until Plan day -> Accept commits re-ranked pace order', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-09-12T12:00:00.000Z'));
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });

    await seedRichCycle(page, { day1: false });
    await page.evaluate(async () => {
      const pomo = await import('/src/lib/pomodoro-storage.ts');
      const tf = await import('/src/lib/today-focus.ts');
      tf.saveTodayPlan({
        date: pomo.getLocalDateString(),
        taskIds: ['t-on', 't-behind', 't-risk'],
        skippedIds: [],
      });
    });
    await page.reload();
    await page.waitForLoadState('networkidle');

    // Existing same-day plan stays locked despite Task Pace Risk scoring higher
    await expect(page.locator('.today-now-title')).toHaveText('Task On Pace');

    // Plan day modal shows fresh pace ranking; Accept commits it to Day plan
    await page.locator('.focus-plan-day-btn').click();
    const modal = page.locator('.planday-modal');
    await expect(modal.locator('.planday-card-title').nth(0)).toHaveText('Task Pace Risk');
    await modal.locator('.planday-accept-btn').click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.today-now-title')).toHaveText('Task Pace Risk');
  });
});
