/**
 * Merging two docs that share no history (persistence rule 6, "the merge
 * lottery"). That is a new device's first sync, or a remote another device
 * rebuilt by compaction. A plain `Automerge.merge` re-litigates every root key
 * (`cycles`, `tasks`, `habits`, ...) as a conflict between two independent
 * `put`s, and the higher op id wins. The loser's whole list stays in the doc but
 * becomes invisible, so a list of cloud items, or of local ones, could vanish.
 *
 * Instead the remote becomes the base and the local items are pushed into its
 * lists in place. No item from either side is dropped: items are told apart by
 * id, or by content when they have none. Where both sides have the same item,
 * the remote version stays. The result extends the remote's history, so every
 * later sync is an ordinary merge again.
 *
 * Pure: no storage or Tauri imports. The Automerge namespace is a parameter
 * (the app loads it lazily), so pure-Node tests can pass their own.
 */
import type * as AutomergeType from '@automerge/automerge';
import type { AppState } from './automerge-storage';

type AutomergeLib = typeof import('@automerge/automerge');
type Doc = AutomergeType.Doc<AppState>;
type Loose = Record<string, any>;

const FOLD_MESSAGE = 'Merge local data into a remote doc with no shared history';

/**
 * True when the two docs have at least one change in common (a common
 * ancestor, or one is ahead of the other). Containment of a whole doc is two
 * head lookups. Otherwise the scan lists the metadata of every change of
 * `local` (no ops are decoded) until one is found in `remote`: a hit at the
 * first change for concurrent edits, every change for unrelated docs. That is
 * linear in the history, and small next to loading the remote, which the sync
 * has already done.
 */
export function sharesHistory(Automerge: AutomergeLib, local: Doc, remote: Doc): boolean {
  if (Automerge.hasHeads(local, Automerge.getHeads(remote))) return true;
  if (Automerge.hasHeads(remote, Automerge.getHeads(local))) return true;
  for (const meta of Automerge.getChangesMetaSince(local, [])) {
    if (Automerge.hasHeads(remote, [meta.hash])) return true;
  }
  return false;
}

/** Root keys with a rule of their own; every other key goes through `foldOther`. */
const OWN_RULE = new Set<keyof AppState>(['cycles', 'objectives', 'keyResults', 'reviews', 'tasks', 'habits', 'history', 'timerState']);

/** What the fold changes, and a plain copy of it that follows every write. */
interface Target {
  /** The remote doc, inside its change. Writes go here. */
  draft: Loose;
  /**
   * A plain copy of the remote, kept in step with every write. Every lookup
   * reads this one: a remote written by mobile holds scalar strings, which the
   * doc returns as ImmutableString objects, not strings (an id would not look
   * like an id), and reading through the doc is slow.
   */
  view: Loose;
}

const plainCopy = (doc: Doc): Loose => JSON.parse(JSON.stringify(doc));

/** The remote doc, plus every item of the local doc it does not have. The local doc is left as it was. */
export function foldLocalIntoRemote(Automerge: AutomergeLib, local: Doc, remote: Doc): Doc {
  // Plain copies: values of another doc cannot be assigned into this one, and
  // the JSON round trip also drops `undefined`, which Automerge refuses (rule 7).
  const mine = plainCopy(local);
  const view = plainCopy(remote);
  return Automerge.change(remote, FOLD_MESSAGE, (d) => {
    const t: Target = { draft: d as unknown as Loose, view };
    const cycleIds = foldCycles(t, mine.cycles);
    pushMissing(t, 'objectives', mine.objectives, (o) => remapCycleId(o, cycleIds));
    pushMissing(t, 'keyResults', mine.keyResults);
    foldReviews(t, mine.reviews, cycleIds);
    pushMissing(t, 'tasks', mine.tasks);
    pushMissing(t, 'habits', mine.habits);
    foldHistory(t, mine.history);
    // The live timer is this device's (it lives in localStorage); the doc field is a leftover.
    if (mine.timerState !== undefined && JSON.stringify(mine.timerState) !== JSON.stringify(view.timerState ?? null)) {
      t.draft.timerState = mine.timerState;
      view.timerState = mine.timerState;
    }
    // Any other root key (settings, walkthrough state, or one a newer build adds)
    // is folded generically, so a new key is never silently dropped.
    for (const key of Object.keys(mine)) {
      if (!OWN_RULE.has(key as keyof AppState)) foldOther(t, key, mine[key]);
    }
  });
}

