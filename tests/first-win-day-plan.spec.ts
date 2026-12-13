import { test, expect, type Page } from '@playwright/test';

// RFC 0004 on the Day plan: First-Win setup for a brand-new user, the Current
// cycle card when a month has no goals (Copy, Set a goal), the cycle that holds
// today's week, and the empty plan's card. June 2026 opens Monday Jun 1.

const JUN_3 = new Date('2026-06-03T12:00:00.000Z'); // Wednesday
const AT = '2026-06-01T10:00:00.000Z';
const FRESH_STATE = { v: 1, setupDone: false, handledOn: null, coldStart: null, zeroSeen: null, firstMove: null };

type Loose = Record<string, any>;

interface Seed {
  cycles?: Loose[];
  objectives?: Loose[];
  krs?: Loose[];
  tasks?: Loose[];
  habits?: Loose[];
}

const JUNE = { id: 'c-jun', name: 'June 2026', month: 5, year: 2026, isActive: true, createdAt: AT };
const MAY = { id: 'c-may', name: 'May 2026', month: 4, year: 2026, isActive: false, createdAt: '2026-05-01T00:00:00.000Z' };
const goal = (id: string, cycleId: string, title = id) => ({ id, cycleId, title, order: 0, createdAt: AT });
const kr = (id: string, objectiveId: string, mode: string, extra: Loose = {}) => ({
  id, objectiveId, title: `KR ${id}`, targetValue: 20, currentValue: 0, unit: 'pomodoros', confidence: 'not_set',
  completionMode: mode, order: 0, createdAt: AT, updatedAt: AT, ...extra,
});
const openTask = (id: string, extra: Loose = {}) => ({
  id, title: id, estimatedPomodoros: 1, completedPomodoros: 0, isCompleted: false, category: 'do', bucket: 'today',
  createdAt: AT, todos: [], comments: [], ...extra,
});

let opens = 0;

/**
 * Seed, then open Day plan at `when`. `firstWin: 'mock'` keeps the mock's "existing user"
 * state. The first load shows Help, so the mock's own data never meets Day plan and the
 * device-local state it writes; each call resets that state once.
 */
async function open(page: Page, seed: Seed = {}, opts: { when?: Date; firstWin?: 'fresh' | 'mock' } = {}) {
  await page.clock.setFixedTime(opts.when ?? JUN_3);
  await page.addInitScript(({ state, token }) => {
    if (window.sessionStorage.getItem(token) !== null) return; // a reload of this call's page
    window.sessionStorage.setItem(token, '1');
    window.localStorage.setItem('myokr_active_section', 'help');
    if (state) window.localStorage.setItem('myokr_first_win_state', JSON.stringify(state));
    else window.localStorage.removeItem('myokr_first_win_state'); // the mock writes its default at load
  }, { state: (opts.firstWin ?? 'fresh') === 'fresh' ? FRESH_STATE : null, token: `open-${++opens}` });
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });
  await page.evaluate(async (s) => {
    const okr = await import('/src/lib/okr-storage.ts');
    const pomo = await import('/src/lib/pomodoro-storage.ts');
    const habit = await import('/src/lib/habit-storage.ts');
    await okr.saveCycles((s.cycles ?? []) as never);
    await okr.saveObjectives((s.objectives ?? []) as never);
    await okr.saveKeyResults((s.krs ?? []) as never);
    await okr.saveReviews([]);
    await habit.saveHabits((s.habits ?? []) as never);
    await pomo.saveTasks((s.tasks ?? []) as never);
    await pomo.saveHistory([]);
    for (const key of ['myokr_today_plan', 'myokr_drift_nudge_dismissed', 'myokr_day_plan_prompt', 'myokr_review_nudge_state']) {
      window.localStorage.removeItem(key);
    }
    window.localStorage.setItem('myokr_active_section', 'day-plan');
  }, seed);
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });
}

async function docNow(page: Page): Promise<Loose> {
  return page.evaluate(async () => JSON.parse(JSON.stringify(await (window as any).__getAutomergeDoc())));
}

