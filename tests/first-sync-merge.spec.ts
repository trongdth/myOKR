import { test, expect, type Page } from '@playwright/test';
import * as Automerge from '@automerge/automerge';

// Regression (persistence rule 6, "the merge lottery"): a device whose doc shares
// no history with the Dropbox doc (a new device's first sync, or a remote that
// another device rebuilt by compaction) used to go through a plain
// Automerge.merge. Every root key (cycles, tasks, habits, ...) is then a conflict
// between two independent `put`s, and the one with the higher op id wins. The
// loser's list stays in the doc but becomes invisible, so a whole list of cloud
// items could vanish on the first sync.
//
// The cloud doc below gets the lowest possible actor id and low op counters, so
// the app's own (freshly migrated) lists win every root conflict on unpatched
// code: the failure is deterministic instead of a coin flip.

const CLOUD_ACTOR = '00'.repeat(16);
const AT = '2031-01-01T00:00:00.000Z';

type Loose = Record<string, any>;

/** A long-lived cloud doc: root keys assigned once, then filled in place. */
function cloudDoc(build: (d: Loose) => void): number[] {
  let doc = Automerge.change(Automerge.init<Loose>({ actor: CLOUD_ACTOR }), (d) => {
    d.cycles = [];
    d.objectives = [];
    d.keyResults = [];
    d.reviews = [];
    d.tasks = [];
    d.history = [];
    d.habits = [];
    d.settings = { focusDuration: 33 };
    d.walkthroughState = 'seen'; // the mock seed is 'dismissed'
    d.timerState = null;
  });
  doc = Automerge.change(doc, build);
  return Array.from(Automerge.save(doc));
}

function cloudTask(id: string, title: string): Loose {
  return {
    id, title, estimatedPomodoros: 2, completedPomodoros: 0, isCompleted: false,
    category: 'do', bucket: 'today', createdAt: AT, todos: [], comments: [],
  };
}

function cloudHabit(id: string, name: string): Loose {
  return { id, name, status: 'in_progress', ticks: [], createdAt: AT, updatedAt: AT };
}

async function waitForApp(page: Page) {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('text=Loading...')).toHaveCount(0, { timeout: 10000 });
}

async function mergeRemote(page: Page, bytes: number[]) {
  await page.evaluate(async (b) => {
    await (window as any).__mergeExternalBinary(new Uint8Array(b));
  }, bytes);
}

/** The app's current doc as plain JSON. */
async function snapshot(page: Page): Promise<Loose> {
  return page.evaluate(async () => JSON.parse(JSON.stringify(await (window as any).__getAutomergeDoc())));
}

const ids = (list: Array<{ id: string }>) => list.map((x) => x.id).sort();

/** A file of the mocked app data folder (the fs mock keeps files in localStorage as base64). */
async function mockFile(page: Page, name: string): Promise<Uint8Array | null> {
  const b64 = await page.evaluate((key) => localStorage.getItem(key), `mock_fs_${name}`);
  return b64 === null ? null : new Uint8Array(Buffer.from(b64, 'base64'));
}

/** Document chunks in the persisted file: one snapshot, never a snapshot plus appended foreign chunks (rule 4). */
async function persistedChunks(page: Page): Promise<number> {
  const bytes = (await mockFile(page, 'myokr-data.automerge')) ?? new Uint8Array();
  let count = 0;
  for (let i = 0; i <= bytes.length - 4; i++) {
    if (bytes[i] === 0x85 && bytes[i + 1] === 0x6f && bytes[i + 2] === 0x4a && bytes[i + 3] === 0x83) count++;
  }
  return count;
}

