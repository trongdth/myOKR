import { test, expect } from '@playwright/test';
import * as Automerge from '@automerge/automerge';
import { readFileSync } from 'node:fs';
import { foldLocalIntoRemote, sharesHistory } from '../src/lib/foreign-merge';

// Pure-Node tests for the merge used when two docs share no history (a new
// device's first sync, or a remote another device rebuilt by compaction). The
// app-level regression lives in first-sync-merge.spec.ts.

type Loose = Record<string, any>;

const AT = '2031-01-01T00:00:00.000Z';
const EMPTY: Loose = {
  cycles: [], objectives: [], keyResults: [], reviews: [], tasks: [], history: [], habits: [],
  settings: { focusDuration: 25 }, walkthroughState: 'not_seen', timerState: null,
};

/** A doc made by one change from `init` (so it has its own root puts), then edited in place. */
function docOf(actor: string, init: Loose, edit?: (d: Loose) => void): Automerge.Doc<Loose> {
  let doc = Automerge.change(Automerge.init<Loose>({ actor }), (d) => {
    for (const [k, v] of Object.entries(init)) d[k] = JSON.parse(JSON.stringify(v));
  });
  if (edit) doc = Automerge.change(doc, edit);
  return doc;
}

const REMOTE_ACTOR = '00'.repeat(16);
const LOCAL_ACTOR = 'ff'.repeat(16);
const remoteOf = (edit?: (d: Loose) => void, init: Loose = EMPTY) => docOf(REMOTE_ACTOR, init, edit);
const localOf = (edit?: (d: Loose) => void, init: Loose = EMPTY) => docOf(LOCAL_ACTOR, init, edit);
const fold = (local: Automerge.Doc<Loose>, remote: Automerge.Doc<Loose>) =>
  foldLocalIntoRemote(Automerge, local as any, remote as any) as unknown as Automerge.Doc<Loose>;
const plain = (doc: unknown): Loose => JSON.parse(JSON.stringify(doc));
const ids = (list: Array<{ id: string }>) => list.map((x) => x.id);

const habit = (id: string, name = id): Loose => ({ id, name, status: 'in_progress', ticks: [], createdAt: AT, updatedAt: AT });
const task = (id: string): Loose => ({
  id, title: id, estimatedPomodoros: 1, completedPomodoros: 0, isCompleted: false, category: 'do', createdAt: AT, todos: [], comments: [],
});
const cycle = (id: string, month: number, year: number): Loose => ({ id, name: `${year}-${month}`, month, year, isActive: false, createdAt: AT });
const objective = (id: string, cycleId: string, order = 0): Loose => ({ id, cycleId, title: id, order, createdAt: AT });
const focus = (date: string, hour: number): Loose => ({
  startedAt: `${date}T${String(hour).padStart(2, '0')}:00:00.000Z`,
  endedAt: `${date}T${String(hour).padStart(2, '0')}:25:00.000Z`,
  type: 'focus', completed: true,
});

// The mobile app gives a record it finds without an id one derived from its
// content (mobile/rust/src/legacy_ids.rs). Both apps are pinned to these vectors.
const LEGACY_VECTORS: Array<{ name: string; tasks: Loose[]; expected: Array<{ id: string }> }> = JSON.parse(
  readFileSync('mobile/rust/tests/fixtures/legacy_id_vectors.json', 'utf-8'),
);

test.describe('legacy tasks the mobile app gave an id', () => {
  const holding = (tasks: Loose[]): Loose => ({ ...EMPTY, tasks });
  const tasksAfter = (mine: Loose[], theirs: Loose[]) =>
    plain(fold(localOf(undefined, holding(mine)), remoteOf(undefined, holding(theirs)))).tasks as Loose[];

  for (const vector of LEGACY_VECTORS) {
    test(`are matched with the copy that has none: ${vector.name}`, () => {
      const given = vector.tasks.map((t, i) => ({ ...t, id: vector.expected[i].id }));
      expect(tasksAfter(vector.tasks, given)).toEqual(plain(given));
      expect(tasksAfter(given, vector.tasks)).toEqual(plain(vector.tasks));
    });
  }

  test('are still matched after the mobile app edited them, and the rest is still added', () => {
    const [vector] = LEGACY_VECTORS;
    const edited = { ...vector.tasks[0], id: vector.expected[0].id, title: 'Standup moved' };
    const out = tasksAfter([...vector.tasks, { title: 'Only here' }], [edited]);
    expect(out.map((t) => t.title)).toEqual(['Standup moved', 'Only here']);
  });
});

