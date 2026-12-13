import { test, expect, type Page } from '@playwright/test';
import * as Automerge from '@automerge/automerge';

// RFC 0002 on the Day plan: the shared prompt slot shows one drift nudge per
// day with a one-click rescue. June 2026 opens Monday Jun 1 and closes Sunday
// Jun 28; on Wednesday Jun 17 the Pace marker is 59%.

const JUN_17 = new Date('2026-06-17T12:00:00.000Z');
const JUN_18 = new Date('2026-06-18T12:00:00.000Z');
const AT = '2026-06-01T00:00:00.000Z';

type Seed = {
  tasks?: Array<Record<string, unknown>>;
  krs?: Array<Record<string, unknown>>;
  habits?: Array<Record<string, unknown>>;
  withMay?: boolean;
};

const ESSAYS = {
  id: 'kr-essays', objectiveId: 'o-write', title: 'Write four essays', targetValue: 4, currentValue: 0,
  unit: 'essays', confidence: 'not_set', completionMode: 'completed_tasks', order: 0, createdAt: AT, updatedAt: AT,
};

function openTask(id: string, title: string, extra: Record<string, unknown> = {}) {
  return {
    id, title, estimatedPomodoros: 2, completedPomodoros: 0, isCompleted: false,
    category: 'do', bucket: 'today', createdAt: AT, todos: [], comments: [], ...extra,
  };
}

const PLAN_WEEK = openTask('t-plan', 'Plan the week');

async function seed(page: Page, s: Seed) {
  await page.evaluate(async ({ s, at, essays }) => {
    const okr = await import('/src/lib/okr-storage.ts');
    const pomo = await import('/src/lib/pomodoro-storage.ts');
    const habit = await import('/src/lib/habit-storage.ts');
    const may = '2026-05-01T00:00:00.000Z';
    await okr.saveCycles([
      ...(s.withMay ? [{ id: 'c-may', name: 'May 2026', month: 4, year: 2026, isActive: false, createdAt: may }] : []),
      { id: 'c-jun', name: 'June 2026', month: 5, year: 2026, isActive: true, createdAt: at },
    ] as never);
    await okr.saveObjectives([
      ...(s.withMay ? [{ id: 'o-write-may', cycleId: 'c-may', title: 'Write more', order: 0, createdAt: may }] : []),
      { id: 'o-write', cycleId: 'c-jun', title: 'Write more', order: 0, createdAt: at },
    ] as never);
    await okr.saveKeyResults([
      ...(s.withMay ? [{ ...essays, id: 'kr-essays-may', objectiveId: 'o-write-may', createdAt: may, updatedAt: may }] : []),
      ...(s.krs ?? [essays]),
    ] as never);
    // Last week (Jun 8–14 for every date here) is reviewed, so RFC 0003's weekly
    // review prompt, which outranks the drift nudge, leaves the slot to it. No
    // entries: an On track score would hide the key result from the nudge.
    await okr.saveReviews([{
      id: 'r-jun-8', weekStartDate: '2026-06-08', weekEndDate: '2026-06-14', cycleId: 'c-jun',
      completedAt: '2026-06-15T09:00:00.000Z', entries: [], prompts: [],
      pomodoroStats: { totalPomodoros: 0, totalFocusMinutes: 0, tasksCompleted: 0, pomodorosByKeyResult: {} },
    }] as never);
    await habit.saveHabits((s.habits ?? []) as never);
    await pomo.saveTasks((s.tasks ?? []) as never);
    await pomo.saveHistory([]);
    for (const key of ['myokr_today_plan', 'myokr_drift_nudge_dismissed', 'myokr_day_plan_prompt', 'myokr_review_nudge_state']) {
      window.localStorage.removeItem(key);
    }
  }, { s, at: AT, essays: ESSAYS });
}

async function open(page: Page, s: Seed, when = JUN_17) {
  await page.clock.setFixedTime(when);
  await page.addInitScript(() => {
    window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
  });
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await seed(page, s);
  await page.reload();
  await page.waitForLoadState('networkidle');
}

async function reloadAt(page: Page, when: Date) {
  await page.clock.setFixedTime(when);
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('.today-dashboard')).toBeVisible();
}