/** Disk writes fail from now on (the mock filesystem lives in localStorage); the live doc keeps working. */
async function failDiskWrites(page: Page) {
  await page.evaluate(() => {
    const real = Storage.prototype.setItem;
    Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
      if (key.startsWith('mock_fs_')) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      return real.call(this, key, value);
    };
  });
}

const setup = (page: Page) => page.locator('.first-win');
const objectiveInput = (page: Page) => page.getByPlaceholder('e.g. Ship the v2 retention loop');
const krInput = (page: Page) => page.getByPlaceholder('e.g. Finish 20 focus pomodoros');
const next = (page: Page) => page.getByRole('button', { name: 'Next: add first action' });

async function fillGoal(page: Page, objective = 'Ship the v2 retention loop', keyResult = 'Finish 20 focus pomodoros') {
  await objectiveInput(page).fill(objective);
  await krInput(page).fill(keyResult);
}

async function pickMode(page: Page, label: string) {
  await setup(page).locator('[aria-label="Key result type"]').click();
  await page.locator('.sel-panel .sel-row', { hasText: label }).click();
}

// The host's timezone must not decide which day the pinned clock lands on.
test.use({ timezoneId: 'UTC' });

test.describe('First-Win setup for a brand-new user', () => {
  test('opens by itself and the panels stay: Today, Habits and the Current cycle card', async ({ page }) => {
    await open(page);
    await expect(setup(page)).toBeVisible();
    await expect(setup(page).getByRole('heading', { name: 'Start this month with one measurable goal' })).toBeVisible();
    await expect(setup(page).getByText('Step 1 of 2: Objective & key result')).toBeVisible();
    await expect(page.locator('.area-plan')).toBeVisible();
    await expect(page.locator('.area-habits')).toBeVisible();
    // The card shows its text only while setup is open: one ask at a time.
    const cycle = page.locator('.area-cycle');
    await expect(cycle.getByText('June has no goals yet.')).toBeVisible();
    await expect(cycle.getByRole('button', { name: 'Set a goal' })).toHaveCount(0);
    await expect(objectiveInput(page)).toBeFocused();
  });

  test('step 1 defaults to a key result that tracks itself and needs names before Next', async ({ page }) => {
    await open(page);
    await expect(next(page)).toBeDisabled();
    await expect(setup(page).locator('[aria-label="Key result type"]')).toContainText('Pomodoros');
    await expect(setup(page).locator('.kr-value-badge').last()).toHaveText('20');
    await objectiveInput(page).fill('Ship the v2 retention loop');
    await expect(next(page)).toBeDisabled();
    await krInput(page).fill('Finish 20 focus pomodoros');
    await expect(next(page)).toBeEnabled();
  });

  test('Next writes the cycle, the objective and the key result in one go, then asks for one first step', async ({ page }) => {
    await open(page);
    await fillGoal(page);
    await next(page).click();

    await expect(setup(page).getByText('Step 2 of 2: One first step for Finish 20 focus pomodoros')).toBeVisible();
    await expect(page.getByPlaceholder('First step for Finish 20 focus pomodoros')).toBeFocused();
    await expect(page.locator('.today-live-region')).toContainText('Goal saved. Step 2 of 2');

    const doc = await docNow(page);
    expect(doc.cycles).toHaveLength(1);
    expect(doc.cycles[0]).toMatchObject({ month: 5, year: 2026, name: 'June 2026' });
    expect(doc.objectives).toHaveLength(1);
    expect(doc.objectives[0]).toMatchObject({ title: 'Ship the v2 retention loop', cycleId: doc.cycles[0].id, order: 0 });
    expect(doc.keyResults).toHaveLength(1);
    expect(doc.keyResults[0]).toMatchObject({
      title: 'Finish 20 focus pomodoros', completionMode: 'focus_pomodoros', targetValue: 20, currentValue: 0,
      unit: 'pomodoros', objectiveId: doc.objectives[0].id,
    });
    // The goal is saved before the second step: closing the app here loses nothing.
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('myokr_first_win_state') ?? '{}').setupDone)).toBe(true);
  });

  test('Save for later stores a linked task for today and closes the setup', async ({ page }) => {
    await open(page);
    await fillGoal(page);
    await next(page).click();
    await page.getByPlaceholder('First step for Finish 20 focus pomodoros').fill('Outline the retention loop');
    await page.getByRole('button', { name: 'Save for later' }).click();

    await expect(setup(page)).toHaveCount(0);
    await expect(page.locator('.today-now-title')).toHaveText('Outline the retention loop');
    await expect(page.locator('.today-btn-start')).toBeFocused(); // not the page body
    await expect(page.locator('.today-live-region')).toContainText('Added "Outline the retention loop" to today.');
    const doc = await docNow(page);
    expect(doc.tasks).toHaveLength(1);
    expect(doc.tasks[0]).toMatchObject({
      title: 'Outline the retention loop', estimatedPomodoros: 1, category: 'do', bucket: 'today',
      keyResultId: doc.keyResults[0].id,
    });
    // The cycle card now lists the goal instead of the empty message.
    await expect(page.locator('.area-cycle .today-okr-item')).toHaveCount(1);
  });

  test('Start focus stores the task, makes it NOW and opens Session on it', async ({ page }) => {
    await open(page);
    await fillGoal(page);
    await next(page).click();
    await page.getByPlaceholder('First step for Finish 20 focus pomodoros').fill('Outline the retention loop');
    await page.getByRole('button', { name: 'Start focus' }).click();

    await expect.poll(() => page.evaluate(() => localStorage.getItem('myokr_active_section'))).toBe('session');
    const doc = await docNow(page);
    expect(doc.tasks.map((t: Loose) => t.title)).toEqual(['Outline the retention loop']);
    const plan = await page.evaluate(() => JSON.parse(localStorage.getItem('myokr_today_plan') ?? '{}'));
    expect(plan.taskIds[0]).toBe(doc.tasks[0].id);
  });

  test('adjusting the target in its popover does not submit step 1', async ({ page }) => {
    await open(page);
    await fillGoal(page);
    await setup(page).getByRole('button', { name: 'Adjust target value' }).click();
    await page.locator('.kr-counter-btn', { hasText: '+' }).click();
    await page.locator('.kr-popover-confirm').click();

    // Still step 1, nothing written yet, and the new target is what Next saves.
    await expect(setup(page).locator('.first-win-step')).toContainText('Step 1 of 2');
    await expect(setup(page).getByRole('button', { name: 'Adjust target value' })).toHaveText('21');
    expect((await docNow(page)).keyResults ?? []).toHaveLength(0);
    await next(page).click();
    await expect(setup(page).locator('.first-win-step')).toContainText('Step 2 of 2');
    expect((await docNow(page)).keyResults[0].targetValue).toBe(21);
  });

  test('a habit goal creates the habit in step 1, links it, and ends there', async ({ page }) => {
    await open(page);
    await fillGoal(page, 'Be calmer', 'Meditate 10 days');
    await pickMode(page, 'Habit Ticks');
    // The habit's name follows the key result's title until edited.
    await expect(page.getByLabel('Habit')).toHaveValue('Meditate 10 days');
    await expect(page.getByText('Step 1 of 2')).toHaveCount(0);
    await page.getByRole('button', { name: 'Create goal' }).click();

    await expect(setup(page)).toHaveCount(0);
    const doc = await docNow(page);
    expect(doc.habits).toHaveLength(1);
    expect(doc.habits[0]).toMatchObject({ name: 'Meditate 10 days', status: 'want_to_form', ticks: [] });
    expect(doc.keyResults[0]).toMatchObject({ completionMode: 'habit', habitId: doc.habits[0].id, unit: 'ticks' });
    // Its row in the Habits panel is where the first tick happens.
    const row = page.locator(`.today-habit-item[data-habit-id="${doc.habits[0].id}"]`);
    await expect(row).toHaveClass(/drift-highlight/);
    await expect(row).toBeFocused();
    expect(doc.tasks).toHaveLength(0);
  });

  test('a manual key result keeps the current value that was set', async ({ page }) => {
    await open(page);
    await fillGoal(page, 'Read more', 'Read 12 books');
    await pickMode(page, 'Manual');
    await setup(page).getByRole('button', { name: 'Adjust current value' }).click();
    const plus = page.locator('.kr-counter-btn', { hasText: '+' });
    await plus.click();
    await plus.click();
    await plus.click();
    await page.locator('.kr-popover-confirm').click();
    await page.getByRole('button', { name: 'Create goal' }).click();

    await expect(setup(page)).toHaveCount(0);
    expect((await docNow(page)).keyResults[0]).toMatchObject({ completionMode: 'manual', currentValue: 3 });
  });

  test('a failed disk write still leaves the goal in the doc: step 2 opens and nothing is added twice', async ({ page }) => {
    await open(page);
    await fillGoal(page);
    await failDiskWrites(page);
    await next(page).click();

    await expect(setup(page).locator('.first-win-step')).toContainText('Step 2 of 2');
    const doc = await docNow(page);
    expect(doc.cycles).toHaveLength(1);
    expect(doc.objectives).toHaveLength(1);
    expect(doc.keyResults).toHaveLength(1);
  });

  test('a manual key result has no second step either', async ({ page }) => {
    await open(page);
    await fillGoal(page, 'Read more', 'Read 12 books');
    await pickMode(page, 'Manual');
    await page.getByRole('button', { name: 'Create goal' }).click();
    await expect(setup(page)).toHaveCount(0);
    expect((await docNow(page)).keyResults[0].completionMode).toBe('manual');
  });

  test('Skip closes it at once and it does not open by itself again; Set a goal still does', async ({ page }) => {
    await open(page);
    await setup(page).getByRole('button', { name: 'Skip' }).click();
    await expect(setup(page)).toHaveCount(0);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('myokr_first_win_state') ?? '{}').setupDone)).toBe(true);

    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });
    await expect(setup(page)).toHaveCount(0);

    await page.locator('.area-cycle').getByRole('button', { name: 'Set a goal' }).click();
    await expect(setup(page)).toBeVisible();
    await expect(setup(page).getByRole('button', { name: 'Cancel' })).toBeVisible(); // the user opened it
  });

  test('Skip never waits on a save: a stuck queue does not hold it open', async ({ page }) => {
    await open(page);
    await page.evaluate(() => (window as any).__getQueueInfoForTesting().setIsUpdating(true));
    await setup(page).getByRole('button', { name: 'Skip' }).click();
    await expect(setup(page)).toHaveCount(0, { timeout: 1000 });
    await page.evaluate(() => (window as any).__getQueueInfoForTesting().setIsUpdating(false));
  });

  test('Skip stays available while the goal save is stuck, and the goal still lands', async ({ page }) => {
    await open(page);
    await fillGoal(page);
    await page.evaluate(() => (window as any).__getQueueInfoForTesting().setIsUpdating(true));
    await next(page).click(); // the write waits behind the stuck queue
    await expect(next(page)).toBeDisabled();

    const skip = setup(page).getByRole('button', { name: 'Skip' });
    await expect(skip).toBeEnabled({ timeout: 1500 });
    await skip.click();
    await expect(setup(page)).toHaveCount(0, { timeout: 1500 });

    await page.evaluate(() => (window as any).__getQueueInfoForTesting().setIsUpdating(false));
    // The write finishes in the background: the goal is saved and the card lists it.
    await expect.poll(async () => (await docNow(page)).objectives?.length).toBe(1);
    await expect(page.locator('.area-cycle .today-okr-item')).toHaveCount(1);
  });

  test('Skip while the first task is being saved does not open Session afterwards', async ({ page }) => {
    await open(page);
    await fillGoal(page);
    await next(page).click();
    await page.getByPlaceholder('First step for Finish 20 focus pomodoros').fill('Outline it');
    await page.evaluate(() => (window as any).__getQueueInfoForTesting().setIsUpdating(true));
    await setup(page).getByRole('button', { name: 'Start focus' }).click(); // the write waits

    const skip = setup(page).getByRole('button', { name: 'Skip' });
    await expect(skip).toBeEnabled({ timeout: 1500 });
    await skip.click();
    await expect(setup(page)).toHaveCount(0, { timeout: 1500 });

    await page.evaluate(() => (window as any).__getQueueInfoForTesting().setIsUpdating(false));
    await expect.poll(async () => (await docNow(page)).tasks?.length).toBe(1);
    // The user left the card: the saved task waits in the plan, Day plan stays on screen.
    expect(await page.evaluate(() => localStorage.getItem('myokr_active_section'))).toBe('day-plan');
    await expect(page.locator('.today-now-title')).toHaveText('Outline it');
  });

  test('a double click on Next writes the goal once', async ({ page }) => {
    await open(page);
    await fillGoal(page);
    await next(page).dblclick();
    await expect(setup(page).getByText('Step 2 of 2')).toBeVisible();
    const doc = await docNow(page);
    expect(doc.objectives).toHaveLength(1);
    expect(doc.keyResults).toHaveLength(1);
    expect(doc.cycles).toHaveLength(1);
  });

  test('it never opens for a user who has goals, or only tasks', async ({ page }) => {
    await open(page, { cycles: [JUNE], objectives: [goal('o-1', 'c-jun')], krs: [kr('kr-1', 'o-1', 'manual')], tasks: [] });
    await expect(setup(page)).toHaveCount(0);
    await open(page, { tasks: [openTask('t-1')] }); // a timer-only user
    await expect(setup(page)).toHaveCount(0);
  });

  test('Set a goal on a plan that has tasks covers the NOW card until it is cancelled', async ({ page }) => {
    await open(page, {
      cycles: [JUNE], objectives: [goal('o-1', 'c-jun')], krs: [kr('kr-1', 'o-1', 'manual')],
      tasks: [openTask('t-now', { title: 'Write the plan' })],
    });
    await expect(page.locator('.today-now-title')).toHaveText('Write the plan');
    // The month has goals, so the card is not offered: open it by hand from an empty month instead.
    await open(page, { cycles: [JUNE], tasks: [openTask('t-now', { title: 'Write the plan' })] });
    await page.locator('.area-cycle').getByRole('button', { name: 'Set a goal' }).click();
    await expect(setup(page)).toBeVisible();
    await expect(page.locator('.today-now-title')).toHaveCount(0);
    await setup(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('.today-now-title')).toHaveText('Write the plan');
  });

  test('while a session is running, step 2 offers only Save for later', async ({ page }) => {
    await open(page, { cycles: [JUNE], tasks: [openTask('t-now', { title: 'Write the plan' })] });
    await page.locator('.today-btn-start').click(); // Session opens on the NOW task
    await page.locator('.timer-section button:has-text("Start")').click();
    await expect(page.locator('.timer-section button:has-text("Pause")')).toBeVisible();
    await page.locator('[title="Day plan"]').first().click();

    await page.locator('.area-cycle').getByRole('button', { name: 'Set a goal' }).click();
    await fillGoal(page);
    await next(page).click();
    await expect(page.getByPlaceholder('First step for Finish 20 focus pomodoros')).toBeVisible();

    // Start focus would credit the pomodoro in progress to the new task.
    await expect(setup(page).getByRole('button', { name: 'Start focus' })).toHaveCount(0);
    await page.getByPlaceholder('First step for Finish 20 focus pomodoros').fill('Outline it');
    await setup(page).getByRole('button', { name: 'Save for later' }).click();
    await expect(setup(page)).toHaveCount(0);
    // It joins the end of Up next: the running session keeps NOW.
    await expect(page.locator('.today-now-title')).toHaveText('Write the plan');
    await expect(page.locator('.today-upnext-title').last()).toHaveText('Outline it');
  });

  test('at 860px Set a goal brings the setup into view and focuses it', async ({ page }) => {
    await page.setViewportSize({ width: 860, height: 640 });
    await open(page, { cycles: [JUNE], tasks: [openTask('t-now', { title: 'Write the plan' })] });
    const button = page.locator('.area-cycle').getByRole('button', { name: 'Set a goal' });
    await button.scrollIntoViewIfNeeded();
    await button.click();
    await expect(setup(page)).toBeInViewport();
    await expect(objectiveInput(page)).toBeFocused();
  });

  test('closing the first-launch tour moves focus into the setup', async ({ page }) => {
    await page.clock.setFixedTime(JUN_3);
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });
    await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const pomo = await import('/src/lib/pomodoro-storage.ts');
      await okr.saveCycles([]); await okr.saveObjectives([]); await okr.saveKeyResults([]);
      await pomo.saveTasks([]);
      localStorage.setItem('myokr_first_win_state', JSON.stringify({ v: 1, setupDone: false, handledOn: null, coldStart: null, zeroSeen: null, firstMove: null }));
      await (window as any).__updateAutomergeDoc('first launch', (d: any) => { d.walkthroughState = 'not_seen'; });
      await (window as any).__flushAutomergeQueue(2000);
    });
    await page.reload();
    await page.waitForLoadState('networkidle');
    const overlay = page.locator('.walkthrough-overlay');
    await expect(overlay).toBeVisible();
    await page.locator('.walkthrough-btn-start').click();
    await expect(overlay).toHaveCount(0);
    await expect(objectiveInput(page)).toBeFocused();
  });
});

