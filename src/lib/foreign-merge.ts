/**
 * Merging two docs that share no history (persistence rule 6, "the merge
 * lottery"). That is a new device's first sync, or a remote another device
 * rebuilt by compaction. A plain `Automerge.merge` re-litigates every root key
 * (`cycles`, `tasks`, `habits`, ...) as a conflict between two independent
 * `put`s, and the higher op id wins. The loser's whole list stays in the doc but
 * becomes invisible, so a list of cloud items, or of local ones, could vanish.
 *
 * Instead the remote becomes the base and the local items are pushed into its
 * lists in place, by id. No item from either side is dropped; where both sides
 * have the same item, the remote version stays. The result extends the remote's
 * history, so every later sync is an ordinary merge again.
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
 * ancestor, or one is ahead of the other). Cheap in the usual cases: whole-doc
 * containment is two head lookups, and concurrent edits hit the common root at
 * the first change. Only unrelated docs scan every change of `local`, and those
 * are small (a fresh migration or a compaction is a single change).
 */
export function sharesHistory(Automerge: AutomergeLib, local: Doc, remote: Doc): boolean {
  if (Automerge.hasHeads(local, Automerge.getHeads(remote))) return true;
  if (Automerge.hasHeads(remote, Automerge.getHeads(local))) return true;
  for (const meta of Automerge.getChangesMetaSince(local, [])) {
    if (Automerge.hasHeads(remote, [meta.hash])) return true;
  }
  return false;
}

/** The remote doc, plus every item of the local doc it does not have. The local doc is left as it was. */
export function foldLocalIntoRemote(Automerge: AutomergeLib, remote: Doc, local: Doc): Doc {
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
    // The remote's settings, walkthrough state and timer win. A key it lacks
    // (an older or partial doc) is copied, so the result is never missing one.
    for (const key of ['walkthroughState', 'settings', 'timerState']) {
      if (state[key] === undefined && mine[key] !== undefined) state[key] = mine[key];
    }
  });
}

const hasId = (x: unknown): x is Loose => !!x && typeof (x as Loose).id === 'string';

/** Push the items the list lacks (by id), creating the list only when it is absent (rule 11). */
function pushMissing(state: Loose, key: string, items: unknown, adjust?: (item: Loose) => void): void {
  if (!Array.isArray(items) || items.length === 0) return;
  if (!Array.isArray(state[key])) state[key] = [];
  const have = new Set<string>();
  for (const existing of state[key]) if (hasId(existing)) have.add(existing.id);
  for (const item of items) {
    if (!hasId(item) || have.has(item.id)) continue;
    adjust?.(item);
    state[key].push(item);
    have.add(item.id);
  }
}

function monthKey(c: Loose): string | null {
  return Number.isInteger(c.month) && Number.isInteger(c.year) ? `${c.year}-${c.month}` : null;
}

/**
 * A cycle is one calendar month, so a local cycle for a month the remote
 * already has is the same cycle: it is not added, and the goals and reviews that
 * pointed at it move under the remote one. (Auto-seeded cycles would otherwise
 * show up as twins.) Returns local id -> remote id for those.
 */
function foldCycles(state: Loose, items: unknown): Map<string, string> {
  const remap = new Map<string, string>();
  if (!Array.isArray(items) || items.length === 0) return remap;
  if (!Array.isArray(state.cycles)) state.cycles = [];

  const haveIds = new Set<string>();
  const withGoals = new Set<string>();
  for (const o of Array.isArray(state.objectives) ? state.objectives : []) {
    if (o && typeof o.cycleId === 'string') withGoals.add(o.cycleId);
  }
  // Per month, the remote cycle to adopt: one that has goals, then the oldest, then the lowest id.
  const adopt = new Map<string, Loose>();
  for (const c of state.cycles) {
    if (!hasId(c)) continue;
    haveIds.add(c.id);
    const key = monthKey(c);
    if (key && (!adopt.has(key) || beats(c, adopt.get(key)!, withGoals))) adopt.set(key, c);
  }

  for (const c of items) {
    if (!hasId(c) || haveIds.has(c.id)) continue;
    const key = monthKey(c);
    const twin = key ? adopt.get(key) : undefined;
    if (twin) {
      remap.set(c.id, twin.id);
      continue;
    }
    state.cycles.push(c);
    haveIds.add(c.id);
    if (key) adopt.set(key, c);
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
 * by when it ran), and each new focus session adds one pomodoro and its minutes
 * to the day's totals, the way recording a session does. The task count is not
 * derivable from sessions, so the larger of the two stays.
 */
function foldHistory(state: Loose, items: unknown): void {
  if (!Array.isArray(items) || items.length === 0) return;
  if (!Array.isArray(state.history)) state.history = [];
  for (const rec of items) {
    if (!rec || typeof rec.date !== 'string') continue;
    const day = state.history.find((r: Loose) => r && r.date === rec.date);
    if (!day) {
      state.history.push(rec);
      continue;
    }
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
}