async function storedTasks(page: Page) {
  return page.evaluate(async () => (await import('/src/lib/pomodoro-storage.ts')).loadTasks());
}

const strip = (page: Page) => page.locator('.drift-nudge');

test.use({ timezoneId: 'UTC' });

test.describe('RFC 0002 drift nudge on Day plan', () => {
  test('a starter task joins Up next, keeps NOW, and the slot stays empty for the day', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] });
    await expect(strip(page).locator('.drift-nudge-title')).toHaveText('Write four essays');
    await expect(strip(page).locator('.drift-nudge-status')).toHaveText('At risk');
    await expect(strip(page).locator('.drift-nudge-summary'))
      .toContainText('4 essays to go, 2 weeks left. Add a starter task for today?');

    await strip(page).getByRole('button', { name: 'Add starter task' }).click();
    const input = strip(page).getByPlaceholder('First step for Write four essays');
    await expect(input).toBeFocused();
    await expect(strip(page).getByRole('button', { name: 'Add task' })).toBeDisabled();
    await input.fill('Outline essay 1');
    await input.press('Enter');

    await expect(page.locator('.prompt-slot-confirm')).toContainText('Added "Outline essay 1" to Up next.');
    await expect(strip(page)).toHaveCount(0);
    await expect(page.locator('.today-now-title')).toHaveText('Plan the week');
    await expect(page.locator('.today-upnext-title').last()).toHaveText('Outline essay 1');
    expect((await storedTasks(page)).find(t => t.title === 'Outline essay 1')).toMatchObject({
      keyResultId: 'kr-essays', estimatedPomodoros: 1, category: 'do', bucket: 'today', isCompleted: false,
    });

    await reloadAt(page, JUN_17);
    await expect(page.locator('.today-upnext-title').last()).toHaveText('Outline essay 1');
    await expect(strip(page)).toHaveCount(0);
  });

  test('Add to today puts the linked task last in Up next and says when it goes over budget', async ({ page }) => {
    // Four 3-pomodoro Do tasks fill the 13-pomodoro budget; the Decide essay overflows.
    const busy = [1, 2, 3, 4, 5].map(i => openTask(`t-busy-${i}`, `Busy ${i}`, { estimatedPomodoros: 3 }));
    const essay = openTask('t-essay', 'Draft essay 2', { category: 'decide', bucket: 'backlog', keyResultId: 'kr-essays' });
    await open(page, { tasks: [...busy, essay] });
    await expect(strip(page).locator('.drift-nudge-summary')).toContainText('Add "Draft essay 2" to today?');
    const now = await page.locator('.today-now-title').textContent();

    await strip(page).getByRole('button', { name: 'Add to today' }).click();

    await expect(page.locator('.prompt-slot-confirm')).toContainText('Added "Draft essay 2" to Up next, over today\'s budget.');
    await expect(page.locator('.today-upnext-title').last()).toHaveText('Draft essay 2');
    await expect(page.locator('.today-now-title')).toHaveText(now ?? '');
    await expect(page.locator('.today-btn-start')).toBeFocused();
    await expect(page.locator('.today-live-region')).toHaveText('Added "Draft essay 2" to Up next, over today\'s budget.');
  });

  test('Escape closes the starter form and gives focus back to its button', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] });
    const button = strip(page).getByRole('button', { name: 'Add starter task' });
    await button.click();
    const input = strip(page).getByPlaceholder('First step for Write four essays');
    await input.fill('Half a thought');
    await input.press('Escape');

    await expect(input).toHaveCount(0);
    await expect(button).toBeFocused();
    await button.click();
    await expect(strip(page).getByPlaceholder('First step for Write four essays')).toHaveValue('');
  });

  test('Not today empties the slot until tomorrow and snoozes the key result 1, then 3 days', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] });
    await strip(page).getByRole('button', { name: 'Not today' }).click();
    await expect(page.locator('.prompt-slot-confirm')).toContainText('Write four essays is hidden until Thu, 18 Jun.');
    await expect(strip(page)).toHaveCount(0);

    await reloadAt(page, JUN_17);
    await expect(strip(page)).toHaveCount(0);

    await reloadAt(page, JUN_18);
    await expect(strip(page)).toBeVisible();
    await strip(page).getByRole('button', { name: 'Not today' }).click();
    await expect(page.locator('.prompt-slot-confirm')).toContainText('Write four essays is hidden until Sun, 21 Jun.');

    // The third dismissal in a row pauses the whole slot for a week, and says so.
    await reloadAt(page, new Date('2026-06-21T12:00:00.000Z'));
    await strip(page).getByRole('button', { name: 'Not today' }).click();
    await expect(page.locator('.prompt-slot-confirm')).toContainText('Nudges pause until Sun, 28 Jun.');
  });

  test('the slot holds one prompt a day: after Not today a second lagging key result waits until tomorrow', async ({ page }) => {
    const posts = { ...ESSAYS, id: 'kr-posts', title: 'Publish 10 posts', unit: 'posts', targetValue: 10, order: 1 };
    await open(page, { tasks: [PLAN_WEEK], krs: [ESSAYS, posts] });
    await expect(strip(page).locator('.drift-nudge-title')).toHaveText('Write four essays');
    await strip(page).getByRole('button', { name: 'Not today' }).click();

    await reloadAt(page, JUN_17);
    await expect(page.locator('.today-now-title')).toHaveText('Plan the week');
    await expect(strip(page)).toHaveCount(0); // Publish 10 posts qualifies, but not today

    // Control: without the slot's record for today, Publish 10 posts does show.
    await page.evaluate(() => window.localStorage.removeItem('myokr_day_plan_prompt'));
    await reloadAt(page, JUN_17);
    await expect(strip(page).locator('.drift-nudge-title')).toHaveText('Publish 10 posts');

    await reloadAt(page, JUN_18);
    await expect(strip(page).locator('.drift-nudge-title')).toHaveText('Write four essays');
  });

  test('skipping the key result\'s only task does not bring the strip back', async ({ page }) => {
    await open(page, { tasks: [openTask('t-essay', 'Draft essay 2', { keyResultId: 'kr-essays' })] });
    await expect(page.locator('.today-now-title')).toHaveText('Draft essay 2');
    await expect(strip(page)).toHaveCount(0); // queued today: already acted on

    await page.locator('.today-btn-skip').click();
    await expect(page.getByText('Nothing queued for today.')).toBeVisible();
    await expect(strip(page)).toHaveCount(0);
  });

  test('a lapsed habit key result points at its row in Habits and writes nothing', async ({ page }) => {
    await page.setViewportSize({ width: 860, height: 640 }); // single column: Habits starts below the fold
    const ticks = ['01', '02', '03', '04', '05', '06', '07', '08'].map(d => `2026-06-${d}`);
    await open(page, {
      tasks: [PLAN_WEEK],
      krs: [{ ...ESSAYS, id: 'kr-med', title: 'Meditate 20 days', unit: 'ticks', targetValue: 20, completionMode: 'habit', habitId: 'h-med' }],
      habits: [{ id: 'h-med', name: 'Meditate', status: 'in_progress', ticks, createdAt: AT, updatedAt: AT }],
    });
    await expect(strip(page).locator('.drift-nudge-summary')).toContainText('12 ticks to go, 2 weeks left.');

    await strip(page).getByRole('button', { name: 'Show habit' }).click();

    const row = page.locator('.today-habit-item[data-habit-id="h-med"]');
    await expect(row).toHaveClass(/drift-highlight/);
    await expect(row).toBeInViewport();
    await expect(row).toBeFocused();
    await expect(strip(page)).toHaveCount(0);
    await page.evaluate(() => (window as unknown as { __flushAutomergeQueue: () => Promise<void> }).__flushAutomergeQueue());
    const habits = await page.evaluate(async () => (await import('/src/lib/habit-storage.ts')).loadHabits());
    expect(habits[0].ticks).toEqual(ticks);
  });

  test('a task still linked to last cycle\'s key result can be moved to this cycle', async ({ page }) => {
    const rolled = openTask('t-may', 'Essay 3', { keyResultId: 'kr-essays-may', category: 'decide', bucket: 'backlog' });
    await open(page, { tasks: [PLAN_WEEK, rolled], withMay: true });
    await expect(strip(page).locator('.drift-nudge-summary')).toContainText('"Essay 3" still counts for an earlier cycle.');

    await strip(page).getByRole('button', { name: 'Move to this cycle' }).click();

    await expect(page.locator('.prompt-slot-confirm')).toContainText('Moved "Essay 3" to this cycle.');
    await expect.poll(async () => (await storedTasks(page)).find(t => t.id === 't-may')?.keyResultId).toBe('kr-essays');
  });

  test('the strip shows above an empty plan, and a starter task becomes NOW', async ({ page }) => {
    await open(page, { tasks: [] });
    await expect(page.getByText('Nothing queued for today.')).toBeVisible();
    const stripBox = await strip(page).boundingBox();
    const emptyBox = await page.locator('.today-nothing-queued').boundingBox();
    expect(stripBox && emptyBox && stripBox.y < emptyBox.y).toBe(true);
    // The strip offers the starter task, so the card's own starter form steps aside: one ask at a time.
    await expect(page.locator('.today-nothing-queued .drift-nudge-input')).toHaveCount(0);

    await strip(page).getByRole('button', { name: 'Add starter task' }).click();
    await strip(page).getByPlaceholder('First step for Write four essays').fill('Outline essay 1');
    await strip(page).getByRole('button', { name: 'Add task' }).click();

    await expect(page.locator('.today-now-title')).toHaveText('Outline essay 1');
    await expect(page.locator('.today-btn-start')).toBeFocused();
  });

  test('the starter form keeps its key result when a sync would otherwise change the strip', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] });
    await strip(page).getByRole('button', { name: 'Add starter task' }).click();
    const input = strip(page).getByPlaceholder('First step for Write four essays');
    await input.fill('Outline essay 1');

    // A sync brings in a linked task that joins today's plan: the key result now
    // counts as acted on, but the open form must not vanish with the typed title.
    await page.evaluate(async (at) => {
      const pomo = await import('/src/lib/pomodoro-storage.ts');
      await pomo.appendTask({
        id: 't-phone', title: 'Essay from phone', estimatedPomodoros: 1, completedPomodoros: 0, isCompleted: false,
        category: 'do', bucket: 'today', keyResultId: 'kr-essays', createdAt: at,
      });
      window.dispatchEvent(new CustomEvent('myokr-data-synced'));
    }, AT);
    await expect(page.locator('.today-upnext-title', { hasText: 'Essay from phone' })).toBeVisible();
    await expect(input).toHaveValue('Outline essay 1');

    await input.press('Enter');
    await expect(page.locator('.prompt-slot-confirm')).toContainText('Added "Outline essay 1" to Up next.');
    await expect.poll(async () => (await storedTasks(page)).find(t => t.title === 'Outline essay 1')?.keyResultId).toBe('kr-essays');
  });

  test('a starter task from the strip keeps an edit another device made to the task list', async ({ page }) => {
    await open(page, { tasks: [PLAN_WEEK] });
    const base = await page.evaluate(async () =>
      Array.from(await (await import('/src/lib/automerge-storage.ts')).getAutomergeBinary()));
    let remote = Automerge.load<{ tasks: Array<{ id: string; title: string }> }>(new Uint8Array(base));
    remote = Automerge.change(remote, d => {
      const t = d.tasks.find(x => x.id === 't-plan');
      if (t) t.title = 'Plan the week ahead';
    });
    const remoteBytes = Array.from(Automerge.save(remote));

    await strip(page).getByRole('button', { name: 'Add starter task' }).click();
    await strip(page).getByPlaceholder('First step for Write four essays').fill('Outline essay 1');
    await strip(page).getByRole('button', { name: 'Add task' }).click();
    await expect.poll(async () => (await storedTasks(page)).some(t => t.title === 'Outline essay 1')).toBe(true);

    await page.evaluate(async (bytes) => {
      await (window as unknown as { __mergeExternalBinary: (b: Uint8Array) => Promise<Uint8Array> })
        .__mergeExternalBinary(new Uint8Array(bytes));
    }, remoteBytes);
    const titles = (await storedTasks(page)).map(t => t.title).sort();
    expect(titles).toEqual(['Outline essay 1', 'Plan the week ahead']);
  });

  // A focus on a linked task counts as acting on its key result only while it
  // runs or was started today: a pause left from yesterday, or a selection
  // that never started, must not hide the key result.
  for (const c of [
    { name: 'paused since yesterday', startedAt: '2026-06-16T09:00:00.000Z', timeLeft: 754, shows: true },
    { name: 'paused today', startedAt: '2026-06-17T09:00:00.000Z', timeLeft: 754, shows: false },
    { name: 'selected, never started', startedAt: null, timeLeft: 754, shows: true },
  ]) {
    test(`a Session focus ${c.name} ${c.shows ? 'does not hide' : 'hides'} its key result`, async ({ page }) => {
      const busy = [1, 2, 3, 4, 5].map(i => openTask(`t-busy-${i}`, `Busy ${i}`, { estimatedPomodoros: 3 }));
      const essay = openTask('t-essay', 'Draft essay 2', { category: 'decide', bucket: 'backlog', keyResultId: 'kr-essays' });
      await page.clock.setFixedTime(JUN_17);
      await page.addInitScript(() => {
        window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
      });
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await seed(page, { tasks: [...busy, essay] });
      await page.evaluate((timer) => {
        window.localStorage.setItem('myokr_timer_state', JSON.stringify(timer));
      }, {
        sessionType: 'focus', timeLeft: c.timeLeft, isRunning: false, lastUpdated: c.startedAt ?? AT,
        activeTaskId: 't-essay', completedPomos: 0, sessionStartedAt: c.startedAt,
      });
      await page.reload();
      await page.waitForLoadState('networkidle');
      await expect(page.locator('.today-now-title')).toBeVisible();

      if (c.shows) await expect(strip(page).locator('.drift-nudge-title')).toHaveText('Write four essays');
      else await expect(strip(page)).toHaveCount(0);
    });
  }

  const MEDITATE_SEED = (tasks: Array<Record<string, unknown>>): Seed => ({
    tasks,
    krs: [{ ...ESSAYS, id: 'kr-med', title: 'Meditate 20 days', unit: 'ticks', targetValue: 20, completionMode: 'habit', habitId: 'h-med' }],
    habits: [{
      id: 'h-med', name: 'Meditate', status: 'in_progress', createdAt: AT, updatedAt: AT,
      ticks: ['01', '02', '03', '04', '05', '06', '07', '08'].map(d => `2026-06-${d}`),
    }],
  });

  test('with an empty plan the Habits panel stays (RFC 0004), so Show habit highlights its row there', async ({ page }) => {
    await open(page, MEDITATE_SEED([]));
    await expect(page.getByText('Nothing queued for today.')).toBeVisible();

    await strip(page).getByRole('button', { name: 'Show habit' }).click();

    const row = page.locator('.today-habit-item[data-habit-id="h-med"]');
    await expect(row).toHaveClass(/drift-highlight/);
    await expect(row).toBeFocused();
    // It stays on Day plan: the Habits screen is not opened.
    await expect(page.locator('.habits-container')).toHaveCount(0);
  });

  test('when the pinned key result is acted on elsewhere, the slot stays empty for the day', async ({ page }) => {
    await open(page, MEDITATE_SEED([PLAN_WEEK]));
    await expect(strip(page)).toBeVisible();
    const row = page.locator('.today-habit-item[data-habit-id="h-med"]');

    await row.click(); // ticked in the Habits panel: acted on
    await expect(strip(page)).toHaveCount(0);
    await row.click(); // unticked again: still done for today
    await expect(row.locator('.today-habit-check-box')).toHaveClass(/unchecked/);
    await expect(strip(page)).toHaveCount(0);
    await page.evaluate(() => (window as unknown as { __flushAutomergeQueue: () => Promise<void> }).__flushAutomergeQueue());
    expect(await page.evaluate(() => JSON.parse(window.localStorage.getItem('myokr_day_plan_prompt') ?? '{}').outcome))
      .toBe('handled');

    await reloadAt(page, JUN_17);
    await expect(strip(page)).toHaveCount(0);
  });
});
