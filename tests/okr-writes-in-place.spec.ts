import { test, expect, type Page } from '@playwright/test';
import * as Automerge from '@automerge/automerge';

// Regression (persistence rule 11): the Objectives screen created cycles,
// objectives and key results by overwriting a whole root list from component
// state (`d.objectives = [...state, new]`). On merge that orphans anything another
// device pushed to the same list in place. Each UI test makes an in-place edit
// "on the phone" from the same base, makes one create here, merges, and expects
// BOTH to survive. The helper tests pin the new in-place writers directly.

const NOW = new Date('2026-05-15T12:00:00.000Z'); // May 2026: the mock seeds 'cycle-1' for it
const AT = '2026-05-10T00:00:00.000Z';

type Loose = Record<string, any>;

async function open(page: Page) {
  await page.clock.setFixedTime(NOW);
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });
}

async function openObjectives(page: Page) {
  await page.locator('button[title="Plan"]').click();
  await page.locator('button[title="Objectives"]').click();
  await expect(page.locator('.okr-container')).toBeVisible();
}

async function baseBytes(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const store = await import('/src/lib/automerge-storage.ts');
    return Array.from(await store.getAutomergeBinary());
  });
}

/** What another device does: edit the doc it synced, in place, and save it. */
function onThePhone(base: number[], edit: (d: Loose) => void): number[] {
  const doc = Automerge.change(Automerge.load<Loose>(new Uint8Array(base)), edit);
  return Array.from(Automerge.save(doc));
}

async function mergeRemote(page: Page, bytes: number[]) {
  await page.evaluate(async (b) => {
    await (window as any).__mergeExternalBinary(new Uint8Array(b));
  }, bytes);
}

async function docNow(page: Page): Promise<Loose> {
  return page.evaluate(async () => JSON.parse(JSON.stringify(await (window as any).__getAutomergeDoc())));
}

const ids = (list: Array<{ id: string }>) => list.map((x) => x.id);
const titles = (list: Array<{ title: string }>) => list.map((x) => x.title);

const phoneKr = (id: string, objectiveId: string): Loose => ({
  id, objectiveId, title: `KR ${id}`, targetValue: 5, currentValue: 0, unit: 'tasks',
  confidence: 'not_set', completionMode: 'completed_tasks', order: 5, createdAt: AT, updatedAt: AT,
});

test.describe('creating on the Objectives screen keeps what another device added (rule 11 regression)', () => {
  test('New objective keeps a goal and a key result the phone added', async ({ page }) => {
    await open(page);
    await openObjectives(page);
    const base = await baseBytes(page);
    const phone = onThePhone(base, (d) => {
      d.objectives.push({ id: 'o-phone', cycleId: 'cycle-1', title: 'From the phone', order: 9, createdAt: AT });
      d.keyResults.push(phoneKr('kr-phone', 'o-phone'));
    });

    await page.locator('.okr-new-objective-btn').click();
    const form = page.locator('.okr-new-obj-form');
    await form.locator('.okr-new-obj-title-input').fill('Made here');
    await form.locator('.okr-new-obj-kr-input').fill('Key result made here');
    await form.locator('.okr-new-obj-create-btn').click();
    await expect(page.getByText('Made here', { exact: true })).toBeVisible();
    await expect.poll(async () => titles((await docNow(page)).objectives)).toContain('Made here');

    await mergeRemote(page, phone);
    const doc = await docNow(page);
    expect(titles(doc.objectives)).toEqual(expect.arrayContaining(['Made here', 'From the phone']));
    expect(ids(doc.keyResults)).toContain('kr-phone');
    expect(titles(doc.keyResults)).toContain('Key result made here');
  });

  test('New blank cycle keeps a cycle the phone added', async ({ page }) => {
    await open(page);
    await openObjectives(page);
    const base = await baseBytes(page);
    const phone = onThePhone(base, (d) => {
      d.cycles.push({ id: 'c-phone', name: 'August 2026', month: 7, year: 2026, isActive: false, createdAt: AT });
    });

    await page.locator('[aria-label="Cycle"]').click();
    await page.locator('.sel-panel .sel-row.sel-action', { hasText: 'New blank cycle' }).click();
    await expect(page.locator('[aria-label="Cycle"]')).toContainText('June 2026');
    await expect.poll(async () => (await docNow(page)).cycles.map((c: Loose) => c.name)).toContain('June 2026');

    await mergeRemote(page, phone);
    expect((await docNow(page)).cycles.map((c: Loose) => c.name)).toEqual(expect.arrayContaining(['June 2026', 'August 2026']));
  });

  test('Add key result keeps a key result the phone added', async ({ page }) => {
    await open(page);
    await openObjectives(page);
    const base = await baseBytes(page);
    const phone = onThePhone(base, (d) => {
      d.keyResults.push(phoneKr('kr-phone', 'obj-1'));
    });

    await page.locator('.kr-add-toggle').first().click();
    const input = page.locator('.kr-add-row >> input[type="text"]').first();
    await input.fill('KR made here');
    await input.press('Enter');
    await expect(page.getByText('KR made here', { exact: true })).toBeVisible();
    await expect.poll(async () => titles((await docNow(page)).keyResults)).toContain('KR made here');

    await mergeRemote(page, phone);
    const doc = await docNow(page);
    expect(ids(doc.keyResults)).toContain('kr-phone');
    expect(titles(doc.keyResults)).toContain('KR made here');
  });

  test('Clone this cycle keeps a goal the phone added to the source cycle', async ({ page }) => {
    await open(page);
    await openObjectives(page);
    const base = await baseBytes(page);
    const phone = onThePhone(base, (d) => {
      d.objectives.push({ id: 'o-phone', cycleId: 'cycle-1', title: 'From the phone', order: 9, createdAt: AT });
      d.keyResults.push(phoneKr('kr-phone', 'o-phone'));
    });

    await page.locator('[aria-label="Cycle"]').click();
    await page.locator('.sel-panel .sel-row.sel-action', { hasText: 'Clone this cycle' }).click();
    await expect(page.locator('[aria-label="Cycle"]')).toContainText('June 2026');
    // Cloned: 3 goals now exist twice (May and June). All three lists were written.
    await expect.poll(async () => (await docNow(page)).objectives.length).toBe(6);
    await expect.poll(async () => (await docNow(page)).keyResults.length).toBe(12);

    await mergeRemote(page, phone);
    const doc = await docNow(page);
    expect(ids(doc.objectives)).toContain('o-phone');
    expect(ids(doc.keyResults)).toContain('kr-phone');
    expect(doc.objectives).toHaveLength(7);
  });
});