/** An id is a non-empty string: the loaders give a blank id a random one, so such an item has none. */
const hasId = (x: unknown): x is Loose & { id: string } =>
  !!x && typeof (x as Loose).id === 'string' && (x as Loose).id.trim() !== '';

/** An item with no id is told apart by its content. */
const contentKey = (x: unknown): string => JSON.stringify(x);

/** Adding many values one by one is slow; one call per chunk is about twice as fast. */
const CHUNK = 500;
function pushAll(list: Loose[], items: Loose[]): void {
  for (let i = 0; i < items.length; i += CHUNK) list.push(...items.slice(i, i + CHUNK));
}

/** The root list `key` in both copies, created only when the remote lacks it (rule 11). */
function ensureList(t: Target, key: string): { draft: Loose[]; view: Loose[] } {
  if (!Array.isArray(t.view[key])) {
    t.draft[key] = [];
    t.view[key] = [];
  }
  return { draft: t.draft[key], view: t.view[key] };
}

/**
 * Push the items the list lacks, by id or else by content. `adjust` fixes up
 * an item before it is compared and pushed.
 */
function pushMissing(t: Target, key: string, items: unknown, adjust?: (item: Loose) => void): void {
  if (!Array.isArray(items) || items.length === 0) return;
  const list = ensureList(t, key);
  const haveIds = new Set<string>();
  const haveContent = new Set<string>();
  for (const existing of list.view) {
    if (hasId(existing)) haveIds.add(existing.id);
    else haveContent.add(contentKey(existing));
  }
  const fresh: Loose[] = [];
  for (const item of items) {
    if (item && typeof item === 'object') adjust?.(item);
    if (hasId(item)) {
      if (haveIds.has(item.id)) continue;
      haveIds.add(item.id);
    } else {
      const content = contentKey(item);
      if (haveContent.has(content)) continue;
      haveContent.add(content);
    }
    fresh.push(item);
  }
  pushAll(list.draft, fresh);
  pushAll(list.view, fresh);
}

/** A root key without a rule of its own: lists are united, anything else keeps the remote's value, a key the remote lacks is copied. */
function foldOther(t: Target, key: string, value: unknown): void {
  if (value === undefined) return;
  if (t.view[key] === undefined) {
    t.draft[key] = value;
    t.view[key] = value;
  } else if (Array.isArray(value) && Array.isArray(t.view[key])) {
    pushMissing(t, key, value);
  }
}

function monthKey(c: Loose): string | null {
  return Number.isInteger(c.month) && Number.isInteger(c.year) ? `${c.year}-${c.month}` : null;
}

/**
 * A cycle is one calendar month, so a local cycle for a month the remote
 * already has is the same cycle: it is not added, and the goals and reviews that
 * pointed at it move under the remote one. (Auto-seeded cycles would otherwise
 * show up as twin months that cannot be deleted.) Only the remote's own cycles
 * adopt: twins on this device are all kept as they were. Returns local id ->
 * remote id for the adopted ones.
 */