test.describe('first sync with a doc that shares no history (rule 6 regression)', () => {
  test('keeps every cloud item and every local item', async ({ page }) => {
    await waitForApp(page);
    // The user already made a habit on this device before connecting sync.
    await page.evaluate(async (at) => {
      const habit = await import('/src/lib/habit-storage.ts');
      await habit.addHabit({ id: 'h-local', name: 'Local habit', status: 'want_to_form', ticks: [], createdAt: at, updatedAt: at });
    }, AT);

    const remote = cloudDoc((d) => {
      d.habits.push(cloudHabit('h-cloud-1', 'Read'), cloudHabit('h-cloud-2', 'Walk'));
      d.tasks.push(cloudTask('t-cloud', 'Cloud task'));
      d.cycles.push({ id: 'c-cloud', name: 'January 2031', month: 0, year: 2031, isActive: false, createdAt: AT });
      d.objectives.push({ id: 'o-cloud', cycleId: 'c-cloud', title: 'Cloud goal', order: 0, createdAt: AT });
      d.keyResults.push({
        id: 'kr-cloud', objectiveId: 'o-cloud', title: 'Cloud KR', targetValue: 10, currentValue: 0, unit: 'ticks',
        confidence: 'not_set', completionMode: 'manual', order: 0, createdAt: AT, updatedAt: AT,
      });
    });
    await mergeRemote(page, remote);

    const doc = await snapshot(page);
    // Cloud items survive...
    expect(ids(doc.habits)).toEqual(['h-cloud-1', 'h-cloud-2', 'h-local']);
    expect(ids(doc.tasks)).toContain('t-cloud');
    expect(ids(doc.cycles)).toContain('c-cloud');
    expect(ids(doc.objectives)).toContain('o-cloud');
    expect(ids(doc.keyResults)).toContain('kr-cloud');
    // ...and so do the items this device already had (the mock seed).
    expect(ids(doc.tasks)).toEqual(expect.arrayContaining(['task-1', 'task-6']));
    expect(ids(doc.objectives)).toEqual(expect.arrayContaining(['obj-1', 'obj-2', 'obj-3']));
    expect(ids(doc.keyResults)).toEqual(expect.arrayContaining(['kr-1', 'kr-4']));
    expect(ids(doc.cycles)).toContain('cycle-1');
  });

  test("the cloud's settings and walkthrough state win", async ({ page }) => {
    await waitForApp(page);
    const before = await snapshot(page);
    expect(before.settings.focusDuration).not.toBe(33);

    await mergeRemote(page, cloudDoc(() => {}));

    const doc = await snapshot(page);
    expect(doc.settings.focusDuration).toBe(33);
    expect(doc.walkthroughState).toBe('seen');
  });

  test('a cycle for the same month is adopted, and local goals move under it', async ({ page }) => {
    await waitForApp(page);
    const local = await snapshot(page);
    const { month, year } = local.cycles[0];

    const remote = cloudDoc((d) => {
      d.cycles.push({ id: 'c-cloud-same', name: 'Same month', month, year, isActive: true, createdAt: AT });
      d.objectives.push({ id: 'o-cloud-same', cycleId: 'c-cloud-same', title: 'Cloud goal', order: 0, createdAt: AT });
    });
    await mergeRemote(page, remote);

    const doc = await snapshot(page);
    // One cycle for that month, not a twin.
    const sameMonth = doc.cycles.filter((c: Loose) => c.month === month && c.year === year);
    expect(sameMonth.map((c: Loose) => c.id)).toEqual(['c-cloud-same']);
    // The goals made on this device follow it; none is orphaned.
    const byId = new Map<string, Loose>(doc.objectives.map((o: Loose) => [o.id, o]));
    for (const id of ['obj-1', 'obj-2', 'obj-3', 'o-cloud-same']) {
      expect(byId.get(id)?.cycleId).toBe('c-cloud-same');
    }
    const cycleIds = new Set<string>(doc.cycles.map((c: Loose) => c.id));
    expect(doc.objectives.every((o: Loose) => cycleIds.has(o.cycleId))).toBe(true);
  });

  test('sessions from both devices are kept, on a shared day and on a day only one has', async ({ page }) => {
    await waitForApp(page);
    const local = await snapshot(page);
    const sharedDay: Loose = local.history[local.history.length - 1];
    const localOnlyFocus = sharedDay.sessions.filter((s: Loose) => s.type === 'focus').length;
    const cloudSession = {
      startedAt: `${sharedDay.date}T03:00:00.000Z`, endedAt: `${sharedDay.date}T03:25:00.000Z`, type: 'focus', completed: true,
    };
    const cloudOnlyDay = {
      date: '2020-01-01', completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0,
      sessions: [{ startedAt: '2020-01-01T09:00:00.000Z', endedAt: '2020-01-01T09:25:00.000Z', type: 'focus', completed: true }],
    };

    const remote = cloudDoc((d) => {
      d.history.push({ date: sharedDay.date, completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0, sessions: [cloudSession] });
      d.history.push(cloudOnlyDay);
    });
    await mergeRemote(page, remote);

    const doc = await snapshot(page);
    const merged: Loose = doc.history.find((r: Loose) => r.date === sharedDay.date);
    expect(merged.sessions).toHaveLength(sharedDay.sessions.length + 1);
    expect(merged.sessions).toEqual(expect.arrayContaining([cloudSession, ...sharedDay.sessions]));
    // The day's totals add up: the cloud's pomodoro plus the ones run here.
    expect(merged.completedPomodoros).toBe(1 + localOnlyFocus);
    expect(doc.history.find((r: Loose) => r.date === '2020-01-01')).toMatchObject({ completedPomodoros: 1, totalFocusMinutes: 25 });
    expect(doc.history.filter((r: Loose) => r.date === sharedDay.date)).toHaveLength(1);
  });

  test('after the first sync the doc shares history, so later edits merge field by field', async ({ page }) => {
    await waitForApp(page);
    const remote = cloudDoc((d) => {
      d.habits.push(cloudHabit('h-cloud-1', 'Read'));
    });
    await mergeRemote(page, remote);

    // This device ticks the habit (in place)...
    await page.evaluate(async () => {
      const habit = await import('/src/lib/habit-storage.ts');
      await habit.setHabitTick('h-cloud-1', '2031-01-05', true);
    });
    // ...while the other device renames it, on top of the doc it already uploaded.
    let phone = Automerge.load<Loose>(new Uint8Array(remote));
    phone = Automerge.change(phone, (d) => {
      d.habits.find((h: Loose) => h.id === 'h-cloud-1').name = 'Read 20 pages';
    });
    await mergeRemote(page, Array.from(Automerge.save(phone)));

    const doc = await snapshot(page);
    const habit = doc.habits.find((h: Loose) => h.id === 'h-cloud-1');
    expect(habit.name).toBe('Read 20 pages');
    expect(habit.ticks).toContain('2031-01-05');
    // Syncing the same remote again changes nothing.
    await mergeRemote(page, remote);
    expect(ids((await snapshot(page)).habits)).toEqual(['h-cloud-1']);
  });

  test("this device's file is kept as it was before the fold", async ({ page }) => {
    await waitForApp(page);
    expect(await mockFile(page, 'myokr-data.automerge.pre-fold.bak')).toBeNull();
    await mergeRemote(page, cloudDoc((d) => { d.tasks.push(cloudTask('t-cloud', 'Cloud task')); }));

    const kept = await mockFile(page, 'myokr-data.automerge.pre-fold.bak');
    expect(kept).not.toBeNull();
    const before = Automerge.load<Loose>(kept!);
    const taskIds = before.tasks.map((t: Loose) => t.id);
    expect(taskIds).toContain('task-1');
    expect(taskIds).not.toContain('t-cloud');
  });

  test('the merged doc is saved as one snapshot', async ({ page }) => {
    await waitForApp(page);
    await mergeRemote(page, cloudDoc((d) => { d.habits.push(cloudHabit('h-cloud-1', 'Read')); }));
    expect(await persistedChunks(page)).toBe(1);
  });

  test('a fold that fails changes nothing and says so, instead of plain-merging', async ({ page }) => {
    await waitForApp(page);
    // A 64-bit integer reads back as a BigInt, which a JSON copy cannot take: the fold throws.
    await page.evaluate(async () => {
      await (window as any).__updateAutomergeDoc('test: add a value the fold cannot copy', (d: any) => {
        d.unclonable = BigInt('4611686018427387904');
      });
    });
    const tasksBefore = await page.evaluate(async () => (await (window as any).__getAutomergeDoc()).tasks.length);

    const remote = cloudDoc((d) => { d.tasks.push(cloudTask('t-cloud', 'Cloud task')); });
    const message = await page.evaluate(async (bytes) => {
      try {
        await (window as any).__mergeExternalBinary(new Uint8Array(bytes));
        return null;
      } catch (e) {
        return String(e);
      }
    }, remote);

    expect(message).toContain("Could not combine the cloud data with this device's data, so nothing was changed");
    const after = await page.evaluate(async () => {
      const doc = await (window as any).__getAutomergeDoc();
      return { tasks: doc.tasks.length, hasCloudTask: doc.tasks.some((t: any) => t.id === 't-cloud') };
    });
    expect(after).toEqual({ tasks: tasksBefore, hasCloudTask: false });
  });
});

