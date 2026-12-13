import { test, expect, type Page } from '@playwright/test';

/**
 * Visual regression for the 1a UI redesign. Snapshots are deterministic:
 * `Date` is frozen so seed data + displayed dates don't drift, and the live
 * Pomodoro timer digits are masked. Baselines live in
 * `tests/visual-regression.spec.ts-snapshots/`. After a UI change, regenerate
 * BOTH platform baselines together with `npm run snapshots:regen` (darwin
 * locally + linux in a container) — CI reads the `*-linux.png` files, and a
 * darwin-only regen is how the task-detail baseline went stale on CI.
 *
 * This is deliberately a separate file from screenshots.spec.ts (which captures
 * the README assets) so the two concerns don't collide.
 */
const FROZEN_MS = Date.UTC(2026, 0, 15, 9, 0, 0); // 2026-01-15 09:00 UTC

test.describe('Visual regression (1a redesign)', () => {
  test.beforeEach(async ({ page }) => {
    // Freeze the clock so `new Date()` / `Date.now()` are stable across runs.
    await page.addInitScript((ms) => {
      const RealDate = Date;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Date = class extends RealDate {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        constructor(...args: any[]) { super(...(args.length ? args : [ms])); }
        static now() { return ms; }
      } as unknown as DateConstructor;
    }, FROZEN_MS);
    await page.addInitScript(() => {
      window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });
  });

  // [snapshot id, nav title]
  const screens: [string, string][] = [
    ['today', 'Day plan'],
    ['timer', 'Session'],
    ['tasks', 'Tasks'],
    ['analytics', 'Focus analytics'],
    ['okrs', 'Objectives'],
    ['habits', 'Habits'],
    ['review', 'Weekly review'],
    ['sync', 'Settings'],
    ['help', 'Help & tour'],
  ];

  for (const [id, label] of screens) {
    test(`${id} @1280`, async ({ page }) => {
      const btn = page.locator(`[title="${label}"]`).first();
      if (!await btn.isVisible()) {
        if (['Tasks', 'Objectives', 'Done'].includes(label)) {
          await page.locator('[title="Plan"]').first().click();
        } else if (['Focus analytics', 'Weekly review'].includes(label)) {
          await page.locator('[title="Progress"]').first().click();
        } else if (['Day plan', 'Session', 'Habits'].includes(label)) {
          await page.locator('[title="Focus"]').first().click();
        }
      }
      await btn.click();
      if (id === 'sync') {
        await page.locator('.settings-tabs .plan-tab', { hasText: 'Cloud sync' }).click();
      }
      await page.waitForTimeout(500);
      await expect(page).toHaveScreenshot(`${id}.png`, {
        fullPage: true,
        maxDiffPixelRatio: 0.05,
        mask: [page.locator('.timer-digits')],
      });
    });
  }

  // Running-session variant of the timer (ticket 02): stage + start a focus so
  // the Session tab's `live` badge shows. The ring + digits are masked — the
  // timer ticks in real time (setInterval), so the deterministic running markers
  // are the `live` badge and the Pause control, not the elapsed ring.
  test('timer (running) @1280', async ({ page }) => {
    // Create the task on the Tasks tab (Session TaskList is gone, ticket 03).
    await page.getByRole('button', { name: 'Plan', exact: true }).click();
    await page.locator('[title="Tasks"]').first().click();
    await page.waitForTimeout(300);
    await page.locator('.quick-add-input').fill('Running Baseline Task');
    await page.locator('form.quick-add-bar').press('Enter');
    // Re-plan the day so the new task joins the queue (the Session picker
    // is sourced from TodayPlan.taskIds, ticket 05). Plan day opens the
    // preview modal now — the replan only happens on Accept.
    await page.locator('[title="Day plan"]').first().click();
    await page.waitForTimeout(300);
    await page.locator('.focus-plan-day-btn').click();
    const planModal = page.locator('.planday-modal');
    await expect(planModal).toBeVisible();
    await expect(planModal.locator('.planday-card').first()).toBeVisible();
    await planModal.locator('.planday-accept-btn').click();
    await expect(planModal).toHaveCount(0);
    // Select it via the Session Active Task Card picker.
    await page.locator('[title="Session"]').first().click();
    await page.waitForTimeout(300);
    await page.locator('.active-task-card-change').click();
    await page.locator('.switcher-task:has-text("Running Baseline Task")').click();
    await page.locator('.timer-section button:has-text("Start")').click();
    await page.waitForTimeout(300);
    await expect(page).toHaveScreenshot('timer-running.png', {
      fullPage: true,
      maxDiffPixelRatio: 0.05,
      mask: [page.locator('.timer-digits'), page.locator('.timer-ring-svg')],
    });
  });

  // Habits tab with a seeded 2/3-completed set (ticket 03). The default 'habits'
  // capture above is the empty (0-habits) seed; this is the populated variant.
  test('habits (seeded 2/3) @1280', async ({ page }) => {
    await page.evaluate(async () => {
      const { saveHabits } = await import('/src/lib/habit-storage.ts');
      const { getLocalDateString } = await import('/src/lib/pomodoro-storage.ts');
      const today = getLocalDateString();
      const ts = '2026-01-01T00:00:00Z';
      await saveHabits([
        { id: 'h1', name: 'Read 20 pages', status: 'in_progress', ticks: [today], order: 0, createdAt: ts, updatedAt: ts },
        { id: 'h2', name: 'Morning workout', status: 'in_progress', ticks: [today], order: 1, createdAt: ts, updatedAt: ts },
        { id: 'h3', name: 'No screens after 22:00', status: 'want_to_form', ticks: [], order: 2, createdAt: ts, updatedAt: ts },
      ]);
    });
    await page.locator('[title="Habits"]').first().click();
    await page.waitForTimeout(300);
    await expect(page).toHaveScreenshot('habits-seeded.png', {
      fullPage: true,
      maxDiffPixelRatio: 0.05,
    });
  });

  // P4 flagship: the Task detail modal — header (title + cyan Start +
  // actions on one row), properties strip, POMODOROS bar, notes, and
  // sub-tasks tabs. Seeded rich data: 8/20 completed/estimated so the
  // POMODOROS bar renders 40% filled.
  test('task-detail @1280', async ({ page }) => {
    await page.evaluate(async () => {
      const storage = await import('/src/lib/pomodoro-storage.ts');
      const okr = await import('/src/lib/okr-storage.ts');
      await okr.saveCycles([{ id: 'c1', name: 'Jan 2026', month: 0, year: 2026, isActive: true, createdAt: '2026-01-01T00:00:00Z' }]);
      await okr.saveObjectives([{ id: 'o1', cycleId: 'c1', title: 'Pass CCA certification', order: 0, createdAt: '2026-01-01T00:00:00Z' }]);
      await okr.saveKeyResults([{ id: 'k1', objectiveId: 'o1', title: 'Pass CCA certification', targetValue: 30, currentValue: 11, unit: 'pomodoros', confidence: 'on_track', completionMode: 'focus_pomodoros', order: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-12T00:00:00Z' }]);
      await storage.saveTasks([{
        id: 'td1', title: '[CCA] Exam', category: 'decide', bucket: 'today', dueDate: '2026-01-31',
        keyResultId: 'k1', estimatedPomodoros: 20, completedPomodoros: 8,
        isCompleted: false, createdAt: '2026-01-05T10:00:00Z',
        description: '1. Read the [CCA study guide](https://example.com/guide)\n2. Practice exams\n3. Review weak areas',
        todos: [
          { id: 's1', text: 'Read study guide', completed: true, createdAt: '2026-01-05T10:00:00Z' },
          { id: 's2', text: 'Practice exam 1', completed: true, createdAt: '2026-01-06T10:00:00Z' },
          { id: 's3', text: 'Review weak areas', completed: false, createdAt: '2026-01-07T10:00:00Z' },
          { id: 's4', text: 'Final mock exam', completed: false, createdAt: '2026-01-08T10:00:00Z' },
        ],
        comments: [],
      }]);
    });

    await page.locator('[title="Plan"]').first().click();
    await page.waitForTimeout(300);
    await page.locator('.board-task-card .card-title').first().click();
    await expect(page.locator('.task-detail-panel')).toBeVisible();
    // Let the lazy-loaded Markdown notes settle before snapping.
    await expect(page.locator('.notes-content-view')).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.locator('.task-detail-panel')).toHaveScreenshot('task-detail.png', {
      maxDiffPixelRatio: 0.05,
    });
  });

  // P5 flagship: the Done tab — completed tasks grouped by day with a Reopen
  // action. Seeded completed tasks land in TODAY / YESTERDAY groups.
  test('done @1280', async ({ page }) => {
    await page.evaluate(async () => {
      const storage = await import('/src/lib/pomodoro-storage.ts');
      await storage.saveTasks([
        { id: 'd1', title: 'Ship redesign', estimatedPomodoros: 3, completedPomodoros: 3, isCompleted: true, completedAt: '2026-01-15T10:00:00Z', createdAt: '2026-01-10T10:00:00Z' },
        { id: 'd2', title: 'Write release notes', estimatedPomodoros: 2, completedPomodoros: 2, isCompleted: true, completedAt: '2026-01-14T10:00:00Z', createdAt: '2026-01-09T10:00:00Z' },
      ]);
    });
    await page.locator('[title="Plan"]').first().click();
    await page.waitForTimeout(300);
    await page.locator('[title="Done"]').first().click();
    await page.waitForTimeout(500);
    await expect(page).toHaveScreenshot('done.png', {
      fullPage: true,
      maxDiffPixelRatio: 0.05,
      mask: [page.locator('.timer-digits')],
    });
  });

  test('collapsed icon-rail @1024', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 720 });
    await page.locator('[title="Focus"]').first().click();
    await page.waitForTimeout(500);
    await expect(page).toHaveScreenshot('rail-1024.png', {
      fullPage: true,
      maxDiffPixelRatio: 0.03,
      mask: [page.locator('.timer-digits')],
    });
  });
});

