import { test, expect, type Page } from '@playwright/test';

// RFC 0003 on the Day plan: the prompt slot's weekly review prompt (ahead of
// the drift nudge), the live Current cycle footer, and the One change line.
// December 2026 opens with the week of Mon Nov 30 (it holds Dec 1); on Monday
// Dec 14 "last week" is Dec 7–13, week 2 of 4. The key result also qualifies
// for a drift nudge (0 of 4 essays, Pace marker past 25%).

const MON_DEC_14 = new Date('2026-12-14T12:00:00.000Z');
const TUE_DEC_15 = new Date('2026-12-15T12:00:00.000Z');
const WED_DEC_16 = new Date('2026-12-16T12:00:00.000Z');
const AT = '2026-11-25T09:00:00.000Z';

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function review(weekStartDate: string, extra: Record<string, unknown> = {}) {
  return {
    id: `r-${weekStartDate}`, weekStartDate, weekEndDate: addDays(weekStartDate, 6), cycleId: 'c-dec',
    completedAt: `${addDays(weekStartDate, 7)}T09:00:00.000Z`, entries: [], prompts: [],
    pomodoroStats: { totalPomodoros: 0, totalFocusMinutes: 0, tasksCompleted: 0, pomodorosByKeyResult: {} },
    ...extra,
  };
}

function draft(weekStartDate: string) {
  const { completedAt: _done, ...rest } = review(weekStartDate);
  return rest;
}

const PLAN_WEEK = {
  id: 't-plan', title: 'Plan the week', estimatedPomodoros: 2, completedPomodoros: 0, isCompleted: false,
  category: 'do', bucket: 'today', createdAt: AT, todos: [], comments: [],
};

/** The week before last is reviewed, so last week alone is due. */
const ONLY_LAST_WEEK_DUE = [review('2026-11-30')];

type Seed = {
  reviews?: Array<Record<string, unknown>>;
  tasks?: Array<Record<string, unknown>>;
  krCreatedAt?: string;
};

async function seed(page: Page, s: Seed) {
  await page.evaluate(async ({ s, at }) => {
    const okr = await import('/src/lib/okr-storage.ts');
    const pomo = await import('/src/lib/pomodoro-storage.ts');
    const habit = await import('/src/lib/habit-storage.ts');
    await okr.saveCycles([
      { id: 'c-dec', name: 'December 2026', month: 11, year: 2026, isActive: true, createdAt: at },
    ] as never);
    await okr.saveObjectives([{ id: 'o-write', cycleId: 'c-dec', title: 'Write more', order: 0, createdAt: at }] as never);
    await okr.saveKeyResults([{
      id: 'kr-essays', objectiveId: 'o-write', title: 'Write four essays', targetValue: 4, currentValue: 0,
      unit: 'essays', confidence: 'not_set', completionMode: 'completed_tasks', order: 0,
      createdAt: s.krCreatedAt ?? at, updatedAt: at,
    }] as never);
    await okr.saveReviews((s.reviews ?? []) as never);
    await habit.saveHabits([]);
    await pomo.saveTasks((s.tasks ?? []) as never);
    await pomo.saveHistory([]);
    for (const key of ['myokr_today_plan', 'myokr_drift_nudge_dismissed', 'myokr_day_plan_prompt', 'myokr_review_nudge_state']) {
      window.localStorage.removeItem(key);
    }
  }, { s, at: AT });
}

async function open(page: Page, s: Seed, when = MON_DEC_14) {
  await page.clock.setFixedTime(when);
  await page.addInitScript(() => {
    window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
  });
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await seed(page, s);
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('.today-dashboard')).toBeVisible();
}

async function reloadAt(page: Page, when: Date) {
  await page.clock.setFixedTime(when);
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('.today-dashboard')).toBeVisible();
}

const reviewStrip = (page: Page) => page.locator('.review-nudge');
const driftStrip = (page: Page) => page.locator('.drift-nudge');
const footer = (page: Page) => page.locator('.today-review-callout');

