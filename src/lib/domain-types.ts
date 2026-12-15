// Pure domain types and metadata constants shared between the desktop app and
// the read-only MCP server. Zero Tauri, DOM, or storage imports.

// ===== POMODORO & TASK TYPES =====

/**
 * Ambient background sound for the Session tab (ADR-0015). Procedural Web Audio
 * synths — no audio assets (licensing). `'none'` is the new off.
 */
export type AmbientPreset = 'none' | 'rain' | 'forest' | 'cafe';

export const AMBIENT_PRESETS: readonly AmbientPreset[] = ['none', 'rain', 'forest', 'cafe'];

export interface PomodoroSettings {
  focusDuration: number;
  shortBreakDuration: number;
  longBreakDuration: number;
  pomosBeforeLongBreak: number;
  autoStartBreaks: boolean;
  autoStartFocus: boolean;
  ambientPreset: AmbientPreset;
}

export const DEFAULT_SETTINGS: PomodoroSettings = {
  focusDuration: 25,
  shortBreakDuration: 5,
  longBreakDuration: 15,
  pomosBeforeLongBreak: 4,
  autoStartBreaks: true,
  autoStartFocus: true,
  ambientPreset: 'none',
};

export type SessionType = 'focus' | 'shortBreak' | 'longBreak';

export type EisenhowerCategory = 'do' | 'decide' | 'delegate' | 'delete';

export const EISENHOWER_META: Record<EisenhowerCategory, {
  label: string;
  description: string;
  color: string;
  bgColor: string;
  axis: { urgent: boolean; important: boolean };
}> = {
  do:       { label: 'Do',       description: 'Get it done now',          color: '#ef4444', bgColor: 'rgba(239,68,68,0.12)',   axis: { urgent: true,  important: true  } },
  decide:   { label: 'Decide',   description: 'Schedule a time to do it', color: '#eab308', bgColor: 'rgba(234,179,8,0.12)',   axis: { urgent: false, important: true  } },
  delegate: { label: 'Delegate', description: 'Who can do it for you?',   color: '#f97316', bgColor: 'rgba(249,115,22,0.12)',  axis: { urgent: true,  important: false } },
  delete:   { label: 'Delete',   description: 'Eliminate it',             color: '#6b7280', bgColor: 'rgba(107,114,128,0.12)', axis: { urgent: false, important: false } },
};

export const EISENHOWER_PRIORITY_ORDER: EisenhowerCategory[] = ['do', 'decide', 'delegate', 'delete'];

export interface TodoItem {
  id: string;
  text: string;
  completed: boolean;
  createdAt: string;
}

export interface TaskComment {
  id: string;
  text: string;
  createdAt: string;
}

export type TaskBucket = 'today' | 'this_week' | 'backlog';
export const TASK_BUCKETS: TaskBucket[] = ['today', 'this_week', 'backlog'];

export interface PomodoroTask {
  id: string;
  title: string;
  description?: string;
  todos?: TodoItem[];
  comments?: TaskComment[];
  estimatedPomodoros: number;
  completedPomodoros: number;
  isCompleted: boolean;
  createdAt: string;
  completedAt?: string;
  category?: EisenhowerCategory;
  bucket?: TaskBucket;
  dueDate?: string;
  keyResultId?: string;
  updatedAt?: string;
}

export interface SessionRecord {
  startedAt: string;
  endedAt: string;
  type: SessionType;
  taskId?: string;
  completed: boolean;
}

export interface DailyRecord {
  date: string;
  completedPomodoros: number;
  totalFocusMinutes: number;
  tasksCompleted: number;
  sessions: SessionRecord[];
}

export interface TimerState {
  sessionType: SessionType;
  timeLeft: number;
  isRunning: boolean;
  lastUpdated: string;
  activeTaskId: string | null;
  completedPomos: number;
  sessionStartedAt: string | null;
}

// ===== OKR & REVIEW TYPES =====

export type Confidence = 'on_track' | 'at_risk' | 'off_track' | 'not_set';
export const CONFIDENCE_VALUES: readonly Confidence[] = ['on_track', 'at_risk', 'off_track', 'not_set'];

export type CompletionMode = 'manual' | 'focus_hours' | 'focus_pomodoros' | 'completed_tasks' | 'habit';

