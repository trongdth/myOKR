// OKR storage helpers — Automerge persistence + UI wrappers

import { getAutomergeDoc, updateAutomergeDoc, sanitizeForAutomerge, plainId, type AppState } from './automerge-storage';
import { findReviewForWeek, isDraftReview } from './review-weeks';
import { pickMonthCycle, resolveCurrentCycle } from './month-cycle';
import {
  COMPLETION_MODE_HELPER,
  COMPLETION_MODE_META,
  CONFIDENCE_META,
  CONFIDENCE_VALUES,
  DEFAULT_KR_TARGET,
  type CompletionMode,
  type Confidence,
  type Habit,
  type KeyResult,
  type OKRCycle,
  type Objective,
  type ReviewEntry,
  type ReviewPrompt,
  type ReviewPromptType,
  type WalkthroughState,
  type WeeklyReview,
} from './domain-types';
import {
  getCurrentWeekEnd,
  getCurrentWeekStart,
  getMondaysForCycle,
  getRecentMondays,
  getWeekEndFromStart,
} from './date-utils';
import {
  normalizeCycle as normalizeCycleCore,
  normalizeKeyResult as normalizeKeyResultCore,
  normalizeObjective as normalizeObjectiveCore,
  normalizeReview as normalizeReviewCore,
  type NormalizeOptions,
} from './normalizers';
import {
  cloneCycleStructure,
  cloneGoals,
  computeObjectiveProgress,
  computeOverallProgress,
  cycleDisplayName,
  formatKrSubtitle,
  generateId,
  getEffectiveCurrentValue,
  getEffectiveCurrentValueAsOf,
  getMonthLabel,
  getMonthName,
  isTickInCycleMonth,
  newHabit,
  newMonthCycle,
} from './okr-pure';

export {
  COMPLETION_MODE_HELPER,
  COMPLETION_MODE_META,
  CONFIDENCE_META,
  CONFIDENCE_VALUES,
  DEFAULT_KR_TARGET,
  cloneCycleStructure,
  cloneGoals,
  computeObjectiveProgress,
  computeOverallProgress,
  cycleDisplayName,
  findReviewForWeek,
  formatKrSubtitle,
  getCurrentWeekEnd,
  getCurrentWeekStart,
  getEffectiveCurrentValue,
  getEffectiveCurrentValueAsOf,
  getMondaysForCycle,
  getMonthLabel,
  getMonthName,
  getRecentMondays,
  getWeekEndFromStart,
  isDraftReview,
  isTickInCycleMonth,
  newMonthCycle,
  resolveCurrentCycle,
  type CompletionMode,
  type Confidence,
  type KeyResult,
  type OKRCycle,
  type Objective,
  type ReviewEntry,
  type ReviewPrompt,
  type ReviewPromptType,
  type WalkthroughState,
  type WeeklyReview,
};

const UI_NORMALIZE_OPTS: NormalizeOptions = {
  fallbackId: (kind, index) => (
    kind === 'cycle' || kind === 'objective'
      ? crypto.randomUUID()
      : `missing-${kind}-${index}`
  ),
};

export function normalizeCycle(c: unknown, index = 0): OKRCycle | null {
  return normalizeCycleCore(c, { ...UI_NORMALIZE_OPTS, index });
}

export function normalizeObjective(o: unknown, index = 0): Objective | null {
  return normalizeObjectiveCore(o, { ...UI_NORMALIZE_OPTS, index });
}

function normalizeKeyResult(k: unknown, index = 0): KeyResult | null {
  return normalizeKeyResultCore(k, { ...UI_NORMALIZE_OPTS, index });
}

function normalizeReview(r: unknown, index = 0): WeeklyReview | null {
  return normalizeReviewCore(r, { ...UI_NORMALIZE_OPTS, index });
}

