// OKR storage helpers — Automerge persistence + UI wrappers

import {
  getAutomergeDoc,
  plainId,
  plainStr,
  sanitizeForAutomerge,
  updateAutomergeDoc,
  updateAutomergeDocWithDeadline,
  type AppState,
} from './automerge-storage';
import { findReviewForWeek, isDraftReview, isFinishedWeek, weekEndOf } from './review-weeks';
import { pickMonthCycle, resolveCurrentCycle, resolveTodayCycle } from './month-cycle';
import { getExclusiveCycleForDate, getExclusiveCycleMondays } from './cycle-windows';
import { addDaysStr, toLocalDateKey } from './pace';
import { buildReflectPrompts, type ReviewInsightsInput } from './review-insights';
import { WriteValidationError, resolveEntityId } from './mcp-write-validation';
import {
  COMPLETION_MODE_HELPER,
  COMPLETION_MODE_META,
  CONFIDENCE_META,
  CONFIDENCE_VALUES,
  DEFAULT_KR_TARGET,
  type CompletionMode,
  type Confidence,
  type DailyRecord,
  type Habit,
  type KeyResult,
  type OKRCycle,
  type Objective,
  type PomodoroTask,
  type ReviewEntry,
  type ReviewPrompt,
  type ReviewPromptType,
  type WalkthroughState,
  type WeeklyReview,
} from './domain-types';
import {
  getCurrentWeekEnd,
  getCurrentWeekStart,
  getLocalDateString,
  getMondaysForCycle,
  getRecentMondays,
  getWeekEndFromStart,
  parseDateKey,
  parseIsoDateParts,
} from './date-utils';
import {
  aggregateHistoryByDate,
  normalizeCycle as normalizeCycleCore,
  normalizeDailyRecord as normalizeDailyRecordCore,
  normalizeHabit as normalizeHabitCore,
  normalizeKeyResult as normalizeKeyResultCore,
  normalizeObjective as normalizeObjectiveCore,
  normalizeReview as normalizeReviewCore,
  normalizeSettings as normalizeSettingsCore,
  normalizeTask as normalizeTaskCore,
  type NormalizeOptions,
} from './normalizers';
import {
  cloneCycleStructure,
  cloneGoals,
  computeObjectiveProgress,
  computeOverallProgress,
  computeWeekTaskPomos,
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
  opts: { id?: string; now?: string; deadlineEpochMs?: number } = {},
): Promise<{ cycle: OKRCycle; created: boolean; cycles: OKRCycle[] }> {
  const out: { value: { cycle: OKRCycle; created: boolean; cycles: OKRCycle[] } | null } = { value: null };
  const requestedId = opts.id !== undefined ? opts.id.trim() : undefined;
  if (opts.id !== undefined && !requestedId) {
    throw new WriteValidationError('Cycle ID must not be empty.');
  }
  await updateAutomergeDocWithDeadline('Ensure cycle for month', (d) => {
    const rawCycles = Array.isArray(d.cycles) ? d.cycles : [];
    const cycles = storedCycles(d);
    const existing = pickMonthCycle(cycles, month, year, objectiveRefs(d));
    if (requestedId) {
      const collidingId = resolveEntityId(rawCycles, requestedId, plainId, 'Cycle');
      if (collidingId && (!existing || existing.id !== collidingId)) {
        throw new WriteValidationError(`Cycle ID already exists: ${requestedId}`, 'CONFLICT');
      }
    }
    if (existing) {
      out.value = { cycle: existing, created: false, cycles };
      return;
    }
    const cycle = newMonthCycle(month, year, opts.now ?? new Date().toISOString(), requestedId);
    listOf(d, 'cycles').push(sanitizeForAutomerge(cycle));
    out.value = { cycle, created: true, cycles: [...cycles, cycle] };
  }, opts.deadlineEpochMs);
  return out.value!;
}