test.describe('what the Objectives screen shows after a create finishes', () => {
  test.beforeEach(async ({ page }) => {
    await open(page);
    await openObjectives(page);
    await page.waitForTimeout(350); // the objective bodies finish sliding in
  });

  const makeObjective = async (page: Page, title: string) => {
    await page.locator('.okr-new-objective-btn').click();
    const form = page.locator('.okr-new-obj-form');
    await form.locator('.okr-new-obj-title-input').fill(title);
    await form.locator('.okr-new-obj-kr-input').fill(`${title}: key result`);
    await form.locator('.okr-new-obj-create-btn').click();
    await expect(page.getByText(title, { exact: true })).toBeVisible();
  };

  test('an edit made while the create waited behind the queue is not undone when the create finishes', async ({ page }) => {
    await page.evaluate(() => (window as any).__getQueueInfoForTesting().setIsUpdating(true)); // writes wait
    await makeObjective(page, 'Made while waiting');

    // An edit made on screen while that write is still queued.
    const kr = page.locator('.kr-row', { hasText: 'Complete 15 feature tickets' });
    await kr.locator('.kr-value-badge').click();
    await page.locator('.kr-value-popover .kr-counter-btn', { hasText: '+' }).click();
    await page.locator('.kr-popover-confirm').click();
    await expect(kr.locator('.kr-value-badge')).toHaveText('10');

    await page.evaluate(() => (window as any).__getQueueInfoForTesting().setIsUpdating(false)); // the queue runs
    await expect.poll(async () => titles((await docNow(page)).objectives)).toContain('Made while waiting');
    await expect.poll(async () =>
      (await docNow(page)).keyResults.find((k: Loose) => k.title === 'Complete 15 feature tickets').currentValue).toBe(10);
    // The create finishing did not put the older list back on screen, so the next edit builds on the right one.
    await expect(kr.locator('.kr-value-badge')).toHaveText('10');
  });

  test('an edit to the new key result made while its create waited is kept', async ({ page }) => {
    await page.evaluate(() => (window as any).__getQueueInfoForTesting().setIsUpdating(true));
    await makeObjective(page, 'Made while waiting');
    const kr = page.locator('.kr-row', { hasText: 'Made while waiting: key result' });
    await kr.locator('.kr-value-badge').click();
    await page.locator('.kr-value-popover .kr-counter-btn', { hasText: '+' }).click();
    await page.locator('.kr-popover-confirm').click();
    await expect(kr.locator('.kr-value-badge')).toHaveText('1');

    await page.evaluate(() => (window as any).__getQueueInfoForTesting().setIsUpdating(false));
    await expect.poll(async () =>
      (await docNow(page)).keyResults.find((k: Loose) => k.title === 'Made while waiting: key result')?.currentValue).toBe(1);
    await expect(kr.locator('.kr-value-badge')).toHaveText('1'); // the create finishing did not put its own copy back
  });

  test('a reload that lands while a create waits does not lose the new objective', async ({ page }) => {
    await page.evaluate(() => (window as any).__getQueueInfoForTesting().setIsUpdating(true));
    await makeObjective(page, 'Made while waiting');
    // A sync reload reads the doc, which does not have it yet: the objective leaves the screen.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('myokr-data-synced')));
    await expect(page.getByText('Made while waiting', { exact: true })).toHaveCount(0);

    await page.evaluate(() => (window as any).__getQueueInfoForTesting().setIsUpdating(false)); // the create lands
    await expect(page.getByText('Made while waiting', { exact: true })).toBeVisible();
    expect(titles((await docNow(page)).objectives)).toContain('Made while waiting');
  });

  test('a create that was refused is taken off the screen again', async ({ page }) => {
    await page.evaluate(() => (window as any).__getQueueInfoForTesting().refuseNextUpdates(1));
    await page.locator('.okr-new-objective-btn').click();
    const form = page.locator('.okr-new-obj-form');
    await form.locator('.okr-new-obj-title-input').fill('Never saved');
    await form.locator('.okr-new-obj-kr-input').fill('Never saved: key result');
    await form.locator('.okr-new-obj-create-btn').click();

    // It shows at once (rule 3); the doc never got it, so the screen reloads and it goes.
    await expect(page.getByText('Never saved', { exact: true })).toHaveCount(0);
    expect(titles((await docNow(page)).objectives)).not.toContain('Never saved');
  });
});