export function generateDefaultCycles(): OKRCycle[] {
  const now = new Date();
  const currentMonth = now.getMonth();
  const currentYear = now.getFullYear();

  const nextMonth = currentMonth === 11 ? 0 : currentMonth + 1;
  const nextYear = currentMonth === 11 ? currentYear + 1 : currentYear;

  return [
    {
      id: generateId(),
      name: getMonthName(currentMonth, currentYear),
      month: currentMonth,
      year: currentYear,
      isActive: true,
      createdAt: new Date().toISOString(),
    },
    {
      id: generateId(),
      name: getMonthName(nextMonth, nextYear),
      month: nextMonth,
      year: nextYear,
      isActive: false,
      createdAt: new Date().toISOString(),
    },
  ];
}

// ===== CYCLES =====

export async function loadCycles(): Promise<OKRCycle[]> {
  try {
    const doc = await getAutomergeDoc();
    const cycles = Array.isArray(doc.cycles)
      ? doc.cycles.map((c, i) => normalizeCycle(c, i)).filter((c): c is OKRCycle => c !== null)
      : [];
    return JSON.parse(JSON.stringify(cycles));
  } catch {
    return [];
  }
}

export async function saveCycles(cycles: OKRCycle[]): Promise<void> {
  await updateAutomergeDoc('Update cycles', (d) => {
    d.cycles = sanitizeForAutomerge(cycles);
  });
}

export async function getActiveCycle(): Promise<OKRCycle | null> {
  const [cycles, objectives] = await Promise.all([loadCycles(), loadObjectives()]);
  return resolveCurrentCycle(cycles, objectives);
}

export async function ensureCyclesExist(): Promise<OKRCycle[]> {
  const existing = await loadCycles();
  if (existing.length > 0) return existing;
  await updateAutomergeDoc('Ensure cycles', (d) => {
    if (Array.isArray(d.cycles) && d.cycles.length > 0) return;
    const defaults = sanitizeForAutomerge(generateDefaultCycles());
    if (Array.isArray(d.cycles)) d.cycles.push(...defaults);
    else d.cycles = defaults;
  });
  return loadCycles();
}

// ===== OBJECTIVES =====

export async function loadObjectives(): Promise<Objective[]> {
  try {
    const doc = await getAutomergeDoc();
    const objs = Array.isArray(doc.objectives)
      ? doc.objectives.map((o, i) => normalizeObjective(o, i)).filter((o): o is Objective => o !== null)
      : [];
    return JSON.parse(JSON.stringify(objs));
  } catch {
    return [];
  }
}

export async function saveObjectives(objectives: Objective[]): Promise<void> {
  await updateAutomergeDoc('Update objectives', (d) => {
    d.objectives = sanitizeForAutomerge(objectives);
  });
}

// ===== KEY RESULTS =====

export async function loadKeyResults(): Promise<KeyResult[]> {
  try {
    const doc = await getAutomergeDoc();
    const krs = Array.isArray(doc.keyResults)
      ? doc.keyResults.map((k, i) => normalizeKeyResult(k, i)).filter((k): k is KeyResult => k !== null)
      : [];
    return JSON.parse(JSON.stringify(krs));
  } catch {
    return [];
  }
}

export async function saveKeyResults(keyResults: KeyResult[]): Promise<void> {
  await updateAutomergeDoc('Update keyResults', (d) => {
    d.keyResults = sanitizeForAutomerge(keyResults);
  });
}

// ===== IN-PLACE WRITERS (persistence rule 11) =====

type OkrList = 'cycles' | 'objectives' | 'keyResults' | 'habits';

function listOf(d: AppState, key: OkrList): unknown[] {
  const doc = d as unknown as Record<OkrList, unknown[] | undefined>;
  if (!Array.isArray(doc[key])) doc[key] = [];
  return doc[key]!;
}

function plainList<T>(list: unknown, normalize: (x: unknown, index: number) => T | null): T[] {
  return Array.isArray(list) ? list.map((x, i) => normalize(x, i)).filter((x): x is T => x !== null) : [];
}