test.describe('the Current cycle card when a month has no goals', () => {
  const MAY_GOALS = {
    cycles: [MAY, JUNE],
    objectives: [goal('o-may-1', 'c-may', 'Ship v2'), goal('o-may-2', 'c-may', 'Learn Rust')],
    krs: [kr('kr-may-1', 'o-may-1', 'focus_pomodoros'), kr('kr-may-2', 'o-may-2', 'completed_tasks', { unit: 'tasks', currentValue: 3 })],
    tasks: [openTask('t-1')],
  };

  test('names the month and offers Copy last goals and Set a goal', async ({ page }) => {
    await open(page, MAY_GOALS);
    const cycle = page.locator('.area-cycle');
    await expect(cycle.getByText('June has no goals yet.')).toBeVisible();
    await expect(cycle.getByRole('button', { name: "Copy May's goals" })).toBeVisible();
    await expect(cycle.getByRole('button', { name: 'Set a goal' })).toBeVisible();
    await expect(setup(page)).toHaveCount(0); // a returning user is not pushed into setup
  });

  test('Copy fills this month from the last month that has goals, with fresh ids and values reset', async ({ page }) => {
    await open(page, MAY_GOALS);
    await page.locator('.area-cycle').getByRole('button', { name: "Copy May's goals" }).click();

    await expect(page.locator('.prompt-slot-confirm')).toContainText('Copied 2 goals from May.');
    await expect(page.locator('.area-cycle .today-okr-item')).toHaveCount(2);
    await expect(page.locator('.area-cycle').getByText('June has no goals yet.')).toHaveCount(0);

    const doc = await docNow(page);
    const june = doc.cycles.find((c: Loose) => c.id === 'c-jun');
    const copied = doc.objectives.filter((o: Loose) => o.cycleId === june.id);
    expect(copied.map((o: Loose) => o.title).sort()).toEqual(['Learn Rust', 'Ship v2']);
    expect(copied.every((o: Loose) => !['o-may-1', 'o-may-2'].includes(o.id))).toBe(true);
    const copiedKrs = doc.keyResults.filter((k: Loose) => copied.some((o: Loose) => o.id === k.objectiveId));
    expect(copiedKrs.every((k: Loose) => k.currentValue === 0)).toBe(true);
    // The source month is untouched, and the existing June cycle was reused.
    expect(doc.cycles).toHaveLength(2);
    expect(doc.objectives.filter((o: Loose) => o.cycleId === 'c-may')).toHaveLength(2);
  });

  test('a month with no cycle at all gets one when copied', async ({ page }) => {
    await open(page, { ...MAY_GOALS, cycles: [MAY] });
    await expect(page.locator('.area-cycle').getByText('June has no goals yet.')).toBeVisible();
    await page.locator('.area-cycle').getByRole('button', { name: "Copy May's goals" }).click();
    await expect(page.locator('.area-cycle .today-okr-item')).toHaveCount(2);
    const doc = await docNow(page);
    expect(doc.cycles.filter((c: Loose) => c.month === 5 && c.year === 2026)).toHaveLength(1);
  });

  test('a copy whose disk write fails is still in the doc, so the card shows it and stops offering Copy', async ({ page }) => {
    await open(page, MAY_GOALS);
    await failDiskWrites(page);
    await page.locator('.area-cycle').getByRole('button', { name: "Copy May's goals" }).click();

    await expect(page.locator('.area-cycle .today-okr-item')).toHaveCount(2);
    await expect(page.locator('.area-cycle').getByRole('button', { name: /^Copy / })).toHaveCount(0);
    await expect(page.locator('.today-live-region')).toContainText('not saved to disk yet');
    const doc = await docNow(page);
    expect(doc.objectives.filter((o: Loose) => o.cycleId === 'c-jun')).toHaveLength(2);
  });

  test('a month that got goals elsewhere is not copied into twice', async ({ page }) => {
    await open(page, MAY_GOALS);
    // Another device filled June between the render and the click.
    await page.evaluate(async () => {
      await (window as any).__updateAutomergeDoc('goals arrive by sync', (d: any) => {
        d.objectives.push({ id: 'o-synced', cycleId: 'c-jun', title: 'Synced goal', order: 0, createdAt: '2026-06-02T00:00:00.000Z' });
      });
    });
    await page.locator('.area-cycle').getByRole('button', { name: "Copy May's goals" }).click();
    await expect(page.locator('.prompt-slot-confirm')).toContainText('That month already has goals.');
    const doc = await docNow(page);
    expect(doc.objectives.filter((o: Loose) => o.cycleId === 'c-jun').map((o: Loose) => o.id)).toEqual(['o-synced']);
  });

  test('with nothing earlier to copy, only Set a goal is offered', async ({ page }) => {
    await open(page, { cycles: [JUNE], tasks: [openTask('t-1')] });
    const cycle = page.locator('.area-cycle');
    await expect(cycle.getByRole('button', { name: /^Copy / })).toHaveCount(0);
    await expect(cycle.getByRole('button', { name: 'Set a goal' })).toBeVisible();
  });
});