/**
 * RFC 0004's Day plan surfaces: First-Win setup, the empty plan's card, the Current
 * cycle card of a month with no goals, the cold-start strip and the first-progress
 * line, each at the three widths where Day plan re-stacks. The default seed is an
 * existing user with a full plan, so each scene seeds its own data. The first load shows
 * Help, so the mock's own data never meets Day plan and the device-local state it writes;
 * the seeded reload is the page that is photographed.
 */
test.describe('Visual regression (RFC 0004 Day plan surfaces)', () => {
  const AT = '2026-01-01T00:00:00.000Z';
  const FRESH_STATE = { v: 1, setupDone: false, handledOn: null, coldStart: null, zeroSeen: null, firstMove: null };

  interface Scene {
    cycles?: unknown[];
    objectives?: unknown[];
    keyResults?: unknown[];
    tasks?: unknown[];
    habits?: unknown[];
  }

  const JAN = { id: 'c-jan', name: 'January 2026', month: 0, year: 2026, isActive: true, createdAt: AT };
  const DEC = { id: 'c-dec', name: 'December 2025', month: 11, year: 2025, isActive: false, createdAt: '2025-12-01T00:00:00.000Z' };
  const goal = (id: string, cycleId: string, title: string, order = 0) => ({ id, cycleId, title, order, createdAt: AT });
  const kr = (id: string, objectiveId: string, title: string, mode: string, unit: string, target: number, extra: Record<string, unknown> = {}) => ({
    id, objectiveId, title, targetValue: target, currentValue: 0, unit, confidence: 'not_set', completionMode: mode,
    order: 0, createdAt: AT, updatedAt: AT, ...extra,
  });
  const task = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
    id, title, estimatedPomodoros: 2, completedPomodoros: 0, isCompleted: false, category: 'do', bucket: 'today',
    createdAt: AT, todos: [], comments: [], ...extra,
  });

  async function open(page: Page, width: number, scene: Scene, firstWin: 'fresh' | 'mock') {
    await page.setViewportSize({ width, height: 800 });
    await page.addInitScript((ms) => {
      const RealDate = Date;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Date = class extends RealDate {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        constructor(...args: any[]) { super(...(args.length ? args : [ms])); }
        static now() { return ms; }
      } as unknown as DateConstructor;
    }, FROZEN_MS);
    await page.addInitScript((state) => {
      if (window.sessionStorage.getItem('visual-open') !== null) return; // a reload of this page
      window.sessionStorage.setItem('visual-open', '1');
      window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
      window.localStorage.setItem('myokr_active_section', 'help');
      if (state) window.localStorage.setItem('myokr_first_win_state', JSON.stringify(state));
      else window.localStorage.removeItem('myokr_first_win_state'); // the mock writes its default at load
    }, firstWin === 'fresh' ? FRESH_STATE : null);
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });
    await page.evaluate(async (data) => {
      const okr = await import('/src/lib/okr-storage.ts');
      const pomo = await import('/src/lib/pomodoro-storage.ts');
      const habit = await import('/src/lib/habit-storage.ts');
      await okr.saveCycles((data.cycles ?? []) as never);
      await okr.saveObjectives((data.objectives ?? []) as never);
      await okr.saveKeyResults((data.keyResults ?? []) as never);
      await okr.saveReviews([]);
      await habit.saveHabits((data.habits ?? []) as never);
      await pomo.saveTasks((data.tasks ?? []) as never);
      await pomo.saveHistory([]);
      for (const key of ['myokr_today_plan', 'myokr_drift_nudge_dismissed', 'myokr_day_plan_prompt', 'myokr_review_nudge_state']) {
        window.localStorage.removeItem(key);
      }
      window.localStorage.setItem('myokr_active_section', 'day-plan');
    }, scene);
    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(page.locator('.today-dashboard')).toBeVisible();
    await page.waitForTimeout(500);
  }

  // Tighter than the older scenes (5%), which let a whole prompt strip appearing or going (3% of the pixels) pass,
  // yet loose enough for antialiasing differences between the machine that rendered a baseline and the one that checks it.
  const TOLERANCE = 0.01;
  const shot = (page: Page, name: string) => expect(page).toHaveScreenshot(name, {
    fullPage: true,
    maxDiffPixelRatio: TOLERANCE,
    mask: [page.locator('.timer-digits')],
  });

  for (const width of [1280, 1024, 860]) {
    test(`first-win setup, step 1 @${width}`, async ({ page }) => {
      await open(page, width, {}, 'fresh');
      await expect(page.locator('.first-win')).toBeVisible();
      await shot(page, `first-win-${width}.png`);
    });

    test(`empty plan @${width}`, async ({ page }) => {
      await open(page, width, {
        cycles: [JAN],
        objectives: [goal('o1', 'c-jan', 'Ship the v2 retention loop')],
        // Set up on Jan 14, so no weekly review is due yet and the slot is empty.
        keyResults: [kr('k1', 'o1', 'Finish 20 focus pomodoros', 'focus_pomodoros', 'pomodoros', 20, { createdAt: '2026-01-14T10:00:00.000Z' })],
      }, 'mock');
      await expect(page.getByText('Nothing queued for today.')).toBeVisible();
      await shot(page, `empty-plan-${width}.png`);
    });

    test(`new month with no goals @${width}`, async ({ page }) => {
      await open(page, width, {
        cycles: [DEC],
        objectives: [goal('o-dec1', 'c-dec', 'Ship the v2 retention loop'), goal('o-dec2', 'c-dec', 'Get fit', 1)],
        keyResults: [
          kr('k-dec1', 'o-dec1', 'Finish 20 focus pomodoros', 'focus_pomodoros', 'pomodoros', 20),
          kr('k-dec2', 'o-dec2', 'Run 12 times', 'manual', 'runs', 12),
        ],
        tasks: [task('t1', 'Write the launch notes'), task('t2', 'Review the open pull requests')],
      }, 'mock');
      // The Current cycle card is the surface under test; below the fold when the layout is one column.
      const card = page.locator('.area-cycle');
      await expect(card.getByText('January has no goals yet.')).toBeVisible();
      await card.scrollIntoViewIfNeeded();
      await expect(card).toHaveScreenshot(`new-month-${width}.png`, { maxDiffPixelRatio: TOLERANCE });
    });

    test(`cold-start prompt @${width}`, async ({ page }) => {
      // The key result was set up on Jan 14: its seven days run Jan 14 to 20, and Jan 15 is day 2.
      await open(page, width, {
        cycles: [JAN],
        objectives: [goal('o1', 'c-jan', 'Ship the v2 retention loop')],
        keyResults: [kr('k1', 'o1', 'Finish 20 focus pomodoros', 'focus_pomodoros', 'pomodoros', 20, { createdAt: '2026-01-14T10:00:00.000Z' })],
        tasks: [task('t1', 'Write the launch notes')],
      }, 'fresh');
      await expect(page.locator('.drift-nudge[data-prompt="cold-start"]')).toBeVisible();
      await shot(page, `cold-start-${width}.png`);
    });
  }

  for (const width of [1280, 1024, 860]) {
    test(`first-win setup, step 2 @${width}`, async ({ page }) => {
      await open(page, width, {}, 'fresh');
      await page.getByPlaceholder('e.g. Ship the v2 retention loop').fill('Ship the v2 retention loop');
      await page.getByPlaceholder('e.g. Finish 20 focus pomodoros').fill('Finish 20 focus pomodoros');
      await page.getByRole('button', { name: 'Next: add first action' }).click();
      await expect(page.locator('.first-win-step')).toContainText('Step 2 of 2');
      await shot(page, `first-win-step2-${width}.png`);
    });

    test(`first-progress line @${width}`, async ({ page }) => {
      await open(page, width, {
        cycles: [JAN],
        objectives: [goal('o1', 'c-jan', 'Ship the v2 retention loop')],
        keyResults: [kr('k1', 'o1', 'Finish 20 focus pomodoros', 'focus_pomodoros', 'pomodoros', 20, { createdAt: '2026-01-14T10:00:00.000Z' })],
        tasks: [task('t1', 'Write the launch notes', { keyResultId: 'k1' })],
      }, 'fresh');
      // The key result is seen at zero first (its linked task is already in today's plan, so no prompt shows);
      // the first pomodoro then lands (a real one cannot finish under a frozen clock).
      await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('myokr_first_win_state') ?? 'null')?.zeroSeen)).not.toBeNull();
      await page.evaluate(async () => {
        await (await import('/src/lib/pomodoro-storage.ts')).saveHistory([{
          date: '2026-01-15', completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0,
          sessions: [{ startedAt: '2026-01-15T08:00:00.000Z', endedAt: '2026-01-15T08:25:00.000Z', type: 'focus', taskId: 't1', completed: true }],
        }] as never);
        window.dispatchEvent(new CustomEvent('myokr-data-synced'));
      });
      await expect(page.locator('.today-first-move')).toBeVisible();
      await shot(page, `first-progress-${width}.png`);
    });
  }
});
