import { test, expect, type Page } from '@playwright/test';
import * as Automerge from '@automerge/automerge';

test.describe('Habit Storage & Schema', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
  });

  test('initializes with habits as an empty array and allows save/load', async ({ page }) => {
    const habitsInitial = await page.evaluate(async () => {
      const doc = await (window as any).__getAutomergeDoc();
      return doc.habits || [];
    });
    expect(habitsInitial).toEqual([]);

    const savedHabits = await page.evaluate(async () => {
      const updateDoc = (window as any).__updateAutomergeDoc;
      await updateDoc('Add test habit', (d: any) => {
        d.habits = [{
          id: 'habit-1',
          name: 'Read Books',
          status: 'want_to_form',
          ticks: ['2026-07-12', '2026-07-10'], // Unsorted
          order: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }];
      });
      const doc = await (window as any).__getAutomergeDoc();
      return doc.habits;
    });

    expect(savedHabits).toBeDefined();
    expect(savedHabits.length).toBe(1);
    expect(savedHabits[0].id).toBe('habit-1');
  });

  test('correctly auto-counts habit ticks based on KR cycle month and end dates', async ({ page }) => {
    const result = await page.evaluate(() => {
      const getVal = (window as any).__getEffectiveCurrentValue;
      const getValAsOf = (window as any).__getEffectiveCurrentValueAsOf;
      const isTickInMonth = (window as any).__isTickInCycleMonth;

      if (!getVal || !getValAsOf || !isTickInMonth) {
        throw new Error('Calculation functions not exposed on window');
      }

      // 1. Test isTickInCycleMonth
      const isJuneTick = isTickInMonth('2026-06-02', 5, 2026); // June is month 5 (0-indexed)
      const isJulyTick = isTickInMonth('2026-07-02', 5, 2026);

      // 2. Test getEffectiveCurrentValue
      const cycle = { id: 'cycle-1', name: 'June 2026', month: 5, year: 2026, isActive: true, createdAt: '' };
      const objective = { id: 'obj-1', cycleId: 'cycle-1', title: 'Test Obj', order: 0, createdAt: '' };
      const kr = {
        id: 'kr-1',
        objectiveId: 'obj-1',
        title: 'Habit KR',
        targetValue: 10,
        currentValue: 0,
        unit: 'ticks',
        confidence: 'not_set' as const,
        completionMode: 'habit' as const,
        habitId: 'habit-test',
        order: 0,
        createdAt: '',
        updatedAt: ''
      };

      const habit = {
        id: 'habit-test',
        name: 'Exercise',
        status: 'in_progress' as const,
        ticks: ['2026-06-02', '2026-06-15', '2026-07-01'], // 2 in June, 1 in July
        order: 0,
        createdAt: '',
        updatedAt: ''
      };

      const valFull = getVal(kr, [], 25, [habit], [objective], [cycle]);
      const valAsOfJune10 = getValAsOf(kr, [], [], '2026-06-10', 25, [habit], [objective], [cycle]);

      return {
        isJuneTick,
        isJulyTick,
        valFull,
        valAsOfJune10
      };
    });

    expect(result.isJuneTick).toBe(true);
    expect(result.isJulyTick).toBe(false);
    expect(result.valFull).toBe(2); // '2026-06-02' and '2026-06-15'
    expect(result.valAsOfJune10).toBe(1); // Only '2026-06-02' (<= '2026-06-10')
  });
});

// ===== Rule 11 habit writes: one habit changes in place, never a root-array overwrite =====

type HabitDoc = { habits: Array<{ id: string; name: string; status: string; ticks: string[] }> };
const HABIT_NOW = '2026-05-20T12:00:00.000Z';

async function seedHabits(page: Page, habits: Array<Record<string, unknown>>): Promise<number[]> {
  return page.evaluate(async (seed) => {
    const habit = await import('/src/lib/habit-storage.ts');
    const store = await import('/src/lib/automerge-storage.ts');
    await habit.saveHabits(seed as never);
    return Array.from(await store.getAutomergeBinary());
  }, habits);
}

/** The other device renames `habitId` in place, without seeing this device's write. */
function renamedOnOtherDevice(base: number[], habitId: string, name: string): number[] {
  let remote = Automerge.load<HabitDoc>(new Uint8Array(base));
  remote = Automerge.change(remote, d => {
    const h = d.habits.find(x => x.id === habitId);
    if (h) h.name = name;
  });
  return Array.from(Automerge.save(remote));
}

