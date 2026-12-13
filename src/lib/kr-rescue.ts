/**
 * The one-click rescue for a key result (RFC 0002 §3), shared by the drift nudge
 * and RFC 0004's cold-start prompt: which action moves the key result today, and
 * whether the user already acted on it. Pure: plain data in, no storage imports,
 * so pure-Node tests can pin every rule with fixed dates.
 */
import {
  toLocalDateKey,
  type PaceCycle,
  type PaceDailyRecord,
  type PaceKeyResult,
  type PaceObjective,
  type PaceTask,
} from './pace';
import type { PomodoroTask } from './pomodoro-storage'; // a type only: erased, so this module stays storage-free

// ===== Input shapes (structural subsets of the storage types) =====

export type RescueCycle = PaceCycle;
export type RescueObjective = PaceObjective;
export type RescueKeyResult = PaceKeyResult & { unit?: string; confidence?: string };
export type RescueTask = PaceTask & {
  title: string;
  category?: string;
  estimatedPomodoros: number;
  completedPomodoros: number;
  createdAt?: string;
};
export type RescueHistoryDay = PaceDailyRecord;

/** Everything the rescue ladder reads. The drift nudge's input is a superset. */
export interface RescueInput {
  /** Local calendar date, 'YYYY-MM-DD'. */
  todayISO: string;
  cycles: RescueCycle[];
  objectives: RescueObjective[];
  keyResults: RescueKeyResult[];
  tasks: RescueTask[];
  history: RescueHistoryDay[];
  /** Today's plan: the displayed queue and the tasks skipped today. */
  plan: { taskIds: string[]; skippedIds: string[] };
  /** Open tasks in Day plan rank order (rankTasks), skipped tasks excluded. */
  rankedOpenTaskIds: string[];
  /** The task being focused in Session right now, if any. */
  activeTaskId: string | null;
}

export type KrRescue =
  /** Point at the habit's row in the Day plan Habits panel; writes nothing. */
  | { kind: 'show_habit'; habitId: string; habitName: string }
  /** Queue an open task already linked to the key result. */
  | { kind: 'add_to_today'; taskId: string; taskTitle: string }
  /** Relink an open task from the same-titled key result of an earlier cycle. */
  | { kind: 'move_to_cycle'; taskId: string; taskTitle: string }
  /** Create a first task for the key result. */
  | { kind: 'starter_task' };


/** Categories whose tasks are never queued for the user today. */
export const NOT_FOR_TODAY = new Set(['delegate', 'delete']);

function cycleOrder(c: RescueCycle): number {
  return c.year * 12 + c.month;
}

/**
 * Open tasks linked to the same-titled key result (under a same-titled
 * objective) of earlier cycles, one group per cycle, newest cycle first.
 * Cloning copies titles, so this finds the work that rolled over (ADR-0012)
 * but still counts for the old key result.
 */
export function rolledOverTaskGroups(input: RescueInput, cycle: RescueCycle, kr: RescueKeyResult): string[][] {
  const objective = input.objectives.find(o => o.id === kr.objectiveId);
  if (!objective) return [];
  const title = objective.title.trim();
  const krTitle = kr.title.trim();
  const earlier = input.cycles
    .filter(c => cycleOrder(c) < cycleOrder(cycle))
    .sort((a, b) => cycleOrder(b) - cycleOrder(a));
  const groups: string[][] = [];
  for (const c of earlier) {
    const objIds = new Set(input.objectives.filter(o => o.cycleId === c.id && o.title.trim() === title).map(o => o.id));
    const krIds = new Set(input.keyResults.filter(k => objIds.has(k.objectiveId) && k.title.trim() === krTitle).map(k => k.id));
    const ids = input.tasks
      .filter(t => t.keyResultId && krIds.has(t.keyResultId) && !t.isCompleted && !NOT_FOR_TODAY.has(t.category ?? ''))
      .map(t => t.id);
    if (ids.length > 0) groups.push(ids);
  }
  return groups;
}