// The phone's Rust bridge writes scalar strings, which JS reads back as ImmutableString objects (typeof
// 'object'). A writer that judges an id by `typeof id === 'string'` on the raw element would treat every cycle,
// objective and key result the phone wrote as not there: twin cycles, vanishing creates, a Copy that says the
// source is gone, and a has-goals guard that lets a month be copied into twice.
test.describe('a doc whose lists the phone wrote (its strings read back as immutable strings)', () => {
  test.beforeEach(async ({ page }) => {
    await open(page);
    const base = await baseBytes(page);
    const phone = onThePhone(base, (d) => {
      for (const list of [d.cycles, d.objectives, d.keyResults]) {
        for (const el of list) {
          for (const key of Object.keys(el)) {
            if (typeof el[key] === 'string') el[key] = new Automerge.ImmutableString(el[key]);
          }
        }
      }
    });
    await mergeRemote(page, phone);
  });

  const goal = (over: Loose = {}) => ({
    objective: { title: 'Ship the thing' },
    keyResult: { title: 'Finish 20 focus pomodoros', mode: 'focus_pomodoros', targetValue: 20 },
    ...over,
  });

  test('createGoal into a cycle the phone wrote adds the goal, and a month it wrote gets no twin', async ({ page }) => {
    const out = await page.evaluate(async (g) => {
      const okr = await import('/src/lib/okr-storage.ts');
      const byId = await okr.createGoal({ cycleId: 'cycle-1' }, g as never);
      const byMonth = await okr.createGoal({ month: 4, year: 2026 }, g as never);
      return JSON.parse(JSON.stringify({ byId, byMonth }));
    }, goal());
    expect(out.byId).not.toBeNull();
    expect(out.byMonth.cycle.id).toBe('cycle-1');
    expect(out.byMonth.cycleCreated).toBe(false);
    const doc = await docNow(page);
    expect(doc.cycles.filter((c: Loose) => c.month === 4 && c.year === 2026)).toHaveLength(1);
    expect(doc.objectives.filter((o: Loose) => o.cycleId === 'cycle-1')).toHaveLength(5); // the seed's 3 and the 2 added
  });

  test('appendKeyResult onto an objective the phone wrote lands, and ensureCycleForMonth finds the phone\'s cycle', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const list = await okr.appendKeyResult({
        id: 'kr-here', objectiveId: 'obj-1', title: 'Made here', targetValue: 5, currentValue: 0, unit: 'tasks',
        confidence: 'not_set', completionMode: 'completed_tasks', order: 9, createdAt: '2026-05-10T00:00:00.000Z', updatedAt: '2026-05-10T00:00:00.000Z',
      } as never);
      const ensured = await okr.ensureCycleForMonth(4, 2026);
      return JSON.parse(JSON.stringify({ list, ensured }));
    });
    expect(out.list).not.toBeNull();
    expect(ids((await docNow(page)).keyResults)).toContain('kr-here');
    expect(out.ensured.created).toBe(false);
    expect(out.ensured.cycle.id).toBe('cycle-1');
  });

  test('assignTaskKeyResults finds a task the phone wrote', async ({ page }) => {
    const base = await baseBytes(page);
    const phone = onThePhone(base, (d) => {
      for (const t of d.tasks) {
        for (const key of Object.keys(t)) if (typeof t[key] === 'string') t[key] = new Automerge.ImmutableString(t[key]);
      }
    });
    await mergeRemote(page, phone);
    const taskId = (await docNow(page)).tasks[0].id as string;
    await page.evaluate(async (id) => {
      await (await import('/src/lib/pomodoro-storage.ts')).assignTaskKeyResults({ [id]: 'kr-linked-here' });
    }, taskId);
    expect((await docNow(page)).tasks.find((t: Loose) => t.id === taskId).keyResultId).toBe('kr-linked-here'); // not a link the seed already had
  });

  test('copyGoalsToMonth finds a source the phone wrote, and refuses a month the phone already filled', async ({ page }) => {
    const before = await docNow(page);
    const out = await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const into = await okr.copyGoalsToMonth('cycle-1', 6, 2026);
      const again = await okr.copyGoalsToMonth('cycle-1', 4, 2026); // May has the phone's own goals
      return JSON.parse(JSON.stringify({ into: into.status, again }));
    });
    expect(out.into).toBe('copied');
    expect(out.again).toMatchObject({ status: 'refused', reason: 'has-goals' });
    const after = await docNow(page);
    expect(after.objectives.filter((o: Loose) => o.cycleId === 'cycle-1')).toHaveLength(
      before.objectives.filter((o: Loose) => o.cycleId === 'cycle-1').length,
    ); // the refused copy added nothing to May
  });
});