const hasRealId = (x: unknown): boolean => plainId(x).trim() !== '';
const storedCycles = (d: AppState) => plainList(d.cycles, (x, i) => (hasRealId(x) ? normalizeCycle(x, i) : null));
const objectiveRefs = (d: AppState) => plainList(d.objectives, normalizeObjective);
const storedObjectives = (d: AppState) => plainList(d.objectives, (x, i) => (hasRealId(x) ? normalizeObjective(x, i) : null));
const storedKeyResults = (d: AppState) => plainList(d.keyResults, normalizeKeyResult);

export interface NewGoal {
  objectiveId?: string;
  keyResultId?: string;
  habitId?: string;
  objective: { title: string; reward?: string };
  keyResult: { title: string; mode: CompletionMode; targetValue: number; currentValue?: number };
  habit?: { name: string };
}

export interface GoalWrite {
  cycle: OKRCycle;
  cycleCreated: boolean;
  objective: Objective;
  keyResult: KeyResult;
  habit: Habit | null;
  cycles: OKRCycle[];
  objectives: Objective[];
  keyResults: KeyResult[];
}

export async function createGoal(
  target: { cycleId: string } | { month: number; year: number },
  goal: NewGoal,
  now: string = new Date().toISOString(),
): Promise<GoalWrite | null> {
  const objectiveId = goal.objectiveId ?? generateId();
  const keyResultId = goal.keyResultId ?? generateId();
  const habitId = goal.habitId ?? (goal.habit ? generateId() : undefined);
  const out: { value: GoalWrite | null } = { value: null };

  await updateAutomergeDoc('Create goal', (d) => {
    const cycles = storedCycles(d);
    const objectives = storedObjectives(d);
    const keyResults = storedKeyResults(d);

    const storedObjective = objectives.find((o) => o.id === objectiveId);
    const storedKr = keyResults.find((k) => k.id === keyResultId);

    let cycle: OKRCycle | undefined;
    let cycleCreated = false;
    if (storedObjective) {
      cycle = cycles.find((c) => c.id === storedObjective.cycleId);
      if (!cycle) return;
    } else if ('cycleId' in target) {
      cycle = cycles.find((c) => c.id === target.cycleId);
      if (!cycle) return;
    } else {
      cycle = pickMonthCycle(cycles, target.month, target.year, objectiveRefs(d)) ?? undefined;
      if (!cycle) {
        cycle = newMonthCycle(target.month, target.year, now);
        listOf(d, 'cycles').push(sanitizeForAutomerge(cycle));
        cycleCreated = true;
      }
    }

    let objective = storedObjective;
    if (!objective) {
      const order = Math.max(-1, ...objectives.filter((o) => o.cycleId === cycle!.id).map((o) => o.order)) + 1;
      objective = {
        id: objectiveId,
        cycleId: cycle.id,
        title: goal.objective.title,
        ...(goal.objective.reward ? { reward: goal.objective.reward } : {}),
        order,
        createdAt: now,
      };
      listOf(d, 'objectives').push(sanitizeForAutomerge(objective));
    }

    let keyResult = storedKr;
    if (!keyResult) {
      keyResult = {
        id: keyResultId,
        objectiveId,
        title: goal.keyResult.title,
        targetValue: goal.keyResult.targetValue,
        currentValue: goal.keyResult.currentValue ?? 0,
        unit: COMPLETION_MODE_META[goal.keyResult.mode].unit,
        confidence: 'not_set',
        completionMode: goal.keyResult.mode,
        order: 0,
        createdAt: now,
        updatedAt: now,
        ...(habitId ? { habitId } : {}),
      };
      listOf(d, 'keyResults').push(sanitizeForAutomerge(keyResult));
    }

    let habit: Habit | null = null;
    if (habitId) {
      const habits = listOf(d, 'habits') as Array<{ id?: string } | null>;
      const storedHabit = habits.find((h) => plainId(h) === habitId);
      if (storedHabit) {
        habit = JSON.parse(JSON.stringify(storedHabit));
      } else if (goal.habit) {
        habit = newHabit({ id: habitId, name: goal.habit.name, now });
        habits.push(sanitizeForAutomerge(habit));
      }
    }

    out.value = {
      cycle, cycleCreated, objective, keyResult, habit,
      cycles: cycleCreated ? [...cycles, cycle] : cycles,
      objectives: storedObjective ? objectives : [...objectives, objective],
      keyResults: storedKr ? keyResults : [...keyResults, keyResult],
    };
  });
  return out.value;
}