export async function deleteCycleInPlace(
  cycleId: string,
  opts: { todayISO?: string; enforceTodayCycleGuard?: boolean; deadlineEpochMs?: number } = {},
): Promise<{ deleted: boolean; cycleId: string }> {
  const todayISO = opts.todayISO ?? getLocalDateString();
  const todayParts = parseIsoDateParts(todayISO);
  if (!todayParts) {
    throw new WriteValidationError(`Invalid todayISO: ${todayISO}`);
  }
  const currentMonthIdx = todayParts.year * 12 + (todayParts.month - 1);
  const enforceTodayCycleGuard = opts.enforceTodayCycleGuard !== false;
  let deletedId = '';

  await updateAutomergeDocWithDeadline('Delete cycle', (d) => {
    if (!Array.isArray(d.cycles)) {
      throw new WriteValidationError(`Cycle not found: ${cycleId}`, 'NOT_FOUND');
    }
    const resolvedId = resolveEntityId(d.cycles, cycleId, plainId, 'Cycle');
    if (!resolvedId) {
      throw new WriteValidationError(`Cycle not found: ${cycleId}`, 'NOT_FOUND');
    }
    const idx = d.cycles.findIndex((c) => plainId(c) === resolvedId);
    const cycle = normalizeCycle(d.cycles[idx], idx);
    if (!cycle) {
      throw new WriteValidationError(`Cycle not found: ${cycleId}`, 'NOT_FOUND');
    }

    if ((cycle.year * 12 + cycle.month) <= currentMonthIdx) {
      throw new WriteValidationError(
        `Cannot delete current or past cycle "${cycle.name}". Only future empty cycles can be deleted.`,
        'CYCLE_NOT_FUTURE',
      );
    }

    const cycles = storedCycles(d);
    const objectives = storedObjectives(d);
    if (enforceTodayCycleGuard) {
      const activeTodayCycle = resolveTodayCycle(cycles, objectives, todayISO);
      if (activeTodayCycle?.id === resolvedId) {
        throw new WriteValidationError(
          `Cannot delete cycle "${cycle.name}" because it is the active Day plan cycle for today's week.`,
          'CYCLE_ACTIVE_TODAY',
        );
      }
    }

    if (objectives.some((o) => o.cycleId === resolvedId)) {
      throw new WriteValidationError(
        `Cannot delete cycle "${cycle.name}" because it contains objectives.`,
        'CYCLE_NOT_EMPTY',
      );
    }

    const hasReviews = Array.isArray(d.reviews) && d.reviews.some((r) => {
      const rv = r as unknown as { cycleId?: unknown } | null;
      return rv && plainStr(rv.cycleId) === resolvedId;
    });
    if (hasReviews) {
      throw new WriteValidationError(
        `Cannot delete cycle "${cycle.name}" because weekly reviews reference it.`,
        'CYCLE_HAS_REVIEWS',
      );
    }

    d.cycles.splice(idx, 1);
    deletedId = resolvedId;
  }, opts.deadlineEpochMs);

  return { deleted: true, cycleId: deletedId };
}

export async function createObjectiveInPlace(
  input: { id?: string; cycleId: string; title: string; description?: string; reward?: string },
  opts: { nowIso?: string; deadlineEpochMs?: number } = {},
): Promise<Objective> {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const objId = input.id?.trim() || generateId();
  let outObj: Objective | null = null;

  await updateAutomergeDocWithDeadline('Create objective', (d) => {
    const cycles = Array.isArray(d.cycles) ? d.cycles : [];
    const resolvedCycleId = resolveEntityId(cycles, input.cycleId, plainId, 'Cycle');
    if (!resolvedCycleId) {
      throw new WriteValidationError(`Cycle not found: ${input.cycleId}`, 'NOT_FOUND');
    }

    const objs = listOf(d, 'objectives');
    const existingIdx = objs.findIndex((o) => plainId(o) === objId);
    if (existingIdx !== -1) {
      const norm = normalizeObjective(objs[existingIdx], existingIdx);
      if (norm) {
        outObj = JSON.parse(JSON.stringify(norm));
        return;
      }
    }

    const existingForCycle = storedObjectives(d).filter((o) => o.cycleId === resolvedCycleId);
    const order = Math.max(-1, ...existingForCycle.map((o) => o.order)) + 1;
    const objective: Objective = {
      id: objId,
      cycleId: resolvedCycleId,
      title: input.title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.reward !== undefined ? { reward: input.reward } : {}),
      order,
      createdAt: nowIso,
    };
    objs.push(sanitizeForAutomerge(objective));
    outObj = JSON.parse(JSON.stringify(objective));
  }, opts.deadlineEpochMs);

  return outObj!;
}

export async function updateObjectiveInPlace(
  objectiveId: string,
  patch: { title?: string; description?: string | null; reward?: string | null },
  opts: { deadlineEpochMs?: number } = {},
): Promise<Objective> {
  let outObj: Objective | null = null;

  await updateAutomergeDocWithDeadline('Update objective', (d) => {
    if (!Array.isArray(d.objectives)) {
      throw new WriteValidationError(`Objective not found: ${objectiveId}`, 'NOT_FOUND');
    }
    const resolvedId = resolveEntityId(d.objectives, objectiveId, plainId, 'Objective');
    if (!resolvedId) {
      throw new WriteValidationError(`Objective not found: ${objectiveId}`, 'NOT_FOUND');
    }
    const idx = d.objectives.findIndex((o) => plainId(o) === resolvedId);
    const raw = d.objectives[idx] as unknown as Record<string, unknown>;

    if (patch.title !== undefined) raw.title = patch.title;
    if (patch.description === null || patch.description === '') delete raw.description;
    else if (patch.description !== undefined) raw.description = patch.description;
    if (patch.reward === null || patch.reward === '') delete raw.reward;
    else if (patch.reward !== undefined) raw.reward = patch.reward;

    const norm = normalizeObjective(raw, idx);
    outObj = norm ? JSON.parse(JSON.stringify(norm)) : null;
  }, opts.deadlineEpochMs);

  return outObj!;
}