test.describe('the in-place writers', () => {
  test.beforeEach(async ({ page }) => {
    await open(page);
  });

  const goal = (over: Loose = {}) => ({
    objective: { title: 'Ship the thing', reward: 'A nice dinner' },
    keyResult: { title: 'Finish 20 focus pomodoros', mode: 'focus_pomodoros', targetValue: 20 },
    ...over,
  });

  test('createGoal in a month with no cycle creates the cycle, the goal and its key result', async ({ page }) => {
    const out = await page.evaluate(async (g) => {
      const okr = await import('/src/lib/okr-storage.ts');
      const res = await okr.createGoal({ month: 7, year: 2026 }, g as never, '2026-05-15T12:00:00.000Z');
      return JSON.parse(JSON.stringify(res));
    }, goal());
    expect(out.cycleCreated).toBe(true);
    expect(out.cycle).toMatchObject({ month: 7, year: 2026, name: 'August 2026' });
    expect(out.objective).toMatchObject({ cycleId: out.cycle.id, title: 'Ship the thing', reward: 'A nice dinner', order: 0 });
    expect(out.keyResult).toMatchObject({
      objectiveId: out.objective.id, title: 'Finish 20 focus pomodoros', completionMode: 'focus_pomodoros',
      targetValue: 20, currentValue: 0, unit: 'pomodoros', confidence: 'not_set',
    });
    const doc = await docNow(page);
    expect(ids(doc.cycles)).toContain(out.cycle.id);
    expect(ids(doc.objectives)).toContain(out.objective.id);
    expect(ids(doc.keyResults)).toContain(out.keyResult.id);
    // The lists it returns are what the doc holds, for callers that mirror them in state.
    expect(ids(out.objectives)).toEqual(ids(doc.objectives));
    expect(ids(out.keyResults)).toEqual(ids(doc.keyResults));
    expect(ids(out.cycles)).toEqual(ids(doc.cycles));
  });

  test("createGoal in the month's existing cycle adds to it, after the goals it has", async ({ page }) => {
    const out = await page.evaluate(async (g) => {
      const okr = await import('/src/lib/okr-storage.ts');
      return JSON.parse(JSON.stringify(await okr.createGoal({ month: 4, year: 2026 }, g as never)));
    }, goal());
    expect(out.cycleCreated).toBe(false);
    expect(out.cycle.id).toBe('cycle-1');
    expect(out.objective).toMatchObject({ cycleId: 'cycle-1', order: 3 }); // the seed has orders 0, 1, 2
    expect((await docNow(page)).cycles).toHaveLength(1);
  });

  test('two goals created for one missing month share one cycle', async ({ page }) => {
    const cycleIds = await page.evaluate(async (g) => {
      const okr = await import('/src/lib/okr-storage.ts');
      const a = await okr.createGoal({ month: 7, year: 2026 }, g as never);
      const b = await okr.createGoal({ month: 7, year: 2026 }, g as never);
      return [a?.cycle.id, b?.cycle.id, a?.cycleCreated, b?.cycleCreated];
    }, goal());
    expect(cycleIds[0]).toBe(cycleIds[1]);
    expect(cycleIds.slice(2)).toEqual([true, false]);
    expect((await docNow(page)).cycles.filter((c: Loose) => c.month === 7)).toHaveLength(1);
  });

  test('createGoal finishes a goal whose objective is already stored, without a second objective', async ({ page }) => {
    // A merge kept the objective of an earlier attempt but not its key result.
    await page.evaluate(async () => {
      await (window as any).__updateAutomergeDoc('test: half a goal', (d: any) => {
        d.objectives.push({ id: 'o-half', cycleId: 'cycle-1', title: 'Half written', order: 9, createdAt: '2026-05-10T00:00:00.000Z' });
      });
    });
    const out = await page.evaluate(async (g) => {
      const okr = await import('/src/lib/okr-storage.ts');
      const first = await okr.createGoal({ month: 4, year: 2026 }, g as never);
      const again = await okr.createGoal({ month: 4, year: 2026 }, g as never);
      return JSON.parse(JSON.stringify({ first, again }));
    }, goal({ objectiveId: 'o-half', keyResultId: 'kr-half' }));

    expect(out.first.objective).toMatchObject({ id: 'o-half', title: 'Half written', cycleId: 'cycle-1' }); // the stored one
    expect(out.first.keyResult).toMatchObject({ id: 'kr-half', objectiveId: 'o-half' });
    const doc = await docNow(page);
    expect(doc.objectives.filter((o: Loose) => o.id === 'o-half')).toHaveLength(1);
    expect(doc.keyResults.filter((k: Loose) => k.id === 'kr-half')).toHaveLength(1); // the retry added nothing
    expect(out.again.keyResult.id).toBe('kr-half');
  });

  test('createGoal whose stored objective lost its cycle writes nothing', async ({ page }) => {
    await page.evaluate(async () => {
      await (window as any).__updateAutomergeDoc('test: an objective without its cycle', (d: any) => {
        d.objectives.push({ id: 'o-orphan', cycleId: 'cycle-gone', title: 'Orphan', order: 0, createdAt: '2026-05-10T00:00:00.000Z' });
      });
    });
    const before = await docNow(page);
    const out = await page.evaluate(async (g) => {
      const okr = await import('/src/lib/okr-storage.ts');
      return okr.createGoal({ month: 4, year: 2026 }, g as never);
    }, goal({ objectiveId: 'o-orphan', keyResultId: 'kr-orphan' }));
    expect(out).toBeNull();
    const after = await docNow(page);
    expect(after.objectives).toHaveLength(before.objectives.length);
    expect(after.keyResults).toHaveLength(before.keyResults.length);
  });

  test('createGoal does not file a goal under a cycle that has no id in the doc', async ({ page }) => {
    // A cycle with no id reads with an invented one: acting on it would leave the goal under a cycle the doc does not hold.
    await page.evaluate(async () => {
      await (window as any).__updateAutomergeDoc('test: a cycle with no id', (d: any) => {
        d.cycles.push({ name: 'No id', month: 6, year: 2026, isActive: false });
      });
    });
    const out = await page.evaluate(async (g) => {
      const okr = await import('/src/lib/okr-storage.ts');
      return JSON.parse(JSON.stringify(await okr.createGoal({ month: 6, year: 2026 }, g as never)));
    }, goal());
    const doc = await docNow(page);
    expect(ids(doc.cycles.filter((c: Loose) => typeof c.id === 'string'))).toContain(out.objective.cycleId);
  });

  test('a retried habit goal adds neither a second goal nor a second habit', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const g = {
        objectiveId: 'o-h', keyResultId: 'kr-h', habitId: 'h-h',
        objective: { title: 'Be calmer' },
        keyResult: { title: 'Meditate 10 days', mode: 'habit', targetValue: 10 },
        habit: { name: 'Meditate' },
      };
      const first = await okr.createGoal({ month: 4, year: 2026 }, g as never);
      const again = await okr.createGoal({ month: 4, year: 2026 }, g as never);
      return JSON.parse(JSON.stringify({ first, again }));
    });
    const doc = await docNow(page);
    expect(doc.habits.filter((h: Loose) => h.id === 'h-h')).toHaveLength(1);
    expect(doc.objectives.filter((o: Loose) => o.id === 'o-h')).toHaveLength(1);
    expect(doc.keyResults.filter((k: Loose) => k.id === 'kr-h')).toHaveLength(1);
    expect(out.again.habit).toMatchObject({ id: 'h-h', name: 'Meditate' });
    expect(out.again.keyResult.habitId).toBe('h-h');
  });

  test('createGoal into a cycle that is gone writes nothing and says so', async ({ page }) => {
    const before = await docNow(page);
    const out = await page.evaluate(async (g) => {
      const okr = await import('/src/lib/okr-storage.ts');
      return okr.createGoal({ cycleId: 'cycle-deleted-elsewhere' }, g as never);
    }, goal());
    expect(out).toBeNull();
    const after = await docNow(page);
    expect(after.objectives).toHaveLength(before.objectives.length);
    expect(after.keyResults).toHaveLength(before.keyResults.length);
  });

  test('a retry with the same ids adds nothing (a double click, a retried save)', async ({ page }) => {
    const g = goal({ objectiveId: 'o-fixed', keyResultId: 'kr-fixed' });
    const out = await page.evaluate(async (gg) => {
      const okr = await import('/src/lib/okr-storage.ts');
      const first = await okr.createGoal({ cycleId: 'cycle-1' }, gg as never);
      const second = await okr.createGoal({ cycleId: 'cycle-1' }, gg as never);
      return { first: first?.objective.id, second: second?.objective.id, krSecond: second?.keyResult.id };
    }, g);
    expect(out).toEqual({ first: 'o-fixed', second: 'o-fixed', krSecond: 'kr-fixed' });
    const doc = await docNow(page);
    expect(doc.objectives.filter((o: Loose) => o.id === 'o-fixed')).toHaveLength(1);
    expect(doc.keyResults.filter((k: Loose) => k.id === 'kr-fixed')).toHaveLength(1);
  });

  test('a habit goal creates the habit and links it in the same write', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const res = await okr.createGoal({ cycleId: 'cycle-1' }, {
        objective: { title: 'Be calmer' },
        keyResult: { title: 'Meditate', mode: 'habit', targetValue: 10 },
        habit: { name: 'Meditate' },
      } as never);
      return JSON.parse(JSON.stringify(res));
    });
    expect(out.habit).toMatchObject({ name: 'Meditate', status: 'want_to_form', ticks: [] });
    expect(out.keyResult).toMatchObject({ completionMode: 'habit', habitId: out.habit.id, unit: 'ticks' });
    const doc = await docNow(page);
    expect(ids(doc.habits)).toContain(out.habit.id);
    expect(doc.keyResults.find((k: Loose) => k.id === out.keyResult.id).habitId).toBe(out.habit.id);
  });

  test('an optional field left undefined does not break the write (rule 7)', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const res = await okr.createGoal({ cycleId: 'cycle-1' }, {
        objective: { title: 'No reward', reward: undefined },
        keyResult: { title: 'KR', mode: 'manual', targetValue: 100, currentValue: undefined },
      } as never);
      return res?.objective.id ?? null;
    });
    expect(out).not.toBeNull();
    const stored = (await docNow(page)).objectives.find((o: Loose) => o.id === out);
    expect(stored).not.toHaveProperty('reward');
  });

  test('appendKeyResult adds one in place, once, and refuses when its objective is gone', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const kr = {
        id: 'kr-new', objectiveId: 'obj-1', title: 'New KR', targetValue: 3, currentValue: 0, unit: 'tasks',
        confidence: 'not_set', completionMode: 'completed_tasks', order: 5,
        createdAt: '2026-05-15T00:00:00.000Z', updatedAt: '2026-05-15T00:00:00.000Z',
      };
      const first = await okr.appendKeyResult(kr as never);
      const again = await okr.appendKeyResult(kr as never);
      const orphan = await okr.appendKeyResult({ ...kr, id: 'kr-orphan', objectiveId: 'obj-gone' } as never);
      return { first: first?.map((k) => k.id), again: again?.length, orphan };
    });
    expect(out.first).toContain('kr-new');
    expect(out.again).toBe(out.first!.length);
    expect(out.orphan).toBeNull();
    expect(ids((await docNow(page)).keyResults)).not.toContain('kr-orphan');
  });

  test("ensureCycleForMonth returns the month's cycle, and creates it once", async ({ page }) => {
    const out = await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const existing = await okr.ensureCycleForMonth(4, 2026);
      const made = await okr.ensureCycleForMonth(9, 2026);
      const again = await okr.ensureCycleForMonth(9, 2026);
      return { existing: [existing.cycle.id, existing.created], made: [made.created], again: [again.cycle.id === made.cycle.id, again.created] };
    });
    expect(out).toEqual({ existing: ['cycle-1', false], made: [true], again: [true, false] });
    expect((await docNow(page)).cycles.filter((c: Loose) => c.month === 9)).toHaveLength(1);
  });

  test.describe('copyGoalsToMonth', () => {
    test('copies the goals into a month with no cycle: fresh ids, values reset, habit links kept', async ({ page }) => {
      await page.evaluate(async () => {
        await (window as any).__updateAutomergeDoc('test: a habit key result', (d: any) => {
          d.habits.push({ id: 'h-1', name: 'Read', status: 'in_progress', ticks: ['2026-05-02'], createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-01T00:00:00.000Z' });
          const kr = d.keyResults.find((k: any) => k.id === 'kr-5');
          kr.completionMode = 'habit';
          kr.habitId = 'h-1';
        });
      });
      const out = await page.evaluate(async () => {
        const okr = await import('/src/lib/okr-storage.ts');
        return JSON.parse(JSON.stringify(await okr.copyGoalsToMonth('cycle-1', 6, 2026)));
      });
      expect(out).toMatchObject({ status: 'copied', cycleCreated: true, copied: 3 });
      const doc = await docNow(page);
      const june = doc.cycles.find((c: Loose) => c.month === 6);
      const copiedGoals = doc.objectives.filter((o: Loose) => o.cycleId === june.id);
      expect(titles(copiedGoals).sort()).toEqual(['Build Engineering Culture', 'Improve Productivity', 'Ship myOKR v2.0']);
      expect(copiedGoals.every((o: Loose) => !['obj-1', 'obj-2', 'obj-3'].includes(o.id))).toBe(true);
      const copiedKrs = doc.keyResults.filter((k: Loose) => copiedGoals.some((o: Loose) => o.id === k.objectiveId));
      expect(copiedKrs).toHaveLength(6);
      expect(copiedKrs.every((k: Loose) => k.currentValue === 0 && k.confidence === 'not_set')).toBe(true);
      expect(copiedKrs.find((k: Loose) => k.title === 'Complete 10 learning sessions').habitId).toBe('h-1');
      // The source is untouched.
      expect(doc.objectives.filter((o: Loose) => o.cycleId === 'cycle-1')).toHaveLength(3);
    });

    test('reuses an empty cycle of that month instead of adding a twin', async ({ page }) => {
      await page.evaluate(async () => {
        await (window as any).__updateAutomergeDoc('test: an empty June', (d: any) => {
          d.cycles.push({ id: 'c-june', name: 'June 2026', month: 5, year: 2026, isActive: false, createdAt: '2026-05-01T00:00:00.000Z' });
        });
      });
      const out = await page.evaluate(async () => {
        const okr = await import('/src/lib/okr-storage.ts');
        return JSON.parse(JSON.stringify(await okr.copyGoalsToMonth('cycle-1', 5, 2026)));
      });
      expect(out).toMatchObject({ status: 'copied', cycleCreated: false });
      expect(out.cycle.id).toBe('c-june');
      const doc = await docNow(page);
      expect(doc.cycles.filter((c: Loose) => c.month === 5)).toHaveLength(1);
      expect(doc.objectives.filter((o: Loose) => o.cycleId === 'c-june')).toHaveLength(3);
    });

    test('refuses when the month already has goals, and adds nothing', async ({ page }) => {
      const before = await docNow(page);
      const out = await page.evaluate(async () => {
        const okr = await import('/src/lib/okr-storage.ts');
        // May already has its three goals: copying May into May must not double them.
        return JSON.parse(JSON.stringify(await okr.copyGoalsToMonth('cycle-1', 4, 2026)));
      });
      expect(out).toMatchObject({ status: 'refused', reason: 'has-goals' });
      const after = await docNow(page);
      expect(after.objectives).toHaveLength(before.objectives.length);
      expect(after.cycles).toHaveLength(before.cycles.length);
    });

    test('a source with no goals left is refused for that reason, not as a month that has goals', async ({ page }) => {
      await page.evaluate(async () => {
        await (window as any).__updateAutomergeDoc('test: an empty cycle', (d: any) => {
          d.cycles.push({ id: 'c-empty', name: 'April 2026', month: 3, year: 2026, isActive: false, createdAt: '2026-04-01T00:00:00.000Z' });
        });
      });
      const before = await docNow(page);
      const out = await page.evaluate(async () => {
        const okr = await import('/src/lib/okr-storage.ts');
        return JSON.parse(JSON.stringify(await okr.copyGoalsToMonth('c-empty', 6, 2026)));
      });
      expect(out).toMatchObject({ status: 'refused', reason: 'nothing-to-copy' });
      expect((await docNow(page)).cycles).toHaveLength(before.cycles.length); // no cycle was made for nothing
    });

    test('countMonthGoals reads what the doc holds now', async ({ page }) => {
      const counts = await page.evaluate(async () => {
        const okr = await import('/src/lib/okr-storage.ts');
        const before = [await okr.countMonthGoals(4, 2026), await okr.countMonthGoals(6, 2026)];
        await okr.copyGoalsToMonth('cycle-1', 6, 2026);
        return [...before, await okr.countMonthGoals(6, 2026)];
      });
      expect(counts).toEqual([3, 0, 3]); // May has its three goals, July none until the copy
    });

    test('says so when the source cycle is gone, and writes nothing', async ({ page }) => {
      const before = await docNow(page);
      const out = await page.evaluate(async () => {
        const okr = await import('/src/lib/okr-storage.ts');
        return okr.copyGoalsToMonth('cycle-gone', 6, 2026);
      });
      expect(out.status).toBe('source-missing');
      expect((await docNow(page)).cycles).toHaveLength(before.cycles.length);
    });

    test('a goal with no description or reward copies without breaking the write (rule 7)', async ({ page }) => {
      const out = await page.evaluate(async () => {
        const okr = await import('/src/lib/okr-storage.ts');
        return (await okr.copyGoalsToMonth('cycle-1', 8, 2026)).status;
      });
      expect(out).toBe('copied');
      const doc = await docNow(page);
      const copied = doc.objectives.filter((o: Loose) => !['obj-1', 'obj-2', 'obj-3'].includes(o.id));
      expect(copied.every((o: Loose) => !('description' in o) && !('reward' in o))).toBe(true);
    });
  });

  test('ensureCyclesExist, with no cycle yet, adds the defaults in place', async ({ page }) => {
    // An empty list that another device then pushes to must keep that push.
    await page.evaluate(async () => {
      await (window as any).__updateAutomergeDoc('test: no cycles', (d: any) => {
        d.cycles.splice(0, d.cycles.length);
      });
    });
    const base = await baseBytes(page);
    const phone = onThePhone(base, (d) => {
      d.cycles.push({ id: 'c-phone', name: 'May 2026', month: 4, year: 2026, isActive: false, createdAt: AT });
    });

    await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      await okr.ensureCyclesExist();
    });
    await mergeRemote(page, phone);
    const cycles = (await docNow(page)).cycles;
    expect(ids(cycles)).toContain('c-phone');
    expect(cycles.length).toBeGreaterThanOrEqual(3); // the phone's cycle and the two defaults
  });

  test('ensureCyclesExist creates the list when the doc has none', async ({ page }) => {
    await page.evaluate(async () => {
      await (window as any).__updateAutomergeDoc('test: no cycles list at all', (d: any) => {
        delete d.cycles;
      });
    });
    const count = await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      return (await okr.ensureCyclesExist()).length;
    });
    expect(count).toBeGreaterThanOrEqual(2); // the defaults: this month and the next
    const doc = await docNow(page);
    expect(Array.isArray(doc.cycles)).toBe(true);
    expect(doc.cycles.every((c: Loose) => typeof c.id === 'string' && c.id !== '')).toBe(true);
  });

  test('ensureCyclesExist leaves cycles that exist alone', async ({ page }) => {
    const before = await baseBytes(page);
    await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      await okr.ensureCyclesExist();
    });
    const after = await baseBytes(page);
    expect(after).toEqual(before);
  });
});