function foldCycles(t: Target, items: unknown): Map<string, string> {
  const remap = new Map<string, string>();
  if (!Array.isArray(items) || items.length === 0) return remap;
  const list = ensureList(t, 'cycles');

  const haveIds = new Set<string>();
  const haveContent = new Set<string>();
  const withGoals = new Set<string>();
  for (const o of Array.isArray(t.view.objectives) ? t.view.objectives : []) {
    if (o && typeof o.cycleId === 'string') withGoals.add(o.cycleId);
  }
  // Per month, the remote cycle to adopt: one that has goals, then the oldest, then the lowest id.
  const adopt = new Map<string, Loose>();
  for (const c of list.view) {
    if (!hasId(c)) {
      haveContent.add(contentKey(c));
      continue;
    }
    haveIds.add(c.id);
    const key = monthKey(c);
    if (key && (!adopt.has(key) || beats(c, adopt.get(key)!, withGoals))) adopt.set(key, c);
  }

  const fresh: Loose[] = [];
  for (const c of items) {
    if (hasId(c)) {
      if (haveIds.has(c.id)) continue;
      const key = monthKey(c);
      const twin = key ? adopt.get(key) : undefined;
      if (twin) {
        remap.set(c.id, twin.id);
        continue;
      }
      haveIds.add(c.id);
    } else {
      const content = contentKey(c);
      if (haveContent.has(content)) continue;
      haveContent.add(content);
    }
    fresh.push(c);
  }
  pushAll(list.draft, fresh);
  pushAll(list.view, fresh);
  return remap;
}

function beats(a: Loose, b: Loose, withGoals: Set<string>): boolean {
  const goalsA = withGoals.has(a.id);
  const goalsB = withGoals.has(b.id);
  if (goalsA !== goalsB) return goalsA;
  const createdA = typeof a.createdAt === 'string' ? a.createdAt : '';
  const createdB = typeof b.createdAt === 'string' ? b.createdAt : '';
  if (createdA !== createdB) return createdA < createdB;
  return a.id < b.id;
}

function remapCycleId(item: Loose, remap: Map<string, string>): void {
  const to = typeof item.cycleId === 'string' ? remap.get(item.cycleId) : undefined;
  if (to) item.cycleId = to;
}

const weekOf = (r: unknown): string | null => {
  const week = r && typeof r === 'object' ? (r as Loose).weekStartDate : null;
  return typeof week === 'string' && week ? week : null;
};
const isDraft = (r: Loose): boolean => !r.completedAt;

/**
 * The app keeps one review per week, and finishing one replaces a draft
 * (`saveCompletedReview`), so a week is a review's identity, not its id. A
 * week the remote already has keeps its review, except that this device's
 * finished review replaces the remote's draft. Reviews of other weeks are
 * added like any item.
 */