test.describe("the cycle that holds today's week", () => {
  const DEC_29 = new Date('2026-12-29T12:00:00.000Z'); // Tuesday: December's span closed on Sunday the 27th
  const DEC = { id: 'c-dec', name: 'December 2026', month: 11, year: 2026, isActive: true, createdAt: '2026-12-01T00:00:00.000Z' };
  const JAN = { id: 'c-jan', name: 'January 2027', month: 0, year: 2027, isActive: false, createdAt: '2026-12-01T00:00:00.000Z' };

  test('in the last days of a month Day plan already shows the next one', async ({ page }) => {
    await open(page, {
      cycles: [DEC, JAN],
      objectives: [goal('o-dec', 'c-dec', 'December goal'), goal('o-jan', 'c-jan', 'January goal')],
      krs: [kr('kr-dec', 'o-dec', 'manual'), kr('kr-jan', 'o-jan', 'manual')],
      tasks: [openTask('t-1')],
    }, { when: DEC_29 });
    const cycle = page.locator('.area-cycle');
    await expect(cycle.locator('.today-cycle-title-btn')).toHaveText('January cycle');
    await expect(cycle.getByText('January goal')).toBeVisible();
    await expect(cycle.getByText('December goal')).toHaveCount(0);
  });

  test('when that month has no cycle yet, Copy fills January, not the closed December', async ({ page }) => {
    await open(page, {
      cycles: [DEC],
      objectives: [goal('o-dec', 'c-dec', 'December goal')],
      krs: [kr('kr-dec', 'o-dec', 'focus_pomodoros')],
      tasks: [openTask('t-1')],
    }, { when: DEC_29 });
    const cycle = page.locator('.area-cycle');
    await expect(cycle.getByText('January has no goals yet.')).toBeVisible();
    await cycle.getByRole('button', { name: "Copy December's goals" }).click();
    await expect(cycle.getByText('December goal')).toBeVisible();
    const doc = await docNow(page);
    const january = doc.cycles.find((c: Loose) => c.month === 0 && c.year === 2027);
    expect(january).toBeTruthy();
    expect(doc.objectives.filter((o: Loose) => o.cycleId === january.id).map((o: Loose) => o.title)).toEqual(['December goal']);
  });

  test('the Monday after the closing Sunday is the switch', async ({ page }) => {
    const data = {
      cycles: [DEC, JAN],
      objectives: [goal('o-dec', 'c-dec', 'December goal'), goal('o-jan', 'c-jan', 'January goal')],
      krs: [kr('kr-dec', 'o-dec', 'manual'), kr('kr-jan', 'o-jan', 'manual')],
      tasks: [openTask('t-1')],
    };
    await open(page, data, { when: new Date('2026-12-27T12:00:00.000Z') });
    await expect(page.locator('.area-cycle .today-cycle-title-btn')).toHaveText('December cycle');
    await open(page, data, { when: new Date('2026-12-28T12:00:00.000Z') });
    await expect(page.locator('.area-cycle .today-cycle-title-btn')).toHaveText('January cycle');
  });
});