export async function deleteObjectiveInPlace(
  objectiveId: string,
  opts: {
    cascadeKeyResults?: boolean;
    clearTaskLinks?: boolean;
    nowIso?: string;
    deadlineEpochMs?: number;
  } = {},
): Promise<{ deleted: boolean; objectiveId: string; deletedKrIds: string[]; clearedTaskIds: string[] }> {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const clearTaskLinks = opts.clearTaskLinks !== false;
  let result = { deleted: false, objectiveId: '', deletedKrIds: [] as string[], clearedTaskIds: [] as string[] };

  await updateAutomergeDocWithDeadline('Delete objective', (d) => {
    if (!Array.isArray(d.objectives)) {
      throw new WriteValidationError(`Objective not found: ${objectiveId}`, 'NOT_FOUND');
    }
    const resolvedId = resolveEntityId(d.objectives, objectiveId, plainId, 'Objective');
    if (!resolvedId) {
      throw new WriteValidationError(`Objective not found: ${objectiveId}`, 'NOT_FOUND');
    }
    const objIdx = d.objectives.findIndex((o) => plainId(o) === resolvedId);
    const krs = Array.isArray(d.keyResults) ? d.keyResults : [];
    const childKrIds: string[] = [];
    for (const kr of krs) {
      const krObjId = plainStr((kr as unknown as { objectiveId?: unknown })?.objectiveId);
      if (krObjId === resolvedId) {
        const kid = plainId(kr);
        if (kid) childKrIds.push(kid);
      }
    }

    if (childKrIds.length > 0 && !opts.cascadeKeyResults) {
      throw new WriteValidationError(
        `Objective "${resolvedId}" still has ${childKrIds.length} key result(s). Pass cascadeKeyResults: true to delete the objective and its key results.`,
        'OBJECTIVE_HAS_KRS',
      );
    }

    const krIdSet = new Set(childKrIds);
    for (let i = krs.length - 1; i >= 0; i--) {
      if (plainStr((krs[i] as unknown as { objectiveId?: unknown })?.objectiveId) === resolvedId) {
        krs.splice(i, 1);
      }
    }
    d.objectives.splice(objIdx, 1);

    const clearedTaskIds: string[] = [];
    if (clearTaskLinks && krIdSet.size > 0 && Array.isArray(d.tasks)) {
      for (const rawTask of d.tasks) {
        const t = rawTask as unknown as Record<string, unknown> | null;
        if (!t) continue;
        const krRef = plainStr(t.keyResultId);
        if (krRef && krIdSet.has(krRef)) {
          delete t.keyResultId;
          t.updatedAt = nowIso;
          const tid = plainId(t);
          if (tid) clearedTaskIds.push(tid);
        }
      }
    }

    result = { deleted: true, objectiveId: resolvedId, deletedKrIds: childKrIds, clearedTaskIds };
  }, opts.deadlineEpochMs);

  return result;
}

export async function createKeyResultInPlace(
  input: {
    id?: string;
    objectiveId: string;
    title: string;
    targetValue: number;
    currentValue?: number;
    completionMode: CompletionMode;
    unit?: string;
    habitId?: string;
    confidence?: Confidence;
  },
  opts: { nowIso?: string; deadlineEpochMs?: number } = {},
): Promise<KeyResult> {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const krId = input.id?.trim() || generateId();
  let outKr: KeyResult | null = null;

  await updateAutomergeDocWithDeadline('Create key result', (d) => {
    const objectives = Array.isArray(d.objectives) ? d.objectives : [];
    const resolvedObjId = resolveEntityId(objectives, input.objectiveId, plainId, 'Objective');
    if (!resolvedObjId) {
      throw new WriteValidationError(`Objective not found: ${input.objectiveId}`, 'NOT_FOUND');
    }

    const krs = listOf(d, 'keyResults');
    const existingIdx = krs.findIndex((k) => plainId(k) === krId);
    if (existingIdx !== -1) {
      const norm = normalizeKeyResult(krs[existingIdx], existingIdx);
      if (norm) {
        outKr = JSON.parse(JSON.stringify(norm));
        return;
      }
    }

    let resolvedHabitId: string | undefined;
    if (input.habitId !== undefined) {
      if (input.completionMode !== 'habit') {
        throw new WriteValidationError('habitId can only be set when completionMode is "habit".');
      }
      const habits = Array.isArray(d.habits) ? d.habits : [];
      const foundHabit = resolveEntityId(habits, input.habitId, plainId, 'Habit');
      if (!foundHabit) {
        throw new WriteValidationError(`Habit not found: ${input.habitId}`, 'NOT_FOUND');
      }
      resolvedHabitId = foundHabit;
    }

    if (input.completionMode !== 'manual' && input.currentValue !== undefined && input.currentValue !== 0) {
      throw new WriteValidationError(
        `Cannot set manual currentValue on derived key result mode "${input.completionMode}".`,
        'DERIVED_KR_READONLY',
      );
    }

    const existingForObj = storedKeyResults(d).filter((k) => k.objectiveId === resolvedObjId);
    const order = Math.max(-1, ...existingForObj.map((k) => k.order)) + 1;
    const kr: KeyResult = {
      id: krId,
      objectiveId: resolvedObjId,
      title: input.title,
      targetValue: input.targetValue,
      currentValue: input.completionMode === 'manual' ? (input.currentValue ?? 0) : 0,
      unit: input.unit ?? COMPLETION_MODE_META[input.completionMode].unit,
      confidence: input.confidence ?? 'not_set',
      completionMode: input.completionMode,
      order,
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(resolvedHabitId ? { habitId: resolvedHabitId } : {}),
    };

    krs.push(sanitizeForAutomerge(kr));
    outKr = JSON.parse(JSON.stringify(kr));
  }, opts.deadlineEpochMs);

  return outKr!;
}