// The writers only Day plan uses (First-Win and Copy) have no screen to drive here, so they
// get the same two-device proof directly: what the phone pushed to the same lists survives.
test.describe('Day plan writers keep what another device added (rule 11)', () => {
  test('createGoal for a month with no cycle keeps a cycle, a goal and a key result the phone added', async ({ page }) => {
    await open(page);
    const base = await baseBytes(page);
    const phone = onThePhone(base, (d) => {
      d.cycles.push({ id: 'c-phone', name: 'October 2026', month: 9, year: 2026, isActive: false, createdAt: AT });
      d.objectives.push({ id: 'o-phone', cycleId: 'c-phone', title: 'From the phone', order: 0, createdAt: AT });
      d.keyResults.push(phoneKr('kr-phone', 'o-phone'));
    });
    await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      await okr.createGoal({ month: 7, year: 2026 }, {
        objective: { title: 'Made here' },
        keyResult: { title: 'KR here', mode: 'completed_tasks', targetValue: 5 },
      } as never);
    });

    await mergeRemote(page, phone);
    const doc = await docNow(page);
    expect(doc.cycles.map((c: Loose) => c.name)).toEqual(expect.arrayContaining(['August 2026', 'October 2026']));
    expect(titles(doc.objectives)).toEqual(expect.arrayContaining(['Made here', 'From the phone']));
    expect(ids(doc.keyResults)).toContain('kr-phone');
    expect(titles(doc.keyResults)).toContain('KR here');
  });

  test('copyGoalsToMonth keeps what the phone added to the source cycle', async ({ page }) => {
    await open(page);
    const base = await baseBytes(page);
    const phone = onThePhone(base, (d) => {
      d.objectives.push({ id: 'o-phone', cycleId: 'cycle-1', title: 'From the phone', order: 9, createdAt: AT });
      d.keyResults.push(phoneKr('kr-phone', 'o-phone'));
    });
    await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      await okr.copyGoalsToMonth('cycle-1', 6, 2026);
    });

    await mergeRemote(page, phone);
    const doc = await docNow(page);
    expect(ids(doc.objectives)).toContain('o-phone');
    expect(ids(doc.keyResults)).toContain('kr-phone');
    expect(doc.objectives).toHaveLength(7); // 3 seeded, 3 copied, 1 from the phone
  });

  test('createGoal keeps a habit the phone added, next to its own', async ({ page }) => {
    await open(page);
    const base = await baseBytes(page);
    const phone = onThePhone(base, (d) => {
      d.habits.push({ id: 'h-phone', name: 'From the phone', status: 'in_progress', ticks: [], createdAt: AT, updatedAt: AT });
    });
    await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      await okr.createGoal({ month: 4, year: 2026 }, {
        objectiveId: 'o-h', keyResultId: 'kr-h', habitId: 'h-h',
        objective: { title: 'Be calmer' },
        keyResult: { title: 'Meditate 10 days', mode: 'habit', targetValue: 10 },
        habit: { name: 'Meditate' },
      } as never);
    });
    await mergeRemote(page, phone);
    const doc = await docNow(page);
    expect(ids(doc.habits)).toEqual(expect.arrayContaining(['h-phone', 'h-h']));
    expect(doc.keyResults.find((k: Loose) => k.id === 'kr-h').habitId).toBe('h-h');
  });

  test('appendKeyResult keeps a key result the phone added', async ({ page }) => {
    await open(page);
    const base = await baseBytes(page);
    const phone = onThePhone(base, (d) => { d.keyResults.push(phoneKr('kr-phone', 'obj-1')); });
    await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      await okr.appendKeyResult({
        id: 'kr-here', objectiveId: 'obj-1', title: 'KR here', targetValue: 3, currentValue: 0, unit: 'tasks',
        confidence: 'not_set', completionMode: 'completed_tasks', order: 7, createdAt: '2026-05-15T00:00:00.000Z', updatedAt: '2026-05-15T00:00:00.000Z',
      } as never);
    });
    await mergeRemote(page, phone);
    expect(ids((await docNow(page)).keyResults)).toEqual(expect.arrayContaining(['kr-phone', 'kr-here']));
  });
});