export async function appendKeyResult(kr: KeyResult): Promise<KeyResult[] | null> {
  const out: { value: KeyResult[] | null } = { value: null };
  await updateAutomergeDoc('Add key result', (d) => {
    if (!storedObjectives(d).some((o) => o.id === kr.objectiveId)) return;
    const keyResults = storedKeyResults(d);
    if (keyResults.some((k) => k.id === kr.id)) {
      out.value = keyResults;
      return;
    }
    listOf(d, 'keyResults').push(sanitizeForAutomerge(kr));
    out.value = [...keyResults, kr];
  });
  return out.value;
}

export async function ensureCycleForMonth(
  month: number,
  year: number,
  opts: { id?: string; now?: string } = {},
): Promise<{ cycle: OKRCycle; created: boolean; cycles: OKRCycle[] }> {
  const out: { value: { cycle: OKRCycle; created: boolean; cycles: OKRCycle[] } | null } = { value: null };
  await updateAutomergeDoc('Ensure cycle for month', (d) => {
    const cycles = storedCycles(d);
    const existing = pickMonthCycle(cycles, month, year, objectiveRefs(d));
    if (existing) {
      out.value = { cycle: existing, created: false, cycles };
      return;
    }
    const cycle = newMonthCycle(month, year, opts.now ?? new Date().toISOString(), opts.id);
    listOf(d, 'cycles').push(sanitizeForAutomerge(cycle));
    out.value = { cycle, created: true, cycles: [...cycles, cycle] };
  });
  return out.value!;
}

export type GoalsCopy =
  | { status: 'source-missing' }
  | { status: 'refused'; reason: 'has-goals' | 'nothing-to-copy'; cycle: OKRCycle | null }
  | {
      status: 'copied';
      cycle: OKRCycle;
      cycleCreated: boolean;
      copied: number;
      cycles: OKRCycle[];
      objectives: Objective[];
      keyResults: KeyResult[];
    };

function writeClonedGoals(d: AppState, built: { cycle: OKRCycle; objectives: Objective[]; keyResults: KeyResult[] }): GoalsCopy {
  const cycles = storedCycles(d);
  const objectives0 = storedObjectives(d);
  const refs = objectiveRefs(d);
  const existing = pickMonthCycle(cycles, built.cycle.month, built.cycle.year, refs);
  const hasGoals = existing ? refs.some((o) => o.cycleId === existing.id) : false;
  if (hasGoals) return { status: 'refused', reason: 'has-goals', cycle: existing };
  if (built.objectives.length === 0) return { status: 'refused', reason: 'nothing-to-copy', cycle: existing };

  const cycle = existing ?? built.cycle;
  const keyResults0 = storedKeyResults(d);
  if (!existing) listOf(d, 'cycles').push(sanitizeForAutomerge(built.cycle));
  const pushedObjectives = built.objectives.map((o) => ({ ...o, cycleId: cycle.id }));
  const objectivesList = listOf(d, 'objectives');
  for (const o of pushedObjectives) objectivesList.push(sanitizeForAutomerge(o));
  const keyResultsList = listOf(d, 'keyResults');
  for (const kr of built.keyResults) keyResultsList.push(sanitizeForAutomerge(kr));
  return {
    status: 'copied', cycle, cycleCreated: !existing, copied: built.objectives.length,
    cycles: existing ? cycles : [...cycles, built.cycle],
    objectives: [...objectives0, ...pushedObjectives],
    keyResults: [...keyResults0, ...built.keyResults],
  };
}