export async function updateKeyResultInPlace(
  krId: string,
  patch: {
    title?: string;
    targetValue?: number;
    currentValue?: number;
    completionMode?: CompletionMode;
    unit?: string;
    habitId?: string | null;
    confidence?: Confidence;
  },
  opts: { nowIso?: string; deadlineEpochMs?: number } = {},
): Promise<KeyResult> {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  let outKr: KeyResult | null = null;

  await updateAutomergeDocWithDeadline('Update key result', (d) => {
    if (!Array.isArray(d.keyResults)) {
      throw new WriteValidationError(`Key result not found: ${krId}`, 'NOT_FOUND');
    }
    const resolvedId = resolveEntityId(d.keyResults, krId, plainId, 'Key result');
    if (!resolvedId) {
      throw new WriteValidationError(`Key result not found: ${krId}`, 'NOT_FOUND');
    }
    const idx = d.keyResults.findIndex((k) => plainId(k) === resolvedId);
    const raw = d.keyResults[idx] as unknown as Record<string, unknown>;
    const currentNorm = normalizeKeyResult(raw, idx);
    const nextMode = patch.completionMode ?? currentNorm?.completionMode ?? 'manual';

    if (patch.currentValue !== undefined && nextMode !== 'manual') {
      throw new WriteValidationError(
        `Cannot set currentValue directly on derived key result (mode "${nextMode}"). Link tasks or habit ticks instead.`,
        'DERIVED_KR_READONLY',
      );
    }

    if (patch.habitId !== undefined && patch.habitId !== null && nextMode !== 'habit') {
      throw new WriteValidationError('habitId can only be linked when completionMode is "habit".');
    }

    if (patch.title !== undefined) raw.title = patch.title;
    if (patch.targetValue !== undefined) raw.targetValue = patch.targetValue;
    if (patch.completionMode !== undefined) {
      raw.completionMode = patch.completionMode;
      raw.unit = patch.unit ?? COMPLETION_MODE_META[patch.completionMode].unit;
      if (patch.completionMode !== 'habit' && patch.habitId === undefined) {
        delete raw.habitId;
      }
    } else if (patch.unit !== undefined) {
      raw.unit = patch.unit;
    }

    if (patch.currentValue !== undefined) {
      raw.currentValue = patch.currentValue;
    }
    if (patch.confidence !== undefined) {
      raw.confidence = patch.confidence;
    }

    if (patch.habitId === null || patch.habitId === '') {
      delete raw.habitId;
    } else if (patch.habitId !== undefined) {
      const habits = Array.isArray(d.habits) ? d.habits : [];
      const resolvedHabit = resolveEntityId(habits, patch.habitId, plainId, 'Habit');
      if (!resolvedHabit) {
        throw new WriteValidationError(`Habit not found: ${patch.habitId}`, 'NOT_FOUND');
      }
      raw.habitId = resolvedHabit;
      if (patch.completionMode === undefined && patch.unit === undefined) {
        raw.unit = COMPLETION_MODE_META.habit.unit;
      }
    }

    raw.updatedAt = nowIso;
    const norm = normalizeKeyResult(raw, idx);
    outKr = norm ? JSON.parse(JSON.stringify(norm)) : null;
  }, opts.deadlineEpochMs);

  return outKr!;
}

export async function deleteKeyResultInPlace(
  krId: string,
  opts: { clearTaskLinks?: boolean; nowIso?: string; deadlineEpochMs?: number } = {},
): Promise<{ deleted: boolean; keyResultId: string; clearedTaskIds: string[] }> {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const clearTaskLinks = opts.clearTaskLinks !== false;
  let result = { deleted: false, keyResultId: '', clearedTaskIds: [] as string[] };

  await updateAutomergeDocWithDeadline('Delete key result', (d) => {
    if (!Array.isArray(d.keyResults)) {
      throw new WriteValidationError(`Key result not found: ${krId}`, 'NOT_FOUND');
    }
    const resolvedId = resolveEntityId(d.keyResults, krId, plainId, 'Key result');
    if (!resolvedId) {
      throw new WriteValidationError(`Key result not found: ${krId}`, 'NOT_FOUND');
    }
    const idx = d.keyResults.findIndex((k) => plainId(k) === resolvedId);
    d.keyResults.splice(idx, 1);

    const clearedTaskIds: string[] = [];
    if (clearTaskLinks && Array.isArray(d.tasks)) {
      for (const rawTask of d.tasks) {
        const t = rawTask as unknown as Record<string, unknown> | null;
        if (!t) continue;
        if (plainStr(t.keyResultId) === resolvedId) {
          delete t.keyResultId;
          t.updatedAt = nowIso;
          const tid = plainId(t);
          if (tid) clearedTaskIds.push(tid);
        }
      }
    }

    result = { deleted: true, keyResultId: resolvedId, clearedTaskIds };
  }, opts.deadlineEpochMs);

  return result;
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
  opts: { deadlineEpochMs?: number } = {},
): Promise<GoalsCopy> {
  const out: { value: GoalsCopy } = { value: { status: 'source-missing' } };
  await updateAutomergeDocWithDeadline('Copy goals to a month', (d) => {
    const cycles = storedCycles(d);
    const resolvedSourceId = resolveEntityId(cycles, sourceCycleId, (c) => c.id, 'Cycle');
    const source = resolvedSourceId ? cycles.find((c) => c.id === resolvedSourceId) : undefined;
    if (!source) return;
    const cycle = newMonthCycle(month, year, now);
    const { objectives, keyResults } = cloneGoals(
      storedObjectives(d).filter((o) => o.cycleId === source.id),
      storedKeyResults(d),
      cycle.id,
      now,
    );
    out.value = writeClonedGoals(d, { cycle, objectives, keyResults });
  }, opts.deadlineEpochMs);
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
    if (!Array.isArray(d.reviews)) d.reviews = [];
    const reviews = d.reviews;
    const idx = reviews.findIndex((r) => r && plainStr((r as unknown as { weekStartDate?: unknown }).weekStartDate) === draft.weekStartDate);
    if (idx >= 0) {
      if ((reviews[idx] as unknown as { completedAt?: unknown }).completedAt) return;
      reviews[idx] = sanitizeForAutomerge(draft);
    } else {
      reviews.push(sanitizeForAutomerge(draft));
    }
  });
}