test.describe('the writers pick a month the way the screens do', () => {
  test('a newer twin whose only goal has no usable id still counts as the one that has goals', async ({ page }) => {
    await open(page);
    await page.evaluate(async () => {
      await (window as any).__updateAutomergeDoc('test: twins, the newer one holding a goal with no id', (d: any) => {
        d.cycles.push({ id: 'c-twin-a', name: 'August 2026', month: 7, year: 2026, isActive: false, createdAt: '2026-05-01T00:00:00.000Z' });
        d.cycles.push({ id: 'c-twin-b', name: 'August 2026', month: 7, year: 2026, isActive: false, createdAt: '2026-05-02T00:00:00.000Z' });
        d.objectives.push({ id: '', cycleId: 'c-twin-b', title: 'A goal written with no id', order: 0, createdAt: '2026-05-02T00:00:00.000Z' });
      });
    });
    const out = await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const { pickMonthCycle } = await import('/src/lib/month-cycle.ts');
      const reader = pickMonthCycle(await okr.loadCycles(), 7, 2026, await okr.loadObjectives())?.id;
      const writer = (await okr.ensureCycleForMonth(7, 2026)).cycle.id;
      return { reader, writer };
    });
    expect(out.reader).toBe('c-twin-b'); // the screens show a goal under it
    expect(out.writer).toBe(out.reader); // so a write must not flip to the other twin and hide it
  });
});

