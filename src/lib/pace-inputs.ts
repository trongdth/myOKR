import { loadHabits, type Habit } from './habit-storage';
import {
  getActiveCycle,
  loadCycles,
  loadKeyResults,
  loadObjectives,
  loadReviews,
  type KeyResult,
  type OKRCycle,
  type Objective,
  type WeeklyReview,
} from './okr-storage';
import { computeCyclePaceSnapshot, type CyclePaceSnapshot } from './pace';
import {
  getLocalDateString,
  loadHistory,
  loadSettings,
  loadTasks,
  type DailyRecord,
  type PomodoroSettings,
  type PomodoroTask,
} from './pomodoro-storage';

export interface PaceInputsSnapshot {
  tasks: PomodoroTask[];
  keyResults: KeyResult[];
  objectives: Objective[];
  activeCycle: OKRCycle | null;
  /** Every cycle: the drift nudge looks up rolled-over work in earlier ones. */
  cycles: OKRCycle[];
  settings: PomodoroSettings;
  habits: Habit[];
  history: DailyRecord[];
  reviews: WeeklyReview[];
  todayStr: string;
  paceSnapshot: CyclePaceSnapshot;
}

/**
 * Shared 8-slice Automerge loader + cycle-pace derivation for Day plan and
 * Plan day modal so both surfaces compute identical `krPaceMap` rankings.
 */
export async function loadPaceInputs(): Promise<PaceInputsSnapshot> {
  const [tasks, keyResults, objectives, activeCycle, cycles, settings, habits, history, reviews] = await Promise.all([
    loadTasks(),
    loadKeyResults(),
    loadObjectives(),
    getActiveCycle(),
    loadCycles(),
    loadSettings(),
    loadHabits(),
    loadHistory(),
    loadReviews(),
  ]);
  const todayStr = getLocalDateString();
  const paceSnapshot = computeCyclePaceSnapshot(
    activeCycle,
    objectives,
    keyResults,
    {
      tasks,
      history,
      habits,
      reviews,
      focusDurationMinutes: settings.focusDuration,
    },
    todayStr,
  );
  return {
    tasks,
    keyResults,
    objectives,
    activeCycle,
    cycles,
    settings,
    habits,
    history,
    reviews,
    todayStr,
    paceSnapshot,
  };
}