async function mergeAndLoad(page: Page, remoteBytes: number[]) {
  return page.evaluate(async (bytes) => {
    const habit = await import('/src/lib/habit-storage.ts');
    await (window as unknown as { __mergeExternalBinary: (b: Uint8Array) => Promise<Uint8Array> })
      .__mergeExternalBinary(new Uint8Array(bytes));
    return habit.loadHabits();
  }, remoteBytes);
}

const READ = { id: 'h-read', name: 'Read', status: 'in_progress', ticks: ['2026-05-18'], createdAt: HABIT_NOW, updatedAt: HABIT_NOW };

test.describe('habit write helpers (rule 11 — in place)', () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(new Date(HABIT_NOW));
    await page.addInitScript(() => {
      window.localStorage.setItem('myokr_walkthrough_state', '"seen"');
    });
    await page.goto('/');
    await page.waitForLoadState('networkidle');
  });

  test('setHabitTick keeps an edit another device made to the same habit list', async ({ page }) => {
    const base = await seedHabits(page, [READ]);
    const remoteBytes = renamedOnOtherDevice(base, 'h-read', 'Read 20 pages');

    await page.evaluate(async () => {
      const habit = await import('/src/lib/habit-storage.ts');
      await habit.setHabitTick('h-read', '2026-05-20', true);
    });
    const habits = await mergeAndLoad(page, remoteBytes);

    expect(habits).toHaveLength(1);
    expect(habits[0].name).toBe('Read 20 pages');
    expect(habits[0].ticks).toEqual(['2026-05-18', '2026-05-20']);
  });

  test('setHabitTick is idempotent and sorted: ticking twice keeps one tick, unticking removes it', async ({ page }) => {
    await seedHabits(page, [READ]);
    const result = await page.evaluate(async () => {
      const habit = await import('/src/lib/habit-storage.ts');
      await habit.setHabitTick('h-read', '2026-05-19', true);
      const twice = await habit.setHabitTick('h-read', '2026-05-19', true);
      const unticked = await habit.setHabitTick('h-read', '2026-05-18', false);
      return { twice: twice[0].ticks, unticked: unticked[0].ticks };
    });

    expect(result.twice).toEqual(['2026-05-18', '2026-05-19']);
    expect(result.unticked).toEqual(['2026-05-19']);
  });

  test('setHabitTick on a missing habit changes nothing and never creates the habits list', async ({ page }) => {
    const habitsAfter = await page.evaluate(async () => {
      const w = window as unknown as {
        __updateAutomergeDoc: (msg: string, fn: (d: Record<string, unknown>) => void) => Promise<void>;
        __getAutomergeDoc: () => Promise<Record<string, unknown>>;
      };
      await w.__updateAutomergeDoc('Drop habits for test', d => { delete d.habits; });
      const habit = await import('/src/lib/habit-storage.ts');
      await habit.setHabitTick('h-missing', '2026-05-20', true);
      const doc = await w.__getAutomergeDoc();
      return doc.habits;
    });

    expect(habitsAfter).toBeUndefined();
  });

  test('setHabitStatus changes only that habit and keeps an edit from another device', async ({ page }) => {
    const base = await seedHabits(page, [READ]);
    const remoteBytes = renamedOnOtherDevice(base, 'h-read', 'Read 20 pages');

    await page.evaluate(async () => {
      const habit = await import('/src/lib/habit-storage.ts');
      await habit.setHabitStatus('h-read', 'formed');
    });
    const habits = await mergeAndLoad(page, remoteBytes);

    expect(habits[0]).toMatchObject({ name: 'Read 20 pages', status: 'formed', ticks: ['2026-05-18'] });
  });

  test('addHabit appends in place, keeps an edit from another device, and never duplicates an id', async ({ page }) => {
    const base = await seedHabits(page, [READ]);
    const remoteBytes = renamedOnOtherDevice(base, 'h-read', 'Read 20 pages');

    await page.evaluate(async (now) => {
      const habit = await import('/src/lib/habit-storage.ts');
      const walk = { id: 'h-walk', name: 'Walk', status: 'want_to_form', ticks: [], createdAt: now, updatedAt: now } as const;
      await habit.addHabit({ ...walk, ticks: [] });
      await habit.addHabit({ ...walk, ticks: [] });
    }, HABIT_NOW);
    const habits = await mergeAndLoad(page, remoteBytes);

    expect(habits.map(h => h.id)).toEqual(['h-read', 'h-walk']);
    expect(habits[0].name).toBe('Read 20 pages');
  });
});