test.use({ timezoneId: 'UTC' });

test.describe('RFC 0003 weekly review prompt on Day plan', () => {
  test('on Monday the review prompt takes the slot ahead of the drift nudge, and Start review opens last week', async ({ page }) => {
    await open(page, { reviews: ONLY_LAST_WEEK_DUE, tasks: [PLAN_WEEK] });
    await expect(reviewStrip(page).locator('.review-nudge-title')).toHaveText('Weekly review');
    await expect(reviewStrip(page).locator('.review-nudge-summary'))
      .toHaveText('Last week is ready to review. It takes a few minutes.');
    await expect(driftStrip(page)).toHaveCount(0);
    await expect(footer(page)).toHaveText('Last week is ready to review');

    await reviewStrip(page).getByRole('button', { name: 'Start review' }).click();

    await expect(page.locator('.plan-header-title')).toHaveText('Week of 7–13 Dec');
    await expect(page.locator('[aria-label="Review cycle and week"]')).toHaveText(/December cycle · week 2 of 4/);
  });

  test('Not this week confirms, closes the slot for the day, and silences the week', async ({ page }) => {
    await open(page, { reviews: ONLY_LAST_WEEK_DUE, tasks: [PLAN_WEEK] });
    await reviewStrip(page).getByRole('button', { name: 'Not this week' }).click();

    await expect(page.locator('.prompt-slot-confirm')).toHaveText('No review reminder this week.');
    await expect(page.locator('.today-live-region')).toHaveText('No review reminder this week.');
    await expect(reviewStrip(page)).toHaveCount(0);
    await expect(driftStrip(page)).toHaveCount(0);
    await expect(page.locator('.today-btn-start')).toBeFocused();
    // The footer is not a prompt: it keeps its quiet link.
    await expect(footer(page)).toHaveText('Last week is ready to review');

    await reloadAt(page, MON_DEC_14);
    await expect(reviewStrip(page)).toHaveCount(0);
    await expect(driftStrip(page)).toHaveCount(0);

    // Tomorrow the slot is open again; the review stays silent, so the drift nudge shows.
    await reloadAt(page, TUE_DEC_15);
    await expect(reviewStrip(page)).toHaveCount(0);
    await expect(driftStrip(page).locator('.drift-nudge-title')).toHaveText('Write four essays');
  });

  test('an ignored prompt shows on two days, then yields the slot to the drift nudge', async ({ page }) => {
    await open(page, { reviews: ONLY_LAST_WEEK_DUE, tasks: [PLAN_WEEK] });
    await expect(reviewStrip(page)).toBeVisible();
    await reloadAt(page, TUE_DEC_15);
    await expect(reviewStrip(page)).toBeVisible();
    await reloadAt(page, WED_DEC_16);
    await expect(reviewStrip(page)).toHaveCount(0);
    await expect(driftStrip(page)).toBeVisible();
  });

  test('days the app sits hidden in the tray do not count toward the two showings', async ({ page }) => {
    // The window is hidden while the flag is set (closing myOKR hides it to the tray).
    await page.addInitScript(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => (window.localStorage.getItem('test_window_hidden') === '1' ? 'hidden' : 'visible'),
      });
    });
    await open(page, { reviews: ONLY_LAST_WEEK_DUE, tasks: [PLAN_WEEK] });
    await page.evaluate(() => window.localStorage.setItem('test_window_hidden', '1'));
    await reloadAt(page, MON_DEC_14);
    await reloadAt(page, TUE_DEC_15);
    await page.evaluate(() => window.localStorage.removeItem('test_window_hidden'));
    // Wednesday is the first day anyone sees it after Monday: still the review prompt.
    await reloadAt(page, WED_DEC_16);
    await expect(reviewStrip(page)).toBeVisible();
    await expect(driftStrip(page)).toHaveCount(0);
  });

  test('when the week before last was missed too, it still asks for last week only', async ({ page }) => {
    await open(page, { reviews: [], tasks: [PLAN_WEEK] });
    await expect(reviewStrip(page).locator('.review-nudge-summary'))
      .toHaveText('Missed a few weeks? Start fresh with last week.');
    await expect(reviewStrip(page).getByRole('button', { name: 'Review last week' })).toBeVisible();
  });

  test('a draft of last week offers to finish it, in the prompt and the footer', async ({ page }) => {
    await open(page, { reviews: [review('2026-11-30'), draft('2026-12-07')], tasks: [PLAN_WEEK] });
    await expect(reviewStrip(page).locator('.review-nudge-summary'))
      .toHaveText('Your weekly review draft is ready to finish.');
    await expect(reviewStrip(page).getByRole('button', { name: 'Continue review' })).toBeVisible();
    await expect(footer(page)).toHaveText("Finish last week's review");
  });

  test('a draft started elsewhere while the prompt shows empties the slot for the day; tomorrow it offers to finish', async ({ page }) => {
    await open(page, { reviews: ONLY_LAST_WEEK_DUE, tasks: [PLAN_WEEK] });
    await expect(reviewStrip(page)).toBeVisible();

    await page.evaluate(async ({ reviews }) => {
      const okr = await import('/src/lib/okr-storage.ts');
      await okr.saveReviews(reviews as never);
      window.dispatchEvent(new CustomEvent('myokr-reviews-changed'));
    }, { reviews: [review('2026-11-30'), draft('2026-12-07')] });

    await expect(reviewStrip(page)).toHaveCount(0);
    await expect(driftStrip(page)).toHaveCount(0);
    await expect(footer(page)).toHaveText("Finish last week's review");

    await reloadAt(page, TUE_DEC_15);
    await expect(reviewStrip(page).getByRole('button', { name: 'Continue review' })).toBeVisible();
  });

  test("with last week reviewed, the footer says so and its One change shows under the slot until hidden", async ({ page }) => {
    const answered = review('2026-12-07', {
      prompts: [{ id: 'p1', type: 'one_change', text: 'One change for next week?', answer: 'Block 09:00 before opening Slack.' }],
    });
    await open(page, { reviews: [review('2026-11-30'), answered], tasks: [PLAN_WEEK] });
    await expect(reviewStrip(page)).toHaveCount(0);
    await expect(footer(page)).toHaveText('Last week reviewed');
    const line = page.locator('.today-one-change');
    await expect(line.locator('.today-one-change-text'))
      .toHaveText("This week's one change: Block 09:00 before opening Slack.");

    await line.getByRole('button', { name: "Hide this week's one change" }).click();
    await expect(line).toHaveCount(0);
    await reloadAt(page, TUE_DEC_15);
    await expect(page.locator('.today-one-change')).toHaveCount(0);
  });

  test('on the empty plan the review prompt and the One change line still show', async ({ page }) => {
    await open(page, { reviews: ONLY_LAST_WEEK_DUE, tasks: [] });
    await expect(page.locator('.today-nothing-queued')).toBeVisible();
    await expect(reviewStrip(page)).toBeVisible();

    const answered = review('2026-12-07', {
      prompts: [{ id: 'p1', type: 'one_change', text: 'One change for next week?', answer: 'Write before email.' }],
    });
    await open(page, { reviews: [review('2026-11-30'), answered], tasks: [] });
    await expect(page.locator('.today-one-change-text')).toHaveText("This week's one change: Write before email.");
  });

  test('a key result set up in the middle of last week makes nothing due yet', async ({ page }) => {
    await open(page, { reviews: [], tasks: [PLAN_WEEK], krCreatedAt: '2026-12-09T09:00:00.000Z' });
    await expect(reviewStrip(page)).toHaveCount(0);
    await expect(footer(page)).toHaveText('Weekly review');
  });
});