test.describe('twin cycles at the writers', () => {
  // The empty twin comes FIRST in the list, so a writer that takes the first cycle of the month picks it.
  test.beforeEach(async ({ page }) => {
    await open(page);
    await page.evaluate(async () => {
      await (window as any).__updateAutomergeDoc('test: an empty May twin, first in the list', (d: any) => {
        d.cycles.unshift({ id: 'c-may-twin', name: 'May 2026', month: 4, year: 2026, isActive: false, createdAt: '2026-01-01T00:00:00.000Z' });
      });
    });
  });

  test('createGoal for a month goes to the twin that has goals', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      return JSON.parse(JSON.stringify(await okr.createGoal({ month: 4, year: 2026 }, {
        objective: { title: 'Added' }, keyResult: { title: 'Its key result', mode: 'manual', targetValue: 5 },
      } as never)));
    });
    expect(out.cycle.id).toBe('cycle-1');
    expect(out.objective.cycleId).toBe('cycle-1');
  });

  test('a copy into a month is refused when ANY of its twins has goals', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      return JSON.parse(JSON.stringify(await okr.copyGoalsToMonth('cycle-1', 4, 2026)));
    });
    expect(out).toMatchObject({ status: 'refused', reason: 'has-goals' });
    expect((await docNow(page)).objectives.filter((o: Loose) => o.cycleId === 'c-may-twin')).toHaveLength(0);
  });
});