test.describe("the empty plan's card", () => {
  const GOALS = {
    cycles: [JUNE],
    objectives: [goal('o-1', 'c-jun', 'Ship v2')],
    krs: [kr('kr-focus', 'o-1', 'focus_pomodoros', { title: 'Finish 20 focus pomodoros' })],
  };

  test('keeps every panel and offers a first step for the key result a task can move', async ({ page }) => {
    await open(page, GOALS, { firstWin: 'mock' });
    await expect(page.getByText('Nothing queued for today.')).toBeVisible();
    await expect(page.locator('.area-plan')).toBeVisible();
    await expect(page.locator('.area-habits')).toBeVisible();
    await expect(page.locator('.area-cycle .today-okr-item')).toHaveCount(1);
    await expect(page.getByPlaceholder('First step for Finish 20 focus pomodoros')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Go to Tasks' })).toBeVisible();
  });

  test('adding the first step makes it NOW and links it to the key result', async ({ page }) => {
    await open(page, GOALS, { firstWin: 'mock' });
    const card = page.locator('.today-nothing-queued');
    await card.getByPlaceholder('First step for Finish 20 focus pomodoros').fill('Draft the outline');
    await card.getByRole('button', { name: 'Add task' }).click();

    await expect(page.locator('.today-now-title')).toHaveText('Draft the outline');
    await expect(page.locator('.today-btn-start')).toBeFocused();
    const doc = await docNow(page);
    expect(doc.tasks).toHaveLength(1);
    expect(doc.tasks[0]).toMatchObject({ title: 'Draft the outline', keyResultId: 'kr-focus', bucket: 'today', category: 'do' });
  });

  test('with no key result a task can move there is no form, only a way to Tasks', async ({ page }) => {
    await open(page, { ...GOALS, krs: [kr('kr-manual', 'o-1', 'manual')] }, { firstWin: 'mock' });
    await expect(page.getByText('Nothing queued for today.')).toBeVisible();
    await expect(page.locator('.today-nothing-queued .drift-nudge-input')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Go to Tasks' })).toBeVisible();
  });

  test('what is typed survives the screen reloading its data', async ({ page }) => {
    await open(page, GOALS, { firstWin: 'mock' });
    const input = page.getByPlaceholder('First step for Finish 20 focus pomodoros');
    await input.fill('Half typed');
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('myokr-data-synced')));
    await expect(input).toHaveValue('Half typed');
  });
});