/**
 * The user already acted on this key result today: a linked task is in today's
 * plan, was completed today, had a focus session today, was skipped today (a
 * skip is a decision the strip never undoes), or is the active Session task.
 */
export function actedOnToday(input: RescueInput, linkedIds: Set<string>, rolledIds: string[]): boolean {
  const { todayISO, plan } = input;
  if (plan.taskIds.some(id => linkedIds.has(id))) return true;
  if (plan.skippedIds.some(id => linkedIds.has(id) || rolledIds.includes(id))) return true;
  if (input.activeTaskId && linkedIds.has(input.activeTaskId)) return true;
  for (const t of input.tasks) {
    if (linkedIds.has(t.id) && t.isCompleted && t.completedAt && toLocalDateKey(t.completedAt) === todayISO) return true;
  }
  const day = input.history.find(d => d.date === todayISO);
  return !!day && day.sessions.some(s => s.type === 'focus' && s.completed && !!s.taskId && linkedIds.has(s.taskId));
}

/** The task already has focus work: a completed pomodoro or a completed focus session. */
function hasLoggedFocus(input: RescueInput, task: RescueTask): boolean {
  if (task.completedPomodoros > 0) return true;
  return input.history.some(day => day.sessions.some(s => s.type === 'focus' && s.completed && s.taskId === task.id));
}

export function rescueFor(input: RescueInput, kr: RescueKeyResult, rolledGroups: string[][]): KrRescue {
  const byId = new Map(input.tasks.map(t => [t.id, t]));
  const inPlan = new Set(input.plan.taskIds);
  const skipped = new Set(input.plan.skippedIds);
  const pick = (eligible: (t: RescueTask) => boolean): RescueTask | undefined => {
    for (const id of input.rankedOpenTaskIds) {
      const t = byId.get(id);
      if (t && !t.isCompleted && !NOT_FOR_TODAY.has(t.category ?? '') && !skipped.has(t.id) && eligible(t)) {
        return t;
      }
    }
    return undefined;
  };
  const own = pick(t => t.keyResultId === kr.id && !inPlan.has(t.id));
  if (own) return { kind: 'add_to_today', taskId: own.id, taskTitle: own.title };
  // A rolled-over task often sits in today's plan already: moving it still helps,
  // because only then does its work count for this cycle's key result. The
  // newest earlier cycle goes first; Day plan rank breaks ties within a cycle.
  // Focus key results count a task's whole session history, so moving a task
  // that already has focus work would carry that work over: into this key
  // result, and out of the closed cycle's. Either side counting focus is
  // enough to keep a worked task where it is.
  const countsFocus = (mode: string | undefined) => mode === 'focus_hours' || mode === 'focus_pomodoros';
  const krById = new Map(input.keyResults.map(k => [k.id, k]));
  const movable = (t: RescueTask) => {
    if (!hasLoggedFocus(input, t)) return true;
    const from = t.keyResultId ? krById.get(t.keyResultId) : undefined;
    return !countsFocus(kr.completionMode) && !countsFocus(from?.completionMode);
  };
  for (const group of rolledGroups) {
    const rolled = pick(t => group.includes(t.id) && movable(t));
    if (rolled) return { kind: 'move_to_cycle', taskId: rolled.id, taskTitle: rolled.title };
  }
  return { kind: 'starter_task' };
}

/**
 * The task every "first step" surface adds for a key result (the starter rescue,
 * First-Win's step 2, the empty plan's form): one pomodoro, Do, today, linked.
 * The caller chooses the id, so a retry finds its own task.
 */
export function newStarterTask(input: { id: string; title: string; keyResultId: string; now?: string }): PomodoroTask {
  return {
    id: input.id,
    title: input.title,
    estimatedPomodoros: 1,
    completedPomodoros: 0,
    isCompleted: false,
    createdAt: input.now ?? new Date().toISOString(),
    category: 'do',
    bucket: 'today',
    keyResultId: input.keyResultId,
    todos: [],
    comments: [],
  };
}