/**
 * Rule-11 UI draft autosave: merges only `dirtyEntryIds` and `dirtyPromptIds`
 * (plus fresh derived values / pomodoroStats) into any existing draft on disk,
 * preserving concurrent edits made by MCP or another device.
 */
export interface MergeReviewDraftResult {
  review: WeeklyReview | null;
  deletedExternally?: boolean;
}

export async function mergeReviewDraftInPlace(
  draft: WeeklyReview,
  dirtyEntryIds?: ReadonlySet<string>,
  dirtyPromptIds?: ReadonlySet<string>,
  dirtyDerivedEntryIds?: ReadonlySet<string>,
  opts: { requireExisting?: boolean } = {},
): Promise<MergeReviewDraftResult> {
  let saved: WeeklyReview | null = null;
  let deletedExternally = false;
  await updateAutomergeDoc('Save review draft in place', (d) => {
    if (!Array.isArray(d.reviews)) d.reviews = [];
    const reviews = d.reviews;
    const hasCompleted = reviews.some(
      (r) => r && plainStr((r as unknown as { weekStartDate?: unknown }).weekStartDate) === draft.weekStartDate && Boolean((r as unknown as { completedAt?: unknown }).completedAt),
    );
    if (hasCompleted) return;

    const idx = reviews.findIndex(
      (r) => r && plainStr((r as unknown as { weekStartDate?: unknown }).weekStartDate) === draft.weekStartDate,
    );
    if (idx === -1) {
      if (opts.requireExisting) {
        deletedExternally = true;
        return;
      }
      const clean = sanitizeForAutomerge(draft);
      reviews.push(clean);
      saved = JSON.parse(JSON.stringify(draft));
      return;
    }

    const existing = normalizeReview(reviews[idx], idx);
    if (!existing) {
      reviews[idx] = sanitizeForAutomerge(draft);
      saved = JSON.parse(JSON.stringify(draft));
      return;
    }

    const existingEntryMap = new Map(existing.entries.map((e) => [e.keyResultId, e]));
    const mergedEntries = draft.entries.map((e) => {
      if (!dirtyEntryIds || dirtyEntryIds.has(e.keyResultId) || !existingEntryMap.has(e.keyResultId)) {
        return e;
      }
      const diskEntry = existingEntryMap.get(e.keyResultId)!;
      if (dirtyDerivedEntryIds?.has(e.keyResultId)) {
        return {
          ...diskEntry,
          currentValue: e.currentValue,
          previousValue: e.previousValue,
        };
      }
      return diskEntry;
    });

    const existingPromptMap = new Map((existing.prompts ?? []).map((p) => [p.id, p]));
    const mergedPrompts = (draft.prompts ?? []).map((p) => {
      if (!dirtyPromptIds || dirtyPromptIds.has(p.id) || !existingPromptMap.has(p.id)) {
        return p;
      }
      return existingPromptMap.get(p.id)!;
    });

    const merged: WeeklyReview = {
      ...draft,
      id: existing.id || draft.id,
      entries: mergedEntries,
      prompts: mergedPrompts,
    };
    reviews[idx] = sanitizeForAutomerge(merged);
    saved = JSON.parse(JSON.stringify(merged));
  });
  return {
    review: saved,
    ...(deletedExternally ? { deletedExternally: true } : {}),
  };
}

export async function saveCompletedReview(review: WeeklyReview): Promise<void> {
  await updateAutomergeDoc('Save completed review', (d) => {
    if (!Array.isArray(d.reviews)) d.reviews = [];
    const reviews = d.reviews;
    const idx = reviews.findIndex((r) => r && plainStr((r as unknown as { weekStartDate?: unknown }).weekStartDate) === review.weekStartDate);
    const clean = sanitizeForAutomerge({ ...review, completedAt: review.completedAt ?? new Date().toISOString() });
    if (idx >= 0) reviews[idx] = clean;
    else reviews.push(clean);
  });
}

