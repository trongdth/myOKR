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
 * linear in the history and small next to the load, merge and save around it.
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
const OWN_RULE = new Set(['cycles', 'objectives', 'keyResults', 'reviews', 'tasks', 'habits', 'history', 'timerState']);

/** The remote doc, plus every item of the local doc it does not have. The local doc is left as it was. */
export function foldLocalIntoRemote(Automerge: AutomergeLib, local: Doc, remote: Doc): Doc {
  // A plain copy: values of another doc cannot be assigned into this one. It
  // also drops `undefined`, which Automerge refuses (rule 7).
  const mine = JSON.parse(JSON.stringify(local)) as Loose;
  return Automerge.change(remote, FOLD_MESSAGE, (d) => {
    const state = d as unknown as Loose;
    const cycleIds = foldCycles(state, mine.cycles);
    pushMissing(state, 'objectives', mine.objectives, (o) => remapCycleId(o, cycleIds));
    pushMissing(state, 'keyResults', mine.keyResults);
    pushMissing(state, 'reviews', mine.reviews, (r) => remapCycleId(r, cycleIds));
    pushMissing(state, 'tasks', mine.tasks);
    pushMissing(state, 'habits', mine.habits);
    foldHistory(state, mine.history);
    // The live timer is this device's (it lives in localStorage); the doc field is a leftover.
    if (mine.timerState !== undefined && JSON.stringify(mine.timerState) !== JSON.stringify(state.timerState ?? null)) {
      state.timerState = mine.timerState;
    }
    // Any other root key (settings, walkthrough state, or one a newer build adds)
    // is folded generically, so a new key is never silently dropped.
    for (const key of Object.keys(mine)) {
      if (!OWN_RULE.has(key)) foldOther(state, key, mine[key]);
    }
  });
}

const hasId = (x: unknown): x is Loose => !!x && typeof (x as Loose).id === 'string';

/** An item with no id is told apart by its content. */
const contentKey = (x: unknown): string => JSON.stringify(x);

/**
 * Push the items the list lacks, by id or else by content, creating the list
 * only when it is absent (rule 11). `adjust` fixes up an item before it is
 * compared and pushed.
 */
function pushMissing(state: Loose, key: string, items: unknown, adjust?: (item: Loose) => void): void {
  if (!Array.isArray(items) || items.length === 0) return;
  if (!Array.isArray(state[key])) state[key] = [];
  const list = state[key];
  const haveIds = new Set<string>();
  const haveContent = new Set<string>();
  for (const existing of list) {
    if (hasId(existing)) haveIds.add(existing.id);
    else haveContent.add(contentKey(existing));
  }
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
    list.push(item);
  }
}

/** A root key without a rule of its own: lists are united, anything else keeps the remote's value, a key the remote lacks is copied. */
function foldOther(state: Loose, key: string, value: unknown): void {
  if (value === undefined) return;
  if (state[key] === undefined) state[key] = value;
  else if (Array.isArray(value) && Array.isArray(state[key])) pushMissing(state, key, value);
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
function foldCycles(state: Loose, items: unknown): Map<string, string> {
  const remap = new Map<string, string>();
  if (!Array.isArray(items) || items.length === 0) return remap;
  if (!Array.isArray(state.cycles)) state.cycles = [];

  const haveIds = new Set<string>();
  const haveContent = new Set<string>();
  const withGoals = new Set<string>();
  for (const o of Array.isArray(state.objectives) ? state.objectives : []) {
    if (o && typeof o.cycleId === 'string') withGoals.add(o.cycleId);
  }
  // Per month, the remote cycle to adopt: one that has goals, then the oldest, then the lowest id.
  const adopt = new Map<string, Loose>();
  for (const c of state.cycles) {
    if (!hasId(c)) {
      haveContent.add(contentKey(c));
      continue;
    }
    haveIds.add(c.id);
    const key = monthKey(c);
    if (key && (!adopt.has(key) || beats(c, adopt.get(key)!, withGoals))) adopt.set(key, c);
  }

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
    state.cycles.push(c);
  }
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
 * by when it ran), and each new focus session adds one pomodoro to the day's
 * totals, with the minutes it ran. Recording a session adds the configured
 * focus length instead, so the minutes are an approximation. The task count
 * is not derivable from sessions, so the larger of the two stays. The days are
 * indexed once: looking each one up in the list is quadratic, and a compacted
 * remote holds the same days as this device.
 */
function foldHistory(state: Loose, items: unknown): void {
  if (!Array.isArray(items) || items.length === 0) return;
  if (!Array.isArray(state.history)) state.history = [];
  const days = state.history;
  const indexByDate = new Map<string, number>();
  const haveContent = new Set<string>();
  for (let i = 0; i < days.length; i++) {
    const day = days[i];
    if (day && typeof day.date === 'string') {
      if (!indexByDate.has(day.date)) indexByDate.set(day.date, i);
    } else {
      haveContent.add(contentKey(day));
    }
  }

  for (const rec of items) {
    if (!rec || typeof rec.date !== 'string') {
      const content = contentKey(rec);
      if (haveContent.has(content)) continue;
      haveContent.add(content);
      days.push(rec);
      continue;
    }
    const at = indexByDate.get(rec.date);
    if (at === undefined) {
      days.push(rec);
      indexByDate.set(rec.date, days.length - 1);
    } else {
      uniteDay(days[at], rec);
    }
  }
}

function uniteDay(day: Loose, rec: Loose): void {
  if (!Array.isArray(day.sessions)) day.sessions = [];
  const seen = new Set<string>(day.sessions.filter(Boolean).map(sessionKey));
  let focusAdded = 0;
  let minutesAdded = 0;
  for (const s of Array.isArray(rec.sessions) ? rec.sessions : []) {
    if (!s || seen.has(sessionKey(s))) continue;
    seen.add(sessionKey(s));
    day.sessions.push(s);
    if (s.type === 'focus') {
      focusAdded += 1;
      minutesAdded += sessionMinutes(s);
    }
  }
  if (focusAdded > 0) {
    day.completedPomodoros = num(day.completedPomodoros) + focusAdded;
    day.totalFocusMinutes = num(day.totalFocusMinutes) + minutesAdded;
  }
  const tasks = Math.max(num(day.tasksCompleted), num(rec.tasksCompleted));
  if (tasks !== day.tasksCompleted) day.tasksCompleted = tasks;
}