export const COMPLETION_MODE_META: Record<CompletionMode, {
  label: string;
  unit: string;
}> = {
  manual:          { label: 'Manual',          unit: '%' },
  focus_hours:     { label: 'Focus Hours',     unit: 'hours' },
  focus_pomodoros: { label: 'Pomodoros',       unit: 'pomodoros' },
  completed_tasks: { label: 'Completed Tasks', unit: 'tasks' },
  habit:           { label: 'Habit Ticks',     unit: 'ticks' },
};

export const DEFAULT_KR_TARGET: Record<CompletionMode, number> = {
  manual: 100,
  focus_hours: 10,
  focus_pomodoros: 20,
  completed_tasks: 5,
  habit: 10,
};

export const COMPLETION_MODE_HELPER: Record<CompletionMode, string> = {
  manual: 'Manual — you update the current value yourself, whenever there\'s news.',
  focus_hours: 'Focus Hours counts sessions logged against tasks linked to this key result. Nothing to update by hand.',
  focus_pomodoros: 'Pomodoros counts completed focus sessions on tasks linked to this key result. Nothing to update by hand.',
  completed_tasks: 'Completed Tasks counts tasks linked to this key result that you finish. Nothing to update by hand.',
  habit: 'Habit Ticks counts the ticks of the linked habit. Link a habit after adding if none is set yet.',
};

export const CONFIDENCE_META: Record<Confidence, {
  label: string;
  color: string;
  bgColor: string;
}> = {
  on_track:  { label: 'On Track',  color: '#22c55e', bgColor: 'rgba(34,197,94,0.12)' },
  at_risk:   { label: 'At Risk',   color: '#f43f5e', bgColor: 'rgba(244,63,94,0.12)' },
  off_track: { label: 'Off Track', color: '#ef4444', bgColor: 'rgba(239,68,68,0.12)' },
  not_set:   { label: 'Not Set',   color: '#6b7280', bgColor: 'rgba(107,114,128,0.12)' },
};

export interface OKRCycle {
  id: string;
  name: string;       // e.g. "May 2026"
  month: number;      // 0-11
  year: number;       // e.g. 2026
  isActive: boolean;
  createdAt: string;
}

export interface Objective {
  id: string;
  cycleId: string;
  title: string;
  description?: string;
  reward?: string;
  order: number;
  createdAt: string;
}

export interface KeyResult {
  id: string;
  objectiveId: string;
  title: string;
  targetValue: number;
  currentValue: number;
  unit: string;
  confidence: Confidence;
  completionMode: CompletionMode;
  order: number;
  createdAt: string;
  updatedAt: string;
  habitId?: string;
}

export interface ReviewEntry {
  keyResultId: string;
  previousValue: number;
  currentValue: number;
  confidence: Confidence;
  note?: string;
}

export type ReviewPromptType = 'at_risk' | 'mover' | 'one_change' | 'free';

export interface ReviewPrompt {
  id: string;
  type: ReviewPromptType;
  keyResultId?: string;
  text: string;
  answer: string;
}

export interface WeeklyReview {
  id: string;
  weekStartDate: string;   // ISO date (Monday)
  weekEndDate: string;     // ISO date (Sunday)
  cycleId: string;
  completedAt?: string;
  entries: ReviewEntry[];
  prompts?: ReviewPrompt[];
  reflection?: string;
  pomodoroStats: {
    totalPomodoros: number;
    totalFocusMinutes: number;
    tasksCompleted: number;
    pomodorosByKeyResult: Record<string, number>;
  };
}

export type WalkthroughState = 'not_seen' | 'seen' | 'dismissed';

// ===== HABIT TYPES =====

export type HabitStatus = 'want_to_form' | 'in_progress' | 'formed';

export const HABIT_STATUS_VALUES: readonly HabitStatus[] = ['want_to_form', 'in_progress', 'formed'];

export interface Habit {
  id: string;
  name: string;
  status: HabitStatus;
  ticks: string[];
  createdAt: string;
  updatedAt: string;
}

// ===== AUTOMERGE ROOT STATE =====

export interface AppState {
  cycles: OKRCycle[];
  objectives: Objective[];
  keyResults: KeyResult[];
  reviews: WeeklyReview[];
  walkthroughState: WalkthroughState;

  settings: PomodoroSettings;
  tasks: PomodoroTask[];
  history: DailyRecord[];
  timerState: TimerState | null;
  habits: Habit[];
}