export async function reopenReview(weekStart: string): Promise<void> {
  await updateAutomergeDoc('Reopen review', (d) => {
    if (!Array.isArray(d.reviews)) return;
    const reviews = d.reviews;
    const idx = reviews.findIndex((r) => r && plainStr((r as unknown as { weekStartDate?: unknown }).weekStartDate) === weekStart);
    if (idx >= 0 && (reviews[idx] as unknown as { completedAt?: unknown }).completedAt) {
      delete (reviews[idx] as unknown as Record<string, unknown>).completedAt;
    }
  });
}

/**
 * Rule-11 UI helper: syncs Key Results' `currentValue` / `confidence` from
 * the latest completed weekly reviews in-place (never overwriting `d.keyResults`).
 */
export async function syncKeyResultsFromReviewsInPlace(nowIso: string = new Date().toISOString()): Promise<KeyResult[]> {
  let out: KeyResult[] = [];
  await updateAutomergeDoc('Sync key results from reviews', (d) => {
    const rawReviews = Array.isArray(d.reviews)
      ? d.reviews.map((r, i) => normalizeReview(r, i)).filter((r): r is WeeklyReview => r !== null)
      : [];
    const completed = rawReviews
      .filter((r) => Boolean(r.completedAt))
      .sort((a, b) => b.weekStartDate.localeCompare(a.weekStartDate));

    if (Array.isArray(d.keyResults)) {
      for (const rawKr of d.keyResults) {
        const krId = plainId(rawKr);
        if (!krId) continue;
        const latest = completed.find((r) => r.entries.some((e) => e.keyResultId === krId));
        if (!latest) continue;
        const entry = latest.entries.find((e) => e.keyResultId === krId);
        if (!entry) continue;
        const rec = rawKr as unknown as Record<string, unknown>;
        rec.currentValue = entry.currentValue;
        rec.confidence = entry.confidence;
        rec.updatedAt = nowIso;
      }
    }
    out = storedKeyResults(d);
  });
  return JSON.parse(JSON.stringify(out));
}

/**
 * Rule-11 UI helper: updates only repaired review entries & affected KRs in-place.
 */
export async function applyReviewRepairsInPlace(
  repairedByWeek: readonly WeeklyReview[],
  nowIso: string = new Date().toISOString(),
): Promise<void> {
  if (repairedByWeek.length === 0) return;
  await updateAutomergeDoc('Repair completed reviews', (d) => {
    if (!Array.isArray(d.reviews)) return;
    for (const rep of repairedByWeek) {
      const idx = d.reviews.findIndex((r) => r && plainStr((r as unknown as { weekStartDate?: unknown }).weekStartDate) === rep.weekStartDate);
      if (idx !== -1) {
        d.reviews[idx] = sanitizeForAutomerge(rep);
      }
    }
    const allReviews = d.reviews.map((r, i) => normalizeReview(r, i)).filter((r): r is WeeklyReview => r !== null);
    const completed = allReviews.filter((r) => Boolean(r.completedAt)).sort((a, b) => b.weekStartDate.localeCompare(a.weekStartDate));
    if (Array.isArray(d.keyResults)) {
      for (const rawKr of d.keyResults) {
        const krId = plainId(rawKr);
        if (!krId) continue;
        const latest = completed.find((r) => r.entries.some((e) => e.keyResultId === krId));
        const entry = latest?.entries.find((e) => e.keyResultId === krId);
        if (!entry) continue;
        const rec = rawKr as unknown as Record<string, unknown>;
        rec.currentValue = entry.currentValue;
        rec.confidence = entry.confidence;
        rec.updatedAt = nowIso;
      }
    }
  });
}

export interface UpsertReviewDraftInput {
  weekStart: string;
  cycleId?: string;
  todayISO?: string;
  entries?: Array<{
    keyResultId: string;
    currentValue?: number;
    confidence?: Confidence;
    note?: string | null;
  }>;
  prompts?: Array<{
    id?: string;
    type: ReviewPromptType;
    keyResultId?: string;
    text?: string;
    answer: string;
  }>;
}