function foldReviews(t: Target, items: unknown, cycleIds: Map<string, string>): void {
  if (!Array.isArray(items) || items.length === 0) return;
  const list = ensureList(t, 'reviews');
  const haveIds = new Set<string>();
  const haveContent = new Set<string>();
  const atWeek = new Map<string, number>();
  list.view.forEach((r, i) => {
    if (hasId(r)) haveIds.add(r.id);
    else haveContent.add(contentKey(r));
    const week = weekOf(r);
    const at = week ? atWeek.get(week) : undefined;
    if (week && (at === undefined || (isDraft(list.view[at]) && !isDraft(r)))) atWeek.set(week, i);
  });

  const fresh: Loose[] = [];
  const freshAtWeek = new Map<string, number>();
  for (const item of items) {
    if (item && typeof item === 'object') remapCycleId(item, cycleIds);
    if (hasId(item) && haveIds.has(item.id)) continue;
    const week = weekOf(item);
    if (week) {
      const at = atWeek.get(week);
      if (at !== undefined) {
        if (isDraft(list.view[at]) && !isDraft(item)) {
          list.draft[at] = item;
          list.view[at] = item;
        }
        continue;
      }
      const earlier = freshAtWeek.get(week);
      if (earlier !== undefined) {
        if (isDraft(fresh[earlier]) && !isDraft(item)) fresh[earlier] = item;
        continue;
      }
      freshAtWeek.set(week, fresh.length);
    }
    if (hasId(item)) {
      haveIds.add(item.id);
    } else {
      const content = contentKey(item);
      if (haveContent.has(content)) continue;
      haveContent.add(content);
    }
    fresh.push(item);
  }
  pushAll(list.draft, fresh);
  pushAll(list.view, fresh);
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function sessionKey(s: Loose): string {
  return `${s.startedAt}|${s.endedAt}|${s.type}|${s.taskId ?? ''}`;
}

function sessionMinutes(s: Loose): number {
  const minutes = Math.round((Date.parse(s.endedAt) - Date.parse(s.startedAt)) / 60000);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : 0;
}

/**
 * History is one record per day. A day only the local doc has is added. On a
 * shared day the sessions are united (a session has no id, so it is told apart
 * by when it ran), and the totals are never lower than either side's: each new
 * focus session adds one pomodoro and the minutes it ran (recording a session
 * adds the configured focus length instead, so the minutes are an
 * approximation), and a day with totals but no session records keeps the larger
 * totals. The task count is not derivable from sessions, so the larger stays.
 * The days are indexed once: looking each one up in the list is quadratic, and
 * a compacted remote holds the same days as this device.
 */
function foldHistory(t: Target, items: unknown): void {
  if (!Array.isArray(items) || items.length === 0) return;
  const list = ensureList(t, 'history');
  const atDate = new Map<string, number>();
  const haveContent = new Set<string>();
  list.view.forEach((day, i) => {
    if (day && typeof day.date === 'string') {
      if (!atDate.has(day.date)) atDate.set(day.date, i);
    } else {
      haveContent.add(contentKey(day));
    }
  });

  const fresh: Loose[] = [];
  const freshByDate = new Map<string, Loose>();
  for (const rec of items) {
    if (!rec || typeof rec.date !== 'string') {
      const content = contentKey(rec);
      if (haveContent.has(content)) continue;
      haveContent.add(content);
      fresh.push(rec);
      continue;
    }
    const at = atDate.get(rec.date);
    const earlier = freshByDate.get(rec.date);
    if (at !== undefined) {
      uniteDay(list.draft[at], list.view[at], rec);
    } else if (earlier) {
      uniteDay(null, earlier, rec); // two local records for one day
    } else {
      freshByDate.set(rec.date, rec);
      fresh.push(rec);
    }
  }
  pushAll(list.draft, fresh);
  pushAll(list.view, fresh);
}

/** Unite `rec` into `day` (the plain copy), and into `draftDay` when it is already in the doc. */
function uniteDay(draftDay: Loose | null, day: Loose, rec: Loose): void {
  const have = Array.isArray(day.sessions) ? day.sessions : [];
  const seen = new Set<string>(have.filter(Boolean).map(sessionKey));
  const fresh: Loose[] = [];
  let focusAdded = 0;
  let minutesAdded = 0;
  for (const s of Array.isArray(rec.sessions) ? rec.sessions : []) {
    if (!s || seen.has(sessionKey(s))) continue;
    seen.add(sessionKey(s));
    fresh.push(s);
    if (s.type === 'focus') {
      focusAdded += 1;
      minutesAdded += sessionMinutes(s);
    }
  }
  if (fresh.length > 0) {
    if (!Array.isArray(day.sessions)) {
      day.sessions = [];
      if (draftDay) draftDay.sessions = [];
    }
    if (draftDay) pushAll(draftDay.sessions, fresh);
    pushAll(day.sessions, fresh);
  }
  setNumber(draftDay, day, 'completedPomodoros', Math.max(num(day.completedPomodoros) + focusAdded, num(rec.completedPomodoros)));
  setNumber(draftDay, day, 'totalFocusMinutes', Math.max(num(day.totalFocusMinutes) + minutesAdded, num(rec.totalFocusMinutes)));
  setNumber(draftDay, day, 'tasksCompleted', Math.max(num(day.tasksCompleted), num(rec.tasksCompleted)));
}

/** Write a total only when it changes, so a day both sides agree on is left untouched. */
function setNumber(draftDay: Loose | null, day: Loose, key: string, value: number): void {
  if (value === num(day[key])) return;
  day[key] = value;
  if (draftDay) draftDay[key] = value;
}