export async function appendClonedCycle(built: { cycle: OKRCycle; objectives: Objective[]; keyResults: KeyResult[] }): Promise<GoalsCopy> {
  const out: { value: GoalsCopy } = { value: { status: 'refused', reason: 'nothing-to-copy', cycle: null } };
  await updateAutomergeDoc('Clone cycle', (d) => {
    out.value = writeClonedGoals(d, built);
  });
  return out.value;
}

export async function copyGoalsToMonth(
  sourceCycleId: string,
  month: number,
  year: number,
  now: string = new Date().toISOString(),
): Promise<GoalsCopy> {
  const out: { value: GoalsCopy } = { value: { status: 'source-missing' } };
  await updateAutomergeDoc('Copy goals to a month', (d) => {
    const source = storedCycles(d).find((c) => c.id === sourceCycleId);
    if (!source) return;
    const cycle = newMonthCycle(month, year, now);
    const { objectives, keyResults } = cloneGoals(
      storedObjectives(d).filter((o) => o.cycleId === source.id),
      storedKeyResults(d),
      cycle.id,
      now,
    );
    out.value = writeClonedGoals(d, { cycle, objectives, keyResults });
  });
  return out.value;
}

export async function countMonthGoals(month: number, year: number): Promise<number> {
  const [cycles, objectives] = await Promise.all([loadCycles(), loadObjectives()]);
  const cycle = pickMonthCycle(cycles, month, year, objectives);
  return cycle ? objectives.filter((o) => o.cycleId === cycle.id).length : 0;
}

// ===== REVIEWS =====

export async function loadReviews(): Promise<WeeklyReview[]> {
  try {
    const doc = await getAutomergeDoc();
    const revs = Array.isArray(doc.reviews)
      ? doc.reviews.map((r, i) => normalizeReview(r, i)).filter((r): r is WeeklyReview => r !== null)
      : [];
    return JSON.parse(JSON.stringify(revs));
  } catch {
    return [];
  }
}

export async function saveReviews(reviews: WeeklyReview[]): Promise<void> {
  await updateAutomergeDoc('Update reviews', (d) => {
    d.reviews = sanitizeForAutomerge(reviews);
  });
}

export async function saveReviewDraft(draft: WeeklyReview): Promise<void> {
  await updateAutomergeDoc('Save review draft', (d) => {
    const reviews = Array.isArray(d.reviews) ? d.reviews : [];
    const idx = reviews.findIndex((r) => r && r.weekStartDate === draft.weekStartDate);
    if (idx >= 0) {
      if (reviews[idx].completedAt) return;
      reviews[idx] = sanitizeForAutomerge(draft);
    } else {
      reviews.push(sanitizeForAutomerge(draft));
    }
  });
}

export async function saveCompletedReview(review: WeeklyReview): Promise<void> {
  await updateAutomergeDoc('Save completed review', (d) => {
    const reviews = Array.isArray(d.reviews) ? d.reviews : [];
    const idx = reviews.findIndex((r) => r && r.weekStartDate === review.weekStartDate);
    const clean = sanitizeForAutomerge({ ...review, completedAt: review.completedAt ?? new Date().toISOString() });
    if (idx >= 0) reviews[idx] = clean;
    else reviews.push(clean);
  });
}

export async function reopenReview(weekStart: string): Promise<void> {
  await updateAutomergeDoc('Reopen review', (d) => {
    const reviews = Array.isArray(d.reviews) ? d.reviews : [];
    const idx = reviews.findIndex((r) => r && r.weekStartDate === weekStart);
    if (idx >= 0 && reviews[idx].completedAt) delete reviews[idx].completedAt;
  });
}

// ===== WALKTHROUGH =====

export async function loadWalkthroughState(): Promise<WalkthroughState> {
  try {
    const doc = await getAutomergeDoc();
    return doc.walkthroughState || 'not_seen';
  } catch {
    return 'not_seen';
  }
}

export async function saveWalkthroughState(state: WalkthroughState): Promise<void> {
  await updateAutomergeDoc('Update walkthroughState', (d) => {
    d.walkthroughState = state;
  });
}

export function shouldShowWalkthrough(state: WalkthroughState): boolean {
  return state === 'not_seen';
}