export async function upsertReviewDraftInPlace(
  input: UpsertReviewDraftInput,
  opts: { deadlineEpochMs?: number } = {},
): Promise<WeeklyReview> {
  const todayISO = input.todayISO ?? getLocalDateString();
  if (!isFinishedWeek(input.weekStart, todayISO)) {
    throw new WriteValidationError(
      `Week starting "${input.weekStart}" has not finished yet (today is ${todayISO}). Only finished weeks can be reviewed.`,
      'WEEK_NOT_FINISHED',
    );
  }
  const weekEnd = weekEndOf(input.weekStart);
  const previousSunday = addDaysStr(input.weekStart, -1);
  let savedOut: WeeklyReview | null = null;

  await updateAutomergeDocWithDeadline('Save weekly review draft', (d) => {
    if (!Array.isArray(d.reviews)) d.reviews = [];
    const cycles = storedCycles(d);
    const objectives = storedObjectives(d);
    const keyResults = storedKeyResults(d);
    const tasks: PomodoroTask[] = Array.isArray(d.tasks)
      ? d.tasks.map((t, i) => normalizeTaskCore(t, { index: i })).filter((t): t is PomodoroTask => t !== null)
      : [];
    const rawHistory = Array.isArray(d.history)
      ? d.history.map((h) => normalizeDailyRecordCore(h)).filter((h): h is DailyRecord => h !== null)
      : [];
    const history = aggregateHistoryByDate(rawHistory);
    const habits: Habit[] = Array.isArray(d.habits)
      ? d.habits.map((h, i) => normalizeHabitCore(h, { index: i })).filter((h): h is Habit => h !== null)
      : [];
    const settings = normalizeSettingsCore(d.settings);
    const allReviews = d.reviews.map((r, i) => normalizeReview(r, i)).filter((r): r is WeeklyReview => r !== null);

    let cycle: OKRCycle | null = null;
    if (input.cycleId !== undefined) {
      const resolvedCycId = resolveEntityId(cycles, input.cycleId, (c) => c.id, 'Cycle');
      if (!resolvedCycId) {
        throw new WriteValidationError(`Cycle not found: ${input.cycleId}`, 'NOT_FOUND');
      }
      cycle = cycles.find((c) => c.id === resolvedCycId) ?? null;
    } else {
      const { month, year } = getExclusiveCycleForDate(parseDateKey(input.weekStart));
      cycle = pickMonthCycle(cycles, month, year, objectives);
    }

    if (!cycle) {
      throw new WriteValidationError(
        `No OKR cycle exists for week "${input.weekStart}".`,
        'NOT_FOUND',
      );
    }
    if (!getExclusiveCycleMondays(cycle).includes(input.weekStart)) {
      throw new WriteValidationError(
        `weekStart "${input.weekStart}" does not belong to cycle "${cycle.id}".`,
        'CYCLE_MISMATCH',
      );
    }

    const hasCompletedForWeek = d.reviews.some(
      (r) => r && plainStr((r as unknown as { weekStartDate?: unknown }).weekStartDate) === input.weekStart && Boolean((r as unknown as { completedAt?: unknown }).completedAt),
    );
    if (hasCompletedForWeek) {
      throw new WriteValidationError(
        `Weekly review for "${input.weekStart}" is already completed. Reopen it in myOKR before editing.`,
        'REVIEW_COMPLETED',
      );
    }
    const existingIdx = d.reviews.findIndex(
      (r) => r && plainStr((r as unknown as { weekStartDate?: unknown }).weekStartDate) === input.weekStart,
    );
    const existing = existingIdx >= 0 ? normalizeReview(d.reviews[existingIdx], existingIdx) : null;
    if (existing && !isDraftReview(existing)) {
      throw new WriteValidationError(
        `Weekly review for "${input.weekStart}" is already completed. Reopen it in myOKR before editing.`,
        'REVIEW_COMPLETED',
      );
    }

    const cycleObjIds = new Set(objectives.filter((o) => o.cycleId === cycle!.id).map((o) => o.id));
    const cycleKRs = keyResults.filter((kr) => cycleObjIds.has(kr.objectiveId));
    const cycleKrById = new Map(cycleKRs.map((kr) => [kr.id, kr]));

    const completedReviews = allReviews
      .filter((r) => Boolean(r.completedAt))
      .sort((a, b) => b.weekStartDate.localeCompare(a.weekStartDate));

    const entryMap = new Map<string, ReviewEntry>();
    if (existing && existing.entries.length > 0) {
      for (const e of existing.entries) entryMap.set(e.keyResultId, { ...e });
    }
    for (const kr of cycleKRs) {
      const isManual = kr.completionMode === 'manual' || !kr.completionMode;
      const derivedPrev = isManual
        ? 0
        : getEffectiveCurrentValueAsOf(kr, tasks, history, previousSunday, settings.focusDuration, habits, objectives, cycles);
      const derivedCurr = isManual
        ? kr.currentValue
        : getEffectiveCurrentValueAsOf(kr, tasks, history, weekEnd, settings.focusDuration, habits, objectives, cycles);

      const cur = entryMap.get(kr.id);
      if (cur) {
        if (!isManual) {
          cur.previousValue = derivedPrev;
          cur.currentValue = derivedCurr;
        }
      } else {
        const lastEntry = completedReviews.flatMap((r) => r.entries).find((e) => e.keyResultId === kr.id);
        entryMap.set(kr.id, {
          keyResultId: kr.id,
          previousValue: isManual ? (lastEntry ? lastEntry.currentValue : 0) : derivedPrev,
          currentValue: isManual ? kr.currentValue : derivedCurr,
          confidence: kr.confidence,
        });
      }
    }

    if (input.entries) {
      for (const patch of input.entries) {
        const resolvedKrId = resolveEntityId(cycleKRs, patch.keyResultId, (k) => k.id, 'Key result');
        if (!resolvedKrId) {
          throw new WriteValidationError(
            `Key result "${patch.keyResultId}" not found in cycle "${cycle.id}".`,
            'NOT_FOUND',
          );
        }
        const kr = cycleKrById.get(resolvedKrId)!;
        const isManual = kr.completionMode === 'manual' || !kr.completionMode;
        if (!isManual && patch.currentValue !== undefined) {
          throw new WriteValidationError(
            `Cannot set manual currentValue for derived key result "${kr.title}" (${kr.completionMode}).`,
            'DERIVED_KR_READONLY',
          );
        }
        const target = entryMap.get(resolvedKrId)!;
        if (patch.currentValue !== undefined) target.currentValue = patch.currentValue;
        if (patch.confidence !== undefined) target.confidence = patch.confidence;
        if (patch.note === null || patch.note === '') delete target.note;
        else if (patch.note !== undefined) target.note = patch.note;
      }
    }

    const insightsInput: ReviewInsightsInput = {
      weekStart: input.weekStart,
      weekEnd,
      todayStr: todayISO,
      cycleId: cycle.id,
      tasks,
      history,
      habits,
      keyResults,
      objectives,
      cycles,
      reviews: allReviews,
      focusDurationMinutes: settings.focusDuration,
    };

    const prompts: ReviewPrompt[] = existing?.prompts && existing.prompts.length > 0
      ? existing.prompts.map((p) => ({ ...p }))
      : buildReflectPrompts(insightsInput);

    if (input.prompts) {
      for (const patch of input.prompts) {
        let resolvedKrId: string | undefined;
        if (patch.keyResultId !== undefined) {
          const foundKr = resolveEntityId(cycleKRs, patch.keyResultId, (k) => k.id, 'Key result');
          if (!foundKr) {
            throw new WriteValidationError(
              `Key result "${patch.keyResultId}" not found in cycle "${cycle.id}".`,
              'NOT_FOUND',
            );
          }
          resolvedKrId = foundKr;
        }
        let found = patch.id
          ? prompts.find((p) => p.id === patch.id)
          : undefined;
        if (!found && patch.type !== 'free') {
          found = prompts.find((p) =>
            p.type === patch.type && (!resolvedKrId || p.keyResultId === resolvedKrId),
          );
        }
        if (found) {
          found.answer = patch.answer;
          if (patch.text !== undefined) found.text = patch.text;
        } else {
          prompts.push({
            id: patch.id?.trim() || (patch.type === 'free' ? generateId() : `${patch.type}-${resolvedKrId ?? input.weekStart}`),
            type: patch.type,
            ...(resolvedKrId ? { keyResultId: resolvedKrId } : {}),
            text: patch.text ?? (patch.type === 'one_change' ? 'One change for next week?' : 'Reflection'),
            answer: patch.answer,
          });
        }
      }
    }

    const weekDays = history.filter((r) => r.date >= input.weekStart && r.date <= weekEnd);
    const taskMap = new Map(tasks.map((t) => [t.id, t]));
    const weekTaskPomos = computeWeekTaskPomos(history, input.weekStart, weekEnd);
    const pomodorosByKeyResult: Record<string, number> = {};
    for (const kr of cycleKRs) {
      pomodorosByKeyResult[kr.id] = [...weekTaskPomos.entries()]
        .filter(([tid]) => taskMap.get(tid)?.keyResultId === kr.id)
        .reduce((s, [, pomos]) => s + pomos, 0);
    }

    const draft: WeeklyReview = {
      id: existing?.id ?? `draft-${input.weekStart}`,
      weekStartDate: input.weekStart,
      weekEndDate: weekEnd,
      cycleId: cycle.id,
      entries: [...entryMap.values()],
      prompts,
      pomodoroStats: {
        totalPomodoros: weekDays.reduce((s, day) => s + day.completedPomodoros, 0),
        totalFocusMinutes: weekDays.reduce((s, day) => s + day.totalFocusMinutes, 0),
        tasksCompleted: tasks.filter((t) =>
          t.isCompleted && t.completedAt && toLocalDateKey(t.completedAt) >= input.weekStart && toLocalDateKey(t.completedAt) <= weekEnd,
        ).length,
        pomodorosByKeyResult,
      },
    };

    const clean = sanitizeForAutomerge(draft);
    if (existingIdx >= 0) d.reviews[existingIdx] = clean;
    else d.reviews.push(clean);
    savedOut = JSON.parse(JSON.stringify(draft));
  }, opts.deadlineEpochMs);

  return savedOut!;
}