// The ordinary sync, where both devices descend from one doc, must keep merging field by field:
// the remote winning same-id items is only for docs with no history in common.
test.describe('a merge with shared history is unchanged', () => {
  test('both sides keep their edits to the same habit, and the result is one snapshot', async ({ page }) => {
    await waitForApp(page);
    await page.evaluate(async (at) => {
      const habit = await import('/src/lib/habit-storage.ts');
      await habit.addHabit({ id: 'h-base', name: 'Read', status: 'in_progress', ticks: [], createdAt: at, updatedAt: at });
    }, AT);
    const base: number[] = await page.evaluate(async () => {
      const store = await import('/src/lib/automerge-storage.ts');
      return Array.from(await store.getAutomergeBinary());
    });

    // The other device renames the habit on top of the doc this device uploaded...
    let phone = Automerge.load<Loose>(new Uint8Array(base));
    phone = Automerge.change(phone, (d) => {
      d.habits.find((h: Loose) => h.id === 'h-base').name = 'Read 20 pages';
    });
    // ...while this device ticks it.
    await page.evaluate(async () => {
      const habit = await import('/src/lib/habit-storage.ts');
      await habit.setHabitTick('h-base', '2031-01-05', true);
    });
    await mergeRemote(page, Array.from(Automerge.save(phone)));

    const habit = (await snapshot(page)).habits.find((h: Loose) => h.id === 'h-base');
    expect(habit).toMatchObject({ name: 'Read 20 pages', ticks: ['2031-01-05'] });
    expect(await persistedChunks(page)).toBe(1);
    // Only a fold keeps the pre-fold file; an ordinary merge leaves it alone.
    expect(await mockFile(page, 'myokr-data.automerge.pre-fold.bak')).toBeNull();
  });
});