test.describe('sharesHistory', () => {
  const root = docOf('11'.repeat(16), EMPTY);

  test('concurrent edits on a common ancestor share history', () => {
    const a = Automerge.change(Automerge.clone(root), (d) => { d.habits.push(habit('a')); });
    const b = Automerge.change(Automerge.clone(root), (d) => { d.habits.push(habit('b')); });
    expect(sharesHistory(Automerge, a as any, b as any)).toBe(true);
    expect(sharesHistory(Automerge, b as any, a as any)).toBe(true);
  });

  test('one side ahead of the other shares history', () => {
    const ahead = Automerge.change(Automerge.clone(root), (d) => { d.habits.push(habit('a')); });
    expect(sharesHistory(Automerge, root as any, ahead as any)).toBe(true);
    expect(sharesHistory(Automerge, ahead as any, root as any)).toBe(true);
  });

  test('docs built separately share none, even with identical content', () => {
    expect(sharesHistory(Automerge, remoteOf() as any, localOf() as any)).toBe(false);
  });

  test('a doc that once absorbed an unrelated doc shares history with a descendant of that doc', () => {
    // What an old plain merge of two unrelated docs left behind: two roots. Its first change is not in
    // the remote, but a later one is, so looking at the first change alone would call it foreign.
    const other = remoteOf((d) => { d.habits.push(habit('h-other')); });
    const mine = Automerge.merge(Automerge.clone(localOf()), Automerge.clone(other));
    const remote = Automerge.change(Automerge.clone(other), (d) => { d.habits.push(habit('h-later')); });
    expect(sharesHistory(Automerge, mine as any, remote as any)).toBe(true);
    expect(sharesHistory(Automerge, remote as any, mine as any)).toBe(true);
    const mineOtherWay = Automerge.merge(Automerge.clone(other), Automerge.clone(localOf()));
    expect(sharesHistory(Automerge, mineOtherWay as any, remote as any)).toBe(true);
  });

  test('the answer does not depend on which doc is the larger one', () => {
    let big = remoteOf();
    for (let i = 0; i < 40; i++) big = Automerge.change(big, (d) => { d.habits.push(habit(`h-${i}`)); });
    const small = localOf();
    expect(sharesHistory(Automerge, big as any, small as any)).toBe(false);
    expect(sharesHistory(Automerge, small as any, big as any)).toBe(false);
    // The small doc is an ancestor of the big one: shared, again in both orders.
    const grown = Automerge.change(Automerge.clone(small), (d) => { d.habits.push(habit('h-new')); });
    let bigger = grown;
    for (let i = 0; i < 40; i++) bigger = Automerge.change(bigger, (d) => { d.habits.push(habit(`g-${i}`)); });
    const concurrent = Automerge.change(Automerge.clone(small), (d) => { d.habits.push(habit('h-side')); });
    expect(sharesHistory(Automerge, bigger as any, concurrent as any)).toBe(true);
    expect(sharesHistory(Automerge, concurrent as any, bigger as any)).toBe(true);
  });

  test('an empty doc does not count as foreign', () => {
    expect(sharesHistory(Automerge, root as any, Automerge.init() as any)).toBe(true);
    expect(sharesHistory(Automerge, Automerge.init() as any, root as any)).toBe(true);
  });
});