export async function deleteReviewDraftInPlace(
  weekStart: string,
  opts: { deadlineEpochMs?: number } = {},
): Promise<{ deleted: boolean; weekStart: string; reviewId: string }> {
  let out = { deleted: false, weekStart, reviewId: '' };
  await updateAutomergeDocWithDeadline('Delete weekly review draft', (d) => {
    if (!Array.isArray(d.reviews)) {
      throw new WriteValidationError(`No draft review found for week "${weekStart}".`, 'NOT_FOUND');
    }
    const idx = d.reviews.findIndex(
      (r) => r && plainStr((r as unknown as { weekStartDate?: unknown }).weekStartDate) === weekStart,
    );
    if (idx === -1) {
      throw new WriteValidationError(`No draft review found for week "${weekStart}".`, 'NOT_FOUND');
    }
    const norm = normalizeReview(d.reviews[idx], idx);
    if (norm?.completedAt) {
      throw new WriteValidationError(
        `Cannot delete completed weekly review for "${weekStart}".`,
        'REVIEW_COMPLETED',
      );
    }
    const reviewId = plainId(d.reviews[idx]) || norm?.id || '';
    d.reviews.splice(idx, 1);
    out = { deleted: true, weekStart, reviewId };
  }, opts.deadlineEpochMs);
  return out;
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