test.describe('twin cycles: two devices each created the cycle of a month before syncing', () => {
  test('the picker takes the same cycle of a month, whichever side merged first', async ({ page }) => {
    await open(page);
    const base = await baseBytes(page);
    // The phone created June 2026 earlier than this device does.
    const phone = onThePhone(base, (d) => {
      d.cycles.push({ id: 'c-phone-june', name: 'June 2026', month: 5, year: 2026, isActive: false, createdAt: '2026-05-12T00:00:00.000Z' });
    });
    await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      await okr.ensureCycleForMonth(5, 2026);
    });
    await mergeRemote(page, phone);

    const picked = await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const { pickMonthCycle } = await import('/src/lib/month-cycle.ts');
      const cycles = await okr.loadCycles();
      const objectives = await okr.loadObjectives();
      return {
        june: cycles.filter((c) => c.month === 5).length,
        picked: pickMonthCycle(cycles, 5, 2026, objectives)?.id,
        reversed: pickMonthCycle([...cycles].reverse(), 5, 2026, objectives)?.id,
      };
    });
    expect(picked.june).toBe(2);
    expect(picked.picked).toBe('c-phone-june'); // the older one
    expect(picked.reversed).toBe(picked.picked);
  });

  test('resolveCurrentCycle takes the twin that has goals', async ({ page }) => {
    await open(page);
    await page.evaluate(async () => {
      await (window as any).__updateAutomergeDoc('test: a May twin that is older but empty', (d: any) => {
        d.cycles.push({ id: 'c-may-twin', name: 'May 2026', month: 4, year: 2026, isActive: false, createdAt: '2026-01-01T00:00:00.000Z' });
      });
    });
    const picked = await page.evaluate(async () => {
      const okr = await import('/src/lib/okr-storage.ts');
      const cycles = await okr.loadCycles();
      const objectives = await okr.loadObjectives();
      return { withGoals: okr.resolveCurrentCycle(cycles, objectives)?.id, active: (await okr.getActiveCycle())?.id };
    });
    // 'cycle-1' has the three seeded goals, so it wins over the older empty twin.
    expect(picked).toEqual({ withGoals: 'cycle-1', active: 'cycle-1' });
  });
});