test.describe('foldLocalIntoRemote', () => {
  test('keeps every item from both sides, in place, whichever list would have won a plain merge', () => {
    const remote = remoteOf((d) => {
      d.habits.push(habit('h-remote'));
      d.tasks.push(task('t-remote'));
      d.cycles.push(cycle('c-remote', 0, 2031));
      d.objectives.push(objective('o-remote', 'c-remote'));
      d.keyResults.push({ id: 'kr-remote', objectiveId: 'o-remote', title: 'kr' });
      d.reviews.push({ id: 'r-remote', cycleId: 'c-remote', weekStartDate: '2031-01-06', entries: [] });
    });
    const local = localOf((d) => {
      d.habits.push(habit('h-local'));
      d.tasks.push(task('t-local'));
      d.cycles.push(cycle('c-local', 5, 2031));
      d.objectives.push(objective('o-local', 'c-local'));
      d.keyResults.push({ id: 'kr-local', objectiveId: 'o-local', title: 'kr' });
      d.reviews.push({ id: 'r-local', cycleId: 'c-local', weekStartDate: '2031-06-02', entries: [] });
    });

    // The failure this guards against: the local lists win a plain merge.
    expect(plain(Automerge.merge(Automerge.clone(local), remote)).habits.map((h: Loose) => h.id)).toEqual(['h-local']);

    const out = plain(fold(local, remote));
    expect(ids(out.habits)).toEqual(['h-remote', 'h-local']);
    expect(ids(out.tasks)).toEqual(['t-remote', 't-local']);
    expect(ids(out.cycles)).toEqual(['c-remote', 'c-local']);
    expect(ids(out.objectives)).toEqual(['o-remote', 'o-local']);
    expect(ids(out.keyResults)).toEqual(['kr-remote', 'kr-local']);
    expect(ids(out.reviews)).toEqual(['r-remote', 'r-local']);
  });

  test('an item on both sides keeps the remote version and is not duplicated', () => {
    const remote = remoteOf((d) => { d.habits.push(habit('h-1', 'Remote name')); });
    const local = localOf((d) => { d.habits.push(habit('h-1', 'Local name')); });
    const out = plain(fold(local, remote));
    expect(out.habits).toHaveLength(1);
    expect(out.habits[0].name).toBe('Remote name');
  });

  test("the remote's settings and walkthrough state win", () => {
    const remote = remoteOf(undefined, { ...EMPTY, settings: { focusDuration: 33 }, walkthroughState: 'dismissed' });
    const local = localOf(undefined, { ...EMPTY, settings: { focusDuration: 50 }, walkthroughState: 'not_seen' });
    const out = plain(fold(local, remote));
    expect(out.settings.focusDuration).toBe(33);
    expect(out.walkthroughState).toBe('dismissed');
  });

  test('timerState stays the local one', () => {
    const timer = {
      sessionType: 'focus', timeLeft: 100, isRunning: false, lastUpdated: AT, activeTaskId: null, completedPomos: 0, sessionStartedAt: null,
    };
    const remote = remoteOf(undefined, { ...EMPTY, timerState: null });
    const local = localOf(undefined, { ...EMPTY, timerState: timer });
    expect(plain(fold(local, remote)).timerState).toEqual(timer);
  });

  test('a key the remote lacks is created, or copied from the local doc', () => {
    const remote = docOf(REMOTE_ACTOR, { tasks: [task('t-remote')] });
    const local = localOf((d) => { d.habits.push(habit('h-local')); }, { ...EMPTY, settings: { focusDuration: 50 } });
    const out = plain(fold(local, remote));
    expect(ids(out.tasks)).toEqual(['t-remote']);
    expect(ids(out.habits)).toEqual(['h-local']);
    expect(out.settings.focusDuration).toBe(50);
    expect(out.walkthroughState).toBe('not_seen');
  });

  test('items without an id are kept once, told apart by content', () => {
    // The loaders give an id-less item a random id, so it is visible in the app: dropping it would lose data.
    const remote = remoteOf((d) => { d.habits.push({ name: 'on both sides, no id' }); });
    const local = localOf((d) => {
      d.habits.push({ name: 'on both sides, no id' }, { name: 'only local, no id' }, habit('h-ok'));
    });
    const once = fold(local, remote);
    expect(plain(once).habits.map((h: Loose) => h.name)).toEqual(['on both sides, no id', 'only local, no id', 'h-ok']);
    // Folding again changes nothing, so copies cannot pile up.
    expect(plain(fold(local, once)).habits).toHaveLength(3);
  });

  test('a root key it does not know is folded too, so a new key is never silently dropped', () => {
    const remote = remoteOf((d) => {
      d.projects = [{ id: 'p-remote' }];
      d.tags = ['a'];
      d.prefs = { theme: 'light' };
    });
    const local = localOf((d) => {
      d.projects = [{ id: 'p-local' }, { id: 'p-remote' }];
      d.tags = ['a', 'b'];
      d.prefs = { theme: 'dark' };
      d.flags = { beta: true };
    });
    const out = plain(fold(local, remote));
    expect(ids(out.projects)).toEqual(['p-remote', 'p-local']); // lists are united, by id or else by content
    expect(out.tags).toEqual(['a', 'b']);
    expect(out.prefs).toEqual({ theme: 'light' }); // any other value: the remote wins
    expect(out.flags).toEqual({ beta: true }); // a key the remote lacks is copied
  });

  test('more items than one chunk are all pushed, in order', () => {
    const remote = remoteOf((d) => { d.tasks.push(task('t-remote-1'), task('t-remote-2'), task('t-remote-3')); });
    const local = localOf((d) => { for (let i = 0; i < 1203; i++) d.tasks.push(task(`t-local-${i}`)); });
    const out = plain(fold(local, remote));
    expect(out.tasks).toHaveLength(1206);
    expect(ids(out.tasks).slice(0, 3)).toEqual(['t-remote-1', 't-remote-2', 't-remote-3']);
    expect(ids(out.tasks).slice(3)).toEqual(Array.from({ length: 1203 }, (_, i) => `t-local-${i}`));
  });

  test('items told apart by content do not depend on key order', () => {
    // A doc edited in memory lists keys in the order they were added; a loaded one lists them sorted.
    const remote = Automerge.load<Loose>(Automerge.save(remoteOf((d) => { d.habits.push({ name: 'Read', createdAt: 'T' }); })));
    const local = Automerge.change(localOf((d) => { d.habits.push({ name: 'Read' }); }), (d) => { d.habits[0].createdAt = 'T'; });
    expect(plain(fold(local, remote)).habits).toHaveLength(1);
  });

  test('a null remote value counts as absent, and a key named like a prototype member is a key', () => {
    const remote = remoteOf((d) => { d.projects = null; });
    const local = localOf((d) => {
      d.projects = [{ id: 'p-local' }];
      d['toString'] = [{ id: 'x-local' }];
    });
    const out = plain(fold(local, remote));
    expect(ids(out.projects)).toEqual(['p-local']);
    expect(ids(out.toString as any)).toEqual(['x-local']);
  });

  test('a list under a key named like a prototype member on both sides keeps the remote list and does not throw', () => {
    const remote = remoteOf((d) => { d['toString'] = [{ id: 'a' }]; });
    const local = localOf((d) => { d['toString'] = [{ id: 'b' }]; d.habits.push(habit('h-local')); });
    const out = plain(fold(local, remote));
    expect(ids(out.toString as any)).toEqual(['a']);
    expect(ids(out.habits)).toEqual(['h-local']);
  });

  test('a local doc that holds ImmutableStrings (merged from mobile before) is read as plain values', () => {
    const s = (x: string) => new Automerge.ImmutableString(x);
    const local = localOf((d) => { d.habits.push({ id: s('h-1'), name: s('Read'), status: s('in_progress'), ticks: [], createdAt: s(AT), updatedAt: s(AT) }); });
    const remote = remoteOf((d) => { d.habits.push(habit('h-1', 'Remote name')); });
    const out = plain(fold(local, remote));
    expect(out.habits).toHaveLength(1);
    expect(out.habits[0].name).toBe('Remote name');
  });

  test('a root key that cannot be folded safely (constructor, prototype) does not stop the rest', () => {
    const local = localOf((d) => { d['prototype'] = [{ id: 'x' }]; d.habits.push(habit('h-local')); });
    const out = plain(fold(local, remoteOf()));
    expect(ids(out.habits)).toEqual(['h-local']);
    expect(({} as Record<string, unknown>).x).toBeUndefined(); // nothing leaked onto Object.prototype
  });

  test('is idempotent: folding the same local doc again adds nothing', () => {
    const remote = remoteOf((d) => { d.habits.push(habit('h-remote')); });
    const local = localOf((d) => { d.habits.push(habit('h-local')); d.tasks.push(task('t-local')); });
    const once = fold(local, remote);
    const twice = fold(local, once);
    expect(plain(twice)).toEqual(plain(once));
  });

  test('the result shares history with the remote, so a later plain merge keeps both sides', () => {
    const remote = remoteOf((d) => { d.habits.push(habit('h-1', 'Read')); });
    const local = localOf();
    let mine = fold(local, remote);
    expect(sharesHistory(Automerge, mine as any, remote as any)).toBe(true);

    // This device ticks the habit; the other renames it, on top of what it uploaded.
    mine = Automerge.change(mine, (d) => { d.habits[0].ticks.push('2031-01-05'); });
    const phone = Automerge.change(Automerge.clone(remote), (d) => { d.habits[0].name = 'Read 20 pages'; });
    const merged = plain(Automerge.merge(mine, phone));
    expect(merged.habits[0]).toMatchObject({ name: 'Read 20 pages', ticks: ['2031-01-05'] });
  });

  test('saves as one loadable snapshot', () => {
    const remote = remoteOf((d) => { d.habits.push(habit('h-remote')); });
    const local = localOf((d) => { d.habits.push(habit('h-local')); });
    const bytes = Automerge.save(fold(local, remote));
    expect(ids(plain(Automerge.load<Loose>(bytes)).habits)).toEqual(['h-remote', 'h-local']);
  });

  test.describe('cycles', () => {
    test('a local cycle for a month the remote has is adopted by the remote cycle: goals and reviews move under it', () => {
      const remote = remoteOf((d) => {
        d.cycles.push(cycle('c-remote', 0, 2031));
        d.objectives.push(objective('o-remote', 'c-remote'));
      });
      const local = localOf((d) => {
        d.cycles.push(cycle('c-local', 0, 2031));
        d.objectives.push(objective('o-local', 'c-local', 1));
        d.reviews.push({ id: 'r-local', cycleId: 'c-local', weekStartDate: '2031-01-06', entries: [] });
      });
      const out = plain(fold(local, remote));
      expect(ids(out.cycles)).toEqual(['c-remote']);
      expect(out.objectives.map((o: Loose) => [o.id, o.cycleId])).toEqual([
        ['o-remote', 'c-remote'],
        ['o-local', 'c-remote'],
      ]);
      expect(out.reviews[0].cycleId).toBe('c-remote');
    });

    test('a local cycle for another month is kept as it is', () => {
      const remote = remoteOf((d) => { d.cycles.push(cycle('c-remote', 0, 2031)); });
      const local = localOf((d) => {
        d.cycles.push(cycle('c-local', 1, 2031));
        d.objectives.push(objective('o-local', 'c-local'));
      });
      const out = plain(fold(local, remote));
      expect(ids(out.cycles)).toEqual(['c-remote', 'c-local']);
      expect(out.objectives[0].cycleId).toBe('c-local');
    });

    test('the same month in another year is not the same cycle', () => {
      const remote = remoteOf((d) => { d.cycles.push(cycle('c-remote', 0, 2031)); });
      const local = localOf((d) => { d.cycles.push(cycle('c-local', 0, 2032)); });
      expect(ids(plain(fold(local, remote)).cycles)).toEqual(['c-remote', 'c-local']);
    });

    test('twin cycles of this device are both kept when the remote has none for that month', () => {
      // Only the remote's own cycles adopt a local one; the fold must not merge this device's twins into each other.
      const remote = remoteOf();
      const local = localOf((d) => {
        d.cycles.push({ ...cycle('c-l1', 0, 2031), createdAt: '2031-01-05T00:00:00.000Z' });
        d.cycles.push({ ...cycle('c-l2', 0, 2031), createdAt: '2031-01-03T00:00:00.000Z' });
        d.objectives.push(objective('o-1', 'c-l1'), objective('o-2', 'c-l2'));
      });
      const out = plain(fold(local, remote));
      expect(ids(out.cycles)).toEqual(['c-l1', 'c-l2']);
      expect(out.objectives.map((o: Loose) => [o.id, o.cycleId])).toEqual([['o-1', 'c-l1'], ['o-2', 'c-l2']]);
    });

    test('a cycle both sides already have (same id) is not duplicated or remapped', () => {
      const remote = remoteOf((d) => { d.cycles.push(cycle('c-1', 0, 2031)); });
      const local = localOf((d) => {
        d.cycles.push(cycle('c-1', 0, 2031));
        d.objectives.push(objective('o-local', 'c-1'));
      });
      const out = plain(fold(local, remote));
      expect(ids(out.cycles)).toEqual(['c-1']);
      expect(out.objectives[0].cycleId).toBe('c-1');
    });
  });

  test.describe('history', () => {
    const day = '2031-01-10';

    test('a day only the local doc has is added', () => {
      const remote = remoteOf();
      const local = localOf((d) => {
        d.history.push({ date: day, completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 1, sessions: [focus(day, 9)] });
      });
      expect(plain(fold(local, remote)).history).toEqual(plain(local).history);
    });

    test('on a shared day the sessions are united and the totals add up', () => {
      const remote = remoteOf((d) => {
        d.history.push({ date: day, completedPomodoros: 2, totalFocusMinutes: 50, tasksCompleted: 1, sessions: [focus(day, 8), focus(day, 9)] });
      });
      const local = localOf((d) => {
        d.history.push({
          date: day, completedPomodoros: 2, totalFocusMinutes: 50, tasksCompleted: 3,
          sessions: [focus(day, 9), focus(day, 14), { ...focus(day, 15), type: 'break' }],
        });
      });
      const out = plain(fold(local, remote));
      expect(out.history).toHaveLength(1);
      const rec = out.history[0];
      // 9:00 is on both sides; 14:00 and the 15:00 break are new.
      expect(rec.sessions).toHaveLength(4);
      // One new focus session: +1 pomodoro, +25 minutes. Tasks: the larger count.
      expect(rec.completedPomodoros).toBe(3);
      expect(rec.totalFocusMinutes).toBe(75);
      expect(rec.tasksCompleted).toBe(3);
    });

    test('a record without a date is kept once, told apart by content', () => {
      const orphan = { completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0, sessions: [] };
      const remote = remoteOf((d) => { d.history.push(orphan); });
      const local = localOf((d) => { d.history.push(orphan, { ...orphan, completedPomodoros: 2 }); });
      const once = fold(local, remote);
      expect(plain(once).history.map((r: Loose) => r.completedPomodoros)).toEqual([1, 2]);
      expect(plain(fold(local, once)).history).toHaveLength(2);
    });

    test('a history as long as a compacted remote folds in linear time', () => {
      // A remote another device compacted holds the same days as this device, so every local day is a shared day.
      const days = 2000;
      const history = Array.from({ length: days }, (_, i) => {
        const date = new Date(Date.UTC(2028, 0, 1 + i)).toISOString().slice(0, 10);
        return {
          date, completedPomodoros: 6, totalFocusMinutes: 150, tasksCompleted: 2,
          sessions: [8, 9, 10, 11, 12, 13].map((hour) => focus(date, hour)),
        };
      });
      const remote = remoteOf(undefined, { ...EMPTY, history });
      const local = localOf(undefined, { ...EMPTY, history });

      const started = Date.now();
      const folded = fold(local, remote);
      const elapsed = Date.now() - started;

      // Reading the days through the doc's proxy for each local record cost about 8 s for 1000 days (30 s for 2000).
      expect(elapsed).toBeLessThan(1000);
      const out = plain(folded);
      expect(out.history).toHaveLength(days);
      expect(out.history[0].sessions).toHaveLength(6);
      expect(out.history[days - 1].completedPomodoros).toBe(6);
    });

    test('a shared day with totals but no session records keeps the larger totals', () => {
      // Legacy or imported days have no sessions to unite, so the totals are all there is.
      const remote = remoteOf((d) => { d.history.push({ date: day, completedPomodoros: 2, totalFocusMinutes: 50, tasksCompleted: 1, sessions: [] }); });
      const local = localOf((d) => { d.history.push({ date: day, completedPomodoros: 6, totalFocusMinutes: 150, tasksCompleted: 4, sessions: [] }); });
      expect(plain(fold(local, remote)).history[0]).toMatchObject({ completedPomodoros: 6, totalFocusMinutes: 150, tasksCompleted: 4 });
    });

    test('two local records of one day are united', () => {
      const remote = remoteOf();
      const local = localOf((d) => {
        d.history.push({ date: day, completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0, sessions: [focus(day, 9)] });
        d.history.push({ date: day, completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0, sessions: [focus(day, 10)] });
      });
      const out = plain(fold(local, remote));
      expect(out.history).toHaveLength(1);
      expect(out.history[0].sessions).toHaveLength(2);
      expect(out.history[0]).toMatchObject({ completedPomodoros: 2, totalFocusMinutes: 50 });
    });

    test('a remote day that has no sessions list gets the local sessions', () => {
      const remote = remoteOf((d) => { d.history.push({ date: day, completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0 }); });
      const local = localOf((d) => {
        d.history.push({ date: day, completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0, sessions: [focus(day, 9)] });
      });
      const out = plain(fold(local, remote));
      expect(out.history[0].sessions).toEqual([focus(day, 9)]);
      expect(out.history[0]).toMatchObject({ completedPomodoros: 2, totalFocusMinutes: 50 });
    });

    test('the minutes of a new session are the time it ran', () => {
      const long = { startedAt: `${day}T14:00:00.000Z`, endedAt: `${day}T14:40:00.000Z`, type: 'focus', completed: true };
      const remote = remoteOf((d) => { d.history.push({ date: day, completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0, sessions: [focus(day, 9)] }); });
      // Zero totals here, so a wrong minutes figure cannot hide behind the larger of the two sides.
      const local = localOf((d) => { d.history.push({ date: day, completedPomodoros: 0, totalFocusMinutes: 0, tasksCompleted: 0, sessions: [focus(day, 9), long] }); });
      expect(plain(fold(local, remote)).history[0]).toMatchObject({ completedPomodoros: 2, totalFocusMinutes: 65 });
    });

    test('a shared day whose local sessions are all on the remote adds nothing', () => {
      const same = { date: day, completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0, sessions: [focus(day, 9)] };
      const remote = remoteOf((d) => { d.history.push(same); });
      const local = localOf((d) => { d.history.push(same); });
      expect(plain(fold(local, remote)).history).toEqual([same]);
    });
  });

  test('an empty or blank id is no id: such items are kept, told apart by content', () => {
    // The loaders give a blank id a random one, so the app sees these as separate, id-less items.
    const remote = remoteOf((d) => { d.habits.push({ id: '', name: 'remote one' }); });
    const local = localOf((d) => {
      d.habits.push({ id: '', name: 'local one' }, { id: ' ', name: 'local two' }, { id: ' ', name: 'local three' });
    });
    expect(plain(fold(local, remote)).habits.map((h: Loose) => h.name)).toEqual(['remote one', 'local one', 'local two', 'local three']);
  });

  test.describe('reviews: the app keeps one per week, and a finished one replaces a draft', () => {
    const review = (id: string, week: string, completed: boolean, cycleId = 'c-1'): Loose => ({
      id, cycleId, weekStartDate: week, weekEndDate: week, entries: [], prompts: [], ...(completed ? { completedAt: AT } : {}),
    });
    const WEEK = '2031-01-06';

    test("a finished review on both sides: the remote's stays, the other is not added", () => {
      const remote = remoteOf((d) => { d.reviews.push(review('r-remote', WEEK, true)); });
      const local = localOf((d) => { d.reviews.push(review('r-local', WEEK, true)); });
      expect(ids(plain(fold(local, remote)).reviews)).toEqual(['r-remote']);
    });

    test("the remote's draft is replaced by this device's finished review", () => {
      const remote = remoteOf((d) => { d.reviews.push(review('r-remote', WEEK, false)); });
      const local = localOf((d) => { d.reviews.push(review('r-local', WEEK, true)); });
      const out = plain(fold(local, remote));
      expect(out.reviews).toHaveLength(1);
      expect(out.reviews[0]).toMatchObject({ id: 'r-local', completedAt: AT });
    });

    test("this device's draft does not replace a finished remote review", () => {
      const remote = remoteOf((d) => { d.reviews.push(review('r-remote', WEEK, true)); });
      const local = localOf((d) => { d.reviews.push(review('r-local', WEEK, false)); });
      expect(ids(plain(fold(local, remote)).reviews)).toEqual(['r-remote']);
    });

    test("a finished review replaces the remote's draft of the same id: the app keeps the id when it finishes", () => {
      // ReviewWizard names a week's draft `draft-<weekStart>`, and finishing keeps that id.
      const id = `draft-${WEEK}`;
      const remote = remoteOf((d) => { d.reviews.push(review(id, WEEK, false)); });
      const local = localOf((d) => { d.reviews.push({ ...review(id, WEEK, true), entries: [{ keyResultId: 'k', currentValue: 9 }] }); });
      const out = plain(fold(local, remote));
      expect(out.reviews).toHaveLength(1);
      expect(out.reviews[0]).toMatchObject({ id, completedAt: AT, entries: [{ keyResultId: 'k', currentValue: 9 }] });
    });

    test('the same id, finished on the remote: the remote stays, whatever this device has', () => {
      const id = `draft-${WEEK}`;
      const remote = remoteOf((d) => { d.reviews.push({ ...review(id, WEEK, true), entries: [{ keyResultId: 'k', currentValue: 1 }] }); });
      const finishedHere = localOf((d) => { d.reviews.push({ ...review(id, WEEK, true), entries: [{ keyResultId: 'k', currentValue: 2 }] }); });
      const draftHere = localOf((d) => { d.reviews.push(review(id, WEEK, false)); });
      expect(plain(fold(finishedHere, Automerge.clone(remote))).reviews[0].entries[0].currentValue).toBe(1);
      expect(plain(fold(draftHere, Automerge.clone(remote))).reviews[0].completedAt).toBe(AT);
    });

    test('two reviews of one week on this device: the finished one is kept, in either order', () => {
      const remote = remoteOf();
      const draftFirst = localOf((d) => { d.reviews.push(review('r-draft', WEEK, false), review('r-done', WEEK, true)); });
      const doneFirst = localOf((d) => { d.reviews.push(review('r-done', WEEK, true), review('r-draft', WEEK, false)); });
      expect(ids(plain(fold(draftFirst, Automerge.clone(remote))).reviews)).toEqual(['r-done']);
      expect(ids(plain(fold(doneFirst, Automerge.clone(remote))).reviews)).toEqual(['r-done']);
    });

    test('a remote that holds a draft and a finished review of one week: the finished one counts', () => {
      const remote = remoteOf((d) => { d.reviews.push(review('r-draft', WEEK, false), review('r-done', WEEK, true)); });
      const local = localOf((d) => { d.reviews.push(review('r-other', WEEK, true)); });
      expect(ids(plain(fold(local, remote)).reviews)).toEqual(['r-draft', 'r-done']);
    });

    test("a replaced draft's id is free again for another week's review", () => {
      const remote = remoteOf((d) => { d.reviews.push(review('r1', WEEK, false)); });
      const local = localOf((d) => { d.reviews.push(review('r-done', WEEK, true), review('r1', '2031-01-13', true)); });
      const out = plain(fold(local, remote));
      expect(out.reviews.map((r: Loose) => [r.id, r.weekStartDate])).toEqual([['r-done', WEEK], ['r1', '2031-01-13']]);
    });

    test("a finished review that replaces the remote's draft follows the adopted cycle too", () => {
      const remote = remoteOf((d) => {
        d.cycles.push(cycle('c-remote', 0, 2031));
        d.reviews.push(review('r-remote', WEEK, false, 'c-remote'));
      });
      const local = localOf((d) => {
        d.cycles.push(cycle('c-local', 0, 2031));
        d.reviews.push(review('r-local', WEEK, true, 'c-local'));
      });
      const out = plain(fold(local, remote));
      expect(out.reviews.map((r: Loose) => [r.id, r.cycleId])).toEqual([['r-local', 'c-remote']]);
    });

    test('two finished reviews of a new week on this device: the first one is kept', () => {
      const local = localOf((d) => { d.reviews.push(review('r-1', WEEK, true), review('r-2', WEEK, true)); });
      expect(ids(plain(fold(local, remoteOf())).reviews)).toEqual(['r-1']);
    });

    test("the id of the review that replaced a draft is taken: a later review with it is the same review", () => {
      const remote = remoteOf((d) => { d.reviews.push(review('r1', WEEK, false)); });
      const local = localOf((d) => { d.reviews.push(review('a', WEEK, true), review('a', '2031-01-13', true)); });
      expect(plain(fold(local, remote)).reviews.map((r: Loose) => [r.id, r.weekStartDate])).toEqual([['a', WEEK]]);
    });

    test('reviews of different weeks are all kept, and follow an adopted cycle', () => {
      const remote = remoteOf((d) => {
        d.cycles.push(cycle('c-remote', 0, 2031));
        d.reviews.push(review('r-remote', WEEK, true, 'c-remote'));
      });
      const local = localOf((d) => {
        d.cycles.push(cycle('c-local', 0, 2031));
        d.reviews.push(review('r-local', '2031-01-13', true, 'c-local'));
      });
      const out = plain(fold(local, remote));
      expect(out.reviews.map((r: Loose) => [r.id, r.cycleId])).toEqual([['r-remote', 'c-remote'], ['r-local', 'c-remote']]);
    });
  });

  test.describe('which remote cycle adopts a local one', () => {
    const adopted = (remoteCycles: Loose[], remoteGoals: Loose[]): string => {
      const remote = remoteOf((d) => { d.cycles.push(...remoteCycles); d.objectives.push(...remoteGoals); });
      const local = localOf((d) => {
        d.cycles.push(cycle('c-local', 0, 2031));
        d.objectives.push(objective('o-local', 'c-local'));
      });
      return plain(fold(local, remote)).objectives.find((o: Loose) => o.id === 'o-local').cycleId;
    };
    const older = { ...cycle('c-b', 0, 2031), createdAt: '2031-01-01T00:00:00.000Z' };
    const newer = { ...cycle('c-a', 0, 2031), createdAt: '2031-01-09T00:00:00.000Z' };

    test('the twin that has goals, even when it is newer', () => {
      expect(adopted([older, newer], [objective('o-remote', 'c-a')])).toBe('c-a');
    });

    test('else the oldest twin', () => {
      expect(adopted([newer, older], [])).toBe('c-b');
    });

    test('else the lowest id', () => {
      const a = { ...cycle('c-a', 0, 2031), createdAt: AT };
      const b = { ...cycle('c-b', 0, 2031), createdAt: AT };
      expect(adopted([b, a], [])).toBe('c-a');
    });
  });

  test.describe('a remote written by mobile', () => {
    // Mobile (Rust) writes every string as a scalar value, which the doc returns
    // as an ImmutableString object, not a string. Looking items up in the doc
    // itself would take them all for id-less ones and duplicate every shared item.
    const s = (x: string) => new Automerge.ImmutableString(x);
    const SESSION = focus('2031-01-10', 9);

    const mobileRemote = () => remoteOf((d) => {
      d.habits.push({ id: s('h-1'), name: s('Read'), status: s('in_progress'), ticks: [], createdAt: s(AT), updatedAt: s(AT) });
      d.tasks.push({ id: s('t-1'), title: s('Remote task'), isCompleted: false, todos: [], comments: [] });
      d.cycles.push({ id: s('c-1'), name: s('January'), month: 0, year: 2031, isActive: false, createdAt: s(AT) });
      d.objectives.push({ id: s('o-1'), cycleId: s('c-1'), title: s('Remote goal'), order: 0, createdAt: s(AT) });
      d.reviews.push({ id: s('r-1'), cycleId: s('c-1'), weekStartDate: s('2031-01-06'), completedAt: s(AT), entries: [] });
      d.history.push({
        date: s('2031-01-10'), completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0,
        sessions: [{ startedAt: s(SESSION.startedAt), endedAt: s(SESSION.endedAt), type: s('focus'), completed: true }],
      });
    });

    test('items both sides have are not duplicated, and the remote version stays', () => {
      const local = localOf((d) => {
        d.habits.push(habit('h-1', 'Local name'), habit('h-2'));
        d.tasks.push(task('t-1'), task('t-2'));
        d.reviews.push({ id: 'r-local', cycleId: 'c-local', weekStartDate: '2031-01-06', completedAt: AT, entries: [] });
        d.history.push({ date: '2031-01-10', completedPomodoros: 1, totalFocusMinutes: 25, tasksCompleted: 0, sessions: [SESSION] });
      });
      const out = plain(fold(local, mobileRemote()));
      expect(out.habits.map((h: Loose) => [h.id, h.name])).toEqual([['h-1', 'Read'], ['h-2', 'h-2']]);
      expect(out.tasks.map((t: Loose) => [t.id, t.title])).toEqual([['t-1', 'Remote task'], ['t-2', 't-2']]);
      expect(ids(out.reviews)).toEqual(['r-1']);
      expect(out.history).toHaveLength(1);
      expect(out.history[0]).toMatchObject({ completedPomodoros: 1, totalFocusMinutes: 25 });
      expect(out.history[0].sessions).toHaveLength(1);
    });

    test("a local cycle for the remote's month is adopted, whatever the string type", () => {
      const local = localOf((d) => {
        d.cycles.push(cycle('c-local', 0, 2031));
        d.objectives.push(objective('o-local', 'c-local'));
      });
      const out = plain(fold(local, mobileRemote()));
      expect(ids(out.cycles)).toEqual(['c-1']);
      expect(out.objectives.map((o: Loose) => [o.id, o.cycleId])).toEqual([['o-1', 'c-1'], ['o-local', 'c-1']]);
    });
  });
});
